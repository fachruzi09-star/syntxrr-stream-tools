// Focused test: ACK event TikTok batcher (dedupe, sesi, retry) untuk kontrak JS_OWED -> JS_OWNED.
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

function createHarness(options: { failTimes?: number } = {}) {
  const sent: SentCall[] = [];
  const scheduled: Array<() => void> = [];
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
    schedule: (flush) => {
      scheduled.push(flush);
    },
    maxBatchSize: 3,
    maxSendAttempts: 3,
  });
  return {
    batcher,
    sent,
    runScheduled(): void {
      const callbacks = scheduled.splice(0, scheduled.length);
      for (const callback of callbacks) callback();
    },
    get scheduledCount(): number {
      return scheduled.length;
    },
  };
}

async function testAckSuccessSendsOncePerWindow(): Promise<void> {
  const harness = createHarness();
  harness.batcher.record(7, 10);
  harness.batcher.record(7, 11);
  assertEqual(harness.batcher.pendingCount(), 2, 'dua event menunggu ACK');
  assertEqual(harness.scheduledCount, 1, 'flush dijadwalkan sekali per window');
  await harness.batcher.flush();
  assertEqual(harness.sent.length, 1, 'satu panggilan ACK untuk satu sesi');
  assertEqual(harness.sent[0].sessionId, 7, 'sessionId ikut terkirim');
  assertEqual(harness.sent[0].sequences.join(','), '10,11', 'sequence ikut terkirim berurutan');
  assertEqual(harness.batcher.pendingCount(), 0, 'tidak ada ACK tertunda setelah sukses');
  assertEqual(harness.batcher.stats().acknowledged, 2, 'statistik acknowledged');
}

async function testDuplicateAckSuppressed(): Promise<void> {
  const harness = createHarness();
  harness.batcher.record(7, 10);
  harness.batcher.record(7, 10);
  harness.batcher.record(7, 10);
  assertEqual(harness.batcher.stats().duplicatesSuppressed, 2, 'duplikat ditekan');
  await harness.batcher.flush();
  assertEqual(harness.sent.length, 1, 'hanya satu ACK dikirim untuk sequence duplikat');
  assertEqual(harness.sent[0].sequences.join(','), '10', 'sequence duplikat tidak dikirim dua kali');
}

async function testLateAckAfterSessionChangeDropped(): Promise<void> {
  const harness = createHarness();
  harness.batcher.record(7, 10);
  harness.batcher.record(8, 11);
  assertEqual(harness.batcher.stats().staleDropped, 1, 'ACK sesi lama dibuang saat sesi berganti');
  await harness.batcher.flush();
  assertEqual(harness.sent.length, 1, 'hanya sesi baru yang di-ACK');
  assertEqual(harness.sent[0].sessionId, 8, 'ACK membawa sesi baru');
  harness.batcher.record(7, 12);
  await harness.batcher.flush();
  assertEqual(harness.sent.length, 1, 'ACK untuk sesi lama setelah pergantian tidak dikirim');
  assertEqual(harness.batcher.stats().staleDropped, 2, 'ACK sesi lama dihitung stale');
}

async function testSendFailureRetriesThenSucceeds(): Promise<void> {
  const harness = createHarness({ failTimes: 1 });
  harness.batcher.record(3, 1);
  await harness.batcher.flush();
  assertEqual(harness.sent.length, 2, 'pengiriman gagal dicoba ulang');
  assertEqual(harness.batcher.pendingCount(), 0, 'ACK terkirim pada percobaan kedua');
  assertEqual(harness.batcher.stats().sendFailures, 1, 'kegagalan tercatat');
  assertEqual(harness.batcher.stats().acknowledged, 1, 'ACK akhirnya diterima native');
}

async function testSendThrowsKeepsPending(): Promise<void> {
  const attempts: number[] = [];
  let throwOnce = true;
  const batcher = createTikTokEventAckBatcher({
    send: async () => {
      attempts.push(1);
      if (throwOnce) {
        throwOnce = false;
        throw new Error('webview terputus');
      }
      return true;
    },
    schedule: () => undefined,
  });
  batcher.record(5, 2);
  await batcher.flush();
  assertEqual(attempts.length, 2, 'exception diperlakukan sebagai kegagalan dan dicoba ulang');
  assertEqual(batcher.pendingCount(), 0, 'ACK terkirim setelah pemulihan');
}

async function testRetriesAreBounded(): Promise<void> {
  const harness = createHarness({ failTimes: 99 });
  harness.batcher.record(9, 4);
  await harness.batcher.flush();
  assertEqual(harness.sent.length, 3, 'percobaan ACK dibatasi maxSendAttempts');
  assertEqual(harness.batcher.stats().droppedAfterRetries, 1, 'ACK yang gagal permanen dibuang');
  assertEqual(harness.batcher.pendingCount(), 0, 'antrean ACK tidak tumbuh tanpa batas');
}

async function testBatchSizeCap(): Promise<void> {
  const harness = createHarness();
  for (let sequence = 1; sequence <= 7; sequence += 1) {
    harness.batcher.record(11, sequence);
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
  harness.batcher.record(0, 5);
  harness.batcher.record(5, 0);
  harness.batcher.record(Number.NaN, 5);
  assertEqual(harness.batcher.pendingCount(), 0, 'session/sequence tidak valid tidak di-ACK');
  await harness.batcher.flush();
  assertEqual(harness.sent.length, 0, 'tidak ada panggilan ACK untuk input tidak valid');
}

async function testResetClearsPending(): Promise<void> {
  const harness = createHarness();
  harness.batcher.record(7, 1);
  harness.batcher.reset();
  assertEqual(harness.batcher.pendingCount(), 0, 'reset membersihkan antrean ACK');
  await harness.batcher.flush();
  assertEqual(harness.sent.length, 0, 'ACK yang dibatalkan tidak dikirim');
}

async function run(): Promise<void> {
  await testAckSuccessSendsOncePerWindow();
  await testDuplicateAckSuppressed();
  await testLateAckAfterSessionChangeDropped();
  await testSendFailureRetriesThenSucceeds();
  await testSendThrowsKeepsPending();
  await testRetriesAreBounded();
  await testBatchSizeCap();
  await testInvalidSequenceIgnored();
  await testResetClearsPending();
  console.log('ALL_TIKTOK_EVENT_ACK_TESTS_PASSED');
}

run().catch((error) => {
  console.error(error);
  process.exit(1);
});
