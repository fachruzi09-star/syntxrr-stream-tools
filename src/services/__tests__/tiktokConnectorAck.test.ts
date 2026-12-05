// Focused test: ACK event TikTok hanya dikirim connector setelah pemrosesan berhasil,
// status processed dipisah dari status konfirmasi ACK native, duplikat memulihkan ACK
// tanpa mengulang TTS/SFX, dan ACK sesi lama tidak pernah bocor ke sesi baru.
// Jalankan: bun run src/services/__tests__/tiktokConnectorAck.test.ts

import type { StreamEvent } from '../../types';
import type {
  NativeTikTokRawEventPayload,
  NativeTikTokReplaySnapshot,
  NativeTikTokStatePayload,
} from '../nativeCompanionBridge';
import { createTikTokEventAckBatcher } from '../tiktokEventAck';
import {
  TikTokLiveConnector,
  type TikTokTransportAdapter,
} from '../tiktokLiveConnector';

function assert(condition: unknown, message: string): void {
  if (!condition) throw new Error(`Assertion failed: ${message}`);
}

function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (actual !== expected) {
    throw new Error(`Assertion failed (${message}): expected=${String(expected)} actual=${String(actual)}`);
  }
}

interface AckCall {
  sessionId: number;
  sequence: number;
}

function emptySnapshot(sessionId: number): NativeTikTokReplaySnapshot {
  return {
    sessionId,
    events: [],
    oldestSequence: 0,
    latestSequence: 0,
    overflow: false,
    droppedCount: 0,
    hasMore: false,
    sessionChanged: false,
  };
}

function createHarness(
  options: {
    eventsSince?: TikTokTransportAdapter['getEventsSince'];
    ackImpl?: TikTokTransportAdapter['acknowledgeEvent'];
  } = {}
) {
  const acks: AckCall[] = [];
  const emittedEvents: StreamEvent[] = [];
  let eventCallback: ((payload: NativeTikTokRawEventPayload) => void) | null = null;
  const adapter: TikTokTransportAdapter = {
    isSupported: () => true,
    connect: async () => ({ accepted: true }),
    disconnect: async () => ({ success: true }),
    getStatus: async () => null as NativeTikTokStatePayload | null,
    getEventsSince: options.eventsSince,
    onState: async () => ({ remove: async () => {} }),
    onEvent: async (cb) => {
      eventCallback = cb;
      return { remove: async () => {} };
    },
    acknowledgeEvent: (sessionId, sequence) => {
      acks.push({ sessionId, sequence });
      if (options.ackImpl) {
        return options.ackImpl(sessionId, sequence);
      }
      return true;
    },
  };
  const connector = new TikTokLiveConnector(adapter, (evt) => {
    emittedEvents.push(evt);
  });
  return {
    connector,
    acks,
    emittedEvents,
    feed(payload: NativeTikTokRawEventPayload): void {
      assert(eventCallback !== null, 'listener event terpasang');
      eventCallback!(payload);
    },
    ackCount(): number {
      return acks.length;
    },
    lastAck(): AckCall | undefined {
      return acks[acks.length - 1];
    },
  };
}

function chat(
  sequence: number,
  content = 'halo',
  sessionId = 5
): NativeTikTokRawEventPayload {
  return {
    method: 'WebcastChatMessage',
    msgId: `msg_${sessionId}_${sequence}`,
    username: 'penonton',
    content,
    nativeSessionId: sessionId,
    nativeSequence: sequence,
  };
}

async function testDirectSuccessAcksOnce(): Promise<void> {
  const harness = createHarness();
  await harness.connector.ensureListenersAttached();

  harness.feed(chat(1));
  assertEqual(harness.ackCount(), 1, 'pemrosesan langsung berhasil mengirim satu ACK');
  assertEqual(harness.lastAck()?.sessionId, 5, 'ACK membawa sessionId event');
  assertEqual(harness.lastAck()?.sequence, 1, 'ACK membawa sequence event');
  assertEqual(harness.emittedEvents.length, 1, 'event live dipublikasikan sekali');

  // Duplikat yang terbukti sudah diproses dan sudah dikonfirmasi native: tidak re-ACK & tidak re-emit.
  harness.feed(chat(1));
  assertEqual(harness.ackCount(), 1, 'duplikat setelah konfirmasi tidak menghasilkan ACK kedua');
  assertEqual(harness.emittedEvents.length, 1, 'duplikat tidak mengulang side effect');
}

async function testFailedAckAllowsDuplicateRecoveryWithoutRepeatingSideEffects(): Promise<void> {
  let attempt = 0;
  const harness = createHarness({
    ackImpl: () => {
      attempt += 1;
      if (attempt === 1) {
        throw new Error('bridge sementara terputus');
      }
      if (attempt === 2) {
        return false;
      }
      return true;
    },
  });
  await harness.connector.ensureListenersAttached();

  // Pengiriman awal: event diproses sekali (side effects & TTS/SFX aktif), namun ACK melempar.
  harness.feed(chat(1, 'pesan pertama'));
  assertEqual(harness.emittedEvents.length, 1, 'event awal diproses dan dipublikasikan sekali');
  assertEqual(harness.emittedEvents[0].ttsAllowed, true, 'event awal mengizinkan TTS sekali');
  assertEqual(harness.ackCount(), 1, 'percobaan ACK ke-1 dilakukan');

  // Pengiriman ulang #1 dari native: TIDAK boleh mengulang TTS/SFX, tetapi WAJIB memicu pemulihan ACK.
  harness.feed(chat(1, 'pesan pertama'));
  assertEqual(harness.emittedEvents.length, 1, 'duplikat pertama TIDAK memicu pemrosesan/TTS/SFX ulang');
  assertEqual(harness.ackCount(), 2, 'duplikat memicu percobaan pemulihan ACK ke-2');

  // Pengiriman ulang #2 dari native: attempt #2 mengembalikan false, jadi attempt #3 harus jalan dan konfirmasi.
  harness.feed(chat(1, 'pesan pertama'));
  assertEqual(harness.emittedEvents.length, 1, 'duplikat kedua tetap TIDAK memicu TTS/SFX ulang');
  assertEqual(harness.ackCount(), 3, 'duplikat memicu percobaan pemulihan ACK ke-3 hingga terkonfirmasi');

  // Setelah native mengonfirmasi (attempt 3 -> true), duplikat berikutnya tidak mengirim ACK lagi.
  harness.feed(chat(1, 'pesan pertama'));
  assertEqual(harness.emittedEvents.length, 1, 'duplikat setelah konfirmasi tidak mengulang efek');
  assertEqual(harness.ackCount(), 3, 'setelah konfirmasi native, duplikat tidak spam ACK');
}

async function testAsyncFalseOrRejectedAckRecoversOnDuplicateWithoutSideEffectRepeat(): Promise<void> {
  let attempt = 0;
  const harness = createHarness({
    ackImpl: async () => {
      attempt += 1;
      if (attempt === 1) {
        return false;
      }
      if (attempt === 2) {
        throw new Error('ipc timeout');
      }
      return true;
    },
  });
  await harness.connector.ensureListenersAttached();

  harness.feed(chat(1));
  assertEqual(harness.emittedEvents.length, 1, 'event awal diproses sekali');
  await new Promise((resolve) => setTimeout(resolve, 0));
  assertEqual(harness.ackCount(), 1, 'ACK async ke-1 tercatat');

  // Gagal async (false) -> belum confirmed -> duplikat memulihkan ACK tanpa mengulang event.
  harness.feed(chat(1));
  assertEqual(harness.emittedEvents.length, 1, 'duplikat tidak mengulang side effect');
  await new Promise((resolve) => setTimeout(resolve, 0));
  assertEqual(harness.ackCount(), 2, 'duplikat memicu percobaan async ke-2');

  // Gagal async (reject) -> belum confirmed -> duplikat memulihkan ACK sampai true.
  harness.feed(chat(1));
  assertEqual(harness.emittedEvents.length, 1, 'duplikat tidak mengulang side effect');
  await new Promise((resolve) => setTimeout(resolve, 0));
  assertEqual(harness.ackCount(), 3, 'duplikat memicu percobaan async ke-3 hingga confirmed');

  // Sudah confirmed true -> duplikat berikutnya tidak mengirim ACK lagi.
  harness.feed(chat(1));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assertEqual(harness.ackCount(), 3, 'setelah async confirmed true, duplikat tidak re-ACK');
}

async function testConnectorWithBatcherRetainsBeyondThreeFailuresAndNeverRepeatsSideEffects(): Promise<void> {
  let failuresRemaining = 4; // gagal 4 kali (>3), berhasil pada percobaan ke-5
  let nowMs = 0;
  const scheduledDelays: number[] = [];
  const nativeBatches: Array<{ sessionId: number; sequences: number[] }> = [];

  const batcher = createTikTokEventAckBatcher({
    send: async (sessionId, sequences) => {
      nativeBatches.push({ sessionId, sequences: [...sequences] });
      if (failuresRemaining > 0) {
        failuresRemaining -= 1;
        return false;
      }
      return true;
    },
    schedule: (_flush, delayMs) => {
      scheduledDelays.push(delayMs);
    },
    now: () => nowMs,
    retryBaseDelayMs: 100,
    retryMaxDelayMs: 500,
  });

  const harness = createHarness({
    ackImpl: (sessionId, sequence) => batcher.record(sessionId, sequence),
  });
  await harness.connector.ensureListenersAttached();

  harness.feed(chat(1, 'halo dunia'));
  assertEqual(harness.emittedEvents.length, 1, 'event dipublikasikan sekali');

  // Simulasikan 4 kegagalan kirim batcher dengan backoff eksponensial.
  for (let i = 0; i < 4; i += 1) {
    await batcher.flush();
    assertEqual(batcher.pendingCount(), 1, `ACK tetap ditahan pada kegagalan ke-${i + 1}`);
    assertEqual(batcher.stats().droppedAfterRetries, 0, 'batcher tidak membuang ACK');
    // Native mengirim ulang event saat ACK belum terkonfirmasi -> tidak ada TTS/SFX ganda!
    harness.feed(chat(1, 'halo dunia'));
    assertEqual(harness.emittedEvents.length, 1, 'redelivery saat retry ACK tidak menggandakan efek');
    nowMs += scheduledDelays[scheduledDelays.length - 1];
  }

  // Percobaan ke-5 berhasil mengonfirmasi native.
  await batcher.flush();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assertEqual(batcher.pendingCount(), 0, 'ACK selesai setelah konfirmasi ke-5');
  assertEqual(batcher.stats().acknowledged, 1, 'native menerima tepat 1 ACK');
  assertEqual(nativeBatches.length, 5, 'total 5 pengiriman ke native hingga terkonfirmasi');
  assertEqual(scheduledDelays.join(','), '0,100,200,400,500', 'urutan delay backoff eksponensial tepat');

  // Duplikat setelah terkonfirmasi tidak memicu batcher lagi.
  harness.feed(chat(1, 'halo dunia'));
  assertEqual(batcher.stats().recorded, 1, 'tidak ada ACK ulang setelah konfirmasi');
  assertEqual(harness.emittedEvents.length, 1, 'side effect tetap hanya 1 kali');
}

async function testOldSessionAckNeverLeaksIntoNewSession(): Promise<void> {
  let resolveSession5Ack!: (confirmed: boolean) => void;
  const calls: Array<{ sessionId: number; sequence: number }> = [];
  const harness = createHarness({
    ackImpl: (sessionId, sequence) => {
      calls.push({ sessionId, sequence });
      if (sessionId === 5) {
        return new Promise<boolean>((resolve) => {
          resolveSession5Ack = resolve;
        });
      }
      return true;
    },
  });
  await harness.connector.ensureListenersAttached();

  // Sesi 5 event 1 sedang menunggu konfirmasi ACK async.
  harness.feed(chat(1, 'sesi5', 5));
  assertEqual(calls.length, 1, 'ACK sesi 5 dikirim');
  assertEqual(harness.emittedEvents.length, 1, 'event sesi 5 diproses');

  // Sesi 6 dimulai sebelum konfirmasi sesi 5 tiba.
  harness.feed(chat(1, 'sesi6', 6));
  assertEqual(harness.emittedEvents.length, 2, 'event sesi 6 diproses');
  assertEqual(calls.length, 2, 'ACK sesi 6 dikirim terpisah');

  // Konfirmasi terlambat dari sesi 5 tiba SETELAH sesi 6 aktif.
  resolveSession5Ack(true);
  await new Promise((resolve) => setTimeout(resolve, 0));

  // Event terlambat dari sesi 5 ditolak (superseded) dan tidak pernah memicu ACK.
  harness.feed(chat(2, 'telat-sesi5', 5));
  assertEqual(harness.emittedEvents.length, 2, 'event sesi lama setelah pergantian sesi ditolak');
  assertEqual(calls.length, 2, 'event sesi lama tidak pernah di-ACK');

  // Event baru di sesi 6 tetap berjalan dan ter-ACK normal.
  harness.feed(chat(2, 'lanjut-sesi6', 6));
  assertEqual(harness.emittedEvents.length, 3, 'event berikutnya pada sesi 6 diproses');
  assertEqual(calls.length, 3, 'event berikutnya pada sesi 6 di-ACK normal');
  assertEqual(calls[2].sessionId, 6, 'ACK membawa sessionId 6');
  assertEqual(calls[2].sequence, 2, 'ACK membawa sequence 2');
}

async function testInvalidPayloadNeverAcks(): Promise<void> {
  const harness = createHarness();
  await harness.connector.ensureListenersAttached();

  harness.feed({ method: '   ', nativeSessionId: 5, nativeSequence: 1 });
  assertEqual(harness.ackCount(), 0, 'payload invalid tidak di-ACK');

  harness.feed({ method: 'WebcastChatMessage', content: 'x', nativeSessionId: 5, nativeSequence: 0 });
  assertEqual(harness.ackCount(), 0, 'event tanpa sequence valid tidak di-ACK');
}

async function testGapQueuedThenAckedAfterDrain(): Promise<void> {
  const gapGate: { release: (() => void) | null } = { release: null };
  let callCount = 0;
  const harness = createHarness({
    eventsSince: async () => {
      callCount += 1;
      if (callCount === 1) {
        return emptySnapshot(5);
      }
      await new Promise<void>((resolve) => {
        gapGate.release = resolve;
      });
      return {
        sessionId: 5,
        events: [chat(2, 'gap-terisi')],
        oldestSequence: 2,
        latestSequence: 2,
        overflow: false,
        droppedCount: 0,
        hasMore: false,
        sessionChanged: false,
      };
    },
  });
  await harness.connector.ensureListenersAttached();

  harness.feed(chat(1));
  assertEqual(harness.ackCount(), 1, 'event sequence 1 diproses dan di-ACK');

  harness.feed(chat(3));
  assertEqual(harness.ackCount(), 1, 'event yang masuk antrean gap TIDAK di-ACK');

  assert(gapGate.release !== null, 'drain menunggu recovery gap');
  gapGate.release?.();
  for (let tick = 0; tick < 80 && harness.ackCount() < 2; tick += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  await new Promise((resolve) => setTimeout(resolve, 10));
  const sequences = harness.acks.map((call) => call.sequence).sort((a, b) => a - b);
  // Sequence 2 dipulihkan lewat replay (display-only) sehingga TIDAK di-ACK; sequence 3
  // yang menunggu antrean baru di-ACK setelah drain berhasil memprosesnya.
  assertEqual(
    sequences.join(','),
    '1,3',
    'event antrean di-ACK hanya setelah drain berhasil memprosesnya, replay tidak di-ACK'
  );
}

async function testQueueOverflowNeverAcks(): Promise<void> {
  const gapGate: { release: (() => void) | null } = { release: null };
  let callCount = 0;
  const harness = createHarness({
    eventsSince: async () => {
      callCount += 1;
      if (callCount === 1) {
        return emptySnapshot(5);
      }
      // Drain gap tertahan: antrean dipaksa meluap sebelum ada event diproses.
      await new Promise<void>((resolve) => {
        gapGate.release = resolve;
      });
      return emptySnapshot(5);
    },
  });
  await harness.connector.ensureListenersAttached();

  for (let sequence = 100; sequence < 400; sequence += 1) {
    harness.feed(chat(sequence));
  }
  await new Promise((resolve) => setTimeout(resolve, 0));
  assertEqual(harness.ackCount(), 0, 'event yang dibuang karena antrean penuh tidak di-ACK');

  // Lepaskan drain supaya tidak ada promise menggantung di akhir tes.
  gapGate.release?.();
  await new Promise((resolve) => setTimeout(resolve, 20));
}

async function testReplayDisplayOnlyDoesNotAck(): Promise<void> {
  const replayEvent: NativeTikTokRawEventPayload = {
    ...chat(1, 'replay'),
    nativeDeliveryMode: 'replay',
  };
  const harness = createHarness({
    eventsSince: async () => ({
      sessionId: 5,
      events: [replayEvent],
      oldestSequence: 1,
      latestSequence: 1,
      overflow: false,
      droppedCount: 0,
      hasMore: false,
      sessionChanged: false,
    }),
  });

  await harness.connector.ensureListenersAttached();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assertEqual(harness.ackCount(), 0, 'replay display-only tidak menyelesaikan ACK JS_OWED');

  // Payload langsung bertanda replay juga tidak boleh memicu ACK.
  harness.feed({ ...chat(1, 'replay-direct'), nativeDeliveryMode: 'replay' });
  assertEqual(harness.ackCount(), 0, 'payload replay langsung tidak di-ACK');
}

async function run(): Promise<void> {
  await testDirectSuccessAcksOnce();
  await testFailedAckAllowsDuplicateRecoveryWithoutRepeatingSideEffects();
  await testAsyncFalseOrRejectedAckRecoversOnDuplicateWithoutSideEffectRepeat();
  await testConnectorWithBatcherRetainsBeyondThreeFailuresAndNeverRepeatsSideEffects();
  await testOldSessionAckNeverLeaksIntoNewSession();
  await testInvalidPayloadNeverAcks();
  await testGapQueuedThenAckedAfterDrain();
  await testQueueOverflowNeverAcks();
  await testReplayDisplayOnlyDoesNotAck();
  console.log('ALL_TIKTOK_CONNECTOR_ACK_TESTS_PASSED');
}

await run().catch((error) => {
  console.error(error);
  process.exit(1);
});
