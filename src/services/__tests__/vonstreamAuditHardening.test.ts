// Regression test suite covering P0/P1/P2 hardening derived from the Vonstream v1.1.0 comparative audit.
// Run via: bun run src/services/__tests__/vonstreamAuditHardening.test.ts

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { YouTubeService } from '../youtubeService';
import {
  normalizeModeBStreamSnapshot,
  type StartModeBStreamOptions,
} from '../nativeStreamingBridge';
import { prepareAndStartModeBStream } from '../modeBController';
import { DEFAULT_SETTINGS, DEFAULT_STUDIO_ELEMENTS } from '../storage';

let assertions = 0;

function assert(condition: unknown, message: string): void {
  assertions += 1;
  if (!condition) {
    throw new Error(`Assertion failed: ${message}`);
  }
}

function assertEqual<T>(actual: T, expected: T, message: string): void {
  assertions += 1;
  if (actual !== expected) {
    throw new Error(`Assertion failed (${message}): expected=${String(expected)} actual=${String(actual)}`);
  }
}

async function runTests(): Promise<void> {
  // 1. YouTubeService works cleanly without browser DOM document and encodes/decodes safely
  const originalFetch = globalThis.fetch;
  try {
    (globalThis as Record<string, unknown>).fetch = async () =>
      new Response(
        JSON.stringify({
          items: [
            {
              id: { videoId: 'abc 123&x=1' },
              snippet: {
                title: 'Lo-fi &amp; Chill &#39;Stream&#39; &quot;Mix&quot;',
                channelTitle: 'Audio &amp; Visual Studio',
                thumbnails: { medium: { url: 'https://i.ytimg.com/vi/abc/mqdefault.jpg' } },
                publishedAt: '2026-01-01T00:00:00Z',
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );

    const okRes = await YouTubeService.searchCatalog('lofi chill', 'test-api-key');
    assertEqual(okRes.success, true, 'YouTubeService returns success=true in Node without DOM document');
    assertEqual(okRes.results.length, 1, 'YouTubeService returns one parsed result');
    assertEqual(
      okRes.results[0].title,
      `Lo-fi & Chill 'Stream' "Mix"`,
      'YouTubeService decodes HTML entities without document.createElement',
    );
    assertEqual(
      okRes.results[0].channelTitle,
      'Audio & Visual Studio',
      'YouTubeService decodes channelTitle HTML entities cleanly',
    );
    assertEqual(
      okRes.results[0].videoUrl,
      'https://www.youtube.com/watch?v=abc%20123%26x%3D1',
      'YouTubeService URL-encodes videoId in watch link',
    );

    (globalThis as Record<string, unknown>).fetch = async () => {
      const abortErr = new Error('The operation was aborted.');
      abortErr.name = 'AbortError';
      throw abortErr;
    };
    const timeoutRes = await YouTubeService.searchCatalog('lofi chill', 'test-api-key');
    assertEqual(timeoutRes.success, false, 'YouTubeService maps AbortError to failed response');
    assert(
      Boolean(timeoutRes.error && timeoutRes.error.includes('batas waktu')),
      'YouTubeService reports bounded timeout message on AbortError',
    );
  } finally {
    globalThis.fetch = originalFetch;
  }

  // 2. normalizeModeBStreamSnapshot normalizes health & encoder fallback telemetry
  const normalizedHealthy = normalizeModeBStreamSnapshot({
    status: 'live',
    message: 'Siaran aktif',
    isStreaming: true,
    bitrateKbps: 3800,
    outputWidth: 1280,
    outputHeight: 720,
    outputFps: 30,
    reconnectAttempts: 2.6,
    stallRecoveries: 1.2,
    encoderFallbackActive: true,
    encoderFallbackReason: '  Encoder fallback: output disesuaikan ke 720x1280 @ 30 fps.  ',
  });
  assertEqual(normalizedHealthy.reconnectAttempts, 3, 'reconnectAttempts rounds non-negative integers');
  assertEqual(normalizedHealthy.stallRecoveries, 1, 'stallRecoveries rounds non-negative integers');
  assertEqual(normalizedHealthy.encoderFallbackActive, true, 'encoderFallbackActive preserved');
  assertEqual(
    normalizedHealthy.encoderFallbackReason,
    'Encoder fallback: output disesuaikan ke 720x1280 @ 30 fps.',
    'encoderFallbackReason trimmed cleanly',
  );

  const normalizedClamped = normalizeModeBStreamSnapshot({
    status: 'idle',
    message: 'Ready',
    isStreaming: false,
    bitrateKbps: 0,
    reconnectAttempts: -4,
    stallRecoveries: Number.NaN,
    encoderFallbackActive: false,
    encoderFallbackReason: '   ',
  });
  assertEqual(normalizedClamped.reconnectAttempts, 0, 'negative reconnectAttempts clamps to 0');
  assertEqual(normalizedClamped.stallRecoveries, 0, 'NaN stallRecoveries normalizes safely to 0');
  assertEqual(normalizedClamped.encoderFallbackActive, false, 'encoderFallbackActive false preserved');
  assertEqual(
    normalizedClamped.encoderFallbackReason,
    undefined,
    'blank encoderFallbackReason omitted from snapshot',
  );

  // 3. prepareAndStartModeBStream forwards echoCanceler & noiseSuppressor from AppSettings
  let capturedOptions: StartModeBStreamOptions | null = null;
  const startOutcomeDisabled = await prepareAndStartModeBStream({
    settings: {
      ...DEFAULT_SETTINGS,
      operatingMode: 'MODE_B_STREAMING_ENCODER',
      rtmpServer: 'rtmp://live.twitch.tv/app',
      streamKey: 'live_test_key_001',
      micEchoCancellation: false,
      noiseSuppression: false,
    },
    elements: DEFAULT_STUDIO_ELEMENTS,
    activePreset: null,
    notificationAdapter: {
      isNativeAndroid: () => true,
      checkNotificationPermission: async () => ({ granted: true }),
      requestNotificationPermission: async () => ({ granted: true }),
    },
    isNativeStreamingFn: () => true,
    getStatusFn: async () => ({
      status: 'idle',
      message: 'Ready',
      isStreaming: false,
      bitrateKbps: 0,
      canStartNewSession: true,
    }),
    startStreamFn: async (opts) => {
      capturedOptions = opts;
      return {
        status: 'starting',
        message: 'Starting',
        isStreaming: false,
        bitrateKbps: 0,
      };
    },
    resolveAssets: async () => [],
  });
  assertEqual(startOutcomeDisabled.snapshot.status, 'starting', 'Mode B start enters starting state');
  assert(Boolean(capturedOptions), 'startStreamFn received options');
  assertEqual(capturedOptions!.echoCanceler, false, 'forwards echoCanceler=false from settings');
  assertEqual(capturedOptions!.noiseSuppressor, false, 'forwards noiseSuppressor=false from settings');

  capturedOptions = null;
  await prepareAndStartModeBStream({
    settings: {
      ...DEFAULT_SETTINGS,
      operatingMode: 'MODE_B_STREAMING_ENCODER',
      rtmpServer: 'rtmp://live.twitch.tv/app',
      streamKey: 'live_test_key_002',
      micEchoCancellation: true,
      noiseSuppression: true,
    },
    elements: DEFAULT_STUDIO_ELEMENTS,
    activePreset: null,
    notificationAdapter: {
      isNativeAndroid: () => true,
      checkNotificationPermission: async () => ({ granted: true }),
      requestNotificationPermission: async () => ({ granted: true }),
    },
    isNativeStreamingFn: () => true,
    getStatusFn: async () => ({
      status: 'idle',
      message: 'Ready',
      isStreaming: false,
      bitrateKbps: 0,
      canStartNewSession: true,
    }),
    startStreamFn: async (opts) => {
      capturedOptions = opts;
      return {
        status: 'starting',
        message: 'Starting',
        isStreaming: false,
        bitrateKbps: 0,
      };
    },
    resolveAssets: async () => [],
  });
  assertEqual(capturedOptions!.echoCanceler, true, 'forwards echoCanceler=true when enabled');
  assertEqual(capturedOptions!.noiseSuppressor, true, 'forwards noiseSuppressor=true when enabled');

  // 4. Native Android audit hardening contracts remain intact in source
  const javaDir = resolve(process.cwd(), 'android/app/src/main/java/com/syntxrr/streamtools');
  const mainActivity = readFileSync(resolve(javaDir, 'MainActivity.java'), 'utf8');
  const floatingPlugin = readFileSync(resolve(javaDir, 'FloatingCompanionPlugin.java'), 'utf8');
  const modeBService = readFileSync(resolve(javaDir, 'ModeBStreamService.java'), 'utf8');
  const musicPlayer = readFileSync(resolve(javaDir, 'NativeMusicPlayer.java'), 'utf8');
  const ttsManager = readFileSync(resolve(javaDir, 'NativeTtsManager.java'), 'utf8');

  assert(
    mainActivity.includes('NativeCrashBreadcrumb.install'),
    'MainActivity installs NativeCrashBreadcrumb handler on startup',
  );
  assert(
    floatingPlugin.includes('getLastNativeCrash') && floatingPlugin.includes('clearLastNativeCrash'),
    'FloatingCompanionPlugin exposes getLastNativeCrash and clearLastNativeCrash',
  );
  assert(
    modeBService.includes('ModeBEncoderFallbackPolicy.prepareWithFallback')
      && modeBService.includes('EXTRA_ECHO_CANCELER')
      && modeBService.includes('EXTRA_NOISE_SUPPRESSOR')
      && modeBService.includes('isPlaybackCaptureSilenced'),
    'ModeBStreamService wires encoder fallback, AEC/NS intent extras, and playback-capture silence probe',
  );
  assert(
    musicPlayer.includes('ACTION_AUDIO_BECOMING_NOISY') && musicPlayer.includes('RECEIVER_NOT_EXPORTED'),
    'NativeMusicPlayer registers ACTION_AUDIO_BECOMING_NOISY safely',
  );
  assert(
    ttsManager.includes('KEY_FEATURE_NOT_INSTALLED') && ttsManager.includes('isCurrentVoiceOfflineReady'),
    'NativeTtsManager checks offline voice readiness without blocking queue',
  );

  console.log(`PASS: vonstreamAuditHardening (${assertions} assertions)`);
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
