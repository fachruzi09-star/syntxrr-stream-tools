/**
 * Batcher ACK event TikTok native -> JS.
 *
 * Native Capacitor hanya bisa tahu JS menerima event lewat konfirmasi eksplisit; emit
 * `notifyListeners()` tanpa exception bukan bukti apa pun. Modul ini mengumpulkan
 * (sessionId, sequence) yang sudah masuk jalur pemrosesan TikTokLiveConnector dan
 * mengirimnya ke plugin dalam satu panggilan `ackTikTokEventBatch`.
 *
 * Aturan:
 * - duplikat (session+sequence sama) tidak dikirim dua kali;
 * - ACK valid dipertahankan sampai native benar-benar mengonfirmasi penerimaan atau
 *   sesi berakhir/di-reset (tidak ada drop permanen setelah sejumlah kegagalan);
 * - kegagalan kirim dicoba ulang dengan exponential backoff dan batas delay maksimum;
 * - ACK sesi lama dibuang saat sesi berganti, dan ACK untuk sesi yang sudah digantikan
 *   diabaikan (native juga memvalidasi session+sequence).
 */

export type TikTokEventAckSend = (sessionId: number, sequences: number[]) => Promise<boolean>;

export interface TikTokEventAckBatcherOptions {
  send: TikTokEventAckSend;
  /** Penjadwal flush; default setTimeout sesuai delayMs. */
  schedule?: (flush: () => void, delayMs: number) => void;
  /** Sumber waktu (ms); dipakai untuk exponential backoff dan pengujian deterministik. */
  now?: () => number;
  /** Batas jumlah sequence per panggilan ACK. */
  maxBatchSize?: number;
  /** Delay dasar retry pertama (ms) sebelum backoff eksponensial. */
  retryBaseDelayMs?: number;
  /** Batas maksimum delay backoff (ms). */
  retryMaxDelayMs?: number;
}

export interface TikTokEventAckStats {
  recorded: number;
  acknowledged: number;
  duplicatesSuppressed: number;
  staleDropped: number;
  sendFailures: number;
  droppedAfterRetries: number;
  retriesScheduled: number;
  lastRetryDelayMs: number;
}

export interface TikTokEventAckBatcher {
  record(sessionId: number, sequence: number): Promise<boolean>;
  flush(): Promise<void>;
  endSession(sessionId?: number): void;
  reset(): void;
  pendingCount(): number;
  stats(): TikTokEventAckStats;
}

const DEFAULT_MAX_BATCH_SIZE = 64;
const DEFAULT_RETRY_BASE_DELAY_MS = 100;
const DEFAULT_RETRY_MAX_DELAY_MS = 5000;

interface PendingAck {
  sessionId: number;
  sequence: number;
  attempts: number;
  nextAttemptAtMs: number;
  sessionEpoch: number;
  resetEpoch: number;
  waiters: Array<(confirmed: boolean) => void>;
}

function normalizePositiveInt(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return null;
  }
  const normalized = Math.trunc(value);
  return normalized > 0 ? normalized : null;
}

function resolveWaiters(entries: Iterable<PendingAck>, confirmed: boolean): void {
  for (const entry of entries) {
    if (entry.waiters.length === 0) {
      continue;
    }
    const waiters = entry.waiters.splice(0, entry.waiters.length);
    for (const resolve of waiters) {
      resolve(confirmed);
    }
  }
}

export function createTikTokEventAckBatcher(
  options: TikTokEventAckBatcherOptions
): TikTokEventAckBatcher {
  const maxBatchSize = Math.max(1, Math.trunc(options.maxBatchSize ?? DEFAULT_MAX_BATCH_SIZE));
  const retryBaseDelayMs =
    typeof options.retryBaseDelayMs === 'number' && Number.isFinite(options.retryBaseDelayMs)
      ? Math.max(0, Math.trunc(options.retryBaseDelayMs))
      : DEFAULT_RETRY_BASE_DELAY_MS;
  const rawMaxDelay =
    typeof options.retryMaxDelayMs === 'number' && Number.isFinite(options.retryMaxDelayMs)
      ? Math.max(0, Math.trunc(options.retryMaxDelayMs))
      : DEFAULT_RETRY_MAX_DELAY_MS;
  const retryMaxDelayMs = Math.max(retryBaseDelayMs, rawMaxDelay);
  const now = options.now ?? (() => Date.now());

  let activeTimer: ReturnType<typeof setTimeout> | null = null;
  const clearDefaultTimer = (): void => {
    if (activeTimer !== null) {
      clearTimeout(activeTimer);
      activeTimer = null;
    }
  };

  const schedule =
    options.schedule ??
    ((trigger: () => void, delayMs: number) => {
      clearDefaultTimer();
      activeTimer = setTimeout(() => {
        activeTimer = null;
        trigger();
      }, delayMs);
      if (
        typeof activeTimer === 'object' &&
        activeTimer &&
        typeof (activeTimer as { unref?: () => void }).unref === 'function'
      ) {
        (activeTimer as { unref: () => void }).unref();
      }
    });

  const pending = new Map<string, PendingAck>();
  const inFlight = new Map<string, PendingAck>();
  const stats: TikTokEventAckStats = {
    recorded: 0,
    acknowledged: 0,
    duplicatesSuppressed: 0,
    staleDropped: 0,
    sendFailures: 0,
    droppedAfterRetries: 0,
    retriesScheduled: 0,
    lastRetryDelayMs: 0,
  };
  let activeSessionId: number | null = null;
  let sessionEpoch = 0;
  let resetEpoch = 0;
  let scheduled = false;
  let scheduledTargetAtMs: number | null = null;
  let scheduleToken = 0;
  let activeFlushPromise: Promise<void> | null = null;

  function keyOf(sessionId: number, sequence: number): string {
    return `${sessionId}:${sequence}`;
  }

  function clearScheduleState(): void {
    clearDefaultTimer();
    scheduled = false;
    scheduledTargetAtMs = null;
    scheduleToken += 1;
  }

  function scheduleForTarget(targetAtMs: number): void {
    if (scheduled && scheduledTargetAtMs !== null && targetAtMs >= scheduledTargetAtMs) {
      return;
    }
    clearDefaultTimer();
    scheduled = true;
    scheduledTargetAtMs = targetAtMs;
    const token = ++scheduleToken;
    const delayMs = Math.max(0, targetAtMs - now());
    schedule(() => {
      if (token !== scheduleToken) {
        return;
      }
      scheduled = false;
      scheduledTargetAtMs = null;
      void batcher.flush();
    }, delayMs);
  }

  function schedulePendingIfNeeded(): void {
    if (pending.size === 0) {
      return;
    }
    let earliest = Number.POSITIVE_INFINITY;
    for (const entry of pending.values()) {
      if (entry.nextAttemptAtMs < earliest) {
        earliest = entry.nextAttemptAtMs;
      }
    }
    if (Number.isFinite(earliest)) {
      scheduleForTarget(earliest);
    }
  }

  function record(sessionIdRaw: number, sequenceRaw: number): Promise<boolean> {
    const sessionId = normalizePositiveInt(sessionIdRaw);
    const sequence = normalizePositiveInt(sequenceRaw);
    if (sessionId === null || sequence === null) {
      return Promise.resolve(false);
    }
    if (activeSessionId !== null && sessionId < activeSessionId) {
      // Sesi lama: ACK-nya tidak relevan lagi.
      stats.staleDropped += 1;
      return Promise.resolve(false);
    }
    if (activeSessionId !== null && sessionId > activeSessionId) {
      // Sesi baru: ACK sesi lama tidak boleh bocor ke sesi baru.
      stats.staleDropped += pending.size;
      resolveWaiters(pending.values(), false);
      pending.clear();
      sessionEpoch += 1;
      clearScheduleState();
    }
    activeSessionId = sessionId;
    const key = keyOf(sessionId, sequence);

    const existingPending = pending.get(key);
    if (existingPending) {
      stats.duplicatesSuppressed += 1;
      schedulePendingIfNeeded();
      return new Promise<boolean>((resolve) => {
        existingPending.waiters.push(resolve);
      });
    }

    const existingInFlight = inFlight.get(key);
    if (existingInFlight) {
      stats.duplicatesSuppressed += 1;
      return new Promise<boolean>((resolve) => {
        existingInFlight.waiters.push(resolve);
      });
    }

    const currentNow = now();
    let resolvePromise!: (confirmed: boolean) => void;
    const promise = new Promise<boolean>((resolve) => {
      resolvePromise = resolve;
    });
    pending.set(key, {
      sessionId,
      sequence,
      attempts: 0,
      nextAttemptAtMs: currentNow,
      sessionEpoch,
      resetEpoch,
      waiters: [resolvePromise],
    });
    stats.recorded += 1;
    schedulePendingIfNeeded();
    return promise;
  }

  async function runFlush(): Promise<void> {
    clearScheduleState();
    const attemptedKeysThisFlush = new Set<string>();
    try {
      while (pending.size > 0) {
        const currentNow = now();
        const batch: PendingAck[] = [];
        for (const entry of pending.values()) {
          const key = keyOf(entry.sessionId, entry.sequence);
          if (attemptedKeysThisFlush.has(key)) {
            continue;
          }
          if (entry.nextAttemptAtMs > currentNow) {
            continue;
          }
          batch.push(entry);
          if (batch.length >= maxBatchSize) {
            break;
          }
        }

        if (batch.length === 0) {
          break;
        }

        for (const entry of batch) {
          const key = keyOf(entry.sessionId, entry.sequence);
          pending.delete(key);
          inFlight.set(key, entry);
        }

        const bySession = new Map<number, PendingAck[]>();
        for (const entry of batch) {
          const group = bySession.get(entry.sessionId);
          if (group) {
            group.push(entry);
          } else {
            bySession.set(entry.sessionId, [entry]);
          }
        }

        for (const [sessionId, entries] of bySession) {
          let accepted = false;
          try {
            accepted = await options.send(
              sessionId,
              entries.map((entry) => entry.sequence)
            );
          } catch {
            accepted = false;
          }

          for (const entry of entries) {
            inFlight.delete(keyOf(entry.sessionId, entry.sequence));
          }

          const activeEntries: PendingAck[] = [];
          const staleEntries: PendingAck[] = [];
          for (const entry of entries) {
            if (entry.resetEpoch !== resetEpoch) {
              // Sudah di-resolve false pada reset().
              resolveWaiters([entry], false);
              continue;
            }
            if (entry.sessionEpoch !== sessionEpoch || sessionId !== activeSessionId) {
              staleEntries.push(entry);
              continue;
            }
            activeEntries.push(entry);
          }

          if (staleEntries.length > 0) {
            stats.staleDropped += staleEntries.length;
            resolveWaiters(staleEntries, false);
          }

          if (activeEntries.length === 0) {
            continue;
          }

          if (accepted) {
            stats.acknowledged += activeEntries.length;
            resolveWaiters(activeEntries, true);
            continue;
          }

          stats.sendFailures += 1;
          const failureNow = now();
          for (const entry of activeEntries) {
            const attempts = entry.attempts + 1;
            const rawDelay = retryBaseDelayMs * Math.pow(2, attempts - 1);
            const delayMs = Math.min(retryMaxDelayMs, Math.max(0, Math.trunc(rawDelay)));
            const key = keyOf(entry.sessionId, entry.sequence);
            pending.set(key, {
              ...entry,
              attempts,
              nextAttemptAtMs: failureNow + delayMs,
            });
            attemptedKeysThisFlush.add(key);
            stats.retriesScheduled += 1;
            stats.lastRetryDelayMs = delayMs;
          }
        }
      }
    } finally {
      schedulePendingIfNeeded();
    }
  }

  function flush(): Promise<void> {
    if (activeFlushPromise) {
      return activeFlushPromise;
    }
    const promise = runFlush().finally(() => {
      if (activeFlushPromise === promise) {
        activeFlushPromise = null;
      }
    });
    activeFlushPromise = promise;
    return promise;
  }

  function endSession(sessionId?: number): void {
    if (sessionId !== undefined && activeSessionId !== sessionId) {
      return;
    }
    clearScheduleState();
    resolveWaiters(pending.values(), false);
    resolveWaiters(inFlight.values(), false);
    pending.clear();
    inFlight.clear();
    sessionEpoch += 1;
    activeSessionId = null;
  }

  function reset(): void {
    clearScheduleState();
    resetEpoch += 1;
    sessionEpoch += 1;
    resolveWaiters(pending.values(), false);
    resolveWaiters(inFlight.values(), false);
    pending.clear();
    inFlight.clear();
    activeSessionId = null;
  }

  const batcher: TikTokEventAckBatcher = {
    record,
    flush,
    endSession,
    reset,
    pendingCount: () => pending.size,
    stats: () => ({ ...stats }),
  };
  return batcher;
}
