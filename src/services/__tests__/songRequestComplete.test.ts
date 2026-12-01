// Comprehensive regression & verification suite for Song Request Full-Track Hardening
// Run via: bun run src/services/__tests__/songRequestComplete.test.ts

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PluginListenerHandle } from '@capacitor/core';
import {
  ItunesCatalogAdapter,
  WikimediaCommonsMusicAdapter,
  JamendoCatalogAdapter,
  InternetArchiveMusicAdapter,
  BackendMusicCatalogAdapter,
  MusicCatalogOrchestrator,
  MIN_FULL_LENGTH_DURATION_SEC,
} from '../musicCatalogProviders';
import {
  SongRequestEngine,
  songRequestEngine,
  isPlayableSongRequestItem,
  type NativeAudioBridgeAdapter,
  type SongRequestItem,
} from '../songRequestEngine';
import type { MusicStateEvent, MusicStatusResult, MusicTransportEvent } from '../nativeAudioBridge';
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

class MockHtmlAudio {
  public static failUrls = new Set<string>();
  public static playedUrls: string[] = [];

  public preload = 'metadata';
  public volume = 1;
  public src = '';
  public paused = true;
  public ended = false;
  public currentTime = 0;
  public duration = 185;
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
    if (!this.src || MockHtmlAudio.failUrls.has(this.src)) {
      this.error = { code: 4 };
      throw new Error(`Mock audio failure for ${this.src}`);
    }
    MockHtmlAudio.playedUrls.push(this.src);
    this.paused = false;
    (this.listeners.get('playing') || []).forEach((cb) => cb());
  }

  pause(): void {
    this.paused = true;
  }
}

class MockNativeAudioBridge implements NativeAudioBridgeAdapter {
  public playCalls: Array<{ trackId: string; sourceUri?: string; title: string }> = [];
  public stopCalls = 0;
  public pauseCalls = 0;
  public resumeCalls = 0;
  public volumeCalls: number[] = [];

  private stateListeners = new Set<(ev: MusicStateEvent) => void>();
  private transportListeners = new Set<(ev: MusicTransportEvent) => void>();

  public currentStatus: MusicStatusResult = {
    trackId: '',
    title: '',
    artist: '',
    status: 'idle',
    isPlaying: false,
    positionMs: 0,
    durationMs: 0,
    isNative: true,
  };

  public onPlayMusicTrackHandler?: (options: {
    trackId: string;
    title: string;
    artist: string;
    sourceUri?: string;
    base64Audio?: string;
    mimeType?: string;
    volume?: number;
  }) => Promise<{ success: boolean; trackId?: string; status?: MusicStateEvent['status']; isNative: boolean; message?: string }>;

  public isNativeAndroid(): boolean {
    return true;
  }

  public emitMusicState(ev: MusicStateEvent): void {
    this.currentStatus = {
      trackId: ev.trackId,
      title: this.currentStatus.title,
      artist: this.currentStatus.artist,
      status: ev.status,
      isPlaying: ev.isPlaying,
      positionMs: ev.positionMs,
      durationMs: ev.durationMs,
      errorMessage: ev.errorMessage,
      isNative: true,
    };
    this.stateListeners.forEach((cb) => cb(ev));
  }

  public async playMusicTrack(options: {
    trackId: string;
    title: string;
    artist: string;
    sourceUri?: string;
    base64Audio?: string;
    mimeType?: string;
    volume?: number;
  }) {
    this.playCalls.push({
      trackId: options.trackId,
      sourceUri: options.sourceUri,
      title: options.title,
    });
    this.currentStatus = {
      trackId: options.trackId,
      title: options.title,
      artist: options.artist,
      status: 'preparing',
      isPlaying: false,
      positionMs: 0,
      durationMs: 0,
      isNative: true,
    };
    if (this.onPlayMusicTrackHandler) {
      return this.onPlayMusicTrackHandler(options);
    }
    return {
      success: true,
      trackId: options.trackId,
      status: 'preparing' as const,
      isNative: true,
    };
  }

  public async pauseMusicTrack() {
    this.pauseCalls += 1;
    this.currentStatus = { ...this.currentStatus, status: 'paused', isPlaying: false };
    return {
      success: true,
      isPlaying: false,
      status: 'paused',
      positionMs: this.currentStatus.positionMs,
      durationMs: this.currentStatus.durationMs,
      isNative: true,
    };
  }

  public async resumeMusicTrack() {
    this.resumeCalls += 1;
    this.currentStatus = { ...this.currentStatus, status: 'playing', isPlaying: true };
    return {
      success: true,
      isPlaying: true,
      status: 'playing',
      positionMs: this.currentStatus.positionMs,
      durationMs: this.currentStatus.durationMs,
      isNative: true,
    };
  }

  public async stopMusicTrack() {
    this.stopCalls += 1;
    this.currentStatus = {
      trackId: '',
      title: '',
      artist: '',
      status: 'stopped',
      isPlaying: false,
      positionMs: 0,
      durationMs: 0,
      isNative: true,
    };
    return { success: true, isNative: true };
  }

  public async setMusicVolume(volume: number) {
    this.volumeCalls.push(volume);
    return { success: true, volume, isNative: true };
  }

  public async getMusicStatus(): Promise<MusicStatusResult> {
    return this.currentStatus;
  }

  public async onMusicState(cb: (ev: MusicStateEvent) => void): Promise<PluginListenerHandle> {
    this.stateListeners.add(cb);
    return {
      remove: async () => {
        this.stateListeners.delete(cb);
      },
    };
  }

  public async onMusicTransport(cb: (ev: MusicTransportEvent) => void): Promise<PluginListenerHandle> {
    this.transportListeners.add(cb);
    return {
      remove: async () => {
        this.transportListeners.delete(cb);
      },
    };
  }
}

async function runTests(): Promise<void> {
  // Lepas listener bus singleton agar tidak mengganggu test instance terisolasi
  songRequestEngine.destroy();

  const originalFetch = globalThis.fetch;
  const originalAudio = (globalThis as { Audio?: unknown }).Audio;
  (globalThis as { Audio?: unknown }).Audio = MockHtmlAudio;

  try {
    // =========================================================================
    // 1. iTunes 30s Preview strictly Metadata/Discovery-Only (NEVER Playable)
    // =========================================================================
    const itunesAdapter = new ItunesCatalogAdapter();
    assertEqual(itunesAdapter.kind, 'discovery_metadata', '1a: iTunes adapter kind is discovery_metadata');
    assertEqual(
      itunesAdapter.getProviderStatus({ enableItunesCatalog: true }).supportsPlayableAudio,
      false,
      '1b: iTunes status reports supportsPlayableAudio=false even when opted in'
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
    assertEqual(itunesTracks.length, 1, '1d: iTunes filters out unrelated hits');
    assertEqual(itunesTracks[0].provider, 'itunes_preview', '1e: normalized provider is itunes_preview');
    assertEqual(itunesTracks[0].playable, false, '1f: iTunes search result is playable=false');
    assertEqual(itunesTracks[0].status, 'metadata_only', '1g: iTunes status is metadata_only');
    assertEqual(itunesTracks[0].playbackSource, undefined, '1h: iTunes never populates playbackSource');
    assertEqual(itunesTracks[0].licenseInfo.commercialCleared, false, '1i: commercialCleared=false');
    assertEqual(itunesTracks[0].licenseInfo.isPreviewClip, true, '1j: isPreviewClip=true');
    assert(
      (itunesTracks[0].unavailabilityReason || '').toLowerCase().includes('preview 30 detik'),
      '1k: iTunes unavailabilityReason explains 30s preview clip is non-playable'
    );
    assertEqual(
      itunesAdapter.validatePlaybackRights().allowed,
      false,
      '1l: iTunes validatePlaybackRights always rejects playback'
    );

    // Spoofed playable=true itunes_preview item MUST still be rejected by engine policy
    const spoofedItunesItem: SongRequestItem = {
      id: 'spoof_itunes_1',
      title: 'Komang',
      artist: 'Raim Laode',
      requester: 'attacker',
      durationSec: 30,
      requestedAt: Date.now(),
      sourceType: 'remote_url',
      provider: 'itunes_preview',
      playable: true,
      audioUrl: 'https://audio-ssl.itunes.apple.com/itunes-assets/Komang.m4a',
      platform: 'iTunes',
    };
    assertEqual(
      isPlayableSongRequestItem(spoofedItunesItem),
      false,
      '1m: isPlayableSongRequestItem rejects spoofed itunes_preview item'
    );

    const itunesOnlyEngine = new SongRequestEngine(new MusicCatalogOrchestrator());
    try {
      MockHtmlAudio.playedUrls = [];
      itunesOnlyEngine.configureContext({
        operatingMode: 'MODE_A_TIKTOK_COMPANION',
        catalogContext: {
          enableItunesCatalog: true,
          enableWikimediaCatalog: false,
          enableOpenCcCatalog: false,
          enableLocalAuthorizedCatalog: false,
        },
      });
      const itunesRes = await itunesOnlyEngine.handlePlayCommand('viewer_itunes', 'Komang', false);
      assertEqual(itunesRes.success, false, '1n: engine does NOT play iTunes 30s preview');
      assertEqual(itunesOnlyEngine.getState().queue.length, 0, '1o: iTunes never enters queue');
      assertEqual(MockHtmlAudio.playedUrls.length, 0, '1p: iTunes URL never passed to HTML5 Audio');
      assertEqual(
        itunesOnlyEngine.getState().lastCatalogReference?.provider,
        'itunes_preview',
        '1q: iTunes retained only as non-playable lastCatalogReference'
      );
    } finally {
      itunesOnlyEngine.destroy();
    }

    // =========================================================================
    // 2 & 3. Legal Full-Length Policy, Jamendo CC Allowlist, Ranking Priority & Short-Clip Rejection
    // =========================================================================
    const jamendoAdapter = new JamendoCatalogAdapter();
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          results: [
            {
              id: 'jam_ok',
              name: 'Ambient Horizon Full',
              artist_name: 'CC Producer',
              duration: 180,
              audio: 'https://mp3l.jamendo.com/download/track/1001/mp32/',
              shareurl: 'https://www.jamendo.com/track/1001',
              license_ccurl: 'https://creativecommons.org/licenses/by/4.0/',
            },
            {
              id: 'jam_custom_cc',
              name: 'Ambient Horizon Custom',
              artist_name: 'Custom Artist',
              duration: 180,
              audio: 'https://mp3l.jamendo.com/download/track/1002/mp32/',
              license_ccurl: 'https://creativecommons.org/licenses/custom/4.0/',
            },
            {
              id: 'jam_nc',
              name: 'Ambient Horizon NC',
              artist_name: 'NC Artist',
              duration: 180,
              audio: 'https://mp3l.jamendo.com/download/track/1003/mp32/',
              license_ccurl: 'https://creativecommons.org/licenses/by-nc/4.0/',
            },
            {
              id: 'jam_short',
              name: 'Ambient Horizon Short',
              artist_name: 'Short Artist',
              duration: 30,
              audio: 'https://mp3l.jamendo.com/download/track/1004/mp32/',
              license_ccurl: 'https://creativecommons.org/licenses/by/4.0/',
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )) as typeof fetch;

    const jamTracks = await jamendoAdapter.search('Ambient Horizon', {
      jamendoClientId: 'jam_client_test',
      jamendoCommercialLicensed: false,
    });
    const playableJam = jamTracks.filter((t) => t.playable);
    assertEqual(playableJam.length, 1, '2a: Jamendo accepts valid CC-BY >= 45s and rejects custom/NC/<45s');
    assertEqual(playableJam[0].providerTrackId, 'jam_ok', '2b: only valid commercial CC full-length Jamendo remains playable');
    assertEqual(
      jamTracks.filter((t) => !t.playable && t.status === 'rejected_by_policy' && !t.playbackSource).length,
      3,
      '2b2: Jamendo custom/NC/short clips are explicitly blocked with rejected_by_policy'
    );

    const iaAdapter = new InternetArchiveMusicAdapter();
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const urlStr = typeof input === 'string' ? input : input.toString();
      if (urlStr.includes('advancedsearch.php')) {
        return new Response(
          JSON.stringify({
            response: {
              docs: [
                {
                  identifier: 'ia_full_cc0',
                  title: 'Full Synth Song',
                  creator: 'Open Artist',
                  licenseurl: 'https://creativecommons.org/publicdomain/zero/1.0/',
                },
                {
                  identifier: 'ia_short_cc0',
                  title: 'Short Synth Snippet',
                  creator: 'Open Artist',
                  licenseurl: 'https://creativecommons.org/publicdomain/zero/1.0/',
                },
              ],
            },
          }),
          { status: 200 }
        );
      }
      if (urlStr.includes('/metadata/ia_full_cc0')) {
        return new Response(
          JSON.stringify({
            files: [{ name: 'full_synth.mp3', format: 'VBR MP3', length: '195' }],
          }),
          { status: 200 }
        );
      }
      if (urlStr.includes('/metadata/ia_short_cc0')) {
        return new Response(
          JSON.stringify({
            files: [{ name: 'short_synth.mp3', format: 'VBR MP3', length: '30' }],
          }),
          { status: 200 }
        );
      }
      return new Response('{}', { status: 404 });
    }) as typeof fetch;

    const iaTracks = await iaAdapter.search('Full Synth Song', { enableOpenCcCatalog: true });
    assertEqual(iaTracks.length, 1, '2c: Internet Archive rejects 30s remote snippets');
    assertEqual(iaTracks[0].providerTrackId, 'ia_full_cc0', '2d: IA retains full-length >= 45s track');

    const backendAdapter = new BackendMusicCatalogAdapter();
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          items: [
            {
              trackId: 'bk_short',
              title: 'Short Backend Preview',
              artist: 'Label',
              durationSec: 30,
              playable: true,
              audioUrl: 'https://cdn.example.com/short.mp3',
              commercialCleared: true,
            },
            {
              trackId: 'bk_full',
              title: 'Full Backend Anthem',
              artist: 'Label',
              durationSec: 210,
              playable: true,
              audioUrl: 'https://cdn.example.com/full.mp3',
              commercialCleared: true,
            },
          ],
        }),
        { status: 200 }
      )) as typeof fetch;

    const bkTracks = await backendAdapter.search('Backend Anthem', {
      backendUrl: 'https://catalog.example.com',
    });
    const playableBk = bkTracks.filter((t) => t.playable);
    assertEqual(playableBk.length, 1, '2e: Backend catalog rejects <45s track from playable candidates');
    assertEqual(playableBk[0].providerTrackId, 'bk_full', '2f: Backend accepts full-length cleared track');
    assertEqual(
      bkTracks.find((t) => t.providerTrackId === 'bk_short')?.status,
      'rejected_by_policy',
      '2f2: Backend <45s track marked rejected_by_policy'
    );
    assertEqual(MIN_FULL_LENGTH_DURATION_SEC, 45, '2g: minimum full-length duration threshold is 45s');

    // Wikimedia Commons adapter + ranking priority (local_authorized > full remote > discovery metadata)
    const wikiAdapter = new WikimediaCommonsMusicAdapter();
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const urlStr = typeof input === 'string' ? input : input.toString();
      if (urlStr.includes('commons.wikimedia.org')) {
        return new Response(
          JSON.stringify({
            query: {
              pages: {
                '101': {
                  pageid: 101,
                  title: 'File:Lofi_Chill_Beat.ogg',
                  fullurl: 'https://commons.wikimedia.org/wiki/File:Lofi_Chill_Beat.ogg',
                  imageinfo: [
                    {
                      url: 'https://upload.wikimedia.org/wikipedia/commons/a/ab/Lofi_Chill_Beat.ogg',
                      mime: 'audio/ogg',
                      duration: 142.4,
                      extmetadata: {
                        ObjectName: { value: 'Lofi Chill Beat' },
                        Artist: { value: 'Open Creator' },
                        LicenseShortName: { value: 'CC BY-SA 4.0' },
                        LicenseUrl: { value: 'https://creativecommons.org/licenses/by-sa/4.0/' },
                      },
                    },
                  ],
                },
                '102': {
                  pageid: 102,
                  title: 'File:Lofi_Chill_Short.ogg',
                  imageinfo: [
                    {
                      url: 'https://upload.wikimedia.org/wikipedia/commons/b/bc/Lofi_Chill_Short.ogg',
                      mime: 'audio/ogg',
                      duration: 28,
                      extmetadata: {
                        ObjectName: { value: 'Lofi Chill Beat Short' },
                        Artist: { value: 'Open Creator' },
                        LicenseShortName: { value: 'CC0' },
                      },
                    },
                  ],
                },
                '103': {
                  pageid: 103,
                  title: 'File:Lofi_Chill_Custom.ogg',
                  imageinfo: [
                    {
                      url: 'https://upload.wikimedia.org/wikipedia/commons/c/cd/Lofi_Chill_Custom.ogg',
                      mime: 'audio/ogg',
                      duration: 120,
                      extmetadata: {
                        ObjectName: { value: 'Lofi Chill Beat Custom' },
                        LicenseShortName: { value: 'CC BY 4.0' },
                        LicenseUrl: { value: 'https://creativecommons.org/licenses/custom/4.0/' },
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
      if (urlStr.includes('itunes.apple.com')) {
        return new Response(
          JSON.stringify({
            results: [
              {
                wrapperType: 'track',
                kind: 'song',
                trackId: 555,
                trackName: 'Lofi Chill Beat',
                artistName: 'Apple Artist',
                previewUrl: 'https://audio-ssl.itunes.apple.com/itunes-assets/Lofi.m4a',
                isStreamable: true,
              },
            ],
          }),
          { status: 200 }
        );
      }
      return new Response('{}', { status: 404 });
    }) as typeof fetch;

    const wikiTracks = await wikiAdapter.search('Lofi Chill Beat', { enableWikimediaCatalog: true });
    assertEqual(wikiTracks.length, 1, '2h: Wikimedia accepts CC BY-SA >= 45s and rejects <45s or unallowlisted LicenseUrl');
    assertEqual(wikiTracks[0].durationSec, 142, '2i: Wikimedia preserves imageinfo durationSec');
    assertEqual(
      wikiTracks[0].externalUrl,
      'https://commons.wikimedia.org/wiki/File%3ALofi_Chill_Beat.ogg',
      '2j: Wikimedia preserves source page URL'
    );
    assertEqual(
      wikiTracks[0].licenseInfo.licenseUrl,
      'https://creativecommons.org/licenses/by-sa/4.0/',
      '2k: Wikimedia preserves exact CC license URL'
    );

    const priorityOrchestrator = new MusicCatalogOrchestrator();
    const rankedRes = await priorityOrchestrator.searchCatalog('Lofi Chill Beat', {
      enableLocalAuthorizedCatalog: true,
      enableWikimediaCatalog: true,
      enableItunesCatalog: true,
      getLocalTracksMeta: async () => [
        {
          id: 'local_lofi_1',
          filename: 'Lofi Chill Beat.mp3',
          title: 'Lofi Chill Beat',
          artist: 'Open Creator',
          duration: 180,
          mimeType: 'audio/mpeg',
          sizeBytes: 3_000_000,
          addedAt: Date.now(),
        },
      ],
      getSessionLocalFile: (id: string) =>
        id === 'local_lofi_1' ? new File(['abc'], 'Lofi Chill Beat.mp3', { type: 'audio/mpeg' }) : undefined,
    });
    assertEqual(rankedRes.tracks[0].provider, 'local_authorized', '2l: local_authorized ranks #1 above remote CC');
    assertEqual(rankedRes.tracks[1].provider, 'wikimedia_commons', '2m: playable full-length Wikimedia CC ranks #2');
    assertEqual(rankedRes.tracks[2].provider, 'itunes_preview', '2n: non-playable iTunes discovery stays in metadata reference');
    assertEqual(rankedRes.tracks[2].playable, false, '2o: iTunes result in orchestrator remains playable=false');

    // =========================================================================
    // 3b. Metadata-only results (YouTube Music & Spotify) never queue or consume cooldown
    // =========================================================================
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const urlStr = typeof input === 'string' ? input : input.toString();
      if (urlStr.includes('googleapis.com/youtube')) {
        return new Response(
          JSON.stringify({
            items: [
              {
                id: { videoId: 'yt_only_1' },
                snippet: {
                  title: 'Exclusive Hit Song',
                  channelTitle: 'Official Vevo',
                },
              },
            ],
          }),
          { status: 200 }
        );
      }
      return new Response('{}', { status: 404 });
    }) as typeof fetch;

    const metaEngine = new SongRequestEngine(new MusicCatalogOrchestrator());
    try {
      metaEngine.configureContext({
        youtubeApiKey: 'test-yt-key',
        catalogContext: {
          enableLocalAuthorizedCatalog: false,
          enableOpenCcCatalog: false,
          enableWikimediaCatalog: false,
          enableItunesCatalog: false,
        },
      });
      const r1 = await metaEngine.handlePlayCommand('viewer_meta_cool', 'Exclusive Hit Song', false);
      assertEqual(r1.success, false, '3a: YouTube metadata-only fails playback');
      assertEqual(metaEngine.getState().queue.length, 0, '3b: YouTube metadata-only never enters queue');
      const r2 = await metaEngine.handlePlayCommand('viewer_meta_cool', 'Exclusive Hit Song', false);
      assert(
        !(r2.error || '').toLowerCase().includes('cooldown'),
        '3c: metadata-only rejection does NOT consume viewer cooldown'
      );
    } finally {
      metaEngine.destroy();
    }

    // =========================================================================
    // 4, 5, 6, 11, 12. NativeAndroidBridge Async Prepare/Error Waterfall, Duration Sync, Timeout & Completed Queue Advance
    // =========================================================================
    const mockBridge = new MockNativeAudioBridge();
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const urlStr = typeof input === 'string' ? input : input.toString();
      if (urlStr.includes('archive.org/advancedsearch')) {
        return new Response(
          JSON.stringify({
            response: {
              docs: [
                {
                  identifier: 'ia_broken_1',
                  title: 'Ocean Lights',
                  creator: 'Creator One',
                  licenseurl: 'https://creativecommons.org/publicdomain/zero/1.0/',
                },
              ],
            },
          }),
          { status: 200 }
        );
      }
      if (urlStr.includes('/metadata/ia_broken_1')) {
        return new Response(
          JSON.stringify({
            files: [{ name: 'ocean_broken.mp3', format: 'VBR MP3', length: '200' }],
          }),
          { status: 200 }
        );
      }
      if (urlStr.includes('commons.wikimedia.org')) {
        return new Response(
          JSON.stringify({
            query: {
              pages: {
                '901': {
                  pageid: 901,
                  title: 'File:Ocean_Lights_CC.ogg',
                  fullurl: 'https://commons.wikimedia.org/wiki/File:Ocean_Lights_CC.ogg',
                  imageinfo: [
                    {
                      url: 'https://upload.wikimedia.org/wikipedia/commons/9/91/Ocean_Lights_CC.ogg',
                      mime: 'audio/ogg',
                      // sengaja tidak ada duration metadata agar teruji update dari MediaPlayer prepared durationMs
                      extmetadata: {
                        ObjectName: { value: 'Ocean Lights' },
                        Artist: { value: 'Wiki Musician' },
                        LicenseShortName: { value: 'CC BY 4.0' },
                        LicenseUrl: { value: 'https://creativecommons.org/licenses/by/4.0/' },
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

    const nativeEngine = new SongRequestEngine(new MusicCatalogOrchestrator(), {
      nativeBridge: mockBridge,
      nativePrepareTimeoutMs: 80,
    });
    try {
      nativeEngine.configureContext({
        operatingMode: 'MODE_B_STREAMING_ENCODER',
        modeBStreaming: true,
        modeBAudioSource: 'mix',
        catalogContext: {
          enableOpenCcCatalog: true,
          enableWikimediaCatalog: true,
          enableItunesCatalog: false,
          enableLocalAuthorizedCatalog: false,
          verifyRemoteStreamAvailability: false,
        },
      });

      // Scenario 4 & 5: Candidate #1 resolves preparing lalu emit async error -> engine cleanup -> fallback ke #2 -> playing + real durationMs
      let stopCountBeforeCandidate2 = 0;
      mockBridge.onPlayMusicTrackHandler = async (opts) => {
        if (opts.sourceUri?.includes('ia_broken_1')) {
          setTimeout(() => {
            mockBridge.emitMusicState({
              trackId: opts.trackId,
              status: 'error',
              isPlaying: false,
              positionMs: 0,
              durationMs: 0,
              errorMessage: 'MediaPlayer async IO error 404',
              timestamp: Date.now(),
            });
          }, 10);
        } else {
          stopCountBeforeCandidate2 = mockBridge.stopCalls;
          setTimeout(() => {
            // Emit stale event dari track lain dulu -> harus diabaikan
            mockBridge.emitMusicState({
              trackId: 'stale_track_id_999',
              status: 'playing',
              isPlaying: true,
              positionMs: 0,
              durationMs: 30_000,
              timestamp: Date.now(),
            });
            // Emit valid event untuk candidate #2
            mockBridge.emitMusicState({
              trackId: opts.trackId,
              status: 'playing',
              isPlaying: true,
              positionMs: 0,
              durationMs: 194_000,
              timestamp: Date.now(),
            });
          }, 12);
        }
        return {
          success: true,
          trackId: opts.trackId,
          status: 'preparing',
          isNative: true,
        };
      };

      const nativeRes = await nativeEngine.handlePlayCommand('viewer_native', 'Ocean Lights', false);
      assertEqual(nativeRes.success, true, '4a: native waterfall fallback succeeds on candidate #2 after #1 async error');
      assertEqual(mockBridge.playCalls.length, 2, '4b: playMusicTrack attempted candidate #1 then candidate #2');
      assert(stopCountBeforeCandidate2 >= 1, '4c: engine invoked stopMusicTrack() cleanup after #1 error');
      assertEqual(nativeEngine.getState().isPlaying, true, '4d: state is playing after MediaPlayer confirmation');
      assertEqual(
        nativeEngine.getState().currentTrack?.provider,
        'wikimedia_commons',
        '4e: fallback landed on Wikimedia Commons full track'
      );
      assertEqual(nativeEngine.getState().durationSec, 194, '5a: real durationMs from native playing updates state durationSec');
      assertEqual(
        nativeEngine.getState().currentTrack?.durationSec,
        194,
        '5b: real durationSec synced onto currentTrack'
      );
      assertEqual(
        nativeEngine.getState().history[0]?.durationSec,
        194,
        '5c: real durationSec synced onto session history entry'
      );

      // Scenario 12a: Wikimedia attribution & license metadata preserved into queue/history
      assertEqual(
        nativeEngine.getState().history[0]?.sourcePageUrl,
        'https://commons.wikimedia.org/wiki/File%3AOcean_Lights_CC.ogg',
        '12a: Wikimedia sourcePageUrl preserved in history'
      );
      assertEqual(
        nativeEngine.getState().history[0]?.licenseUrl,
        'https://creativecommons.org/licenses/by/4.0/',
        '12b: Wikimedia licenseUrl preserved in history'
      );
      assert(
        Boolean(nativeEngine.getState().history[0]?.attribution?.includes('Wiki Musician')),
        '12c: Wikimedia attribution preserved in history'
      );

      // Scenario 12b: Mode B Stage 7 honestly reports 'warning' (not false 'success') without PCM encoder telemetry
      assertEqual(
        nativeEngine.getState().lastTestPipelineResult?.stages.stage7_audioRoutedToStream.status,
        'warning',
        '12d: Stage 7 reports warning honestly in Mode B without PCM encoder telemetry'
      );
      const preflight = nativeEngine.execute7StageTestPipeline('Ocean Lights', 'Host', true);
      assertEqual(
        preflight.stages.stage7_audioRoutedToStream.status,
        'pending',
        '12e: Pre-flight Stage 7 stays pending before playback starts'
      );

      // Scenario 11: Natural Android 'completed' musicState event advances FIFO queue
      const queuedNextTrack: SongRequestItem = {
        id: 'sr_queued_next_1',
        title: 'Ocean Lights Next',
        artist: 'Open Artist',
        requester: 'viewer_next',
        durationSec: 160,
        requestedAt: Date.now(),
        sourceType: 'remote_url',
        provider: 'internet_archive',
        playable: true,
        audioUrl: 'https://archive.org/download/next/next_song.mp3',
        platform: 'Archive',
      };
      const enqOk = await nativeEngine.enqueueAndPlayItem(queuedNextTrack);
      assertEqual(enqOk, true, '11a: second track enqueued into FIFO queue');
      assertEqual(nativeEngine.getState().queue.length, 1, '11b: queue length is 1');

      const completedTrackId = nativeEngine.getState().currentTrack?.id || '';
      mockBridge.emitMusicState({
        trackId: completedTrackId,
        status: 'completed',
        isPlaying: false,
        positionMs: 194_000,
        durationMs: 194_000,
        timestamp: Date.now(),
      });
      await new Promise((r) => setTimeout(r, 45));
      assertEqual(nativeEngine.getState().currentTrack?.id, 'sr_queued_next_1', '11c: completed event advances FIFO queue cleanly');
      assertEqual(nativeEngine.getState().isPlaying, true, '11d: next track becomes playing after confirmation');
      assertEqual(
        nativeEngine.getState().history.find((h) => h.trackId === completedTrackId)?.status,
        'completed',
        '11e: previous track marked completed in history'
      );

      // Scenario 6: Prepare timeout triggers cleanup & waterfall fallback to candidate #2
      await nativeEngine.stop();
      nativeEngine.clearQueue();
      nativeEngine.updatePolicy({ userCooldownSec: 0 });
      mockBridge.playCalls = [];
      const stopsBeforeTimeout = mockBridge.stopCalls;

      mockBridge.onPlayMusicTrackHandler = async (opts) => {
        if (opts.sourceUri?.includes('ia_broken_1')) {
          // Simulasi MediaPlayer macet di state 'preparing' tanpa pernah emit playing/error
          return { success: true, trackId: opts.trackId, status: 'preparing', isNative: true };
        }
        setTimeout(() => {
          mockBridge.emitMusicState({
            trackId: opts.trackId,
            status: 'playing',
            isPlaying: true,
            positionMs: 0,
            durationMs: 150_000,
            timestamp: Date.now(),
          });
        }, 10);
        return { success: true, trackId: opts.trackId, status: 'preparing', isNative: true };
      };

      const timeoutFallbackRes = await nativeEngine.handlePlayCommand('viewer_timeout', 'Ocean Lights', false);
      assertEqual(timeoutFallbackRes.success, true, '6a: prepare timeout triggers waterfall fallback to candidate #2');
      assert(mockBridge.stopCalls > stopsBeforeTimeout, '6b: timed-out candidate invokes stopMusicTrack() cleanup');
      assertEqual(
        timeoutFallbackRes.item?.provider,
        'wikimedia_commons',
        '6c: timed-out candidate #1 cleanly yields to working candidate #2'
      );
    } finally {
      nativeEngine.destroy();
    }

    // =========================================================================
    // 7 & 8. Live Session Isolation: Disconnect During Slow Search + Room/Account Switch
    // =========================================================================
    const sessionEngine = new SongRequestEngine(new MusicCatalogOrchestrator(), {
      nativeBridge: mockBridge,
      nativePrepareTimeoutMs: 500,
    });
    try {
      sessionEngine.configureContext({
        catalogContext: {
          enableOpenCcCatalog: false,
          enableWikimediaCatalog: true,
          enableItunesCatalog: false,
          enableLocalAuthorizedCatalog: false,
          verifyRemoteStreamAvailability: false,
        },
      });
      mockBridge.onPlayMusicTrackHandler = async (opts) => {
        setTimeout(() => {
          mockBridge.emitMusicState({
            trackId: opts.trackId,
            status: 'playing',
            isPlaying: true,
            positionMs: 0,
            durationMs: 180_000,
            timestamp: Date.now(),
          });
        }, 5);
        return { success: true, trackId: opts.trackId, status: 'preparing', isNative: true };
      };

      // First session in Room A: start playing track + add queued track
      sessionEngine.handleLiveConnectionChange(true, Date.now(), {
        roomId: 'room_A',
        username: 'creator_a',
      });
      globalThis.fetch = (async () =>
        new Response(
          JSON.stringify({
            query: {
              pages: {
                '910': {
                  pageid: 910,
                  title: 'File:Room_A_Song.ogg',
                  imageinfo: [
                    {
                      url: 'https://upload.wikimedia.org/wikipedia/commons/9/99/Room_A_Song.ogg',
                      mime: 'audio/ogg',
                      duration: 180,
                      extmetadata: {
                        ObjectName: { value: 'Room A Song' },
                        Artist: { value: 'Artist A' },
                        LicenseShortName: { value: 'CC0' },
                      },
                    },
                  ],
                },
              },
            },
          }),
          { status: 200 }
        )) as typeof fetch;

      const roomAPlay = await sessionEngine.handlePlayCommand('viewer_a1', 'Room A Song', false);
      assertEqual(roomAPlay.success, true, '8a: Room A starts playing');
      const roomAQueue = await sessionEngine.handlePlayCommand('viewer_a2', 'Room A Song', false);
      assertEqual(roomAQueue.success, true, '8b: Room A queues second track');
      assertEqual(sessionEngine.getState().queue.length, 1, '8c: Room A queue populated');
      const historyCountBeforeSwitch = sessionEngine.getState().history.length;

      // Scenario 8: Switch to Room B -> clears Room A queue & stops active playback, keeps bounded history
      const stopsBeforeSwitch = mockBridge.stopCalls;
      sessionEngine.handleLiveConnectionChange(true, Date.now(), {
        roomId: 'room_B',
        username: 'creator_b',
      });
      assertEqual(sessionEngine.getState().currentTrack, null, '8d: switching room clears active currentTrack');
      assertEqual(sessionEngine.getState().queue.length, 0, '8e: switching room clears stale queue');
      assert(mockBridge.stopCalls > stopsBeforeSwitch, '8f: switching room stops native playback');
      assertEqual(
        sessionEngine.getState().history.length,
        historyCountBeforeSwitch,
        '8g: switching room preserves bounded playback history'
      );

      // Scenario 7: Disconnect mid-slow-search cancels stale result cleanly
      globalThis.fetch = (async () => {
        await new Promise((r) => setTimeout(r, 45));
        return new Response(
          JSON.stringify({
            query: {
              pages: {
                '911': {
                  pageid: 911,
                  title: 'File:Late_Search_Song.ogg',
                  imageinfo: [
                    {
                      url: 'https://upload.wikimedia.org/wikipedia/commons/9/98/Late_Search_Song.ogg',
                      mime: 'audio/ogg',
                      duration: 180,
                      extmetadata: {
                        ObjectName: { value: 'Late Search Song' },
                        Artist: { value: 'Late Artist' },
                        LicenseShortName: { value: 'CC0' },
                      },
                    },
                  ],
                },
              },
            },
          }),
          { status: 200 }
        );
      }) as typeof fetch;

      const slowSearchPromise = sessionEngine.handlePlayCommand('viewer_slow', 'Late Search Song', false);
      await new Promise((r) => setTimeout(r, 15));
      sessionEngine.handleLiveConnectionChange(false, Date.now());
      const slowRes = await slowSearchPromise;
      assertEqual(slowRes.success, false, '7a: slow search resolved after disconnect is discarded cleanly');
      assertEqual(sessionEngine.getState().currentTrack, null, '7b: stale search never populates currentTrack');
      assertEqual(sessionEngine.getState().queue.length, 0, '7c: stale search never populates queue');
      assertEqual(sessionEngine.getState().isPlaying, false, '7d: stale search never starts playback');
    } finally {
      sessionEngine.destroy();
    }

    // =========================================================================
    // 9 & 10. Strict Fail-Closed Host Authorization & Empty `!play` Behavior
    // =========================================================================
    const authEngine = new SongRequestEngine(new MusicCatalogOrchestrator(), {
      nativeBridge: mockBridge,
      nativePrepareTimeoutMs: 500,
    });
    try {
      authEngine.configureContext({
        catalogContext: {
          enableOpenCcCatalog: false,
          enableWikimediaCatalog: false,
          enableItunesCatalog: false,
          enableLocalAuthorizedCatalog: false,
        },
      });
      mockBridge.onPlayMusicTrackHandler = async (opts) => {
        setTimeout(() => {
          mockBridge.emitMusicState({
            trackId: opts.trackId,
            status: 'playing',
            isPlaying: true,
            positionMs: 0,
            durationMs: 170_000,
            timestamp: Date.now(),
          });
        }, 5);
        return { success: true, trackId: opts.trackId, status: 'preparing', isNative: true };
      };

      const t1: SongRequestItem = {
        id: 'auth_t1',
        title: 'First Authorized Song',
        artist: 'Open',
        requester: 'viewer_1',
        durationSec: 170,
        requestedAt: Date.now(),
        sourceType: 'remote_url',
        provider: 'internet_archive',
        playable: true,
        audioUrl: 'https://archive.org/download/auth1/song1.mp3',
        platform: 'Archive',
      };
      const t2: SongRequestItem = {
        id: 'auth_t2',
        title: 'Second Authorized Song',
        artist: 'Open',
        requester: 'viewer_2',
        durationSec: 170,
        requestedAt: Date.now(),
        sourceType: 'remote_url',
        provider: 'internet_archive',
        playable: true,
        audioUrl: 'https://archive.org/download/auth2/song2.mp3',
        platform: 'Archive',
      };

      const startTime = Date.now();
      authEngine.handleLiveConnectionChange(true, startTime - 5000, {
        roomId: 'room_auth_1',
        username: 'real_creator',
      });
      await authEngine.enqueueAndPlayItem(t1);
      await authEngine.enqueueAndPlayItem(t2);
      assertEqual(authEngine.getState().currentTrack?.id, 'auth_t1', '9a: t1 playing');
      assertEqual(authEngine.getState().queue.length, 1, '9b: t2 queued');

      // 9c: Tanpa verifiedRoomOwner, sender dengan username sama persis ('real_creator') TETAP ditolak (fail-closed)
      streamEventBus.emit({
        id: 'evt_unverified_host_handle',
        type: 'chat',
        username: 'real_creator',
        userId: 'uid_999',
        detail: '!next',
        timestamp: startTime,
        isSimulation: false,
      });
      await new Promise((r) => setTimeout(r, 25));
      assertEqual(
        authEngine.getState().currentTrack?.id,
        'auth_t1',
        '9c: fail-closed rejects !next when verifiedRoomOwner is absent even if username matches'
      );

      // Pause t1, lalu coba empty `!play` sebagai viewer biasa -> MUST fail & NOT resume
      await authEngine.pause();
      assertEqual(authEngine.getState().playbackStatus, 'paused', '10a: t1 paused');
      streamEventBus.emit({
        id: 'evt_viewer_empty_play',
        type: 'chat',
        username: 'viewer_untrusted',
        userId: 'uid_viewer_1',
        detail: '!play',
        timestamp: startTime + 10,
        isSimulation: false,
      });
      await new Promise((r) => setTimeout(r, 25));
      assertEqual(authEngine.getState().isPlaying, false, '10b: empty !play from viewer does NOT resume playback');
      assert(
        (authEngine.getState().lastError || '').includes('Format salah. Ketik: !play <judul lagu>'),
        '10c: empty !play from viewer returns format error'
      );

      // Konfigurasikan verifiedRoomOwner sah -> handle-only tanpa userId tetap ditolak; userId salah ditolak
      authEngine.configureContext({
        connectedRoomId: 'room_auth_1',
        verifiedRoomOwner: {
          roomId: 'room_auth_1',
          ownerUserId: 'uid_owner_777',
          verifiedByTransport: true,
        },
      });
      streamEventBus.emit({
        id: 'evt_spoof_handle_only',
        type: 'chat',
        username: 'real_creator',
        detail: '!skip',
        timestamp: startTime + 20,
        isSimulation: false,
      });
      await new Promise((r) => setTimeout(r, 25));
      assertEqual(authEngine.getState().currentTrack?.id, 'auth_t1', '9d: handle-only without userId rejected');

      // Empty `!play` oleh verified Host saat paused -> resume t1 cleanly!
      streamEventBus.emit({
        id: 'evt_host_empty_play_resume',
        type: 'chat',
        username: 'any_display_handle',
        userId: 'uid_owner_777',
        detail: '!play',
        timestamp: startTime + 30,
        isSimulation: false,
      });
      await new Promise((r) => setTimeout(r, 30));
      assertEqual(authEngine.getState().isPlaying, true, '10d: empty !play from verified Host resumes paused track');

      // Empty `!play` lagi saat sedang playing -> TIDAK toggle pause!
      streamEventBus.emit({
        id: 'evt_host_empty_play_while_playing',
        type: 'chat',
        username: 'any_display_handle',
        userId: 'uid_owner_777',
        detail: '!play',
        timestamp: startTime + 40,
        isSimulation: false,
      });
      await new Promise((r) => setTimeout(r, 25));
      assertEqual(
        authEngine.getState().isPlaying,
        true,
        '10e: empty !play from verified Host while already playing does NOT pause playback'
      );

      // `!next` oleh verified Host -> skip ke t2!
      streamEventBus.emit({
        id: 'evt_host_verified_next',
        type: 'chat',
        username: 'creator_new_handle',
        userId: 'uid_owner_777',
        detail: '!next',
        timestamp: startTime + 50,
        isSimulation: false,
      });
      await new Promise((r) => setTimeout(r, 40));
      assertEqual(authEngine.getState().currentTrack?.id, 'auth_t2', '9e: verified Room Owner !next skips to t2');
      assertEqual(authEngine.getState().queue.length, 0, '9f: queue emptied after advancing t2');

      // Reset idle dengan queue berisi t1, lalu empty `!play` oleh verified Host memutar t1
      await authEngine.stop();
      authEngine.setQueue([t1]);
      streamEventBus.emit({
        id: 'evt_host_empty_play_idle_queue',
        type: 'chat',
        username: 'creator_new_handle',
        userId: 'uid_owner_777',
        detail: '!play',
        timestamp: startTime + 60,
        isSimulation: false,
      });
      await new Promise((r) => setTimeout(r, 40));
      assertEqual(authEngine.getState().currentTrack?.id, 'auth_t1', '10f: empty !play from verified Host starts queued track when idle');
    } finally {
      authEngine.destroy();
    }

    // =========================================================================
    // 12c. Native Android & UI Structural Verification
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
    const musicCenterTsx = readFileSync(
      join(process.cwd(), 'src/components/MusicCenterView.tsx'),
      'utf8'
    );

    assert(
      nativePlayerJava.includes('ALLOW_CAPTURE_BY_ALL') &&
        nativePlayerJava.includes('toggleMute()') &&
        nativePlayerJava.includes('mSessionGeneration++;'),
      '12f: NativeMusicPlayer enables ALLOW_CAPTURE_BY_ALL, toggleMute(), and increments mSessionGeneration in setErrorLocked()'
    );
    assert(
      companionPluginJava.includes('player.toggleMute()') &&
        !companionPluginJava.includes('mMusicMuted'),
      '12g: FloatingCompanionPlugin delegates HUD mute directly to NativeMusicPlayer'
    );
    assert(
      queueManagerTsx.includes('const realIndex = queue.findIndex') &&
        !queueManagerTsx.includes('iTunes Preview 30 dtk'),
      '12h: UnifiedQueueManager reorders by real queue index and removes iTunes 30s from playable sources'
    );
    assert(
      !musicCenterTsx.includes('Playable (30s Preview)'),
      '12i: MusicCenterView no longer displays iTunes 30s preview as Playable'
    );

    console.log(`songRequestComplete.test.ts: PASS (${assertions} assertions)`);
  } finally {
    globalThis.fetch = originalFetch;
    (globalThis as { Audio?: unknown }).Audio = originalAudio;
    MockHtmlAudio.failUrls.clear();
  }
}

void runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
