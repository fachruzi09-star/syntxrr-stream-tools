// Official Spotify Web API Connector for SYNTXRR STREAM TOOLS
// Catalog Metadata Search & Deep-Linking (Zero Audio Extraction)

import { SpotifySearchResult } from '../types';

export interface SpotifySearchResponse {
  success: boolean;
  results: SpotifySearchResult[];
  error?: string;
  isAuthRequired?: boolean;
}

export type SpotifyOAuthCallbackParseResult =
  | {
      success: true;
      accessToken: string;
      expiresInSec: number;
      expiresAtMs: number;
      tokenType: string;
      state?: string;
    }
  | {
      success: false;
      errorCode: 'access_denied' | 'state_mismatch' | 'missing_token' | 'invalid_url' | 'oauth_error';
      message: string;
    };

const SPOTIFY_OAUTH_STATE_KEY = 'syntxrr_spotify_oauth_state_v1';

function generateRandomState(): string {
  const bytes = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  }
  return `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 14)}`;
}

export function createSpotifyOAuthState(): string {
  const state = `sp_${generateRandomState()}`;
  try {
    if (typeof window !== 'undefined' && window.sessionStorage) {
      window.sessionStorage.setItem(SPOTIFY_OAUTH_STATE_KEY, state);
    }
  } catch {
    // Ignore storage restriction errors in sandboxed frames
  }
  return state;
}

export function getExpectedSpotifyOAuthState(): string | null {
  try {
    if (typeof window !== 'undefined' && window.sessionStorage) {
      return window.sessionStorage.getItem(SPOTIFY_OAUTH_STATE_KEY);
    }
  } catch {
    // Ignore storage restriction errors
  }
  return null;
}

export function clearExpectedSpotifyOAuthState(): void {
  try {
    if (typeof window !== 'undefined' && window.sessionStorage) {
      window.sessionStorage.removeItem(SPOTIFY_OAUTH_STATE_KEY);
    }
  } catch {
    // Ignore storage restriction errors
  }
}

export function isSpotifyTokenActive(token?: string, expiryMs?: number, nowMs: number = Date.now()): boolean {
  const trimmed = token?.trim();
  if (!trimmed || trimmed.length <= 10) return false;
  if (typeof expiryMs === 'number' && Number.isFinite(expiryMs) && expiryMs > 0) {
    return expiryMs > nowMs + 15_000;
  }
  return true;
}

export function parseSpotifyOAuthCallbackUrl(
  callbackUrl: string,
  expectedState?: string | null,
  nowMs: number = Date.now(),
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

  const oauthError = hashParams.get('error') || queryParams.get('error');
  const oauthErrorDesc =
    hashParams.get('error_description') || queryParams.get('error_description') || '';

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

  const accessToken = hashParams.get('access_token')?.trim() || '';
  const returnedState = hashParams.get('state') || queryParams.get('state') || undefined;

  if (expectedState && returnedState !== expectedState) {
    return {
      success: false,
      errorCode: 'state_mismatch',
      message: 'Validasi state OAuth Spotify tidak cocok. Silakan ulangi koneksi.',
    };
  }

  if (!accessToken) {
    return {
      success: false,
      errorCode: 'missing_token',
      message: 'Access token Spotify tidak ditemukan pada callback OAuth.',
    };
  }

  const rawExpiresIn = Number(hashParams.get('expires_in') || '3600');
  const expiresInSec = Number.isFinite(rawExpiresIn) && rawExpiresIn > 0 ? Math.round(rawExpiresIn) : 3600;
  const tokenType = hashParams.get('token_type')?.trim() || 'Bearer';

  return {
    success: true,
    accessToken,
    expiresInSec,
    expiresAtMs: nowMs + expiresInSec * 1000,
    tokenType,
    ...(returnedState ? { state: returnedState } : {}),
  };
}

export const SpotifyService = {
  // Construct official Spotify OAuth Authorization URL with CSRF state parameter
  getAuthUrl(clientId: string, redirectUri: string, state?: string): string {
    const oauthState = state || createSpotifyOAuthState();
    const params = new URLSearchParams({
      client_id: clientId.trim(),
      response_type: 'token',
      redirect_uri: redirectUri,
      scope: 'user-read-private playlist-read-private',
      state: oauthState,
      show_dialog: 'true',
    });
    return `https://accounts.spotify.com/authorize?${params.toString()}`;
  },

  async searchCatalog(query: string, accessToken?: string): Promise<SpotifySearchResponse> {
    const trimmedToken = accessToken?.trim();
    if (!trimmedToken) {
      return {
        success: false,
        results: [],
        isAuthRequired: true,
        error: 'Spotify authorization token is missing. Connect your Spotify account or configure a client token in Settings.',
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
            error: 'Spotify session expired or unauthorized. Please re-authenticate in Settings.',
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
