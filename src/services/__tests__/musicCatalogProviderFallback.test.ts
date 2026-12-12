// Focused tests: provider fallback and honest provider-error reporting (Mode A music catalog).
// Run via: bun run src/services/__tests__/musicCatalogProviderFallback.test.ts

import {
  AudiusCatalogAdapter,
  InternetArchiveMusicAdapter,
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

    // =====================================================================
    // 7. Internet Archive: search sukses (200), metadata HTTP 503 -> providerFailure
    // =====================================================================
    const ia = new InternetArchiveMusicAdapter();
    installFetchMock((url) => {
      if (url.includes('advancedsearch.php')) {
        return new Response(
          JSON.stringify({
            response: {
              docs: [
                {
                  identifier: 'ia_503_item',
                  title: 'Neon Archive Track',
                  creator: 'Open Artist',
                  licenseurl: 'https://creativecommons.org/publicdomain/zero/1.0/',
                },
              ],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/metadata/ia_503_item')) {
        return new Response('service unavailable', { status: 503 });
      }
      return new Response('{}', { status: 404 });
    });
    const ia503Summary = await orchestrator.searchCatalog('Neon Archive Track', {
      enableAudiusCatalog: false,
      enableOpenCcCatalog: true,
      enableWikimediaCatalog: false,
      enableLocalAuthorizedCatalog: false,
    } as any);
    assertEqual(ia503Summary.bestTrack, null, '7a: metadata 503 menghasilkan bestTrack null');
    assert(
      ia503Summary.providerFailures?.some(
        (f) => f.provider === 'internet_archive' && f.reason.includes('503'),
      ),
      '7b: metadata HTTP 503 tercatat sebagai providerFailure internet_archive',
    );
    assert(
      (ia503Summary.errorMessage || '').toLowerCase().includes('gagal dihubungi'),
      '7c: metadata HTTP 503 tidak disamarkan sebagai lagu tidak ditemukan',
    );

    // =====================================================================
    // 8. Internet Archive: search sukses (200), metadata network error -> providerFailure tersanitasi
    // =====================================================================
    installFetchMock((url) => {
      if (url.includes('advancedsearch.php')) {
        return new Response(
          JSON.stringify({
            response: {
              docs: [
                {
                  identifier: 'ia_neterr_item',
                  title: 'Neon Net Error',
                  creator: 'Open Artist',
                  licenseurl: 'https://creativecommons.org/publicdomain/zero/1.0/',
                },
              ],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/metadata/ia_neterr_item')) {
        throw new Error('socket hangup at https://archive.org/metadata/ia_neterr_item?token=secret123');
      }
      return new Response('{}', { status: 404 });
    });
    const iaNetSummary = await orchestrator.searchCatalog('Neon Net Error', {
      enableAudiusCatalog: false,
      enableOpenCcCatalog: true,
      enableWikimediaCatalog: false,
      enableLocalAuthorizedCatalog: false,
    } as any);
    assert(
      iaNetSummary.providerFailures?.some((f) => f.provider === 'internet_archive'),
      '8a: metadata network error tercatat sebagai providerFailure',
    );
    for (const f of iaNetSummary.providerFailures || []) {
      assert(!/https?:\/\//.test(f.reason), '8b: URL tidak bocor di reason metadata failure');
      assert(!f.reason.includes('secret123'), '8c: token tidak bocor di reason metadata failure');
    }

    // =====================================================================
    // 9. Internet Archive: sebagian metadata kandidat gagal, kandidat sehat tetap berhasil
    // =====================================================================
    installFetchMock((url) => {
      if (url.includes('advancedsearch.php')) {
        return new Response(
          JSON.stringify({
            response: {
              docs: [
                {
                  identifier: 'ia_partial_bad',
                  title: 'Neon Partial Song',
                  creator: 'Open Artist',
                  licenseurl: 'https://creativecommons.org/publicdomain/zero/1.0/',
                },
                {
                  identifier: 'ia_partial_ok',
                  title: 'Neon Partial Song',
                  creator: 'Open Artist',
                  licenseurl: 'https://creativecommons.org/publicdomain/zero/1.0/',
                },
              ],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/metadata/ia_partial_bad')) {
        return new Response('rate limit', { status: 429 });
      }
      if (url.includes('/metadata/ia_partial_ok')) {
        return new Response(
          JSON.stringify({
            metadata: {
              title: 'Neon Partial Song',
              creator: 'Open Artist',
              licenseurl: 'https://creativecommons.org/publicdomain/zero/1.0/',
            },
            files: [{ name: 'neon_partial.mp3', format: 'VBR MP3', length: '185' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 404 });
    });
    const partialTracks = await ia.search('Neon Partial Song', { enableOpenCcCatalog: true } as any);
    assertEqual(partialTracks.length, 1, '9a: kandidat sehat tetap kembali walau kandidat lain gagal');
    assertEqual(partialTracks[0]?.providerTrackId, 'ia_partial_ok', '9b: item sehat cocok');
    assertEqual(partialTracks[0]?.playable, true, '9c: item sehat tetap playable');

    // =====================================================================
    // 10. Internet Archive: semua kandidat metadata gagal (503 + 429) -> error layanan
    // =====================================================================
    installFetchMock((url) => {
      if (url.includes('advancedsearch.php')) {
        return new Response(
          JSON.stringify({
            response: {
              docs: [
                {
                  identifier: 'ia_fail_a',
                  title: 'Neon All Fail',
                  creator: 'Open Artist',
                  licenseurl: 'https://creativecommons.org/publicdomain/zero/1.0/',
                },
                {
                  identifier: 'ia_fail_b',
                  title: 'Neon All Fail',
                  creator: 'Open Artist',
                  licenseurl: 'https://creativecommons.org/publicdomain/zero/1.0/',
                },
              ],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/metadata/ia_fail_a')) {
        return new Response('down', { status: 503 });
      }
      if (url.includes('/metadata/ia_fail_b')) {
        return new Response('rate limited', { status: 429 });
      }
      return new Response('{}', { status: 404 });
    });
    let iaAllFailError: string | null = null;
    try {
      await ia.search('Neon All Fail', { enableOpenCcCatalog: true } as any);
    } catch (error) {
      iaAllFailError = error instanceof Error ? error.message : String(error);
    }
    assert(iaAllFailError !== null, '10a: semua kandidat metadata gagal melempar error layanan');

    // =====================================================================
    // 11. Penolakan lisensi / item tidak relevan / 404 BUKAN network failure
    // =====================================================================
    installFetchMock((url) => {
      if (url.includes('advancedsearch.php')) {
        return new Response(
          JSON.stringify({
            response: {
              docs: [
                {
                  identifier: 'ia_pdm_item',
                  title: 'Neon Policy Check',
                  creator: 'Public Artist',
                  licenseurl: 'https://creativecommons.org/publicdomain/mark/1.0/',
                },
                {
                  identifier: 'ia_unrelated_item',
                  title: 'Completely Other Audio',
                  creator: 'Someone Else',
                  licenseurl: 'https://creativecommons.org/publicdomain/zero/1.0/',
                },
              ],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/metadata/ia_pdm_item')) {
        return new Response(
          JSON.stringify({
            metadata: {
              title: 'Neon Policy Check',
              creator: 'Public Artist',
              licenseurl: 'https://creativecommons.org/publicdomain/mark/1.0/',
            },
            files: [{ name: 'policy.mp3', format: 'VBR MP3', length: '180' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/metadata/ia_unrelated_item')) {
        return new Response(
          JSON.stringify({
            metadata: {
              title: 'Completely Other Audio',
              creator: 'Someone Else',
              licenseurl: 'https://creativecommons.org/publicdomain/zero/1.0/',
            },
            files: [{ name: 'other.mp3', format: 'VBR MP3', length: '180' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 404 });
    });
    const policySummary = await orchestrator.searchCatalog('Neon Policy Check', {
      enableAudiusCatalog: false,
      enableOpenCcCatalog: true,
      enableWikimediaCatalog: false,
      enableLocalAuthorizedCatalog: false,
    } as any);
    assert(
      !policySummary.providerFailures || policySummary.providerFailures.length === 0,
      '11a: penolakan lisensi dan filter relevansi tidak mencatat providerFailures',
    );
    assertEqual(policySummary.bestPlayable, null, '11b: PDM 1.0 tetap tidak playable');
    assertEqual(policySummary.failureCategory, 'license_rejected', '11c: diklasifikasikan sebagai license_rejected');

    installFetchMock((url) => {
      if (url.includes('advancedsearch.php')) {
        return new Response(
          JSON.stringify({
            response: {
              docs: [
                {
                  identifier: 'ia_404_removed',
                  title: 'Neon Removed Item',
                  creator: 'Open Artist',
                  licenseurl: 'https://creativecommons.org/publicdomain/zero/1.0/',
                },
              ],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('not found', { status: 404 });
    });
    const removed404Summary = await orchestrator.searchCatalog('Neon Removed Item', {
      enableAudiusCatalog: false,
      enableOpenCcCatalog: true,
      enableWikimediaCatalog: false,
      enableLocalAuthorizedCatalog: false,
    } as any);
    assert(
      !removed404Summary.providerFailures || removed404Summary.providerFailures.length === 0,
      '11d: metadata HTTP 404 item tidak tersedia bukan providerFailure',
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
