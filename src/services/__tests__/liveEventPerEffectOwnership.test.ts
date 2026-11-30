// Tes deterministik ownership PER EFEK (TTS dan SFX terpisah) — revisi 26.
// Dijalankan via: tsx src/services/__tests__/liveEventPerEffectOwnership.test.ts
//
// Kontrak yang diuji:
//  - Keberhasilan satu efek tidak menutupi kegagalan efek lain.
//  - Kegagalan satu efek tidak memicu pengulangan efek yang sudah berhasil.
//  - UNKNOWN tidak memicu fallback berisiko (hanya saat native dijamin tidak menjalankan).
//  - disabled / not_configured bukan kegagalan dan tidak dijalankan JS.
//  - Dedup per event tetap berlaku lintas pengiriman ulang.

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

function freshOwnership(): LiveEventOwnership {
  const ownership = new LiveEventOwnership();
  ownership.beginSession(7);
  return ownership;
}

function runBothExecuted(): void {
  const ownership = freshOwnership();
  const decision = ownership.classifyLive(
    stamp({
      sequence: 1,
      mode: 'native_executed',
      applied: true,
      tts: 'executed',
      sfx: 'executed',
    })
  );
  assert(!decision.runTts, 'TTS executed natively is not repeated');
  assert(!decision.runSfx, 'SFX executed natively is not repeated');
  assert(decision.displayOnly, 'fully native event is display-only');
  assertEqual(decision.reason, 'native-already-executed', 'both executed reason');
}

function runTtsOkSfxFailed(): void {
  const ownership = freshOwnership();
  const decision = ownership.classifyLive(
    stamp({ sequence: 2, mode: 'native_executed', applied: true, tts: 'executed', sfx: 'failed' })
  );
  assert(!decision.runTts, 'successful native TTS is never repeated');
  assert(decision.runSfx, 'failed native SFX falls back to JS');
  assertEqual(decision.reason, 'native-partial-fallback:partial', 'partial fallback reason');
  assertEqual(ownership.snapshot().partialFallback, 1, 'partial fallback counted');
}

function runTtsFailedSfxOk(): void {
  const ownership = freshOwnership();
  const decision = ownership.classifyLive(
    stamp({ sequence: 3, mode: 'native_executed', applied: true, tts: 'failed', sfx: 'executed' })
  );
  assert(decision.runTts, 'failed native TTS falls back to JS');
  assert(!decision.runSfx, 'successful native SFX is never repeated');
}

function runBothFailed(): void {
  const ownership = freshOwnership();
  const decision = ownership.classifyLive(
    stamp({ sequence: 4, mode: 'native_executed', applied: false, tts: 'failed', sfx: 'failed' })
  );
  assert(decision.runTts && decision.runSfx, 'both failed effects fall back to JS');
}

function runExecutorsUnavailable(): void {
  const ownership = freshOwnership();
  const decision = ownership.classifyLive(
    stamp({
      sequence: 5,
      mode: 'native_fallback_js',
      applied: false,
      tts: 'unsupported',
      sfx: 'unsupported',
    })
  );
  assert(decision.runTts && decision.runSfx, 'unsupported executors fall back to JS');
  assertEqual(decision.reason, 'native-fallback-js', 'unsupported reason');
  assertEqual(ownership.snapshot().jsFallback, 1, 'js fallback counted');
}

function runDisabledEffects(): void {
  const ownership = freshOwnership();
  const decision = ownership.classifyLive(
    stamp({ sequence: 6, mode: 'native_suppressed', applied: false, tts: 'not_configured', sfx: 'not_configured' })
  );
  assert(!decision.runTts, 'disabled TTS is not run by JS');
  assert(!decision.runSfx, 'disabled SFX is not run by JS');
  assertEqual(decision.reason, 'native-suppressed', 'disabled reason');
  assertEqual(ownership.snapshot().nativeSuppressed, 1, 'suppressed counted');
}

function runNotConfiguredEffectOnly(): void {
  const ownership = freshOwnership();
  const decision = ownership.classifyLive(
    stamp({ sequence: 7, mode: 'native_executed', applied: true, tts: 'executed', sfx: 'not_configured' })
  );
  assert(!decision.runTts, 'executed TTS stays native');
  assert(!decision.runSfx, 'not_configured SFX is not a failure and is not run by JS');
  assert(decision.displayOnly, 'no fallback when the only remaining effect is not configured');
}

function runUnsupportedEffectOnly(): void {
  const ownership = freshOwnership();
  const decision = ownership.classifyLive(
    stamp({ sequence: 8, mode: 'native_executed', applied: true, tts: 'unsupported', sfx: 'executed' })
  );
  assert(decision.runTts, 'unsupported TTS falls back to JS');
  assert(!decision.runSfx, 'executed SFX is not repeated');
}

function runUnknownAfterNativeAttempt(): void {
  const ownership = freshOwnership();
  const decision = ownership.classifyLive(
    stamp({ sequence: 9, mode: 'native_executed', applied: true })
  );
  assert(!decision.runTts, 'UNKNOWN TTS does not risk duplicate native playback');
  assert(!decision.runSfx, 'UNKNOWN SFX does not risk duplicate native playback');
  assert(decision.displayOnly, 'UNKNOWN after native attempt is display-only');
}

function runUnknownWithoutNativeAttempt(): void {
  const ownership = freshOwnership();
  const decision = ownership.classifyLive(
    stamp({ sequence: 10, mode: 'native_fallback_js', applied: false })
  );
  assert(decision.runTts && decision.runSfx, 'UNKNOWN without native attempt leaves JS as owner');
}

function runLegacyPayloads(): void {
  const ownership = freshOwnership();

  const legacyExecuted = ownership.classifyLive(
    stamp({ sequence: 11, mode: 'native_executed', applied: true })
  );
  assert(!legacyExecuted.runSideEffects, 'legacy native_executed payload is not repeated');

  const legacyLive = ownership.classifyLive(stamp({ sequence: 12 }));
  assert(legacyLive.runTts && legacyLive.runSfx, 'legacy live payload keeps JS ownership');
  assertEqual(legacyLive.reason, 'live-foreground', 'legacy live reason');
}

function runDuplicateDeliveryPerEffect(): void {
  const ownership = freshOwnership();
  const first = ownership.classifyLive(
    stamp({ sequence: 13, mode: 'native_executed', applied: true, tts: 'executed', sfx: 'failed' })
  );
  assert(!first.runTts && first.runSfx, 'first delivery falls back for SFX only');

  const second = ownership.classifyLive(
    stamp({ sequence: 13, mode: 'native_executed', applied: true, tts: 'executed', sfx: 'failed' })
  );
  assert(!second.runTts && !second.runSfx, 'duplicate delivery repeats no effect');
  assertEqual(second.reason, 'duplicate', 'duplicate per-effect reason');
  assertEqual(ownership.snapshot().duplicate, 1, 'duplicate counted once');
}

function runReplayNeverTriggersEffects(): void {
  const ownership = freshOwnership();
  const replay = ownership.classifyReplay(
    stamp({ sequence: 14, mode: 'replay', tts: 'executed', sfx: 'failed' })
  );
  assert(!replay.runTts && !replay.runSfx, 'replay never triggers TTS or SFX');
  assert(replay.displayOnly, 'replay stays display-only even with failed statuses');
}

function main(): void {
  runBothExecuted();
  runTtsOkSfxFailed();
  runTtsFailedSfxOk();
  runBothFailed();
  runExecutorsUnavailable();
  runDisabledEffects();
  runNotConfiguredEffectOnly();
  runUnsupportedEffectOnly();
  runUnknownAfterNativeAttempt();
  runUnknownWithoutNativeAttempt();
  runLegacyPayloads();
  runDuplicateDeliveryPerEffect();
  runReplayNeverTriggersEffects();
  console.log(`ALL_LIVE_PER_EFFECT_TESTS_PASSED assertions=${assertions}`);
}

main();
