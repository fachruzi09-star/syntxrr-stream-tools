// Focused test: ACK event TikTok hanya dikirim connector setelah pemrosesan berhasil.
// Jalankan: bun run src/services/__tests__/tiktokConnectorAck.test.ts

import type {
  NativeTikTokRawEventPayload,
  NativeTikTokReplaySnapshot,
  NativeTikTokStatePayload,
} from '../nativeCompanionBridge';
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

function createHarness(options: { eventsSince?: TikTokTransportAdapter['getEventsSince'] } = {}) {
  const acks: AckCall[] = [];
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
    },
  };
  const connector = new TikTokLiveConnector(adapter, () => {});
  return {
    connector,
    acks,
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

function chat(sequence: number, content = 'halo'): NativeTikTokRawEventPayload {
  return {
    method: 'WebcastChatMessage',
    msgId: `msg_${sequence}`,
    username: 'penonton',
    content,
    nativeSessionId: 5,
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

  // Duplikat yang terbukti sudah diproses: ACK idempoten, tidak menambah ACK logis.
  harness.feed(chat(1));
  assertEqual(harness.ackCount(), 1, 'duplikat tidak menghasilkan ACK kedua');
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
  for (let tick = 0; tick < 80 && harness.ackCount() < 3; tick += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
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
}

async function run(): Promise<void> {
  await testDirectSuccessAcksOnce();
  await testInvalidPayloadNeverAcks();
  await testGapQueuedThenAckedAfterDrain();
  await testQueueOverflowNeverAcks();
  await testReplayDisplayOnlyDoesNotAck();
  console.log('ALL_TIKTOK_CONNECTOR_ACK_TESTS_PASSED');
}

run().catch((error) => {
  console.error(error);
  process.exit(1);
});
