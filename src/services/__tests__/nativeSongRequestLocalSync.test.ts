// Regression tests for P1 local audio staging & round-trip reconciliation with NativeSongRequestManager.
// Run via: bun run src/services/__tests__/nativeSongRequestLocalSync.test.ts

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type {
  NativeLocalSongRequestStagingResult,
  NativeSongRequestQueueEntry,
} from '../nativeCompanionBridge';
import { MusicCatalogOrchestrator } from '../musicCatalogProviders';
import {
  MAX_LOCAL_NATIVE_STAGE_BYTES,
  buildLocalSongRequestAssetKey,
  collectLocalStagingWarnings,
  ensureLocalItemsStagedForNative,
  mapSongRequestItemToNativeEntry,
  type LocalNativeStageRecord,
} from '../nativeSongRequestSync';
import { SongRequestEngine, type SongRequestItem } from '../songRequestEngine';

let assertionCount = 0;

function assert(condition: unknown, message: string): asserts condition {
  assertionCount += 1;
  if (!condition) {
    throw new Error(`Assertion failed: ${message}`);
  }
}

function assertEqual<T>(actual: T, expected: T, message: string): void {
  assertionCount += 1;
  if (actual !== expected) {
    throw new Error(`${message}\n  expected: ${String(expected)}\n  actual:   ${String(actual)}`);
  }
}

function makeStudioLocalItem(overrides: Partial<SongRequestItem> = {}): SongRequestItem {
  return {
    id: 'sr_studio_1',
    title: 'Intro BGM',
    artist: 'Studio Creator',
    requester: 'Host',
    durationSec: 22, // <45s must still be allowed for authorized_local_asset
    requestedAt: 1700000000000,
    sourceType: 'authorized_local_asset',
    provider: 'local_authorized',
    providerTrackId: 'asset_intro_bgm',
    localAssetId: 'asset_intro_bgm',
    playable: true,
    mimeType: 'audio/mpeg',
    platform: 'Local',
    licenseType: 'Local Authorized Asset',
    commercialCleared: true,
    canonicalStatus: 'playable',
    ...overrides,
  };
}

function makeSessionLocalItem(overrides: Partial<SongRequestItem> = {}): SongRequestItem {
  return {
    id: 'sr_session_1',
    title: 'Session Loop',
    artist: 'Local DJ',
    requester: 'Viewer',
    durationSec: 18,
    requestedAt: 1700000001000,
    sourceType: 'authorized_local_asset',
    provider: 'local_authorized',
    providerTrackId: 'sess_track_42',
    localSessionTrackId: 'sess_track_42',
    playable: true,
    mimeType: 'audio/ogg',
    platform: 'Local',
    licenseType: 'Local Authorized Asset',
    commercialCleared: true,
    canonicalStatus: 'playable',
    ...overrides,
  };
}

async function testKeyGenerationSanitization(): Promise<void> {
  const studioKey = buildLocalSongRequestAssetKey(makeStudioLocalItem());
  assertEqual(studioKey, 'studio_asset_intro_bgm', 'Studio local asset gets deterministic studio_ prefix');

  const sessionKey = buildLocalSongRequestAssetKey(makeSessionLocalItem());
  assertEqual(sessionKey, 'session_sess_track_42', 'Session local asset gets deterministic session_ prefix');

  const traversalKey = buildLocalSongRequestAssetKey(
    makeStudioLocalItem({ localAssetId: '../../etc/passwd?foo=1' })
  );
  assert(
    traversalKey !== null && /^[a-zA-Z0-9_-]{1,96}$/.test(traversalKey),
    'Unsafe chars and path traversal are sanitized into strict key regex'
  );

  const overlongId = 'a'.repeat(140);
  const longKey = buildLocalSongRequestAssetKey(makeStudioLocalItem({ localAssetId: overlongId }));
  assert(
    longKey !== null && longKey.length <= 96 && /^[a-zA-Z0-9_-]{1,96}$/.test(longKey),
    'Oversized raw IDs still yield bounded <=96 char safe keys'
  );

  const nonLocal = buildLocalSongRequestAssetKey({
    sourceType: 'remote_url',
    localAssetId: 'ignored',
  });
  assertEqual(nonLocal, null, 'Remote items must not generate local asset keys');
}

async function testOneTimeStagingAndMapping(): Promise<void> {
  const cache = new Map<string, LocalNativeStageRecord>();
  const inFlight = new Set<string>();
  const studioItem = makeStudioLocalItem();
  const sessionItem = makeSessionLocalItem();
  const alreadyNativeItem = makeStudioLocalItem({
    id: 'sr_already_staged',
    title: 'Pre-Staged Track',
    localAssetId: 'cached_on_disk',
  });

  // Before staging, local item must NOT leak fake paths or block sync
  assertEqual(
    mapSongRequestItemToNativeEntry(studioItem, cache),
    null,
    'Unstaged local asset is omitted until staged'
  );

  let blobReadCount = 0;
  let stageUploadCount = 0;
  const uploadedPayloads: Array<{ assetKey: string; mimeType: string; dataBase64: string }> = [];

  const deps = {
    loadStudioAssetBlob: async (assetId: string) => {
      blobReadCount += 1;
      if (assetId === 'asset_intro_bgm') {
        return {
          blob: new Blob([new Uint8Array([73, 68, 51, 3, 0, 0, 0])], { type: 'audio/mpeg' }),
          mimeType: 'audio/mpeg',
          name: 'intro.mp3',
        };
      }
      return null;
    },
    getSessionLocalFile: (trackId: string) => {
      if (trackId === 'sess_track_42') {
        return new File([new Uint8Array([79, 103, 103, 83])], 'loop.ogg', { type: 'audio/ogg' });
      }
      return undefined;
    },
    stageAudio: async (opts: {
      assetKey: string;
      dataBase64: string;
      mimeType: string;
      fileName?: string;
    }): Promise<NativeLocalSongRequestStagingResult> => {
      stageUploadCount += 1;
      uploadedPayloads.push({
        assetKey: opts.assetKey,
        mimeType: opts.mimeType,
        dataBase64: opts.dataBase64,
      });
      return {
        staged: true,
        assetKey: opts.assetKey,
        nativeUri: `native-local://${opts.assetKey}`,
        sizeBytes: 7,
        mimeType: opts.mimeType,
      };
    },
    getStagedKeys: async () => ['studio_cached_on_disk'],
  };

  const firstRun = await ensureLocalItemsStagedForNative(
    [studioItem, sessionItem, alreadyNativeItem],
    cache,
    deps,
    inFlight
  );
  assertEqual(firstRun.newlyResolvedCount, 3, 'First pass resolves all 3 local tracks');
  assertEqual(firstRun.warnings.length, 0, 'No warnings when staging succeeds');
  assertEqual(blobReadCount, 1, 'Only reads non-disk Studio asset Blob once');
  assertEqual(stageUploadCount, 2, 'Skips upload for key already reported by getStagedKeys()');

  const mappedStudio = mapSongRequestItemToNativeEntry(studioItem, cache);
  assert(mappedStudio !== null, 'Staged studio item maps to NativeSongRequestQueueEntry');
  assertEqual(mappedStudio.url, 'native-local://studio_asset_intro_bgm', 'Uses opaque native-local URI');
  assertEqual(mappedStudio.sourceType, 'authorized_local_asset', 'Preserves sourceType');
  assertEqual(mappedStudio.localAssetId, 'asset_intro_bgm', 'Preserves localAssetId');
  assertEqual(mappedStudio.durationSec, 22, 'Preserves <45s local duration');

  const mappedSession = mapSongRequestItemToNativeEntry(sessionItem, cache);
  assert(mappedSession !== null, 'Staged session item maps cleanly');
  assertEqual(mappedSession.url, 'native-local://session_sess_track_42', 'Uses session native-local URI');
  assertEqual(mappedSession.localSessionTrackId, 'sess_track_42', 'Preserves localSessionTrackId');

  // Second run simulating queue reorder / volume change: MUST NOT re-read Blobs or re-stage!
  const secondRun = await ensureLocalItemsStagedForNative(
    [sessionItem, studioItem, alreadyNativeItem],
    cache,
    deps,
    inFlight
  );
  assertEqual(secondRun.newlyResolvedCount, 0, 'Repeated queue sync hits staging cache with 0 new work');
  assertEqual(blobReadCount, 1, 'Blob is NOT read again on subsequent queue sync');
  assertEqual(stageUploadCount, 2, 'Base64 audio is NOT re-sent on subsequent queue sync');
}

async function testStagingFailureSurfacesExplicitWarnings(): Promise<void> {
  const cache = new Map<string, LocalNativeStageRecord>();
  const missingItem = makeStudioLocalItem({
    id: 'sr_missing',
    title: 'Missing Beat',
    localAssetId: 'missing_asset',
  });
  const badMimeItem = makeSessionLocalItem({
    id: 'sr_bad_mime',
    title: 'Bad Text File',
    localSessionTrackId: 'bad_txt',
    mimeType: 'text/plain',
  });
  const hugeBlob = new Blob([new Uint8Array(10)], { type: 'audio/mpeg' });
  Object.defineProperty(hugeBlob, 'size', { value: MAX_LOCAL_NATIVE_STAGE_BYTES + 1 });
  const oversizedItem = makeStudioLocalItem({
    id: 'sr_huge',
    title: 'Huge Studio Master',
    localAssetId: 'huge_asset',
  });

  const res = await ensureLocalItemsStagedForNative(
    [missingItem, badMimeItem, oversizedItem],
    cache,
    {
      loadStudioAssetBlob: async (id) => {
        if (id === 'huge_asset') {
          return { blob: hugeBlob, mimeType: 'audio/mpeg', name: 'huge.mp3' };
        }
        return null;
      },
      getSessionLocalFile: () =>
        new File([new Uint8Array([1, 2, 3])], 'notes.txt', { type: 'text/plain' }),
      stageAudio: async () => {
        throw new Error('Should not be called for invalid/oversized files');
      },
      getStagedKeys: async () => [],
    }
  );

  assertEqual(res.newlyResolvedCount, 3, 'All invalid local assets resolve cleanly into failed cache entries');
  assertEqual(res.warnings.length, 3, 'Each failure produces an explicit user-facing warning');
  assert(
    res.warnings.some((w) => w.includes('Missing Beat') && w.includes('tidak ditemukan')),
    'Missing asset warning identifies track title and cause'
  );
  assert(
    res.warnings.some((w) => w.includes('Bad Text File') && w.includes('Format file')),
    'Non-audio MIME warning identifies format rejection'
  );
  assert(
    res.warnings.some((w) => w.includes('Huge Studio Master') && w.includes('25 MB')),
    'Oversized asset warning mentions 25 MB limit'
  );
  assertEqual(
    collectLocalStagingWarnings([missingItem], cache).length,
    1,
    'collectLocalStagingWarnings stays consistent across subsequent sync passes'
  );
}

async function testReconcilePreservesAuthorizedLocalAssetRoundTrip(): Promise<void> {
  const engine = new SongRequestEngine(new MusicCatalogOrchestrator());
  const localCurrent: NativeSongRequestQueueEntry = {
    id: 'sr_local_cur',
    title: 'Short Intro (<45s)',
    artist: 'Streamer',
    provider: 'local_authorized',
    providerTrackId: 'asset_intro_bgm',
    sourceType: 'authorized_local_asset',
    url: 'native-local://studio_asset_intro_bgm',
    mimeType: 'audio/mpeg',
    durationSec: 18,
    requester: 'Host',
    licenseType: 'Local Authorized Asset',
    attribution: '',
    requestedAt: 1700000005000,
    localAssetId: 'asset_intro_bgm',
    localAssetKey: 'studio_asset_intro_bgm',
  };
  const localQueued: NativeSongRequestQueueEntry = {
    id: 'sr_local_q',
    title: 'Session Jingle',
    artist: 'Local DJ',
    provider: 'local_authorized',
    providerTrackId: 'sess_42',
    sourceType: 'authorized_local_asset',
    url: 'native-local://session_sess_42',
    mimeType: 'audio/ogg',
    durationSec: 25,
    requester: 'Viewer',
    licenseType: 'Local Authorized Asset',
    attribution: '',
    requestedAt: 1700000006000,
    localSessionTrackId: 'sess_42',
    localAssetKey: 'session_sess_42',
  };
  const unsafeBrokenLocal: NativeSongRequestQueueEntry = {
    id: 'sr_broken_local',
    title: 'Broken Local',
    artist: 'Unknown',
    provider: 'local_authorized',
    providerTrackId: 'broken',
    sourceType: 'authorized_local_asset',
    url: 'native-local://unknown_without_ids',
    mimeType: 'audio/mpeg',
    durationSec: 20,
    requester: 'Viewer',
    licenseType: 'Local Authorized Asset',
    attribution: '',
    requestedAt: 1700000007000,
  };

  const reconciled = engine.reconcileFromNativeBackgroundState({
    dirty: true,
    muted: false,
    volumeUnit: 0.9,
    currentTrack: localCurrent,
    queue: [localQueued, unsafeBrokenLocal],
    player: {
      trackId: 'sr_local_cur',
      title: 'Short Intro (<45s)',
      artist: 'Streamer',
      status: 'playing',
      isPlaying: true,
      positionMs: 4000,
      durationMs: 18000,
    },
  });

  assert(reconciled, 'Reconcile returns true for dirty native local state');
  const state = engine.getState();
  assert(state.currentTrack !== null, 'Current track restored after background playback');
  assertEqual(state.currentTrack.sourceType, 'authorized_local_asset', 'Current track keeps authorized_local_asset');
  assertEqual(state.currentTrack.provider, 'local_authorized', 'Current track keeps local_authorized provider');
  assertEqual(state.currentTrack.localAssetId, 'asset_intro_bgm', 'Current track preserves localAssetId');
  assertEqual(state.currentTrack.playable, true, 'Short (<45s) local asset remains marked playable');

  assertEqual(state.queue.length, 1, 'Valid queued local asset preserved while malformed local entry is dropped');
  assertEqual(state.queue[0].localSessionTrackId, 'sess_42', 'Queued session track preserves localSessionTrackId');
  assertEqual(state.queue[0].platform, 'Local', 'Queued local track retains Local platform badge');
}

async function testAndroidNativeSourceContract(): Promise<void> {
  const pluginPath = resolve(
    process.cwd(),
    'android/app/src/main/java/com/syntxrr/streamtools/FloatingCompanionPlugin.java'
  );
  const mgrPath = resolve(
    process.cwd(),
    'android/app/src/main/java/com/syntxrr/streamtools/NativeSongRequestManager.java'
  );
  const pluginSrc = readFileSync(pluginPath, 'utf8');
  const mgrSrc = readFileSync(mgrPath, 'utf8');

  assert(
    pluginSrc.includes('public void stageLocalSongRequestAudio(PluginCall call)') &&
      pluginSrc.includes('public void getStagedLocalSongRequestAudioKeys(PluginCall call)'),
    'FloatingCompanionPlugin exposes both native local audio staging methods'
  );
  assert(
    mgrSrc.includes('resolveConfinedFile') &&
      mgrSrc.includes('canonicalCandidate.startsWith(canonicalBase + File.separator)') &&
      mgrSrc.includes('searchCatalogCandidates') &&
      mgrSrc.includes('CatalogProviderException'),
    'NativeSongRequestManager preserves confined storage and typed catalog provider errors'
  );
}

async function run(): Promise<void> {
  await testKeyGenerationSanitization();
  await testOneTimeStagingAndMapping();
  await testStagingFailureSurfacesExplicitWarnings();
  await testReconcilePreservesAuthorizedLocalAssetRoundTrip();
  await testAndroidNativeSourceContract();
  console.log(`PASS nativeSongRequestLocalSync.test.ts (${assertionCount} assertions)`);
}

await run();
