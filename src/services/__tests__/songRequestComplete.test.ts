// Comprehensive regression & verification suite for complete Song Request implementation
// Run via: bun run src/services/__tests__/songRequestComplete.test.ts

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  ItunesCatalogAdapter,
  WikimediaCommonsMusicAdapter,
  MusicCatalogOrchestrator,
} from '../musicCatalogProviders';
import { SongRequestEngine } from '../songRequestEngine';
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
    throw new Error(`Assertion failed (${message}): expected=${String(expected)} actual=${String(actual)}`);
  }
}

class WaterfallMockAudio {
  public static failUrls = new Set<string>();
  public static playedUrls: string[] = [];

  public preload = 'metadata';
  public volume = 1;
  public src = '';
  public paused = true;
  public ended = false;
  public currentTime = 0;
  public duration = 30;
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
    if (!this.src || WaterfallMockAudio.failUrls.has(this.src)) {
      this.error = { code: 4 };
      throw new Error(`Mock audio failure for ${this.src}`);
    }
    WaterfallMockAudio.playedUrls.push(this.src);
    this.paused = false;
    (this.listeners.get('playing') || []).forEach((cb) => cb());
  }

  pause(): void {
    this.paused = true;
  }
}

async function runTests(): Promise<void> {
  const originalFetch = globalThis.fetch;
  const originalAudio = (globalThis as { Audio?: unknown }).Audio;
  (globalThis as { Audio?: unknown }).Audio = WaterfallMockAudio;

  try {
    // =========================================================================
    // 1. Key-less iTunes Catalog Adapter & Policy Guards
    // =========================================================================
    const itunesAdapter = new ItunesCatalogAdapter();
    assertEqual(
      itunesAdapter.getProviderStatus({}).enabled,
      false,
      '1a: iTunes adapter disabled when not opted in'
    );
    assertEqual(
      itunesAdapter.getProviderStatus({ enableItunesCatalog: true, requireCommercialCleared: true }).enabled,
      false,
      '1b: iTunes adapter disabled when requireCommercialCleared=true'
    );
    assertEqual(
      itunesAdapter.getProviderStatus({ enableItunesCatalog: true }).enabled,
      true,
      '1c: iTunes adapter active with zero API key when enableItunesCatalog=true'
    );

    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          results: [
            {
              wrapperType: 'track',
              kind: 'song',
              trackId: 111,
              trackName: 'Komang',
              artistName: 'Raim Laode',
              collectionName: 'Komang - Single',
              previewUrl: 'https://audio-ssl.itunes.apple.com/itunes-assets/Komang.m4a',
              trackViewUrl: 'https://music.apple.com/id/album/komang/111',
              artworkUrl100: 'https://is1-ssl.mzstatic.com/image/thumb/100x100bb.jpg',
              isStreamable: true,
            },
            {
              wrapperType: 'track',
              kind: 'song',
              trackId: 222,
              trackName: 'Unrelated Symphony No 9',
              artistName: 'Classic Studio',
              previewUrl: 'https://audio-ssl.itunes.apple.com/itunes-assets/Unrelated.m4a',
              isStreamable: true,
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )) as typeof fetch;

    const itunesTracks = await itunesAdapter.search('Komang Raim', { enableItunesCatalog: true });
    assertEqual(itunesTracks.length, 1, '1d: iTunes filters out unrelated hits with zero query token overlap');
    assertEqual(itunesTracks[0].provider, 'itunes_preview', '1e: normalized provider is itunes_preview');
    assertEqual(itunesTracks[0].durationSec, 30, '1f: duration honestly labeled 30s');
    assertEqual(itunesTracks[0].licenseInfo.commercialCleared, false, '1g: iTunes preview marked commercialCleared=false');
    assertEqual(itunesTracks[0].licenseInfo.isPreviewClip, true, '1h: iTunes preview marked isPreviewClip=true');
    assertEqual(
      itunesAdapter.validatePlaybackRights(itunesTracks[0], { enableItunesCatalog: true, requireCommercialCleared: true }).allowed,
      false,
      '1i: iTunes preview blocked when requireCommercialCleared=true'
    );

    // =========================================================================
    // 2. Key-less Wikimedia Commons CC Adapter
    // =========================================================================
    const wikiAdapter = new WikimediaCommonsMusicAdapter();
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          query: {
            pages: {
              '101': {
                pageid: 101,
                title: 'File:Lofi_Chill_Beat.ogg',
                imageinfo: [
                  {
                    url: 'https://upload.wikimedia.org/wikipedia/commons/a/ab/Lofi_Chill_Beat.ogg',
                    mime: 'audio/ogg',
                    extmetadata: {
                      ObjectName: { value: 'Lofi Chill Beat' },
                      Artist: { value: 'Open Creator' },
                      LicenseShortName: { value: 'CC BY 4.0' },
                      LicenseUrl: { value: 'https://creativecommons.org/licenses/by/4.0/' },
                    },
                  },
                ],
              },
              '102': {
                pageid: 102,
                title: 'File:Restricted_Lofi_Beat.ogg',
                imageinfo: [
                  {
                    url: 'https://upload.wikimedia.org/wikipedia/commons/b/bc/Restricted_Lofi_Beat.ogg',
                    mime: 'audio/ogg',
                    extmetadata: {
                      ObjectName: { value: 'Restricted Lofi Beat' },
                      Artist: { value: 'NC Creator' },
                      LicenseShortName: { value: 'CC BY-NC 4.0' },
                      LicenseUrl: { value: 'https://creativecommons.org/licenses/by-nc/4.0/' },
                    },
                  },
                ],
              },
              '103': {
                pageid: 103,
                title: 'File:Lofi_Midi.mid',
                imageinfo: [
                  {
                    url: 'https://upload.wikimedia.org/wikipedia/commons/c/cd/Lofi_Midi.mid',
                    mime: 'audio/midi',
                    extmetadata: {
                      ObjectName: { value: 'Lofi Midi' },
                      LicenseShortName: { value: 'CC0' },
                    },
                  },
                ],
              },
            },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )) as typeof fetch;

    const wikiTracks = await wikiAdapter.search('Lofi Chill Beat', { enableWikimediaCatalog: true });
    assertEqual(wikiTracks.length, 1, '2a: Wikimedia accepts CC BY/CC0 audio and rejects CC-NC and MIDI');
    assertEqual(wikiTracks[0].provider, 'wikimedia_commons', '2b: normalized provider is wikimedia_commons');
    assertEqual(wikiTracks[0].licenseInfo.commercialCleared, true, '2c: CC BY 4.0 is commercialCleared');

    // =========================================================================
    // 3. Ranking Hierarchy & Multi-Candidate Waterfall Fallback
    // =========================================================================
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const urlStr = typeof input === 'string' ? input : input.toString();
      if (urlStr.includes('itunes.apple.com')) {
        return new Response(
          JSON.stringify({
            results: [
              {
                wrapperType: 'track',
                kind: 'song',
                trackId: 777,
                trackName: 'Midnight Horizon',
                artistName: 'Indie Artist',
                previewUrl: 'https://audio-ssl.itunes.apple.com/itunes-assets/MidnightHorizon_backup.m4a',
                isStreamable: true,
              },
            ],
          }),
          { status: 200 }
        );
      }
      if (urlStr.includes('commons.wikimedia.org')) {
        return new Response(
          JSON.stringify({
            query: {
              pages: {
                '201': {
                  pageid: 201,
                  title: 'File:Midnight_Horizon.ogg',
                  imageinfo: [
                    {
                      url: 'https://upload.wikimedia.org/wikipedia/commons/0/01/Broken_Midnight_Horizon.ogg',
                      mime: 'audio/ogg',
                      extmetadata: {
                        ObjectName: { value: 'Midnight Horizon' },
                        Artist: { value: 'CC Artist' },
                        LicenseShortName: { value: 'CC0' },
                        LicenseUrl: { value: 'https://creativecommons.org/publicdomain/zero/1.0/' },
                      },
                    },
                  ],
                },
              },
            },
          }),
          { status: 200 }
        );
      }
      return new Response('{}', { status: 404 });
    }) as typeof fetch;

    const orchestrator = new MusicCatalogOrchestrator();
    const orchRes = await orchestrator.searchCatalog('Midnight Horizon', {
      enableWikimediaCatalog: true,
      enableItunesCatalog: true,
      verifyRemoteStreamAvailability: false,
    });
    assert(orchRes.tracks.length >= 2, '3a: orchestrator returns both Wikimedia CC and iTunes preview candidates');
    assertEqual(
      orchRes.tracks[0].provider,
      'wikimedia_commons',
      '3b: Open CC full track ranks ahead of 30s iTunes preview'
    );
    assertEqual(
      orchRes.tracks[1].provider,
      'itunes_preview',
      '3c: iTunes 30s preview retained as second playable fallback'
    );

    const engine = new SongRequestEngine(orchestrator);
    try {
      engine.configureContext({
        operatingMode: 'MODE_B_STREAMING_ENCODER',
        modeBStreaming: true,
        modeBAudioSource: 'mix',
        authorizedHostUsernames: ['@host_streamer'],
        catalogContext: {
          enableWikimediaCatalog: true,
          enableItunesCatalog: true,
          verifyRemoteStreamAvailability: false,
        },
      });

      WaterfallMockAudio.failUrls.clear();
      WaterfallMockAudio.playedUrls = [];
      WaterfallMockAudio.failUrls.add('https://upload.wikimedia.org/wikipedia/commons/0/01/Broken_Midnight_Horizon.ogg');

      // 4. Waterfall fallback in Mode B + Stage 7 check
      const playFallbackRes = await engine.handlePlayCommand('viewer_1', 'Midnight Horizon', false);
      assertEqual(playFallbackRes.success, true, '4a: waterfall fallback succeeds on candidate #2 after #1 fails play()');
      assertEqual(
        playFallbackRes.item?.provider,
        'itunes_preview',
        '4b: fallback lands cleanly on iTunes playable candidate'
      );
      assertEqual(
        WaterfallMockAudio.playedUrls[0],
        'https://audio-ssl.itunes.apple.com/itunes-assets/MidnightHorizon_backup.m4a',
        '4c: HTML5 Audio plays working fallback URL'
      );
      assertEqual(
        engine.getState().lastTestPipelineResult?.stages.stage7_audioRoutedToStream.status,
        'success',
        '4d: Stage 7 reports success in Mode B mix capture mode'
      );

      // Mode B microphone-only audio warning check
      engine.configureContext({ modeBAudioSource: 'microphone' });
      await engine.stop();
      WaterfallMockAudio.failUrls.delete('https://upload.wikimedia.org/wikipedia/commons/0/01/Broken_Midnight_Horizon.ogg');
      const micModeRes = await engine.handlePlayCommand('viewer_2', 'Midnight Horizon', false);
      assertEqual(micModeRes.success, true, '4e: playback still succeeds when Mode B is microphone-only');
      assertEqual(
        engine.getState().lastTestPipelineResult?.stages.stage7_audioRoutedToStream.status,
        'warning',
        '4f: Stage 7 warns truthfully when Mode B audioSource is microphone only'
      );

      // 5. Enqueue second track + test Host vs Viewer !next permission via streamEventBus
      const q2 = await engine.handlePlayCommand('viewer_3', 'Midnight Horizon', false);
      assertEqual(q2.success, true, '5a: queues second song in Mode B');
      assertEqual(engine.getState().queue.length, 1, '5b: second song sits in FIFO queue');

      const activeIdBeforeViewerSkip = engine.getState().currentTrack?.id;
      const nowMs = Date.now();
      engine.handleLiveConnectionChange(true, nowMs - 5000);

      // Unauthorized viewer !next MUST NOT skip
      streamEventBus.emit({
        id: 'evt_viewer_skip_1',
        type: 'chat',
        username: 'random_viewer',
        detail: '!next',
        timestamp: nowMs,
        isSimulation: false,
      });
      await new Promise((r) => setTimeout(r, 25));
      assertEqual(
        engine.getState().currentTrack?.id,
        activeIdBeforeViewerSkip,
        '5c: random viewer !next does NOT skip active song'
      );

      // Authorized host !next MUST skip and advance queue
      streamEventBus.emit({
        id: 'evt_host_skip_1',
        type: 'chat',
        username: 'Host_Streamer', // tests handle normalization without '@' + case insensitivity
        detail: '!next',
        timestamp: nowMs + 10,
        isSimulation: false,
      });
      await new Promise((r) => setTimeout(r, 40));
      assertEqual(engine.getState().queue.length, 0, '5d: authorized host !next advances queue cleanly');
      assert(
        engine.getState().currentTrack?.requester === 'viewer_3',
        '5e: queued viewer_3 track becomes current track after host !next'
      );

      // 6. Reconnect / Replay / Stale Backlog Guards
      await engine.stop();
      engine.clearQueue();
      const watermark = Date.now();
      engine.handleLiveConnectionChange(true, watermark);

      const announcementsBeforeReplay = engine.getState().recentAnnouncements.length;

      // 6a: displayOnly=true ignored
      streamEventBus.emit({
        id: 'evt_replay_display_only',
        type: 'chat',
        username: 'viewer_old_1',
        detail: '!play Midnight Horizon',
        timestamp: watermark + 100,
        displayOnly: true,
        isSimulation: false,
      });
      // 6b: sideEffectsAllowed=false ignored
      streamEventBus.emit({
        id: 'evt_replay_no_sfx',
        type: 'chat',
        username: 'viewer_old_2',
        detail: '!play Midnight Horizon',
        timestamp: watermark + 150,
        sideEffectsAllowed: false,
        isSimulation: false,
      });
      // 6c: nativeDeliveryMode='replay' ignored
      streamEventBus.emit({
        id: 'evt_replay_native_mode',
        type: 'chat',
        username: 'viewer_old_3',
        detail: '!play Midnight Horizon',
        timestamp: watermark + 200,
        nativeDeliveryMode: 'replay',
        isSimulation: false,
      });
      // 6d: pre-watermark stale backlog timestamp ignored
      streamEventBus.emit({
        id: 'evt_stale_watermark',
        type: 'chat',
        username: 'viewer_old_4',
        detail: '!sr Midnight Horizon',
        timestamp: watermark - 5000,
        isSimulation: false,
      });

      await new Promise((r) => setTimeout(r, 40));
      assertEqual(engine.getState().currentTrack, null, '6a: replay/backlog chat events NEVER trigger playback');
      assertEqual(
        engine.getState().recentAnnouncements.length,
        announcementsBeforeReplay,
        '6b: replay/backlog events emit zero chat announcements'
      );

      // 6e: Fresh post-watermark live event works cleanly in Mode B
      streamEventBus.emit({
        id: 'evt_fresh_live_1',
        type: 'chat',
        username: 'viewer_live_ok',
        detail: '!sr Midnight Horizon',
        timestamp: watermark + 300,
        isSimulation: false,
      });
      await new Promise((r) => setTimeout(r, 60));
      assertEqual(engine.getState().isPlaying, true, '6c: fresh post-watermark !sr works cleanly in Mode B');
      assertEqual(
        engine.getState().currentTrack?.requester,
        'viewer_live_ok',
        '6d: currentTrack requester matches fresh live event sender'
      );
    } finally {
      engine.destroy();
    }

    // =========================================================================
    // 7. Native Android & UI Structural Verification
    // =========================================================================
    const nativePlayerJava = readFileSync(
      join(process.cwd(), 'android/app/src/main/java/com/syntxrr/streamtools/NativeMusicPlayer.java'),
      'utf8'
    );
    const companionPluginJava = readFileSync(
      join(process.cwd(), 'android/app/src/main/java/com/syntxrr/streamtools/FloatingCompanionPlugin.java'),
      'utf8'
    );
    const queueManagerTsx = readFileSync(
      join(process.cwd(), 'src/components/music/UnifiedQueueManager.tsx'),
      'utf8'
    );

    assert(
      nativePlayerJava.includes('ALLOW_CAPTURE_BY_ALL') && nativePlayerJava.includes('toggleMute()'),
      '7a: NativeMusicPlayer enables ALLOW_CAPTURE_BY_ALL on API 29+ and exposes synchronized toggleMute()'
    );
    assert(
      companionPluginJava.includes('player.toggleMute()') &&
        !companionPluginJava.includes('mMusicMuted'),
      '7b: FloatingCompanionPlugin delegates HUD mute directly to NativeMusicPlayer without stale local boolean'
    );
    assert(
      queueManagerTsx.includes('const realIndex = queue.findIndex') &&
        queueManagerTsx.includes('handleMoveUp(realIndex)') &&
        queueManagerTsx.includes('handleMoveDown(realIndex)'),
      '7c: UnifiedQueueManager reorders by real queue index even when filtered'
    );

    console.log(`songRequestComplete.test.ts: PASS (${assertions} assertions)`);
  } finally {
    globalThis.fetch = originalFetch;
    (globalThis as { Audio?: unknown }).Audio = originalAudio;
    WaterfallMockAudio.failUrls.clear();
  }
}

void runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
