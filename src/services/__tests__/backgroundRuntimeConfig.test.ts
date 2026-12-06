// Unit test deterministik: mode ownership baru (native_suppressed / native_fallback_js),
// isolasi replay, anti-duplikasi, dan pemetaan konfigurasi settings -> aturan native.
// Dijalankan via: npx tsx src/services/__tests__/backgroundRuntimeConfig.test.ts

import {
  LiveEventOwnership,
  readNativeDeliveryStamp,
} from '../liveEventOwnership';
import {
  DEFAULT_BACKGROUND_CHAT_TEMPLATE,
  DEFAULT_BACKGROUND_GIFT_TEMPLATE,
  buildBackgroundRuntimeRules,
} from '../backgroundRuntimeConfig';
import { DEFAULT_TTS_CONFIG } from '../ttsService';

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

/** Aturan pengguna mematikan efek: JS tidak boleh menjalankan efek yang dimatikan. */
function runNativeSuppressedTests(): void {
  const ownership = new LiveEventOwnership();
  ownership.beginSession(7);
  ownership.setInteractive(false);

  const stamp = readNativeDeliveryStamp({
    nativeSessionId: 7,
    nativeSequence: 1,
    nativeDeliveryMode: 'native_suppressed',
    nativeSideEffectApplied: false,
    nativeRuntimeGeneration: 1,
  });
  const decision = ownership.classifyLive(stamp);
  assert(!decision.runSideEffects, 'suppressed event must not run JS effects');
  assertEqual(decision.reason, 'native-suppressed', 'suppressed reason reported');
  assert(ownership.isClaimed(7, 1), 'suppressed event still claimed exactly once');

  const retry = ownership.classifyLive(stamp);
  assert(!retry.runSideEffects, 'suppressed retry must not run effects');
  assertEqual(retry.reason, 'duplicate', 'suppressed retry is duplicate');
  assertEqual(ownership.snapshot().nativeSuppressed, 1, 'suppressed counter counts once');
}

/** Native gagal / executor tidak tersedia: JS wajib menjalankan efek, tepat sekali. */
function runNativeFallbackTests(): void {
  const ownership = new LiveEventOwnership();
  ownership.beginSession(7);
  ownership.setInteractive(false);

  const stamp = readNativeDeliveryStamp({
    nativeSessionId: 7,
    nativeSequence: 2,
    nativeDeliveryMode: 'native_fallback_js',
    nativeSideEffectApplied: false,
    nativeRuntimeGeneration: 1,
  });
  const decision = ownership.classifyLive(stamp);
  assert(decision.runSideEffects, 'fallback event must run JS effects');
  assertEqual(decision.reason, 'native-fallback-js', 'fallback reason reported');

  const retry = ownership.classifyLive(stamp);
  assert(!retry.runSideEffects, 'fallback retry must not duplicate TTS/SFX');
  assertEqual(retry.reason, 'duplicate', 'fallback retry is duplicate');
  assertEqual(ownership.snapshot().jsFallback, 1, 'fallback counter counts once');
}

/** Event yang sudah dijalankan native tidak boleh diulang, termasuk saat resume. */
function runNativeExecutedNoRepeatTests(): void {
  const ownership = new LiveEventOwnership();
  ownership.beginSession(7);
  ownership.setInteractive(false);

  const stamp = readNativeDeliveryStamp({
    nativeSessionId: 7,
    nativeSequence: 3,
    nativeDeliveryMode: 'native_executed',
    nativeSideEffectApplied: true,
    nativeRuntimeGeneration: 1,
  });
  assert(!ownership.classifyLive(stamp).runSideEffects, 'native executed blocks JS effects');

  ownership.setInteractive(true);
  const afterResume = ownership.classifyLive(stamp);
  assert(!afterResume.runSideEffects, 'resume must not replay native-executed event');
  assertEqual(afterResume.reason, 'duplicate', 'resume duplicate reported');
}

/** Replay hanya untuk tampilan: tidak menjalankan efek dan tidak mengklaim. */
function runReplayIsolationTests(): void {
  const ownership = new LiveEventOwnership();
  ownership.beginSession(7);
  ownership.setInteractive(true);

  const replay = ownership.classifyReplay(readNativeDeliveryStamp({
    nativeSessionId: 7,
    nativeSequence: 4,
    nativeRuntimeGeneration: 1,
  }));
  assert(!replay.runSideEffects, 'replay never runs side effects');
  assert(!ownership.isClaimed(7, 4), 'replay does not claim ownership');

  const live = ownership.classifyLive(readNativeDeliveryStamp({
    nativeSessionId: 7,
    nativeSequence: 4,
  }));
  assert(live.runSideEffects, 'replayed sequence can still be live once');
}

/** Nilai settings nyata harus sampai ke payload native tanpa ditimpa default. */
function runConfigMappingTests(): void {
  const disabled = buildBackgroundRuntimeRules({
    tts: { ...DEFAULT_TTS_CONFIG, enabled: false, readComments: false, readGifts: true },
  });
  assertEqual(disabled.enabled, false, 'disabled TTS mapped as disabled');
  assertEqual(disabled.readChat, false, 'readComments mapped to readChat');
  assertEqual(disabled.readGift, true, 'readGifts mapped to readGift');

  const configured = buildBackgroundRuntimeRules({
    tts: {
      ...DEFAULT_TTS_CONFIG,
      rate: 1.4,
      pitch: 1.2,
      language: 'en-US',
      readComments: true,
      readGifts: false,
    },
    giftSoundId: '  synth-coin  ',
    queue: false,
  });
  assertEqual(configured.rate, 1.4, 'rate preserved');
  assertEqual(configured.pitch, 1.2, 'pitch preserved');
  assertEqual(configured.language, 'en-US', 'language preserved');
  assertEqual(configured.readChat, true, 'chat reading preserved');
  assertEqual(configured.readGift, false, 'gift reading disabled preserved');
  assertEqual(configured.giftSoundId, 'synth-coin', 'gift sound id trimmed');
  assertEqual(configured.queue, false, 'queue preference preserved');
  assertEqual(configured.chatTemplate, DEFAULT_BACKGROUND_CHAT_TEMPLATE, 'default chat template');
  assertEqual(configured.giftTemplate, DEFAULT_BACKGROUND_GIFT_TEMPLATE, 'default gift template');

  const clamped = buildBackgroundRuntimeRules({ tts: { ...DEFAULT_TTS_CONFIG, rate: 9, pitch: 0.1 } });
  assertEqual(clamped.rate, 2, 'rate clamped to native range');
  assertEqual(clamped.pitch, 0.5, 'pitch clamped to native range');

  const defaults = buildBackgroundRuntimeRules({});
  assertEqual(defaults.enabled, true, 'empty input keeps native enabled');
  assertEqual(defaults.language, 'id-ID', 'empty input uses default language');
  assertEqual(defaults.volume, 0.9, 'empty input uses default TTS volume');
  assert(!('sfxVolume' in defaults), 'sfxVolume omitted when soundboardVolume is not passed');
  assertEqual(defaults.giftSoundId, '', 'no gift sound configured by default');

  const withVolumes = buildBackgroundRuntimeRules({
    tts: { ...DEFAULT_TTS_CONFIG, volume: 0.35 },
    soundboardVolume: 0.42,
  });
  assertEqual(withVolumes.volume, 0.35, 'TTS volume preserved');
  assertEqual(withVolumes.sfxVolume, 0.42, 'soundboard sfxVolume preserved');

  const clampedVolumes = buildBackgroundRuntimeRules({
    tts: { ...DEFAULT_TTS_CONFIG, volume: 0.01 },
    soundboardVolume: 2.5,
  });
  assertEqual(clampedVolumes.volume, 0.1, 'TTS volume clamped to min 0.1');
  assertEqual(clampedVolumes.sfxVolume, 1, 'soundboard sfxVolume clamped to max 1');

  // readDonations tidak dipetakan: runtime native belum punya executor donasi.
  const donations = buildBackgroundRuntimeRules({
    tts: { ...DEFAULT_TTS_CONFIG, readDonations: false },
  });
  assert(!('readDonations' in donations), 'donations intentionally not claimed by native rules');
}

function main(): void {
  runNativeSuppressedTests();
  runNativeFallbackTests();
  runNativeExecutedNoRepeatTests();
  runReplayIsolationTests();
  runConfigMappingTests();
  console.log(`ALL_BACKGROUND_RUNTIME_CONFIG_TESTS_PASSED assertions=${assertions}`);
}

main();
