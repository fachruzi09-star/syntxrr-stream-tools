// Comprehensive regression tests for SYNTXRR STREAM P0/P1/P2 fixes:
// - P0: Spotify OAuth Authorization Code + PKCE, token exchange, refresh, callback routing & expiry
// - P1: QR Code generator (ISO 18004 Byte mode), Stream Deck LAN remote pairing/command/ACK/revocation & allowlist
// - P1: StorageService local audio Blob round-trip, reload persistence, single/full/orphan delete, corruption & quota errors
// - P2: Alert History bus -> dedup -> storage reload, Studio Group/Supergroup rename persistence, HUD Prev & local playlist stepping
//
// Run via: bun run src/services/__tests__/remainingFunctionality.test.ts

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { AlertEvent, LocalAudioTrackMeta, StudioElement, StudioPreset } from '../../types';
import { appendAlertHistory } from '../alertHistory';
import { streamEventBus } from '../eventBus';
import { buildMusicModel } from '../hudController';
import { stepLocalPlaylistTrack } from '../musicTransportHelper';
import { applyPresetGroupStateToElements, normalizeStudioPreset } from '../presetModel';
import { generateQrCode } from '../qrCode';
import {
  SPOTIFY_AUTHORIZE_ENDPOINT,
  SPOTIFY_TOKEN_ENDPOINT,
  SpotifyService,
  clearPendingSpotifyPkceSession,
  completeSpotifyPkceCallback,
  ensureValidSpotifySession,
  generateSpotifyCodeChallenge,
  generateSpotifyPkceVerifier,
  getPendingSpotifyPkceSession,
  isSpotifyTokenActive,
  parseSpotifyOAuthCallbackUrl,
  refreshSpotifyAccessToken,
  exchangeSpotifyAuthorizationCode,
} from '../spotifyService';
import { StorageService } from '../storage';
import {
  DEFAULT_DECK_BUTTONS,
  DEFAULT_DECK_PAGES,
  isDeckCommandSupportedOnHost,
  resolveAdjacentPresetId,
  streamDeckService,
} from '../streamDeckService';

let assertionCount = 0;

function assert(condition: unknown, message: string): void {
  assertionCount += 1;
  if (!condition) {
    throw new Error(`Assertion failed: ${message}`);
  }
}

function assertEqual<T>(actual: T, expected: T, message: string): void {
  assertionCount += 1;
  if (actual !== expected) {
    throw new Error(
      `Assertion failed (${message}): expected=${String(expected)} actual=${String(actual)}`,
    );
  }
}

// ============================================================
// In-Memory Stateful IndexedDB Shim (supports Blob bytes, getAllKeys, delete, cursors & quota injection)
// ============================================================
function createStatefulIndexedDB() {
  const storeMap = new Map<string, unknown>();
  let failPutWithQuota = false;
  let failReads = false;

  const makeFactory = () => ({
    open: (_name: string, _version?: number) => {
      const openReq: Record<string, any> = {
        result: null,
        error: null,
        onupgradeneeded: null,
        onsuccess: null,
        onerror: null,
      };

      queueMicrotask(() => {
        const db: Record<string, any> = {
          objectStoreNames: {
            contains: (storeName: string) => storeName === 'store',
          },
          createObjectStore: (_storeName: string) => ({}),
          close: () => {},
          transaction: (_storeName: string, _mode: string) => {
            const tx: Record<string, any> = {
              error: null,
              oncomplete: null,
              onerror: null,
              onabort: null,
            };
            let pending = 0;
            let failed = false;

            const scheduleCheckComplete = () => {
              queueMicrotask(() => {
                if (!failed && pending === 0) {
                  tx.oncomplete?.({ target: tx });
                }
              });
            };

            const finishReqSuccess = (req: Record<string, any>, value: unknown) => {
              req.result = value;
              queueMicrotask(() => {
                req.onsuccess?.({ target: req });
                pending -= 1;
                if (!failed && pending === 0) {
                  scheduleCheckComplete();
                }
              });
            };

            const finishReqError = (req: Record<string, any>, error: Error) => {
              failed = true;
              req.error = error;
              tx.error = error;
              queueMicrotask(() => {
                req.onerror?.({ target: req });
                pending -= 1;
                if (error.name === 'QuotaExceededError') {
                  tx.onabort?.({ target: tx });
                } else {
                  tx.onerror?.({ target: tx });
                }
              });
            };

            const store = {
              get: (key: string) => {
                pending += 1;
                const req: Record<string, any> = { result: undefined, error: null, onsuccess: null, onerror: null };
                if (failReads) {
                  finishReqError(req, new Error('Simulated IDB read error'));
                } else {
                  finishReqSuccess(req, storeMap.get(String(key)));
                }
                return req;
              },
              put: (value: unknown, key: string) => {
                pending += 1;
                const req: Record<string, any> = { result: key, error: null, onsuccess: null, onerror: null };
                if (failPutWithQuota) {
                  const err = new Error('QuotaExceededError: storage limit reached');
                  err.name = 'QuotaExceededError';
                  finishReqError(req, err);
                } else {
                  storeMap.set(String(key), value);
                  finishReqSuccess(req, key);
                }
                return req;
              },
              delete: (key: string) => {
                pending += 1;
                const req: Record<string, any> = { result: undefined, error: null, onsuccess: null, onerror: null };
                storeMap.delete(String(key));
                finishReqSuccess(req, undefined);
                return req;
              },
              getAllKeys: () => {
                pending += 1;
                const req: Record<string, any> = { result: [], error: null, onsuccess: null, onerror: null };
                finishReqSuccess(req, Array.from(storeMap.keys()));
                return req;
              },
            };

            return {
              ...tx,
              set oncomplete(fn: ((e: unknown) => void) | null) {
                tx.oncomplete = fn;
              },
              get oncomplete() {
                return tx.oncomplete;
              },
              set onerror(fn: ((e: unknown) => void) | null) {
                tx.onerror = fn;
              },
              get onerror() {
                return tx.onerror;
              },
              set onabort(fn: ((e: unknown) => void) | null) {
                tx.onabort = fn;
              },
              get onabort() {
                return tx.onabort;
              },
              objectStore: () => store,
            };
          },
        };

        openReq.result = db;
        openReq.onupgradeneeded?.({ target: openReq });
        openReq.onsuccess?.({ target: openReq });
      });

      return openReq;
    },
  });

  return {
    factory: makeFactory(),
    rawMap: storeMap,
    setQuotaFailure: (flag: boolean) => {
      failPutWithQuota = flag;
    },
    setReadFailure: (flag: boolean) => {
      failReads = flag;
    },
  };
}

// ============================================================
// P0: Spotify OAuth Authorization Code + PKCE Tests
// ============================================================
async function testSpotifyOAuthPkce(): Promise<void> {
  clearPendingSpotifyPkceSession();

  // 1. Code verifier charset & bounds (RFC 7636)
  const verifier = generateSpotifyPkceVerifier(64);
  assertEqual(verifier.length, 64, 'PKCE verifier default length should be 64');
  assert(/^[A-Za-z0-9\-._~]{43,128}$/.test(verifier), 'PKCE verifier uses RFC 7636 unreserved chars');

  const verifierMin = generateSpotifyPkceVerifier(10);
  assertEqual(verifierMin.length, 43, 'PKCE verifier clamps minimum length to 43');
  const verifierMax = generateSpotifyPkceVerifier(500);
  assertEqual(verifierMax.length, 128, 'PKCE verifier clamps maximum length to 128');

  // 2. S256 challenge exact digest
  const challenge = await generateSpotifyCodeChallenge(verifier);
  const expectedDigest = createHash('sha256')
    .update(verifier)
    .digest('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
  assertEqual(challenge, expectedDigest, 'S256 challenge matches RFC 7636 SHA-256 base64url digest');

  // 3. Authorization request uses response_type=code, S256, CSRF state, zero client_secret & zero implicit token
  const authReq = await SpotifyService.createAuthorizationRequest({
    clientId: 'spotify_client_pkce_01',
    redirectUri: 'https://syntxrr.app/auth/callback',
    state: 'sp_pkce_state_001',
    nowMs: 1_750_000_000_000,
  });
  const parsedUrl = new URL(authReq.authUrl);
  assertEqual(`${parsedUrl.origin}${parsedUrl.pathname}`, SPOTIFY_AUTHORIZE_ENDPOINT, 'Spotify authorize endpoint');
  assertEqual(parsedUrl.searchParams.get('client_id'), 'spotify_client_pkce_01', 'client_id set');
  assertEqual(parsedUrl.searchParams.get('response_type'), 'code', 'PKCE uses response_type=code (never token)');
  assertEqual(parsedUrl.searchParams.get('code_challenge_method'), 'S256', 'code_challenge_method is S256');
  assertEqual(parsedUrl.searchParams.get('code_challenge'), authReq.codeChallenge, 'code_challenge matches generated challenge');
  assertEqual(parsedUrl.searchParams.get('state'), 'sp_pkce_state_001', 'CSRF state attached');
  assert(!parsedUrl.searchParams.has('client_secret'), 'authorize URL never contains client_secret');
  assert(getPendingSpotifyPkceSession()?.codeVerifier === authReq.codeVerifier, 'pending PKCE session persisted');

  // 4. Callback URL parser: valid, CSRF mismatch, access_denied, missing_code, oauth_error, invalid_url
  const validCb = parseSpotifyOAuthCallbackUrl(
    'https://syntxrr.app/auth/callback?code=AQD_auth_code_999&state=sp_pkce_state_001',
    'sp_pkce_state_001',
  );
  assert(validCb.success === true, 'valid PKCE callback parses code & state');
  if (validCb.success) {
    assertEqual(validCb.code, 'AQD_auth_code_999', 'extracted authorization code');
    assertEqual(validCb.state, 'sp_pkce_state_001', 'extracted state');
  }

  const mismatchCb = parseSpotifyOAuthCallbackUrl(
    'https://syntxrr.app/auth/callback?code=AQD_auth_code_999&state=wrong_state',
    'sp_pkce_state_001',
  );
  assert(mismatchCb.success === false && mismatchCb.errorCode === 'state_mismatch', 'state mismatch rejected');

  const deniedCb = parseSpotifyOAuthCallbackUrl(
    'https://syntxrr.app/auth/callback?error=access_denied&state=sp_pkce_state_001',
    'sp_pkce_state_001',
  );
  assert(deniedCb.success === false && deniedCb.errorCode === 'access_denied', 'access_denied classified');

  const missingCodeCb = parseSpotifyOAuthCallbackUrl(
    'https://syntxrr.app/auth/callback?state=sp_pkce_state_001',
    'sp_pkce_state_001',
  );
  assert(missingCodeCb.success === false && missingCodeCb.errorCode === 'missing_code', 'missing code rejected');

  const invalidUrlCb = parseSpotifyOAuthCallbackUrl('not-a-valid-callback-url', 'sp_pkce_state_001');
  assert(invalidUrlCb.success === false && invalidUrlCb.errorCode === 'invalid_url', 'invalid URL rejected');

  // 5. Authorization code -> access_token + refresh_token exchange (no client_secret!)
  let capturedExchangeBody = '';
  let capturedExchangeUrl = '';
  const mockExchangeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    capturedExchangeUrl = String(input);
    capturedExchangeBody = String(init?.body || '');
    return new Response(
      JSON.stringify({
        access_token: 'BQD_pkce_access_token_12345',
        refresh_token: 'AQC_pkce_refresh_token_67890',
        expires_in: 3600,
        token_type: 'Bearer',
        scope: 'user-read-private playlist-read-private',
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  }) as unknown as typeof fetch;

  const exchangeRes = await exchangeSpotifyAuthorizationCode({
    code: 'AQD_auth_code_999',
    clientId: 'spotify_client_pkce_01',
    redirectUri: 'https://syntxrr.app/auth/callback',
    codeVerifier: authReq.codeVerifier,
    fetchFn: mockExchangeFetch,
    nowMs: 1_750_000_000_000,
  });
  assertEqual(capturedExchangeUrl, SPOTIFY_TOKEN_ENDPOINT, 'token exchange hits Spotify token endpoint');
  const bodyParams = new URLSearchParams(capturedExchangeBody);
  assertEqual(bodyParams.get('grant_type'), 'authorization_code', 'grant_type is authorization_code');
  assertEqual(bodyParams.get('code_verifier'), authReq.codeVerifier, 'code_verifier sent in token exchange');
  assert(!bodyParams.has('client_secret'), 'token exchange NEVER sends client_secret');
  assert(exchangeRes.success === true, 'token exchange succeeded');
  if (exchangeRes.success) {
    assertEqual(exchangeRes.accessToken, 'BQD_pkce_access_token_12345', 'received access token');
    assertEqual(exchangeRes.refreshToken, 'AQC_pkce_refresh_token_67890', 'received refresh token');
    assertEqual(exchangeRes.expiresAtMs, 1_750_003_600_000, 'computed expiresAtMs');
  }

  // Expired/used code -> expired_or_invalid_code + requiresReauth
  const expiredCodeRes = await exchangeSpotifyAuthorizationCode({
    code: 'AQD_reused_code',
    clientId: 'spotify_client_pkce_01',
    redirectUri: 'https://syntxrr.app/auth/callback',
    codeVerifier: authReq.codeVerifier,
    fetchFn: (async () =>
      new Response(JSON.stringify({ error: 'invalid_grant', error_description: 'Authorization code expired' }), {
        status: 400,
      })) as unknown as typeof fetch,
  });
  assert(
    expiredCodeRes.success === false &&
      expiredCodeRes.errorCode === 'expired_or_invalid_code' &&
      expiredCodeRes.requiresReauth === true,
    'invalid_grant code classified as expired_or_invalid_code + requiresReauth',
  );

  // 6. Refresh token flow (preserves original refresh_token if Spotify doesn't rotate, rotates when present)
  const refreshPreserved = await refreshSpotifyAccessToken({
    clientId: 'spotify_client_pkce_01',
    refreshToken: 'AQC_existing_refresh',
    nowMs: 1_750_005_000_000,
    fetchFn: (async () =>
      new Response(JSON.stringify({ access_token: 'BQD_refreshed_token_222', expires_in: 1800 }), {
        status: 200,
      })) as unknown as typeof fetch,
  });
  assert(refreshPreserved.success === true, 'refresh flow succeeded without rotated refresh_token');
  if (refreshPreserved.success) {
    assertEqual(refreshPreserved.accessToken, 'BQD_refreshed_token_222', 'refreshed access token returned');
    assertEqual(refreshPreserved.refreshToken, 'AQC_existing_refresh', 'existing refresh token preserved when omitted');
    assertEqual(refreshPreserved.expiresAtMs, 1_750_006_800_000, 'refreshed expiry computed');
  }

  const refreshRevoked = await refreshSpotifyAccessToken({
    clientId: 'spotify_client_pkce_01',
    refreshToken: 'AQC_revoked_refresh',
    fetchFn: (async () =>
      new Response(JSON.stringify({ error: 'invalid_grant', error_description: 'Refresh token revoked' }), {
        status: 400,
      })) as unknown as typeof fetch,
  });
  assert(
    refreshRevoked.success === false &&
      refreshRevoked.errorCode === 'reauth_required' &&
      refreshRevoked.requiresReauth === true,
    'revoked refresh token requests reauth_required',
  );

  // 7. End-to-end completeSpotifyPkceCallback + expired session + missing session + consume once
  const completionOk = await completeSpotifyPkceCallback({
    callbackUrl: 'https://syntxrr.app/auth/callback?code=AQD_cb_ok&state=sp_pkce_state_001',
    fetchFn: mockExchangeFetch,
    nowMs: 1_750_000_010_000,
  });
  assert(completionOk.success === true, 'completeSpotifyPkceCallback succeeded with pending session');
  assertEqual(getPendingSpotifyPkceSession(), null, 'pending PKCE session consumed after callback');

  const completionMissing = await completeSpotifyPkceCallback({
    callbackUrl: 'https://syntxrr.app/auth/callback?code=AQD_cb_ok&state=sp_pkce_state_001',
    fetchFn: mockExchangeFetch,
  });
  assert(
    completionMissing.success === false && completionMissing.errorCode === 'missing_session',
    'replaying callback without pending session fails cleanly',
  );

  const expiredSessionRes = await completeSpotifyPkceCallback({
    callbackUrl: 'https://syntxrr.app/auth/callback?code=AQD_cb_ok&state=sp_old',
    pendingSession: {
      state: 'sp_old',
      codeVerifier: verifier,
      clientId: 'spotify_client_pkce_01',
      redirectUri: 'https://syntxrr.app/auth/callback',
      createdAt: 1_750_000_000_000,
    },
    nowMs: 1_750_000_000_000 + 20 * 60 * 1000,
  });
  assert(
    expiredSessionRes.success === false && expiredSessionRes.errorCode === 'expired_session',
    'expired PKCE pending session rejected',
  );

  // 8. ensureValidSpotifySession & isSpotifyTokenActive buffer checks
  const now = 1_750_000_000_000;
  assertEqual(isSpotifyTokenActive('', undefined, now), false, 'empty token inactive');
  assertEqual(isSpotifyTokenActive('BQD_valid_spotify_token_12345', now + 60_000, now), true, 'valid token active');
  assertEqual(isSpotifyTokenActive('BQD_valid_spotify_token_12345', now + 10_000, now), false, 'token inside 15s buffer treated expired');

  const ensuredRefreshed = await ensureValidSpotifySession({
    clientId: 'spotify_client_pkce_01',
    accessToken: 'BQD_expired_access_12345',
    refreshToken: 'AQC_valid_refresh',
    tokenExpiry: now - 1000,
    nowMs: now,
    fetchFn: (async () =>
      new Response(JSON.stringify({ access_token: 'BQD_auto_refreshed_12345', expires_in: 3600 }), {
        status: 200,
      })) as unknown as typeof fetch,
  });
  assertEqual(ensuredRefreshed.status, 'refreshed', 'ensureValidSpotifySession refreshes expired token automatically');

  const ensuredReauth = await ensureValidSpotifySession({
    clientId: 'spotify_client_pkce_01',
    accessToken: 'BQD_expired_access_12345',
    refreshToken: '',
    tokenExpiry: now - 1000,
    nowMs: now,
  });
  assertEqual(ensuredReauth.status, 'reauth_required', 'expired session without refresh token requests reauth');

  // 9. Static OAuth callback HTML routes both Spotify PKCE & TikTok OAuth
  const htmlPath = resolve(process.cwd(), 'public/auth/callback/index.html');
  assert(existsSync(htmlPath), 'public/auth/callback/index.html must exist');
  const html = readFileSync(htmlPath, 'utf8');
  assert(html.includes('SPOTIFY_OAUTH_CALLBACK'), 'callback HTML routes SPOTIFY_OAUTH_CALLBACK');
  assert(html.includes('TIKTOK_OAUTH_CALLBACK'), 'callback HTML routes TIKTOK_OAUTH_CALLBACK');
  assert(html.includes("stateParam.indexOf('sp_') === 0"), 'callback HTML checks sp_ prefix');
  assert(html.includes('window.opener.postMessage'), 'callback HTML forwards callback to opener');

  // Execute callback script against simulated Spotify PKCE and TikTok OAuth URLs
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert(Boolean(scriptMatch?.[1]), 'callback HTML contains executable inline script');
  const scriptBody = scriptMatch![1];

  const runCallbackHtml = (testUrl: string) => {
    const parsedCb = new URL(testUrl);
    const posted: Array<{ payload: any; origin: string }> = [];
    const replaced: string[] = [];
    const fakeWindow = {
      location: {
        href: parsedCb.href,
        hash: parsedCb.hash,
        search: parsedCb.search,
        origin: parsedCb.origin,
        replace: (target: string) => replaced.push(target),
      },
      opener: {
        closed: false,
        postMessage: (payload: unknown, origin: string) => {
          posted.push({ payload, origin });
        },
      },
      setTimeout: () => 0,
      close: () => {},
    };
    const fakeDoc = {
      getElementById: () => ({ textContent: '', setAttribute: () => {} }),
    };
    const fn = new Function('window', 'document', scriptBody);
    fn(fakeWindow, fakeDoc);
    return { posted, replaced };
  };

  const spotifyCallbackRun = runCallbackHtml('https://syntxrr.app/auth/callback?code=sp_code_1&state=sp_test_123');
  assertEqual(
    spotifyCallbackRun.posted[0]?.payload?.type,
    'SPOTIFY_OAUTH_CALLBACK',
    'callback HTML dispatches SPOTIFY_OAUTH_CALLBACK for state=sp_...',
  );

  const tiktokCallbackRun = runCallbackHtml('https://syntxrr.app/auth/callback?code=tt_code_1&state=tt_test_456');
  assertEqual(
    tiktokCallbackRun.posted[0]?.payload?.type,
    'TIKTOK_OAUTH_CALLBACK',
    'callback HTML dispatches TIKTOK_OAUTH_CALLBACK for TikTok OAuth callback',
  );

  // Ensure spotifyService source itself never regresses to Implicit Grant or client_secret
  const spotifyServiceSrc = readFileSync(resolve(process.cwd(), 'src/services/spotifyService.ts'), 'utf8');
  assert(!spotifyServiceSrc.includes("response_type: 'token'"), 'spotifyService must not use obsolete implicit token flow');
  assert(
    !/['"]client_secret['"]|\bclient_secret\s*:/.test(spotifyServiceSrc),
    'spotifyService must not embed client_secret parameters',
  );
}

// ============================================================
// P1: QR Code & Stream Deck LAN Transport + Allowlist + ACK Tests
// ============================================================
async function testQrAndStreamDeckLan(): Promise<void> {
  // 1. ISO 18004 Byte-mode QR code verification
  const qr = generateQrCode('http://192.168.1.42:38420');
  assert(qr.version >= 1 && qr.version <= 6, 'QR version within supported V1..V6 bounds');
  assertEqual(qr.size, 21 + 4 * (qr.version - 1), 'QR matrix dimension matches ISO version formula');
  assertEqual(qr.modules.length, qr.size, 'QR row count matches size');
  // Top-left 7x7 finder outer border check & alignment center
  assertEqual(qr.modules[0][0], true, 'QR top-left finder outer corner is dark');
  assertEqual(qr.modules[1][1], false, 'QR top-left finder inner ring is light');
  assertEqual(qr.modules[3][3], true, 'QR top-left finder center is dark');
  assertEqual(qr.modules[0][qr.size - 1], true, 'QR top-right finder outer corner is dark');
  assertEqual(qr.modules[qr.size - 1][0], true, 'QR bottom-left finder outer corner is dark');
  assertEqual(qr.modules[4 * qr.version + 9][8], true, 'QR mandatory dark module set at (4*v+9, 8)');
  assert(qr.svg.includes('<svg') && qr.svg.includes('<rect'), 'QR generates valid SVG output');

  let oversizedThrew = false;
  try {
    generateQrCode('A'.repeat(200));
  } catch {
    oversizedThrew = true;
  }
  assert(oversizedThrew, 'QR generator rejects oversized payload cleanly');

  // 2. Host capabilities & command allowlist
  const buttonById = new Map(DEFAULT_DECK_BUTTONS.map((b) => [b.id, b]));
  assert(buttonById.has('btn_sc_prev'), 'btn_sc_prev exists in DEFAULT_DECK_BUTTONS');
  assert(buttonById.has('btn_sc_next'), 'btn_sc_next exists in DEFAULT_DECK_BUTTONS');
  for (const page of DEFAULT_DECK_PAGES) {
    assert(page.buttonIds.length > 0, `page ${page.id} has buttons`);
    for (const btnId of page.buttonIds) {
      const btn = buttonById.get(btnId);
      assert(Boolean(btn), `button ${btnId} present`);
      if (btn) {
        assert(isDeckCommandSupportedOnHost(btn.command), `page button ${btn.command} allowed on host`);
      }
    }
  }
  assertEqual(isDeckCommandSupportedOnHost('start_live'), false, 'start_live forbidden from Stream Deck');
  assertEqual(isDeckCommandSupportedOnHost('stop_live'), false, 'stop_live forbidden from Stream Deck');

  const presets = [{ id: 'p1' }, { id: 'p2' }, { id: 'p3' }];
  assertEqual(resolveAdjacentPresetId(presets, 'p1', 'next'), 'p2', 'next preset resolves p2');
  assertEqual(resolveAdjacentPresetId(presets, 'p3', 'next'), 'p1', 'next wraps to first');
  assertEqual(resolveAdjacentPresetId(presets, 'p1', 'prev'), 'p3', 'prev wraps to last');
  assertEqual(resolveAdjacentPresetId([], 'p1', 'next'), null, 'empty preset returns null');

  // 3. Honest host fallback & simulated LAN client HTTP pairing/command/ACK/revocation
  const localPairing = streamDeckService.startHost('Browser Tab Host');
  assertEqual(localPairing.transportMode, 'browser_local_channel', 'browser host reports browser_local_channel mode');
  assertEqual(localPairing.lanReachable, false, 'browser host marks lanReachable=false honestly');
  assertEqual(localPairing.port, 0, 'browser host port=0');
  streamDeckService.stopHost();

  const originalFetch = globalThis.fetch;
  let revokedSession = false;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (url === 'http://192.168.1.55:38420/api/deck/pair') {
      assertEqual(body.pin, '654321', 'LAN pair sends 6-digit PIN');
      return new Response(
        JSON.stringify({
          success: true,
          sessionToken: 'sd_lan_session_abc123',
          deviceId: body.deviceId || 'rem_test',
          hostDeviceName: 'Android Host Pixel',
          telemetry: {
            isLive: true,
            operatingMode: 'MODE_A_TIKTOK_COMPANION',
            viewerCount: 42,
            totalLikes: 900,
            activeSceneName: 'Main Cam',
            micMuted: false,
            audioMuted: false,
            overlayVisible: true,
            fps: 60,
            latencyMs: 12,
            cpuPercent: null,
            batteryPercent: null,
            deviceTempC: null,
            musicPlaying: false,
            nowPlayingTitle: '',
          },
          buttons: DEFAULT_DECK_BUTTONS.slice(0, 2),
          pages: DEFAULT_DECK_PAGES.slice(0, 1),
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url === 'http://192.168.1.55:38420/api/deck/command') {
      if (revokedSession) {
        return new Response(JSON.stringify({ error: 'Sesi remote dicabut.' }), { status: 401 });
      }
      if (body.command === 'start_live') {
        return new Response(
          JSON.stringify({ messageId: body.messageId, status: 'REJECTED', error: 'Forbidden' }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          messageId: body.messageId,
          status: 'SUCCESS',
          timestamp: Date.now(),
          hostTelemetry: { viewerCount: 45, isLive: true, operatingMode: 'MODE_A_TIKTOK_COMPANION', totalLikes: 910, activeSceneName: 'Main Cam', micMuted: true, audioMuted: false, overlayVisible: true, fps: 60, latencyMs: 10, cpuPercent: null, batteryPercent: null, deviceTempC: null, musicPlaying: false, nowPlayingTitle: '' },
        }),
        { status: 200 },
      );
    }
    if (url.startsWith('http://192.168.1.55:38420/api/deck/telemetry')) {
      return new Response(JSON.stringify({ telemetry: { viewerCount: 45 } }), { status: 200 });
    }
    return new Response(JSON.stringify({}), { status: 200 });
  }) as unknown as typeof fetch;

  try {
    const lanState = await streamDeckService.connectLanRemote({
      hostIp: '192.168.1.55',
      port: 38420,
      pin: '654321',
      deviceName: 'Test Remote Tablet',
    });
    assertEqual(lanState.connected, true, 'LAN remote paired successfully');
    assertEqual(lanState.hostDeviceName, 'Android Host Pixel', 'LAN host name populated');

    const ackOk = await streamDeckService.sendCommand('mute_mic');
    assertEqual(ackOk.status, 'SUCCESS', 'LAN command ACK returned SUCCESS');
    assertEqual(ackOk.hostTelemetry?.micMuted, true, 'LAN ACK updated telemetry micMuted');

    const ackRejected = await streamDeckService.sendCommand('start_live');
    assertEqual(ackRejected.status, 'REJECTED', 'Host rejects start_live over LAN');

    revokedSession = true;
    let revokeErrorCaught = false;
    try {
      await streamDeckService.sendCommand('toggle_overlay');
    } catch {
      revokeErrorCaught = true;
    }
    assert(revokeErrorCaught, '401 revocation cleanly disconnects & throws');
  } finally {
    streamDeckService.disconnectRemote(false);
    globalThis.fetch = originalFetch;
  }

  // 4. StreamDeckView source contract: zero fake PIN/tokens & real QR SVG usage
  const deckViewSrc = readFileSync(resolve(process.cwd(), 'src/components/StreamDeckView.tsx'), 'utf8');
  assert(!deckViewSrc.includes('689231'), 'StreamDeckView removed hardcoded demo PIN 689231');
  assert(!deckViewSrc.includes('tok_syn_99824'), 'StreamDeckView removed hardcoded demo token tok_syn_99824');
  assert(deckViewSrc.includes('generateQrCode'), 'StreamDeckView renders scannable QR code via generateQrCode');
  assert(!deckViewSrc.includes('dangerouslySetInnerHTML'), 'StreamDeckView avoids dangerouslySetInnerHTML');
}

// ============================================================
// P1: Local Audio Blob IndexedDB Persistence, Reload & Cleanup Tests
// ============================================================
async function testLocalAudioIndexedDbPersistence(): Promise<void> {
  const g = globalThis as Record<string, unknown>;
  const prevIdb = g.indexedDB;
  const idbMock = createStatefulIndexedDB();
  g.indexedDB = idbMock.factory;

  try {
    // 1. Save real binary audio Blob with custom MIME & exact bytes
    const bytes1 = new Uint8Array([0x49, 0x44, 0x33, 0x04, 0x00, 0x11, 0x7f, 0xff]);
    const bytes2 = new Uint8Array([0x4f, 0x67, 0x67, 0x53, 0x01, 0x02, 0x03]);
    const blob1 = new Blob([bytes1], { type: 'audio/ogg' });
    const blob2 = new Blob([bytes2], { type: 'audio/wav' });

    const metas: LocalAudioTrackMeta[] = [
      {
        id: 'trk_persist_1',
        title: 'Ambient Beat',
        artist: 'Creator One',
        filename: 'ambient_beat.ogg',
        duration: 145,
        sizeBytes: bytes1.byteLength,
        mimeType: 'audio/ogg',
        addedAt: 1000,
      },
      {
        id: 'trk_persist_2',
        title: 'Outro Loop',
        artist: 'Creator Two',
        filename: 'outro_loop.wav',
        duration: 90,
        sizeBytes: bytes2.byteLength,
        mimeType: 'audio/wav',
        addedAt: 2000,
      },
    ];

    await StorageService.saveLocalAudioBlob('trk_persist_1', blob1);
    await StorageService.saveLocalAudioBlob('trk_persist_2', blob2);
    await StorageService.saveLocalTracksMeta(metas);

    // 2. Simulate full reload read from IndexedDB
    const restoredMetas = await StorageService.getLocalTracksMeta();
    assertEqual(restoredMetas.length, 2, 'reloaded local tracks meta count');
    assertEqual(restoredMetas[0].id, 'trk_persist_1', 'reloaded track 1 id');

    const loadedBlob1 = await StorageService.getLocalAudioBlob('trk_persist_1');
    assert(loadedBlob1 instanceof Blob, 'getLocalAudioBlob returns Blob');
    assertEqual(loadedBlob1?.type, 'audio/ogg', 'restored MIME type exact match');
    assertEqual(loadedBlob1?.size, bytes1.byteLength, 'restored size exact match');
    const loadedBytes1 = new Uint8Array(await loadedBlob1!.arrayBuffer());
    assertEqual(loadedBytes1.length, bytes1.length, 'restored byte length match');
    for (let i = 0; i < bytes1.length; i += 1) {
      assertEqual(loadedBytes1[i], bytes1[i], `restored byte[${i}] matches original`);
    }

    // 3. Delete single track leaves other track intact
    await StorageService.deleteLocalAudioBlob('trk_persist_1');
    assertEqual(await StorageService.getLocalAudioBlob('trk_persist_1'), null, 'deleted blob 1 returns null');
    const stillThere = await StorageService.getLocalAudioBlob('trk_persist_2');
    assert(stillThere !== null && stillThere.size === bytes2.byteLength, 'remaining track 2 blob intact');

    // 4. Orphan blob + full cleanup preserves non-audio entries
    idbMock.rawMap.set('local_audio_blob:orphan_999', new Blob([new Uint8Array([9, 8, 7])], { type: 'audio/mpeg' }));
    idbMock.rawMap.set('unrelated_key', { ok: true });
    await StorageService.deleteAllLocalAudioBlobs();
    assertEqual(await StorageService.getLocalAudioBlob('trk_persist_2'), null, 'deleteAll removed track 2');
    assertEqual(await StorageService.getLocalAudioBlob('orphan_999'), null, 'deleteAll removed orphan blob');
    const remainingAudioKeys = Array.from(idbMock.rawMap.keys()).filter((k) =>
      k.startsWith('local_audio_blob:'),
    );
    assertEqual(remainingAudioKeys.length, 0, 'zero local_audio_blob:* keys remain after deleteAll');
    assert(idbMock.rawMap.has('unrelated_key'), 'unrelated IndexedDB keys preserved');

    // 5. Corrupt empty/non-Blob protection
    let emptyRejected = false;
    try {
      await StorageService.saveLocalAudioBlob('trk_empty', new Blob([], { type: 'audio/mpeg' }));
    } catch {
      emptyRejected = true;
    }
    assert(emptyRejected, 'saveLocalAudioBlob rejects 0-byte empty Blob');

    idbMock.rawMap.set('local_audio_blob:corrupt_empty', new Blob([], { type: 'audio/mpeg' }));
    idbMock.rawMap.set('local_audio_blob:corrupt_obj', { broken: true });
    assertEqual(await StorageService.getLocalAudioBlob('corrupt_empty'), null, 'corrupt 0-byte blob returns null');
    assertEqual(await StorageService.getLocalAudioBlob('corrupt_obj'), null, 'non-Blob object returns null');

    // 6. QuotaExceededError rejection on save
    idbMock.setQuotaFailure(true);
    let quotaThrew = false;
    try {
      await StorageService.saveLocalAudioBlob('trk_quota', new Blob([new Uint8Array([1, 2, 3])], { type: 'audio/mpeg' }));
    } catch {
      quotaThrew = true;
    }
    assert(quotaThrew, 'QuotaExceededError on IndexedDB put rejects cleanly');
    idbMock.setQuotaFailure(false);

    // 7. Read error returns null cleanly
    idbMock.setReadFailure(true);
    assertEqual(await StorageService.getLocalAudioBlob('trk_any'), null, 'IDB read error degrades safely to null');
    idbMock.setReadFailure(false);

    // 8. IndexedDB unavailable behavior
    g.indexedDB = undefined;
    assertEqual(await StorageService.getLocalAudioBlob('trk_no_idb'), null, 'missing IndexedDB returns null on read');
    let noIdbSaveThrew = false;
    try {
      await StorageService.saveLocalAudioBlob('trk_no_idb', new Blob([new Uint8Array([1, 2])], { type: 'audio/mpeg' }));
    } catch {
      noIdbSaveThrew = true;
    }
    assert(noIdbSaveThrew, 'missing IndexedDB rejects cleanly on saveLocalAudioBlob');
  } finally {
    if (prevIdb === undefined) {
      delete g.indexedDB;
    } else {
      g.indexedDB = prevIdb;
    }
  }
}

// ============================================================
// P2: Alert History Persistence, Studio Group/Supergroup Rename, HUD Prev & Local Stepping
// ============================================================
async function testP2Integrations(): Promise<void> {
  const g = globalThis as Record<string, unknown>;
  const prevIdb = g.indexedDB;
  const idbMock = createStatefulIndexedDB();
  g.indexedDB = idbMock.factory;

  try {
    // 1. Live bus -> appendAlertHistory dedup -> StorageService persistence & reload
    let liveAlerts: AlertEvent[] = [];
    const unsub = streamEventBus.subscribe((ev) => {
      if (ev.type === 'gift') {
        liveAlerts = appendAlertHistory(
          liveAlerts,
          {
            id: ev.id,
            type: 'gift',
            username: ev.username,
            detail: ev.detail,
            amount: ev.amount,
            timestamp: ev.timestamp,
          },
          50,
        );
      }
    });

    streamEventBus.emit({
      id: 'gift_bus_01',
      type: 'gift',
      username: 'gifter_alpha',
      detail: 'Rose x5',
      amount: 5,
      timestamp: 1000,
      nativeDeliveryMode: 'live',
      commandsAllowed: true,
      sideEffectsAllowed: false,
      displayOnly: false,
      isSimulation: false,
    });
    streamEventBus.emit({
      id: 'gift_bus_02',
      type: 'gift',
      username: 'gifter_beta',
      detail: 'Galaxy x1',
      amount: 1000,
      timestamp: 2000,
      nativeDeliveryMode: 'live',
      commandsAllowed: true,
      sideEffectsAllowed: false,
      displayOnly: false,
      isSimulation: false,
    });
    // Re-emit gift_bus_01 updated -> deduplicated and moved to top
    streamEventBus.emit({
      id: 'gift_bus_01',
      type: 'gift',
      username: 'gifter_alpha',
      detail: 'Rose x10 (Updated)',
      amount: 10,
      timestamp: 3000,
      nativeDeliveryMode: 'live',
      commandsAllowed: true,
      sideEffectsAllowed: false,
      displayOnly: false,
      isSimulation: false,
    });
    unsub();

    await StorageService.saveAlertHistory(liveAlerts);
    const reloadedAlerts = await StorageService.getAlertHistory();
    assertEqual(reloadedAlerts.length, 2, 'reloaded alert history keeps deduplicated count');
    assertEqual(reloadedAlerts[0].id, 'gift_bus_01', 'promoted updated gift stays first after reload');
    assertEqual(reloadedAlerts[0].detail, 'Rose x10 (Updated)', 'updated detail persisted');

    // 2. Studio Group & Supergroup rename preservation across normalize -> atomic save -> reload
    const elements: StudioElement[] = [
      {
        id: 'el_1',
        name: 'Cam',
        type: 'camera',
        x: 10,
        y: 10,
        width: 30,
        height: 20,
        layer: 1,
        visible: true,
        locked: false,
        opacity: 100,
        rotation: 0,
        properties: {},
      },
      {
        id: 'el_2',
        name: 'Chat',
        type: 'chat_message',
        x: 50,
        y: 20,
        width: 40,
        height: 30,
        layer: 2,
        visible: true,
        locked: false,
        opacity: 100,
        rotation: 0,
        properties: {},
      },
    ];

    const renamedPreset: StudioPreset = normalizeStudioPreset({
      id: 'preset_renamed_test',
      name: 'Renamed Group Preset',
      category: 'portrait',
      canvasOrientation: '9:16',
      elements,
      groups: [
        {
          id: 'grp_1',
          name: 'HUD Utama Renamed',
          elementIds: ['el_1', 'el_2'],
          visible: true,
          locked: false,
        },
      ],
      superGroups: [
        {
          id: 'sup_1',
          name: 'Master Scene Renamed',
          groupIds: ['grp_1'],
          visible: true,
          locked: false,
        },
      ],
      createdAt: 1000,
      isFavorite: false,
      description: 'Test preset',
    });

    await StorageService.saveStudioSnapshotAtomically({
      presets: [renamedPreset],
      studioElements: renamedPreset.elements,
    });
    const reloadedPresets = await StorageService.getPresets();
    const matchedPreset = reloadedPresets.find((p) => p.id === 'preset_renamed_test');
    assert(Boolean(matchedPreset), 'reloaded preset found in IndexedDB');
    assertEqual(matchedPreset?.groups?.[0]?.name, 'HUD Utama Renamed', 'reloaded preset preserves renamed group');
    assertEqual(matchedPreset?.superGroups?.[0]?.name, 'Master Scene Renamed', 'reloaded preset preserves renamed supergroup');

    const resolved = applyPresetGroupStateToElements(matchedPreset!);
    assertEqual(resolved.length, 2, 'group elements resolved cleanly');

    // 3. Floating HUD Prev control & local playlist stepping
    const model = buildMusicModel({
      nowPlaying: { title: 'Test Track', artist: 'Tester', provider: 'Local' },
      isPlaying: true,
      muted: false,
      volume: 80,
      queue: [],
      requestSourceConnected: false,
      playbackStatus: 'playing',
    });
    const actions = (model.buttons || []).map((b) => b.action);
    assert(actions.includes('music.toggle'), 'HUD music model includes music.toggle');
    assert(actions.includes('music.next'), 'HUD music model includes music.next');
    assert(actions.includes('music.mute'), 'HUD music model includes music.mute');
    assert(actions.includes('music.prev'), 'HUD music model includes music.prev');

    const playlist: LocalAudioTrackMeta[] = [
      { id: 't1', title: 'Track 1', artist: 'A', filename: '1.mp3', duration: 60, sizeBytes: 100, mimeType: 'audio/mpeg', addedAt: 1 },
      { id: 't2', title: 'Track 2', artist: 'A', filename: '2.mp3', duration: 60, sizeBytes: 100, mimeType: 'audio/mpeg', addedAt: 2 },
      { id: 't3', title: 'Track 3', artist: 'A', filename: '3.mp3', duration: 60, sizeBytes: 100, mimeType: 'audio/mpeg', addedAt: 3 },
    ];
    assertEqual(stepLocalPlaylistTrack(playlist, 't1', 'prev')?.id, 't3', 'Prev from first local track wraps to last');
    assertEqual(stepLocalPlaylistTrack(playlist, 't3', 'prev')?.id, 't2', 'Prev from t3 moves to t2');
    assertEqual(stepLocalPlaylistTrack(playlist, 't3', 'next')?.id, 't1', 'Next from last wraps to first');
    assertEqual(stepLocalPlaylistTrack([], 't1', 'prev'), null, 'Empty local playlist returns null');
  } finally {
    if (prevIdb === undefined) {
      delete g.indexedDB;
    } else {
      g.indexedDB = prevIdb;
    }
  }
}

async function run(): Promise<void> {
  await testSpotifyOAuthPkce();
  await testQrAndStreamDeckLan();
  await testLocalAudioIndexedDbPersistence();
  await testP2Integrations();
  console.log(`PASS remainingFunctionality.test.ts (${assertionCount} assertions)`);
}

await run();
