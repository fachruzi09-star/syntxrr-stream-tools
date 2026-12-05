// Regression & integration test suite for Song Request SR-02
// Dijalankan via: bun run src/services/__tests__/songRequestSr02.test.ts

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  BackendMusicCatalogAdapter,
  InternetArchiveMusicAdapter,
  JamendoCatalogAdapter,
  LocalAuthorizedCatalogAdapter,
  MusicCatalogOrchestrator,
  computeTrackDeduplicationKey,
  deduplicateAndRankTracks,
  isCommercialClearedLicenseUrl,
  isPlayableAudioStreamUrl,
  verifyRemoteStreamAvailability,
} from '../musicCatalogProviders';
import { SongRequestEngine, isPlayableSongRequestItem, songRequestEngine } from '../songRequestEngine';
import { LocalAudioEngine } from '../localAudioEngine';
import { playbackCoordinator } from '../playbackCoordinator';
import { buildMusicModel } from '../hudController';
import { streamEventBus } from '../eventBus';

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
    throw new Error(
      `Assertion failed (${message}): expected=${String(expected)} actual=${String(actual)}`
    );
  }
}

class MockHtmlAudio {
  public preload = 'metadata';
  public volume = 1;
  public muted = false;
  public src = '';
  public paused = true;
  public ended = false;
  public currentTime = 0;
  public duration = 180;
  public error: { code: number } | null = null;
  private listeners: Map<string, Array<() => void>> = new Map();

  addEventListener(event: string, cb: () => void): void {
    const arr = this.listeners.get(event) || [];
    arr.push(cb);
    this.listeners.set(event, arr);
  }

  removeAttribute(attr: string): void {
    if (attr === 'src') this.src = '';
  }

  load(): void {
    this.ended = false;
  }

  async play(): Promise<void> {
    if (!this.src) throw new Error('No src set');
    this.paused = false;
    (this.listeners.get('playing') || []).forEach((cb) => cb());
  }

  pause(): void {
    this.paused = true;
    (this.listeners.get('pause') || []).forEach((cb) => cb());
  }

  emit(event: string): void {
    (this.listeners.get(event) || []).forEach((cb) => cb());
  }
}

async function runTests(): Promise<void> {
  songRequestEngine.destroy();
  playbackCoordinator.reset();

  const originalFetch = globalThis.fetch;
  const originalAudio = (globalThis as { Audio?: unknown }).Audio;
  const originalCreateObjectUrl = URL.createObjectURL;
  const originalRevokeObjectUrl = URL.revokeObjectURL;

  const createdObjectUrls: string[] = [];
  const revokedObjectUrls: string[] = [];
  URL.createObjectURL = ((blob: Blob) => {
    const nextUrl = `blob:mock-sr02-${createdObjectUrls.length + 1}-${blob.size}`;
    createdObjectUrls.push(nextUrl);
    return nextUrl;
  }) as typeof URL.createObjectURL;
  URL.revokeObjectURL = ((url: string) => {
    revokedObjectUrls.push(url);
  }) as typeof URL.revokeObjectURL;

  (globalThis as { Audio?: unknown }).Audio = MockHtmlAudio;

  try {
    // =========================================================================
    // CATALOG & RIGHTS CHECKS (1-10)
    // =========================================================================

    // 1. Stream URL safety and license checks
    assertEqual(
      isPlayableAudioStreamUrl('https://cdn.example.com/audio/track.mp3'),
      true,
      '1a: HTTPS direct stream allowed'
    );
    assertEqual(
      isPlayableAudioStreamUrl('https://www.youtube.com/watch?v=abc'),
      false,
      '1b: YouTube watch page is rejected as audio stream'
    );
    assertEqual(
      isCommercialClearedLicenseUrl('https://creativecommons.org/licenses/by/4.0/'),
      true,
      '1c: CC BY is commercial cleared'
    );
    assertEqual(
      isCommercialClearedLicenseUrl('https://creativecommons.org/licenses/by-nc/4.0/'),
      false,
      '1d: CC BY-NC is NOT commercial cleared'
    );

    // 2. Artist collision guard + deduplication ranking
    const baseLicense = {
      licenseName: 'Commercial License',
      commercialCleared: true,
      attributionRequired: false,
      attributionText: 'Cleared',
    };
    const keyA = computeTrackDeduplicationKey({
      trackId: 't_a',
      provider: 'backend_catalog',
      providerTrackId: 't_a',
      title: 'Midnight',
      artist: 'Aurora',
      durationSec: 180,
      attribution: 'Aurora',
      licenseInfo: baseLicense,
      availability: 'available',
      status: 'playable',
      playable: true,
    });
    const keyB = computeTrackDeduplicationKey({
      trackId: 't_b',
      provider: 'backend_catalog',
      providerTrackId: 't_b',
      title: 'Midnight',
      artist: 'Liam',
      durationSec: 180,
      attribution: 'Liam',
      licenseInfo: baseLicense,
      availability: 'available',
      status: 'playable',
      playable: true,
    });
    assert(keyA !== keyB, '2a: same title with different artists MUST NOT collide');

    const ranked = deduplicateAndRankTracks(
      [
        {
          trackId: 'yt_1',
          provider: 'youtube_music',
          providerTrackId: 'yt_1',
          title: 'Neon Horizon',
          artist: 'Synthwave Lab',
          durationSec: 200,
          attribution: 'Synthwave Lab (YouTube Music)',
          licenseInfo: {
            licenseName: 'YouTube Discovery',
            commercialCleared: false,
            attributionRequired: true,
            attributionText: 'Metadata only',
          },
          availability: 'metadata_only',
          status: 'metadata_only',
          playable: false,
        },
        {
          trackId: 'be_1',
          provider: 'backend_catalog',
          providerTrackId: 'be_1',
          title: 'Neon Horizon',
          artist: 'Synthwave Lab',
          durationSec: 200,
          playbackSource: { audioUrl: 'https://cdn.example.com/neon.mp3', mimeType: 'audio/mpeg' },
          attribution: 'Synthwave Lab (Licensed)',
          licenseInfo: {
            licenseName: 'Commercial License',
            commercialCleared: true,
            attributionRequired: false,
            attributionText: 'Cleared',
          },
          availability: 'available',
          status: 'playable',
          playable: true,
        },
      ],
      'Neon Horizon'
    );
    assertEqual(ranked.length, 1, '2b: identical normalized (title, artist) deduplicates cleanly');
    assertEqual(ranked[0].provider, 'backend_catalog', '2c: playable cleared track outranks metadata_only');

    // 3. Backend proxy adapter contract & source resolution
    const backendAdapter = new BackendMusicCatalogAdapter();
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/api/music/search')) {
        return new Response(
          JSON.stringify({
            items: [
              {
                trackId: 'trk_900',
                title: 'City Pulse',
                artist: 'Kaito Beats',
                durationSec: 175,
                audioUrl: 'https://stream.syntxrr.example/audio/trk_900.mp3',
                mimeType: 'audio/mpeg',
                playable: true,
                commercialCleared: true,
                licenseName: 'Commercial B2B',
                attributionText: 'Kaito Beats — B2B Licensed',
                availability: 'available',
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/api/music/tracks/trk_900/source')) {
        return new Response(
          JSON.stringify({
            trackId: 'trk_900',
            audioUrl: 'https://stream.syntxrr.example/audio/trk_900_signed.mp3',
            mimeType: 'audio/mpeg',
            available: true,
            commercialCleared: true,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      throw new Error(`Unexpected backend fetch: ${url}`);
    }) as typeof fetch;

    const backendTracks = await backendAdapter.search('City Pulse', {
      backendUrl: 'https://music-proxy.syntxrr.example',
    });
    assertEqual(backendTracks.length, 1, '3a: backend search normalizes track');
    assertEqual(backendTracks[0].status, 'playable', '3b: backend track status is playable');
    const backendResolved = await backendAdapter.resolvePlayableSource('trk_900', {
      backendUrl: 'https://music-proxy.syntxrr.example',
    });
    assertEqual(backendResolved.resolved, true, '3c: backend resolves playable source');
    assertEqual(
      backendResolved.audioUrl,
      'https://stream.syntxrr.example/audio/trk_900_signed.mp3',
      '3d: resolves signed source URL'
    );

    // 4. Jamendo CC-NC policy block vs cleared license
    const jamendoAdapter = new JamendoCatalogAdapter();
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          headers: { status: 'success' },
          results: [
            {
              id: 'jam_nc',
              name: 'NC Only Track',
              artist_name: 'Indie Artist',
              duration: 160,
              audio: 'https://mp3d.jamendo.com/?trackid=jam_nc&format=mp32',
              audiodownload_allowed: true,
              license_ccurl: 'https://creativecommons.org/licenses/by-nc/4.0/',
            },
            {
              id: 'jam_nd',
              name: 'No Derivatives Track',
              artist_name: 'Restricted Artist',
              duration: 155,
              audio: 'https://mp3d.jamendo.com/?trackid=jam_nd&format=mp32',
              audiodownload_allowed: true,
              license_ccurl: 'https://creativecommons.org/licenses/by-nd/4.0/',
            },
            {
              id: 'jam_ok',
              name: 'Cleared Breeze',
              artist_name: 'Free Sound',
              duration: 165,
              audio: 'https://mp3d.jamendo.com/?trackid=jam_ok&format=mp32',
              audiodownload_allowed: true,
              license_ccurl: 'https://creativecommons.org/licenses/by/4.0/',
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )) as typeof fetch;

    const jamTracks = await jamendoAdapter.search('Breeze', {
      jamendoClientId: 'jam-cid-123',
      jamendoCommercialLicensed: false,
    });
    const ncTrack = jamTracks.find((t) => t.providerTrackId === 'jam_nc');
    const ndTrack = jamTracks.find((t) => t.providerTrackId === 'jam_nd');
    const okTrack = jamTracks.find((t) => t.providerTrackId === 'jam_ok');
    assertEqual(ncTrack?.status, 'rejected_by_policy', '4a: CC-NC rejected for live stream commercial safety');
    assertEqual(ncTrack?.playable, false, '4b: rejected track is NOT playable');
    assertEqual(ndTrack?.status, 'rejected_by_policy', '4d: CC-ND rejected without commercial license');
    assertEqual(ndTrack?.playable, false, '4e: CC-ND track is NOT playable');
    assertEqual(okTrack?.status, 'playable', '4c: CC BY track is playable');

    // 5. Open CC Internet Archive fallback (PDM rejected vs CC0 playable)
    const iaAdapter = new InternetArchiveMusicAdapter();
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('advancedsearch.php')) {
        return new Response(
          JSON.stringify({
            response: {
              docs: [
                {
                  identifier: 'pd_piano_01',
                  title: 'Moonlight Study',
                  creator: 'Public Composer',
                  licenseurl: 'https://creativecommons.org/publicdomain/mark/1.0/',
                },
                {
                  identifier: 'cc0_piano_02',
                  title: 'Moonlight Study CC0',
                  creator: 'Open Composer',
                  licenseurl: 'https://creativecommons.org/publicdomain/zero/1.0/',
                },
              ],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('metadata/pd_piano_01')) {
        return new Response(
          JSON.stringify({
            files: [{ name: 'moonlight.mp3', format: 'VBR MP3', length: '190' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('metadata/cc0_piano_02')) {
        return new Response(
          JSON.stringify({
            files: [{ name: 'moonlight_cc0.mp3', format: 'VBR MP3', length: '190' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      throw new Error(`Unexpected IA fetch: ${url}`);
    }) as typeof fetch;

    const iaTracks = await iaAdapter.search('Moonlight Study', { enableOpenCcCatalog: true });
    const iaPdm = iaTracks.find((t) => t.providerTrackId === 'pd_piano_01');
    const iaCc0 = iaTracks.find((t) => t.providerTrackId === 'cc0_piano_02');
    assertEqual(iaPdm?.playable, false, '5a: Public Domain Mark 1.0 is NOT playable');
    assertEqual(iaPdm?.licenseInfo.commercialCleared, false, '5b: PDM 1.0 is NOT commercialCleared');
    assertEqual(iaPdm?.licenseInfo.licenseName, 'Public Domain Mark 1.0', '5c: PDM is labeled honestly (not CC0)');
    assertEqual(iaCc0?.playable, true, '5d: Internet Archive CC0 MP3 stream marked playable');
    assertEqual(iaCc0?.licenseInfo.commercialCleared, true, '5e: Internet Archive CC0 is commercialCleared');

    // 6. Local Authorized Catalog lazy search (zero Blob read during search)
    let blobReadsDuringSearch = 0;
    const fakeBlob = new Blob([new Uint8Array([0xff, 0xfb, 0x90, 0x64])], { type: 'audio/mpeg' });
    const fakeFile = new File([fakeBlob], 'lofi-sunset.mp3', { type: 'audio/mpeg' });
    const localAdapter = new LocalAuthorizedCatalogAdapter();
    const localCtx = {
      enableLocalAuthorizedCatalog: true,
      getLocalTracksMeta: async () => [
        {
          id: 'loc_1',
          title: 'Sunset Drive',
          artist: 'Own Studio',
          filename: 'lofi-sunset.mp3',
          duration: 142,
          sizeBytes: fakeFile.size,
          mimeType: 'audio/mpeg',
          addedAt: Date.now(),
        },
      ],
      getStudioAudioAssetsMeta: async () => [],
      loadStudioAssetBlob: async () => {
        blobReadsDuringSearch += 1;
        return null;
      },
      getSessionLocalFile: (id: string) => (id === 'loc_1' ? fakeFile : undefined),
    };
    const localSearchResults = await localAdapter.search('Sunset', localCtx);
    assertEqual(blobReadsDuringSearch, 0, '6a: search never loads IndexedDB audio blobs into RAM');
    assertEqual(localSearchResults.length, 1, '6b: Local Authorized returns matched track');
    assertEqual(localSearchResults[0].playable, true, '6c: session file track is playable');

    // 7. Stream availability verification rejects 404 or text/html
    globalThis.fetch = (async () =>
      new Response('<html>Not Found</html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html' },
      })) as typeof fetch;
    const htmlCheck = await verifyRemoteStreamAvailability('https://cdn.example.com/fake.mp3');
    assertEqual(htmlCheck.available, false, '7a: HTML response rejected instead of valid audio stream');
    assertEqual(htmlCheck.status, 'rejected_by_policy', '7b: rejected_by_policy returned for HTML payload');

    globalThis.fetch = (async () =>
      new Response('', { status: 404 })) as typeof fetch;
    const missingCheck = await verifyRemoteStreamAvailability('https://cdn.example.com/missing.mp3');
    assertEqual(missingCheck.available, false, '7c: HTTP 404 rejected');
    assertEqual(missingCheck.status, 'unavailable', '7d: unavailable status returned for HTTP 404');

    // =========================================================================
    // COMMAND, POLICY, COOLDOWN, QUEUE & PLAYBACK (11-30)
    // =========================================================================
    const orchestrator = new MusicCatalogOrchestrator();
    const engine = new SongRequestEngine(orchestrator);

    try {
      engine.configureContext({
        operatingMode: 'MODE_A_TIKTOK_COMPANION',
        volumeUnit: 0.75,
        catalogContext: localCtx,
      });
      engine.updatePolicy({
        enabled: true,
        maxQueueSize: 2,
        userCooldownSec: 60,
        blacklistedKeywords: ['forbidden_word'],
      });

      // 8. Blacklist & failed lookup MUST NOT consume cooldown
      const blacklistedRes = await engine.handlePlayCommand('viewer_cool', 'forbidden_word song', false);
      assertEqual(blacklistedRes.success, false, '8a: blacklisted keyword rejected');

      const notFoundRes = await engine.handlePlayCommand('viewer_cool', 'NonExistentSongXYZ', false);
      assertEqual(notFoundRes.success, false, '8b: unmatched request returns honest failure');

      // Now request an actual playable local track as the SAME user -> cooldown MUST NOT have blocked it!
      const validPlayRes = await engine.handlePlayCommand('viewer_cool', 'Sunset', false);
      assertEqual(validPlayRes.success, true, '8c: failed requests did NOT consume user cooldown');
      assertEqual(engine.getState().isPlaying, true, '8d: playback starts on valid resolved track');
      assertEqual(engine.getState().playbackStatus, 'playing', '8e: truthful playing status');
      assert(createdObjectUrls.length >= 1, '8f: Object URL created lazily on play');

      // Check PlayCoordinator exclusivity when another channel takes focus
      let coordinatorPausedSr = false;
      const unsubCoord = playbackCoordinator.subscribe((snap) => {
        if (snap.activeChannel === 'local_audio') {
          coordinatorPausedSr = true;
        }
      });
      await playbackCoordinator.acquireMusicFocus('local_audio');
      playbackCoordinator.reportChannelState('local_audio', { status: 'playing', title: 'Direct' });
      assertEqual(coordinatorPausedSr, true, '9a: PlaybackCoordinator grants focus to competing channel');
      assertEqual(engine.getState().isPlaying, false, '9b: SongRequest pauses when LocalAudio acquires focus');
      assertEqual(engine.getState().playbackStatus, 'paused', '9c: status updates to paused');
      unsubCoord();

      // Resume & verify !np / !queue / viewer !next ignored
      await engine.togglePlayPause();
      assertEqual(engine.getState().isPlaying, true, '10a: resumes Song Request cleanly');

      // Viewer !next via streamEventBus MUST BE IGNORED
      const currentIdBeforeViewerNext = engine.getState().currentTrack?.id;
      streamEventBus.emit({
        id: 'evt_viewer_next_1',
        type: 'chat',
        username: 'random_viewer',
        detail: '!next',
        timestamp: Date.now(),
        isSimulation: false,
      });
      streamEventBus.emit({
        id: 'evt_viewer_skip_2',
        type: 'chat',
        username: 'random_viewer',
        detail: '!skip',
        timestamp: Date.now(),
        isSimulation: false,
      });
      await new Promise((r) => setTimeout(r, 15));
      assertEqual(
        engine.getState().currentTrack?.id,
        currentIdBeforeViewerNext,
        '10b: viewer !next / !skip strictly ignored'
      );

      // Streamer skipTrack works and revokes local Object URL
      await engine.skipTrack('Streamer');
      assertEqual(engine.getState().currentTrack, null, '10c: streamer skip advances/stops track');
      assert(revokedObjectUrls.length >= 1, '10d: Object URL revoked cleanly on track stop/skip');

      // Mute & volume sync
      engine.setVolume(42);
      engine.setMuted(true);
      assertEqual(engine.getState().volume, 42, '11a: volume set cleanly');
      assertEqual(engine.getState().muted, true, '11b: mute set cleanly');
    } finally {
      engine.destroy();
    }

    // =========================================================================
    // HUD MODEL & INTEGRATION STRUCTURAL CHECKS (31-37)
    // =========================================================================
    const hudModel = buildMusicModel({
      nowPlaying: {
        title: 'Sunset Drive',
        artist: 'Own Studio',
        requester: 'viewer_cool',
        provider: 'Local',
      },
      isPlaying: false,
      muted: true,
      volume: 65,
      queue: [{ id: 'q1', title: 'Next Chill Song', artist: 'DJ Stream' }],
      requestSourceConnected: true,
      playbackStatus: 'buffering',
      errorMessage: null,
    });
    assertEqual(hudModel.status.text, 'Buffering', '12a: HUD reports truthful buffering status');
    assertEqual(hudModel.buttons?.[0].id, 'play', '12b: HUD play button has explicit id');
    assertEqual(hudModel.buttons?.[1].id, 'next', '12c: HUD next button has explicit id');
    assertEqual(hudModel.buttons?.[2].id, 'mute', '12d: HUD mute button has explicit id');
    assert(
      (hudModel.rows?.[0].sub || '').includes('@viewer_cool'),
      '12e: HUD includes requester handle'
    );
    assert(
      (hudModel.rows?.[1].label || '').startsWith('Berikutnya:'),
      '12f: HUD previews next queued song'
    );

    // 12g-h: Truthful waiting_for_source & error HUD status + metadata-only defense-in-depth + LocalAudioEngine setVolume unmute
    const waitingHudModel = buildMusicModel({
      nowPlaying: null,
      isPlaying: false,
      muted: false,
      volume: 70,
      queue: [],
      requestSourceConnected: true,
      playbackStatus: 'waiting_for_source',
      errorMessage: 'Menunggu sumber audio sah',
    });
    assertEqual(waitingHudModel.status.text, 'Menunggu sumber', '12g: HUD reports waiting_for_source truthfully');

    const errorHudModel = buildMusicModel({
      nowPlaying: null,
      isPlaying: false,
      muted: false,
      volume: 70,
      queue: [],
      requestSourceConnected: true,
      playbackStatus: 'error',
      errorMessage: 'Stream gagal dimuat',
    });
    assertEqual(errorHudModel.status.text, 'Gagal putar', '12h: HUD reports playback error truthfully');

    assertEqual(
      isPlayableSongRequestItem({
        provider: 'youtube',
        sourceType: 'youtube_metadata',
        playable: true,
        audioUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      }),
      false,
      '15a: youtube_metadata never treated as playable even if playable=true'
    );
    assertEqual(
      isPlayableSongRequestItem({
        provider: 'youtube_music',
        sourceType: 'remote_url',
        playable: true,
        audioUrl: 'https://music.youtube.com/watch?v=dQw4w9WgXcQ',
      }),
      false,
      '15b: music.youtube.com URL never treated as playable audio stream'
    );
    assertEqual(
      isPlayableSongRequestItem({
        provider: 'spotify',
        sourceType: 'spotify_metadata',
        playable: true,
        audioUrl: 'https://open.spotify.com/track/123',
      }),
      false,
      '15c: spotify_metadata and open.spotify.com URL never treated as playable'
    );
    assertEqual(
      isPlayableSongRequestItem({
        provider: 'internet_archive',
        sourceType: 'remote_url',
        playable: true,
        durationSec: 0,
        audioUrl: 'https://archive.org/download/unknown_dur/track.mp3',
      }),
      false,
      '15d: remote_url with durationSec=0 is rejected from playback'
    );
    assertEqual(
      isPlayableSongRequestItem({
        provider: 'internet_archive',
        sourceType: 'remote_url',
        playable: true,
        durationSec: 45,
        audioUrl: 'https://archive.org/download/valid_dur/track.mp3',
      }),
      true,
      '15e: remote_url with durationSec >= 45s is accepted'
    );

    // 16: LocalAudioEngine setVolume unmutes previously muted element cleanly
    const prevWindow = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = globalThis;
    const localEngine = new LocalAudioEngine();
    try {
      localEngine.toggleMute();
      assertEqual(localEngine.getState().isMuted, true, '16a: LocalAudioEngine mutes cleanly');
      localEngine.setVolume(0.45);
      assertEqual(localEngine.getState().isMuted, false, '16b: LocalAudioEngine setVolume(>0) clears isMuted state');
      assertEqual(
        (localEngine as unknown as { audio: MockHtmlAudio | null }).audio?.muted,
        false,
        '16c: LocalAudioEngine setVolume(>0) clears HTMLAudioElement.muted'
      );
      localEngine.setVolume(0);
      assertEqual(localEngine.getState().isMuted, true, '16d: LocalAudioEngine setVolume(0) sets isMuted state');
    } finally {
      localEngine.cleanup();
      if (prevWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        (globalThis as { window?: unknown }).window = prevWindow;
      }
    }

    // 17: SongRequestEngine preempts cleanly if focus is acquired during async preparing load
    let resolveSlowLoad!: () => void;
    const slowLoadPromise = new Promise<void>((res) => {
      resolveSlowLoad = res;
    });
    const slowPreemptEngine = new SongRequestEngine(new MusicCatalogOrchestrator());
    try {
      const slowFile = new File([fakeBlob], 'slow-sunset.mp3', { type: 'audio/mpeg' });
      slowPreemptEngine.configureContext({
        operatingMode: 'MODE_A_TIKTOK_COMPANION',
        catalogContext: {
          ...localCtx,
          loadStudioAssetBlob: async () => {
            await slowLoadPromise;
            return { blob: slowFile, mimeType: 'audio/mpeg', name: 'slow-sunset.mp3' };
          },
          getSessionLocalFile: () => undefined,
          getLocalTracksMeta: async () => [],
          getStudioAudioAssetsMeta: async () => [
            {
              id: 'asset_slow_1',
              title: 'Slow Prepare Track',
              name: 'slow-sunset.mp3',
              mimeType: 'audio/mpeg',
              sizeBytes: fakeFile.size,
              durationSec: 120,
            },
          ],
        },
      });
      const pendingPlay = slowPreemptEngine.handlePlayCommand('viewer_race', 'Slow Prepare', false);
      await new Promise((r) => setTimeout(r, 10));
      await playbackCoordinator.acquireMusicFocus('local_audio');
      resolveSlowLoad();
      await pendingPlay;
      assertEqual(
        slowPreemptEngine.getState().isPlaying,
        false,
        '17a: SongRequestEngine does not hijack focus after async preparing load is preempted'
      );
      assert(
        slowPreemptEngine.getState().playbackStatus !== 'playing',
        '17b: SongRequestEngine status is not playing after focus preemption'
      );
    } finally {
      slowPreemptEngine.destroy();
    }

    const hudManagerJava = readFileSync(
      join(process.cwd(), 'android', 'app', 'src', 'main', 'java', 'com', 'syntxrr', 'streamtools', 'FloatingHudManager.java'),
      'utf8'
    );
    const toggleMethodMatch = hudManagerJava.match(/public synchronized void toggleMusicState\(\)[\s\S]*?public synchronized void advanceMusicQueue\(\)/);
    assert(Boolean(toggleMethodMatch), '13a: FloatingHudManager contains toggleMusicState method');
    assert(
      !toggleMethodMatch![0].includes('status.put("text", nextPlaying ? "Memutar"'),
      '13b: FloatingHudManager.toggleMusicState no longer optimistically flips to Memutar'
    );
    assert(
      hudManagerJava.includes('"audioVolume".equals(id)'),
      '13c: FloatingHudManager.setMusicVolume syncs audioVolume slider id'
    );

    const appSource = readFileSync(join(process.cwd(), 'src', 'App.tsx'), 'utf8');
    const studioSource = readFileSync(join(process.cwd(), 'src', 'components', 'StudioView.tsx'), 'utf8');
    const floatingHudPanelSource = readFileSync(
      join(process.cwd(), 'src', 'components', 'FloatingHudPanel.tsx'),
      'utf8'
    );

    assert(!appSource.includes('registerLocalLibrary'), '14a: App.tsx preserves clean decoupled boundary');
    assert(
      appSource.includes('getStudioMediaAssetsIndex'),
      '14b: App.tsx uses lazy zero-blob index metadata for Studio audio assets'
    );
    assert(
      floatingHudPanelSource.includes('onToggleMusicMute') &&
        floatingHudPanelSource.includes('onNextTrack') &&
        floatingHudPanelSource.includes('Volume Musik HUD'),
      '14c: FloatingHudPanel exposes Next, Mute, Volume, and requester sync'
    );
    assert(
      studioSource.includes('Berikutnya: {srState.queue[0].title}') &&
        studioSource.includes('songRequestEngine.setMuted'),
      '14d: StudioView song_request widget & inspector sync cover, next track, and mute'
    );

    console.log(`songRequestSr02.test.ts: PASS (${assertions} assertions)`);
  } finally {
    globalThis.fetch = originalFetch;
    (globalThis as { Audio?: unknown }).Audio = originalAudio;
    URL.createObjectURL = originalCreateObjectUrl;
    URL.revokeObjectURL = originalRevokeObjectUrl;
  }
}

await runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
