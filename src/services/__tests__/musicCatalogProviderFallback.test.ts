// Focused tests: provider fallback and honest provider-error reporting (Mode A music catalog).
// Run via: bun run src/services/__tests__/musicCatalogProviderFallback.test.ts

import {
  AudiusCatalogAdapter,
  MusicCatalogOrchestrator,
  SpotifyDiscoveryAdapter,
  YouTubeDiscoveryAdapter,
} from '../musicCatalogProviders';

function assert(condition: unknown, message: string): void {
  if (!condition) throw new Error(`Assertion failed: ${message}`);
}

function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (actual !== expected) {
    throw new Error(`Assertion failed (${message}): expected=${String(expected)} actual=${String(actual)}`);
  }
}

const PLAYABLE_CC_TRACK = {
  id: 'aud_fallback_1',
  title: 'Neon Fallback Song',
  duration: 195,
  is_streamable: true,
  user: { name: 'Fallback CC' },
  creative_commons: { license: 'CC BY 4.0', allow_commercial: true, allow_derivative: true },
};

const UNRELATED_TRACK = {
  id: 'aud_unrelated_1',
  title: 'Completely Different Track',
  duration: 195,
  is_streamable: true,
  user: { name: 'Other CC' },
  creative_commons: { license: 'CC BY 4.0', allow_commercial: true, allow_derivative: true },
};

interface FetchCall {
  url: string;
}

function installFetchMock(handler: (url: string) => Response | Promise<Response>): FetchCall[] {
  const calls: FetchCall[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input.toString();
    calls.push({ url });
    return handler(url);
  }) as typeof fetch;
  return calls;
}

/** Host discovery mengembalikan dua host; hanya host kedua yang punya katalog relevan. */
function installTwoHostAudiusMock(firstHostBody: unknown): FetchCall[] {
  return installFetchMock((url) => {
    if (url === 'https://api.audius.co') {
      return new Response(JSON.stringify({ data: ['https://host-one.audius.test', 'https://host-two.audius.test'] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.startsWith('https://host-one.audius.test/v1/tracks/search')) {
      return new Response(JSON.stringify(firstHostBody), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.startsWith('https://host-two.audius.test/v1/tracks/search')) {
      return new Response(JSON.stringify({ data: [PLAYABLE_CC_TRACK] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response('{}', { status: 404 });
  });
}

async function runProviderFallbackTests(): Promise<void> {
  const originalFetch = globalThis.fetch;

  try {
    // =====================================================================
    // 1. HTTP 200 + data kosong dari host pertama TIDAK menghentikan fallback.
    // =====================================================================
    const emptyFirstHostCalls = installTwoHostAudiusMock({ data: [] });
    const audius = new AudiusCatalogAdapter();
    const emptyFirstHostResults = await audius.search('Neon Fallback Song', {
      enableAudiusCatalog: true,
    } as any);
    assertEqual(emptyFirstHostResults.length, 1, '1a: host kedua dipakai saat host pertama kosong');
    assertEqual(
      emptyFirstHostResults[0]?.providerTrackId,
      'aud_fallback_1',
      '1b: track berasal dari host fallback',
    );
    assert(
      emptyFirstHostCalls.some((call) => call.url.startsWith('https://host-two.audius.test')),
      '1c: host kedua benar-benar dipanggil',
    );

    // =====================================================================
    // 2. HTTP 200 dengan track tidak relevan juga tidak menghentikan fallback.
    // =====================================================================
    const unrelatedFirstHostCalls = installTwoHostAudiusMock({ data: [UNRELATED_TRACK] });
    const unrelatedResults = await audius.search('Neon Fallback Song', {
      enableAudiusCatalog: true,
    } as any);
    assertEqual(unrelatedResults.length, 1, '2a: hasil tidak relevan tidak dianggap final');
    assertEqual(unrelatedResults[0]?.providerTrackId, 'aud_fallback_1', '2b: fallback tetap menemukan track');
    assert(
      unrelatedFirstHostCalls.some((call) => call.url.startsWith('https://host-two.audius.test')),
      '2c: host kedua dipanggil setelah filter relevansi kosong',
    );

    // =====================================================================
    // 3. Error provider tidak disamarkan menjadi "lagu tidak ditemukan".
    // =====================================================================
    installFetchMock(() => {
      throw new Error('network unreachable');
    });
    const orchestrator = new MusicCatalogOrchestrator();
    const failureSummary = await orchestrator.searchCatalog('Neon Fallback Song', {
      enableAudiusCatalog: true,
      enableWikimediaCatalog: false,
      enableOpenCcCatalog: false,
      enableLocalAuthorizedCatalog: false,
    } as any);
    assertEqual(failureSummary.bestTrack, null, '3a: tidak ada track saat semua provider gagal');
    assert(
      Array.isArray(failureSummary.providerFailures) && failureSummary.providerFailures.length > 0,
      '3b: kegagalan provider dicatat terpisah dari hasil kosong',
    );
    assert(
      failureSummary.providerFailures?.some((failure) => failure.provider === 'audius'),
      '3c: provider audius tercatat gagal',
    );
    const failureMessage = failureSummary.errorMessage || '';
    assert(
      failureMessage.toLowerCase().includes('gagal dihubungi'),
      '3d: pesan error menyebut provider gagal dihubungi',
    );
    assert(
      !failureMessage.includes('network unreachable') || failureMessage.includes('[url]') === false,
      '3e: pesan error provider tidak membocorkan detail mentah transport',
    );
    for (const failure of failureSummary.providerFailures || []) {
      assert(!/https?:\/\//.test(failure.reason), '3f: alasan provider tidak memuat URL');
      assert(!/api[_-]?key=|token=|secret=/i.test(failure.reason), '3g: alasan provider tidak memuat kredensial');
    }

    // =====================================================================
    // 4. Kegagalan API YouTube Music tidak lagi menjadi hasil kosong.
    // =====================================================================
    installFetchMock(() => new Response('{"error":"quota"}', { status: 500 }));
    const youtube = new YouTubeDiscoveryAdapter();
    let youtubeError: string | null = null;
    try {
      await youtube.search('Neon Fallback Song', { youtubeApiKey: 'test-key' } as any);
    } catch (error) {
      youtubeError = error instanceof Error ? error.message : String(error);
    }
    assert(youtubeError !== null, '4a: kegagalan discovery YouTube dilaporkan, bukan hasil kosong');
    assert(
      (youtubeError || '').includes('Discovery YouTube gagal'),
      '4b: pesan kegagalan YouTube eksplisit',
    );

    // =====================================================================
    // 5. Kegagalan API Spotify (401) tidak lagi menjadi hasil kosong.
    // =====================================================================
    installFetchMock(() => new Response('{"error":"invalid_token"}', { status: 401 }));
    const spotify = new SpotifyDiscoveryAdapter();
    let spotifyError: string | null = null;
    try {
      await spotify.search('Neon Fallback Song', { spotifyAccessToken: 'expired-token' } as any);
    } catch (error) {
      spotifyError = error instanceof Error ? error.message : String(error);
    }
    assert(spotifyError !== null, '5a: kegagalan discovery Spotify dilaporkan');
    assert((spotifyError || '').includes('Discovery Spotify gagal'), '5b: pesan kegagalan Spotify eksplisit');
    assert(!(spotifyError || '').includes('expired-token'), '5c: token Spotify tidak bocor di pesan error');

    // =====================================================================
    // 6. Orchestrator mencatat kegagalan discovery dan tetap mengembalikan hasil playable.
    // =====================================================================
    installFetchMock((url) => {
      if (url === 'https://api.audius.co') {
        return new Response(JSON.stringify({ data: ['https://host-one.audius.test'] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.startsWith('https://host-one.audius.test/v1/tracks/search')) {
        return new Response(JSON.stringify({ data: [PLAYABLE_CC_TRACK] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.startsWith('https://www.googleapis.com/youtube/v3/search')) {
        return new Response('{"error":"quota"}', { status: 500 });
      }
      throw new Error('unexpected provider call');
    });
    const mixedSummary = await orchestrator.searchCatalog('Neon Fallback Song', {
      enableAudiusCatalog: true,
      enableWikimediaCatalog: false,
      enableOpenCcCatalog: false,
      enableLocalAuthorizedCatalog: false,
      youtubeApiKey: 'test-key',
    } as any);
    assert(mixedSummary.bestPlayable !== null, '6a: provider playable yang berhasil tetap dipakai');
    assert(
      mixedSummary.providerFailures?.some((failure) => failure.provider === 'youtube_music'),
      '6b: kegagalan discovery YouTube tercatat walau playback tetap berhasil',
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
}

await runProviderFallbackTests()
  .then(() => {
    console.log('musicCatalogProviderFallback: all assertions passed');
  })
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
