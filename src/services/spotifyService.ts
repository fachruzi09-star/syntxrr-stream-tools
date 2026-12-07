// Official Spotify Web API Connector for SYNTXRR STREAM TOOLS
// Authorization Code with PKCE Flow & Catalog Metadata Search (Zero Audio Extraction)

import { SpotifySearchResult } from '../types';

export const SPOTIFY_AUTHORIZE_ENDPOINT = 'https://accounts.spotify.com/authorize';
export const SPOTIFY_TOKEN_ENDPOINT = 'https://accounts.spotify.com/api/token';
export const SPOTIFY_DEFAULT_SCOPES = 'user-read-private playlist-read-private';

const SPOTIFY_PKCE_STORAGE_KEY = 'syntxrr_spotify_pkce_pending_v1';
const SPOTIFY_PKCE_TTL_MS = 15 * 60 * 1000;
const PKCE_VERIFIER_CHARSET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~';

export interface SpotifySearchResponse {
  success: boolean;
  results: SpotifySearchResult[];
  error?: string;
  isAuthRequired?: boolean;
}

export interface PendingSpotifyPkceSession {
  state: string;
  codeVerifier: string;
  clientId: string;
  redirectUri: string;
  createdAt: number;
}

export interface SpotifyPkceAuthorizationRequest {
  authUrl: string;
  state: string;
  codeVerifier: string;
  codeChallenge: string;
  redirectUri: string;
}

export type SpotifyOAuthCallbackParseResult =
  | {
      success: true;
      code: string;
      state: string;
    }
  | {
      success: false;
      errorCode:
        | 'access_denied'
        | 'state_mismatch'
        | 'missing_code'
        | 'invalid_url'
        | 'oauth_error';
      message: string;
    };

export type SpotifyTokenExchangeResult =
  | {
      success: true;
      accessToken: string;
      refreshToken?: string;
      expiresInSec: number;
      expiresAtMs: number;
      tokenType: string;
      scope: string;
    }
  | {
      success: false;
      errorCode:
        | 'invalid_input'
        | 'expired_or_invalid_code'
        | 'reauth_required'
        | 'network_error'
        | 'invalid_response'
        | 'token_exchange_failed';
      requiresReauth?: boolean;
      message: string;
    };

export type SpotifyPkceCompletionResult =
  | {
      success: true;
      accessToken: string;
      refreshToken?: string;
      expiresInSec: number;
      expiresAtMs: number;
      tokenType: string;
      scope: string;
    }
  | {
      success: false;
      errorCode:
        | 'access_denied'
        | 'state_mismatch'
        | 'missing_code'
        | 'missing_session'
        | 'expired_session'
        | 'invalid_url'
        | 'oauth_error'
        | 'invalid_input'
        | 'expired_or_invalid_code'
        | 'reauth_required'
        | 'network_error'
        | 'invalid_response'
        | 'token_exchange_failed';
      message: string;
    };

export type SpotifySessionEnsureResult =
  | {
      status: 'valid';
      accessToken: string;
      refreshToken?: string;
      tokenExpiry?: number;
    }
  | {
      status: 'refreshed';
      accessToken: string;
      refreshToken?: string;
      tokenExpiry: number;
    }
  | {
      status: 'reauth_required';
      error: string;
    }
  | {
      status: 'error';
      error: string;
    };

let inMemoryPendingPkce: PendingSpotifyPkceSession | null = null;

function generateRandomHex(byteCount = 16): string {
  const bytes = new Uint8Array(byteCount);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  }
  throw new Error('Web Crypto API (crypto.getRandomValues) tidak tersedia untuk membuat OAuth state.');
}

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  const base64 =
    typeof btoa === 'function'
      ? btoa(binary)
      : Buffer.from(bytes).toString('base64');
  return base64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * Generates a cryptographically secure PKCE code verifier (43-128 unreserved chars).
 * Default length is 64 characters.
 */
export function generateSpotifyPkceVerifier(length = 64): string {
  const safeLength = Math.max(43, Math.min(128, Math.round(length)));
  if (typeof crypto === 'undefined' || typeof crypto.getRandomValues !== 'function') {
    throw new Error('Web Crypto API (crypto.getRandomValues) tidak tersedia untuk PKCE code verifier.');
  }
  const randomValues = new Uint8Array(safeLength);
  crypto.getRandomValues(randomValues);
  let verifier = '';
  for (let i = 0; i < safeLength; i += 1) {
    verifier += PKCE_VERIFIER_CHARSET[randomValues[i] % PKCE_VERIFIER_CHARSET.length];
  }
  return verifier;
}

/** Computes RFC 7636 S256 code challenge from a PKCE code verifier. */
export async function generateSpotifyCodeChallenge(codeVerifier: string): Promise<string> {
  if (!codeVerifier || codeVerifier.length < 43 || codeVerifier.length > 128) {
    throw new Error('PKCE code verifier tidak valid (panjang harus 43–128 karakter).');
  }
  if (typeof crypto === 'undefined' || !crypto.subtle || typeof crypto.subtle.digest !== 'function') {
    throw new Error('Web Crypto SHA-256 tidak tersedia untuk PKCE code challenge.');
  }
  const encoded = new TextEncoder().encode(codeVerifier);
  const digest = await crypto.subtle.digest('SHA-256', encoded);
  return base64UrlEncode(new Uint8Array(digest));
}

export function createSpotifyOAuthState(): string {
  return `sp_${generateRandomHex(16)}`;
}

export function savePendingSpotifyPkceSession(session: PendingSpotifyPkceSession): void {
  inMemoryPendingPkce = session;
  const serialized = JSON.stringify(session);
  try {
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.setItem(SPOTIFY_PKCE_STORAGE_KEY, serialized);
    }
  } catch {
    // Ignore storage restrictions
  }
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(SPOTIFY_PKCE_STORAGE_KEY, serialized);
    }
  } catch {
    // Ignore storage restrictions
  }
}

export function getPendingSpotifyPkceSession(): PendingSpotifyPkceSession | null {
  if (inMemoryPendingPkce) return inMemoryPendingPkce;
  for (const store of [
    () => (typeof sessionStorage !== 'undefined' ? sessionStorage : null),
    () => (typeof localStorage !== 'undefined' ? localStorage : null),
  ]) {
    try {
      const target = store();
      const raw = target?.getItem(SPOTIFY_PKCE_STORAGE_KEY);
      if (!raw) continue;
      const parsed = JSON.parse(raw) as Partial<PendingSpotifyPkceSession> | null;
      if (
        parsed &&
        typeof parsed.state === 'string' &&
        typeof parsed.codeVerifier === 'string' &&
        typeof parsed.clientId === 'string' &&
        typeof parsed.redirectUri === 'string' &&
        typeof parsed.createdAt === 'number'
      ) {
        return {
          state: parsed.state,
          codeVerifier: parsed.codeVerifier,
          clientId: parsed.clientId,
          redirectUri: parsed.redirectUri,
          createdAt: parsed.createdAt,
        };
      }
    } catch {
      // Ignore parse/access errors
    }
  }
  return null;
}

export function clearPendingSpotifyPkceSession(): void {
  inMemoryPendingPkce = null;
  try {
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.removeItem(SPOTIFY_PKCE_STORAGE_KEY);
    }
  } catch {
    // Ignore
  }
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(SPOTIFY_PKCE_STORAGE_KEY);
    }
  } catch {
    // Ignore
  }
}

export function getExpectedSpotifyOAuthState(): string | null {
  return getPendingSpotifyPkceSession()?.state ?? null;
}

export function clearExpectedSpotifyOAuthState(): void {
  clearPendingSpotifyPkceSession();
}

export function isSpotifyTokenActive(token?: string, expiryMs?: number, nowMs: number = Date.now()): boolean {
  const trimmed = token?.trim();
  if (!trimmed || trimmed.length <= 10) return false;
  if (typeof expiryMs === 'number' && Number.isFinite(expiryMs) && expiryMs > 0) {
    return expiryMs > nowMs + 15_000;
  }
  return true;
}

export function buildSpotifyPkceAuthUrl(options: {
  clientId: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
  scope?: string;
}): string {
  const params = new URLSearchParams({
    client_id: options.clientId.trim(),
    response_type: 'code',
    redirect_uri: options.redirectUri,
    scope: options.scope || SPOTIFY_DEFAULT_SCOPES,
    state: options.state,
    code_challenge_method: 'S256',
    code_challenge: options.codeChallenge,
    show_dialog: 'true',
  });
  return `${SPOTIFY_AUTHORIZE_ENDPOINT}?${params.toString()}`;
}

export function parseSpotifyOAuthCallbackUrl(
  callbackUrl: string,
  expectedState?: string | null,
): SpotifyOAuthCallbackParseResult {
  let parsed: URL;
  try {
    parsed = new URL(callbackUrl);
  } catch {
    return {
      success: false,
      errorCode: 'invalid_url',
      message: 'URL callback OAuth Spotify tidak valid.',
    };
  }

  const rawHash = parsed.hash.startsWith('#') ? parsed.hash.slice(1) : parsed.hash;
  const hashParams = new URLSearchParams(rawHash);
  const queryParams = parsed.searchParams;

  const returnedState = queryParams.get('state') || hashParams.get('state') || '';
  if (expectedState && returnedState !== expectedState) {
    return {
      success: false,
      errorCode: 'state_mismatch',
      message: 'Validasi state OAuth Spotify tidak cocok. Silakan ulangi koneksi.',
    };
  }

  const oauthError = queryParams.get('error') || hashParams.get('error');
  const oauthErrorDesc =
    queryParams.get('error_description') || hashParams.get('error_description') || '';

  if (oauthError) {
    if (oauthError === 'access_denied') {
      return {
        success: false,
        errorCode: 'access_denied',
        message: 'Otorisasi Spotify dibatalkan oleh pengguna.',
      };
    }
    return {
      success: false,
      errorCode: 'oauth_error',
      message: oauthErrorDesc || `OAuth Spotify gagal (${oauthError}).`,
    };
  }

  const code = queryParams.get('code')?.trim() || '';
  if (!code) {
    return {
      success: false,
      errorCode: 'missing_code',
      message: 'Authorization code Spotify tidak ditemukan pada callback OAuth.',
    };
  }

  return {
    success: true,
    code,
    state: returnedState,
  };
}

export async function exchangeSpotifyAuthorizationCode(options: {
  code: string;
  clientId: string;
  redirectUri: string;
  codeVerifier: string;
  fetchFn?: typeof fetch;
  nowMs?: number;
}): Promise<SpotifyTokenExchangeResult> {
  const code = options.code.trim();
  const clientId = options.clientId.trim();
  const redirectUri = options.redirectUri.trim();
  const codeVerifier = options.codeVerifier.trim();

  if (!code || !clientId || !redirectUri || !codeVerifier) {
    return {
      success: false,
      errorCode: 'invalid_input',
      message: 'Parameter pertukaran token PKCE Spotify tidak lengkap.',
    };
  }

  const doFetch = options.fetchFn || fetch;
  const nowMs = options.nowMs ?? Date.now();
  const body = new URLSearchParams({
    client_id: clientId,
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri,
    code_verifier: codeVerifier,
  });

  try {
    const res = await doFetch(SPOTIFY_TOKEN_ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: body.toString(),
    });

    const payload = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      const apiErr = typeof payload.error === 'string' ? payload.error : '';
      const apiDesc = typeof payload.error_description === 'string' ? payload.error_description : '';
      if (apiErr === 'invalid_grant') {
        return {
          success: false,
          errorCode: 'expired_or_invalid_code',
          requiresReauth: true,
          message: apiDesc || 'Kode otorisasi Spotify sudah kedaluwarsa atau pernah digunakan. Silakan ulangi login.',
        };
      }
      return {
        success: false,
        errorCode: 'token_exchange_failed',
        message: apiDesc || apiErr || `Gagal menukar authorization code Spotify (HTTP ${res.status}).`,
      };
    }

    const accessToken = typeof payload.access_token === 'string' ? payload.access_token.trim() : '';
    if (!accessToken) {
      return {
        success: false,
        errorCode: 'invalid_response',
        message: 'Respon token Spotify tidak memuat access_token.',
      };
    }

    const rawExpiresIn = Number(payload.expires_in ?? 3600);
    const expiresInSec = Number.isFinite(rawExpiresIn) && rawExpiresIn > 0 ? Math.round(rawExpiresIn) : 3600;
    const refreshToken = typeof payload.refresh_token === 'string' && payload.refresh_token.trim()
      ? payload.refresh_token.trim()
      : undefined;
    const tokenType = typeof payload.token_type === 'string' && payload.token_type.trim()
      ? payload.token_type.trim()
      : 'Bearer';
    const scope = typeof payload.scope === 'string' ? payload.scope.trim() : SPOTIFY_DEFAULT_SCOPES;

    return {
      success: true,
      accessToken,
      ...(refreshToken ? { refreshToken } : {}),
      expiresInSec,
      expiresAtMs: nowMs + expiresInSec * 1000,
      tokenType,
      scope,
    };
  } catch (err: unknown) {
    return {
      success: false,
      errorCode: 'network_error',
      message: err instanceof Error ? err.message : 'Gagal menghubungi server token Spotify.',
    };
  }
}

export async function refreshSpotifyAccessToken(options: {
  clientId: string;
  refreshToken: string;
  fetchFn?: typeof fetch;
  nowMs?: number;
}): Promise<SpotifyTokenExchangeResult> {
  const clientId = options.clientId.trim();
  const refreshToken = options.refreshToken.trim();
  if (!clientId || !refreshToken) {
    return {
      success: false,
      errorCode: 'invalid_input',
      requiresReauth: true,
      message: 'Client ID atau refresh token Spotify tidak tersedia.',
    };
  }

  const doFetch = options.fetchFn || fetch;
  const nowMs = options.nowMs ?? Date.now();
  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: clientId,
  });

  try {
    const res = await doFetch(SPOTIFY_TOKEN_ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: body.toString(),
    });

    const payload = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      const apiErr = typeof payload.error === 'string' ? payload.error : '';
      const apiDesc = typeof payload.error_description === 'string' ? payload.error_description : '';
      const requiresReauth = apiErr === 'invalid_grant' || res.status === 400 || res.status === 401;
      return {
        success: false,
        errorCode: requiresReauth ? 'reauth_required' : 'token_exchange_failed',
        requiresReauth,
        message: apiDesc || apiErr || `Gagal memperbarui token Spotify (HTTP ${res.status}).`,
      };
    }

    const accessToken = typeof payload.access_token === 'string' ? payload.access_token.trim() : '';
    if (!accessToken) {
      return {
        success: false,
        errorCode: 'invalid_response',
        message: 'Respon refresh token Spotify tidak memuat access_token.',
      };
    }

    const rawExpiresIn = Number(payload.expires_in ?? 3600);
    const expiresInSec = Number.isFinite(rawExpiresIn) && rawExpiresIn > 0 ? Math.round(rawExpiresIn) : 3600;
    const rotatedRefreshToken =
      typeof payload.refresh_token === 'string' && payload.refresh_token.trim()
        ? payload.refresh_token.trim()
        : refreshToken;
    const tokenType = typeof payload.token_type === 'string' && payload.token_type.trim()
      ? payload.token_type.trim()
      : 'Bearer';
    const scope = typeof payload.scope === 'string' ? payload.scope.trim() : SPOTIFY_DEFAULT_SCOPES;

    return {
      success: true,
      accessToken,
      refreshToken: rotatedRefreshToken,
      expiresInSec,
      expiresAtMs: nowMs + expiresInSec * 1000,
      tokenType,
      scope,
    };
  } catch (err: unknown) {
    return {
      success: false,
      errorCode: 'network_error',
      message: err instanceof Error ? err.message : 'Gagal terhubung ke server refresh token Spotify.',
    };
  }
}

export async function completeSpotifyPkceCallback(options: {
  callbackUrl: string;
  pendingSession?: PendingSpotifyPkceSession | null;
  fetchFn?: typeof fetch;
  nowMs?: number;
}): Promise<SpotifyPkceCompletionResult> {
  const nowMs = options.nowMs ?? Date.now();
  const session = options.pendingSession !== undefined ? options.pendingSession : getPendingSpotifyPkceSession();

  if (!session) {
    const basicParse = parseSpotifyOAuthCallbackUrl(options.callbackUrl, null);
    if (!basicParse.success && (basicParse.errorCode === 'access_denied' || basicParse.errorCode === 'invalid_url' || basicParse.errorCode === 'oauth_error')) {
      return basicParse;
    }
    return {
      success: false,
      errorCode: 'missing_session',
      message: 'Sesi PKCE OAuth Spotify tidak ditemukan. Silakan mulai koneksi ulang dari Music Center.',
    };
  }

  if (nowMs - session.createdAt > SPOTIFY_PKCE_TTL_MS) {
    clearPendingSpotifyPkceSession();
    return {
      success: false,
      errorCode: 'expired_session',
      message: 'Sesi otorisasi PKCE Spotify telah kedaluwarsa. Silakan ulangi proses koneksi.',
    };
  }

  const parsed = parseSpotifyOAuthCallbackUrl(options.callbackUrl, session.state);
  clearPendingSpotifyPkceSession();
  if (!parsed.success) {
    return parsed;
  }

  return await exchangeSpotifyAuthorizationCode({
    code: parsed.code,
    clientId: session.clientId,
    redirectUri: session.redirectUri,
    codeVerifier: session.codeVerifier,
    fetchFn: options.fetchFn,
    nowMs,
  });
}

export async function ensureValidSpotifySession(options: {
  clientId?: string;
  accessToken?: string;
  refreshToken?: string;
  tokenExpiry?: number;
  forceRefresh?: boolean;
  fetchFn?: typeof fetch;
  nowMs?: number;
}): Promise<SpotifySessionEnsureResult> {
  const nowMs = options.nowMs ?? Date.now();
  const accessToken = options.accessToken?.trim() || '';
  const refreshToken = options.refreshToken?.trim() || '';
  const clientId = options.clientId?.trim() || '';

  if (!options.forceRefresh && isSpotifyTokenActive(accessToken, options.tokenExpiry, nowMs)) {
    return {
      status: 'valid',
      accessToken,
      ...(refreshToken ? { refreshToken } : {}),
      ...(options.tokenExpiry ? { tokenExpiry: options.tokenExpiry } : {}),
    };
  }

  if (refreshToken && clientId) {
    const refreshed = await refreshSpotifyAccessToken({
      clientId,
      refreshToken,
      fetchFn: options.fetchFn,
      nowMs,
    });
    if (refreshed.success) {
      return {
        status: 'refreshed',
        accessToken: refreshed.accessToken,
        refreshToken: refreshed.refreshToken || refreshToken,
        tokenExpiry: refreshed.expiresAtMs,
      };
    }
    if (refreshed.requiresReauth) {
      return {
        status: 'reauth_required',
        error: refreshed.message,
      };
    }
    return {
      status: 'error',
      error: refreshed.message,
    };
  }

  return {
    status: 'reauth_required',
    error: accessToken
      ? 'Token akses Spotify telah kedaluwarsa dan tidak ada refresh token. Silakan hubungkan ulang Spotify.'
      : 'Belum ada token akses Spotify. Hubungkan akun Spotify terlebih dahulu.',
  };
}

export function resolveSpotifyRedirectUri(explicitRedirectUri?: string): string {
  const explicit = explicitRedirectUri?.trim();
  if (explicit) return explicit;
  try {
    const metaEnv = (import.meta as unknown as { env?: Record<string, unknown> })?.env;
    const configured = typeof metaEnv?.VITE_SPOTIFY_REDIRECT_URI === 'string'
      ? metaEnv.VITE_SPOTIFY_REDIRECT_URI.trim()
      : '';
    if (configured) return configured;
  } catch {
    // ignore
  }
  if (typeof window !== 'undefined' && window.location?.origin) {
    return `${window.location.origin}/auth/callback`;
  }
  return '';
}

export const SpotifyService = {
  /**
   * Creates and persists a Spotify Authorization Code + PKCE authorization request.
   * Uses `response_type=code` with S256 challenge and random CSRF `state` (zero client_secret).
   */
  async createAuthorizationRequest(options: {
    clientId: string;
    redirectUri?: string;
    scope?: string;
    state?: string;
    nowMs?: number;
  }): Promise<SpotifyPkceAuthorizationRequest> {
    const clientId = options.clientId.trim();
    const redirectUri = resolveSpotifyRedirectUri(options.redirectUri);
    if (!clientId) {
      throw new Error('Spotify Client ID belum dikonfigurasi.');
    }
    if (!redirectUri) {
      throw new Error('Redirect URI OAuth Spotify tidak tersedia.');
    }
    const codeVerifier = generateSpotifyPkceVerifier(64);
    const codeChallenge = await generateSpotifyCodeChallenge(codeVerifier);
    const state = options.state || createSpotifyOAuthState();

    savePendingSpotifyPkceSession({
      state,
      codeVerifier,
      clientId,
      redirectUri,
      createdAt: options.nowMs ?? Date.now(),
    });

    const authUrl = buildSpotifyPkceAuthUrl({
      clientId,
      redirectUri,
      state,
      codeChallenge,
      scope: options.scope,
    });

    return {
      authUrl,
      state,
      codeVerifier,
      codeChallenge,
      redirectUri,
    };
  },

  async searchCatalog(query: string, accessToken?: string): Promise<SpotifySearchResponse> {
    const trimmedToken = accessToken?.trim();
    if (!trimmedToken) {
      return {
        success: false,
        results: [],
        isAuthRequired: true,
        error: 'Spotify authorization token is missing. Connect your Spotify account in Music Center or Settings.',
      };
    }

    if (!query.trim()) {
      return {
        success: true,
        results: [],
      };
    }

    try {
      const endpoint = new URL('https://api.spotify.com/v1/search');
      endpoint.searchParams.set('q', query.trim());
      endpoint.searchParams.set('type', 'track');
      endpoint.searchParams.set('limit', '10');

      const res = await fetch(endpoint.toString(), {
        headers: {
          Authorization: `Bearer ${trimmedToken}`,
        },
      });

      if (!res.ok) {
        if (res.status === 401) {
          return {
            success: false,
            results: [],
            isAuthRequired: true,
            error: 'Spotify session expired or unauthorized. Refresh or re-authenticate in Music Center.',
          };
        }
        const errorData = await res.json().catch(() => ({}));
        const message =
          errorData?.error?.message ||
          `Spotify API Error (${res.status}): ${res.statusText}.`;
        return {
          success: false,
          results: [],
          error: message,
        };
      }

      const data = await res.json();
      const items = data.tracks?.items || [];
      const results: SpotifySearchResult[] = items.map((track: any) => ({
        id: track.id,
        title: track.name,
        artist: (track.artists || []).map((a: any) => a.name).join(', '),
        albumName: track.album?.name || '',
        thumbnailUrl: track.album?.images?.[1]?.url || track.album?.images?.[0]?.url || '',
        spotifyUrl: track.external_urls?.spotify || `https://open.spotify.com/track/${track.id}`,
        durationMs: track.duration_ms || 180000,
      }));

      return {
        success: true,
        results,
      };
    } catch (err: any) {
      return {
        success: false,
        results: [],
        error: err?.message || 'Network error reaching Spotify Web API.',
      };
    }
  },

  openInSpotify(url: string) {
    if (typeof window !== 'undefined' && url) {
      window.open(url, '_blank', 'noopener,noreferrer');
    }
  },
};
