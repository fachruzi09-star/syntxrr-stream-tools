// Tes deterministik catch-up LIVE vs replay (revisi 26).
// Dijalankan via: tsx src/services/__tests__/liveEventCatchUpOwnership.test.ts
//
// Kontrak yang diuji:
//  1. LIVE baru tetap diproses walau catchUpPending true.
//  2. Replay/backlog hanya untuk tampilan dan histori.
//  3. LIVE di antara dua batch replay tidak hilang dan tidak dieksekusi dua kali.
//  4. Catch-up hanya ditutup setelah backlog benar-benar diserahkan + dikonfirmasi.
//  5. Replay yang gagal tidak menahan LIVE berikutnya.
//  6. Grace timer bukan bukti backlog selesai.

import { LiveEventOwnership, readNativeDeliveryStamp } from '../liveEventOwnership';

let assertions = 0;

function assert(condition: unknown, message: string): void {
  assertions++;
  if (!condition) {
    throw new Error(`FAILED: ${message}`);
  }
}

function assertEqual<T>(actual: T, expected: T, message: string): void {
  assertions++;
  if (actual !== expected) {
    throw new Error(`FAILED: ${message} (expected ${String(expected)}, got ${String(actual)})`);
  }
}

function stamp(overrides: {
  sessionId?: number;
  sequence?: number;
  mode?: string;
  applied?: boolean;
  tts?: string;
  sfx?: string;
}): ReturnType<typeof readNativeDeliveryStamp> {
  return readNativeDeliveryStamp({
    nativeSessionId: overrides.sessionId ?? 7,
    nativeSequence: overrides.sequence,
    nativeDeliveryMode: overrides.mode,
    nativeSideEffectApplied: overrides.applied,
    nativeTtsStatus: overrides.tts,
    nativeSfxStatus: overrides.sfx,
  });
}

/** Menyiapkan kondisi: sesi berjalan, background episode, lalu kembali ke foreground. */
function withPendingCatchUp(): LiveEventOwnership {
  const ownership = new LiveEventOwnership();
  ownership.beginSession(7);
  ownership.setInteractive(false);
  ownership.classifyLive(stamp({ sequence: 10 }));
  ownership.noteDelivered(7, 10);
  ownership.setInteractive(true);
  assert(ownership.isCatchUpPending(), 'catch-up pending after foreground transition');
  return ownership;
}

function runLiveDuringCatchUp(): void {
  const ownership = withPendingCatchUp();

  const live = ownership.classifyLive(stamp({ sequence: 11 }));
  assert(live.runSideEffects, 'LIVE during catch-up runs side effects');
  assert(live.runTts && live.runSfx, 'LIVE during catch-up owns both effects');
  assertEqual(live.reason, 'live-during-catch-up', 'LIVE during catch-up reason');
  assert(ownership.isCatchUpPending(), 'catch-up still pending while backlog remains');
}

function runReplayDuringCatchUp(): void {
  const ownership = withPendingCatchUp();

  const replay = ownership.classifyReplay(stamp({ sequence: 5, mode: 'replay' }));
  assert(!replay.runSideEffects, 'replay during catch-up has no side effects');
  assert(replay.displayOnly, 'replay during catch-up is display-only');
  assertEqual(replay.reason, 'replay-display-only', 'replay during catch-up reason');
  assert(!ownership.isClaimed(7, 5), 'replay does not claim ownership');
}

function runLiveBetweenReplayBatches(): void {
  const ownership = withPendingCatchUp();

  ownership.classifyReplay(stamp({ sequence: 11, mode: 'replay' }));
  ownership.noteDelivered(7, 11);
  const live = ownership.classifyLive(stamp({ sequence: 12 }));
  assert(live.runSideEffects, 'LIVE between replay batches runs once');
  ownership.classifyReplay(stamp({ sequence: 13, mode: 'replay' }));
  ownership.noteDelivered(7, 13);

  const duplicate = ownership.classifyLive(stamp({ sequence: 12 }));
  assert(!duplicate.runSideEffects, 'LIVE between batches is not executed twice');
  assertEqual(duplicate.reason, 'duplicate', 'LIVE between batches duplicate reason');
}

function runLiveAfterReplayFinished(): void {
  const ownership = withPendingCatchUp();

  ownership.classifyReplay(stamp({ sequence: 11, mode: 'replay' }));
  ownership.classifyReplay(stamp({ sequence: 12, mode: 'replay' }));
  ownership.noteDelivered(7, 12);
  assert(ownership.finishCatchUpIfDelivered(12), 'catch-up closes after replay drained');
  assert(!ownership.isCatchUpPending(), 'catch-up no longer pending');

  const live = ownership.classifyLive(stamp({ sequence: 13 }));
  assert(live.runSideEffects, 'LIVE after replay finished runs side effects');
  assertEqual(live.reason, 'live-foreground', 'LIVE after replay reason');
}

function runDuplicateAndStaleAcrossTransitions(): void {
  const ownership = withPendingCatchUp();

  const first = ownership.classifyLive(stamp({ sequence: 20 }));
  assert(first.runSideEffects, 'first delivery of LIVE event runs');
  const second = ownership.classifyLive(stamp({ sequence: 20 }));
  assert(!second.runSideEffects, 'duplicate LIVE delivery does not re-run');
  assertEqual(second.reason, 'duplicate', 'duplicate reason after transition');

  const stale = ownership.classifyLive(stamp({ sessionId: 6, sequence: 21 }));
  assert(!stale.runSideEffects, 'stale session LIVE event has no side effects');
  assertEqual(stale.reason, 'stale-session', 'stale session reason');
  assertEqual(ownership.getCurrentSessionId(), 7, 'stale event does not steal session');

  const generationBefore = ownership.getSessionGeneration();
  ownership.beginSession(8);
  assert(ownership.getSessionGeneration() > generationBefore, 'genuine new session bumps generation');
  const fresh = ownership.classifyLive(stamp({ sessionId: 8, sequence: 21 }));
  assert(fresh.runSideEffects, 'new session event runs after explicit session begin');
}

function runDelayedAndFailedCatchUp(): void {
  const ownership = withPendingCatchUp();

  ownership.noteDelivered(7, 30);
  assert(!ownership.finishCatchUpIfDelivered(40), 'delayed catch-up not closed while backlog remains');
  assert(ownership.isCatchUpPending(), 'catch-up stays pending with missing backlog');

  // Replay yang gagal dinormalisasi tetap dicatat terkirim oleh connector: kegagalan
  // replay tidak boleh menahan LIVE berikutnya.
  ownership.noteDelivered(7, 40);
  assert(ownership.finishCatchUpIfDelivered(40), 'failed replay still lets catch-up close');

  const live = ownership.classifyLive(stamp({ sequence: 41 }));
  assert(live.runSideEffects, 'LIVE after failed replay runs side effects');
}

function runGraceTimerIsNotProof(): void {
  const ownership = withPendingCatchUp();

  // Waktu berjalan (grace timer habis) tidak mengubah cursor pengiriman.
  for (let i = 0; i < 5; i++) {
    assert(!ownership.finishCatchUpIfDelivered(99), 'grace timer alone never closes catch-up');
  }
  assert(ownership.isCatchUpPending(), 'catch-up remains pending without delivered backlog');
  assertEqual(ownership.getDeliveredThrough(), 10, 'delivered cursor unchanged by timers');
}

function runForegroundWhileCatchUpRunning(): void {
  const ownership = withPendingCatchUp();

  ownership.setInteractive(true);
  assert(ownership.isCatchUpPending(), 'repeated foreground keeps catch-up pending');

  ownership.classifyReplay(stamp({ sequence: 11, mode: 'replay' }));
  ownership.noteDelivered(7, 11);
  const live = ownership.classifyLive(stamp({ sequence: 12 }));
  assert(live.runSideEffects, 'LIVE after repeated foreground still runs');
  assert(ownership.finishCatchUpIfDelivered(12), 'catch-up closes on real delivered cursor');
}

function main(): void {
  runLiveDuringCatchUp();
  runReplayDuringCatchUp();
  runLiveBetweenReplayBatches();
  runLiveAfterReplayFinished();
  runDuplicateAndStaleAcrossTransitions();
  runDelayedAndFailedCatchUp();
  runGraceTimerIsNotProof();
  runForegroundWhileCatchUpRunning();
  console.log(`ALL_LIVE_CATCH_UP_TESTS_PASSED assertions=${assertions}`);
}

main();
