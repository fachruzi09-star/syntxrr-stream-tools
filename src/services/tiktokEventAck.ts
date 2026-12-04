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
 * - ACK sesi lama dibuang saat sesi berganti, dan ACK untuk sesi yang sudah digantikan
 *   diabaikan (native juga memvalidasi session+sequence);
 * - kegagalan kirim dikembalikan ke antrean dengan percobaan terbatas, sehingga ACK
 *   tidak hilang permanen dan tidak berputar tanpa batas.
 */

export type TikTokEventAckSend = (sessionId: number, sequences: number[]) => Promise<boolean>;

export interface TikTokEventAckBatcherOptions {
  send: TikTokEventAckSend;
  /** Penjadwal flush; default queueMicrotask/setTimeout(0). */
  schedule?: (flush: () => void) => void;
  /** Batas jumlah sequence per panggilan ACK. */
  maxBatchSize?: number;
  /** Batas percobaan pengiriman ACK sebelum dibuang. */
  maxSendAttempts?: number;
}

export interface TikTokEventAckStats {
  recorded: number;
  acknowledged: number;
  duplicatesSuppressed: number;
  staleDropped: number;
  sendFailures: number;
  droppedAfterRetries: number;
}

export interface TikTokEventAckBatcher {
  record(sessionId: number, sequence: number): void;
  flush(): Promise<void>;
  reset(): void;
  pendingCount(): number;
  stats(): TikTokEventAckStats;
}

const DEFAULT_MAX_BATCH_SIZE = 64;
const DEFAULT_MAX_SEND_ATTEMPTS = 3;

interface PendingAck {
  sessionId: number;
  sequence: number;
  attempts: number;
}

function normalizePositiveInt(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return null;
  }
  const normalized = Math.trunc(value);
  return normalized > 0 ? normalized : null;
}

export function createTikTokEventAckBatcher(
  options: TikTokEventAckBatcherOptions
): TikTokEventAckBatcher {
  const maxBatchSize = Math.max(1, Math.trunc(options.maxBatchSize ?? DEFAULT_MAX_BATCH_SIZE));
  const maxSendAttempts = Math.max(1, Math.trunc(options.maxSendAttempts ?? DEFAULT_MAX_SEND_ATTEMPTS));
  const schedule =
    options.schedule ??
    ((flush: () => void) => {
      const timer = setTimeout(flush, 0);
      if (typeof timer === 'object' && timer && typeof (timer as { unref?: () => void }).unref === 'function') {
        (timer as { unref: () => void }).unref();
      }
    });

  const pending = new Map<string, PendingAck>();
  const stats: TikTokEventAckStats = {
    recorded: 0,
    acknowledged: 0,
    duplicatesSuppressed: 0,
    staleDropped: 0,
    sendFailures: 0,
    droppedAfterRetries: 0,
  };
  let activeSessionId: number | null = null;
  let scheduled = false;
  let flushing = false;

  function keyOf(sessionId: number, sequence: number): string {
    return `${sessionId}:${sequence}`;
  }

  function scheduleFlush(): void {
    if (scheduled) {
      return;
    }
    scheduled = true;
    schedule(() => {
      scheduled = false;
      void batcher.flush();
    });
  }

  function record(sessionIdRaw: number, sequenceRaw: number): void {
    const sessionId = normalizePositiveInt(sessionIdRaw);
    const sequence = normalizePositiveInt(sequenceRaw);
    if (sessionId === null || sequence === null) {
      return;
    }
    if (activeSessionId !== null && sessionId < activeSessionId) {
      // Sesi lama: ACK-nya tidak relevan lagi.
      stats.staleDropped += 1;
      return;
    }
    if (activeSessionId !== null && sessionId > activeSessionId) {
      // Sesi baru: ACK yang belum terkirim untuk sesi lama tidak boleh menutup utang sesi baru.
      stats.staleDropped += pending.size;
      pending.clear();
    }
    activeSessionId = sessionId;
    const key = keyOf(sessionId, sequence);
    if (pending.has(key)) {
      stats.duplicatesSuppressed += 1;
      return;
    }
    pending.set(key, { sessionId, sequence, attempts: 0 });
    stats.recorded += 1;
    scheduleFlush();
  }

  async function flush(): Promise<void> {
    if (flushing) {
      return;
    }
    flushing = true;
    try {
      while (pending.size > 0) {
        const batch: PendingAck[] = [];
        for (const entry of pending.values()) {
          batch.push(entry);
          if (batch.length >= maxBatchSize) {
            break;
          }
        }
        for (const entry of batch) {
          pending.delete(keyOf(entry.sessionId, entry.sequence));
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

        if (batch.length === 0) {
          break;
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
          if (accepted) {
            stats.acknowledged += entries.length;
            continue;
          }
          stats.sendFailures += 1;
          if (sessionId !== activeSessionId) {
            stats.staleDropped += entries.length;
            continue;
          }
          for (const entry of entries) {
            const attempts = entry.attempts + 1;
            if (attempts >= maxSendAttempts) {
              stats.droppedAfterRetries += 1;
              continue;
            }
            pending.set(keyOf(entry.sessionId, entry.sequence), { ...entry, attempts });
          }
        }
      }
    } finally {
      flushing = false;
    }
  }

  function reset(): void {
    pending.clear();
    activeSessionId = null;
  }

  const batcher: TikTokEventAckBatcher = {
    record,
    flush,
    reset,
    pendingCount: () => pending.size,
    stats: () => ({ ...stats }),
  };
  return batcher;
}
