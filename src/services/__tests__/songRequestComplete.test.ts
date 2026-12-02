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
  classifyCommercialCcLicenseUrl,
  isCommercialClearedLicenseUrl,
  parseArchiveDurationSeconds,
} from '../musicCatalogProviders';
import {
  SongRequestEngine,
  classifyLiveTransportStatus,
  songRequestEngine,
  isPlayableSongRequestItem,
  sanitizeHistoryTrackSnapshot,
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
                  title: 'Short Synth Song',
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
    const playableIa = iaTracks.filter((t) => t.playable);
    const shortIa = iaTracks.find((t) => t.providerTrackId === 'ia_short_cc0');
    assertEqual(playableIa.length, 1, '2c: Internet Archive rejects 30s remote snippets from playable candidates');
    assertEqual(playableIa[0].providerTrackId, 'ia_full_cc0', '2d: IA retains full-length >= 45s track');
    assertEqual(shortIa?.status, 'rejected_by_policy', '2d2: IA <45s snippet marked rejected_by_policy');
    assertEqual(shortIa?.playbackSource, undefined, '2d3: IA <45s snippet omits playbackSource');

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
    const playableWiki = wikiTracks.filter((t) => t.playable);
    const shortMissingUrlWiki = wikiTracks.find((t) => t.providerTrackId === '102');
    const customUrlWiki = wikiTracks.find((t) => t.providerTrackId === '103');
    assertEqual(playableWiki.length, 1, '2h: Wikimedia accepts CC BY-SA >= 45s and rejects <45s or unallowlisted LicenseUrl');
    assertEqual(playableWiki[0].durationSec, 142, '2i: Wikimedia preserves imageinfo durationSec');
    assertEqual(
      playableWiki[0].externalUrl,
      'https://commons.wikimedia.org/wiki/File%3ALofi_Chill_Beat.ogg',
      '2j: Wikimedia preserves source page URL'
    );
    assertEqual(
      playableWiki[0].licenseInfo.licenseUrl,
      'https://creativecommons.org/licenses/by-sa/4.0/',
      '2k: Wikimedia preserves exact CC license URL'
    );
    assertEqual(shortMissingUrlWiki?.playable, false, '2k2: Wikimedia missing LicenseUrl + <45s is NOT playable');
    assertEqual(shortMissingUrlWiki?.playbackSource, undefined, '2k3: non-playable Wikimedia omits playbackSource');
    assertEqual(customUrlWiki?.status, 'rejected_by_policy', '2k4: custom LicenseUrl rejected_by_policy');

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
                      duration: 180,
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
      let durationSourceDuringPreparing: string | undefined;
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
          durationSourceDuringPreparing = nativeEngine.getState().currentTrack?.durationSource;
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
      assertEqual(
        durationSourceDuringPreparing,
        'provider_metadata',
        '5a0: durationSource stays provider_metadata while preparing before MediaPlayer confirms playing'
      );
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
        nativeEngine.getState().currentTrack?.durationSource,
        'media_player_prepared',
        '5b2: durationSource updates to media_player_prepared ONLY after native playing confirms durationMs'
      );
      assertEqual(
        nativeEngine.getState().history[0]?.durationSec,
        194,
        '5c: real durationSec synced onto session history entry'
      );
      assertEqual(
        nativeEngine.getState().history[0]?.trackSnapshot.durationSource,
        'media_player_prepared',
        '5c2: media_player_prepared synced onto history trackSnapshot'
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
                        LicenseUrl: { value: 'https://creativecommons.org/publicdomain/zero/1.0/' },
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

    // =========================================================================
    // 13. License URL & Remote Duration Validation Hardening Matrix
    // =========================================================================

    // 13a. Strict CC commercial license URL validation
    const acceptedCcUrls = [
      'https://creativecommons.org/publicdomain/zero/1.0/',
      'https://creativecommons.org/publicdomain/zero/1.0',
      'https://creativecommons.org/licenses/by/1.0/',
      'https://creativecommons.org/licenses/by/2.0/',
      'https://creativecommons.org/licenses/by/2.1/',
      'https://creativecommons.org/licenses/by/2.5/',
      'https://creativecommons.org/licenses/by/3.0/',
      'https://creativecommons.org/licenses/by/4.0/',
      'https://creativecommons.org/licenses/by/4.0',
      'https://creativecommons.org/licenses/by-sa/1.0/',
      'https://creativecommons.org/licenses/by-sa/2.0/',
      'https://creativecommons.org/licenses/by-sa/3.0/',
      'https://creativecommons.org/licenses/by-sa/4.0/',
    ];
    for (const url of acceptedCcUrls) {
      assertEqual(isCommercialClearedLicenseUrl(url), true, `13a-accept: ${url}`);
    }

    const rejectedLicenseUrls: Array<string | null | undefined> = [
      '',
      null,
      undefined,
      'not-a-valid-url',
      'https://creativecommons.org/licenses/by-nc/4.0/',
      'https://creativecommons.org/licenses/by-nd/4.0/',
      'https://creativecommons.org/licenses/by-nc-sa/4.0/',
      'https://creativecommons.org/licenses/by-nc-nd/4.0/',
      'https://creativecommons.org/licenses/custom/4.0/',
      'https://creativecommons.org/publicdomain/mark/1.0/',
      'https://creativecommons.org/publicdomain/mark/1.0',
      'https://evil.example/creativecommons.org/licenses/by/4.0/',
      'https://creativecommons.org.evil.example/licenses/by/4.0/',
      'https://creativecommons.org/licenses/by/4.0/extra',
      'https://creativecommons.org/licenses/by/4.0/?ref=creativecommons.org/licenses/by/4.0/',
      'https://creativecommons.org/licenses/by/4.0/#fragment',
      'http://creativecommons.org/licenses/by/4.0/',
      'https://user@creativecommons.org/licenses/by/4.0/',
      'https://user:pass@creativecommons.org/licenses/by/4.0/',
      'https://creativecommons.org:443/licenses/by/4.0/',
      'https://creativecommons.org:443/licenses/by-sa/4.0/',
      'https://creativecommons.org:443/publicdomain/zero/1.0/',
      'https://creativecommons.org:443/publicdomain/mark/1.0/',
      'https://creativecommons.org:/licenses/by/4.0/',
      'https://creativecommons.org:8443/licenses/by/4.0/',
      'https://creativecommons.org/licenses/%62%79/4.0/',
      'https://creativecommons.org/licenses/by//4.0/',
      'https://creativecommons.org/licenses/by/../by/4.0/',
    ];
    for (const url of rejectedLicenseUrls) {
      assertEqual(isCommercialClearedLicenseUrl(url), false, `13a-reject: ${String(url)}`);
    }

    const explicitPortBy = classifyCommercialCcLicenseUrl('https://creativecommons.org:443/licenses/by/4.0/');
    assertEqual(explicitPortBy.cleared, false, '13a-port443-1: explicit :443 CC BY is rejected');
    assertEqual(explicitPortBy.kind, 'rejected', '13a-port443-2: explicit :443 CC BY kind is rejected');

    const explicitPortBySa = classifyCommercialCcLicenseUrl('https://creativecommons.org:443/licenses/by-sa/4.0/');
    assertEqual(explicitPortBySa.cleared, false, '13a-port443-3: explicit :443 CC BY-SA is rejected');
    assertEqual(explicitPortBySa.kind, 'rejected', '13a-port443-4: explicit :443 CC BY-SA kind is rejected');

    const canonicalBy = classifyCommercialCcLicenseUrl('https://creativecommons.org/licenses/by/4.0/');
    assertEqual(canonicalBy.cleared, true, '13a-canonical-1: canonical CC BY without port accepted');
    assertEqual(canonicalBy.kind, 'cc_by', '13a-canonical-2: canonical CC BY classified as cc_by');

    const canonicalCc0 = classifyCommercialCcLicenseUrl('https://creativecommons.org/publicdomain/zero/1.0/');
    assertEqual(canonicalCc0.cleared, true, '13a-canonical-3: canonical CC0 without port accepted');
    assertEqual(canonicalCc0.kind, 'cc0', '13a-canonical-4: canonical CC0 classified as cc0');

    const pdmClass = classifyCommercialCcLicenseUrl('https://creativecommons.org/publicdomain/mark/1.0/');
    assertEqual(pdmClass.cleared, false, '13a-pdm1: PDM is not commercial cleared');
    assertEqual(pdmClass.kind, 'pdm', '13a-pdm2: PDM classified as pdm, never cc0');
    assertEqual(pdmClass.label, 'Public Domain Mark 1.0', '13a-pdm3: PDM label is honest');

    // 13b. Wikimedia: LicenseShortName without LicenseUrl rejected; spoofed URL rejected; missing duration -> metadata_only
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          query: {
            pages: {
              '201': {
                pageid: 201,
                title: 'File:Harbor_Missing_Url.ogg',
                imageinfo: [
                  {
                    url: 'https://upload.wikimedia.org/wikipedia/commons/2/01/Harbor_Missing_Url.ogg',
                    mime: 'audio/ogg',
                    duration: 180,
                    extmetadata: {
                      ObjectName: { value: 'Harbor Song Missing Url' },
                      Artist: { value: 'Wiki Artist' },
                      LicenseShortName: { value: 'CC BY 4.0' },
                    },
                  },
                ],
              },
              '202': {
                pageid: 202,
                title: 'File:Harbor_Spoof_Url.ogg',
                imageinfo: [
                  {
                    url: 'https://upload.wikimedia.org/wikipedia/commons/2/02/Harbor_Spoof_Url.ogg',
                    mime: 'audio/ogg',
                    duration: 180,
                    extmetadata: {
                      ObjectName: { value: 'Harbor Song Spoof Url' },
                      Artist: { value: 'Spoof Artist' },
                      LicenseShortName: { value: 'CC BY 4.0' },
                      LicenseUrl: { value: 'https://evil.example/creativecommons.org/licenses/by/4.0/' },
                    },
                  },
                ],
              },
              '203': {
                pageid: 203,
                title: 'File:Harbor_No_Duration.ogg',
                imageinfo: [
                  {
                    url: 'https://upload.wikimedia.org/wikipedia/commons/2/03/Harbor_No_Duration.ogg',
                    mime: 'audio/ogg',
                    extmetadata: {
                      ObjectName: { value: 'Harbor Song Unknown Dur' },
                      Artist: { value: 'Silent Artist' },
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
      )) as typeof fetch;

    const wikiHardeningTracks = await wikiAdapter.search('Harbor Song', { enableWikimediaCatalog: true });
    assertEqual(wikiHardeningTracks.length, 3, '13b1: Wikimedia returns non-playable discovery records for attribution');
    const wikiMissingUrl = wikiHardeningTracks.find((t) => t.providerTrackId === '201');
    const wikiSpoofUrl = wikiHardeningTracks.find((t) => t.providerTrackId === '202');
    const wikiNoDuration = wikiHardeningTracks.find((t) => t.providerTrackId === '203');

    assertEqual(wikiMissingUrl?.playable, false, '13b2: LicenseShortName without LicenseUrl is NOT playable');
    assertEqual(wikiMissingUrl?.playbackSource, undefined, '13b3: missing LicenseUrl omits playbackSource');
    assertEqual(wikiMissingUrl?.licenseInfo.commercialCleared, false, '13b4: missing LicenseUrl not commercialCleared');
    assert(Boolean(wikiMissingUrl?.externalUrl && wikiMissingUrl?.attribution.includes('Wiki Artist')), '13b5: preserves discovery metadata');

    assertEqual(wikiSpoofUrl?.playable, false, '13b6: spoofed LicenseUrl rejected');
    assertEqual(wikiSpoofUrl?.status, 'rejected_by_policy', '13b7: spoofed LicenseUrl status rejected_by_policy');
    assertEqual(wikiSpoofUrl?.playbackSource, undefined, '13b8: spoofed LicenseUrl omits playbackSource');

    assertEqual(wikiNoDuration?.playable, false, '13b9: Wikimedia missing duration is NOT playable');
    assertEqual(wikiNoDuration?.status, 'metadata_only', '13b10: Wikimedia missing duration is metadata_only');
    assertEqual(wikiNoDuration?.durationSource, 'unknown', '13b11: Wikimedia missing duration sets durationSource=unknown');
    assertEqual(wikiNoDuration?.playbackSource, undefined, '13b12: Wikimedia missing duration omits playbackSource');
    assertEqual(wikiAdapter.validatePlaybackRights(wikiNoDuration!).allowed, false, '13b13: validatePlaybackRights rejects unknown duration');

    const wikiNoDurEngine = new SongRequestEngine(new MusicCatalogOrchestrator(), {
      nativeBridge: mockBridge,
    });
    try {
      MockHtmlAudio.playedUrls = [];
      mockBridge.playCalls = [];
      wikiNoDurEngine.configureContext({
        catalogContext: {
          enableWikimediaCatalog: true,
          enableOpenCcCatalog: false,
          enableItunesCatalog: false,
          enableLocalAuthorizedCatalog: false,
        },
      });
      const noDurPlayRes = await wikiNoDurEngine.handlePlayCommand('viewer_nodur', 'Harbor Song Unknown Dur', false);
      assertEqual(noDurPlayRes.success, false, '13b14: engine rejects missing-duration Wikimedia track from LIVE playback');
      assertEqual(mockBridge.playCalls.length, 0, '13b15: missing-duration track never sent to NativeMusicPlayer');
      assertEqual(MockHtmlAudio.playedUrls.length, 0, '13b16: missing-duration track never sent to HTMLAudioElement');
    } finally {
      wikiNoDurEngine.destroy();
    }

    // 13c. Jamendo: boolean cczero, non-boolean string "true", cczero + spoofed URL, NC/ND, unknown duration
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          results: [
            {
              id: 'jam_cc0_bool',
              name: 'Solar Drift CC0',
              artist_name: 'Bool Artist',
              duration: 150,
              audio: 'https://mp3l.jamendo.com/download/track/2001/mp32/',
              licenses: { cczero: true },
            },
            {
              id: 'jam_cc0_str',
              name: 'Solar Drift String',
              artist_name: 'Str Artist',
              duration: 150,
              audio: 'https://mp3l.jamendo.com/download/track/2002/mp32/',
              licenses: { cczero: 'true' },
            },
            {
              id: 'jam_cc0_spoof_url',
              name: 'Solar Drift Spoof',
              artist_name: 'Spoof Artist',
              duration: 150,
              audio: 'https://mp3l.jamendo.com/download/track/2003/mp32/',
              license_ccurl: 'https://evil.example/creativecommons.org/publicdomain/zero/1.0/',
              licenses: { cczero: true },
            },
            {
              id: 'jam_no_dur',
              name: 'Solar Drift Unknown Dur',
              artist_name: 'NoDur Artist',
              duration: 0,
              audio: 'https://mp3l.jamendo.com/download/track/2004/mp32/',
              license_ccurl: 'https://creativecommons.org/licenses/by/4.0/',
            },
          ],
        }),
        { status: 200 }
      )) as typeof fetch;

    const jamHardening = await jamendoAdapter.search('Solar Drift', {
      jamendoClientId: 'jam_test_cid',
      jamendoCommercialLicensed: false,
    });
    const jamBool = jamHardening.find((t) => t.providerTrackId === 'jam_cc0_bool');
    const jamStr = jamHardening.find((t) => t.providerTrackId === 'jam_cc0_str');
    const jamSpoof = jamHardening.find((t) => t.providerTrackId === 'jam_cc0_spoof_url');
    const jamNoDur = jamHardening.find((t) => t.providerTrackId === 'jam_no_dur');

    assertEqual(jamBool?.playable, true, '13c1: Jamendo strict boolean cczero===true without bad URL is playable');
    assertEqual(jamBool?.licenseInfo.commercialCleared, true, '13c2: cczero===true commercialCleared=true');
    assertEqual(jamStr?.playable, false, '13c3: Jamendo string cczero="true" is rejected');
    assertEqual(jamStr?.status, 'rejected_by_policy', '13c4: non-boolean cczero marked rejected_by_policy');
    assertEqual(jamSpoof?.playable, false, '13c5: Jamendo cczero=true does NOT override invalid license_ccurl');
    assertEqual(jamSpoof?.licenseInfo.commercialCleared, false, '13c6: spoofed license_ccurl keeps commercialCleared=false');
    assertEqual(jamNoDur?.playable, false, '13c7: Jamendo missing/0 duration is NOT playable');
    assertEqual(jamNoDur?.status, 'metadata_only', '13c8: Jamendo missing/0 duration marked metadata_only');
    assertEqual(jamNoDur?.durationSource, 'unknown', '13c9: Jamendo 0 duration uses durationSource=unknown');
    assertEqual(jamNoDur?.playbackSource, undefined, '13c10: Jamendo 0 duration omits playbackSource');

    // 13d. Internet Archive: parseArchiveDurationSeconds, query exclusion of PDM, HH:MM:SS / MM:SS, byte size never used
    assertEqual(parseArchiveDurationSeconds(195), 195, '13d1: numeric duration parsed');
    assertEqual(parseArchiveDurationSeconds('195'), 195, '13d2: numeric string duration parsed');
    assertEqual(parseArchiveDurationSeconds('03:15'), 195, '13d3: MM:SS parsed');
    assertEqual(parseArchiveDurationSeconds('01:02:03'), 3723, '13d4: HH:MM:SS parsed');
    assertEqual(parseArchiveDurationSeconds('0:30'), 30, '13d5: short MM:SS parsed accurately');
    assertEqual(parseArchiveDurationSeconds('03:75'), 0, '13d6: invalid seconds rejected');
    assertEqual(parseArchiveDurationSeconds('bad-len'), 0, '13d7: invalid string returns 0');

    let iaSearchQuerySeen = '';
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const urlStr = typeof input === 'string' ? input : input.toString();
      if (urlStr.includes('advancedsearch.php')) {
        iaSearchQuerySeen = urlStr;
        return new Response(
          JSON.stringify({
            response: {
              docs: [
                {
                  identifier: 'ia_mmss_full',
                  title: 'Night Signal MMSS',
                  creator: 'Archive Synth',
                  licenseurl: 'https://creativecommons.org/licenses/by/4.0/',
                },
                {
                  identifier: 'ia_hhmmss_full',
                  title: 'Night Signal Long',
                  creator: 'Archive Long',
                  licenseurl: 'https://creativecommons.org/licenses/by-sa/4.0/',
                },
                {
                  identifier: 'ia_missing_len_with_size',
                  title: 'Night Signal Unknown Dur',
                  creator: 'Unknown Dur Artist',
                  licenseurl: 'https://creativecommons.org/publicdomain/zero/1.0/',
                },
                {
                  identifier: 'ia_runtime_single',
                  title: 'Night Signal Runtime',
                  creator: 'Runtime Artist',
                  licenseurl: 'https://creativecommons.org/licenses/by/4.0/',
                },
                {
                  identifier: 'ia_pdm_item',
                  title: 'Night Signal PDM',
                  creator: 'PDM Composer',
                  licenseurl: 'https://creativecommons.org/publicdomain/mark/1.0/',
                },
              ],
            },
          }),
          { status: 200 }
        );
      }
      if (urlStr.includes('/metadata/ia_mmss_full')) {
        return new Response(
          JSON.stringify({ files: [{ name: 'signal.mp3', format: 'VBR MP3', length: '03:15', size: '4500000' }] }),
          { status: 200 }
        );
      }
      if (urlStr.includes('/metadata/ia_hhmmss_full')) {
        return new Response(
          JSON.stringify({ files: [{ name: 'long.mp3', format: 'VBR MP3', length: '01:02:03' }] }),
          { status: 200 }
        );
      }
      if (urlStr.includes('/metadata/ia_missing_len_with_size')) {
        return new Response(
          JSON.stringify({ files: [{ name: 'unknown.mp3', format: 'VBR MP3', size: '5120000' }] }),
          { status: 200 }
        );
      }
      if (urlStr.includes('/metadata/ia_runtime_single')) {
        return new Response(
          JSON.stringify({
            metadata: { runtime: '04:00' },
            files: [{ name: 'runtime.mp3', format: 'VBR MP3' }],
          }),
          { status: 200 }
        );
      }
      if (urlStr.includes('/metadata/ia_pdm_item')) {
        return new Response(
          JSON.stringify({ files: [{ name: 'pdm.mp3', format: 'VBR MP3', length: '210' }] }),
          { status: 200 }
        );
      }
      return new Response('{}', { status: 404 });
    }) as typeof fetch;

    const iaHardening = await iaAdapter.search('Night Signal', { enableOpenCcCatalog: true });
    assert(
      !decodeURIComponent(iaSearchQuerySeen).includes('publicdomain/mark'),
      '13d8: IA search query no longer requests publicdomain/mark'
    );
    const iaMmss = iaHardening.find((t) => t.providerTrackId === 'ia_mmss_full');
    const iaHhmmss = iaHardening.find((t) => t.providerTrackId === 'ia_hhmmss_full');
    const iaUnknown = iaHardening.find((t) => t.providerTrackId === 'ia_missing_len_with_size');
    const iaRuntime = iaHardening.find((t) => t.providerTrackId === 'ia_runtime_single');
    const iaPdm = iaHardening.find((t) => t.providerTrackId === 'ia_pdm_item');

    assertEqual(iaMmss?.durationSec, 195, '13d9: IA MM:SS length parsed to 195s');
    assertEqual(iaMmss?.playable, true, '13d10: IA MM:SS >= 45s is playable');
    assertEqual(iaHhmmss?.durationSec, 3723, '13d11: IA HH:MM:SS length parsed to 3723s');
    assertEqual(iaHhmmss?.playable, true, '13d12: IA HH:MM:SS >= 45s is playable');
    assertEqual(iaUnknown?.durationSec, 0, '13d13: IA missing length NEVER reads byte size as duration');
    assertEqual(iaUnknown?.durationSource, 'unknown', '13d14: IA missing length sets durationSource=unknown');
    assertEqual(iaUnknown?.status, 'metadata_only', '13d15: IA missing length is metadata_only');
    assertEqual(iaUnknown?.playable, false, '13d16: IA missing length is NOT playable');
    assertEqual(iaUnknown?.playbackSource, undefined, '13d17: IA missing length omits playbackSource');
    assert(
      Boolean(iaUnknown?.externalUrl?.includes('ia_missing_len_with_size') && iaUnknown?.attribution.includes('Unknown Dur Artist')),
      '13d18: IA missing length preserves externalUrl and attribution'
    );
    assertEqual(iaRuntime?.durationSec, 240, '13d19: IA falls back to metadata.runtime for single audio file');
    assertEqual(iaRuntime?.playable, true, '13d20: IA single-file runtime track is playable');
    assertEqual(iaPdm?.playable, false, '13d21: IA PDM track is NOT playable');
    assertEqual(iaPdm?.licenseInfo.commercialCleared, false, '13d22: IA PDM track commercialCleared=false');
    assertEqual(iaPdm?.licenseInfo.licenseName, 'Public Domain Mark 1.0', '13d23: IA PDM track labeled Public Domain Mark 1.0');

    // 13e. Backend unknown duration + SongRequestEngine fail-closed remote_url validation
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          items: [
            {
              trackId: 'bk_unknown_dur',
              title: 'Backend Unknown Dur',
              artist: 'Label',
              durationSec: 0,
              playable: true,
              audioUrl: 'https://cdn.example.com/unknown_dur.mp3',
              commercialCleared: true,
            },
          ],
        }),
        { status: 200 }
      )) as typeof fetch;

    const bkUnknown = await backendAdapter.search('Backend Unknown Dur', {
      backendUrl: 'https://catalog.example.com',
    });
    assertEqual(bkUnknown[0]?.playable, false, '13e1: Backend track with durationSec=0 is NOT playable');
    assertEqual(bkUnknown[0]?.status, 'metadata_only', '13e2: Backend track with durationSec=0 is metadata_only');
    assertEqual(bkUnknown[0]?.playbackSource, undefined, '13e3: Backend track with durationSec=0 omits playbackSource');
    assertEqual(backendAdapter.validatePlaybackRights(bkUnknown[0]).allowed, false, '13e4: Backend validatePlaybackRights rejects 0s track');

    const spoofedZeroDurItem: SongRequestItem = {
      id: 'spoof_zero_dur',
      title: 'Zero Dur Spoof',
      artist: 'Attacker',
      requester: 'viewer',
      durationSec: 0,
      requestedAt: Date.now(),
      sourceType: 'remote_url',
      provider: 'internet_archive',
      playable: true,
      audioUrl: 'https://archive.org/download/spoof/spoof.mp3',
    };
    assertEqual(isPlayableSongRequestItem(spoofedZeroDurItem), false, '13e5: isPlayableSongRequestItem rejects remote_url with durationSec=0');
    assertEqual(isPlayableSongRequestItem({ ...spoofedZeroDurItem, durationSec: 44 }), false, '13e6: rejects remote_url < 45s');
    assertEqual(isPlayableSongRequestItem({ ...spoofedZeroDurItem, durationSec: 45 }), true, '13e7: accepts remote_url >= 45s');

    const sanitizedZeroSnap = sanitizeHistoryTrackSnapshot(spoofedZeroDurItem);
    assertEqual(sanitizedZeroSnap.playable, false, '13e8: sanitizeHistoryTrackSnapshot rejects remote_url with durationSec=0');
    assertEqual(sanitizedZeroSnap.audioUrl, undefined, '13e9: sanitizeHistoryTrackSnapshot strips audioUrl on 0s remote track');

    const guardEngine = new SongRequestEngine(new MusicCatalogOrchestrator(), {
      nativeBridge: mockBridge,
    });
    try {
      mockBridge.playCalls = [];
      const blockedPlay = await guardEngine.playItem(spoofedZeroDurItem);
      assertEqual(blockedPlay, false, '13e10: playItem rejects remote_url with durationSec=0 even when playable=true');
      assertEqual(mockBridge.playCalls.length, 0, '13e11: playItem never invokes NativeMusicPlayer for durationSec=0 remote track');
    } finally {
      guardEngine.destroy();
    }

    // =========================================================================
    // 14. LIVE Session Lifecycle & Reconnect Preservation (Stage 1)
    // =========================================================================

    // 14a. Classifier unit checks across connected, transient, LIVE_ENDED, disconnect, terminal error
    assertEqual(classifyLiveTransportStatus({ state: 'connected_direct' }).action, 'connect', '14a1: connected_direct -> connect');
    assertEqual(classifyLiveTransportStatus({ state: 'connected_euler' }).action, 'connect', '14a2: connected_euler -> connect');
    for (const transientState of [
      'reconnecting',
      'resolving_room',
      'room_resolved',
      'connecting_direct',
      'connecting_euler',
      'websocket_connecting',
      'websocket_open',
      'room_entry_sent',
      'waiting_room_ack',
    ]) {
      assertEqual(
        classifyLiveTransportStatus({ state: transientState }).action,
        'preserve_interruption',
        `14a3-transient: ${transientState} -> preserve_interruption`
      );
    }
    assertEqual(
      classifyLiveTransportStatus({
        state: 'waiting_for_live',
        roomStatus: 'not_live',
        errorCode: 'NETWORK_UNAVAILABLE',
      }).action,
      'preserve_interruption',
      '14a4: waiting_for_live + NETWORK_UNAVAILABLE -> preserve_interruption'
    );
    assertEqual(
      classifyLiveTransportStatus({
        state: 'waiting_for_live',
        roomStatus: 'unknown',
        errorCode: 'NETWORK_ERROR',
      }).action,
      'preserve_interruption',
      '14a5: waiting_for_live + NETWORK_ERROR -> preserve_interruption'
    );
    assertEqual(
      classifyLiveTransportStatus({
        state: 'waiting_for_live',
        roomStatus: 'unknown',
      }).action,
      'preserve_interruption',
      '14a6: bare waiting_for_live alone never infers LIVE end'
    );
    assertEqual(
      classifyLiveTransportStatus({
        state: 'waiting_for_live',
        roomStatus: 'not_live',
        errorCode: 'LIVE_ENDED',
      }).action,
      'terminate_live_end',
      '14a7: waiting_for_live + not_live + LIVE_ENDED -> terminate_live_end'
    );
    assertEqual(
      classifyLiveTransportStatus({ state: 'disconnected' }).action,
      'terminate_disconnect',
      '14a8: explicit disconnected -> terminate_disconnect'
    );
    assertEqual(
      classifyLiveTransportStatus({ state: 'error', errorCode: 'NETWORK_ERROR' }).action,
      'terminate_error',
      '14a9: terminal error without active retry stage -> terminate_error'
    );

    const lifecycleEngine = new SongRequestEngine(new MusicCatalogOrchestrator(), {
      nativeBridge: mockBridge,
      nativePrepareTimeoutMs: 500,
    });
    try {
      lifecycleEngine.configureContext({
        catalogContext: {
          enableOpenCcCatalog: false,
          enableWikimediaCatalog: true,
          enableItunesCatalog: false,
          enableLocalAuthorizedCatalog: false,
          verifyRemoteStreamAvailability: false,
        },
      });
      lifecycleEngine.updatePolicy({ userCooldownSec: 60 });

      mockBridge.onPlayMusicTrackHandler = async (opts) => {
        setTimeout(() => {
          mockBridge.emitMusicState({
            trackId: opts.trackId,
            status: 'playing',
            isPlaying: true,
            positionMs: 0,
            durationMs: 185_000,
            timestamp: Date.now(),
          });
        }, 5);
        return { success: true, trackId: opts.trackId, status: 'preparing', isNative: true };
      };

      const makeLifecycleTrack = (id: string, title: string, requester: string): SongRequestItem => ({
        id,
        title,
        artist: 'Open Artist',
        requester,
        durationSec: 185,
        durationSource: 'provider_metadata',
        requestedAt: Date.now(),
        sourceType: 'remote_url',
        provider: 'wikimedia_commons',
        playable: true,
        audioUrl: `https://upload.wikimedia.org/wikipedia/commons/0/01/${id}.ogg`,
        platform: 'Wikimedia',
      });

      const trackA1 = makeLifecycleTrack('lc_a1', 'Lifecycle Song A1', 'viewer_lc_1');
      const trackA2 = makeLifecycleTrack('lc_a2', 'Lifecycle Song A2', 'viewer_lc_2');

      // Connect Room A and start Track A1 + queue Track A2
      const baseTs = Date.now();
      lifecycleEngine.handleLiveTransportStatus({
        state: 'connected_direct',
        roomStatus: 'live',
        roomId: 'room_lc_A',
        username: 'creator_lc_a',
        timestampMs: baseTs,
      });
      await lifecycleEngine.enqueueAndPlayItem(trackA1);
      await lifecycleEngine.enqueueAndPlayItem(trackA2);

      const genBeforeReconnect = lifecycleEngine.getSessionGeneration();
      const playsBeforeReconnect = mockBridge.playCalls.length;
      const stopsBeforeReconnect = mockBridge.stopCalls;

      assertEqual(lifecycleEngine.getState().currentTrack?.id, 'lc_a1', '14b0: Room A Track A1 playing');
      assertEqual(lifecycleEngine.getState().queue.length, 1, '14b0b: Room A Track A2 queued');
      assertEqual(lifecycleEngine.getState().isLiveChatConnected, true, '14b0c: Room A chat transport connected');

      // Scenario 1 & 8: Connected room A -> repeated transient states -> preserves track, queue, playback, generation
      for (const transient of [
        'reconnecting',
        'reconnecting',
        'resolving_room',
        'room_resolved',
        'connecting_direct',
        'websocket_connecting',
        'websocket_open',
        'room_entry_sent',
        'waiting_room_ack',
      ]) {
        lifecycleEngine.handleLiveTransportStatus({
          state: transient,
          roomId: '',
          username: 'creator_lc_a',
          timestampMs: baseTs + 100,
        });
      }
      assertEqual(lifecycleEngine.getState().currentTrack?.id, 'lc_a1', '14b1: transient states preserve currentTrack');
      assertEqual(lifecycleEngine.getState().queue.length, 1, '14b2: transient states preserve queue');
      assertEqual(lifecycleEngine.getState().queue[0]?.id, 'lc_a2', '14b3: queued item preserved during reconnect');
      assertEqual(lifecycleEngine.getState().isPlaying, true, '14b4: playback stays active during reconnect');
      assertEqual(mockBridge.stopCalls, stopsBeforeReconnect, '14b5: stopMusicTrack NOT called on transient states');
      assertEqual(lifecycleEngine.getSessionGeneration(), genBeforeReconnect, '14b6: sessionGeneration unchanged');
      assertEqual(lifecycleEngine.getState().isLiveChatConnected, false, '14b7: chat transport marked unavailable while reconnecting');

      // Scenario 9: Stale chat event during reconnect must NOT mark connected or bypass lifecycle gate
      globalThis.fetch = (async () =>
        new Response(
          JSON.stringify({
            query: {
              pages: {
                '920': {
                  pageid: 920,
                  title: 'File:Stale_Reconnect_Song.ogg',
                  imageinfo: [
                    {
                      url: 'https://upload.wikimedia.org/wikipedia/commons/9/20/Stale_Reconnect_Song.ogg',
                      mime: 'audio/ogg',
                      duration: 180,
                      extmetadata: {
                        ObjectName: { value: 'Stale Reconnect Song' },
                        Artist: { value: 'Stale Artist' },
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
        )) as typeof fetch;

      streamEventBus.emit({
        id: 'evt_stale_during_reconnect',
        type: 'chat',
        username: 'viewer_stale',
        detail: '!play Stale Reconnect Song',
        timestamp: baseTs + 150,
        isSimulation: false,
      });
      await new Promise((r) => setTimeout(r, 25));
      assertEqual(
        lifecycleEngine.getState().isLiveChatConnected,
        false,
        '14c1: incoming chat during reconnect MUST NOT mark isLiveChatConnected=true'
      );
      assertEqual(
        lifecycleEngine.getState().queue.length,
        1,
        '14c2: incoming chat during reconnect MUST NOT enqueue new songs'
      );

      // Scenario 2: Reconnect back to SAME room A -> preserves track/queue, NO duplicate playback start, NO reset
      lifecycleEngine.handleLiveTransportStatus({
        state: 'connected_direct',
        roomStatus: 'live',
        roomId: 'room_lc_A',
        username: 'creator_lc_a',
        timestampMs: baseTs + 200,
      });
      assertEqual(lifecycleEngine.getState().isLiveChatConnected, true, '14d1: reconnect to Room A restores connected state');
      assertEqual(lifecycleEngine.getState().currentTrack?.id, 'lc_a1', '14d2: Room A currentTrack preserved after reconnect');
      assertEqual(lifecycleEngine.getState().queue.length, 1, '14d3: Room A queue preserved after reconnect');
      assertEqual(mockBridge.playCalls.length, playsBeforeReconnect, '14d4: NO duplicate playMusicTrack on same-room reconnect');
      assertEqual(lifecycleEngine.getSessionGeneration(), genBeforeReconnect, '14d5: NO session reset on same-room reconnect');

      // Scenario 3: Connected room A -> waiting_for_live with NETWORK_UNAVAILABLE -> preserves track, queue, playback, generation
      lifecycleEngine.handleLiveTransportStatus({
        state: 'waiting_for_live',
        roomStatus: 'not_live',
        errorCode: 'NETWORK_UNAVAILABLE',
        roomId: 'room_lc_A',
        username: 'creator_lc_a',
        timestampMs: baseTs + 300,
      });
      assertEqual(lifecycleEngine.getState().currentTrack?.id, 'lc_a1', '14e1: NETWORK_UNAVAILABLE preserves currentTrack');
      assertEqual(lifecycleEngine.getState().queue.length, 1, '14e2: NETWORK_UNAVAILABLE preserves queue');
      assertEqual(lifecycleEngine.getState().isPlaying, true, '14e3: NETWORK_UNAVAILABLE keeps music playing');
      assertEqual(lifecycleEngine.getSessionGeneration(), genBeforeReconnect, '14e4: NETWORK_UNAVAILABLE preserves sessionGeneration');

      // Recover Room A via Euler before testing LIVE_ENDED
      lifecycleEngine.handleLiveTransportStatus({
        state: 'connected_euler',
        roomStatus: 'live',
        roomId: 'room_lc_A',
        username: 'creator_lc_a',
        timestampMs: baseTs + 400,
      });
      assertEqual(lifecycleEngine.getSessionGeneration(), genBeforeReconnect, '14e5: recover via connected_euler preserves session');

      // Scenario 4 & 10: Late async work in flight + repeated waiting_for_live LIVE_ENDED -> resets ONCE & rejects late async work
      globalThis.fetch = (async () => {
        await new Promise((r) => setTimeout(r, 45));
        return new Response(
          JSON.stringify({
            query: {
              pages: {
                '921': {
                  pageid: 921,
                  title: 'File:Late_Before_End.ogg',
                  imageinfo: [
                    {
                      url: 'https://upload.wikimedia.org/wikipedia/commons/9/21/Late_Before_End.ogg',
                      mime: 'audio/ogg',
                      duration: 180,
                      extmetadata: {
                        ObjectName: { value: 'Late Before End' },
                        Artist: { value: 'Late Artist' },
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
      }) as typeof fetch;

      const lateAsyncCmd = lifecycleEngine.handlePlayCommand('viewer_late', 'Late Before End', false);
      await new Promise((r) => setTimeout(r, 12));

      const stopsBeforeLiveEnded = mockBridge.stopCalls;
      lifecycleEngine.handleLiveTransportStatus({
        state: 'waiting_for_live',
        roomStatus: 'not_live',
        errorCode: 'LIVE_ENDED',
        roomId: 'room_lc_A',
        username: 'creator_lc_a',
        timestampMs: baseTs + 500,
      });
      const genAfterLiveEnded = lifecycleEngine.getSessionGeneration();
      const stopsAfterFirstLiveEnded = mockBridge.stopCalls;
      assertEqual(genAfterLiveEnded, genBeforeReconnect + 1, '14f1: LIVE_ENDED increments sessionGeneration once');
      assert(stopsAfterFirstLiveEnded > stopsBeforeLiveEnded, '14f2: LIVE_ENDED stops native playback');
      assertEqual(lifecycleEngine.getState().currentTrack, null, '14f3: LIVE_ENDED clears currentTrack');
      assertEqual(lifecycleEngine.getState().queue.length, 0, '14f4: LIVE_ENDED clears queue');
      assertEqual(lifecycleEngine.getState().isPlaying, false, '14f5: LIVE_ENDED stops isPlaying');

      // Repeated LIVE_ENDED / polling states must NOT repeatedly reset or call stopMusicTrack
      lifecycleEngine.handleLiveTransportStatus({
        state: 'waiting_for_live',
        roomStatus: 'not_live',
        errorCode: 'LIVE_ENDED',
        roomId: 'room_lc_A',
        username: 'creator_lc_a',
        timestampMs: baseTs + 510,
      });
      lifecycleEngine.handleLiveTransportStatus({
        state: 'resolving_room',
        roomId: '',
        username: 'creator_lc_a',
        timestampMs: baseTs + 520,
      });
      lifecycleEngine.handleLiveTransportStatus({
        state: 'waiting_for_live',
        roomStatus: 'not_live',
        errorCode: 'NOT_LIVE',
        roomId: '',
        username: 'creator_lc_a',
        timestampMs: baseTs + 530,
      });
      assertEqual(lifecycleEngine.getSessionGeneration(), genAfterLiveEnded, '14f6: repeated LIVE_ENDED resets only once');
      assertEqual(mockBridge.stopCalls, stopsAfterFirstLiveEnded, '14f7: repeated LIVE_ENDED does not re-stop playback');

      const lateRes = await lateAsyncCmd;
      assertEqual(lateRes.success, false, '14f8: late async result from terminated session rejected');
      assertEqual(lifecycleEngine.getState().currentTrack, null, '14f9: late async result never populates currentTrack');
      assertEqual(lifecycleEngine.getState().queue.length, 0, '14f10: late async result never enqueues into cleared session');

      // Scenario 5: Connected room A -> explicit disconnected
      lifecycleEngine.handleLiveTransportStatus({
        state: 'connected_direct',
        roomStatus: 'live',
        roomId: 'room_lc_A2',
        username: 'creator_lc_a',
        timestampMs: baseTs + 600,
      });
      await lifecycleEngine.enqueueAndPlayItem(trackA1);
      await lifecycleEngine.enqueueAndPlayItem(trackA2);
      const stopsBeforeExplicitDisconnect = mockBridge.stopCalls;
      lifecycleEngine.handleLiveTransportStatus({
        state: 'disconnected',
        roomId: 'room_lc_A2',
        username: 'creator_lc_a',
        timestampMs: baseTs + 650,
      });
      assert(mockBridge.stopCalls > stopsBeforeExplicitDisconnect, '14g1: explicit disconnected stops playback');
      assertEqual(lifecycleEngine.getState().currentTrack, null, '14g2: explicit disconnected clears currentTrack');
      assertEqual(lifecycleEngine.getState().queue.length, 0, '14g3: explicit disconnected clears queue');
      assertEqual(lifecycleEngine.getState().isLiveChatConnected, false, '14g4: explicit disconnected clears connected flag');

      // Scenario 6: Connected room A -> terminal error
      lifecycleEngine.handleLiveTransportStatus({
        state: 'connected_direct',
        roomStatus: 'live',
        roomId: 'room_lc_A3',
        username: 'creator_lc_a',
        timestampMs: baseTs + 700,
      });
      await lifecycleEngine.enqueueAndPlayItem(trackA1);
      await lifecycleEngine.enqueueAndPlayItem(trackA2);
      const stopsBeforeTerminalError = mockBridge.stopCalls;
      lifecycleEngine.handleLiveTransportStatus({
        state: 'error',
        errorCode: 'WS_CLOSED',
        diagnosticStage: 'error',
        roomId: 'room_lc_A3',
        username: 'creator_lc_a',
        timestampMs: baseTs + 750,
      });
      assert(mockBridge.stopCalls > stopsBeforeTerminalError, '14h1: terminal error stops playback');
      assertEqual(lifecycleEngine.getState().currentTrack, null, '14h2: terminal error clears currentTrack');
      assertEqual(lifecycleEngine.getState().queue.length, 0, '14h3: terminal error clears queue');

      // Scenario 7 (+10): Connected room A -> transient resolving_room (empty roomId) -> connected room B + late async rejection
      lifecycleEngine.handleLiveTransportStatus({
        state: 'connected_direct',
        roomStatus: 'live',
        roomId: 'room_lc_A4',
        username: 'creator_lc_a',
        timestampMs: baseTs + 800,
      });
      await lifecycleEngine.enqueueAndPlayItem(trackA1);
      await lifecycleEngine.enqueueAndPlayItem(trackA2);
      const lateBeforeSwitchCmd = lifecycleEngine.handlePlayCommand('viewer_room_a', 'Late Before End', false);
      await new Promise((r) => setTimeout(r, 12));

      lifecycleEngine.handleLiveTransportStatus({
        state: 'resolving_room',
        roomId: '',
        username: 'creator_lc_b',
        timestampMs: baseTs + 820,
      });
      const stopsBeforeRoomBSwitch = mockBridge.stopCalls;
      lifecycleEngine.handleLiveTransportStatus({
        state: 'connected_direct',
        roomStatus: 'live',
        roomId: 'room_lc_B',
        username: 'creator_lc_b',
        timestampMs: baseTs + 850,
      });
      assert(mockBridge.stopCalls > stopsBeforeRoomBSwitch, '14i1: room switch A -> B stops Room A playback');
      assertEqual(lifecycleEngine.getState().currentTrack, null, '14i2: room switch clears Room A currentTrack');
      assertEqual(lifecycleEngine.getState().queue.length, 0, '14i3: room switch clears Room A queue');
      assertEqual(lifecycleEngine.getState().isLiveChatConnected, true, '14i4: Room B starts with connected transport');

      const lateSwitchRes = await lateBeforeSwitchCmd;
      assertEqual(lateSwitchRes.success, false, '14i5: late Room A async search rejected after switch to Room B');
      assertEqual(lifecycleEngine.getState().currentTrack, null, '14i6: Room B clean after stale Room A async resolves');
    } finally {
      lifecycleEngine.destroy();
    }

    const appTsxSource = readFileSync(join(process.cwd(), 'src/App.tsx'), 'utf8');
    assert(
      appTsxSource.includes('songRequestEngine.handleLiveTransportStatus({') &&
        !appTsxSource.includes('songRequestEngine.handleLiveConnectionChange(trulyConnected'),
      '14j1: App.tsx passes full TikTok connector state to handleLiveTransportStatus instead of collapsing transient states to false'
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
