// Comprehensive regression & verification suite for Song Request Full-Track Hardening
// Run via: bun run src/services/__tests__/songRequestComplete.test.ts

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PluginListenerHandle } from '@capacitor/core';
import {
  AudiusCatalogAdapter,
  WikimediaCommonsMusicAdapter,
  JamendoCatalogAdapter,
  InternetArchiveMusicAdapter,
  BackendMusicCatalogAdapter,
  MusicCatalogOrchestrator,
  MIN_FULL_LENGTH_DURATION_SEC,
  classifyAudiusCommercialCcLicense,
  classifyCommercialCcLicenseUrl,
  hasNonEmptyStreamConditions,
  isCommercialClearedLicenseUrl,
  parseArchiveDurationSeconds,
} from '../musicCatalogProviders';
import { TikTokLiveConnector } from '../tiktokLiveConnector';
import type { NativeTikTokRawEventPayload } from '../nativeCompanionBridge';
import {
  SongRequestEngine,
  PLAYBACK_STALL_THRESHOLD_MS,
  PLAYBACK_BUFFERING_TIMEOUT_MS,
  HTML5_METADATA_WAIT_TIMEOUT_MS,
  classifyLiveTransportStatus,
  songRequestEngine,
  isPlayableSongRequestItem,
  sanitizeHistoryTrackSnapshot,
  type NativeAudioBridgeAdapter,
  type SongRequestItem,
} from '../songRequestEngine';
import {
  MAX_MINIMUM_DURATION_MS,
  sanitizeMinimumDurationMs,
  type MusicStateEvent,
  type MusicStatusResult,
  type MusicTransportEvent,
} from '../nativeAudioBridge';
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
    // 1. Audius Open CC (Full-Length >= 45s & Commercial CC0/CC BY/CC BY-SA Only) + Legacy iTunes Blocked
    // =========================================================================
    const audiusAdapter = new AudiusCatalogAdapter();
    assertEqual(audiusAdapter.kind, 'open_cc_playable', '1a: Audius adapter kind is open_cc_playable');
    assertEqual(
      audiusAdapter.getProviderStatus({ enableAudiusCatalog: true }).supportsPlayableAudio,
      true,
      '1b: Audius status reports supportsPlayableAudio=true when enabled'
    );

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const urlStr = typeof input === 'string' ? input : input.toString();
      if (urlStr === 'https://api.audius.co') {
        return new Response(
          JSON.stringify({ data: ['https://discoveryprovider.audius.co'] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (urlStr.includes('discoveryprovider.audius.co/v1/tracks/search')) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: 'aud_ok_1',
                title: 'Komang Acoustic CC',
                duration: 195,
                is_streamable: true,
                permalink: '/openartist/komang-acoustic-cc',
                user: { name: 'Open Artist', handle: 'openartist' },
                creative_commons: { license: 'CC BY 4.0', allow_commercial: true, allow_derivative: true },
              },
              {
                id: 'aud_nc_1',
                title: 'Komang NonCommercial',
                duration: 210,
                is_streamable: true,
                user: { name: 'NC Artist' },
                creative_commons: { license: 'CC BY-NC 4.0', allow_commercial: false, allow_derivative: true },
              },
              {
                id: 'aud_short_1',
                title: 'Komang Intro Clip',
                duration: 30,
                is_streamable: true,
                user: { name: 'Short Artist' },
                creative_commons: { license: 'CC0', allow_commercial: true, allow_derivative: true },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('{}', { status: 404 });
    }) as typeof fetch;

    const audiusTracks = await audiusAdapter.search('Komang', { enableAudiusCatalog: true });
    assertEqual(audiusTracks.length, 3, '1c: Audius evaluates CC/duration policy per candidate');
    const playableAudius = audiusTracks.filter((t) => t.playable);
    assertEqual(playableAudius.length, 1, '1d: Audius accepts only Commercial CC >= 45s full-length tracks');
    assertEqual(playableAudius[0].provider, 'audius', '1e: normalized provider is audius');
    assertEqual(playableAudius[0].status, 'playable', '1f: valid Audius CC track status is playable');
    assert(
      Boolean(playableAudius[0].playbackSource?.audioUrl?.startsWith('https://discoveryprovider.audius.co/v1/tracks/aud_ok_1/stream')),
      '1g: Audius populates verified HTTPS discovery stream URL'
    );
    assertEqual(playableAudius[0].licenseInfo.commercialCleared, true, '1h: commercialCleared=true');
    const ncAudius = audiusTracks.find((t) => t.providerTrackId === 'aud_nc_1');
    const shortAudius = audiusTracks.find((t) => t.providerTrackId === 'aud_short_1');
    assertEqual(ncAudius?.playable, false, '1i: Audius CC BY-NC rejected');
    assertEqual(ncAudius?.playbackSource, undefined, '1j: non-commercial Audius omits playbackSource');
    assertEqual(shortAudius?.playable, false, '1k: Audius <45s short clip rejected');
    assertEqual(shortAudius?.status, 'rejected_by_policy', '1l: short clip rejected_by_policy');

    // Legacy or spoofed itunes_preview items MUST always be rejected by engine & history sanitizer
    const spoofedItunesItem = {
      id: 'spoof_itunes_1',
      title: 'Komang',
      artist: 'Raim Laode',
      requester: 'attacker',
      durationSec: 30,
      requestedAt: Date.now(),
      sourceType: 'remote_url',
      provider: 'itunes_preview' as unknown as SongRequestItem['provider'],
      playable: true,
      audioUrl: 'https://audio-ssl.itunes.apple.com/itunes-assets/Komang.m4a',
      platform: 'iTunes' as unknown as SongRequestItem['platform'],
    } as SongRequestItem;
    assertEqual(
      isPlayableSongRequestItem(spoofedItunesItem),
      false,
      '1m: isPlayableSongRequestItem rejects legacy itunes_preview item'
    );
    const sanitizedLegacyItunes = sanitizeHistoryTrackSnapshot(spoofedItunesItem);
    assertEqual(sanitizedLegacyItunes.playable, false, '1n: legacy itunes_preview snapshot downgraded to playable=false');
    assertEqual(sanitizedLegacyItunes.audioUrl, undefined, '1o: legacy itunes_preview audioUrl stripped');

    const audiusEngine = new SongRequestEngine(new MusicCatalogOrchestrator());
    try {
      MockHtmlAudio.playedUrls = [];
      audiusEngine.configureContext({
        operatingMode: 'MODE_A_TIKTOK_COMPANION',
        catalogContext: {
          enableAudiusCatalog: true,
          enableWikimediaCatalog: false,
          enableOpenCcCatalog: false,
          enableLocalAuthorizedCatalog: false,
        },
      });
      const audiusRes = await audiusEngine.handlePlayCommand('viewer_audius', 'Komang Acoustic CC', false);
      assertEqual(audiusRes.success, true, '1p: engine plays Commercial CC >= 45s Audius track');
      assert(MockHtmlAudio.playedUrls.length === 1, '1q: verified Audius stream passed to HTML5 Audio');
    } finally {
      audiusEngine.destroy();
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
      if (urlStr === 'https://api.audius.co') {
        return new Response(
          JSON.stringify({ data: ['https://discoveryprovider.audius.co'] }),
          { status: 200 }
        );
      }
      if (urlStr.includes('discoveryprovider.audius.co/v1/tracks/search')) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: 'aud_lofi_555',
                title: 'Lofi Chill Beat',
                duration: 165,
                is_streamable: true,
                permalink: '/openartist/lofi-chill-beat',
                user: { name: 'Audius LoFi Artist' },
                creative_commons: { license: 'CC BY 4.0', allow_commercial: true, allow_derivative: true },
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
      enableAudiusCatalog: true,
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
    assert(
      rankedRes.tracks.some((t) => t.provider === 'audius' && t.playable && t.durationSec >= 45),
      '2m: playable full-length Audius CC >= 45s returned in orchestrator'
    );
    assert(
      rankedRes.tracks.some((t) => t.provider === 'wikimedia_commons' && t.playable && t.durationSec >= 45),
      '2n: playable full-length Wikimedia CC >= 45s returned in orchestrator'
    );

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
          enableAudiusCatalog: false,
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
          enableAudiusCatalog: false,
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
          enableAudiusCatalog: false,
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
          enableAudiusCatalog: false,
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
          enableAudiusCatalog: false,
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
          enableAudiusCatalog: false,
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

    // =========================================================================
    // 15. Stage 2: Playback Reliability, Watchdogs & Full-Track Enforcement
    // =========================================================================

    // 15a. Bridge boundary sanitization for minimumDurationMs
    assertEqual(sanitizeMinimumDurationMs(undefined), 0, '15a1: undefined minimumDurationMs defaults to 0');
    assertEqual(sanitizeMinimumDurationMs(NaN), 0, '15a2: NaN minimumDurationMs sanitized to 0');
    assertEqual(sanitizeMinimumDurationMs(Infinity), 0, '15a3: Infinity minimumDurationMs sanitized to 0');
    assertEqual(sanitizeMinimumDurationMs(-1500), 0, '15a4: negative minimumDurationMs clamped to 0');
    assertEqual(sanitizeMinimumDurationMs(45_000), 45_000, '15a5: 45000ms minimumDurationMs preserved');
    assertEqual(
      sanitizeMinimumDurationMs(MAX_MINIMUM_DURATION_MS * 10),
      MAX_MINIMUM_DURATION_MS,
      '15a6: excessive minimumDurationMs clamped to MAX_MINIMUM_DURATION_MS'
    );

    const makeRemoteItem = (id: string, title: string, url: string, durSec = 180): SongRequestItem => ({
      id,
      title,
      artist: 'Stage2 Artist',
      requester: 'viewer_s2',
      durationSec: durSec,
      durationSource: 'provider_metadata',
      requestedAt: 1_700_000_000_000,
      sourceType: 'remote_url',
      provider: 'jamendo',
      providerTrackId: id,
      playable: true,
      audioUrl: url,
      platform: 'Jamendo',
      licenseType: 'CC-BY-4.0',
      commercialCleared: true,
    });

    const makeLocalItem = (id: string, title: string, assetId: string, durSec = 18): SongRequestItem => ({
      id,
      title,
      artist: 'Local Studio',
      requester: 'streamer',
      durationSec: durSec,
      durationSource: 'provider_metadata',
      requestedAt: 1_700_000_000_000,
      sourceType: 'authorized_local_asset',
      provider: 'local_authorized',
      providerTrackId: id,
      playable: true,
      localAssetId: assetId,
      platform: 'Local',
    });

    const createDeterministicClock = (initialMs = 1_700_000_000_000) => {
      let nowMs = initialMs;
      let nextId = 1;
      interface ScheduledTimer {
        id: number;
        fireAt: number;
        intervalMs: number | null;
        cb: (...args: unknown[]) => void;
        args: unknown[];
      }
      const timers = new Map<number, ScheduledTimer>();
      const origDateNow = Date.now;
      const origSetTimeout = globalThis.setTimeout;
      const origClearTimeout = globalThis.clearTimeout;
      const origSetInterval = globalThis.setInterval;
      const origClearInterval = globalThis.clearInterval;

      const flushMicrotasks = async () => {
        for (let i = 0; i < 20; i += 1) {
          await Promise.resolve();
        }
      };

      const install = () => {
        Date.now = () => nowMs;
        (globalThis as Record<string, unknown>).setTimeout = (
          cb: (...args: unknown[]) => void,
          delay = 0,
          ...args: unknown[]
        ) => {
          const id = nextId++;
          timers.set(id, {
            id,
            fireAt: nowMs + Math.max(0, Number(delay) || 0),
            intervalMs: null,
            cb,
            args,
          });
          return id as unknown as ReturnType<typeof setTimeout>;
        };
        (globalThis as Record<string, unknown>).clearTimeout = (id: unknown) => {
          timers.delete(Number(id));
        };
        (globalThis as Record<string, unknown>).setInterval = (
          cb: (...args: unknown[]) => void,
          delay = 1000,
          ...args: unknown[]
        ) => {
          const id = nextId++;
          const intervalMs = Math.max(1, Number(delay) || 1);
          timers.set(id, {
            id,
            fireAt: nowMs + intervalMs,
            intervalMs,
            cb,
            args,
          });
          return id as unknown as ReturnType<typeof setInterval>;
        };
        (globalThis as Record<string, unknown>).clearInterval = (id: unknown) => {
          timers.delete(Number(id));
        };
      };

      const restore = () => {
        timers.clear();
        Date.now = origDateNow;
        globalThis.setTimeout = origSetTimeout;
        globalThis.clearTimeout = origClearTimeout;
        globalThis.setInterval = origSetInterval;
        globalThis.clearInterval = origClearInterval;
      };

      const advanceBy = async (ms: number) => {
        const target = nowMs + Math.max(0, ms);
        let guard = 0;
        while (guard < 5000) {
          guard += 1;
          let earliest: ScheduledTimer | null = null;
          for (const t of timers.values()) {
            if (t.fireAt <= target && (!earliest || t.fireAt < earliest.fireAt || (t.fireAt === earliest.fireAt && t.id < earliest.id))) {
              earliest = t;
            }
          }
          if (!earliest) {
            nowMs = target;
            await flushMicrotasks();
            break;
          }
          nowMs = earliest.fireAt;
          if (earliest.intervalMs !== null) {
            earliest.fireAt = nowMs + earliest.intervalMs;
          } else {
            timers.delete(earliest.id);
          }
          earliest.cb(...earliest.args);
          await flushMicrotasks();
        }
      };

      const activeTimerCount = () => timers.size;
      const setNow = (ms: number) => {
        nowMs = ms;
      };

      return { install, restore, advanceBy, flushMicrotasks, activeTimerCount, setNow, now: () => nowMs };
    };

    // -------------------------------------------------------------------------
    // 15b. Native post-start error, duplicate errors, late errors, waterfall,
    //      empty queue, duration checks, stall & buffering watchdogs
    // -------------------------------------------------------------------------
    const s2Clock = createDeterministicClock();
    s2Clock.install();
    try {
      const s2NativeBridge = new MockNativeAudioBridge();
      const minimumDurationSeen: Array<{ trackId: string; minimumDurationMs?: number }> = [];
      let s2AutoPlayMode: 'auto_playing' | 'manual' | 'reject_short_30s' | 'accept_exact_45s' | 'unknown_duration' =
        'auto_playing';

      s2NativeBridge.onPlayMusicTrackHandler = async (options) => {
        minimumDurationSeen.push({
          trackId: options.trackId,
          minimumDurationMs: (options as { minimumDurationMs?: number }).minimumDurationMs,
        });
        if (s2AutoPlayMode === 'manual') {
          return { success: true, trackId: options.trackId, status: 'preparing', isNative: true };
        }
        if (s2AutoPlayMode === 'reject_short_30s') {
          const minMs = (options as { minimumDurationMs?: number }).minimumDurationMs || 0;
          const actualMs = 30_000;
          if (minMs > 0 && actualMs < minMs) {
            queueMicrotask(() => {
              s2NativeBridge.emitMusicState({
                trackId: options.trackId,
                status: 'error',
                isPlaying: false,
                positionMs: 0,
                durationMs: 0,
                errorMessage: 'Durasi audio aktual terlalu pendek (30 detik < minimum 45 detik).',
                timestamp: s2Clock.now(),
              });
            });
            return { success: true, trackId: options.trackId, status: 'preparing', isNative: true };
          }
        }
        if (s2AutoPlayMode === 'accept_exact_45s') {
          queueMicrotask(() => {
            s2NativeBridge.emitMusicState({
              trackId: options.trackId,
              status: 'playing',
              isPlaying: true,
              positionMs: 0,
              durationMs: 45_000,
              timestamp: s2Clock.now(),
            });
          });
          return { success: true, trackId: options.trackId, status: 'preparing', isNative: true };
        }
        if (s2AutoPlayMode === 'unknown_duration') {
          queueMicrotask(() => {
            s2NativeBridge.emitMusicState({
              trackId: options.trackId,
              status: 'playing',
              isPlaying: true,
              positionMs: 0,
              durationMs: 0,
              timestamp: s2Clock.now(),
            });
          });
          return { success: true, trackId: options.trackId, status: 'preparing', isNative: true };
        }
        queueMicrotask(() => {
          s2NativeBridge.emitMusicState({
            trackId: options.trackId,
            status: 'playing',
            isPlaying: true,
            positionMs: 0,
            durationMs: 180_000,
            timestamp: s2Clock.now(),
          });
        });
        return { success: true, trackId: options.trackId, status: 'preparing', isNative: true };
      };

      const s2NativeEngine = new SongRequestEngine(
        new MusicCatalogOrchestrator(),
        {
          nativeBridge: s2NativeBridge,
          nativePrepareTimeoutMs: 500,
        }
      );

      try {
        s2NativeEngine.handleLiveTransportStatus({
          state: 'connected_direct',
          roomStatus: 'live',
          roomId: 'room_s2_native',
          username: 'host_s2',
          timestampMs: s2Clock.now(),
        });

        // Test 1: Native track A starts; track B is queued; emit native error for A after prepare waiter resolved
        const nA = makeRemoteItem('s2_nat_a', 'Native Track A', 'https://cdn.example.com/s2/a.mp3', 180);
        const nB = makeRemoteItem('s2_nat_b', 'Native Track B', 'https://cdn.example.com/s2/b.mp3', 180);
        const nC = makeRemoteItem('s2_nat_c', 'Native Track C', 'https://cdn.example.com/s2/c.mp3', 180);

        await s2NativeEngine.enqueueAndPlayItem(nA);
        await s2NativeEngine.enqueueAndPlayItem(nB);
        await s2NativeEngine.enqueueAndPlayItem(nC);
        assertEqual(s2NativeEngine.getState().currentTrack?.id, 's2_nat_a', '15b1: Track A playing');
        assertEqual(s2NativeEngine.getState().queue.length, 2, '15b2: B and C queued');
        const playCallsBeforeErr = s2NativeBridge.playCalls.length;

        s2NativeBridge.emitMusicState({
          trackId: 's2_nat_a',
          status: 'error',
          isPlaying: false,
          positionMs: 12_000,
          durationMs: 180_000,
          errorMessage: 'MediaPlayer died mid-stream',
          timestamp: s2Clock.now(),
        });
        // Test 3: Duplicate error callback for the same playback generation must NOT advance twice
        s2NativeBridge.emitMusicState({
          trackId: 's2_nat_a',
          status: 'error',
          isPlaying: false,
          positionMs: 12_000,
          durationMs: 180_000,
          errorMessage: 'Duplicate MediaPlayer error',
          timestamp: s2Clock.now() + 1,
        });
        await s2Clock.flushMicrotasks();

        assertEqual(s2NativeEngine.getState().currentTrack?.id, 's2_nat_b', '15b3: B starts automatically after A post-start error');
        assertEqual(s2NativeEngine.getState().queue.length, 1, '15b4: C remains queued (did NOT double-advance)');
        assertEqual(s2NativeEngine.getState().queue[0].id, 's2_nat_c', '15b5: FIFO order preserved');
        assertEqual(s2NativeBridge.playCalls.length, playCallsBeforeErr + 1, '15b6: B started exactly once');
        assertEqual(s2NativeEngine.getState().isLiveChatConnected, true, '15b7: LIVE session stays connected');

        // Test 4: Late error from Track A must NOT interrupt Track B after B has started
        const playCallsBeforeLateErr = s2NativeBridge.playCalls.length;
        s2NativeBridge.emitMusicState({
          trackId: 's2_nat_a',
          status: 'error',
          isPlaying: false,
          positionMs: 12_000,
          durationMs: 180_000,
          errorMessage: 'Very late error from A',
          timestamp: s2Clock.now(),
        });
        await s2Clock.flushMicrotasks();
        assertEqual(s2NativeEngine.getState().currentTrack?.id, 's2_nat_b', '15b8: late error from A does not interrupt B');
        assertEqual(s2NativeBridge.playCalls.length, playCallsBeforeLateErr, '15b9: no extra play calls from late A error');

        // Test 6: Normal 'completed' event still advances FIFO exactly once (B -> C)
        s2NativeBridge.emitMusicState({
          trackId: 's2_nat_b',
          status: 'completed',
          isPlaying: false,
          positionMs: 180_000,
          durationMs: 180_000,
          timestamp: s2Clock.now(),
        });
        await s2Clock.flushMicrotasks();
        assertEqual(s2NativeEngine.getState().currentTrack?.id, 's2_nat_c', '15b10: normal completed advances B -> C once');
        assertEqual(s2NativeEngine.getState().queue.length, 0, '15b11: queue now empty');

        // Test 7: With empty queue, failure leaves no falsely active track and reports useful error
        s2NativeBridge.emitMusicState({
          trackId: 's2_nat_c',
          status: 'error',
          isPlaying: false,
          positionMs: 5_000,
          durationMs: 180_000,
          errorMessage: 'Stream dropped on C',
          timestamp: s2Clock.now(),
        });
        await s2Clock.flushMicrotasks();
        assertEqual(s2NativeEngine.getState().currentTrack, null, '15b12: empty queue failure clears currentTrack');
        assertEqual(s2NativeEngine.getState().isPlaying, false, '15b13: empty queue failure sets isPlaying=false');
        assertEqual(s2NativeEngine.getState().playbackStatus, 'error', '15b14: empty queue failure sets status=error');
        assert(
          (s2NativeEngine.getState().lastError || '').includes('Stream dropped on C'),
          '15b15: empty queue failure retains diagnostic errorMessage'
        );

        // Test 5: Prepare-time error continues existing candidate waterfall and does NOT trigger post-start queue advance
        await s2NativeEngine.stop();
        const queuedSentinel = makeRemoteItem('s2_sentinel', 'Queued Sentinel', 'https://cdn.example.com/s2/sentinel.mp3', 180);
        // Set up orchestrator with 2 playable candidates: cand1 fails prepare, cand2 succeeds
        const waterfallBridge = new MockNativeAudioBridge();
        waterfallBridge.onPlayMusicTrackHandler = async (options) => {
          if (options.trackId.includes('cand_bad')) {
            queueMicrotask(() => {
              waterfallBridge.emitMusicState({
                trackId: options.trackId,
                status: 'error',
                isPlaying: false,
                positionMs: 0,
                durationMs: 0,
                errorMessage: 'Prepare failed on candidate 1',
                timestamp: s2Clock.now(),
              });
            });
          } else {
            queueMicrotask(() => {
              waterfallBridge.emitMusicState({
                trackId: options.trackId,
                status: 'playing',
                isPlaying: true,
                positionMs: 0,
                durationMs: 200_000,
                timestamp: s2Clock.now(),
              });
            });
          }
          return { success: true, trackId: options.trackId, status: 'preparing', isNative: true };
        };
        const wfOrch = new MusicCatalogOrchestrator();
        wfOrch.getProviderStatuses = () => [
          {
            id: 'jamendo',
            name: 'Jamendo',
            kind: 'licensed_playable',
            configured: true,
            enabled: true,
            supportsPlayableAudio: true,
            requiresCommercialLicense: false,
            statusText: 'ok',
          },
        ];
        const wfTracks = [
          {
            trackId: 'jam_cand_bad_1',
            provider: 'jamendo' as const,
            providerTrackId: 'cand_bad_1',
            title: 'Bad Candidate',
            artist: 'Artist 1',
            durationSec: 180,
            durationSource: 'provider_metadata' as const,
            attribution: 'Bad Candidate — Artist 1',
            availability: 'available' as const,
            playable: true,
            status: 'playable' as const,
            playbackSource: { type: 'remote_url' as const, audioUrl: 'https://cdn.example.com/wf/bad.mp3', mimeType: 'audio/mpeg' },
            licenseInfo: { licenseName: 'CC-BY-4.0', commercialCleared: true, attributionRequired: false, attributionText: 'CC-BY-4.0', isPreviewClip: false },
          },
          {
            trackId: 'jam_cand_good_2',
            provider: 'jamendo' as const,
            providerTrackId: 'cand_good_2',
            title: 'Good Candidate',
            artist: 'Artist 2',
            durationSec: 200,
            durationSource: 'provider_metadata' as const,
            attribution: 'Good Candidate — Artist 2',
            availability: 'available' as const,
            playable: true,
            status: 'playable' as const,
            playbackSource: { type: 'remote_url' as const, audioUrl: 'https://cdn.example.com/wf/good.mp3', mimeType: 'audio/mpeg' },
            licenseInfo: { licenseName: 'CC-BY-4.0', commercialCleared: true, attributionRequired: false, attributionText: 'CC-BY-4.0', isPreviewClip: false },
          },
        ];
        wfOrch.searchCatalog = async () => ({
          bestTrack: wfTracks[0],
          bestPlayable: wfTracks[0],
          bestMetadataReference: null,
          tracks: wfTracks,
          providerStatuses: wfOrch.getProviderStatuses({}),
        });
        const wfEngine = new SongRequestEngine(wfOrch, { nativeBridge: waterfallBridge, nativePrepareTimeoutMs: 500 });
        try {
          wfEngine.configureContext({ catalogContext: { verifyRemoteStreamAvailability: false } });
          wfEngine.setQueue([queuedSentinel]);
          // Make idle without wiping queue so handlePlayCommand executes waterfall while queuedSentinel sits in queue? Wait: queue is non-empty but currentTrack is null -> isIdle is true!
          const wfRes = await wfEngine.handlePlayCommand('viewer_wf', 'Waterfall Test', false);
          assertEqual(wfRes.success, true, '15b16: prepare-time waterfall falls back to candidate 2');
          assert(
            (wfEngine.getState().currentTrack?.providerTrackId || '') === 'cand_good_2',
            '15b17: candidate 2 started via waterfall'
          );
          assertEqual(wfEngine.getState().queue.length, 1, '15b18: prepare-time error did NOT double-advance queuedSentinel');
          assertEqual(wfEngine.getState().queue[0].id, 's2_sentinel', '15b19: queuedSentinel untouched by prepare-time error');
        } finally {
          wfEngine.destroy();
        }

        // Test 8 & 9 & 12: Native remote duration enforcement (30s rejected, 45s accepted, unknown falls back)
        s2AutoPlayMode = 'reject_short_30s';
        minimumDurationSeen.length = 0;
        const shortRemote = makeRemoteItem('s2_short_30', 'Misleading Metadata', 'https://cdn.example.com/s2/short30.mp3', 180);
        const shortRes = await s2NativeEngine.playItem(shortRemote);
        assertEqual(shortRes, false, '15c1: remote native track with actual 30s rejected before MediaPlayer starts');
        assertEqual(
          minimumDurationSeen.find((x) => x.trackId === 's2_short_30')?.minimumDurationMs,
          45_000,
          '15c2: remote native track receives minimumDurationMs=45000'
        );

        s2AutoPlayMode = 'accept_exact_45s';
        const exactRemote = makeRemoteItem('s2_exact_45', 'Exact 45s Track', 'https://cdn.example.com/s2/exact45.mp3', 180);
        const exactRes = await s2NativeEngine.playItem(exactRemote);
        assertEqual(exactRes, true, '15c3: remote native track with actual 45s accepted');
        assertEqual(s2NativeEngine.getState().durationSec, 45, '15c4: exact 45s duration recorded');

        s2AutoPlayMode = 'unknown_duration';
        const unknownDurRemote = makeRemoteItem('s2_unk_dur', 'Unknown Actual Duration', 'https://cdn.example.com/s2/unk.mp3', 190);
        const unkRes = await s2NativeEngine.playItem(unknownDurRemote);
        assertEqual(unkRes, true, '15c5: native unknown actual duration falls back to valid provider metadata');
        assertEqual(s2NativeEngine.getState().durationSec, 190, '15c6: provider metadata duration 190s preserved');

        // Test 13 (Native): Authorized local asset gets minimumDurationMs=0 (exempt from remote 45s minimum)
        s2AutoPlayMode = 'auto_playing';
        const localOrch = new MusicCatalogOrchestrator();
        localOrch.resolvePlayableSource = async () => ({
          resolved: true,
          status: 'playable',
          mimeType: 'audio/mpeg',
          blob: new Blob(['LOCAL_AUDIO_BYTES'], { type: 'audio/mpeg' }),
        });
        const localNativeBridge = new MockNativeAudioBridge();
        let localMinDurArg: number | undefined;
        localNativeBridge.onPlayMusicTrackHandler = async (opts) => {
          localMinDurArg = (opts as { minimumDurationMs?: number }).minimumDurationMs;
          queueMicrotask(() => {
            localNativeBridge.emitMusicState({
              trackId: opts.trackId,
              status: 'playing',
              isPlaying: true,
              positionMs: 0,
              durationMs: 18_000,
              timestamp: s2Clock.now(),
            });
          });
          return { success: true, trackId: opts.trackId, status: 'preparing', isNative: true };
        };
        const localNativeEngine = new SongRequestEngine(localOrch, { nativeBridge: localNativeBridge });
        try {
          const localNativeTrack = makeLocalItem('s2_loc_nat', 'Local Jingle 18s', 'asset_18s', 18);
          const locStarted = await localNativeEngine.playItem(localNativeTrack);
          assertEqual(locStarted, true, '15c7: native authorized local 18s asset allowed');
          assertEqual(localMinDurArg, 0, '15c8: native authorized local asset sends minimumDurationMs=0');
        } finally {
          localNativeEngine.destroy();
        }

        // Test 14: Advancing native position prevents a stall failure across > 15s
        s2AutoPlayMode = 'auto_playing';
        const nAdv = makeRemoteItem('s2_nat_adv', 'Advancing Track', 'https://cdn.example.com/s2/adv.mp3', 180);
        const nAdvNext = makeRemoteItem('s2_nat_adv_next', 'Adv Next', 'https://cdn.example.com/s2/adv_next.mp3', 180);
        await s2NativeEngine.stop();
        await s2NativeEngine.enqueueAndPlayItem(nAdv);
        await s2NativeEngine.enqueueAndPlayItem(nAdvNext);
        for (let step = 1; step <= 5; step += 1) {
          s2NativeBridge.currentStatus = {
            ...s2NativeBridge.currentStatus,
            trackId: 's2_nat_adv',
            status: 'playing',
            isPlaying: true,
            positionMs: step * 5000,
            durationMs: 180_000,
          };
          await s2Clock.advanceBy(5000);
        }
        assertEqual(s2NativeEngine.getState().currentTrack?.id, 's2_nat_adv', '15d1: advancing native position prevents stall over 25s');
        assertEqual(s2NativeEngine.getState().queue.length, 1, '15d2: queued track waits while position advances');

        // Test 15: Native position unchanged past PLAYBACK_STALL_THRESHOLD_MS (15s) fails & advances once
        await s2Clock.advanceBy(PLAYBACK_STALL_THRESHOLD_MS + 1000);
        assertEqual(s2NativeEngine.getState().currentTrack?.id, 's2_nat_adv_next', '15d3: native stall >15s fails active track and advances once');
        assertEqual(s2NativeEngine.getState().queue.length, 0, '15d4: queue advanced exactly once on native stall');

        // Test 16 & 17: Native buffering start -> buffering, buffering end -> playing before deadline
        const nBuf = s2NativeEngine.getState().currentTrack!;
        const nBufNext = makeRemoteItem('s2_nat_buf_next', 'After Buffering', 'https://cdn.example.com/s2/buf_next.mp3', 180);
        await s2NativeEngine.enqueueAndPlayItem(nBufNext);

        s2NativeBridge.emitMusicState({
          trackId: nBuf.id,
          status: 'buffering',
          isPlaying: false,
          positionMs: 10_000,
          durationMs: 180_000,
          timestamp: s2Clock.now(),
        });
        assertEqual(s2NativeEngine.getState().playbackStatus, 'buffering', '15e1: native buffering start sets playbackStatus=buffering');
        assertEqual(s2NativeEngine.getState().isPlaying, false, '15e2: buffering sets isPlaying=false');

        // Advance 20s (< 30s buffering deadline) — must stay on same track and NOT fail
        await s2Clock.advanceBy(20_000);
        assertEqual(s2NativeEngine.getState().currentTrack?.id, nBuf.id, '15e3: buffering < 30s does not fail track');
        assertEqual(s2NativeEngine.getState().playbackStatus, 'buffering', '15e4: poll preserves buffering state');

        s2NativeBridge.emitMusicState({
          trackId: nBuf.id,
          status: 'playing',
          isPlaying: true,
          positionMs: 11_000,
          durationMs: 180_000,
          timestamp: s2Clock.now(),
        });
        assertEqual(s2NativeEngine.getState().playbackStatus, 'playing', '15e5: MEDIA_INFO_BUFFERING_END restores playing');
        assertEqual(s2NativeEngine.getState().currentTrack?.id, nBuf.id, '15e6: recovered track remains active');
        assertEqual(s2NativeEngine.getState().queue.length, 1, '15e7: buffering recovery does not consume queue');

        // Test 18: Native buffering exceeding PLAYBACK_BUFFERING_TIMEOUT_MS (30s) advances once
        s2NativeBridge.emitMusicState({
          trackId: nBuf.id,
          status: 'buffering',
          isPlaying: false,
          positionMs: 11_000,
          durationMs: 180_000,
          timestamp: s2Clock.now(),
        });
        await s2Clock.advanceBy(PLAYBACK_BUFFERING_TIMEOUT_MS + 1000);
        assertEqual(s2NativeEngine.getState().currentTrack?.id, 's2_nat_buf_next', '15e8: buffering > 30s fails and advances once');
        assertEqual(s2NativeEngine.getState().queue.length, 0, '15e9: queue advanced exactly once on buffering timeout');

        // Test 21 & 22 (Native): Intentional pause does NOT trigger watchdog; resume restarts watchdog
        const nPauseNext = makeRemoteItem('s2_nat_pause_next', 'After Pause Resume', 'https://cdn.example.com/s2/pnext.mp3', 180);
        await s2NativeEngine.enqueueAndPlayItem(nPauseNext);
        await s2NativeEngine.pause();
        assertEqual(s2NativeEngine.getState().playbackStatus, 'paused', '15f1: intentional native pause sets paused');
        await s2Clock.advanceBy(60_000);
        assertEqual(s2NativeEngine.getState().currentTrack?.id, 's2_nat_buf_next', '15f2: 60s intentional pause never triggers watchdog');
        assertEqual(s2NativeEngine.getState().queue.length, 1, '15f3: queue untouched during pause');

        await s2NativeEngine.resume();
        assertEqual(s2NativeEngine.getState().playbackStatus, 'playing', '15f4: resume restores playing');
        // Now stall after resume for 15s -> watchdog restarted by resume() must fail & advance!
        await s2Clock.advanceBy(PLAYBACK_STALL_THRESHOLD_MS + 1000);
        assertEqual(s2NativeEngine.getState().currentTrack?.id, 's2_nat_pause_next', '15f5: resumed native watchdog detects subsequent stall');

        // Test 25: LIVE session termination during buffering cancels watchdog & never starts queued track
        const nLiveEndQ = makeRemoteItem('s2_live_end_q', 'Should Not Start', 'https://cdn.example.com/s2/no.mp3', 180);
        await s2NativeEngine.enqueueAndPlayItem(nLiveEndQ);
        s2NativeBridge.emitMusicState({
          trackId: 's2_nat_pause_next',
          status: 'buffering',
          isPlaying: false,
          positionMs: 2_000,
          durationMs: 180_000,
          timestamp: s2Clock.now(),
        });
        const playsAtLiveEnd = s2NativeBridge.playCalls.length;
        s2NativeEngine.handleLiveTransportStatus({
          state: 'waiting_for_live',
          roomStatus: 'not_live',
          errorCode: 'LIVE_ENDED',
          roomId: 'room_s2_native',
          username: 'host_s2',
          timestampMs: s2Clock.now(),
        });
        await s2Clock.advanceBy(PLAYBACK_BUFFERING_TIMEOUT_MS + 5_000);
        assertEqual(s2NativeEngine.getState().currentTrack, null, '15f6: LIVE_ENDED during buffering keeps currentTrack=null');
        assertEqual(s2NativeBridge.playCalls.length, playsAtLiveEnd, '15f7: cancelled buffering watchdog never starts another track');
      } finally {
        s2NativeEngine.destroy();
      }

      // -----------------------------------------------------------------------
      // 15c. HTML5 Audio: post-start errors, duration enforcement, waiting/stalled
      //      recovery, timeouts, pause/resume/reset watchdog cleanup, stale guards
      // -----------------------------------------------------------------------
      class Stage2MockHtmlAudio {
        public static nextDurationSec = 180;
        public static nextReadyState = 1;
        public static playCalls: string[] = [];
        public static failPlayUrls = new Set<string>();
        public static lastInstance: Stage2MockHtmlAudio | null = null;

        public preload = 'metadata';
        public volume = 1;
        public src = '';
        public paused = true;
        public ended = false;
        public currentTime = 0;
        public duration = Stage2MockHtmlAudio.nextDurationSec;
        public readyState = Stage2MockHtmlAudio.nextReadyState;
        public error: { code: number } | null = null;
        private listeners: Map<string, Set<() => void>> = new Map();

        constructor() {
          Stage2MockHtmlAudio.lastInstance = this;
        }

        addEventListener(event: string, cb: () => void): void {
          const set = this.listeners.get(event) || new Set();
          set.add(cb);
          this.listeners.set(event, set);
        }

        removeEventListener(event: string, cb: () => void): void {
          this.listeners.get(event)?.delete(cb);
        }

        listenerCount(event: string): number {
          return this.listeners.get(event)?.size || 0;
        }

        removeAttribute(attr: string): void {
          if (attr === 'src') this.src = '';
        }

        load(): void {
          this.ended = false;
          this.error = null;
          this.currentTime = 0;
          this.duration = Stage2MockHtmlAudio.nextDurationSec;
          this.readyState = Stage2MockHtmlAudio.nextReadyState;
        }

        async play(): Promise<void> {
          if (!this.src || Stage2MockHtmlAudio.failPlayUrls.has(this.src)) {
            this.error = { code: 4 };
            throw new Error(`HTML5 play failure for ${this.src}`);
          }
          Stage2MockHtmlAudio.playCalls.push(this.src);
          this.paused = false;
          this.emit('playing');
        }

        pause(): void {
          this.paused = true;
        }

        emit(event: string): void {
          if (event === 'playing') {
            this.paused = false;
          }
          const cbs = Array.from(this.listeners.get(event) || []);
          for (const cb of cbs) {
            cb();
          }
        }
      }

      (globalThis as { Audio?: unknown }).Audio = Stage2MockHtmlAudio;
      const html5LocalOrch = new MusicCatalogOrchestrator();
      html5LocalOrch.resolvePlayableSource = async () => ({
        resolved: true,
        status: 'playable',
        mimeType: 'audio/mpeg',
        blob: new Blob(['HTML5_LOCAL_BYTES'], { type: 'audio/mpeg' }),
      });

      const origCreateObjUrl = URL.createObjectURL;
      const origRevokeObjUrl = URL.revokeObjectURL;
      URL.createObjectURL = (() => 'blob:stage2-local-12s') as typeof URL.createObjectURL;
      URL.revokeObjectURL = (() => {}) as typeof URL.revokeObjectURL;

      const s2HtmlEngine = new SongRequestEngine(html5LocalOrch);
      try {
        s2HtmlEngine.handleLiveTransportStatus({
          state: 'connected_direct',
          roomStatus: 'live',
          roomId: 'room_s2_html5',
          username: 'host_html5',
          timestampMs: s2Clock.now(),
        });

        const htmlAudio = Stage2MockHtmlAudio.lastInstance!;
        assert(Boolean(htmlAudio), '15g0: Stage2MockHtmlAudio created');

        // Test 2: HTML5 track A starts; track B queued; emit Audio error after start -> B starts once
        Stage2MockHtmlAudio.playCalls = [];
        Stage2MockHtmlAudio.nextDurationSec = 180;
        Stage2MockHtmlAudio.nextReadyState = 1;
        const hA = makeRemoteItem('s2_h_a', 'HTML5 A', 'https://cdn.example.com/h5/a.mp3', 180);
        const hB = makeRemoteItem('s2_h_b', 'HTML5 B', 'https://cdn.example.com/h5/b.mp3', 180);
        await s2HtmlEngine.enqueueAndPlayItem(hA);
        await s2HtmlEngine.enqueueAndPlayItem(hB);
        assertEqual(s2HtmlEngine.getState().currentTrack?.id, 's2_h_a', '15g1: HTML5 A playing');

        htmlAudio.error = { code: 3 };
        htmlAudio.emit('error');
        // Duplicate error callback
        htmlAudio.emit('error');
        await s2Clock.flushMicrotasks();
        assertEqual(s2HtmlEngine.getState().currentTrack?.id, 's2_h_b', '15g2: HTML5 post-start error advances A -> B once');
        assertEqual(s2HtmlEngine.getState().queue.length, 0, '15g3: duplicate HTML5 error did not double-advance');
        assertEqual(
          Stage2MockHtmlAudio.playCalls.filter((u) => u === 'https://cdn.example.com/h5/b.mp3').length,
          1,
          '15g4: HTML5 B play() called once'
        );

        // Test 10: HTML5 remote track with known actual duration < 45s rejected BEFORE audio.play()
        await s2HtmlEngine.stop();
        Stage2MockHtmlAudio.playCalls = [];
        Stage2MockHtmlAudio.nextDurationSec = 29;
        Stage2MockHtmlAudio.nextReadyState = 1;
        const hShort = makeRemoteItem('s2_h_short', 'Short 29s HTML5', 'https://cdn.example.com/h5/short29.mp3', 180);
        const hShortRes = await s2HtmlEngine.playItem(hShort);
        assertEqual(hShortRes, false, '15g5: HTML5 remote actual duration 29s rejected');
        assertEqual(Stage2MockHtmlAudio.playCalls.length, 0, '15g6: audio.play() NOT called for <45s remote track');

        // Also test async metadata arrival via loadedmetadata (<45s rejected before play)
        Stage2MockHtmlAudio.nextDurationSec = NaN;
        Stage2MockHtmlAudio.nextReadyState = 0;
        const hAsyncShort = makeRemoteItem('s2_h_ashort', 'Async Short 40s', 'https://cdn.example.com/h5/ashort40.mp3', 180);
        const asyncShortPromise = s2HtmlEngine.playItem(hAsyncShort);
        await s2Clock.flushMicrotasks();
        htmlAudio.duration = 40;
        htmlAudio.readyState = 1;
        htmlAudio.emit('loadedmetadata');
        const asyncShortRes = await asyncShortPromise;
        assertEqual(asyncShortRes, false, '15g7: HTML5 async loadedmetadata <45s rejected');
        assertEqual(Stage2MockHtmlAudio.playCalls.length, 0, '15g8: audio.play() NOT called when async loadedmetadata <45s');
        assertEqual(htmlAudio.listenerCount('loadedmetadata'), 0, '15g9: metadata listeners cleaned up');

        // Test 11: HTML5 remote track with actual duration >= 45s allowed
        Stage2MockHtmlAudio.nextDurationSec = 45;
        Stage2MockHtmlAudio.nextReadyState = 1;
        const hExact45 = makeRemoteItem('s2_h_45', 'Exact 45s HTML5', 'https://cdn.example.com/h5/exact45.mp3', 180);
        const h45Res = await s2HtmlEngine.playItem(hExact45);
        assertEqual(h45Res, true, '15g10: HTML5 remote actual duration 45s allowed');
        assertEqual(Stage2MockHtmlAudio.playCalls.length, 1, '15g11: audio.play() called for 45s track');

        // Later durationchange revealing <45s stops source & fails through guarded failure path
        const hAfterShort = makeRemoteItem('s2_h_after_short', 'Recovered Next', 'https://cdn.example.com/h5/rec_next.mp3', 180);
        await s2HtmlEngine.enqueueAndPlayItem(hAfterShort);
        Stage2MockHtmlAudio.nextDurationSec = 180;
        htmlAudio.duration = 25;
        htmlAudio.emit('durationchange');
        await s2Clock.flushMicrotasks();
        assertEqual(s2HtmlEngine.getState().currentTrack?.id, 's2_h_after_short', '15g12: late durationchange <45s fails & advances to next');

        // Test 12 (HTML5): Unknown actual duration after bounded metadata wait preserves provider-metadata fallback & reports unavailable
        await s2HtmlEngine.stop();
        Stage2MockHtmlAudio.playCalls = [];
        Stage2MockHtmlAudio.nextDurationSec = NaN;
        Stage2MockHtmlAudio.nextReadyState = 0;
        const hUnkDur = makeRemoteItem('s2_h_unk', 'Unknown HTML5 Duration', 'https://cdn.example.com/h5/unk.mp3', 215);
        const unkPromise = s2HtmlEngine.playItem(hUnkDur);
        await s2Clock.flushMicrotasks();
        await s2Clock.advanceBy(HTML5_METADATA_WAIT_TIMEOUT_MS + 10);
        const hUnkRes = await unkPromise;
        assertEqual(hUnkRes, true, '15g13: HTML5 bounded metadata timeout falls back to valid provider metadata');
        assertEqual(s2HtmlEngine.getState().durationSec, 215, '15g14: provider metadata duration 215s preserved');
        assert(
          s2HtmlEngine.getState().recentAnnouncements.some((a) => a.includes('Durasi aktual')),
          '15g15: announces that actual browser duration was unavailable'
        );
        assertEqual(htmlAudio.listenerCount('loadedmetadata'), 0, '15g16: timeout cleans up metadata listener');

        // Test 13 (HTML5): Authorized local asset retains exemption even when duration is 12s (<45s)
        Stage2MockHtmlAudio.nextDurationSec = 12;
        Stage2MockHtmlAudio.nextReadyState = 1;
        const hLocalShort = makeLocalItem('s2_h_loc_12', 'Local 12s Clip', 'local_clip_12', 12);
        const hLocRes = await s2HtmlEngine.playItem(hLocalShort);
        assertEqual(hLocRes, true, '15g17: HTML5 authorized local 12s asset exempted from 45s remote minimum');

        // Test 19: HTML5 waiting/stalled followed by playing (and advancing timeupdate) recovers without advancing queue
        Stage2MockHtmlAudio.nextDurationSec = 180;
        Stage2MockHtmlAudio.nextReadyState = 1;
        const hStallTest = makeRemoteItem('s2_h_stall', 'HTML5 Recoverable', 'https://cdn.example.com/h5/rec.mp3', 180);
        const hStallNext = makeRemoteItem('s2_h_stall_next', 'HTML5 Queued Next', 'https://cdn.example.com/h5/rec2.mp3', 180);
        await s2HtmlEngine.stop();
        await s2HtmlEngine.enqueueAndPlayItem(hStallTest);
        await s2HtmlEngine.enqueueAndPlayItem(hStallNext);

        htmlAudio.emit('waiting');
        assertEqual(s2HtmlEngine.getState().playbackStatus, 'buffering', '15h1: waiting sets buffering');
        await s2Clock.advanceBy(10_000);
        htmlAudio.emit('stalled');
        await s2Clock.advanceBy(10_000);
        assertEqual(s2HtmlEngine.getState().currentTrack?.id, 's2_h_stall', '15h2: waiting/stalled < 30s does not fail');
        htmlAudio.currentTime = 4;
        htmlAudio.emit('playing');
        assertEqual(s2HtmlEngine.getState().playbackStatus, 'playing', '15h3: returning playing recovers from waiting/stalled');
        assertEqual(s2HtmlEngine.getState().queue.length, 1, '15h4: recovery does not advance queue');

        // Advance timeupdate resets stall timer cleanly
        await s2Clock.advanceBy(10_000);
        htmlAudio.currentTime = 14;
        htmlAudio.emit('timeupdate');
        await s2Clock.advanceBy(10_000);
        assertEqual(s2HtmlEngine.getState().currentTrack?.id, 's2_h_stall', '15h5: advancing timeupdate prevents 15s stall timeout');

        // Test 20: HTML5 buffering timeout (30s) advances once
        htmlAudio.emit('stalled');
        await s2Clock.advanceBy(PLAYBACK_BUFFERING_TIMEOUT_MS + 1000);
        assertEqual(s2HtmlEngine.getState().currentTrack?.id, 's2_h_stall_next', '15h6: HTML5 buffering timeout >30s advances once');
        assertEqual(s2HtmlEngine.getState().queue.length, 0, '15h7: queue advanced once on HTML5 buffering timeout');

        // Test 22 (HTML5): pause disables watchdog; resume restarts watchdog
        const hResumeNext = makeRemoteItem('s2_h_res_next', 'After HTML5 Resume', 'https://cdn.example.com/h5/res2.mp3', 180);
        await s2HtmlEngine.enqueueAndPlayItem(hResumeNext);
        await s2HtmlEngine.pause();
        await s2Clock.advanceBy(60_000);
        assertEqual(s2HtmlEngine.getState().currentTrack?.id, 's2_h_stall_next', '15h8: HTML5 pause stops watchdog');
        await s2HtmlEngine.resume();
        assertEqual(s2HtmlEngine.getState().playbackStatus, 'playing', '15h9: HTML5 resume restarts playback');
        await s2Clock.advanceBy(PLAYBACK_STALL_THRESHOLD_MS + 1000);
        assertEqual(s2HtmlEngine.getState().currentTrack?.id, 's2_h_res_next', '15h10: resumed HTML5 watchdog fires on subsequent stall');

        // Test 23 & 24: Session reset, stop, and track change clean up all old watchdogs; stale watchdog cannot affect newer track
        const hTrackNew = makeRemoteItem('s2_h_new', 'New Track', 'https://cdn.example.com/h5/new.mp3', 180);
        await s2HtmlEngine.playItem(hTrackNew);
        await s2HtmlEngine.stop();
        assertEqual(s2Clock.activeTimerCount(), 0, '15i1: stop() cleans up all watchdog timers');

        await s2HtmlEngine.playItem(hTrackNew);
        s2HtmlEngine.handleLiveTransportStatus({
          state: 'disconnected',
          roomId: 'room_s2_html5',
          username: 'host_html5',
          timestampMs: s2Clock.now(),
        });
        assertEqual(s2Clock.activeTimerCount(), 0, '15i2: session reset cleans up all watchdog timers');

        // Test 24: Stale private watchdog callback rejected on track/generation mismatch
        s2HtmlEngine.handleLiveTransportStatus({
          state: 'connected_direct',
          roomStatus: 'live',
          roomId: 'room_s2_html5',
          username: 'host_html5',
          timestampMs: s2Clock.now(),
        });
        const hCurrent = makeRemoteItem('s2_h_curr', 'Current Track', 'https://cdn.example.com/h5/curr.mp3', 180);
        const hQueuedGuard = makeRemoteItem('s2_h_guard', 'Should Stay Queued', 'https://cdn.example.com/h5/guard.mp3', 180);
        await s2HtmlEngine.playItem(hCurrent);
        await s2HtmlEngine.enqueueAndPlayItem(hQueuedGuard);
        const internal = s2HtmlEngine as unknown as {
          handleActivePlaybackFailure: (p: {
            trackId: string;
            playbackGeneration: number;
            sessionGeneration: number;
            errorMessage: string;
          }) => Promise<void>;
          playbackGeneration: number;
          sessionGeneration: number;
        };
        await internal.handleActivePlaybackFailure({
          trackId: 's2_h_curr',
          playbackGeneration: internal.playbackGeneration - 1,
          sessionGeneration: internal.sessionGeneration,
          errorMessage: 'Stale watchdog callback',
        });
        assertEqual(s2HtmlEngine.getState().currentTrack?.id, 's2_h_curr', '15i3: stale playbackGeneration watchdog cannot stop current track');
        assertEqual(s2HtmlEngine.getState().queue.length, 1, '15i4: stale watchdog does not advance queue');
      } finally {
        s2HtmlEngine.destroy();
        URL.createObjectURL = origCreateObjUrl;
        URL.revokeObjectURL = origRevokeObjUrl;
        (globalThis as { Audio?: unknown }).Audio = MockHtmlAudio;
      }
    } finally {
      s2Clock.restore();
    }

    // 15d. Android NativeMusicPlayer & NativeAudioPlugin contract verification
    const nativeMusicPlayerJava = readFileSync(
      join(process.cwd(), 'android/app/src/main/java/com/syntxrr/streamtools/NativeMusicPlayer.java'),
      'utf8'
    );
    const nativeAudioPluginJava = readFileSync(
      join(process.cwd(), 'android/app/src/main/java/com/syntxrr/streamtools/NativeAudioPlugin.java'),
      'utf8'
    );
    assert(
      nativeMusicPlayerJava.includes('MediaPlayer.MEDIA_INFO_BUFFERING_START') &&
        nativeMusicPlayerJava.includes('MediaPlayer.MEDIA_INFO_BUFFERING_END') &&
        nativeMusicPlayerJava.includes('shouldRejectForMinimumDuration') &&
        nativeMusicPlayerJava.includes('sanitizeMinimumDurationMs'),
      '15j1: NativeMusicPlayer.java enforces pre-start minimum duration and OnInfoListener buffering events'
    );
    assert(
      nativeAudioPluginJava.includes('minimumDurationMs') &&
        nativeAudioPluginJava.includes('player.playBase64') &&
        nativeAudioPluginJava.includes('player.playUri'),
      '15j2: NativeAudioPlugin.java sanitizes and passes minimumDurationMs to both Base64 and URI playback paths'
    );

    // =========================================================================
    // 16. Stage 2.1: HTML5 Late Duration Race & Failure Recovery Preemption
    // =========================================================================

    // 16a. Late HTML5 duration discovery during audio.play()
    const s21Clock = createDeterministicClock(1_700_100_000_000);
    s21Clock.install();
    try {
      interface DeferredPlayControl {
        resolve: () => void;
        reject: (err: Error) => void;
        promise: Promise<void>;
      }
      const createDeferred = () => {
        let resolve!: () => void;
        let reject!: (err: Error) => void;
        const promise = new Promise<void>((res, rej) => {
          resolve = res;
          reject = rej;
        });
        return { resolve, reject, promise };
      };

      class Stage21LateHtmlAudio {
        public static nextDurationSec = NaN;
        public static nextReadyState = 0;
        public static holdPlayDeferred = false;
        public static lastPlayDeferred: DeferredPlayControl | null = null;
        public static playCalls: string[] = [];
        public static lastInstance: Stage21LateHtmlAudio | null = null;

        public preload = 'metadata';
        public volume = 1;
        public src = '';
        public paused = true;
        public ended = false;
        public currentTime = 0;
        public duration = Stage21LateHtmlAudio.nextDurationSec;
        public readyState = Stage21LateHtmlAudio.nextReadyState;
        public error: { code: number } | null = null;
        public pauseCalls = 0;
        private listeners: Map<string, Set<() => void>> = new Map();

        constructor() {
          Stage21LateHtmlAudio.lastInstance = this;
        }

        addEventListener(event: string, cb: () => void): void {
          const set = this.listeners.get(event) || new Set();
          set.add(cb);
          this.listeners.set(event, set);
        }

        removeEventListener(event: string, cb: () => void): void {
          this.listeners.get(event)?.delete(cb);
        }

        removeAttribute(attr: string): void {
          if (attr === 'src') this.src = '';
        }

        load(): void {
          this.ended = false;
          this.error = null;
          this.currentTime = 0;
          this.duration = Stage21LateHtmlAudio.nextDurationSec;
          this.readyState = Stage21LateHtmlAudio.nextReadyState;
        }

        async play(): Promise<void> {
          if (!this.src) {
            this.error = { code: 4 };
            throw new Error('No src set');
          }
          Stage21LateHtmlAudio.playCalls.push(this.src);
          this.paused = false;
          if (Stage21LateHtmlAudio.holdPlayDeferred) {
            const d = createDeferred();
            Stage21LateHtmlAudio.lastPlayDeferred = d;
            return d.promise;
          }
          this.emit('playing');
        }

        pause(): void {
          this.pauseCalls += 1;
          this.paused = true;
        }

        emit(event: string): void {
          if (event === 'playing' && this.src) {
            this.paused = false;
          }
          const cbs = Array.from(this.listeners.get(event) || []);
          for (const cb of cbs) {
            cb();
          }
        }
      }

      (globalThis as { Audio?: unknown }).Audio = Stage21LateHtmlAudio;
      const s21HtmlOrch = new MusicCatalogOrchestrator();
      s21HtmlOrch.resolvePlayableSource = async () => ({
        resolved: true,
        status: 'playable',
        mimeType: 'audio/mpeg',
        blob: new Blob(['STAGE21_LOCAL_BYTES'], { type: 'audio/mpeg' }),
      });

      const origCreateUrl = URL.createObjectURL;
      const origRevokeUrl = URL.revokeObjectURL;
      URL.createObjectURL = (() => 'blob:stage21-local-12s') as typeof URL.createObjectURL;
      URL.revokeObjectURL = (() => {}) as typeof URL.revokeObjectURL;

      const s21HtmlEngine = new SongRequestEngine(s21HtmlOrch);
      try {
        s21HtmlEngine.handleLiveTransportStatus({
          state: 'connected_direct',
          roomStatus: 'live',
          roomId: 'room_s21_html',
          username: 'host_s21',
          timestampMs: s21Clock.now(),
        });
        const lateAudio = Stage21LateHtmlAudio.lastInstance!;
        assert(Boolean(lateAudio), '16a0: Stage21LateHtmlAudio created');

        // A.1–3: Unknown duration reaches metadata timeout; during audio.play(), duration=30 + durationchange + playing arrive before play() resolves
        Stage21LateHtmlAudio.nextDurationSec = NaN;
        Stage21LateHtmlAudio.nextReadyState = 0;
        Stage21LateHtmlAudio.holdPlayDeferred = true;
        Stage21LateHtmlAudio.playCalls = [];

        const lateShortTrack = makeRemoteItem('s21_late_short_1', 'Late Short 30s', 'https://cdn.example.com/s21/late30.mp3', 195);
        const lateShortPromise = s21HtmlEngine.playItem(lateShortTrack);
        await s21Clock.flushMicrotasks();
        await s21Clock.advanceBy(HTML5_METADATA_WAIT_TIMEOUT_MS + 10);
        await s21Clock.flushMicrotasks();
        assertEqual(Stage21LateHtmlAudio.playCalls.length, 1, '16a1: play() invoked after metadata timeout with unknown duration');
        const deferred1 = Stage21LateHtmlAudio.lastPlayDeferred!;
        assert(Boolean(deferred1), '16a2: deferred play() promise held open');

        // Browser reveals actual 30s duration and emits durationchange + playing before play() resolves
        lateAudio.duration = 30;
        lateAudio.emit('durationchange');
        lateAudio.emit('playing');

        assertEqual(lateAudio.paused, true, '16a3: short source immediately paused when 30s arrives during play()');
        assertEqual(lateAudio.src, '', '16a4: short source cleared immediately when 30s arrives during play()');
        assertEqual(s21HtmlEngine.getState().playbackStatus, 'error', '16a5: playbackStatus set to error immediately');
        assertEqual(s21HtmlEngine.getState().currentTrack, null, '16a6: short track removed from currentTrack');
        assertEqual(s21HtmlEngine.getState().isPlaying, false, '16a7: isPlaying remains false');

        // Now resolve deferred play() promise — late resolution MUST NOT restore rejected track or add playing history
        deferred1.resolve();
        const lateShortRes = await lateShortPromise;
        assertEqual(lateShortRes, false, '16a8: playItem returns false despite late play() resolution');
        assertEqual(s21HtmlEngine.getState().playbackStatus, 'error', '16a9: late play() resolve does not restore playing status');
        assertEqual(s21HtmlEngine.getState().currentTrack, null, '16a10: late play() resolve keeps currentTrack null');
        assertEqual(
          s21HtmlEngine.getState().history.filter((h) => h.trackId === 's21_late_short_1' && h.status === 'playing').length,
          0,
          '16a11: short track never recorded as confirmed playing in history'
        );

        // A.3b: playing fires FIRST with NaN duration, then durationchange reveals 30s before play() resolves
        Stage21LateHtmlAudio.nextDurationSec = NaN;
        Stage21LateHtmlAudio.nextReadyState = 0;
        Stage21LateHtmlAudio.holdPlayDeferred = true;
        const lateShort2 = makeRemoteItem('s21_late_short_2', 'Playing Before DurationChange 30s', 'https://cdn.example.com/s21/late30_2.mp3', 200);
        const lateShort2Promise = s21HtmlEngine.playItem(lateShort2);
        await s21Clock.flushMicrotasks();
        await s21Clock.advanceBy(HTML5_METADATA_WAIT_TIMEOUT_MS + 10);
        await s21Clock.flushMicrotasks();
        const deferred2 = Stage21LateHtmlAudio.lastPlayDeferred!;

        lateAudio.emit('playing');
        assertEqual(
          s21HtmlEngine.getState().history.filter((h) => h.trackId === 's21_late_short_2').length,
          0,
          '16a12: playing event during pending play() does not prematurely record playing history'
        );
        lateAudio.duration = 28;
        lateAudio.emit('durationchange');
        deferred2.resolve();
        const lateShort2Res = await lateShort2Promise;
        assertEqual(lateShort2Res, false, '16a13: short duration arriving after playing during play() still rejects track');
        assertEqual(s21HtmlEngine.getState().currentTrack, null, '16a14: rejected track does not stay current');
        assertEqual(
          s21HtmlEngine.getState().history.filter((h) => h.trackId === 's21_late_short_2').length,
          0,
          '16a15: no history created for rejected short track'
        );

        // A.3c: Direct post-play() revalidation catches 30s even if neither durationchange nor playing emitted
        Stage21LateHtmlAudio.nextDurationSec = NaN;
        Stage21LateHtmlAudio.nextReadyState = 0;
        Stage21LateHtmlAudio.holdPlayDeferred = true;
        const lateShortSilent = makeRemoteItem('s21_late_short_silent', 'Silent 30s Before Resolve', 'https://cdn.example.com/s21/silent30.mp3', 200);
        const silentPromise = s21HtmlEngine.playItem(lateShortSilent);
        await s21Clock.flushMicrotasks();
        await s21Clock.advanceBy(HTML5_METADATA_WAIT_TIMEOUT_MS + 10);
        await s21Clock.flushMicrotasks();
        const deferredSilent = Stage21LateHtmlAudio.lastPlayDeferred!;
        lateAudio.duration = 32;
        deferredSilent.resolve();
        const silentRes = await silentPromise;
        assertEqual(silentRes, false, '16a16: post-play revalidation rejects 32s remote track even without events');
        assertEqual(s21HtmlEngine.getState().currentTrack, null, '16a17: silent 32s track cleared');

        // A.4: When short track fails via late discovery during queue advancement, next playable entry advances at most once
        Stage21LateHtmlAudio.holdPlayDeferred = false;
        const seedTrack = makeRemoteItem('s21_seed', 'Seed Playing', 'https://cdn.example.com/s21/seed.mp3', 180);
        const qShort = makeRemoteItem('s21_q_short', 'Queued Short 30s', 'https://cdn.example.com/s21/qshort.mp3', 180);
        const qValid = makeRemoteItem('s21_q_valid', 'Queued Valid 120s', 'https://cdn.example.com/s21/qvalid.mp3', 120);
        const qSentinel = makeRemoteItem('s21_q_sentinel', 'Queued Sentinel', 'https://cdn.example.com/s21/qsentinel.mp3', 180);
        Stage21LateHtmlAudio.nextDurationSec = 180;
        Stage21LateHtmlAudio.nextReadyState = 1;
        await s21HtmlEngine.playItem(seedTrack);
        s21HtmlEngine.setQueue([qShort, qValid, qSentinel]);

        // Make next track (qShort) wait metadata -> reveal 30s during play(), then qValid gets 120s
        Stage21LateHtmlAudio.nextDurationSec = NaN;
        Stage21LateHtmlAudio.nextReadyState = 0;
        Stage21LateHtmlAudio.holdPlayDeferred = true;
        const endAdvPromise = s21HtmlEngine.handleTrackEnded();
        await s21Clock.flushMicrotasks();
        await s21Clock.advanceBy(HTML5_METADATA_WAIT_TIMEOUT_MS + 10);
        await s21Clock.flushMicrotasks();
        const qShortDeferred = Stage21LateHtmlAudio.lastPlayDeferred!;
        // While qShort plays, prepare qValid to be full-length 120s immediately upon play()
        Stage21LateHtmlAudio.nextDurationSec = 120;
        Stage21LateHtmlAudio.nextReadyState = 1;
        Stage21LateHtmlAudio.holdPlayDeferred = false;
        lateAudio.duration = 30;
        lateAudio.emit('durationchange');
        lateAudio.emit('playing');
        qShortDeferred.resolve();
        await endAdvPromise;
        assertEqual(s21HtmlEngine.getState().currentTrack?.id, 's21_q_valid', '16a18: queue advances once past late-rejected short track to qValid');
        assertEqual(s21HtmlEngine.getState().queue.length, 1, '16a19: sentinel remains queued (advanced at most once)');
        assertEqual(s21HtmlEngine.getState().queue[0].id, 's21_q_sentinel', '16a20: FIFO preserved after late short rejection');
        await s21HtmlEngine.stop();

        // A.5: Late media event path (readyState=0 -> durationchange 30s before timeout, AND readyState>=1 with NaN -> durationchange 30s during play)
        Stage21LateHtmlAudio.nextDurationSec = NaN;
        Stage21LateHtmlAudio.nextReadyState = 0;
        Stage21LateHtmlAudio.holdPlayDeferred = false;
        Stage21LateHtmlAudio.playCalls = [];
        const lateEventTrack = makeRemoteItem('s21_late_event', 'Late Event Short', 'https://cdn.example.com/s21/levent.mp3', 180);
        const lateEventPromise = s21HtmlEngine.playItem(lateEventTrack);
        await s21Clock.flushMicrotasks();
        lateAudio.duration = 35;
        lateAudio.readyState = 1;
        lateAudio.emit('durationchange');
        const lateEventRes = await lateEventPromise;
        assertEqual(lateEventRes, false, '16a21: late durationchange before timeout rejects 35s track');
        assertEqual(Stage21LateHtmlAudio.playCalls.length, 0, '16a22: audio.play() not called when late event reveals <45s');

        // A.6: Actual duration of exactly 45s revealed during audio.play() is accepted
        Stage21LateHtmlAudio.nextDurationSec = NaN;
        Stage21LateHtmlAudio.nextReadyState = 0;
        Stage21LateHtmlAudio.holdPlayDeferred = true;
        const exact45Late = makeRemoteItem('s21_exact_45', 'Exact 45s Late', 'https://cdn.example.com/s21/exact45.mp3', 180);
        const exact45Promise = s21HtmlEngine.playItem(exact45Late);
        await s21Clock.flushMicrotasks();
        await s21Clock.advanceBy(HTML5_METADATA_WAIT_TIMEOUT_MS + 10);
        await s21Clock.flushMicrotasks();
        const deferred45 = Stage21LateHtmlAudio.lastPlayDeferred!;
        lateAudio.duration = 45;
        lateAudio.emit('durationchange');
        lateAudio.emit('playing');
        deferred45.resolve();
        const exact45Res = await exact45Promise;
        assertEqual(exact45Res, true, '16a23: exact 45s revealed during play() accepted');
        assertEqual(s21HtmlEngine.getState().playbackStatus, 'playing', '16a24: 45s track confirmed playing');
        assertEqual(s21HtmlEngine.getState().durationSec, 45, '16a25: exact 45s duration recorded');
        await s21HtmlEngine.stop();

        // A.7: Actual duration remaining unknown (NaN) continues to use provider-metadata fallback
        Stage21LateHtmlAudio.nextDurationSec = NaN;
        Stage21LateHtmlAudio.nextReadyState = 0;
        Stage21LateHtmlAudio.holdPlayDeferred = false;
        const unknownStay = makeRemoteItem('s21_unk_stay', 'Genuinely Unknown', 'https://cdn.example.com/s21/unkstay.mp3', 215);
        const unkStayPromise = s21HtmlEngine.playItem(unknownStay);
        await s21Clock.flushMicrotasks();
        await s21Clock.advanceBy(HTML5_METADATA_WAIT_TIMEOUT_MS + 10);
        const unkStayRes = await unkStayPromise;
        assertEqual(unkStayRes, true, '16a26: unknown actual duration preserves provider-metadata fallback');
        assertEqual(s21HtmlEngine.getState().durationSec, 215, '16a27: provider metadata duration 215s preserved');
        await s21HtmlEngine.stop();

        // A.8: Authorized local asset shorter than 45s remains playable
        Stage21LateHtmlAudio.nextDurationSec = 12;
        Stage21LateHtmlAudio.nextReadyState = 1;
        Stage21LateHtmlAudio.holdPlayDeferred = false;
        const local12s = makeLocalItem('s21_loc_12', 'Local 12s Clip', 's21_asset_12', 12);
        const local12Res = await s21HtmlEngine.playItem(local12s);
        assertEqual(local12Res, true, '16a28: authorized local 12s asset remains playable');
        assertEqual(s21HtmlEngine.getState().playbackStatus, 'playing', '16a29: authorized local 12s asset plays cleanly');
      } finally {
        s21HtmlEngine.destroy();
        URL.createObjectURL = origCreateUrl;
        URL.revokeObjectURL = origRevokeUrl;
        (globalThis as { Audio?: unknown }).Audio = MockHtmlAudio;
      }

      // 16b. Playback-failure recovery preempted by user actions (Stop, Skip, Manual Play, Live Boundary)
      class DeferredStopNativeBridge extends MockNativeAudioBridge {
        public pendingStopResolvers: Array<() => void> = [];
        public holdStops = false;

        public override async stopMusicTrack() {
          this.stopCalls += 1;
          if (this.holdStops) {
            await new Promise<void>((resolve) => {
              this.pendingStopResolvers.push(resolve);
            });
          }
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

        public resolveNextStop(): void {
          const next = this.pendingStopResolvers.shift();
          next?.();
        }

        public resolveAllStops(): void {
          while (this.pendingStopResolvers.length > 0) {
            this.resolveNextStop();
          }
        }
      }

      const preBridge = new DeferredStopNativeBridge();
      let prePendingPlayId: string | null = null;
      let holdPrepareForTrackId: string | null = null;
      preBridge.onPlayMusicTrackHandler = async (options) => {
        if (holdPrepareForTrackId === options.trackId) {
          prePendingPlayId = options.trackId;
          return { success: true, trackId: options.trackId, status: 'preparing', isNative: true };
        }
        queueMicrotask(() => {
          preBridge.emitMusicState({
            trackId: options.trackId,
            status: 'playing',
            isPlaying: true,
            positionMs: 0,
            durationMs: 180_000,
            timestamp: s21Clock.now(),
          });
        });
        return { success: true, trackId: options.trackId, status: 'preparing', isNative: true };
      };

      const preEngine = new SongRequestEngine(new MusicCatalogOrchestrator(), {
        nativeBridge: preBridge,
        nativePrepareTimeoutMs: 500,
      });

      try {
        preEngine.handleLiveTransportStatus({
          state: 'connected_direct',
          roomStatus: 'live',
          roomId: 'room_s21_preempt',
          username: 'host_preempt',
          timestampMs: s21Clock.now(),
        });

        // B.1 & B.2: Error triggers recovery -> hold native stopMusicTrack() open -> user calls stop() -> resolve stop -> remains stopped, no queued track starts
        const pA1 = makeRemoteItem('s21_p_a1', 'Preempt A1', 'https://cdn.example.com/p/a1.mp3', 180);
        const pB1 = makeRemoteItem('s21_p_b1', 'Preempt B1', 'https://cdn.example.com/p/b1.mp3', 180);
        await preEngine.enqueueAndPlayItem(pA1);
        await preEngine.enqueueAndPlayItem(pB1);
        assertEqual(preEngine.getState().currentTrack?.id, 's21_p_a1', '16b1: A1 playing');
        const playsBeforeStopPreempt = preBridge.playCalls.length;

        preBridge.holdStops = true;
        preBridge.emitMusicState({
          trackId: 's21_p_a1',
          status: 'error',
          isPlaying: false,
          positionMs: 5_000,
          durationMs: 180_000,
          errorMessage: 'A1 runtime error',
          timestamp: s21Clock.now(),
        });
        assertEqual(preBridge.pendingStopResolvers.length, 1, '16b2: failure recovery awaiting deferred native stop');

        // User initiates stop() while failure recovery is awaiting stopMusicTrack()
        const userStopPromise = preEngine.stop();
        assertEqual(preEngine.getState().playbackStatus, 'stopped', '16b3: stop() sets stopped synchronously');

        // Release both deferred native stops (failure recovery's stop first, then user's stop)
        preBridge.holdStops = false;
        preBridge.resolveAllStops();
        await userStopPromise;
        await s21Clock.flushMicrotasks();

        assertEqual(preEngine.getState().playbackStatus, 'stopped', '16b4: playback remains stopped after failure recovery wakes up');
        assertEqual(preEngine.getState().currentTrack, null, '16b5: currentTrack stays null after stop() preemption');
        assertEqual(preEngine.getState().isPlaying, false, '16b6: isPlaying remains false');
        assertEqual(preBridge.playCalls.length, playsBeforeStopPreempt, '16b7: queued track B1 never started after stop() preemption');
        assertEqual(preEngine.getState().queue.length, 1, '16b8: queued track B1 not consumed by preempted failure recovery');

        // B.3: Error triggers recovery -> hold native stop open -> user calls skipTrack() with [B2, C2] queued -> only B2 starts, C2 stays queued
        await preEngine.stop();
        preEngine.clearQueue();
        const pA2 = makeRemoteItem('s21_p_a2', 'Preempt A2', 'https://cdn.example.com/p/a2.mp3', 180);
        const pB2 = makeRemoteItem('s21_p_b2', 'Preempt B2', 'https://cdn.example.com/p/b2.mp3', 180);
        const pC2 = makeRemoteItem('s21_p_c2', 'Preempt C2', 'https://cdn.example.com/p/c2.mp3', 180);
        await preEngine.enqueueAndPlayItem(pA2);
        await preEngine.enqueueAndPlayItem(pB2);
        await preEngine.enqueueAndPlayItem(pC2);
        const playsBeforeSkipPreempt = preBridge.playCalls.length;

        preBridge.holdStops = true;
        preBridge.emitMusicState({
          trackId: 's21_p_a2',
          status: 'error',
          isPlaying: false,
          positionMs: 4_000,
          durationMs: 180_000,
          errorMessage: 'A2 runtime error',
          timestamp: s21Clock.now(),
        });
        // Duplicate error callback for A2 while recovery is waiting
        preBridge.emitMusicState({
          trackId: 's21_p_a2',
          status: 'error',
          isPlaying: false,
          positionMs: 4_000,
          durationMs: 180_000,
          errorMessage: 'A2 duplicate error',
          timestamp: s21Clock.now() + 1,
        });

        const skipPromise = preEngine.skipTrack('HostSkipper');
        preBridge.holdStops = false;
        preBridge.resolveAllStops();
        const skipResult = await skipPromise;
        await s21Clock.flushMicrotasks();

        assertEqual(skipResult, true, '16b9: user skipTrack succeeds');
        assertEqual(preEngine.getState().currentTrack?.id, 's21_p_b2', '16b10: user-requested next track B2 starts');
        assertEqual(preEngine.getState().queue.length, 1, '16b11: C2 remains queued (no second advance from failure recovery or duplicate error)');
        assertEqual(preEngine.getState().queue[0].id, 's21_p_c2', '16b12: C2 order preserved');
        assertEqual(preBridge.playCalls.length, playsBeforeSkipPreempt + 1, '16b13: exactly one play call issued for B2');

        // B.4: Error triggers recovery -> hold native stop open -> user selects ManualTrack -> ManualTrack stays playing, queued B3 untouched,
        //      AND subsequent genuine error on ManualTrack still recovers cleanly (failure lock not leaked)
        await preEngine.stop();
        preEngine.clearQueue();
        const pA3 = makeRemoteItem('s21_p_a3', 'Preempt A3', 'https://cdn.example.com/p/a3.mp3', 180);
        const pB3 = makeRemoteItem('s21_p_b3', 'Queued B3', 'https://cdn.example.com/p/b3.mp3', 180);
        const pManual = makeRemoteItem('s21_p_manual', 'Manual Track', 'https://cdn.example.com/p/manual.mp3', 180);
        await preEngine.enqueueAndPlayItem(pA3);
        await preEngine.enqueueAndPlayItem(pB3);

        preBridge.holdStops = true;
        preBridge.emitMusicState({
          trackId: 's21_p_a3',
          status: 'error',
          isPlaying: false,
          positionMs: 3_000,
          durationMs: 180_000,
          errorMessage: 'A3 runtime error',
          timestamp: s21Clock.now(),
        });
        assertEqual(preBridge.pendingStopResolvers.length, 1, '16b14: failure recovery waiting on deferred stop');

        // Allow manual track's own internal stop to proceed immediately while holding ONLY the first (failure recovery) stop!
        preBridge.holdStops = false;
        const manualPromise = preEngine.playItem(pManual);
        const manualStarted = await manualPromise;
        assertEqual(manualStarted, true, '16b15: manually selected track starts while older recovery is pending');
        assertEqual(preEngine.getState().currentTrack?.id, 's21_p_manual', '16b16: manual track is active');

        // Now resolve older failure recovery's deferred stop — must NOT stop ManualTrack or start B3!
        preBridge.resolveAllStops();
        await s21Clock.flushMicrotasks();
        assertEqual(preEngine.getState().currentTrack?.id, 's21_p_manual', '16b17: older failure handler cannot stop or replace manual track');
        assertEqual(preEngine.getState().playbackStatus, 'playing', '16b18: manual track remains playing');
        assertEqual(preEngine.getState().queue.length, 1, '16b19: B3 stays queued untouched by preempted recovery');

        // Verify ManualTrack's own genuine post-start error still advances to B3 (lock released cleanly upon preemption)
        preBridge.emitMusicState({
          trackId: 's21_p_manual',
          status: 'error',
          isPlaying: false,
          positionMs: 6_000,
          durationMs: 180_000,
          errorMessage: 'Manual track genuine runtime error',
          timestamp: s21Clock.now(),
        });
        await s21Clock.flushMicrotasks();
        assertEqual(preEngine.getState().currentTrack?.id, 's21_p_b3', '16b20: new genuine error after preemption still advances cleanly to B3');

        // B.5: Queue advancement inside failure recovery preempted by user stop() while next candidate is preparing -> treated as preemption, NOT error overwrite
        await preEngine.stop();
        preEngine.clearQueue();
        const pA4 = makeRemoteItem('s21_p_a4', 'Preempt A4', 'https://cdn.example.com/p/a4.mp3', 180);
        const pB4 = makeRemoteItem('s21_p_b4', 'Preparing B4', 'https://cdn.example.com/p/b4.mp3', 180);
        await preEngine.enqueueAndPlayItem(pA4);
        await preEngine.enqueueAndPlayItem(pB4);

        holdPrepareForTrackId = 's21_p_b4';
        preBridge.emitMusicState({
          trackId: 's21_p_a4',
          status: 'error',
          isPlaying: false,
          positionMs: 2_000,
          durationMs: 180_000,
          errorMessage: 'A4 runtime error',
          timestamp: s21Clock.now(),
        });
        await s21Clock.flushMicrotasks();
        assertEqual(prePendingPlayId, 's21_p_b4', '16b21: failure recovery began preparing B4');
        await preEngine.stop();
        await s21Clock.flushMicrotasks();
        holdPrepareForTrackId = null;
        prePendingPlayId = null;
        assertEqual(preEngine.getState().playbackStatus, 'stopped', '16b22: preemption during recovery queue-advance preserves stopped status (no error overwrite)');
        assertEqual(preEngine.getState().lastError, null, '16b23: preemption clears lastError without restoring failure summary');

        // B.6: Stale recovery resolving after a LIVE session boundary (LIVE_ENDED -> new room) cannot alter new session
        await preEngine.stop();
        preEngine.clearQueue();
        const pRoom1 = makeRemoteItem('s21_p_r1', 'Room 1 Track', 'https://cdn.example.com/p/r1.mp3', 180);
        const pRoom1Next = makeRemoteItem('s21_p_r1_next', 'Room 1 Next', 'https://cdn.example.com/p/r1n.mp3', 180);
        await preEngine.enqueueAndPlayItem(pRoom1);
        await preEngine.enqueueAndPlayItem(pRoom1Next);

        preBridge.holdStops = true;
        preBridge.emitMusicState({
          trackId: 's21_p_r1',
          status: 'error',
          isPlaying: false,
          positionMs: 1_000,
          durationMs: 180_000,
          errorMessage: 'Room 1 error',
          timestamp: s21Clock.now(),
        });
        assertEqual(preBridge.pendingStopResolvers.length, 1, '16b24: Room 1 recovery paused on deferred stop');

        // End Room 1 LIVE session and start Room 2 session with a fresh track
        preBridge.holdStops = false;
        preEngine.handleLiveTransportStatus({
          state: 'waiting_for_live',
          roomStatus: 'not_live',
          errorCode: 'LIVE_ENDED',
          roomId: 'room_s21_preempt',
          username: 'host_preempt',
          timestampMs: s21Clock.now() + 10,
        });
        preEngine.handleLiveTransportStatus({
          state: 'connected_direct',
          roomStatus: 'live',
          roomId: 'room_s21_new',
          username: 'host_new',
          timestampMs: s21Clock.now() + 20,
        });
        const pRoom2 = makeRemoteItem('s21_p_r2', 'Room 2 Fresh Track', 'https://cdn.example.com/p/r2.mp3', 180);
        const pRoom2Q = makeRemoteItem('s21_p_r2_q', 'Room 2 Queued', 'https://cdn.example.com/p/r2q.mp3', 180);
        await preEngine.enqueueAndPlayItem(pRoom2);
        await preEngine.enqueueAndPlayItem(pRoom2Q);

        // Now resolve Room 1 recovery's stale deferred stop
        preBridge.resolveAllStops();
        await s21Clock.flushMicrotasks();
        assertEqual(preEngine.getState().currentTrack?.id, 's21_p_r2', '16b25: stale Room 1 recovery cannot affect Room 2 track');
        assertEqual(preEngine.getState().playbackStatus, 'playing', '16b26: Room 2 track continues playing');
        assertEqual(preEngine.getState().queue.length, 1, '16b27: Room 2 queue untouched by Room 1 stale recovery');
        assertEqual(preEngine.getState().queue[0].id, 's21_p_r2_q', '16b28: Room 2 queued track preserved');
      } finally {
        preEngine.destroy();
      }
    } finally {
      s21Clock.restore();
    }

    // =========================================================================
    // 17. Stage 2.2: Preserve Internal Failure-Recovery Ownership
    // =========================================================================
    console.log('\n--- Section 17: Stage 2.2 Internal Failure-Recovery Ownership ---');

    const s22Clock = createDeterministicClock(1_760_100_000_000);
    s22Clock.install();
    try {
      class DeferredRecoveryBridge extends MockNativeAudioBridge {
        public heldPlayTrackIds = new Set<string>();
        public pendingPlayResolvers = new Map<string, (outcome: 'playing' | 'error', errorMessage?: string) => void>();
        public holdStops = false;
        public pendingStopResolvers: Array<() => void> = [];

        public override async stopMusicTrack() {
          this.stopCalls += 1;
          if (this.holdStops) {
            await new Promise<void>((resolve) => {
              this.pendingStopResolvers.push(resolve);
            });
          }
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

        public resolveNextStop(): void {
          const next = this.pendingStopResolvers.shift();
          next?.();
        }

        public resolveAllStops(): void {
          while (this.pendingStopResolvers.length > 0) {
            this.resolveNextStop();
          }
        }
      }

      const s22Bridge = new DeferredRecoveryBridge();
      s22Bridge.onPlayMusicTrackHandler = async (options) => {
        if (s22Bridge.heldPlayTrackIds.has(options.trackId)) {
          s22Bridge.pendingPlayResolvers.set(options.trackId, (outcome, errorMessage) => {
            if (outcome === 'playing') {
              s22Bridge.emitMusicState({
                trackId: options.trackId,
                status: 'playing',
                isPlaying: true,
                positionMs: 0,
                durationMs: 180_000,
                timestamp: s22Clock.now(),
              });
            } else {
              s22Bridge.emitMusicState({
                trackId: options.trackId,
                status: 'error',
                isPlaying: false,
                positionMs: 0,
                durationMs: 0,
                errorMessage: errorMessage || `Prepare error for ${options.trackId}`,
                timestamp: s22Clock.now(),
              });
            }
          });
          return { success: true, trackId: options.trackId, status: 'preparing', isNative: true };
        }
        queueMicrotask(() => {
          s22Bridge.emitMusicState({
            trackId: options.trackId,
            status: 'playing',
            isPlaying: true,
            positionMs: 0,
            durationMs: 180_000,
            timestamp: s22Clock.now(),
          });
        });
        return { success: true, trackId: options.trackId, status: 'preparing', isNative: true };
      };

      const s22Engine = new SongRequestEngine(new MusicCatalogOrchestrator(), {
        nativeBridge: s22Bridge,
        nativePrepareTimeoutMs: 500,
      });
      type InternalRecoveryInspection = {
        activeFailureRecoveryId: number;
        handlingPlaybackFailure: boolean;
      };
      const inspectRecovery = (): InternalRecoveryInspection =>
        s22Engine as unknown as InternalRecoveryInspection;

      try {
        s22Engine.handleLiveTransportStatus({
          state: 'connected_direct',
          roomStatus: 'live',
          roomId: 'room_s22',
          username: 'host_s22',
          timestampMs: s22Clock.now(),
        });

        // 17a. Internal recovery retains ownership across fallback playItem(B) preparation
        const tA = makeRemoteItem('s22_a', 'S22 Track A', 'https://cdn.example.com/s22/a.mp3', 180);
        const tB = makeRemoteItem('s22_b', 'S22 Track B', 'https://cdn.example.com/s22/b.mp3', 180);
        const tC = makeRemoteItem('s22_c', 'S22 Track C', 'https://cdn.example.com/s22/c.mp3', 180);
        await s22Engine.enqueueAndPlayItem(tA);
        await s22Engine.enqueueAndPlayItem(tB);
        await s22Engine.enqueueAndPlayItem(tC);
        assertEqual(s22Engine.getState().currentTrack?.id, 's22_a', '17a1: Track A initially playing');
        assertEqual(s22Engine.getState().queue.length, 2, '17a2: [B, C] queued');
        const initialAnnouncementsLen17a = s22Engine.getState().recentAnnouncements.length;

        // Hold B preparation pending so we can observe in-flight internal recovery ownership
        s22Bridge.heldPlayTrackIds.add('s22_b');
        const playsBeforeError = s22Bridge.playCalls.length;
        s22Bridge.emitMusicState({
          trackId: 's22_a',
          status: 'error',
          isPlaying: false,
          positionMs: 12_000,
          durationMs: 180_000,
          errorMessage: 'A runtime decoder failure',
          timestamp: s22Clock.now(),
        });
        await s22Clock.flushMicrotasks();

        const midRecoveryId = inspectRecovery().activeFailureRecoveryId;
        assert(midRecoveryId > 0, '17a3: internal fallback preserves activeFailureRecoveryId > 0 while B prepares');
        assertEqual(inspectRecovery().handlingPlaybackFailure, true, '17a4: internal fallback preserves handlingPlaybackFailure === true while B prepares');
        assertEqual(s22Bridge.pendingPlayResolvers.has('s22_b'), true, '17a5: fallback candidate B is actively preparing');
        assertEqual(s22Engine.getState().queue.length, 1, '17a6: only C remains queued while B prepares');
        assertEqual(s22Engine.getState().queue[0].id, 's22_c', '17a7: C remains at head of queue');

        // Spoofed/stale internal token must be rejected without disturbing active recovery
        const tSpoof = makeRemoteItem('s22_spoof', 'Spoofed Token Track', 'https://cdn.example.com/s22/spoof.mp3', 180);
        const spoofResult = await s22Engine.playItem(tSpoof, { failureRecoveryToken: midRecoveryId + 999 });
        assertEqual(spoofResult, false, '17a8: mismatched failureRecoveryToken rejected immediately');
        assertEqual(inspectRecovery().activeFailureRecoveryId, midRecoveryId, '17a9: spoofed token does not alter activeFailureRecoveryId');

        // Stale completed/error events from A + direct handleTrackEnded() while B prepares must be ignored by recovery guard
        s22Bridge.emitMusicState({
          trackId: 's22_a',
          status: 'completed',
          isPlaying: false,
          positionMs: 12_000,
          durationMs: 180_000,
          timestamp: s22Clock.now() + 1,
        });
        s22Bridge.emitMusicState({
          trackId: 's22_a',
          status: 'error',
          isPlaying: false,
          positionMs: 12_000,
          durationMs: 180_000,
          errorMessage: 'Duplicate error for A',
          timestamp: s22Clock.now() + 2,
        });
        await s22Engine.handleTrackEnded();
        await s22Clock.flushMicrotasks();

        assertEqual(s22Bridge.playCalls.length, playsBeforeError + 1, '17a10: only fallback B started; C was NOT prematurely triggered');
        assertEqual(s22Engine.getState().queue.length, 1, '17a11: C stays queued during stale track-ended / duplicate error callbacks');
        assertEqual(s22Engine.getState().queue[0].id, 's22_c', '17a12: C order intact');

        // Resolve B preparation to playing
        s22Bridge.heldPlayTrackIds.delete('s22_b');
        s22Bridge.pendingPlayResolvers.get('s22_b')?.('playing');
        s22Bridge.pendingPlayResolvers.delete('s22_b');
        await s22Clock.flushMicrotasks();

        assertEqual(s22Engine.getState().currentTrack?.id, 's22_b', '17a13: fallback candidate B plays successfully');
        assertEqual(s22Engine.getState().playbackStatus, 'playing', '17a14: playbackStatus is playing on B');
        assertEqual(s22Engine.getState().queue.length, 1, '17a15: C still queued untouched after recovery completes');
        assertEqual(inspectRecovery().activeFailureRecoveryId, 0, '17a16: activeFailureRecoveryId resets to 0 when recovery finishes');
        assertEqual(inspectRecovery().handlingPlaybackFailure, false, '17a17: handlingPlaybackFailure resets to false when recovery finishes');
        assertEqual(
          s22Engine
            .getState()
            .recentAnnouncements.filter((msg) => msg.includes('Melanjutkan ke "S22 Track B"')).length,
          1,
          '17a18: fallback recovery announcement emitted once because stillOwnsFailureRecovery() stayed true'
        );
        assert(
          s22Engine.getState().recentAnnouncements.length >= initialAnnouncementsLen17a,
          '17a18b: recentAnnouncements recorded recovery fallback message'
        );

        // Normal handleTrackEnded() after recovery still advances FIFO to C
        s22Bridge.emitMusicState({
          trackId: 's22_b',
          status: 'completed',
          isPlaying: false,
          positionMs: 180_000,
          durationMs: 180_000,
          timestamp: s22Clock.now() + 5,
        });
        await s22Clock.flushMicrotasks();
        assertEqual(s22Engine.getState().currentTrack?.id, 's22_c', '17a19: normal track completion after recovery advances cleanly to C');
        assertEqual(s22Engine.getState().queue.length, 0, '17a20: queue now empty');

        // 17b. Multi-candidate recovery ([A -> B_fails_prepare -> C_succeeds]) retains same recovery ownership until C succeeds
        await s22Engine.stop();
        s22Engine.clearQueue();
        const mA = makeRemoteItem('s22_ma', 'Multi A', 'https://cdn.example.com/s22/ma.mp3', 180);
        const mB = makeRemoteItem('s22_mb', 'Multi B Fail', 'https://cdn.example.com/s22/mb.mp3', 180);
        const mC = makeRemoteItem('s22_mc', 'Multi C Good', 'https://cdn.example.com/s22/mc.mp3', 180);
        await s22Engine.enqueueAndPlayItem(mA);
        await s22Engine.enqueueAndPlayItem(mB);
        await s22Engine.enqueueAndPlayItem(mC);

        s22Bridge.heldPlayTrackIds.add('s22_mb');
        s22Bridge.heldPlayTrackIds.add('s22_mc');
        s22Bridge.emitMusicState({
          trackId: 's22_ma',
          status: 'error',
          isPlaying: false,
          positionMs: 2_000,
          durationMs: 180_000,
          errorMessage: 'Multi A error',
          timestamp: s22Clock.now(),
        });
        await s22Clock.flushMicrotasks();

        const multiRecoveryId = inspectRecovery().activeFailureRecoveryId;
        assert(multiRecoveryId > 0, '17b1: multi-hop recovery active on B prepare');
        // Fail B during prepare
        s22Bridge.heldPlayTrackIds.delete('s22_mb');
        s22Bridge.pendingPlayResolvers.get('s22_mb')?.('error', 'Multi B prepare rejected');
        s22Bridge.pendingPlayResolvers.delete('s22_mb');
        await s22Clock.flushMicrotasks();

        assertEqual(inspectRecovery().activeFailureRecoveryId, multiRecoveryId, '17b2: same recovery ID retained when falling back from B to C');
        assertEqual(inspectRecovery().handlingPlaybackFailure, true, '17b3: handlingPlaybackFailure remains true while C prepares');
        assertEqual(s22Bridge.pendingPlayResolvers.has('s22_mc'), true, '17b4: candidate C now preparing');

        // Succeed C
        s22Bridge.heldPlayTrackIds.delete('s22_mc');
        s22Bridge.pendingPlayResolvers.get('s22_mc')?.('playing');
        s22Bridge.pendingPlayResolvers.delete('s22_mc');
        await s22Clock.flushMicrotasks();

        assertEqual(s22Engine.getState().currentTrack?.id, 's22_mc', '17b5: multi-hop fallback succeeds on C');
        assertEqual(inspectRecovery().activeFailureRecoveryId, 0, '17b6: multi-hop recovery clears ownership on completion');
        assertEqual(inspectRecovery().handlingPlaybackFailure, false, '17b7: handlingPlaybackFailure cleared on completion');
        assertEqual(
          s22Engine
            .getState()
            .recentAnnouncements.filter((msg) => msg.includes('Melanjutkan ke "Multi C Good"')).length,
          1,
          '17b8: multi-hop fallback announcement emitted once for C'
        );

        // 17c. User stop() preempts active recovery while fallback B is preparing
        await s22Engine.stop();
        s22Engine.clearQueue();
        const sA = makeRemoteItem('s22_sa', 'Stop Preempt A', 'https://cdn.example.com/s22/sa.mp3', 180);
        const sB = makeRemoteItem('s22_sb', 'Stop Preempt B', 'https://cdn.example.com/s22/sb.mp3', 180);
        const sC = makeRemoteItem('s22_sc', 'Stop Preempt C', 'https://cdn.example.com/s22/sc.mp3', 180);
        await s22Engine.enqueueAndPlayItem(sA);
        await s22Engine.enqueueAndPlayItem(sB);
        await s22Engine.enqueueAndPlayItem(sC);

        s22Bridge.heldPlayTrackIds.add('s22_sb');
        s22Bridge.emitMusicState({
          trackId: 's22_sa',
          status: 'error',
          isPlaying: false,
          positionMs: 1_000,
          durationMs: 180_000,
          errorMessage: 'Stop A error',
          timestamp: s22Clock.now(),
        });
        await s22Clock.flushMicrotasks();
        assert(inspectRecovery().activeFailureRecoveryId > 0, '17c1: recovery owns B preparation before user stop()');

        await s22Engine.stop();
        assertEqual(inspectRecovery().activeFailureRecoveryId, 0, '17c2: stop() immediately clears activeFailureRecoveryId');
        assertEqual(inspectRecovery().handlingPlaybackFailure, false, '17c3: stop() immediately clears handlingPlaybackFailure');
        assertEqual(s22Engine.getState().playbackStatus, 'stopped', '17c4: playback status is stopped');

        // Late B resolution cannot restart or alter state
        s22Bridge.heldPlayTrackIds.delete('s22_sb');
        s22Bridge.pendingPlayResolvers.get('s22_sb')?.('playing');
        s22Bridge.pendingPlayResolvers.delete('s22_sb');
        await s22Clock.flushMicrotasks();
        assertEqual(s22Engine.getState().playbackStatus, 'stopped', '17c5: late B playing cannot overwrite stopped state');
        assertEqual(s22Engine.getState().currentTrack, null, '17c6: currentTrack remains null');
        assertEqual(s22Engine.getState().queue.length, 1, '17c7: C remains queued untouched');

        // 17d. User skipTrack() preempts active recovery while fallback B is preparing
        await s22Engine.stop();
        s22Engine.clearQueue();
        const kA = makeRemoteItem('s22_ka', 'Skip Preempt A', 'https://cdn.example.com/s22/ka.mp3', 180);
        const kB = makeRemoteItem('s22_kb', 'Skip Preempt B', 'https://cdn.example.com/s22/kb.mp3', 180);
        const kC = makeRemoteItem('s22_kc', 'Skip Preempt C', 'https://cdn.example.com/s22/kc.mp3', 180);
        await s22Engine.enqueueAndPlayItem(kA);
        await s22Engine.enqueueAndPlayItem(kB);
        await s22Engine.enqueueAndPlayItem(kC);

        s22Bridge.heldPlayTrackIds.add('s22_kb');
        s22Bridge.emitMusicState({
          trackId: 's22_ka',
          status: 'error',
          isPlaying: false,
          positionMs: 1_000,
          durationMs: 180_000,
          errorMessage: 'Skip A error',
          timestamp: s22Clock.now(),
        });
        await s22Clock.flushMicrotasks();
        assert(inspectRecovery().activeFailureRecoveryId > 0, '17d1: recovery active during B prepare');

        const skipOk = await s22Engine.skipTrack('StreamerSkip');
        assertEqual(skipOk, true, '17d2: skipTrack() preempts recovery and starts C');
        assertEqual(s22Engine.getState().currentTrack?.id, 's22_kc', '17d3: C is now active track');
        assertEqual(inspectRecovery().activeFailureRecoveryId, 0, '17d4: ownership cleared after skip preemption');

        // Late B resolution cannot hijack C
        s22Bridge.heldPlayTrackIds.delete('s22_kb');
        s22Bridge.pendingPlayResolvers.get('s22_kb')?.('playing');
        s22Bridge.pendingPlayResolvers.delete('s22_kb');
        await s22Clock.flushMicrotasks();
        assertEqual(s22Engine.getState().currentTrack?.id, 's22_kc', '17d5: C remains playing after stale B resolves');
        assertEqual(s22Engine.getState().queue.length, 0, '17d6: queue remains empty');

        // 17e. Manual playItem(Manual) preempts recovery while B is preparing AND stale recovery #1 finally cannot clear newer recovery #2 ownership
        await s22Engine.stop();
        s22Engine.clearQueue();
        const pA = makeRemoteItem('s22_pa', 'Recovery1 Track A', 'https://cdn.example.com/s22/pa.mp3', 180);
        const pB = makeRemoteItem('s22_pb', 'Queued B', 'https://cdn.example.com/s22/pb.mp3', 180);
        const pManual = makeRemoteItem('s22_pm', 'Manual Preempt Track', 'https://cdn.example.com/s22/pm.mp3', 180);
        await s22Engine.enqueueAndPlayItem(pA);
        await s22Engine.enqueueAndPlayItem(pB);

        // Hold Recovery #1 inside stopActivePlaybackOnly()
        s22Bridge.holdStops = true;
        s22Bridge.emitMusicState({
          trackId: 's22_pa',
          status: 'error',
          isPlaying: false,
          positionMs: 2_000,
          durationMs: 180_000,
          errorMessage: 'Recovery1 A error',
          timestamp: s22Clock.now(),
        });
        const recovery1Id = inspectRecovery().activeFailureRecoveryId;
        assert(recovery1Id > 0, '17e1: Recovery #1 owns lock while stop pending');
        assertEqual(s22Bridge.pendingStopResolvers.length, 1, '17e2: Recovery #1 awaiting deferred stop');

        // Allow manual track's own stop to run immediately, leaving Recovery #1's stop deferred
        s22Bridge.holdStops = false;
        const manualStarted = await s22Engine.playItem(pManual);
        assertEqual(manualStarted, true, '17e3: manual playItem preempts Recovery #1');
        assertEqual(s22Engine.getState().currentTrack?.id, 's22_pm', '17e4: Manual track active');
        assertEqual(inspectRecovery().activeFailureRecoveryId, 0, '17e5: Recovery #1 lock cleared by manual playItem');
        assertEqual(inspectRecovery().handlingPlaybackFailure, false, '17e6: handlingPlaybackFailure cleared by manual playItem');
        assertEqual(s22Engine.getState().queue.length, 1, '17e7: B untouched in queue');

        // Trigger genuine error on ManualTrack -> starts Recovery #2 while B preparation is held pending
        s22Bridge.heldPlayTrackIds.add('s22_pb');
        s22Bridge.emitMusicState({
          trackId: 's22_pm',
          status: 'error',
          isPlaying: false,
          positionMs: 4_000,
          durationMs: 180_000,
          errorMessage: 'Manual track genuine failure',
          timestamp: s22Clock.now() + 10,
        });
        await s22Clock.flushMicrotasks();

        const recovery2Id = inspectRecovery().activeFailureRecoveryId;
        assert(recovery2Id > recovery1Id, '17e8: Recovery #2 acquired distinct newer recoveryId');
        assertEqual(inspectRecovery().handlingPlaybackFailure, true, '17e9: Recovery #2 active while B prepares');

        // Now resolve Recovery #1's stale deferred stop so Recovery #1's finally runs — must NOT clear Recovery #2!
        s22Bridge.resolveAllStops();
        await s22Clock.flushMicrotasks();
        assertEqual(inspectRecovery().activeFailureRecoveryId, recovery2Id, '17e10: Recovery #1 finally block does NOT clear Recovery #2 activeFailureRecoveryId');
        assertEqual(inspectRecovery().handlingPlaybackFailure, true, '17e11: Recovery #2 handlingPlaybackFailure remains true');

        // Call handleTrackEnded() while Recovery #2 is preparing B — must remain guarded
        await s22Engine.handleTrackEnded();
        assertEqual(s22Engine.getState().queue.length, 0, '17e12: queue popped B once for Recovery #2');
        assertEqual(s22Bridge.pendingPlayResolvers.has('s22_pb'), true, '17e13: B still waiting for Recovery #2 prepare completion');

        // Finish Recovery #2 cleanly
        s22Bridge.heldPlayTrackIds.delete('s22_pb');
        s22Bridge.pendingPlayResolvers.get('s22_pb')?.('playing');
        s22Bridge.pendingPlayResolvers.delete('s22_pb');
        await s22Clock.flushMicrotasks();

        assertEqual(s22Engine.getState().currentTrack?.id, 's22_pb', '17e14: Recovery #2 finishes cleanly on B');
        assertEqual(s22Engine.getState().playbackStatus, 'playing', '17e15: B playing');
        assertEqual(inspectRecovery().activeFailureRecoveryId, 0, '17e16: Recovery #2 releases lock cleanly upon completion');
        assertEqual(inspectRecovery().handlingPlaybackFailure, false, '17e17: handlingPlaybackFailure false after Recovery #2 finishes');
        assertEqual(
          s22Engine
            .getState()
            .recentAnnouncements.filter((msg) => msg.includes('Melanjutkan ke "Queued B"')).length,
          1,
          '17e18: Recovery #2 emits its fallback announcement cleanly'
        );
      } finally {
        s22Engine.destroy();
      }
    } finally {
      s22Clock.restore();
    }

    // =========================================================================
    // 18. Track A: Chat Command Decoupling (commandsAllowed vs sideEffectsAllowed / replay)
    // =========================================================================
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const urlStr = typeof input === 'string' ? input : input.toString();
      if (urlStr === 'https://api.audius.co') {
        return new Response(JSON.stringify({ data: ['https://discoveryprovider.audius.co'] }), { status: 200 });
      }
      if (urlStr.includes('discoveryprovider.audius.co/v1/tracks/search')) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: 'aud_cmd_1',
                title: 'Track Command Test',
                duration: 150,
                is_streamable: true,
                user: { name: 'Cmd Artist' },
                creative_commons: { license: 'CC BY 4.0', allow_commercial: true, allow_derivative: true },
              },
              {
                id: 'aud_cmd_2',
                title: 'Track Background Command',
                duration: 155,
                is_streamable: true,
                user: { name: 'Cmd Artist 2' },
                creative_commons: { license: 'CC0', allow_commercial: true, allow_derivative: true },
              },
            ],
          }),
          { status: 200 }
        );
      }
      return new Response('{}', { status: 404 });
    }) as typeof fetch;

    const cmdEngine = new SongRequestEngine(new MusicCatalogOrchestrator());
    try {
      MockHtmlAudio.playedUrls = [];
      cmdEngine.configureContext({
        operatingMode: 'MODE_A_TIKTOK_COMPANION',
        catalogContext: {
          enableAudiusCatalog: true,
          enableWikimediaCatalog: false,
          enableOpenCcCatalog: false,
          enableLocalAuthorizedCatalog: false,
        },
      });
      cmdEngine.updatePolicy({ userCooldownSec: 0 });
      const nowMs = Date.now();
      cmdEngine.handleLiveConnectionChange(true, nowMs - 5000, {
        roomId: 'room_cmd_1',
        username: 'host_cmd',
      });

      // 18a: native_executed (TTS/SFX handled natively, commandsAllowed=true, sideEffectsAllowed=false) STILL executes !sr
      streamEventBus.emit({
        id: 'cmd_native_exec_1',
        type: 'chat',
        username: 'viewer_native_exec',
        detail: '!sr Track Command Test',
        timestamp: nowMs,
        nativeDeliveryMode: 'native_executed',
        sideEffectsAllowed: false,
        commandsAllowed: true,
      });
      await new Promise((r) => setTimeout(r, 40));
      assertEqual(
        cmdEngine.getState().currentTrack?.providerTrackId,
        'aud_cmd_1',
        '18a: native_executed chat event with commandsAllowed=true executes !sr'
      );

      // 18b: background webview-not-interactive (displayOnly=true, sideEffectsAllowed=false, commandsAllowed=true) STILL queues !sr
      streamEventBus.emit({
        id: 'cmd_bg_live_2',
        type: 'chat',
        username: 'viewer_bg_live',
        detail: '!sr Track Background Command',
        timestamp: nowMs + 5,
        nativeDeliveryMode: 'live',
        displayOnly: true,
        sideEffectsAllowed: false,
        commandsAllowed: true,
      });
      await new Promise((r) => setTimeout(r, 40));
      assertEqual(cmdEngine.getState().queue.length, 1, '18b: background live event with commandsAllowed=true queues !sr');

      // 18c: !queue & !np execute when commandsAllowed=true even with sideEffectsAllowed=false
      streamEventBus.emit({
        id: 'cmd_queue_3',
        type: 'chat',
        username: 'viewer_info',
        detail: '!queue',
        timestamp: nowMs + 10,
        nativeDeliveryMode: 'native_executed',
        sideEffectsAllowed: false,
        commandsAllowed: true,
      });
      assert(
        cmdEngine.getState().recentAnnouncements.some((a) => a.includes('Antrean (')),
        '18c: !queue runs with commandsAllowed=true'
      );

      // 18d: replay event NEVER executes command even if detail starts with !sr
      const announcementsBeforeReplay = cmdEngine.getState().recentAnnouncements.length;
      streamEventBus.emit({
        id: 'cmd_replay_4',
        type: 'chat',
        username: 'viewer_replay',
        detail: '!queue',
        timestamp: nowMs + 15,
        nativeDeliveryMode: 'replay',
        displayOnly: true,
        sideEffectsAllowed: false,
        commandsAllowed: false,
      });
      assertEqual(
        cmdEngine.getState().recentAnnouncements.length,
        announcementsBeforeReplay,
        '18d: replay event blocked from executing !queue'
      );
    } finally {
      cmdEngine.destroy();
    }

    // =========================================================================
    // 19. Track A: End-to-End Mode A Background Command Delivery & Diagnostics
    // =========================================================================
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const urlStr = typeof input === 'string' ? input : input.toString();
      if (urlStr === 'https://api.audius.co') {
        return new Response(JSON.stringify({ data: ['https://discoveryprovider.audius.co'] }), { status: 200 });
      }
      if (urlStr.includes('discoveryprovider.audius.co/v1/tracks/search')) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: 'aud_bg_1',
                title: 'Foreground Song Alpha',
                duration: 140,
                is_streamable: true,
                user: { name: 'Studio CC' },
                creative_commons: 'BY',
              },
              {
                id: 'aud_bg_2',
                title: 'Background Song Beta',
                duration: 165,
                is_streamable: true,
                user: { name: 'Background CC' },
                creative_commons: 'BY-SA',
              },
              {
                id: 'aud_bg_3',
                title: 'Reconnect Song Gamma',
                duration: 170,
                is_streamable: true,
                user: { name: 'Reconnect CC' },
                creative_commons: 'CC0',
              },
            ],
          }),
          { status: 200 }
        );
      }
      return new Response('{}', { status: 404 });
    }) as typeof fetch;

    let nativeRawCb: ((payload: NativeTikTokRawEventPayload) => void) | null = null;
    const bgConnector = new TikTokLiveConnector({
      isSupported: () => true,
      connect: async () => ({ accepted: true }),
      disconnect: async () => ({ success: true }),
      getStatus: async () => null,
      onState: async () => ({ remove: async () => {} }),
      onEvent: async (cb) => {
        nativeRawCb = cb;
        return { remove: async () => { nativeRawCb = null; } };
      },
    });
    const bgEngine = new SongRequestEngine(new MusicCatalogOrchestrator());
    try {
      await bgConnector.ensureListenersAttached();
      bgConnector.clearCommandDiagnostics();
      bgEngine.clearCommandDiagnostics();
      MockHtmlAudio.playedUrls = [];

      bgEngine.configureContext({
        operatingMode: 'MODE_A_TIKTOK_COMPANION',
        connectedRoomId: 'room_bg_99',
        verifiedRoomOwner: {
          roomId: 'room_bg_99',
          ownerUserId: 'host_uid_99',
          verifiedByTransport: true,
        },
        catalogContext: {
          enableAudiusCatalog: true,
          enableWikimediaCatalog: false,
          enableOpenCcCatalog: false,
          enableLocalAuthorizedCatalog: false,
        },
      });
      bgEngine.updatePolicy({ userCooldownSec: 0 });
      const sessionStartMs = Date.now() - 120_000;
      bgEngine.handleLiveTransportStatus({
        state: 'connected_direct',
        roomStatus: 'live',
        roomId: 'room_bg_99',
        username: 'host_bg',
        timestampMs: sessionStartMs,
      });

      // 19a: Foreground live command via TikTokLiveConnector -> streamEventBus -> SongRequestEngine
      nativeRawCb!({
        method: 'WebcastChatMessage',
        msgId: 'fg_play_1',
        userId: 'viewer_1',
        username: 'fg_requester',
        content: '!play Foreground Song Alpha',
        createTime: Date.now() - 500,
        nativeSessionId: 901,
        nativeSequence: 1,
        nativeDeliveryMode: 'live',
        nativeSideEffectApplied: false,
        nativeReceivedAtMs: Date.now() - 100,
      });
      await new Promise((r) => setTimeout(r, 40));
      assertEqual(
        bgEngine.getState().currentTrack?.providerTrackId,
        'aud_bg_1',
        '19a: foreground !play via connector plays track'
      );

      // 19b: Background WebView throttled (>12s IPC delay & >60s event age) with native_executed still queues !sr
      const throttledTs = Date.now() - 90_000;
      nativeRawCb!({
        method: 'WebcastChatMessage',
        msgId: 'bg_sr_2',
        userId: 'viewer_2',
        username: 'bg_requester',
        content: '!sr Background Song Beta',
        createTime: throttledTs,
        nativeSessionId: 901,
        nativeSequence: 2,
        nativeDeliveryMode: 'native_executed',
        nativeSideEffectApplied: true,
        nativeReceivedAtMs: Date.now() - 45_000,
      });
      await new Promise((r) => setTimeout(r, 40));
      assertEqual(
        bgEngine.getState().queue.length,
        1,
        '19b: background throttled >12s/>60s native_executed !sr still executes and queues track'
      );
      assertEqual(
        bgEngine.getState().queue[0]?.providerTrackId,
        'aud_bg_2',
        '19b2: queued track matches Background Song Beta'
      );

      // 19c: Same-room transient interruption recovery does NOT advance watermark to drop pre-recovery same-session commands
      const beforeReconnectMsgTs = Date.now() - 15_000;
      bgEngine.handleLiveTransportStatus({
        state: 'reconnecting',
        roomId: 'room_bg_99',
        username: 'host_bg',
        timestampMs: Date.now() - 5000,
      });
      bgEngine.handleLiveTransportStatus({
        state: 'connected_direct',
        roomStatus: 'live',
        roomId: 'room_bg_99',
        username: 'host_bg',
        timestampMs: Date.now(),
      });
      nativeRawCb!({
        method: 'WebcastChatMessage',
        msgId: 'reconnect_songrequest_3',
        userId: 'viewer_3',
        username: 'reconn_viewer',
        content: '!songrequest Reconnect Song Gamma',
        createTime: beforeReconnectMsgTs,
        nativeSessionId: 901,
        nativeSequence: 3,
        nativeDeliveryMode: 'native_executed',
        nativeSideEffectApplied: true,
        nativeReceivedAtMs: Date.now() - 15_000,
      });
      await new Promise((r) => setTimeout(r, 40));
      assertEqual(
        bgEngine.getState().queue.length,
        2,
        '19c: same-room reconnect preserves original watermark so !songrequest is not dropped'
      );

      // 19d: Background !queue, !np, and host-verified !next / unauthorized !skip
      nativeRawCb!({
        method: 'WebcastChatMessage',
        msgId: 'spoof_next_4',
        userId: 'intruder_99',
        username: 'spoof_viewer',
        content: '!next',
        createTime: Date.now() - 500,
        nativeSessionId: 901,
        nativeSequence: 4,
        nativeDeliveryMode: 'native_executed',
        nativeSideEffectApplied: true,
        nativeReceivedAtMs: Date.now() - 20_000,
      });
      await new Promise((r) => setTimeout(r, 20));
      assertEqual(
        bgEngine.getState().currentTrack?.providerTrackId,
        'aud_bg_1',
        '19d1: unverified viewer !next is strictly blocked'
      );

      nativeRawCb!({
        method: 'WebcastChatMessage',
        msgId: 'host_next_5',
        userId: 'host_uid_99',
        username: 'host_bg',
        content: '!next',
        createTime: Date.now() - 500,
        nativeSessionId: 901,
        nativeSequence: 5,
        nativeDeliveryMode: 'native_executed',
        nativeSideEffectApplied: true,
        nativeReceivedAtMs: Date.now() - 20_000,
      });
      await new Promise((r) => setTimeout(r, 40));
      assertEqual(
        bgEngine.getState().currentTrack?.providerTrackId,
        'aud_bg_2',
        '19d2: host-verified !next in background advances to next queued song'
      );

      // 19e: Pre-session watermark & duplicate sequence blocked with exact diagnostics
      nativeRawCb!({
        method: 'WebcastChatMessage',
        msgId: 'pre_watermark_6',
        userId: 'viewer_old',
        username: 'old_viewer',
        content: '!play Reconnect Song Gamma',
        createTime: sessionStartMs - 10_000,
        nativeSessionId: 901,
        nativeSequence: 6,
        nativeDeliveryMode: 'live',
        nativeSideEffectApplied: false,
        nativeReceivedAtMs: Date.now() - 50,
      });
      nativeRawCb!({
        method: 'WebcastChatMessage',
        msgId: 'host_next_5',
        userId: 'host_uid_99',
        username: 'host_bg',
        content: '!next',
        createTime: Date.now() - 400,
        nativeSessionId: 901,
        nativeSequence: 5,
        nativeDeliveryMode: 'native_executed',
        nativeReceivedAtMs: Date.now() - 50,
      });
      await new Promise((r) => setTimeout(r, 20));

      const ttDiagnostics = bgConnector.getCommandDiagnostics();
      const srDiagnostics = bgEngine.getCommandDiagnostics();
      assert(
        ttDiagnostics.some(
          (d) =>
            d.nativeSequence === 2 &&
            d.staleIpcBacklog === true &&
            d.commandsAllowed === true &&
            d.lastSuccessfulStage === 'dispatched_to_bus' &&
            d.dispatchedToBusOnly === true
        ),
        '19e1: TikTokLiveConnector diagnostics captured background command with staleIpcBacklog, commandsAllowed=true, and bus-dispatch stage'
      );
      assert(
        ttDiagnostics.some(
          (d) =>
            d.nativeSequence === 5 &&
            d.outcome === 'dropped_duplicate_sequence' &&
            d.lastSuccessfulStage === 'dropped_before_bus' &&
            d.dispatchedToBusOnly === false
        ),
        '19e2: TikTokLiveConnector diagnostics captured duplicate sequence block at dropped_before_bus'
      );
      assert(
        srDiagnostics.some(
          (d) =>
            d.commandCategory === 'play' &&
            d.status === 'queued' &&
            d.lastSuccessfulStage === 'queued' &&
            d.resolvedProvider === 'audius'
        ),
        '19e3: SongRequestEngine diagnostics recorded !sr -> lastSuccessfulStage=queued on audius'
      );
      assert(
        srDiagnostics.some(
          (d) =>
            d.commandCategory === 'next' &&
            d.status === 'blocked' &&
            d.reason === 'unauthorized_host' &&
            d.lastSuccessfulStage === 'command_parsed'
        ),
        '19e4: SongRequestEngine diagnostics recorded unauthorized_host block at command_parsed'
      );
      assert(
        srDiagnostics.some(
          (d) =>
            d.commandCategory === 'next' &&
            d.status === 'completed' &&
            d.lastSuccessfulStage === 'playback_started' &&
            d.resolvedTrackTitle === 'Background Song Beta'
        ),
        '19e4b: verified host !next advances to playback_started stage cleanly'
      );
      assert(
        srDiagnostics.some(
          (d) =>
            d.status === 'blocked' &&
            d.reason === 'watermark' &&
            d.lastSuccessfulStage === 'received_on_bus'
        ),
        '19e5: SongRequestEngine diagnostics recorded pre-session watermark block at received_on_bus'
      );

      // 19f: When WebView was truly inactive/destroyed and native buffered event only reaches JS via replay,
      // replay isolation blocks execution and diagnostics NEVER claim command processing succeeded.
      const replayOnlyChat: NativeTikTokRawEventPayload = {
        method: 'WebcastChatMessage',
        msgId: 'dead_webview_replay_7',
        userId: 'viewer_replay_7',
        username: 'replay_viewer',
        content: '!play Foreground Song Alpha',
        createTime: Date.now() - 100,
        nativeSessionId: 901,
        nativeSequence: 7,
        nativeDeliveryMode: 'replay',
        nativeSideEffectApplied: false,
      };
      // Simulate replay payload routed cleanly via replay delivery without pretending live command execution
      streamEventBus.emit({
        id: 'dead_webview_replay_7_bus',
        type: 'chat',
        username: 'replay_viewer',
        detail: '!play Foreground Song Alpha',
        timestamp: Date.now() - 100,
        nativeDeliveryMode: 'replay',
        commandsAllowed: false,
        sideEffectsAllowed: false,
        displayOnly: true,
      });
      await new Promise((r) => setTimeout(r, 20));
      assertEqual(
        bgEngine.getCommandDiagnostics().some(
          (d) =>
            d.commandCategory === 'play' &&
            d.status === 'blocked' &&
            d.reason === 'replay' &&
            d.lastSuccessfulStage === 'received_on_bus'
        ),
        true,
        '19f1: dead-WebView replay command blocked at received_on_bus without claiming execution'
      );
      assertEqual(
        replayOnlyChat.nativeDeliveryMode,
        'replay',
        '19f2: replay payload remains explicitly marked replay'
      );

      // 19g: Live command whose query returns no tracks stops at policy_validated (never claims catalog_resolved)
      nativeRawCb!({
        method: 'WebcastChatMessage',
        msgId: 'missing_track_8',
        userId: 'viewer_miss_8',
        username: 'miss_viewer',
        content: '!play Lagu Tidak Ada XYZ 9999',
        createTime: Date.now(),
        nativeSessionId: 901,
        nativeSequence: 8,
        nativeDeliveryMode: 'live',
        nativeSideEffectApplied: false,
        nativeReceivedAtMs: Date.now(),
      });
      await new Promise((r) => setTimeout(r, 40));
      assertEqual(
        bgEngine.getCommandDiagnostics().some(
          (d) =>
            d.commandCategory === 'play' &&
            d.queryLength > 0 &&
            d.status === 'failed' &&
            d.reason === 'not_found' &&
            d.lastSuccessfulStage === 'policy_validated'
        ),
        true,
        '19g: unresolved live !play records failed/not_found with lastSuccessfulStage=policy_validated'
      );
    } finally {
      await bgConnector.destroy();
      bgEngine.destroy();
    }

    // =========================================================================
    // 20. Track B: Audius Official API v1 & OML Licensing Matrix + Rejection Categories
    // =========================================================================
    const omlClass = classifyAudiusCommercialCcLicense({ license: 'Open Music License' });
    assertEqual(omlClass.cleared, false, '20a: Audius OML is not auto-cleared for third-party TikTok LIVE rebroadcast');
    assertEqual(omlClass.requiresRightsReview, true, '20a2: OML sets requiresRightsReview=true');
    assertEqual(omlClass.classification, 'oml', '20b: OML classified explicitly as oml');
    assert(
      omlClass.reasonSummary.includes('Open Music License') &&
        omlClass.reasonSummary.includes('Listener') &&
        omlClass.reasonSummary.includes('Music Player') &&
        !omlClass.reasonSummary.toLowerCase().includes('personal/non-komersial'),
      '20c: OML explanation accurately distinguishes Listener vs Music Player rights and never claims personal/non-komersial'
    );

    const arrClass = classifyAudiusCommercialCcLicense({ license: 'All Rights Reserved', creative_commons: null });
    assertEqual(arrClass.cleared, false, '20d: All Rights Reserved rejected');
    assertEqual(arrClass.requiresRightsReview, false, '20d1: All Rights Reserved is hard rejection, not rights review');
    assertEqual(arrClass.classification, 'all_rights_reserved', '20d2: All Rights Reserved classified explicitly');

    const ccStringCc0 = classifyAudiusCommercialCcLicense({ creative_commons: 'CC0' });
    assertEqual(ccStringCc0.cleared, true, '20e0: Audius v1 string creative_commons="CC0" accepted');

    const ccStringBy = classifyAudiusCommercialCcLicense({ creative_commons: 'BY' });
    assertEqual(ccStringBy.cleared, true, '20e: Audius v1 string creative_commons="BY" accepted');
    assertEqual(ccStringBy.classification, 'cc_by', '20e2: string BY classified as cc_by');

    const ccStringBySa = classifyAudiusCommercialCcLicense({ creative_commons: 'BY-SA' });
    assertEqual(ccStringBySa.cleared, true, '20f: Audius v1 string creative_commons="BY-SA" accepted');

    const ccStringByNcSa = classifyAudiusCommercialCcLicense({ creative_commons: 'BY-NC-SA' });
    assertEqual(ccStringByNcSa.cleared, false, '20g: creative_commons="BY-NC-SA" rejected');
    assertEqual(ccStringByNcSa.classification, 'cc_nc', '20g2: BY-NC-SA classified as cc_nc');

    const ccStringByNd = classifyAudiusCommercialCcLicense({ license: 'CC BY-ND 4.0' });
    assertEqual(ccStringByNd.cleared, false, '20h: CC BY-ND rejected');
    assertEqual(ccStringByNd.classification, 'cc_nd', '20h2: CC BY-ND classified as cc_nd');

    const ccMissing = classifyAudiusCommercialCcLicense({});
    assertEqual(ccMissing.cleared, false, '20i: missing license metadata rejected');
    assertEqual(ccMissing.classification, 'missing_metadata', '20i2: missing metadata classified explicitly');

    assertEqual(hasNonEmptyStreamConditions({}), false, '20i3: empty object {} stream_conditions is NOT gated');
    assertEqual(hasNonEmptyStreamConditions([]), false, '20i4: empty array [] stream_conditions is NOT gated');
    assertEqual(
      hasNonEmptyStreamConditions({ usdc_purchase: { price: 100 } }),
      true,
      '20i5: non-empty object stream_conditions IS gated'
    );

    const audiusCheckAdapter = new AudiusCatalogAdapter();
    const emptyCondsCcTrack = audiusCheckAdapter.mapAudiusTrack(
      {
        id: 'aud_empty_conds_1',
        title: 'Open CC Track With Empty Conditions',
        duration: 185,
        is_streamable: true,
        is_delete: false,
        is_stream_gated: false,
        stream_conditions: {},
        access: { stream: true },
        creative_commons: 'BY',
        user: { name: 'Creator Open' },
      },
      'https://discoveryprovider.audius.co'
    );
    assertEqual(
      emptyCondsCcTrack?.playable,
      true,
      '20j0: stream_conditions={} with is_stream_gated=false and CC BY is NOT falsely blocked'
    );
    assertEqual(emptyCondsCcTrack?.status, 'playable', '20j0b: status is playable');

    const isStreamGatedFlagTrack = audiusCheckAdapter.mapAudiusTrack(
      {
        id: 'aud_gated_flag_only',
        title: 'Flag Gated Track',
        duration: 180,
        is_streamable: true,
        is_stream_gated: true,
        creative_commons: 'CC0',
        user: { name: 'Creator Gated' },
      },
      'https://discoveryprovider.audius.co'
    );
    assertEqual(isStreamGatedFlagTrack?.playable, false, '20j1a: is_stream_gated=true without access.stream=true rejected');
    assertEqual(isStreamGatedFlagTrack?.status, 'unavailable', '20j1b: is_stream_gated=true status unavailable');
    assertEqual(isStreamGatedFlagTrack?.rejectionCategory, 'stream_unavailable', '20j1c: rejectionCategory=stream_unavailable');

    const nonStreamTrack = audiusCheckAdapter.mapAudiusTrack(
      {
        id: 'aud_gated_1',
        title: 'Gated Track',
        duration: 180,
        is_streamable: true,
        stream_conditions: { usdc_purchase: { price: 100 } },
        access: { stream: false },
        creative_commons: 'CC0',
        user: { name: 'Creator' },
      },
      'https://discoveryprovider.audius.co'
    );
    assertEqual(nonStreamTrack?.playable, false, '20j: gated Audius track with access.stream=false not playable');
    assertEqual(nonStreamTrack?.status, 'unavailable', '20j2: gated Audius track marked unavailable');
    assertEqual(nonStreamTrack?.rejectionCategory, 'stream_unavailable', '20j3: gated track rejectionCategory=stream_unavailable');

    const deletedTrack = audiusCheckAdapter.mapAudiusTrack(
      {
        id: 'aud_deleted_1',
        title: 'Deleted CC Track',
        duration: 180,
        is_streamable: true,
        is_delete: true,
        creative_commons: 'CC0',
        user: { name: 'Creator' },
      },
      'https://discoveryprovider.audius.co'
    );
    assertEqual(deletedTrack?.playable, false, '20j4: is_delete=true track rejected');
    assertEqual(deletedTrack?.rejectionCategory, 'stream_unavailable', '20j4b: deleted track stream_unavailable');

    const incompleteStreamableTrack = audiusCheckAdapter.mapAudiusTrack(
      {
        id: 'aud_incomplete_1',
        title: 'Missing is_streamable Track',
        duration: 180,
        creative_commons: 'BY',
        user: { name: 'Creator' },
      },
      'https://discoveryprovider.audius.co'
    );
    assertEqual(
      incompleteStreamableTrack?.playable,
      false,
      '20j5: missing is_streamable (incomplete metadata) never auto-passes as safe'
    );
    assertEqual(incompleteStreamableTrack?.status, 'unavailable', '20j5b: incomplete is_streamable marked unavailable');

    const nonHttpsOriginTrack = audiusCheckAdapter.mapAudiusTrack(
      {
        id: 'aud_http_1',
        title: 'HTTP Only Discovery',
        duration: 180,
        is_streamable: true,
        creative_commons: 'BY',
        user: { name: 'Creator' },
      },
      'http://discoveryprovider.audius.co'
    );
    assertEqual(nonHttpsOriginTrack?.playable, false, '20j6: non-HTTPS discovery origin rejected');

    // Cross-provider fallback: Audius returns only OML track requiring rights review, Wikimedia returns playable CC BY-SA track -> plays Wikimedia!
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const urlStr = typeof input === 'string' ? input : input.toString();
      if (urlStr === 'https://api.audius.co') {
        return new Response(JSON.stringify({ data: ['https://discoveryprovider.audius.co'] }), { status: 200 });
      }
      if (urlStr.includes('discoveryprovider.audius.co/v1/tracks/search')) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: 'aud_oml_only',
                title: 'Sunrise Breeze',
                duration: 190,
                is_streamable: true,
                license: 'Open Music License (OML)',
                creative_commons: null,
                user: { name: 'OML Artist' },
              },
            ],
          }),
          { status: 200 }
        );
      }
      if (urlStr.includes('commons.wikimedia.org/w/api.php')) {
        return new Response(
          JSON.stringify({
            query: {
              pages: {
                '991': {
                  title: 'File:Sunrise_Breeze.ogg',
                  imageinfo: [
                    {
                      url: 'https://upload.wikimedia.org/wikipedia/commons/a/ab/Sunrise_Breeze.ogg',
                      descriptionurl: 'https://commons.wikimedia.org/wiki/File:Sunrise_Breeze.ogg',
                      mime: 'audio/ogg',
                      duration: 145,
                      extmetadata: {
                        ObjectName: { value: 'Sunrise Breeze' },
                        Artist: { value: 'Commons Composer' },
                        LicenseShortName: { value: 'CC BY-SA 4.0' },
                        LicenseUrl: { value: 'https://creativecommons.org/licenses/by-sa/4.0/' },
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

    const multiProvEngine = new SongRequestEngine(new MusicCatalogOrchestrator());
    try {
      MockHtmlAudio.playedUrls = [];
      multiProvEngine.configureContext({
        operatingMode: 'MODE_A_TIKTOK_COMPANION',
        catalogContext: {
          enableAudiusCatalog: true,
          enableWikimediaCatalog: true,
          enableOpenCcCatalog: false,
          enableLocalAuthorizedCatalog: false,
          verifyRemoteStreamAvailability: false,
        },
      });
      const fallbackPlay = await multiProvEngine.handlePlayCommand('viewer_multi', 'Sunrise Breeze', false);
      assertEqual(fallbackPlay.success, true, '20k: orchestrator falls through Audius OML track and plays Wikimedia CC BY-SA');
      assertEqual(fallbackPlay.item?.provider, 'wikimedia_commons', '20k2: winning playable track came from wikimedia_commons');

      // Now disable Wikimedia so only Audius OML remains -> fails cleanly with requires_rights_review category
      multiProvEngine.configureContext({
        catalogContext: {
          enableAudiusCatalog: true,
          enableWikimediaCatalog: false,
        },
      });
      const omlFail = await multiProvEngine.handlePlayCommand('viewer_oml', 'Sunrise Breeze', false);
      assertEqual(omlFail.success, false, '20l: Audius-only OML track requires rights review before external LIVE broadcast');
      assertEqual(omlFail.failureCategory, 'requires_rights_review', '20l2: failureCategory reports requires_rights_review');
      assertEqual(omlFail.item?.rejectionCategory, 'requires_rights_review', '20l2b: item rejectionCategory=requires_rights_review');
      assert(
        (omlFail.error || '').includes('Open Music License') &&
          !(omlFail.error || '').toLowerCase().includes('personal/non-komersial'),
        '20l3: OML message mentions Open Music License (OML) without misrepresenting it as personal/non-komersial'
      );
    } finally {
      multiProvEngine.destroy();
    }

    console.log(`songRequestComplete.test.ts: PASS (${assertions} assertions)`);
  } finally {
    globalThis.fetch = originalFetch;
    (globalThis as { Audio?: unknown }).Audio = originalAudio;
    MockHtmlAudio.failUrls.clear();
  }
}

await runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
