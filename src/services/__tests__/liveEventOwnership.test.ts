// Unit test deterministik untuk LiveEventOwnership (sisi TypeScript).
// Dijalankan via: bun run src/services/__tests__/liveEventOwnership.test.ts

import {
  LiveEventOwnership,
  OWNERSHIP_LEDGER_CAPACITY,
  normalizeDeliveryMode,
  readNativeDeliveryStamp,
} from '../liveEventOwnership';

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

function runStampParsingTests(): void {
  const stamp = readNativeDeliveryStamp({
    nativeSessionId: 7,
    nativeSequence: 12,
    nativeDeliveryMode: 'native_executed',
    nativeSideEffectApplied: true,
    nativeRuntimeGeneration: 3,
  });
  assertEqual(stamp.sessionId, 7, 'stamp reads session id');
  assertEqual(stamp.sequence, 12, 'stamp reads sequence');
  assertEqual(stamp.mode, 'native_executed', 'stamp reads delivery mode');
  assert(stamp.sideEffectApplied, 'stamp reads side effect flag');
  assertEqual(stamp.runtimeGeneration, 3, 'stamp reads runtime generation');

  const legacy = readNativeDeliveryStamp({ nativeSequence: 1 });
  assertEqual(legacy.sessionId, null, 'legacy payload has no session');
  assertEqual(legacy.mode, 'live', 'unknown mode normalizes to live');
  assertEqual(normalizeDeliveryMode('replay'), 'replay', 'replay mode preserved');
  assertEqual(normalizeDeliveryMode(undefined), 'live', 'missing mode defaults to live');
}

function runForegroundTests(): void {
  const ownership = new LiveEventOwnership();
  ownership.beginSession(7);

  const decision = ownership.classifyLive(readNativeDeliveryStamp({ nativeSessionId: 7, nativeSequence: 1 }));
  assert(decision.runSideEffects, 'foreground event runs side effects in JS');
  assert(decision.runCommands, 'foreground event allows chat commands');
  assert(!decision.displayOnly, 'foreground event is not display-only');
  assertEqual(decision.reason, 'live-foreground', 'foreground reason');
}

function runBackgroundTests(): void {
  const ownership = new LiveEventOwnership();
  ownership.beginSession(7);
  ownership.setInteractive(false);

  const decision = ownership.classifyLive(readNativeDeliveryStamp({ nativeSessionId: 7, nativeSequence: 2 }));
  assert(!decision.runSideEffects, 'background event never runs JS side effects');
  assert(decision.runCommands, 'background live event still allows chat commands');
  assert(decision.displayOnly, 'background event is display-only');
  assertEqual(decision.reason, 'webview-not-interactive', 'background reason');
}

function runNativeExecutedTests(): void {
  const ownership = new LiveEventOwnership();
  ownership.beginSession(7);

  const decision = ownership.classifyLive(
    readNativeDeliveryStamp({
      nativeSessionId: 7,
      nativeSequence: 3,
      nativeDeliveryMode: 'native_executed',
      nativeSideEffectApplied: true,
    })
  );
  assert(!decision.runSideEffects, 'native-executed event is not replayed by JS');
  assert(decision.runCommands, 'native-executed live event still allows JS chat commands');
  assertEqual(decision.reason, 'native-already-executed', 'native executed reason');
}

function runTransitionIdempotenceTests(): void {
  const ownership = new LiveEventOwnership();
  ownership.beginSession(7);

  const live = ownership.classifyLive(readNativeDeliveryStamp({ nativeSessionId: 7, nativeSequence: 10 }));
  assert(live.runSideEffects, 'transition: first foreground live allowed');

  ownership.setInteractive(false);
  const background = ownership.classifyLive(readNativeDeliveryStamp({ nativeSessionId: 7, nativeSequence: 11 }));
  assert(background.displayOnly, 'transition: background event display-only');

  ownership.setInteractive(true);
  const duplicate = ownership.classifyLive(readNativeDeliveryStamp({ nativeSessionId: 7, nativeSequence: 11 }));
  assert(!duplicate.runSideEffects, 'transition: duplicate after resume does not re-run');
  assert(!duplicate.runCommands, 'transition: duplicate after resume does not re-run commands');
  assertEqual(duplicate.reason, 'duplicate', 'transition: duplicate reason');

  const duplicateLive = ownership.classifyLive(readNativeDeliveryStamp({ nativeSessionId: 7, nativeSequence: 10 }));
  assert(!duplicateLive.runSideEffects, 'transition: earlier live event stays claimed');
}

function runCatchUpTests(): void {
  const ownership = new LiveEventOwnership();
  ownership.beginSession(7);
  ownership.setInteractive(false);
  ownership.classifyLive(readNativeDeliveryStamp({ nativeSessionId: 7, nativeSequence: 20 }));
  ownership.setInteractive(true);

  assert(ownership.isCatchUpPending(), 'catch-up pending after returning to foreground');

  // Revisi 26: backlog datang lewat channel replay (display-only), bukan lewat channel LIVE.
  const backlog = ownership.classifyReplay(
    readNativeDeliveryStamp({ nativeSessionId: 7, nativeSequence: 21, nativeDeliveryMode: 'replay' })
  );
  assert(!backlog.runSideEffects, 'catch-up backlog does not run side effects');
  assertEqual(backlog.reason, 'replay-display-only', 'catch-up backlog reason');

  // Event LIVE baru tetap diproses walau catch-up masih pending.
  const liveDuringCatchUp = ownership.classifyLive(
    readNativeDeliveryStamp({ nativeSessionId: 7, nativeSequence: 22 })
  );
  assert(liveDuringCatchUp.runSideEffects, 'fresh live event during catch-up still owned by JS');
  assertEqual(liveDuringCatchUp.reason, 'live-during-catch-up', 'live during catch-up reason');

  ownership.noteDelivered(7, 21);
  assert(ownership.finishCatchUpIfDelivered(21), 'catch-up closes once backlog delivered');
  const fresh = ownership.classifyLive(readNativeDeliveryStamp({ nativeSessionId: 7, nativeSequence: 23 }));
  assert(fresh.runSideEffects, 'fresh live event after catch-up owned by JS');
  assertEqual(fresh.reason, 'live-foreground', 'post catch-up reason');
}

function runReplayTests(): void {
  const ownership = new LiveEventOwnership();
  ownership.beginSession(7);

  const replay = ownership.classifyReplay(
    readNativeDeliveryStamp({ nativeSessionId: 7, nativeSequence: 5, nativeDeliveryMode: 'replay' })
  );
  assert(!replay.runSideEffects, 'replay never runs side effects');
  assert(!replay.runCommands, 'replay never runs commands');
  assert(replay.displayOnly, 'replay is display-only');
  assertEqual(replay.reason, 'replay-display-only', 'replay reason');
  assert(!ownership.isClaimed(7, 5), 'replay does not claim ownership');

  const liveAfterReplay = ownership.classifyLive(readNativeDeliveryStamp({ nativeSessionId: 7, nativeSequence: 5 }));
  assert(liveAfterReplay.runSideEffects, 'replayed sequence can still run once as live');
  assert(liveAfterReplay.runCommands, 'replayed sequence runs commands once as live');

  const replayPayloadAsLive = ownership.classifyLive(
    readNativeDeliveryStamp({ nativeSessionId: 7, nativeSequence: 6, nativeDeliveryMode: 'replay' })
  );
  assert(!replayPayloadAsLive.runSideEffects, 'replay payload delivered on live channel stays display-only');
  assert(!replayPayloadAsLive.runCommands, 'replay payload on live channel never runs commands');
}

function runStaleSessionTests(): void {
  const ownership = new LiveEventOwnership();
  ownership.beginSession(9);

  const stale = ownership.classifyLive(readNativeDeliveryStamp({ nativeSessionId: 8, nativeSequence: 3 }));
  assert(!stale.runSideEffects, 'stale session event display-only');
  assert(!stale.runCommands, 'stale session event never runs commands');
  assertEqual(stale.reason, 'stale-session', 'stale session reason');
  assertEqual(ownership.getCurrentSessionId(), 9, 'current session unchanged by stale event');

  const generationBefore = ownership.getSessionGeneration();
  ownership.classifyLive(readNativeDeliveryStamp({ nativeSessionId: 11, nativeSequence: 1 }));
  assert(ownership.getSessionGeneration() > generationBefore, 'newer session bumps generation');
  assertEqual(ownership.getCurrentSessionId(), 11, 'newer session adopted');
}

function runLedgerBoundTests(): void {
  const ownership = new LiveEventOwnership();
  ownership.beginSession(7);

  for (let sequence = 1; sequence <= OWNERSHIP_LEDGER_CAPACITY + 100; sequence++) {
    ownership.classifyLive(readNativeDeliveryStamp({ nativeSessionId: 7, nativeSequence: sequence }));
  }

  const snapshot = ownership.snapshot();
  assertEqual(snapshot.ledgerSize, OWNERSHIP_LEDGER_CAPACITY, 'ledger bounded at capacity');
  assert(!ownership.isClaimed(7, 1), 'oldest claim evicted');
  assert(ownership.isClaimed(7, OWNERSHIP_LEDGER_CAPACITY + 100), 'newest claim retained');
}

function runUnstampedLegacyTests(): void {
  const ownership = new LiveEventOwnership();
  const foreground = ownership.classifyLive(readNativeDeliveryStamp({}));
  assert(foreground.runSideEffects, 'unstamped legacy event runs in foreground');
  assert(foreground.runCommands, 'unstamped legacy event allows commands in foreground');
  assertEqual(foreground.reason, 'unstamped-live', 'unstamped legacy reason');

  ownership.setInteractive(false);
  const background = ownership.classifyLive(readNativeDeliveryStamp({}));
  assert(!background.runSideEffects, 'unstamped event in background is display-only');
  assert(background.runCommands, 'unstamped live event in background still allows commands');
  assertEqual(background.reason, 'unstamped-background', 'unstamped background reason');
}

function main(): void {
  runStampParsingTests();
  runForegroundTests();
  runBackgroundTests();
  runNativeExecutedTests();
  runTransitionIdempotenceTests();
  runCatchUpTests();
  runReplayTests();
  runStaleSessionTests();
  runLedgerBoundTests();
  runUnstampedLegacyTests();
  console.log(`ALL_LIVE_EVENT_OWNERSHIP_TESTS_PASSED assertions=${assertions}`);
}

main();
