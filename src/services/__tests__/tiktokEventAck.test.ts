// Focused test: ACK event TikTok batcher (dedupe, sesi, retensi tanpa drop, exponential backoff)
// untuk kontrak JS_OWED -> JS_OWNED.
// Jalankan: bun run src/services/__tests__/tiktokEventAck.test.ts

import { createTikTokEventAckBatcher } from '../tiktokEventAck';

function assert(condition: unknown, message: string): void {
  if (!condition) throw new Error(`Assertion failed: ${message}`);
}

function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (actual !== expected) {
    throw new Error(`Assertion failed (${message}): expected=${String(expected)} actual=${String(actual)}`);
  }
}

interface SentCall {
  sessionId: number;
  sequences: number[];
}

interface ScheduledCall {
  flush: () => void;
  delayMs: number;
}

function createHarness(
  options: {
    failTimes?: number;
    retryBaseDelayMs?: number;
    retryMaxDelayMs?: number;
    maxBatchSize?: number;
    initialNowMs?: number;
  } = {}
) {
  const sent: SentCall[] = [];
  const scheduled: ScheduledCall[] = [];
  let nowMs = options.initialNowMs ?? 1000;
  let failuresRemaining = options.failTimes ?? 0;

  const batcher = createTikTokEventAckBatcher({
    send: async (sessionId, sequences) => {
      sent.push({ sessionId, sequences: [...sequences] });
      if (failuresRemaining > 0) {
        failuresRemaining -= 1;
        return false;
      }
      return true;
    },
    schedule: (flush, delayMs) => {
      scheduled.push({ flush, delayMs });
    },
    now: () => nowMs,
    maxBatchSize: options.maxBatchSize ?? 3,
    retryBaseDelayMs: options.retryBaseDelayMs ?? 100,
    retryMaxDelayMs: options.retryMaxDelayMs ?? 1000,
  });

  return {
    batcher,
    sent,
    scheduled,
    advanceTime(ms: number): void {
      nowMs += ms;
    },
    runScheduled(): ScheduledCall | undefined {
      const next = scheduled.shift();
      if (next) {
        next.flush();
      }
      return next;
    },
    get scheduledCount(): number {
      return scheduled.length;
    },
  };
}

async function testAckSuccessSendsOncePerWindow(): Promise<void> {
  const harness = createHarness();
  const p1 = harness.batcher.record(7, 10);
  const p2 = harness.batcher.record(7, 11);
  assertEqual(harness.batcher.pendingCount(), 2, 'dua event menunggu ACK');
  assertEqual(harness.scheduledCount, 1, 'flush dijadwalkan sekali per window');
  assertEqual(harness.scheduled[0].delayMs, 0, 'record pertama dijadwalkan segera (0ms)');
  await harness.batcher.flush();
  assertEqual(await p1, true, 'promise event 1 resolve true setelah native konfirmasi');
  assertEqual(await p2, true, 'promise event 2 resolve true setelah native konfirmasi');
  assertEqual(harness.sent.length, 1, 'satu panggilan ACK untuk satu sesi');
  assertEqual(harness.sent[0].sessionId, 7, 'sessionId ikut terkirim');
  assertEqual(harness.sent[0].sequences.join(','), '10,11', 'sequence ikut terkirim berurutan');
  assertEqual(harness.batcher.pendingCount(), 0, 'tidak ada ACK tertunda setelah sukses');
  assertEqual(harness.batcher.stats().acknowledged, 2, 'statistik acknowledged');
}

async function testDuplicateAckSuppressed(): Promise<void> {
  const harness = createHarness();
  const p1 = harness.batcher.record(7, 10);
  const p2 = harness.batcher.record(7, 10);
  const p3 = harness.batcher.record(7, 10);
  assertEqual(harness.batcher.stats().duplicatesSuppressed, 2, 'duplikat ditekan');
  await harness.batcher.flush();
  assertEqual(await p1, true, 'waiter asli terkonfirmasi');
  assertEqual(await p2, true, 'waiter duplikat ikut terkonfirmasi');
  assertEqual(await p3, true, 'waiter duplikat ketiga ikut terkonfirmasi');
  assertEqual(harness.sent.length, 1, 'hanya satu ACK dikirim untuk sequence duplikat');
  assertEqual(harness.sent[0].sequences.join(','), '10', 'sequence duplikat tidak dikirim dua kali');
}

async function testLateAckAfterSessionChangeDropped(): Promise<void> {
  const harness = createHarness();
  const oldPromise = harness.batcher.record(7, 10);
  const newPromise = harness.batcher.record(8, 11);
  assertEqual(harness.batcher.stats().staleDropped, 1, 'ACK sesi lama dibuang saat sesi berganti');
  assertEqual(await oldPromise, false, 'promise ACK sesi lama selesai false saat sesi berganti');
  await harness.batcher.flush();
  assertEqual(await newPromise, true, 'promise ACK sesi baru terkonfirmasi');
  assertEqual(harness.sent.length, 1, 'hanya sesi baru yang di-ACK');
  assertEqual(harness.sent[0].sessionId, 8, 'ACK membawa sesi baru');
  const stalePromise = harness.batcher.record(7, 12);
  await harness.batcher.flush();
  assertEqual(await stalePromise, false, 'ACK untuk sesi lama diabaikan');
  assertEqual(harness.sent.length, 1, 'ACK untuk sesi lama setelah pergantian tidak dikirim');
  assertEqual(harness.batcher.stats().staleDropped, 2, 'ACK sesi lama dihitung stale');
}

async function testExponentialBackoffMaxCapAndRecoveryAfterMoreThanThreeFailures(): Promise<void> {
  // Gagal 5 kali berturut-turut (> 3 kegagalan!) lalu sukses pada percobaan ke-6.
  const harness = createHarness({
    failTimes: 5,
    retryBaseDelayMs: 100,
    retryMaxDelayMs: 500,
  });

  let settledResult: boolean | null = null;
  const ackPromise = harness.batcher.record(3, 1).then((res) => {
    settledResult = res;
    return res;
  });

  // Schedule awal 0ms -> percobaan #1 gagal -> backoff 100ms
  assertEqual(harness.scheduled.shift()?.delayMs, 0, 'dispatch awal 0ms');
  await harness.batcher.flush();
  assertEqual(harness.sent.length, 1, 'percobaan #1 dikirim');
  assertEqual(harness.batcher.pendingCount(), 1, 'ACK valid tetap ditahan setelah gagal #1');
  assertEqual(harness.batcher.stats().droppedAfterRetries, 0, 'tidak ada ACK yang dibuang');
  assertEqual(settledResult, null, 'belum terkonfirmasi sebelum native menerima');
  assertEqual(harness.scheduled.shift()?.delayMs, 100, 'backoff ke-1 adalah 100ms');

  // Flush sebelum waktu backoff berlalu TIDAK boleh mengirim ulang.
  harness.advanceTime(50);
  await harness.batcher.flush();
  assertEqual(harness.sent.length, 1, 'flush sebelum delay backoff selesai tidak mengirim ulang');
  assertEqual(harness.scheduled.shift()?.delayMs, 50, 'sisa delay backoff dijadwalkan ulang 50ms');

  // Percobaan #2 pada t+100 -> gagal -> backoff 200ms
  harness.advanceTime(50);
  await harness.batcher.flush();
  assertEqual(harness.sent.length, 2, 'percobaan #2 dikirim setelah 100ms');
  assertEqual(harness.batcher.pendingCount(), 1, 'ACK masih ditahan setelah gagal #2');
  assertEqual(harness.scheduled.shift()?.delayMs, 200, 'backoff ke-2 adalah 200ms');

  // Percobaan #3 pada t+300 -> gagal -> backoff 400ms
  harness.advanceTime(200);
  await harness.batcher.flush();
  assertEqual(harness.sent.length, 3, 'percobaan #3 dikirim setelah 200ms');
  assertEqual(harness.batcher.pendingCount(), 1, 'ACK masih ditahan setelah gagal #3 (batas 3 lama tidak membuang)');
  assertEqual(harness.batcher.stats().droppedAfterRetries, 0, 'tidak dibuang pada percobaan #3');
  assertEqual(harness.scheduled.shift()?.delayMs, 400, 'backoff ke-3 adalah 400ms');

  // Percobaan #4 pada t+700 -> gagal -> raw 800ms dicap menjadi 500ms!
  harness.advanceTime(400);
  await harness.batcher.flush();
  assertEqual(harness.sent.length, 4, 'percobaan #4 dikirim');
  assertEqual(harness.batcher.pendingCount(), 1, 'ACK tetap ditahan setelah gagal #4');
  assertEqual(harness.scheduled.shift()?.delayMs, 500, 'backoff ke-4 dicap ke retryMaxDelayMs=500ms');

  // Percobaan #5 pada t+1200 -> gagal -> tetap dicap 500ms
  harness.advanceTime(500);
  await harness.batcher.flush();
  assertEqual(harness.sent.length, 5, 'percobaan #5 dikirim');
  assertEqual(harness.batcher.pendingCount(), 1, 'ACK tetap ditahan setelah gagal #5');
  assertEqual(harness.scheduled.shift()?.delayMs, 500, 'backoff ke-5 tetap dicap 500ms');

  // Percobaan #6 pada t+1700 -> BERHASIL!
  harness.advanceTime(500);
  await harness.batcher.flush();
  assertEqual(harness.sent.length, 6, 'percobaan #6 berhasil setelah >3 kegagalan');
  assertEqual(await ackPromise, true, 'promise terselesaikan true saat native akhirnya konfirmasi');
  assertEqual(harness.batcher.pendingCount(), 0, 'antrean kosong setelah konfirmasi native');
  assertEqual(harness.batcher.stats().sendFailures, 5, 'lima kegagalan tercatat');
  assertEqual(harness.batcher.stats().acknowledged, 1, 'satu ACK terkonfirmasi');
  assertEqual(harness.batcher.stats().droppedAfterRetries, 0, 'nol ACK dibuang');
}

async function testSendThrowsRetainsBeyondThreeAttemptsAndRecovers(): Promise<void> {
  let attempts = 0;
  let clock = 0;
  const delays: number[] = [];
  const batcher = createTikTokEventAckBatcher({
    send: async () => {
      attempts += 1;
      if (attempts <= 4) {
        throw new Error('webview terputus');
      }
      return true;
    },
    schedule: (_flush, delayMs) => {
      delays.push(delayMs);
    },
    now: () => clock,
    retryBaseDelayMs: 50,
    retryMaxDelayMs: 300,
  });

  const promise = batcher.record(5, 2);
  for (let i = 0; i < 4; i += 1) {
    await batcher.flush();
    assertEqual(batcher.pendingCount(), 1, `exception ke-${i + 1} tetap menahan ACK`);
    clock += delays[delays.length - 1];
  }
  await batcher.flush();
  assertEqual(attempts, 5, 'exception dicoba ulang >3 kali sampai native konfirmasi');
  assertEqual(await promise, true, 'promise sukses setelah pemulihan');
  assertEqual(batcher.pendingCount(), 0, 'antrean bersih setelah konfirmasi');
  assertEqual(batcher.stats().droppedAfterRetries, 0, 'tidak ada ACK yang dibuang');
}

async function testUnconfirmedAckNeverDroppedUntilSessionEnds(): Promise<void> {
  const harness = createHarness({
    failTimes: 999,
    retryBaseDelayMs: 50,
    retryMaxDelayMs: 200,
  });
  let settledValue: boolean | null = null;
  const promise = harness.batcher.record(9, 4).then((val) => {
    settledValue = val;
    return val;
  });

  for (let attempt = 0; attempt < 8; attempt += 1) {
    harness.scheduled.shift();
    await harness.batcher.flush();
    assertEqual(harness.batcher.pendingCount(), 1, `percobaan #${attempt + 1}: ACK belum terkonfirmasi masih ditahan`);
    assertEqual(harness.batcher.stats().droppedAfterRetries, 0, 'ACK tidak dibuang paksa');
    assertEqual(settledValue, null, 'promise belum resolve sebelum konfirmasi atau akhir sesi');
    harness.advanceTime(250);
  }

  harness.batcher.endSession(9);
  assertEqual(harness.batcher.pendingCount(), 0, 'ACK dibersihkan saat sesi berakhir');
  assertEqual(await promise, false, 'waiter ACK sesi berakhir di-resolve false');
}

async function testInFlightOldSessionAckNeverLeaksAfterSessionSwitch(): Promise<void> {
  let resolveOldSend!: (accepted: boolean) => void;
  const calls: SentCall[] = [];
  const batcher = createTikTokEventAckBatcher({
    send: (sessionId, sequences) => {
      calls.push({ sessionId, sequences: [...sequences] });
      if (sessionId === 7) {
        return new Promise<boolean>((resolve) => {
          resolveOldSend = resolve;
        });
      }
      return Promise.resolve(true);
    },
    schedule: () => undefined,
  });

  const oldPromise = batcher.record(7, 1);
  const flushingOld = batcher.flush();
  assertEqual(calls.length, 1, 'send sesi 7 sedang in-flight');

  // Sesi berganti ke 8 sebelum sesi 7 selesai dikirim.
  const newPromise = batcher.record(8, 1);
  resolveOldSend(true);
  await flushingOld;

  assertEqual(await oldPromise, false, 'konfirmasi terlambat sesi lama tidak boleh resolve true setelah pindah sesi');
  assertEqual(batcher.stats().staleDropped, 1, 'in-flight sesi lama dihitung stale');
  await batcher.flush();
  assertEqual(await newPromise, true, 'sesi baru tetap terkonfirmasi normal');
  assertEqual(batcher.stats().acknowledged, 1, 'hanya sesi baru yang dihitung acknowledged');
  assertEqual(calls.map((c) => c.sessionId).join(','), '7,8', 'sesi 8 dikirim terpisah setelah sesi 7');
}

async function testBatchSizeCap(): Promise<void> {
  const harness = createHarness();
  for (let sequence = 1; sequence <= 7; sequence += 1) {
    void harness.batcher.record(11, sequence);
  }
  await harness.batcher.flush();
  assertEqual(harness.sent.length, 3, 'tujuh event dikirim dalam tiga panggilan (cap 3)');
  assertEqual(
    harness.sent.map((call) => call.sequences.length).join(','),
    '3,3,1',
    'ukuran batch mengikuti cap'
  );
}

async function testInvalidSequenceIgnored(): Promise<void> {
  const harness = createHarness();
  const r1 = await harness.batcher.record(0, 5);
  const r2 = await harness.batcher.record(5, 0);
  const r3 = await harness.batcher.record(Number.NaN, 5);
  assertEqual(r1, false, 'session 0 ditolak');
  assertEqual(r2, false, 'sequence 0 ditolak');
  assertEqual(r3, false, 'NaN ditolak');
  assertEqual(harness.batcher.pendingCount(), 0, 'session/sequence tidak valid tidak di-ACK');
  await harness.batcher.flush();
  assertEqual(harness.sent.length, 0, 'tidak ada panggilan ACK untuk input tidak valid');
}

async function testResetClearsPending(): Promise<void> {
  const harness = createHarness();
  const promise = harness.batcher.record(7, 1);
  harness.batcher.reset();
  assertEqual(harness.batcher.pendingCount(), 0, 'reset membersihkan antrean ACK');
  assertEqual(await promise, false, 'waiter ACK yang di-reset resolve false');
  await harness.batcher.flush();
  assertEqual(harness.sent.length, 0, 'ACK yang dibatalkan tidak dikirim');
}

async function run(): Promise<void> {
  await testAckSuccessSendsOncePerWindow();
  await testDuplicateAckSuppressed();
  await testLateAckAfterSessionChangeDropped();
  await testExponentialBackoffMaxCapAndRecoveryAfterMoreThanThreeFailures();
  await testSendThrowsRetainsBeyondThreeAttemptsAndRecovers();
  await testUnconfirmedAckNeverDroppedUntilSessionEnds();
  await testInFlightOldSessionAckNeverLeaksAfterSessionSwitch();
  await testBatchSizeCap();
  await testInvalidSequenceIgnored();
  await testResetClearsPending();
  console.log('ALL_TIKTOK_EVENT_ACK_TESTS_PASSED');
}

await run().catch((error) => {
  console.error(error);
  process.exit(1);
});
