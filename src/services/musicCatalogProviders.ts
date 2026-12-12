import type { LocalAudioTrackMeta } from '../types';
import {
  extractYouTubeMusicArtist,
  YouTubeMusicService,
} from './youtubeMusicService';
import { YouTubeService } from './youtubeService';
import { SpotifyService } from './spotifyService';
import type {
  BackendMusicSearchResponse,
  BackendMusicSourceResponse,
  BackendMusicTrackDto,
  CanonicalTrackStatus,
  CatalogFailureCategory,
  MusicCatalogAdapter,
  MusicCatalogContext,
  MusicProviderId,
  MusicProviderKind,
  MusicProviderStatus,
  NormalizedTrack,
  PlayableSourceResolution,
  RightsValidationResult,
  TrackAvailabilityResult,
  TrackRejectionCategory,
} from './musicProviderTypes';

const SEARCH_TIMEOUT_MS = 9000;
const AVAILABILITY_TIMEOUT_MS = 5000;
export const MIN_FULL_LENGTH_DURATION_SEC = 45;

const BLOCKED_PORTAL_HOSTS = [
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'music.youtube.com',
  'youtu.be',
  'open.spotify.com',
  'spotify.com',
  'soundcloud.com',
  'm.soundcloud.com',
  'music.apple.com',
  'deezer.com',
  'tidal.com',
  'tiktok.com',
  'www.tiktok.com',
];

const AUDIO_FILE_EXTENSIONS = ['.mp3', '.ogg', '.aac', '.wav', '.flac', '.opus', '.m4a', '.m3u8', '.mpd', '.webm'];
const BLOCKED_PAGE_EXTENSIONS = ['.html', '.htm', '.php', '.asp', '.aspx', '.jsp', '.xhtml'];

function readClientEnv(key: string): string {
  try {
    const metaEnv = (import.meta as unknown as { env?: Record<string, string | undefined> }).env;
    if (metaEnv && typeof metaEnv[key] === 'string') {
      return metaEnv[key]!.trim();
    }
  } catch {
    // ignore outside Vite runtime
  }
  try {
    const procEnv = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
    if (procEnv && typeof procEnv[key] === 'string') {
      return procEnv[key]!.trim();
    }
  } catch {
    // ignore
  }
  return '';
}

export function normalizeCatalogText(value: string): string {
  return (value || '')
    .toLowerCase()
    .replace(/\(official.*?\)|\[official.*?\]|\(lyrics.*?\)|\(audio.*?\)|- topic/gi, ' ')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function tokenizeCatalogText(value: string): string[] {
  const norm = normalizeCatalogText(value);
  return norm ? norm.split(' ').filter((token) => token.length >= 2) : [];
}

export function isPlayableAudioStreamUrl(rawUrl: string | undefined | null, mimeType?: string): boolean {
  if (typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('blob:')) return true;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
  if (parsed.username || parsed.password) return false;

  const hostname = parsed.hostname.toLowerCase();
  if (BLOCKED_PORTAL_HOSTS.some((blocked) => hostname === blocked || hostname.endsWith(`.${blocked}`))) {
    return false;
  }

  const pathname = parsed.pathname.toLowerCase();
  if (BLOCKED_PAGE_EXTENSIONS.some((ext) => pathname.endsWith(ext))) {
    return false;
  }

  const hasAudioExt = AUDIO_FILE_EXTENSIONS.some((ext) => pathname.endsWith(ext));
  if (hasAudioExt) return true;

  const formatParam = (parsed.searchParams.get('format') || parsed.searchParams.get('audioformat') || '').toLowerCase();
  const hasExplicitAudioFormatParam = /^(audio|mp3|mp31|mp32|ogg|aac|wav|flac|opus|m4a|m3u8|mpd|webm)$/.test(
    formatParam
  );

  // Reject bare root URLs ("/") unless explicit stream identifier + audio format query exists
  if (pathname === '/' || pathname === '') {
    const hasStreamIdParam = Boolean(
      parsed.searchParams.get('trackid') || parsed.searchParams.get('id') || parsed.searchParams.get('stream')
    );
    return hasExplicitAudioFormatParam && hasStreamIdParam;
  }

  if (hasExplicitAudioFormatParam) return true;

  if (typeof mimeType === 'string' && /^audio\//i.test(mimeType.trim())) {
    const lastSegment = pathname.split('/').filter(Boolean).pop() || '';
    const looksLikeWebArticle =
      pathname.includes('/about') || pathname.includes('/article') || pathname.includes('/watch');
    return !looksLikeWebArticle && lastSegment.length > 0;
  }

  return false;
}

export async function verifyRemoteStreamAvailability(
  audioUrl: string,
  timeoutMs: number = AVAILABILITY_TIMEOUT_MS
): Promise<TrackAvailabilityResult> {
  if (!isPlayableAudioStreamUrl(audioUrl)) {
    return {
      available: false,
      status: 'unavailable',
      reason: 'URL audio tidak valid atau bukan tautan stream audio langsung.',
    };
  }
  if (audioUrl.startsWith('blob:')) {
    return { available: true, status: 'playable' };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let response = await fetch(audioUrl, {
      method: 'HEAD',
      signal: controller.signal,
    });
    if (response.status === 405) {
      response = await fetch(audioUrl, {
        method: 'GET',
        headers: { Range: 'bytes=0-0' },
        signal: controller.signal,
      });
    }

    if (!response.ok && response.status !== 206) {
      return {
        available: false,
        status: 'unavailable',
        reason: `Stream audio tidak tersedia (HTTP ${response.status}).`,
      };
    }

    const contentType = (response.headers.get('content-type') || '').toLowerCase();
    if (contentType.startsWith('text/html') || contentType.includes('application/xhtml')) {
      return {
        available: false,
        status: 'rejected_by_policy',
        reason: 'Endpoint mengembalikan halaman web (HTML), bukan stream audio.',
      };
    }

    const lenHeader = response.headers.get('content-length');
    const contentLength = lenHeader ? Number(lenHeader) : undefined;
    return {
      available: true,
      status: 'playable',
      mimeType: contentType || undefined,
      contentLength: Number.isFinite(contentLength) ? contentLength : undefined,
    };
  } catch (err) {
    return {
      available: false,
      status: 'unavailable',
      reason:
        err instanceof Error && err.name === 'AbortError'
          ? 'Verifikasi stream audio timeout.'
          : 'Gagal memverifikasi ketersediaan stream audio.',
    };
  } finally {
    clearTimeout(timer);
  }
}

export function scoreTrackRelevance(track: NormalizedTrack, rawQuery: string): number {
  const normQuery = normalizeCatalogText(rawQuery);
  const normTitle = normalizeCatalogText(track.title);
  const normArtist = normalizeCatalogText(track.artist);
  if (!normQuery || !normTitle) return 0;

  let textScore = 0;
  if (normTitle === normQuery) textScore += 70;
  else if (normTitle.startsWith(normQuery)) textScore += 45;
  else if (normTitle.includes(normQuery)) textScore += 30;
  else if (normArtist && normArtist.includes(normQuery)) textScore += 20;

  const combined = `${normTitle} ${normArtist}`.trim();
  if (combined === normQuery) textScore += 25;

  const queryTokens = tokenizeCatalogText(normQuery);
  if (queryTokens.length > 0) {
    const titleTokens = new Set(tokenizeCatalogText(normTitle));
    const artistTokens = new Set(tokenizeCatalogText(normArtist));
    let matchedCount = 0;
    for (const token of queryTokens) {
      if (titleTokens.has(token)) {
        matchedCount += 1;
        textScore += 14;
      } else if (artistTokens.has(token)) {
        matchedCount += 1;
        textScore += 10;
      }
    }
    if (matchedCount === queryTokens.length) {
      textScore += 24;
    }
  }

  // Never boost completely unrelated tracks solely because they are playable or cleared.
  if (textScore <= 0) return 0;

  let score = textScore;
  if (track.playable && track.status === 'playable') score += 40;
  if (track.provider === 'local_authorized' && track.playable) score += 30;
  if (track.licenseInfo.commercialCleared) score += 15;
  return score;
}

export function computeTrackDeduplicationKey(track: NormalizedTrack): string {
  const normTitle = normalizeCatalogText(track.title);
  const normArtist = normalizeCatalogText(track.artist);
  const primaryArtist = normArtist.split(' ')[0] || 'unknown';
  if (!normTitle) {
    return `${track.provider}:${track.providerTrackId}`;
  }
  return `${normTitle}::${primaryArtist}`;
}

export function deduplicateAndRankTracks(
  tracks: NormalizedTrack[],
  query: string
): NormalizedTrack[] {
  const bestByKey = new Map<string, NormalizedTrack>();

  for (const rawTrack of tracks) {
    const relevanceScore = scoreTrackRelevance(rawTrack, query);
    const enriched: NormalizedTrack = { ...rawTrack, relevanceScore };
    const key = computeTrackDeduplicationKey(enriched);
    const existing = bestByKey.get(key);

    if (!existing) {
      bestByKey.set(key, enriched);
      continue;
    }

    // Do NOT merge distinct songs that share title+firstArtist word if artists clearly diverge or durations differ significantly (> 12s)
    const normExistingArtist = normalizeCatalogText(existing.artist);
    const normCandidateArtist = normalizeCatalogText(enriched.artist);
    const artistsCompatible =
      normExistingArtist === normCandidateArtist ||
      normExistingArtist.includes(normCandidateArtist) ||
      normCandidateArtist.includes(normExistingArtist);
    const durationsCompatible =
      existing.durationSec <= 0 ||
      enriched.durationSec <= 0 ||
      Math.abs(existing.durationSec - enriched.durationSec) <= 12;

    if (!artistsCompatible || !durationsCompatible) {
      const distinctKey = `${key}::${enriched.provider}:${enriched.providerTrackId}`;
      bestByKey.set(distinctKey, enriched);
      continue;
    }

    const existingPriority =
      (existing.playable && existing.status === 'playable' ? 1000 : 0) +
      (existing.provider === 'local_authorized' && existing.playable ? 300 : 0) +
      (existing.licenseInfo.commercialCleared ? 200 : 0) +
      (existing.relevanceScore ?? 0);
    const candidatePriority =
      (enriched.playable && enriched.status === 'playable' ? 1000 : 0) +
      (enriched.provider === 'local_authorized' && enriched.playable ? 300 : 0) +
      (enriched.licenseInfo.commercialCleared ? 200 : 0) +
      (enriched.relevanceScore ?? 0);

    if (candidatePriority > existingPriority) {
      bestByKey.set(key, enriched);
    }
  }

  return Array.from(bestByKey.values()).sort((a, b) => {
    if (a.playable !== b.playable) return a.playable ? -1 : 1;
    const aLocal = a.provider === 'local_authorized' && a.playable;
    const bLocal = b.provider === 'local_authorized' && b.playable;
    if (aLocal !== bLocal) return aLocal ? -1 : 1;
    if (a.licenseInfo.commercialCleared !== b.licenseInfo.commercialCleared) {
      return a.licenseInfo.commercialCleared ? -1 : 1;
    }
    return (b.relevanceScore ?? 0) - (a.relevanceScore ?? 0);
  });
}

// ============================================================================
// 1. Project Backend Licensed Catalog Adapter (/api/music/*)
// ============================================================================
export class BackendMusicCatalogAdapter implements MusicCatalogAdapter {
  public readonly id: MusicProviderId = 'backend_catalog';
  public readonly displayName = 'Katalog Resmi (Backend)';
  public readonly kind: MusicProviderKind = 'backend_proxy';

  private resolveBaseUrl(context: MusicCatalogContext): string {
    return (context.backendUrl ?? readClientEnv('VITE_MUSIC_BACKEND_URL')).replace(/\/+$/, '');
  }

  getProviderStatus(context: MusicCatalogContext): MusicProviderStatus {
    const baseUrl = this.resolveBaseUrl(context);
    const configured = Boolean(baseUrl && /^https?:\/\//i.test(baseUrl));
    return {
      id: this.id,
      name: this.displayName,
      kind: this.kind,
      configured,
      enabled: configured,
      supportsPlayableAudio: true,
      requiresCommercialLicense: true,
      statusText: configured
        ? 'Terhubung ke backend katalog proyek'
        : 'Backend katalog belum dikonfigurasi (VITE_MUSIC_BACKEND_URL)',
    };
  }

  private mapDtoToTrack(dto: BackendMusicTrackDto): NormalizedTrack {
    const durationSec =
      typeof dto.durationSec === 'number' && Number.isFinite(dto.durationSec) && dto.durationSec > 0
        ? Math.round(dto.durationSec)
        : 0;
    const hasKnownDuration = durationSec > 0;
    const isShortClip = hasKnownDuration && durationSec < MIN_FULL_LENGTH_DURATION_SEC;
    const hasValidDuration = hasKnownDuration && durationSec >= MIN_FULL_LENGTH_DURATION_SEC;
    const validStreamUrl =
      hasValidDuration && dto.playable && dto.audioUrl && isPlayableAudioStreamUrl(dto.audioUrl, dto.mimeType)
        ? dto.audioUrl.trim()
        : undefined;
    const commercialCleared = dto.commercialCleared === true;
    const status: CanonicalTrackStatus = isShortClip
      ? 'rejected_by_policy'
      : !hasKnownDuration
      ? 'metadata_only'
      : validStreamUrl
      ? commercialCleared
        ? 'playable'
        : 'rejected_by_policy'
      : dto.availability === 'requires_auth'
      ? 'pending_authorization'
      : dto.availability === 'unavailable'
      ? 'unavailable'
      : 'metadata_only';
    const playable = status === 'playable' && Boolean(validStreamUrl) && hasValidDuration;
    const attributionText =
      dto.attributionText ||
      `${dto.title} — ${dto.artist} (${dto.licenseName || 'Licensed Broadcast Audio'})`;

    return {
      trackId: `backend_${dto.trackId}`,
      provider: 'backend_catalog',
      providerTrackId: dto.trackId,
      title: dto.title.trim(),
      artist: dto.artist.trim() || 'Unknown Artist',
      album: dto.album?.trim() || undefined,
      durationSec,
      durationSource: hasKnownDuration ? 'provider_metadata' : 'unknown',
      coverArtUrl: dto.coverArtUrl,
      externalUrl: dto.externalUrl,
      playbackSource: validStreamUrl && playable
        ? { audioUrl: validStreamUrl, mimeType: dto.mimeType, streamVerified: true }
        : undefined,
      attribution: attributionText,
      licenseInfo: {
        licenseName: dto.licenseName || (commercialCleared ? 'Commercial Broadcast Cleared' : 'Unverified License'),
        licenseUrl: dto.licenseUrl,
        commercialCleared,
        isPreviewClip: isShortClip || undefined,
        attributionRequired: true,
        attributionText,
      },
      availability: playable
        ? 'available'
        : status === 'rejected_by_policy'
        ? 'policy_blocked'
        : status === 'metadata_only'
        ? 'metadata_only'
        : dto.availability || 'unavailable',
      status,
      playable,
      unavailabilityReason: isShortClip
        ? `Durasi trek ${durationSec} detik kurang dari minimum full-length (${MIN_FULL_LENGTH_DURATION_SEC} detik).`
        : !hasKnownDuration
        ? 'Durasi trek backend tidak tersedia dari metadata sehingga tidak diputar pada siaran LIVE.'
        : dto.unavailabilityReason,
    };
  }

  async search(query: string, context: MusicCatalogContext): Promise<NormalizedTrack[]> {
    const baseUrl = this.resolveBaseUrl(context);
    if (!baseUrl || !query.trim()) return [];

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), SEARCH_TIMEOUT_MS);
    try {
      const url = new URL(`${baseUrl}/api/music/search`);
      url.searchParams.set('q', query.trim());
      url.searchParams.set('limit', '8');
      const res = await fetch(url.toString(), { signal: controller.signal });
      if (!res.ok) return [];
      const payload = (await res.json()) as BackendMusicSearchResponse;
      if (!Array.isArray(payload?.items)) return [];
      return payload.items
        .filter((item) => item && item.trackId && item.title)
        .map((item) => this.mapDtoToTrack(item));
    } catch {
      return [];
    } finally {
      clearTimeout(timer);
    }
  }

  async getTrackDetails(trackId: string, context: MusicCatalogContext): Promise<NormalizedTrack | null> {
    const baseUrl = this.resolveBaseUrl(context);
    if (!baseUrl || !trackId.trim()) return null;
    const rawId = trackId.replace(/^backend_/, '');
    try {
      const res = await fetch(`${baseUrl}/api/music/tracks/${encodeURIComponent(rawId)}`);
      if (!res.ok) return null;
      const dto = (await res.json()) as BackendMusicTrackDto;
      if (!dto?.trackId || !dto?.title) return null;
      return this.mapDtoToTrack(dto);
    } catch {
      return null;
    }
  }

  async resolvePlayableSource(
    trackId: string,
    context: MusicCatalogContext
  ): Promise<PlayableSourceResolution> {
    const baseUrl = this.resolveBaseUrl(context);
    if (!baseUrl) {
      return {
        resolved: false,
        status: 'pending_authorization',
        reason: 'Backend katalog proyek belum dikonfigurasi.',
      };
    }
    const rawId = trackId.replace(/^backend_/, '');
    try {
      const res = await fetch(`${baseUrl}/api/music/tracks/${encodeURIComponent(rawId)}/source`);
      if (!res.ok) {
        return {
          resolved: false,
          status: 'unavailable',
          reason: `Gagal memperoleh sumber audio backend (HTTP ${res.status}).`,
        };
      }
      const data = (await res.json()) as BackendMusicSourceResponse;
      if (!data.available || !data.audioUrl || !isPlayableAudioStreamUrl(data.audioUrl, data.mimeType)) {
        return {
          resolved: false,
          status: 'unavailable',
          reason: data.reason || 'Sumber stream audio backend belum tersedia.',
        };
      }
      if (data.commercialCleared === false) {
        return {
          resolved: false,
          status: 'rejected_by_policy',
          reason: 'Lisensi trek backend belum lolos clearance siaran komersial.',
        };
      }
      return {
        resolved: true,
        status: 'playable',
        audioUrl: data.audioUrl,
        mimeType: data.mimeType,
      };
    } catch {
      return {
        resolved: false,
        status: 'unavailable',
        reason: 'Koneksi ke backend katalog gagal.',
      };
    }
  }

  validatePlaybackRights(track: NormalizedTrack): RightsValidationResult {
    if (!track.licenseInfo.commercialCleared) {
      return {
        allowed: false,
        status: 'rejected_by_policy',
        commercialCleared: false,
        reason: 'Trek tidak memiliki clearance hak siar komersial.',
      };
    }
    if (
      track.durationSource !== 'provider_metadata' ||
      !Number.isFinite(track.durationSec) ||
      track.durationSec < MIN_FULL_LENGTH_DURATION_SEC
    ) {
      return {
        allowed: false,
        status: track.durationSec > 0 ? 'rejected_by_policy' : 'metadata_only',
        commercialCleared: true,
        reason:
          track.durationSec > 0
            ? `Durasi trek (${track.durationSec} detik) kurang dari minimum ${MIN_FULL_LENGTH_DURATION_SEC} detik.`
            : 'Durasi trek tidak diketahui dari metadata provider.',
      };
    }
    if (!isPlayableAudioStreamUrl(track.playbackSource?.audioUrl, track.playbackSource?.mimeType)) {
      return {
        allowed: false,
        status: 'unavailable',
        commercialCleared: true,
        reason: 'Sumber audio terverifikasi tidak ditemukan.',
      };
    }
    return { allowed: true, status: 'playable', commercialCleared: true };
  }

  getAttribution(track: NormalizedTrack): string {
    return track.licenseInfo.attributionText || track.attribution;
  }

  async getAvailability(
    track: NormalizedTrack,
    context: MusicCatalogContext
  ): Promise<TrackAvailabilityResult> {
    if (!track.playbackSource?.audioUrl) {
      return { available: false, status: 'pending_source', reason: 'URL audio belum tersedia.' };
    }
    if (context.verifyRemoteStreamAvailability === false) {
      return {
        available: isPlayableAudioStreamUrl(track.playbackSource.audioUrl, track.playbackSource.mimeType),
        status: track.status,
      };
    }
    return verifyRemoteStreamAvailability(track.playbackSource.audioUrl);
  }
}

// ============================================================================
// 2. Jamendo Official API v3 Adapter (Commercial / CC Cleared)
// ============================================================================
interface JamendoApiTrack {
  id: string;
  name: string;
  duration?: number | string;
  artist_name?: string;
  album_name?: string;
  album_image?: string;
  image?: string;
  audio?: string;
  audiodownload?: string;
  shareurl?: string;
  license_ccurl?: string;
  licenses?: {
    ccnc?: unknown;
    ccnd?: unknown;
    ccsa?: unknown;
    cczero?: unknown;
  };
}

export class JamendoCatalogAdapter implements MusicCatalogAdapter {
  public readonly id: MusicProviderId = 'jamendo';
  public readonly displayName = 'Jamendo Catalog';
  public readonly kind: MusicProviderKind = 'licensed_playable';

  private resolveClientId(context: MusicCatalogContext): string {
    return (context.jamendoClientId ?? readClientEnv('VITE_JAMENDO_CLIENT_ID')).trim();
  }

  getProviderStatus(context: MusicCatalogContext): MusicProviderStatus {
    const clientId = this.resolveClientId(context);
    const configured = Boolean(clientId);
    return {
      id: this.id,
      name: this.displayName,
      kind: this.kind,
      configured,
      enabled: configured,
      supportsPlayableAudio: true,
      requiresCommercialLicense: true,
      statusText: configured
        ? 'Client ID Jamendo terkonfigurasi'
        : 'Membutuhkan Client ID Jamendo milik proyek (VITE_JAMENDO_CLIENT_ID)',
    };
  }

  private mapJamendoTrack(
    raw: JamendoApiTrack,
    context: MusicCatalogContext
  ): NormalizedTrack {
    const trimmedLicenseUrl = typeof raw.license_ccurl === 'string' ? raw.license_ccurl.trim() : '';
    const lowerUrl = trimmedLicenseUrl.toLowerCase();
    const hasLicensesObj =
      typeof raw.licenses === 'object' && raw.licenses !== null && !Array.isArray(raw.licenses);
    const isNcFlag =
      hasLicensesObj &&
      (raw.licenses!.ccnc === true || raw.licenses!.ccnc === 'true' || raw.licenses!.ccnc === 1);
    const isNdFlag =
      hasLicensesObj &&
      (raw.licenses!.ccnd === true || raw.licenses!.ccnd === 'true' || raw.licenses!.ccnd === 1);
    const isCczeroTrue = hasLicensesObj && raw.licenses!.cczero === true;

    const isNonCommercial =
      isNcFlag || lowerUrl.includes('-nc') || lowerUrl.includes('/by-nc');
    const isNoDerivatives =
      isNdFlag || lowerUrl.includes('-nd') || lowerUrl.includes('/by-nd');

    const urlClassification = trimmedLicenseUrl
      ? classifyCommercialCcLicenseUrl(trimmedLicenseUrl)
      : null;

    // Jika license_ccurl ada, URL harus lolos validasi ketat; cczero===true hanya berlaku jika license_ccurl kosong.
    const ccClearedByMetadata =
      !isNonCommercial &&
      !isNoDerivatives &&
      (trimmedLicenseUrl ? Boolean(urlClassification?.cleared) : isCczeroTrue);

    const isCommercialCleared =
      context.jamendoCommercialLicensed === true || ccClearedByMetadata;

    const durationSec =
      typeof raw.duration === 'number' && Number.isFinite(raw.duration) && raw.duration > 0
        ? Math.round(raw.duration)
        : 0;
    const hasKnownDuration = durationSec > 0;
    const isShortClip = hasKnownDuration && durationSec < MIN_FULL_LENGTH_DURATION_SEC;
    const hasValidDuration = hasKnownDuration && durationSec >= MIN_FULL_LENGTH_DURATION_SEC;
    const audioUrl =
      isCommercialCleared && hasValidDuration && raw.audio && isPlayableAudioStreamUrl(raw.audio, 'audio/mpeg')
        ? raw.audio
        : undefined;
    const status: CanonicalTrackStatus = !isCommercialCleared || isShortClip
      ? 'rejected_by_policy'
      : !hasKnownDuration
      ? 'metadata_only'
      : audioUrl
      ? 'playable'
      : 'unavailable';

    const title = (raw.name || '').trim() || 'Untitled Track';
    const artist = (raw.artist_name || '').trim() || 'Jamendo Artist';
    const licenseName = isNonCommercial
      ? 'CC BY-NC (Non-Commercial)'
      : isNoDerivatives
      ? 'CC BY-ND (No Derivatives)'
      : urlClassification?.kind === 'pdm'
      ? 'Public Domain Mark 1.0'
      : !isCommercialCleared
      ? 'Unrecognized / Unverified CC License'
      : urlClassification?.kind === 'cc0' || (isCczeroTrue && !trimmedLicenseUrl)
      ? 'CC0 Public Domain'
      : urlClassification?.kind === 'cc_by'
      ? 'CC BY (Jamendo)'
      : urlClassification?.kind === 'cc_by_sa'
      ? 'CC BY-SA (Jamendo)'
      : 'Jamendo / Creative Commons Commercial';
    const attributionText = `${title} — ${artist} (${licenseName} · Jamendo)`;

    return {
      trackId: `jamendo_${raw.id}`,
      provider: 'jamendo',
      providerTrackId: String(raw.id),
      title,
      artist,
      album: raw.album_name?.trim() || undefined,
      durationSec,
      durationSource: hasKnownDuration ? 'provider_metadata' : 'unknown',
      coverArtUrl: raw.album_image || raw.image || undefined,
      externalUrl: raw.shareurl || undefined,
      playbackSource: status === 'playable' && audioUrl
        ? { audioUrl, mimeType: 'audio/mpeg', streamVerified: true }
        : undefined,
      attribution: attributionText,
      licenseInfo: {
        licenseName,
        licenseUrl: trimmedLicenseUrl || undefined,
        commercialCleared: isCommercialCleared,
        isPreviewClip: isShortClip || undefined,
        attributionRequired: true,
        attributionText,
      },
      availability:
        status === 'playable'
          ? 'available'
          : status === 'rejected_by_policy'
          ? 'policy_blocked'
          : status === 'metadata_only'
          ? 'metadata_only'
          : 'unavailable',
      status,
      playable: status === 'playable',
      unavailabilityReason: isShortClip
        ? `Durasi trek Jamendo (${durationSec} detik) kurang dari minimum full-length (${MIN_FULL_LENGTH_DURATION_SEC} detik).`
        : !isCommercialCleared
        ? isNoDerivatives
          ? 'Trek Jamendo berlisensi No-Derivatives (CC-ND) tidak dapat disinkronkan ke siaran tanpa lisensi komersial.'
          : isNonCommercial
          ? 'Trek Jamendo berlisensi Non-Commercial (CC-NC) ditolak untuk siaran komersial.'
          : urlClassification?.kind === 'pdm'
          ? 'Public Domain Mark (PDM 1.0) bukan lisensi CC komersial terverifikasi.'
          : 'URL atau metadata lisensi Jamendo tidak masuk daftar CC komersial terverifikasi (CC0 / CC BY / CC BY-SA).'
        : !hasKnownDuration
        ? 'Durasi trek Jamendo tidak tersedia dari metadata sehingga tidak diputar pada siaran LIVE.'
        : !audioUrl
        ? 'URL stream Jamendo tidak tersedia.'
        : undefined,
    };
  }

  async search(query: string, context: MusicCatalogContext): Promise<NormalizedTrack[]> {
    const clientId = this.resolveClientId(context);
    if (!clientId || !query.trim()) return [];

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), SEARCH_TIMEOUT_MS);
    try {
      const url = new URL('https://api.jamendo.com/v3.0/tracks/');
      url.searchParams.set('client_id', clientId);
      url.searchParams.set('format', 'json');
      url.searchParams.set('limit', '8');
      url.searchParams.set('search', query.trim());
      url.searchParams.set('include', 'licenses');
      url.searchParams.set('audioformat', 'mp32');

      const res = await fetch(url.toString(), { signal: controller.signal });
      if (!res.ok) return [];
      const payload = (await res.json()) as { results?: JamendoApiTrack[] };
      if (!Array.isArray(payload?.results)) return [];
      return payload.results
        .filter((item) => item && item.id && item.name)
        .map((item) => this.mapJamendoTrack(item, context));
    } catch {
      return [];
    } finally {
      clearTimeout(timer);
    }
  }

  async getTrackDetails(trackId: string, context: MusicCatalogContext): Promise<NormalizedTrack | null> {
    const clientId = this.resolveClientId(context);
    if (!clientId) return null;
    const rawId = trackId.replace(/^jamendo_/, '');
    try {
      const url = new URL('https://api.jamendo.com/v3.0/tracks/');
      url.searchParams.set('client_id', clientId);
      url.searchParams.set('format', 'json');
      url.searchParams.set('id', rawId);
      url.searchParams.set('include', 'licenses');
      url.searchParams.set('audioformat', 'mp32');
      const res = await fetch(url.toString());
      if (!res.ok) return null;
      const payload = (await res.json()) as { results?: JamendoApiTrack[] };
      const first = payload?.results?.[0];
      return first ? this.mapJamendoTrack(first, context) : null;
    } catch {
      return null;
    }
  }

  async resolvePlayableSource(
    trackId: string,
    context: MusicCatalogContext
  ): Promise<PlayableSourceResolution> {
    const track = await this.getTrackDetails(trackId, context);
    if (!track) {
      return { resolved: false, status: 'unavailable', reason: 'Detail trek Jamendo tidak ditemukan.' };
    }
    const rights = this.validatePlaybackRights(track);
    if (!rights.allowed) {
      return { resolved: false, status: rights.status, reason: rights.reason };
    }
    return {
      resolved: true,
      status: 'playable',
      audioUrl: track.playbackSource?.audioUrl,
      mimeType: track.playbackSource?.mimeType || 'audio/mpeg',
    };
  }

  validatePlaybackRights(track: NormalizedTrack): RightsValidationResult {
    if (!track.licenseInfo.commercialCleared) {
      return {
        allowed: false,
        status: 'rejected_by_policy',
        commercialCleared: false,
        reason: 'Lisensi Non-Commercial tidak diperbolehkan tanpa perjanjian B2B Jamendo Licensing.',
      };
    }
    if (track.licenseInfo.licenseUrl && !isCommercialClearedLicenseUrl(track.licenseInfo.licenseUrl)) {
      return {
        allowed: false,
        status: 'rejected_by_policy',
        commercialCleared: false,
        reason: 'URL lisensi Jamendo tidak lolos validasi CC komersial resmi.',
      };
    }
    if (
      track.durationSource !== 'provider_metadata' ||
      !Number.isFinite(track.durationSec) ||
      track.durationSec < MIN_FULL_LENGTH_DURATION_SEC
    ) {
      return {
        allowed: false,
        status: track.durationSec > 0 ? 'rejected_by_policy' : 'metadata_only',
        commercialCleared: true,
        reason:
          track.durationSec > 0
            ? `Durasi trek Jamendo (${track.durationSec} detik) kurang dari minimum ${MIN_FULL_LENGTH_DURATION_SEC} detik.`
            : 'Durasi trek Jamendo tidak diketahui dari metadata.',
      };
    }
    if (!isPlayableAudioStreamUrl(track.playbackSource?.audioUrl, track.playbackSource?.mimeType)) {
      return {
        allowed: false,
        status: 'unavailable',
        commercialCleared: true,
        reason: 'URL stream Jamendo tidak tersedia atau tidak valid.',
      };
    }
    return { allowed: true, status: 'playable', commercialCleared: true };
  }

  getAttribution(track: NormalizedTrack): string {
    return track.attribution;
  }

  async getAvailability(
    track: NormalizedTrack,
    context: MusicCatalogContext
  ): Promise<TrackAvailabilityResult> {
    if (!track.playbackSource?.audioUrl) {
      return { available: false, status: 'unavailable', reason: 'Stream audio Jamendo kosong.' };
    }
    if (context.verifyRemoteStreamAvailability === false) {
      return { available: true, status: 'playable', mimeType: 'audio/mpeg' };
    }
    return verifyRemoteStreamAvailability(track.playbackSource.audioUrl);
  }
}

// ============================================================================
// 3. Internet Archive Open CC / Public Domain Music Adapter (Zero-Key Public)
// ============================================================================
export type CommercialCcLicenseKind = 'cc0' | 'cc_by' | 'cc_by_sa' | 'pdm' | 'rejected';

const CANONICAL_CC_LICENSE_PATTERNS: Array<{
  kind: 'cc0' | 'cc_by' | 'cc_by_sa' | 'pdm';
  label: string;
  pattern: RegExp;
}> = [
  {
    kind: 'cc0',
    label: 'CC0 Public Domain',
    pattern: /^\/publicdomain\/zero\/1\.0\/?$/i,
  },
  {
    kind: 'cc_by',
    label: 'CC BY',
    pattern: /^\/licenses\/by\/(1\.0|2\.0|2\.1|2\.5|3\.0|4\.0)\/?$/i,
  },
  {
    kind: 'cc_by_sa',
    label: 'CC BY-SA',
    pattern: /^\/licenses\/by-sa\/(1\.0|2\.0|2\.1|2\.5|3\.0|4\.0)\/?$/i,
  },
  {
    kind: 'pdm',
    label: 'Public Domain Mark 1.0',
    pattern: /^\/publicdomain\/mark\/1\.0\/?$/i,
  },
];

export function classifyCommercialCcLicenseUrl(
  rawLicenseUrl: string | undefined | null
): { cleared: boolean; kind: CommercialCcLicenseKind; label: string } {
  if (typeof rawLicenseUrl !== 'string') {
    return { cleared: false, kind: 'rejected', label: 'Unverified License' };
  }
  const trimmed = rawLicenseUrl.trim();
  if (!trimmed) {
    return { cleared: false, kind: 'rejected', label: 'Unverified License' };
  }
  if (/[\s\\?#%]/.test(trimmed) || trimmed.includes('..')) {
    return { cleared: false, kind: 'rejected', label: 'Unrecognized / Unverified CC License' };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { cleared: false, kind: 'rejected', label: 'Unrecognized / Unverified CC License' };
  }

  const rawAuthorityMatch = /^https:\/\/([^/]+)(?:\/|$)/i.exec(trimmed);
  if (
    !rawAuthorityMatch ||
    rawAuthorityMatch[1].toLowerCase() !== 'creativecommons.org' ||
    parsed.protocol !== 'https:' ||
    parsed.hostname.toLowerCase() !== 'creativecommons.org' ||
    parsed.host.toLowerCase() !== 'creativecommons.org' ||
    parsed.port !== '' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.search !== '' ||
    parsed.hash !== ''
  ) {
    return { cleared: false, kind: 'rejected', label: 'Unrecognized / Unverified CC License' };
  }

  const pathname = parsed.pathname;
  if (!pathname || pathname.includes('//')) {
    return { cleared: false, kind: 'rejected', label: 'Unrecognized / Unverified CC License' };
  }

  for (const entry of CANONICAL_CC_LICENSE_PATTERNS) {
    if (entry.pattern.test(pathname)) {
      if (entry.kind === 'pdm') {
        return { cleared: false, kind: 'pdm', label: entry.label };
      }
      return { cleared: true, kind: entry.kind, label: entry.label };
    }
  }

  return { cleared: false, kind: 'rejected', label: 'Unrecognized / Unverified CC License' };
}

export function isCommercialClearedLicenseUrl(rawLicenseUrl: string | undefined | null): boolean {
  return classifyCommercialCcLicenseUrl(rawLicenseUrl).cleared;
}

export function parseArchiveDurationSeconds(raw: unknown): number {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0 ? Math.round(raw) : 0;
  }
  if (typeof raw !== 'string') return 0;
  const trimmed = raw.trim();
  if (!trimmed) return 0;

  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const val = Number(trimmed);
    return Number.isFinite(val) && val > 0 ? Math.round(val) : 0;
  }

  const parts = trimmed.split(':');
  if (parts.length === 2) {
    if (!/^\d+$/.test(parts[0]) || !/^\d+(?:\.\d+)?$/.test(parts[1])) return 0;
    const mins = Number(parts[0]);
    const secs = Number(parts[1]);
    if (!Number.isFinite(mins) || !Number.isFinite(secs) || secs >= 60) return 0;
    const total = mins * 60 + secs;
    return Number.isFinite(total) && total > 0 ? Math.round(total) : 0;
  }

  if (parts.length === 3) {
    if (!/^\d+$/.test(parts[0]) || !/^\d+$/.test(parts[1]) || !/^\d+(?:\.\d+)?$/.test(parts[2])) {
      return 0;
    }
    const hrs = Number(parts[0]);
    const mins = Number(parts[1]);
    const secs = Number(parts[2]);
    if (!Number.isFinite(hrs) || !Number.isFinite(mins) || !Number.isFinite(secs)) return 0;
    if (mins >= 60 || secs >= 60) return 0;
    const total = hrs * 3600 + mins * 60 + secs;
    return Number.isFinite(total) && total > 0 ? Math.round(total) : 0;
  }

  return 0;
}

interface ArchiveSearchDoc {
  identifier?: string;
  title?: string;
  creator?: string | string[];
  licenseurl?: string;
}

interface ArchiveFileMeta {
  name?: string;
  format?: string;
  length?: string | number;
  size?: string | number;
  title?: string;
  artist?: string;
}

export class InternetArchiveMusicAdapter implements MusicCatalogAdapter {
  public readonly id: MusicProviderId = 'internet_archive';
  public readonly displayName = 'Open CC Archive';
  public readonly kind: MusicProviderKind = 'open_cc_playable';

  getProviderStatus(context: MusicCatalogContext): MusicProviderStatus {
    const enabled = context.enableOpenCcCatalog === true;
    return {
      id: this.id,
      name: this.displayName,
      kind: this.kind,
      configured: true,
      enabled,
      supportsPlayableAudio: true,
      requiresCommercialLicense: false,
      statusText: enabled
        ? 'Aktif (CC0 / CC BY / CC BY-SA)'
        : 'Nonaktif (opsional fallback CC bebas royalti)',
    };
  }

  async search(query: string, context: MusicCatalogContext): Promise<NormalizedTrack[]> {
    if (context.enableOpenCcCatalog !== true) return [];
    const tokens = tokenizeCatalogText(query);
    if (tokens.length === 0) return [];

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), SEARCH_TIMEOUT_MS);
    try {
      const fetchDocs = async (termQuery: string): Promise<ArchiveSearchDoc[]> => {
        const searchUrl = new URL('https://archive.org/advancedsearch.php');
        searchUrl.searchParams.set(
          'q',
          `mediatype:(audio) AND (${termQuery}) AND (licenseurl:(*licenses/by/* OR *publicdomain/zero* OR *licenses/by-sa*))`
        );
        searchUrl.searchParams.set('fl[]', 'identifier,title,creator,licenseurl');
        searchUrl.searchParams.set('rows', '8');
        searchUrl.searchParams.set('page', '1');
        searchUrl.searchParams.set('output', 'json');

        const res = await fetch(searchUrl.toString(), { signal: controller.signal });
        if (!res.ok) {
          throw new Error(`Katalog Open CC Archive membalas HTTP ${res.status}.`);
        }
        const payload = (await res.json()) as { response?: { docs?: ArchiveSearchDoc[] } };
        return Array.isArray(payload?.response?.docs) ? payload.response!.docs! : [];
      };

      const strictTerm = tokens.slice(0, 4).join(' AND ');
      let docs = await fetchDocs(strictTerm);
      if (docs.length === 0 && tokens.length >= 2) {
        const relaxedTerm = tokens.slice(0, 3).join(' OR ');
        docs = await fetchDocs(relaxedTerm);
      }

      const candidateDocs = docs
        .filter((doc) => doc?.identifier && doc?.title)
        .slice(0, 6);
      if (candidateDocs.length === 0) return [];

      const settled = await Promise.allSettled(
        candidateDocs.map((doc) =>
          this.fetchArchiveItemAsTrack(doc.identifier!, query, doc, context, controller.signal)
        )
      );
      const tracks: NormalizedTrack[] = [];
      const candidateErrors: unknown[] = [];
      let fulfilledCount = 0;

      for (const result of settled) {
        if (result.status === 'fulfilled') {
          fulfilledCount += 1;
          if (result.value) {
            tracks.push(result.value);
          }
        } else {
          candidateErrors.push(result.reason);
        }
      }

      if (tracks.length > 0) {
        return tracks;
      }
      if (fulfilledCount === 0 && candidateErrors.length > 0) {
        throw new Error(sanitizeProviderFailureReason(candidateErrors[0]));
      }
      return [];
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') {
        throw new Error('Permintaan katalog Open CC Archive melewati batas waktu.');
      }
      throw error instanceof Error
        ? error
        : new Error('Permintaan katalog Open CC Archive gagal.');
    } finally {
      clearTimeout(timer);
    }
  }

  private async fetchArchiveItemAsTrack(
    identifier: string,
    query: string,
    docHint?: ArchiveSearchDoc,
    _context?: MusicCatalogContext,
    signal?: AbortSignal
  ): Promise<NormalizedTrack | null> {
    try {
      const metaRes = await fetch(
        `https://archive.org/metadata/${encodeURIComponent(identifier)}`,
        signal ? { signal } : undefined
      );
      if (!metaRes.ok) {
        const isNormalItemAbsence =
          metaRes.status === 404 ||
          metaRes.status === 410 ||
          metaRes.status === 403 ||
          metaRes.status === 451;
        if (isNormalItemAbsence) return null;
        throw new Error(`Endpoint metadata Open CC Archive membalas HTTP ${metaRes.status}.`);
      }
      const metaJson = (await metaRes.json()) as {
        metadata?: {
          title?: string;
          creator?: string | string[];
          licenseurl?: string;
          runtime?: string | number;
          subject?: string | string[];
        };
        files?: ArchiveFileMeta[];
      };

      const licenseUrl = (metaJson?.metadata?.licenseurl || docHint?.licenseurl || '').trim();
      const licenseClass = classifyCommercialCcLicenseUrl(licenseUrl);

      const files = Array.isArray(metaJson?.files) ? metaJson.files : [];
      const audioFiles = files.filter(
        (f) => typeof f.name === 'string' && /\.(ogg|m4a|flac|mp3|wav|aac|opus)$/i.test(f.name)
      );
      const audioFile =
        audioFiles.find(
          (f) => /\.mp3$/i.test(f.name!) && (f.format || '').toLowerCase().includes('mp3')
        ) ||
        audioFiles.find((f) => /\.(ogg|m4a|flac|mp3)$/i.test(f.name!)) ||
        audioFiles[0];
      if (!audioFile?.name) return null;

      const rawCreator = metaJson?.metadata?.creator ?? docHint?.creator;
      const artist = Array.isArray(rawCreator)
        ? String(rawCreator[0] || 'CC Creator').trim() || 'CC Creator'
        : String(rawCreator || 'CC Creator').trim();
      const title = String(audioFile.title || metaJson?.metadata?.title || docHint?.title || identifier).trim();

      // Guard relevance strictly so unrelated netlabel compilations do not hijack missing song searches
      const queryTokens = tokenizeCatalogText(query);
      const hayTokens = new Set(tokenizeCatalogText(`${title} ${artist}`));
      const overlap = queryTokens.filter((t) => hayTokens.has(t)).length;
      if (queryTokens.length >= 2 && overlap < Math.ceil(queryTokens.length * 0.5)) {
        return null;
      }
      if (queryTokens.length === 1 && overlap === 0) {
        return null;
      }

      const encodedFileName = audioFile.name
        .split('/')
        .map((seg) => encodeURIComponent(seg))
        .join('/');
      const audioUrl = `https://archive.org/download/${encodeURIComponent(identifier)}/${encodedFileName}`;
      if (!isPlayableAudioStreamUrl(audioUrl, 'audio/mpeg')) return null;

      // Jangan pernah menggunakan field ukuran byte (`size` / `item_size`) sebagai durasi.
      const fileDurationSec = parseArchiveDurationSeconds(audioFile.length);
      const runtimeDurationSec =
        fileDurationSec === 0 && audioFiles.length === 1
          ? parseArchiveDurationSeconds(metaJson?.metadata?.runtime)
          : 0;
      const normalizedDuration = fileDurationSec > 0 ? fileDurationSec : runtimeDurationSec;
      const hasKnownDuration = normalizedDuration > 0;
      const isShortClip = hasKnownDuration && normalizedDuration < MIN_FULL_LENGTH_DURATION_SEC;
      const hasValidDuration = hasKnownDuration && normalizedDuration >= MIN_FULL_LENGTH_DURATION_SEC;

      const licenseName =
        licenseClass.kind === 'cc0'
          ? 'CC0 Public Domain'
          : licenseClass.kind === 'cc_by_sa'
          ? 'CC BY-SA (Open CC)'
          : licenseClass.kind === 'cc_by'
          ? 'CC BY (Open CC)'
          : licenseClass.kind === 'pdm'
          ? 'Public Domain Mark 1.0'
          : 'Unrecognized / Unverified CC License';
      const attributionText = `${title} — ${artist} (${licenseName} · Internet Archive)`;
      const externalUrl = `https://archive.org/details/${encodeURIComponent(identifier)}`;

      const status: CanonicalTrackStatus = !licenseClass.cleared || isShortClip
        ? 'rejected_by_policy'
        : !hasKnownDuration
        ? 'metadata_only'
        : 'playable';
      const playable = status === 'playable' && licenseClass.cleared && hasValidDuration;

      return {
        trackId: `archive_${identifier}`,
        provider: 'internet_archive',
        providerTrackId: identifier,
        title,
        artist,
        durationSec: normalizedDuration,
        durationSource: hasKnownDuration ? 'provider_metadata' : 'unknown',
        externalUrl,
        playbackSource: playable
          ? {
              audioUrl,
              mimeType: audioFile.name.toLowerCase().endsWith('.ogg') ? 'audio/ogg' : 'audio/mpeg',
              streamVerified: false,
            }
          : undefined,
        attribution: attributionText,
        licenseInfo: {
          licenseName,
          licenseUrl: licenseUrl || undefined,
          commercialCleared: licenseClass.cleared,
          isPreviewClip: isShortClip || undefined,
          attributionRequired: true,
          attributionText,
        },
        availability: playable
          ? 'available'
          : status === 'rejected_by_policy'
          ? 'policy_blocked'
          : 'metadata_only',
        status,
        playable,
        unavailabilityReason: !licenseClass.cleared
          ? licenseClass.kind === 'pdm'
            ? 'Public Domain Mark (PDM 1.0) bukan lisensi CC0/CC BY/CC BY-SA yang terverifikasi komersial sehingga tidak diputar pada siaran LIVE.'
            : 'URL lisensi Internet Archive tidak masuk daftar CC komersial terverifikasi (CC0 / CC BY / CC BY-SA).'
          : isShortClip
          ? `Durasi audio Internet Archive (${normalizedDuration} detik) kurang dari minimum full-length (${MIN_FULL_LENGTH_DURATION_SEC} detik).`
          : !hasKnownDuration
          ? 'Durasi audio Internet Archive tidak tersedia dari metadata sehingga tidak diputar pada siaran LIVE.'
          : undefined,
      };
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') {
        throw new Error('Metadata Open CC Archive melewati batas waktu.');
      }
      throw new Error(sanitizeProviderFailureReason(error));
    }
  }

  async getTrackDetails(trackId: string, context: MusicCatalogContext): Promise<NormalizedTrack | null> {
    if (context.enableOpenCcCatalog !== true) return null;
    const rawId = trackId.replace(/^archive_/, '');
    try {
      return await this.fetchArchiveItemAsTrack(rawId, rawId, undefined, context);
    } catch {
      return null;
    }
  }

  async resolvePlayableSource(
    trackId: string,
    context: MusicCatalogContext
  ): Promise<PlayableSourceResolution> {
    const track = await this.getTrackDetails(trackId, context);
    if (!track || !track.playable || !track.playbackSource?.audioUrl || !this.validatePlaybackRights(track).allowed) {
      return {
        resolved: false,
        status: track?.status || 'unavailable',
        reason: track?.unavailabilityReason || 'Sumber audio Open CC tidak memenuhi lisensi atau durasi minimum.',
      };
    }
    return {
      resolved: true,
      status: 'playable',
      audioUrl: track.playbackSource.audioUrl,
      mimeType: track.playbackSource.mimeType || 'audio/mpeg',
    };
  }

  validatePlaybackRights(track: NormalizedTrack): RightsValidationResult {
    if (!isCommercialClearedLicenseUrl(track.licenseInfo.licenseUrl)) {
      return {
        allowed: false,
        status: 'rejected_by_policy',
        commercialCleared: false,
        reason: 'Lisensi bukan CC0 / CC BY / CC BY-SA resmi.',
      };
    }
    if (
      track.durationSource !== 'provider_metadata' ||
      !Number.isFinite(track.durationSec) ||
      track.durationSec < MIN_FULL_LENGTH_DURATION_SEC
    ) {
      return {
        allowed: false,
        status: track.durationSec > 0 ? 'rejected_by_policy' : 'metadata_only',
        commercialCleared: true,
        reason:
          track.durationSec > 0
            ? `Durasi trek (${track.durationSec} detik) kurang dari minimum ${MIN_FULL_LENGTH_DURATION_SEC} detik.`
            : 'Durasi trek Internet Archive tidak tersedia pada metadata.',
      };
    }
    if (!isPlayableAudioStreamUrl(track.playbackSource?.audioUrl, track.playbackSource?.mimeType)) {
      return {
        allowed: false,
        status: 'unavailable',
        commercialCleared: true,
        reason: 'URL stream Internet Archive tidak tersedia atau tidak valid.',
      };
    }
    return { allowed: true, status: 'playable', commercialCleared: true };
  }

  getAttribution(track: NormalizedTrack): string {
    return track.attribution;
  }

  async getAvailability(
    track: NormalizedTrack,
    context: MusicCatalogContext
  ): Promise<TrackAvailabilityResult> {
    if (!track.playbackSource?.audioUrl) {
      return { available: false, status: 'unavailable', reason: 'Stream audio kosong.' };
    }
    if (context.verifyRemoteStreamAvailability === false) {
      return { available: true, status: 'playable', mimeType: track.playbackSource.mimeType };
    }
    return verifyRemoteStreamAvailability(track.playbackSource.audioUrl);
  }
}

// ============================================================================
// 3b. Wikimedia Commons Open CC Audio Adapter (Zero-Key Full Audio Fallback)
// ============================================================================
interface WikimediaAudioPage {
  pageid?: number;
  title?: string;
  imageinfo?: Array<{
    url?: string;
    mime?: string;
    size?: number;
    duration?: number;
    extmetadata?: {
      Artist?: { value?: string };
      ObjectName?: { value?: string };
      LicenseShortName?: { value?: string };
      LicenseUrl?: { value?: string };
    };
  }>;
}

function stripHtmlTags(raw: string | undefined): string {
  if (!raw) return '';
  return raw.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

export class WikimediaCommonsMusicAdapter implements MusicCatalogAdapter {
  public readonly id: MusicProviderId = 'wikimedia_commons';
  public readonly displayName = 'Wikimedia Commons CC';
  public readonly kind: MusicProviderKind = 'open_cc_playable';

  getProviderStatus(context: MusicCatalogContext): MusicProviderStatus {
    const enabled = context.enableWikimediaCatalog === true;
    return {
      id: this.id,
      name: this.displayName,
      kind: this.kind,
      configured: true,
      enabled,
      supportsPlayableAudio: true,
      requiresCommercialLicense: false,
      statusText: enabled
        ? 'Aktif (CC0 / CC BY / CC BY-SA / Public Domain penuh tanpa API key)'
        : 'Nonaktif',
    };
  }

  private resolveWikimediaLicense(
    licenseUrl?: string,
    licenseShort?: string
  ): { cleared: boolean; kind: CommercialCcLicenseKind; label: string } {
    const trimmedUrl = (licenseUrl || '').trim();
    const trimmedShort = (licenseShort || '').trim();
    const lowerUrl = trimmedUrl.toLowerCase();
    const lowerShort = trimmedShort.toLowerCase();
    if (
      lowerUrl.includes('-nc') ||
      lowerUrl.includes('-nd') ||
      lowerShort.includes('-nc') ||
      lowerShort.includes('-nd') ||
      lowerShort.includes('non-commercial') ||
      lowerShort.includes('noncommercial') ||
      lowerShort.includes('no-derivatives') ||
      lowerShort.includes('noderivatives')
    ) {
      return { cleared: false, kind: 'rejected', label: trimmedShort || 'Restricted CC' };
    }

    // LicenseUrl resmi adalah syarat wajib clearance komersial; LicenseShortName hanya metadata tampilan.
    if (!trimmedUrl) {
      return {
        cleared: false,
        kind: 'rejected',
        label: trimmedShort || 'Unverified License (Missing LicenseUrl)',
      };
    }

    const urlClass = classifyCommercialCcLicenseUrl(trimmedUrl);
    if (urlClass.kind === 'pdm') {
      return { cleared: false, kind: 'pdm', label: 'Public Domain Mark 1.0' };
    }
    if (urlClass.cleared) {
      return { cleared: true, kind: urlClass.kind, label: urlClass.label };
    }
    return {
      cleared: false,
      kind: 'rejected',
      label: trimmedShort || 'Unrecognized / Unverified CC License URL',
    };
  }

  async search(query: string, context: MusicCatalogContext): Promise<NormalizedTrack[]> {
    if (context.enableWikimediaCatalog !== true) {
      return [];
    }
    const tokens = tokenizeCatalogText(query);
    if (tokens.length === 0) return [];

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), SEARCH_TIMEOUT_MS);
    try {
      const searchUrl = new URL('https://commons.wikimedia.org/w/api.php');
      searchUrl.searchParams.set('action', 'query');
      searchUrl.searchParams.set('generator', 'search');
      searchUrl.searchParams.set('gsrnamespace', '6');
      searchUrl.searchParams.set('gsrsearch', `filetype:audio ${tokens.slice(0, 5).join(' ')}`);
      searchUrl.searchParams.set('gsrlimit', '8');
      searchUrl.searchParams.set('prop', 'imageinfo');
      searchUrl.searchParams.set('iiprop', 'url|mime|size|duration|extmetadata');
      searchUrl.searchParams.set('format', 'json');
      searchUrl.searchParams.set('origin', '*');

      const res = await fetch(searchUrl.toString(), { signal: controller.signal });
      if (!res.ok) {
        throw new Error(`Katalog Wikimedia Commons membalas HTTP ${res.status}.`);
      }
      const payload = (await res.json()) as {
        query?: { pages?: Record<string, WikimediaAudioPage> };
      };
      const pages = Object.values(payload?.query?.pages || {});
      const results: NormalizedTrack[] = [];

      for (const page of pages) {
        const info = page?.imageinfo?.[0];
        const rawUrl = info?.url?.trim();
        const mimeType = (info?.mime || 'audio/ogg').toLowerCase();
        if (!rawUrl || !isPlayableAudioStreamUrl(rawUrl, mimeType)) continue;
        if (/\.(mid|midi)$/i.test(rawUrl)) continue;

        const fileLabel = (page.title || '')
          .replace(/^File:/i, '')
          .replace(/\.[a-z0-9]{2,5}$/i, '')
          .replace(/[_-]+/g, ' ')
          .trim();
        const title = stripHtmlTags(info?.extmetadata?.ObjectName?.value) || fileLabel || 'Wikimedia Audio';
        const artist = stripHtmlTags(info?.extmetadata?.Artist?.value) || 'Wikimedia Commons';

        const hayTokens = new Set(tokenizeCatalogText(`${title} ${artist}`));
        const overlap = tokens.filter((t) => hayTokens.has(t)).length;
        if (tokens.length >= 2 && overlap < Math.ceil(tokens.length * 0.5)) continue;
        if (tokens.length === 1 && overlap === 0) continue;

        const rawDur = typeof info?.duration === 'number' ? info.duration : Number(info?.duration);
        const durationSec = Number.isFinite(rawDur) && rawDur > 0 ? Math.round(rawDur) : 0;
        const hasKnownDuration = durationSec > 0;
        const isShortClip = hasKnownDuration && durationSec < MIN_FULL_LENGTH_DURATION_SEC;
        const hasValidDuration = hasKnownDuration && durationSec >= MIN_FULL_LENGTH_DURATION_SEC;
        const durationSource: NormalizedTrack['durationSource'] = hasKnownDuration
          ? 'provider_metadata'
          : 'unknown';

        const meta = info?.extmetadata;
        const lic = this.resolveWikimediaLicense(
          meta?.LicenseUrl?.value,
          meta?.LicenseShortName?.value
        );

        const attributionText = `${title} — ${artist} (${lic.label} · Wikimedia Commons)`;
        const pageId = String(page.pageid || encodeURIComponent(fileLabel));
        const licenseUrlClean = meta?.LicenseUrl?.value?.trim() || undefined;
        const externalUrl = `https://commons.wikimedia.org/wiki/${encodeURIComponent(
          (page.title || '').replace(/ /g, '_')
        )}`;

        const status: CanonicalTrackStatus = !lic.cleared || isShortClip
          ? 'rejected_by_policy'
          : !hasKnownDuration
          ? 'metadata_only'
          : 'playable';
        const playable = status === 'playable' && lic.cleared && hasValidDuration;

        results.push({
          trackId: `wikimedia_${pageId}`,
          provider: 'wikimedia_commons',
          providerTrackId: pageId,
          title,
          artist,
          durationSec,
          durationSource,
          externalUrl,
          playbackSource: playable
            ? {
                audioUrl: rawUrl,
                mimeType: mimeType.startsWith('audio/') ? mimeType : 'audio/ogg',
                streamVerified: false,
              }
            : undefined,
          attribution: attributionText,
          licenseInfo: {
            licenseName: `${lic.label} (Wikimedia Commons)`,
            licenseUrl: licenseUrlClean,
            commercialCleared: lic.cleared,
            isPreviewClip: isShortClip || undefined,
            attributionRequired: true,
            attributionText,
          },
          availability: playable
            ? 'available'
            : status === 'rejected_by_policy'
            ? 'policy_blocked'
            : 'metadata_only',
          status,
          playable,
          unavailabilityReason: !lic.cleared
            ? lic.kind === 'pdm'
              ? 'Public Domain Mark (PDM 1.0) bukan lisensi CC0/CC BY/CC BY-SA yang terverifikasi komersial.'
              : !licenseUrlClean
              ? 'Wikimedia Commons tidak menyertakan LicenseUrl resmi (LicenseShortName saja tidak cukup untuk clearance playback).'
              : 'URL lisensi Wikimedia Commons tidak masuk daftar CC komersial resmi (CC0 / CC BY / CC BY-SA).'
            : isShortClip
            ? `Durasi audio Wikimedia (${durationSec} detik) kurang dari minimum full-length (${MIN_FULL_LENGTH_DURATION_SEC} detik).`
            : !hasKnownDuration
            ? 'Durasi audio Wikimedia Commons tidak tersedia pada metadata sehingga tidak diputar pada siaran LIVE.'
            : undefined,
        });
      }
      return results;
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') {
        throw new Error('Permintaan katalog Wikimedia Commons melewati batas waktu.');
      }
      throw error instanceof Error
        ? error
        : new Error('Permintaan katalog Wikimedia Commons gagal.');
    } finally {
      clearTimeout(timer);
    }
  }

  async getTrackDetails(): Promise<NormalizedTrack | null> {
    return null;
  }

  async resolvePlayableSource(): Promise<PlayableSourceResolution> {
    return {
      resolved: false,
      status: 'unavailable',
      reason: 'Gunakan URL audio langsung dari hasil pencarian Wikimedia Commons.',
    };
  }

  validatePlaybackRights(track: NormalizedTrack): RightsValidationResult {
    if (!track.licenseInfo.commercialCleared || !isCommercialClearedLicenseUrl(track.licenseInfo.licenseUrl)) {
      return {
        allowed: false,
        status: 'rejected_by_policy',
        commercialCleared: false,
        reason: 'Lisensi Wikimedia bukan URL CC0 / CC BY / CC BY-SA resmi.',
      };
    }
    if (
      track.durationSource !== 'provider_metadata' ||
      !Number.isFinite(track.durationSec) ||
      track.durationSec < MIN_FULL_LENGTH_DURATION_SEC
    ) {
      return {
        allowed: false,
        status: track.durationSec > 0 ? 'rejected_by_policy' : 'metadata_only',
        commercialCleared: true,
        reason:
          track.durationSec > 0
            ? `Durasi trek Wikimedia (${track.durationSec} detik) kurang dari minimum ${MIN_FULL_LENGTH_DURATION_SEC} detik.`
            : 'Durasi trek Wikimedia Commons tidak tersedia pada metadata.',
      };
    }
    if (!isPlayableAudioStreamUrl(track.playbackSource?.audioUrl, track.playbackSource?.mimeType)) {
      return {
        allowed: false,
        status: 'unavailable',
        commercialCleared: true,
        reason: 'URL stream Wikimedia Commons tidak tersedia atau tidak valid.',
      };
    }
    return { allowed: true, status: 'playable', commercialCleared: true };
  }

  getAttribution(track: NormalizedTrack): string {
    return track.attribution;
  }

  async getAvailability(
    track: NormalizedTrack,
    context: MusicCatalogContext
  ): Promise<TrackAvailabilityResult> {
    if (!track.playbackSource?.audioUrl) {
      return { available: false, status: 'unavailable', reason: 'Stream audio kosong.' };
    }
    if (context.verifyRemoteStreamAvailability === false) {
      return { available: true, status: 'playable', mimeType: track.playbackSource.mimeType };
    }
    return verifyRemoteStreamAvailability(track.playbackSource.audioUrl);
  }
}

// ============================================================================
// 3c. Audius Open CC Full-Length Catalog Adapter (Zero-Key Discovery API)
// ============================================================================
export interface AudiusTrackResult {
  id?: string;
  title?: string;
  permalink?: string;
  duration?: number;
  is_streamable?: boolean | null;
  is_delete?: boolean | null;
  is_stream_gated?: boolean | null;
  access?: {
    stream?: boolean;
    download?: boolean;
  } | null;
  stream_conditions?: unknown;
  stream?: {
    url?: string;
    mirrors?: string[];
  } | null;
  license?: string | null;
  creative_commons?:
    | string
    | {
        license?: string;
        allow_commercial?: boolean;
        allow_derivative?: boolean;
      }
    | null;
  artwork?: {
    '150x150'?: string;
    '480x480'?: string;
    '1000x1000'?: string;
  } | null;
  user?: {
    name?: string;
    handle?: string;
  } | null;
}

const AUDIUS_APP_NAME = 'SYNTXRR_STREAM';
const AUDIUS_DISCOVERY_CACHE_TTL_MS = 5 * 60_000;

export function isValidAudiusHttpsOrigin(rawUrl: string | undefined | null): string | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;
    const host = parsed.hostname.toLowerCase();
    if (
      !host ||
      host === 'localhost' ||
      host.endsWith('.local') ||
      host.endsWith('.internal') ||
      /^\d+\.\d+\.\d+\.\d+$/.test(host) ||
      host.includes(':')
    ) {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

export type AudiusLicenseClassification =
  | 'cc0'
  | 'cc_by'
  | 'cc_by_sa'
  | 'oml'
  | 'all_rights_reserved'
  | 'cc_nc'
  | 'cc_nd'
  | 'pdm'
  | 'missing_metadata'
  | 'unrecognized';

export interface AudiusLicenseClassificationResult {
  cleared: boolean;
  requiresRightsReview: boolean;
  kind: CommercialCcLicenseKind;
  classification: AudiusLicenseClassification;
  label: string;
  licenseUrl?: string;
  reasonSummary: string;
  policyNote?: string;
}

export function hasNonEmptyStreamConditions(conditions: unknown): boolean {
  if (conditions === null || conditions === undefined) return false;
  if (typeof conditions === 'boolean') return conditions;
  if (typeof conditions === 'number') return Number.isFinite(conditions) && conditions !== 0;
  if (typeof conditions === 'string') return conditions.trim().length > 0;
  if (Array.isArray(conditions)) return conditions.length > 0;
  if (typeof conditions === 'object') {
    return Object.keys(conditions as Record<string, unknown>).length > 0;
  }
  return false;
}

export function classifyAudiusCommercialCcLicense(
  raw: AudiusTrackResult
): AudiusLicenseClassificationResult {
  const ccString = typeof raw.creative_commons === 'string' ? raw.creative_commons.trim() : '';
  const ccObj =
    raw.creative_commons && typeof raw.creative_commons === 'object' ? raw.creative_commons : null;
  const rawLicenseString = typeof raw.license === 'string' ? raw.license.trim() : '';
  const rawText = (ccObj?.license || ccString || rawLicenseString || '').trim();

  if (ccObj) {
    if (ccObj.allow_commercial === false) {
      const label = rawText || 'CC NonCommercial (allow_commercial=false)';
      return {
        cleared: false,
        requiresRightsReview: false,
        kind: 'rejected',
        classification: 'cc_nc',
        label,
        reasonSummary: `Lisensi "${label}" melarang penggunaan komersial (allow_commercial=false).`,
        policyNote: 'Creative Commons NonCommercial tidak memenuhi syarat siaran komersial TikTok LIVE.',
      };
    }
    if (ccObj.allow_derivative === false) {
      const label = rawText || 'CC NoDerivatives (allow_derivative=false)';
      return {
        cleared: false,
        requiresRightsReview: false,
        kind: 'rejected',
        classification: 'cc_nd',
        label,
        reasonSummary: `Lisensi "${label}" melarang karya turunan/sinkronisasi audio siaran (allow_derivative=false).`,
        policyNote: 'Creative Commons NoDerivatives tidak diizinkan untuk audio stream campuran LIVE.',
      };
    }
  }

  if (!rawText) {
    return {
      cleared: false,
      requiresRightsReview: false,
      kind: 'rejected',
      classification: 'missing_metadata',
      label: 'Unverified License (Missing Creative Commons Metadata)',
      reasonSummary:
        'Metadata lisensi Audius tidak tersedia sehingga tidak dapat dipastikan lolos clearance CC0 / CC BY / CC BY-SA komersial.',
      policyNote: 'Metadata lisensi wajib eksplisit (CC0, CC BY, atau CC BY-SA).',
    };
  }

  if (/^https:\/\//i.test(rawText)) {
    const classified = classifyCommercialCcLicenseUrl(rawText);
    const lowerUrl = rawText.toLowerCase();
    const classification: AudiusLicenseClassification =
      classified.kind === 'cc0'
        ? 'cc0'
        : classified.kind === 'cc_by'
        ? 'cc_by'
        : classified.kind === 'cc_by_sa'
        ? 'cc_by_sa'
        : classified.kind === 'pdm'
        ? 'pdm'
        : lowerUrl.includes('-nc')
        ? 'cc_nc'
        : lowerUrl.includes('-nd')
        ? 'cc_nd'
        : 'unrecognized';
    return {
      cleared: classified.cleared,
      requiresRightsReview: false,
      kind: classified.kind,
      classification,
      label: classified.label,
      licenseUrl: classified.cleared ? rawText : undefined,
      reasonSummary: classified.cleared
        ? `Lisensi ${classified.label} terverifikasi.`
        : `URL lisensi "${rawText}" tidak lolos clearance CC0 / CC BY / CC BY-SA komersial resmi.`,
    };
  }

  const lower = rawText.toLowerCase();
  const tokenNorm = lower.replace(/[\s_]+/g, '-').replace(/^-+|-+$/g, '');

  // 1. Audius Open Music License (OML):
  // OML membedakan hak Listener dan Music Player (API client) serta melarang sublisensi tanpa izin eksplisit.
  // Oleh karena itu OML tidak boleh disebut sebagai lisensi "personal/non-komersial only", namun
  // hak rebroadcast / siar ulang eksternal ke TikTok LIVE tidak otomatis terkonfirmasi dan memerlukan tinjauan hak.
  if (lower === 'oml' || lower.includes('open music license') || /\boml\b/i.test(lower)) {
    return {
      cleared: false,
      requiresRightsReview: true,
      kind: 'rejected',
      classification: 'oml',
      label: 'Open Music License (OML)',
      reasonSummary:
        'Audius Open Music License (OML) membedakan hak Listener dan Music Player (API client) serta melarang sublisensi atau redistribusi eksternal tanpa izin eksplisit; hak siar ulang ke TikTok LIVE memerlukan tinjauan hak kecuali artis memilih Alternative License (CC0 / CC BY / CC BY-SA).',
      policyNote:
        'OML mengatur hak Listener dan Music Player secara terpisah (bukan sekadar batas personal-only), tetapi hak pemutaran API tersebut tidak otomatis memberi hak sublisensi atau rebroadcast pihak ketiga ke TikTok LIVE tanpa peninjauan hak atau lisensi alternatif.',
    };
  }

  // 2. All Rights Reserved
  if (
    lower.includes('all rights reserved') ||
    lower.includes('all_rights_reserved') ||
    tokenNorm === 'arr'
  ) {
    return {
      cleared: false,
      requiresRightsReview: false,
      kind: 'rejected',
      classification: 'all_rights_reserved',
      label: rawText,
      reasonSummary:
        'Trek berstatus "All Rights Reserved" sehingga tidak mengizinkan siaran ulang musik tanpa izin tertulis pemegang hak.',
      policyNote: 'All Rights Reserved menolak distribusi/siar ulang komersial pihak ketiga.',
    };
  }

  // 3. Public Domain Mark (PDM 1.0)
  if (lower.includes('public domain mark') || /\bpdm\b/i.test(lower)) {
    return {
      cleared: false,
      requiresRightsReview: false,
      kind: 'pdm',
      classification: 'pdm',
      label: rawText,
      reasonSummary:
        'Public Domain Mark (PDM) tidak setara CC0 / CC BY / CC BY-SA terverifikasi untuk clearance otomatis siaran komersial.',
    };
  }

  // 4. NonCommercial (CC BY-NC, BY-NC-SA, BY-NC-ND, NC)
  if (
    lower.includes('noncommercial') ||
    lower.includes('non-commercial') ||
    /(?:^|[\s_-])nc(?:$|[\s_-])/i.test(lower)
  ) {
    return {
      cleared: false,
      requiresRightsReview: false,
      kind: 'rejected',
      classification: 'cc_nc',
      label: rawText,
      reasonSummary: `Lisensi "${rawText}" mengandung pembatasan NonCommercial (NC) sehingga tidak diizinkan pada siaran TikTok LIVE komersial.`,
      policyNote: 'Varian CC-NC melarang penggunaan pada konten atau siaran yang berpotensi komersial.',
    };
  }

  // 5. NoDerivatives (CC BY-ND, ND)
  if (
    lower.includes('noderivatives') ||
    lower.includes('no-derivatives') ||
    lower.includes('no derivatives') ||
    /(?:^|[\s_-])nd(?:$|[\s_-])/i.test(lower)
  ) {
    return {
      cleared: false,
      requiresRightsReview: false,
      kind: 'rejected',
      classification: 'cc_nd',
      label: rawText,
      reasonSummary: `Lisensi "${rawText}" mengandung pembatasan NoDerivatives (ND) sehingga tidak diizinkan untuk sinkronisasi campuran audio siaran.`,
      policyNote: 'Varian CC-ND melarang distribusi adaptasi/mix audio dalam stream.',
    };
  }

  // 6. CC0 Public Domain Dedication
  if (
    /\bcc[-\s]?0\b/i.test(lower) ||
    /\bcczero\b/i.test(lower) ||
    lower === 'public domain' ||
    tokenNorm === 'cc0'
  ) {
    return {
      cleared: true,
      requiresRightsReview: false,
      kind: 'cc0',
      classification: 'cc0',
      label: 'CC0 Public Domain',
      licenseUrl: 'https://creativecommons.org/publicdomain/zero/1.0/',
      reasonSummary: 'Lisensi CC0 Public Domain terverifikasi untuk pemutaran LIVE komersial.',
    };
  }

  // 7. CC BY-SA (check before CC BY)
  if (
    /\bcc[-\s]?by[-\s]?sa\b/i.test(lower) ||
    tokenNorm === 'by-sa' ||
    lower.includes('attribution-sharealike') ||
    lower.includes('attribution sharealike')
  ) {
    return {
      cleared: true,
      requiresRightsReview: false,
      kind: 'cc_by_sa',
      classification: 'cc_by_sa',
      label: 'CC BY-SA',
      licenseUrl: 'https://creativecommons.org/licenses/by-sa/4.0/',
      reasonSummary: 'Lisensi CC BY-SA terverifikasi untuk pemutaran LIVE dengan atribusi.',
    };
  }

  // 8. CC BY (official string e.g. "CC BY", "Attribution", or Audius schema token "BY")
  if (
    /\bcc[-\s]?by\b/i.test(lower) ||
    tokenNorm === 'by' ||
    /\battribution\b/i.test(lower)
  ) {
    return {
      cleared: true,
      requiresRightsReview: false,
      kind: 'cc_by',
      classification: 'cc_by',
      label: 'CC BY',
      licenseUrl: 'https://creativecommons.org/licenses/by/4.0/',
      reasonSummary: 'Lisensi CC BY terverifikasi untuk pemutaran LIVE dengan atribusi.',
    };
  }

  return {
    cleared: false,
    requiresRightsReview: false,
    kind: 'rejected',
    classification: 'unrecognized',
    label: rawText,
    reasonSummary: `Lisensi "${rawText}" tidak termasuk CC0, CC BY, atau CC BY-SA komersial resmi.`,
  };
}

export class AudiusCatalogAdapter implements MusicCatalogAdapter {
  public readonly id: MusicProviderId = 'audius';
  public readonly displayName = 'Audius Open CC (Full-Length)';
  public readonly kind: MusicProviderKind = 'open_cc_playable';

  private cachedHosts: string[] = [];
  private cachedHostsAtMs = 0;

  getProviderStatus(context: MusicCatalogContext): MusicProviderStatus {
    const enabled = context.enableAudiusCatalog === true;
    return {
      id: this.id,
      name: this.displayName,
      kind: this.kind,
      configured: true,
      enabled,
      supportsPlayableAudio: true,
      requiresCommercialLicense: false,
      statusText: enabled
        ? 'Aktif (CC0 / CC BY / CC BY-SA penuh via node discovery Audius terverifikasi)'
        : 'Nonaktif',
    };
  }

  private async resolveDiscoveryHosts(): Promise<string[]> {
    const now = Date.now();
    if (this.cachedHosts.length > 0 && now - this.cachedHostsAtMs < AUDIUS_DISCOVERY_CACHE_TTL_MS) {
      return this.cachedHosts;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), AVAILABILITY_TIMEOUT_MS);
    try {
      const res = await fetch('https://api.audius.co', { signal: controller.signal });
      if (res.ok) {
        const payload = (await res.json()) as { data?: unknown };
        const rawList = Array.isArray(payload?.data) ? payload.data : [];
        const validHosts: string[] = [];
        for (const item of rawList) {
          const origin = isValidAudiusHttpsOrigin(typeof item === 'string' ? item : null);
          if (origin && !validHosts.includes(origin)) {
            validHosts.push(origin);
          }
        }
        if (validHosts.length > 0) {
          this.cachedHosts = validHosts.slice(0, 4);
          this.cachedHostsAtMs = now;
          return this.cachedHosts;
        }
      }
    } catch {
      // fall through
    } finally {
      clearTimeout(timer);
    }

    return this.cachedHosts;
  }

  public mapAudiusTrack(raw: AudiusTrackResult, discoveryOrigin: string): NormalizedTrack | null {
    const trackIdRaw = (raw.id || '').trim();
    const title = (raw.title || '').trim();
    if (!trackIdRaw || !title) return null;

    const artist = (raw.user?.name || raw.user?.handle || '').trim() || 'Audius Artist';
    const rawDuration = typeof raw.duration === 'number' && Number.isFinite(raw.duration) && raw.duration > 0
      ? Math.round(raw.duration)
      : 0;
    const hasKnownDuration = rawDuration > 0;
    const isShortClip = hasKnownDuration && rawDuration < MIN_FULL_LENGTH_DURATION_SEC;
    const hasValidDuration = hasKnownDuration && rawDuration >= MIN_FULL_LENGTH_DURATION_SEC;

    const lic = classifyAudiusCommercialCcLicense(raw);
    const deleted = raw.is_delete === true;
    const streamableExplicitTrue = raw.is_streamable === true;
    const explicitNotStreamable = raw.is_streamable === false;
    const streamableMetadataIncomplete = typeof raw.is_streamable !== 'boolean';
    const accessStreamDenied = raw.access !== undefined && raw.access !== null && raw.access.stream !== true;
    const isStreamGatedFlag = raw.is_stream_gated === true;
    const hasGatedConditions = hasNonEmptyStreamConditions(raw.stream_conditions);
    const streamGated = (isStreamGatedFlag || hasGatedConditions) && raw.access?.stream !== true;
    const streamable = !deleted && streamableExplicitTrue && !accessStreamDenied && !streamGated;
    const validOrigin = isValidAudiusHttpsOrigin(discoveryOrigin);
    const candidateStreamUrl = validOrigin
      ? `${validOrigin}/v1/tracks/${encodeURIComponent(trackIdRaw)}/stream?app_name=${AUDIUS_APP_NAME}`
      : undefined;
    const validStreamUrl =
      candidateStreamUrl && isPlayableAudioStreamUrl(candidateStreamUrl, 'audio/mpeg')
        ? candidateStreamUrl
        : undefined;

    const status: CanonicalTrackStatus =
      !lic.cleared
        ? lic.requiresRightsReview
          ? 'requires_rights_review'
          : 'rejected_by_policy'
        : isShortClip
        ? 'rejected_by_policy'
        : !hasKnownDuration
        ? 'metadata_only'
        : !streamable || !validStreamUrl
        ? 'unavailable'
        : 'playable';

    const rejectionCategory: TrackRejectionCategory | undefined = !lic.cleared
      ? lic.requiresRightsReview
        ? 'requires_rights_review'
        : 'license_rejected'
      : isShortClip
      ? 'duration_too_short'
      : !hasKnownDuration
      ? 'metadata_only'
      : !streamable || !validStreamUrl
      ? 'stream_unavailable'
      : undefined;

    const playable = status === 'playable' && lic.cleared && hasValidDuration && Boolean(validStreamUrl);
    const permalinkPath = (raw.permalink || '').trim();
    const externalUrl = permalinkPath.startsWith('/')
      ? `https://audius.co${permalinkPath}`
      : isValidAudiusHttpsOrigin(permalinkPath)
      ? permalinkPath
      : undefined;
    const coverArtUrl =
      isValidAudiusHttpsOrigin(raw.artwork?.['480x480'])
        ? raw.artwork!['480x480']!.trim()
        : isValidAudiusHttpsOrigin(raw.artwork?.['150x150'])
        ? raw.artwork!['150x150']!.trim()
        : undefined;
    const attributionText = `${title} — ${artist} (${lic.label} · Audius)`;

    const unavailabilityReason = !lic.cleared
      ? lic.requiresRightsReview
        ? `Trek Audius "${title}" memerlukan tinjauan hak (${lic.label}): ${lic.reasonSummary}`
        : `Trek Audius "${title}" ditolak (${lic.label}): ${lic.reasonSummary}`
      : isShortClip
      ? `Durasi trek Audius "${title}" (${rawDuration} detik) kurang dari minimum full-length (${MIN_FULL_LENGTH_DURATION_SEC} detik).`
      : !hasKnownDuration
      ? `Durasi trek Audius "${title}" tidak tersedia dari metadata sehingga tidak diputar pada siaran LIVE.`
      : deleted
      ? `Trek Audius "${title}" telah dihapus dari katalog (is_delete=true).`
      : streamGated || accessStreamDenied
      ? `Trek Audius "${title}" bersifat gated atau akses stream (access.stream / is_stream_gated) dibatasi.`
      : explicitNotStreamable
      ? `Trek Audius "${title}" menonaktifkan streaming API (is_streamable=false).`
      : streamableMetadataIncomplete
      ? `Metadata ketersediaan stream Audius untuk "${title}" tidak lengkap (is_streamable tidak tercantum true) sehingga tidak otomatis dianggap aman.`
      : !validStreamUrl
      ? `URL stream HTTPS Audius untuk "${title}" tidak valid atau tidak berasal dari node discovery tepercaya.`
      : undefined;

    return {
      trackId: `audius_${trackIdRaw}`,
      provider: 'audius',
      providerTrackId: trackIdRaw,
      title,
      artist,
      durationSec: rawDuration,
      durationSource: hasKnownDuration ? 'provider_metadata' : 'unknown',
      coverArtUrl,
      externalUrl,
      playbackSource: playable && validStreamUrl
        ? {
            audioUrl: validStreamUrl,
            mimeType: 'audio/mpeg',
            streamVerified: false,
          }
        : undefined,
      attribution: attributionText,
      licenseInfo: {
        licenseName: `${lic.label} (Audius)`,
        licenseUrl: lic.licenseUrl,
        commercialCleared: lic.cleared,
        isPreviewClip: isShortClip || undefined,
        attributionRequired: true,
        attributionText,
        ...(lic.policyNote ? { policyNote: lic.policyNote } : {}),
      },
      availability: playable
        ? 'available'
        : status === 'rejected_by_policy' || status === 'requires_rights_review'
        ? 'policy_blocked'
        : status === 'metadata_only'
        ? 'metadata_only'
        : 'unavailable',
      status,
      playable,
      ...(rejectionCategory ? { rejectionCategory } : {}),
      unavailabilityReason,
    };
  }

  async search(query: string, context: MusicCatalogContext): Promise<NormalizedTrack[]> {
    if (context.enableAudiusCatalog !== true) {
      return [];
    }
    const cleanQuery = query.trim();
    if (!cleanQuery) return [];

    const hosts = await this.resolveDiscoveryHosts();
    if (hosts.length === 0) {
      // Discovery gagal total: ini kegagalan provider, bukan katalog kosong.
      throw new Error(
        'Discovery Audius tidak tersedia (api.audius.co gagal atau tidak mengembalikan host).',
      );
    }

    let lastError: Error | null = null;
    let sawSuccessfulResponse = false;
    for (const host of hosts.slice(0, 2)) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), SEARCH_TIMEOUT_MS);
      try {
        const searchUrl = new URL(`${host}/v1/tracks/search`);
        searchUrl.searchParams.set('query', cleanQuery);
        searchUrl.searchParams.set('app_name', AUDIUS_APP_NAME);

        const res = await fetch(searchUrl.toString(), { signal: controller.signal });
        if (!res.ok) {
          lastError = new Error(`Host discovery Audius membalas HTTP ${res.status}.`);
          continue;
        }
        sawSuccessfulResponse = true;
        const payload = (await res.json()) as { data?: AudiusTrackResult[] };
        const items = Array.isArray(payload?.data) ? payload.data : [];

        const results: NormalizedTrack[] = [];
        for (const raw of items.slice(0, 12)) {
          const candidate = this.mapAudiusTrack(raw, host);
          if (!candidate) continue;
          if (scoreTrackRelevance(candidate, cleanQuery) <= 0) continue;
          results.push(candidate);
        }
        if (results.length > 0) return results;
        // HTTP 200 tetapi nol track relevan bukan bukti katalog kosong: host discovery
        // berikutnya bisa memakai katalog berbeda, jadi fallback harus tetap berjalan.
        continue;
      } catch (error) {
        // Simpan kegagalan agar bisa dilaporkan bila semua host gagal dihubungi.
        lastError = error instanceof Error ? error : new Error('Permintaan katalog Audius gagal.');
      } finally {
        clearTimeout(timer);
      }
    }

    if (!sawSuccessfulResponse && lastError) {
      // Tidak ada host yang menjawab sukses: jangan samarkan sebagai hasil kosong.
      throw lastError;
    }
    return [];
  }

  async getTrackDetails(trackId: string, context: MusicCatalogContext): Promise<NormalizedTrack | null> {
    if (context.enableAudiusCatalog !== true) {
      return null;
    }
    const rawId = trackId.replace(/^audius_/, '').trim();
    if (!rawId) return null;

    const hosts = await this.resolveDiscoveryHosts();
    for (const host of hosts.slice(0, 2)) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), AVAILABILITY_TIMEOUT_MS);
      try {
        const url = new URL(`${host}/v1/tracks/${encodeURIComponent(rawId)}`);
        url.searchParams.set('app_name', AUDIUS_APP_NAME);
        const res = await fetch(url.toString(), { signal: controller.signal });
        if (!res.ok) continue;
        const payload = (await res.json()) as { data?: AudiusTrackResult };
        if (!payload?.data) continue;
        return this.mapAudiusTrack(payload.data, host);
      } catch {
        // try next host
      } finally {
        clearTimeout(timer);
      }
    }
    return null;
  }

  async resolvePlayableSource(
    trackId: string,
    context: MusicCatalogContext
  ): Promise<PlayableSourceResolution> {
    const track = await this.getTrackDetails(trackId, context);
    if (!track) {
      return {
        resolved: false,
        status: 'unavailable',
        reason: 'Detail trek Audius tidak ditemukan.',
      };
    }
    const rights = this.validatePlaybackRights(track);
    if (!rights.allowed || !track.playbackSource?.audioUrl) {
      return {
        resolved: false,
        status: rights.status,
        reason: rights.reason || track.unavailabilityReason,
      };
    }
    return {
      resolved: true,
      status: 'playable',
      audioUrl: track.playbackSource.audioUrl,
      mimeType: track.playbackSource.mimeType || 'audio/mpeg',
    };
  }

  validatePlaybackRights(track: NormalizedTrack): RightsValidationResult {
    if (!track.licenseInfo.commercialCleared || !isCommercialClearedLicenseUrl(track.licenseInfo.licenseUrl)) {
      const status: CanonicalTrackStatus =
        track.status === 'requires_rights_review' || track.rejectionCategory === 'requires_rights_review'
          ? 'requires_rights_review'
          : 'rejected_by_policy';
      return {
        allowed: false,
        status,
        commercialCleared: false,
        reason:
          track.unavailabilityReason ||
          'Lisensi Audius bukan CC0 / CC BY / CC BY-SA komersial resmi.',
      };
    }
    if (
      track.durationSource !== 'provider_metadata' ||
      !Number.isFinite(track.durationSec) ||
      track.durationSec < MIN_FULL_LENGTH_DURATION_SEC
    ) {
      return {
        allowed: false,
        status: track.durationSec > 0 ? 'rejected_by_policy' : 'metadata_only',
        commercialCleared: true,
        reason:
          track.durationSec > 0
            ? `Durasi trek Audius (${track.durationSec} detik) kurang dari minimum ${MIN_FULL_LENGTH_DURATION_SEC} detik.`
            : 'Durasi trek Audius tidak diketahui dari metadata.',
      };
    }
    if (!isPlayableAudioStreamUrl(track.playbackSource?.audioUrl, track.playbackSource?.mimeType)) {
      return {
        allowed: false,
        status: 'unavailable',
        commercialCleared: true,
        reason: 'URL stream Audius tidak tersedia atau tidak valid.',
      };
    }
    return { allowed: true, status: 'playable', commercialCleared: true };
  }

  getAttribution(track: NormalizedTrack): string {
    return track.attribution;
  }

  async getAvailability(
    track: NormalizedTrack,
    context: MusicCatalogContext
  ): Promise<TrackAvailabilityResult> {
    if (!track.playbackSource?.audioUrl) {
      return { available: false, status: 'unavailable', reason: 'Stream audio Audius kosong.' };
    }
    if (context.verifyRemoteStreamAvailability === false) {
      return { available: true, status: 'playable', mimeType: track.playbackSource.mimeType || 'audio/mpeg' };
    }
    return verifyRemoteStreamAvailability(track.playbackSource.audioUrl);
  }
}

// ============================================================================
// 4. Local Authorized Audio Catalog Adapter (Lazy Studio Assets & Local Library)
// ============================================================================
export class LocalAuthorizedCatalogAdapter implements MusicCatalogAdapter {
  public readonly id: MusicProviderId = 'local_authorized';
  public readonly displayName = 'Koleksi Audio Lokal (Authorized)';
  public readonly kind: MusicProviderKind = 'local_authorized';

  getProviderStatus(context: MusicCatalogContext): MusicProviderStatus {
    const enabled = context.enableLocalAuthorizedCatalog === true;
    return {
      id: this.id,
      name: this.displayName,
      kind: this.kind,
      configured: Boolean(context.getStudioAudioAssetsMeta || context.getLocalTracksMeta),
      enabled,
      supportsPlayableAudio: true,
      requiresCommercialLicense: false,
      statusText: enabled
        ? 'Aktif (menggunakan aset audio Studio/Lokal secara lazy)'
        : 'Nonaktif',
    };
  }

  async search(query: string, context: MusicCatalogContext): Promise<NormalizedTrack[]> {
    if (context.enableLocalAuthorizedCatalog !== true) return [];
    const queryTokens = tokenizeCatalogText(query);
    if (queryTokens.length === 0) return [];

    const candidates: NormalizedTrack[] = [];

    if (context.getStudioAudioAssetsMeta) {
      try {
        const assets = await context.getStudioAudioAssetsMeta();
        for (const asset of assets) {
          const cleanName = asset.name.replace(/\.[a-z0-9]{2,5}$/i, '').replace(/[_-]+/g, ' ').trim();
          const candidate: NormalizedTrack = {
            trackId: `local_studio_${asset.id}`,
            provider: 'local_authorized',
            providerTrackId: asset.id,
            title: cleanName || asset.name,
            artist: 'Studio Local Audio',
            durationSec: 0,
            playbackSource: {
              localAssetId: asset.id,
              mimeType: asset.mimeType || 'audio/mpeg',
              isBlobBacked: true,
            },
            attribution: 'Audio Lokal Milik Streamer (Studio Media Storage)',
            licenseInfo: {
              licenseName: 'Local Authorized Asset',
              commercialCleared: true,
              attributionRequired: false,
              attributionText:
                'Audio lokal milik streamer. Hak siar dan izin penggunaan tetap menjadi tanggung jawab streamer.',
              policyNote: 'Aset disimpan terindeks di perangkat tanpa memuat Blob ke RAM hingga diputar.',
            },
            availability: 'available',
            status: 'playable',
            playable: true,
          };
          const score = scoreTrackRelevance(candidate, query);
          if (score >= 45) {
            candidates.push({ ...candidate, relevanceScore: score });
          }
        }
      } catch {
        // ignore storage read issues safely
      }
    }

    if (context.getLocalTracksMeta) {
      try {
        const metas: LocalAudioTrackMeta[] = await context.getLocalTracksMeta();
        for (const meta of metas) {
          const hasLiveSessionHandle = Boolean(context.getSessionLocalFile?.(meta.id));
          const candidate: NormalizedTrack = {
            trackId: `local_session_${meta.id}`,
            provider: 'local_authorized',
            providerTrackId: meta.id,
            title: (meta.title || meta.filename).trim(),
            artist: (meta.artist || 'Local Library').trim(),
            durationSec: Number.isFinite(meta.duration) ? Math.round(meta.duration) : 0,
            playbackSource: hasLiveSessionHandle
              ? {
                  localSessionTrackId: meta.id,
                  mimeType: meta.mimeType || 'audio/mpeg',
                  isBlobBacked: true,
                }
              : undefined,
            attribution: 'Audio Lokal Milik Streamer (Music Center)',
            licenseInfo: {
              licenseName: 'Local Authorized Asset',
              commercialCleared: true,
              attributionRequired: false,
              attributionText:
                'Audio lokal milik streamer. Hak siar dan izin penggunaan tetap menjadi tanggung jawab streamer.',
            },
            availability: hasLiveSessionHandle ? 'available' : 'unavailable',
            status: hasLiveSessionHandle ? 'playable' : 'unavailable',
            playable: hasLiveSessionHandle,
            unavailabilityReason: hasLiveSessionHandle
              ? undefined
              : 'File audio lokal sesi sebelumnya belum dimuat ulang di Music Center.',
          };
          const score = scoreTrackRelevance(candidate, query);
          if (score >= 45) {
            candidates.push({ ...candidate, relevanceScore: score });
          }
        }
      } catch {
        // ignore
      }
    }

    return candidates;
  }

  async getTrackDetails(trackId: string, context: MusicCatalogContext): Promise<NormalizedTrack | null> {
    if (trackId.startsWith('local_studio_') && context.getStudioAudioAssetsMeta) {
      const assetId = trackId.replace(/^local_studio_/, '');
      const assets = await context.getStudioAudioAssetsMeta();
      const asset = assets.find((a) => a.id === assetId);
      if (!asset) return null;
      const cleanName = asset.name.replace(/\.[a-z0-9]{2,5}$/i, '').replace(/[_-]+/g, ' ').trim();
      return {
        trackId,
        provider: 'local_authorized',
        providerTrackId: asset.id,
        title: cleanName || asset.name,
        artist: 'Studio Local Audio',
        durationSec: 0,
        playbackSource: { localAssetId: asset.id, mimeType: asset.mimeType, isBlobBacked: true },
        attribution: 'Audio Lokal Milik Streamer (Studio Media Storage)',
        licenseInfo: {
          licenseName: 'Local Authorized Asset',
          commercialCleared: true,
          attributionRequired: false,
          attributionText: 'Audio lokal milik streamer. Hak siar tetap tanggung jawab streamer.',
        },
        availability: 'available',
        status: 'playable',
        playable: true,
      };
    }

    if (trackId.startsWith('local_session_') && context.getLocalTracksMeta) {
      const id = trackId.replace(/^local_session_/, '');
      const metas = await context.getLocalTracksMeta();
      const meta = metas.find((m) => m.id === id);
      if (!meta) return null;
      const hasFile = Boolean(context.getSessionLocalFile?.(meta.id));
      return {
        trackId,
        provider: 'local_authorized',
        providerTrackId: meta.id,
        title: meta.title,
        artist: meta.artist,
        durationSec: meta.duration,
        playbackSource: hasFile
          ? { localSessionTrackId: meta.id, mimeType: meta.mimeType, isBlobBacked: true }
          : undefined,
        attribution: 'Audio Lokal Milik Streamer (Music Center)',
        licenseInfo: {
          licenseName: 'Local Authorized Asset',
          commercialCleared: true,
          attributionRequired: false,
          attributionText: 'Audio lokal milik streamer. Hak siar tetap tanggung jawab streamer.',
        },
        availability: hasFile ? 'available' : 'unavailable',
        status: hasFile ? 'playable' : 'unavailable',
        playable: hasFile,
      };
    }
    return null;
  }

  async resolvePlayableSource(
    trackId: string,
    context: MusicCatalogContext
  ): Promise<PlayableSourceResolution> {
    if (trackId.startsWith('local_studio_') || (!trackId.startsWith('local_session_') && context.loadStudioAssetBlob)) {
      const assetId = trackId.replace(/^local_studio_/, '');
      if (!context.loadStudioAssetBlob) {
        return { resolved: false, status: 'unavailable', reason: 'Loader aset Studio tidak tersedia.' };
      }
      const loaded = await context.loadStudioAssetBlob(assetId);
      if (!loaded?.blob) {
        return { resolved: false, status: 'unavailable', reason: 'File audio lokal Studio tidak ditemukan.' };
      }
      return {
        resolved: true,
        status: 'playable',
        blob: loaded.blob,
        mimeType: loaded.mimeType || loaded.blob.type || 'audio/mpeg',
        localAssetId: assetId,
      };
    }

    const sessionId = trackId.replace(/^local_session_/, '');
    const file = context.getSessionLocalFile?.(sessionId);
    if (!file) {
      return {
        resolved: false,
        status: 'unavailable',
        reason: 'File audio lokal sesi belum dipilih ulang di perangkat.',
      };
    }
    return {
      resolved: true,
      status: 'playable',
      blob: file,
      mimeType: file.type || 'audio/mpeg',
      localSessionTrackId: sessionId,
    };
  }

  validatePlaybackRights(): RightsValidationResult {
    return {
      allowed: true,
      status: 'playable',
      commercialCleared: true,
      reason: 'Aset lokal milik streamer (tanggung jawab lisensi pada streamer).',
    };
  }

  getAttribution(track: NormalizedTrack): string {
    return track.licenseInfo.attributionText || track.attribution;
  }

  async getAvailability(
    track: NormalizedTrack,
    context: MusicCatalogContext
  ): Promise<TrackAvailabilityResult> {
    if (track.playbackSource?.localAssetId && context.loadStudioAssetBlob) {
      const loaded = await context.loadStudioAssetBlob(track.playbackSource.localAssetId);
      if (loaded?.blob) {
        return {
          available: true,
          status: 'playable',
          mimeType: loaded.mimeType || loaded.blob.type,
          contentLength: loaded.blob.size,
        };
      }
      return { available: false, status: 'unavailable', reason: 'Aset audio lokal tidak ditemukan di storage.' };
    }
    if (track.playbackSource?.localSessionTrackId) {
      const file = context.getSessionLocalFile?.(track.playbackSource.localSessionTrackId);
      return file
        ? { available: true, status: 'playable', mimeType: file.type, contentLength: file.size }
        : { available: false, status: 'unavailable', reason: 'File sesi lokal tidak tersedia.' };
    }
    return { available: false, status: 'unavailable', reason: 'Aset audio lokal belum siap.' };
  }
}

// ============================================================================
// 5. YouTube Music & YouTube Discovery Adapter (Metadata-Only, Compliant)
// ============================================================================
export class YouTubeDiscoveryAdapter implements MusicCatalogAdapter {
  public readonly id: MusicProviderId = 'youtube_music';
  public readonly displayName = 'YouTube Music Discovery';
  public readonly kind: MusicProviderKind = 'discovery_metadata';

  private resolveKey(context: MusicCatalogContext): string {
    return (context.youtubeApiKey ?? readClientEnv('VITE_YOUTUBE_API_KEY')).trim();
  }

  getProviderStatus(context: MusicCatalogContext): MusicProviderStatus {
    const configured = Boolean(this.resolveKey(context));
    return {
      id: this.id,
      name: this.displayName,
      kind: this.kind,
      configured,
      enabled: configured,
      supportsPlayableAudio: false,
      requiresCommercialLicense: false,
      statusText: configured
        ? 'Discovery metadata aktif (non-playable deep-link)'
        : 'YouTube Data API v3 Key belum diatur',
    };
  }

  async search(query: string, context: MusicCatalogContext): Promise<NormalizedTrack[]> {
    const apiKey = this.resolveKey(context);
    if (!apiKey || !query.trim()) return [];

    const ytm = await YouTubeMusicService.searchMusicCatalog(query.trim(), apiKey);
    if (ytm.success && ytm.results.length > 0) {
      return ytm.results.map((item) => ({
        trackId: `ytm_${item.id}`,
        provider: 'youtube_music' as const,
        providerTrackId: item.id,
        title: item.title,
        artist: item.artist,
        durationSec: 0,
        coverArtUrl: item.thumbnailUrl,
        externalUrl: item.musicUrl,
        attribution: `${item.title} — ${item.artist} (Referensi YouTube Music)`,
        licenseInfo: {
          licenseName: 'YouTube Discovery Metadata Only',
          commercialCleared: false,
          attributionRequired: true,
          attributionText: 'Metadata katalog resmi YouTube Data API v3. Tidak menyediakan stream audio.',
        },
        availability: 'metadata_only' as const,
        status: 'metadata_only' as const,
        playable: false,
        unavailabilityReason: `Lagu "${item.title}" ditemukan sebagai metadata YouTube Music, tetapi playback otomatis membutuhkan sumber audio berlisensi.`,
      }));
    }

    // Kegagalan API YouTube Music yang nyata (kuota/403/jaringan) tidak boleh disamarkan
    // menjadi hasil kosong, tetapi juga tidak boleh memicu panggilan YouTube kedua yang
    // membakar kuota (kebijakan yang diuji di youtubeMusicSongRequest.test.ts).
    // Jadi: laporkan sebagai kegagalan provider, orchestrator yang menampilkannya.
    if (!ytm.success && !ytm.isKeyMissing) {
      throw new Error('Discovery YouTube gagal: YouTube Music merespons tanpa sukses.');
    }

    const yt = await YouTubeService.searchCatalog(query.trim(), apiKey);
    if (!yt.success) {
      const ytError =
        typeof (yt as { error?: unknown }).error === 'string'
          ? ((yt as { error?: string }).error as string)
          : '';
      throw new Error(
        `Discovery YouTube gagal${ytError ? `: ${ytError}` : ' (respons API tidak sukses)'}.`,
      );
    }
    if (yt.results.length === 0) return [];
    return yt.results.map((item) => {
      const artist = extractYouTubeMusicArtist(item.channelTitle);
      return {
        trackId: `yt_${item.id}`,
        provider: 'youtube' as const,
        providerTrackId: item.id,
        title: item.title,
        artist,
        durationSec: 0,
        coverArtUrl: item.thumbnailUrl,
        externalUrl: item.videoUrl,
        attribution: `${item.title} — ${artist} (Referensi YouTube)`,
        licenseInfo: {
          licenseName: 'YouTube Discovery Metadata Only',
          commercialCleared: false,
          attributionRequired: true,
          attributionText: 'Metadata katalog resmi YouTube Data API v3. Tidak menyediakan stream audio.',
        },
        availability: 'metadata_only' as const,
        status: 'metadata_only' as const,
        playable: false,
        unavailabilityReason: `Lagu "${item.title}" ditemukan sebagai metadata YouTube, tetapi playback otomatis membutuhkan sumber audio berlisensi.`,
      };
    });
  }

  async getTrackDetails(): Promise<NormalizedTrack | null> {
    return null;
  }

  async resolvePlayableSource(): Promise<PlayableSourceResolution> {
    return {
      resolved: false,
      status: 'metadata_only',
      reason: 'YouTube / YouTube Music hanya menyediakan metadata discovery dan deep-link resmi.',
    };
  }

  validatePlaybackRights(): RightsValidationResult {
    return {
      allowed: false,
      status: 'metadata_only',
      commercialCleared: false,
      reason: 'Kebijakan resmi YouTube API melarang ekstraksi audio/pemutaran audio-only di latar belakang.',
    };
  }

  getAttribution(track: NormalizedTrack): string {
    return track.attribution;
  }

  async getAvailability(): Promise<TrackAvailabilityResult> {
    return {
      available: false,
      status: 'metadata_only',
      reason: 'Metadata only — playback stream tidak tersedia dari YouTube API.',
    };
  }
}

// ============================================================================
// 6. Spotify Discovery Adapter (Metadata-Only)
// ============================================================================
export class SpotifyDiscoveryAdapter implements MusicCatalogAdapter {
  public readonly id: MusicProviderId = 'spotify';
  public readonly displayName = 'Spotify Discovery';
  public readonly kind: MusicProviderKind = 'discovery_metadata';

  getProviderStatus(context: MusicCatalogContext): MusicProviderStatus {
    const configured = Boolean(context.spotifyAccessToken?.trim());
    return {
      id: this.id,
      name: this.displayName,
      kind: this.kind,
      configured,
      enabled: configured,
      supportsPlayableAudio: false,
      requiresCommercialLicense: false,
      statusText: configured
        ? 'Discovery metadata Spotify aktif (non-playable)'
        : 'Token Spotify belum terhubung',
    };
  }

  async search(query: string, context: MusicCatalogContext): Promise<NormalizedTrack[]> {
    const token = context.spotifyAccessToken?.trim();
    if (!token || !query.trim()) return [];
    const sp = await SpotifyService.searchCatalog(query.trim(), token);
    if (!sp.success) {
      // Token kedaluwarsa / 401 / jaringan tidak boleh terlihat seperti katalog kosong.
      throw new Error('Discovery Spotify gagal: respons API tidak sukses.');
    }
    if (sp.results.length === 0) return [];

    return sp.results.map((item) => ({
      trackId: `sp_${item.id}`,
      provider: 'spotify' as const,
      providerTrackId: item.id,
      title: item.title,
      artist: item.artist,
      album: item.albumName,
      durationSec: Math.round((item.durationMs || 0) / 1000),
      coverArtUrl: item.thumbnailUrl,
      externalUrl: item.spotifyUrl,
      attribution: `${item.title} — ${item.artist} (Referensi Spotify)`,
      licenseInfo: {
        licenseName: 'Spotify Catalog Metadata Only',
        commercialCleared: false,
        attributionRequired: true,
        attributionText: 'Metadata katalog resmi Spotify Web API. Tidak menyediakan full-track stream bebas.',
      },
      availability: 'metadata_only' as const,
      status: 'metadata_only' as const,
      playable: false,
      unavailabilityReason: `Lagu "${item.title}" ditemukan sebagai metadata Spotify, tetapi playback penuh otomatis belum tersedia tanpa sumber audio berlisensi.`,
    }));
  }

  async getTrackDetails(): Promise<NormalizedTrack | null> {
    return null;
  }

  async resolvePlayableSource(): Promise<PlayableSourceResolution> {
    return {
      resolved: false,
      status: 'metadata_only',
      reason: 'Spotify hanya menyediakan metadata referensi.',
    };
  }

  validatePlaybackRights(): RightsValidationResult {
    return {
      allowed: false,
      status: 'metadata_only',
      commercialCleared: false,
      reason: 'Spotify tidak menyediakan stream penuh untuk pemutaran lintas aplikasi tanpa lisensi khusus.',
    };
  }

  getAttribution(track: NormalizedTrack): string {
    return track.attribution;
  }

  async getAvailability(): Promise<TrackAvailabilityResult> {
    return {
      available: false,
      status: 'metadata_only',
      reason: 'Metadata only — tidak dapat diputar langsung.',
    };
  }
}

// ============================================================================
// Multi-Provider Orchestrator (Discovery + Playable Resolution + Deduplication)
// ============================================================================
export interface CatalogRejectionSummary {
  requiresRightsReviewCount: number;
  licenseRejectedCount: number;
  durationTooShortCount: number;
  streamUnavailableCount: number;
  metadataOnlyCount: number;
}

export interface CatalogProviderFailure {
  provider: string;
  reason: string;
}

export interface CatalogSearchSummary {
  bestTrack: NormalizedTrack | null;
  bestPlayable: NormalizedTrack | null;
  bestMetadataReference: NormalizedTrack | null;
  tracks: NormalizedTrack[];
  providerStatuses: MusicProviderStatus[];
  failureCategory?: CatalogFailureCategory;
  rejectionSummary?: CatalogRejectionSummary;
  errorMessage?: string;
  /** Provider yang gagal dihubungi (bukan hasil kosong). Reason sudah disanitasi. */
  providerFailures?: CatalogProviderFailure[];
}

/**
 * Pesan error provider tidak boleh membawa URL stream, token, atau API key ke UI.
 */
function sanitizeProviderFailureReason(error: unknown): string {
  const raw =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
      ? error
      : '';
  const cleaned = raw
    .replace(/\bhttps?:\/\/\S+/gi, '[url]')
    .replace(
      /\b(api[_-]?key|access_token|refresh_token|token|secret|authorization|signature|sig)\b\s*[:=]\s*\S+/gi,
      '$1=[redacted]',
    )
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return 'Provider gagal tanpa pesan error.';
  return cleaned.length > 120 ? `${cleaned.slice(0, 120)}...` : cleaned;
}

function classifyTrackRejectionCategory(track: NormalizedTrack): TrackRejectionCategory {
  if (track.rejectionCategory) return track.rejectionCategory;
  if (track.status === 'requires_rights_review') {
    return 'requires_rights_review';
  }
  if (track.status === 'rejected_by_policy') {
    if (
      track.licenseInfo.commercialCleared &&
      track.durationSec > 0 &&
      track.durationSec < MIN_FULL_LENGTH_DURATION_SEC
    ) {
      return 'duration_too_short';
    }
    return 'license_rejected';
  }
  if (track.status === 'unavailable' || track.status === 'playback_error') {
    return 'stream_unavailable';
  }
  return 'metadata_only';
}

export class MusicCatalogOrchestrator {
  private readonly backendAdapter = new BackendMusicCatalogAdapter();
  private readonly jamendoAdapter = new JamendoCatalogAdapter();
  private readonly openCcAdapter = new InternetArchiveMusicAdapter();
  private readonly wikimediaAdapter = new WikimediaCommonsMusicAdapter();
  private readonly audiusAdapter = new AudiusCatalogAdapter();
  private readonly localAdapter = new LocalAuthorizedCatalogAdapter();
  private readonly youtubeAdapter = new YouTubeDiscoveryAdapter();
  private readonly spotifyAdapter = new SpotifyDiscoveryAdapter();

  private readonly adapters: MusicCatalogAdapter[];

  constructor() {
    this.adapters = [
      this.backendAdapter,
      this.jamendoAdapter,
      this.localAdapter,
      this.audiusAdapter,
      this.openCcAdapter,
      this.wikimediaAdapter,
      this.youtubeAdapter,
      this.spotifyAdapter,
    ];
  }

  getAdapter(providerId: MusicProviderId): MusicCatalogAdapter | undefined {
    return this.adapters.find((adapter) => adapter.id === providerId);
  }

  getProviderStatuses(context: MusicCatalogContext): MusicProviderStatus[] {
    return this.adapters.map((adapter) => adapter.getProviderStatus(context));
  }

  async searchCatalog(query: string, context: MusicCatalogContext): Promise<CatalogSearchSummary> {
    const cleanQuery = query.trim();
    const providerStatuses = this.getProviderStatuses(context);
    if (!cleanQuery) {
      return {
        bestTrack: null,
        bestPlayable: null,
        bestMetadataReference: null,
        tracks: [],
        providerStatuses,
        failureCategory: 'not_found',
        errorMessage: 'Judul lagu tidak boleh kosong.',
      };
    }

    const playableAdapters: MusicCatalogAdapter[] = [
      this.localAdapter,
      this.backendAdapter,
      this.jamendoAdapter,
      this.audiusAdapter,
      this.openCcAdapter,
      this.wikimediaAdapter,
    ];
    const discoveryAdapters: MusicCatalogAdapter[] = [
      this.youtubeAdapter,
      this.spotifyAdapter,
    ];

    // Kegagalan provider dicatat terpisah dari hasil kosong. Sebelumnya semua error
    // disamarkan menjadi `[]` sehingga UI melaporkan "lagu tidak ditemukan" padahal
    // provider tidak pernah menjawab.
    const providerFailures: CatalogProviderFailure[] = [];
    const runAdapter = async (
      adapter: MusicCatalogAdapter,
      query: string,
    ): Promise<NormalizedTrack[]> => {
      const st = adapter.getProviderStatus(context);
      if (!st.enabled) return [];
      try {
        return await adapter.search(query, context);
      } catch (error) {
        providerFailures.push({
          provider: adapter.id,
          reason: sanitizeProviderFailureReason(error),
        });
        return [];
      }
    };

    const [playableGroups, discoveryGroups] = await Promise.all([
      Promise.all(playableAdapters.map((adapter) => runAdapter(adapter, cleanQuery))),
      Promise.all(discoveryAdapters.map((adapter) => runAdapter(adapter, cleanQuery))),
    ]);

    const allCandidates: NormalizedTrack[] = [
      ...playableGroups.flat(),
      ...discoveryGroups.flat(),
    ];

    const hasDirectPlayable = allCandidates.some((t) => t.playable && t.status === 'playable');
    const topDiscovery = discoveryGroups.flat()[0];

    // Cross-provider matching: if discovery resolved canonical title+artist and we don't have a playable hit yet,
    // query configured playable adapters with canonical title+artist while guarding strictly against artist collision.
    if (!hasDirectPlayable && topDiscovery) {
      const canonicalQuery = `${topDiscovery.title} ${topDiscovery.artist}`.trim();
      if (canonicalQuery && canonicalQuery.toLowerCase() !== cleanQuery.toLowerCase()) {
        const crossResults = (
          await Promise.all(
            playableAdapters.map(async (adapter) => {
              const found = await runAdapter(adapter, canonicalQuery);
              return found.filter((cand) => {
                const candTitle = normalizeCatalogText(cand.title);
                const discTitle = normalizeCatalogText(topDiscovery.title);
                const candArtist = normalizeCatalogText(cand.artist);
                const discArtist = normalizeCatalogText(topDiscovery.artist);
                const titleSimilar =
                  candTitle === discTitle || candTitle.includes(discTitle) || discTitle.includes(candTitle);
                const artistSimilar =
                  candArtist === discArtist || candArtist.includes(discArtist) || discArtist.includes(candArtist);
                return titleSimilar && artistSimilar;
              });
            })
          )
        ).flat();
        allCandidates.push(...crossResults);
      }
    }

    const ranked = deduplicateAndRankTracks(allCandidates, cleanQuery);
    const bestPlayable = ranked.find((t) => t.playable && t.status === 'playable') || null;
    const bestMetadataReference = ranked.find((t) => !t.playable) || null;
    const bestTrack = bestPlayable || ranked[0] || null;

    let failureCategory: CatalogFailureCategory | undefined;
    let rejectionSummary: CatalogRejectionSummary | undefined;
    let errorMessage: string | undefined;

    if (!bestTrack) {
      failureCategory = 'not_found';
      const anyDiscoveryConfigured = providerStatuses.some(
        (s) => (s.id === 'youtube_music' || s.id === 'spotify') && s.configured && s.enabled
      );
      const anyPlayableEnabled = providerStatuses.some(
        (s) => s.supportsPlayableAudio && s.enabled
      );
      const enabledStatuses = providerStatuses.filter((s) => s.enabled);
      const failedProviderNames = [
        ...new Set(
          providerFailures.map((failure) => {
            const status = providerStatuses.find((s) => s.id === failure.provider);
            return status?.name || failure.provider;
          }),
        ),
      ];
      const failedProviderIds = new Set(providerFailures.map((failure) => failure.provider));
      const allEnabledFailed =
        enabledStatuses.length > 0 && failedProviderIds.size >= enabledStatuses.length;

      if (!anyDiscoveryConfigured && !anyPlayableEnabled) {
        errorMessage =
          'Semua provider musik sedang nonaktif. Aktifkan katalog audio full-length (Audio Lokal / Backend / Jamendo / Audius Open CC / Wikimedia CC / Open CC).';
      } else if (allEnabledFailed) {
        errorMessage = `Provider katalog aktif gagal dihubungi (${failedProviderNames.join(
          ', ',
        )}). Ini bukan berarti lagu tidak tersedia — periksa koneksi lalu coba lagi.`;
      } else {
        const baseMessage = `Lagu "${cleanQuery}" tidak ditemukan di provider katalog aktif (${enabledStatuses
          .map((s) => s.name)
          .join(', ')}).`;
        errorMessage =
          failedProviderNames.length > 0
            ? `${baseMessage} Provider yang gagal dihubungi: ${failedProviderNames.join(', ')}.`
            : baseMessage;
      }
    } else if (!bestPlayable) {
      const counts: CatalogRejectionSummary = {
        requiresRightsReviewCount: 0,
        licenseRejectedCount: 0,
        durationTooShortCount: 0,
        streamUnavailableCount: 0,
        metadataOnlyCount: 0,
      };
      for (const track of ranked) {
        const cat = classifyTrackRejectionCategory(track);
        if (cat === 'requires_rights_review') counts.requiresRightsReviewCount++;
        else if (cat === 'license_rejected') counts.licenseRejectedCount++;
        else if (cat === 'duration_too_short') counts.durationTooShortCount++;
        else if (cat === 'stream_unavailable') counts.streamUnavailableCount++;
        else counts.metadataOnlyCount++;
      }
      rejectionSummary = counts;

      failureCategory = classifyTrackRejectionCategory(bestTrack);
      errorMessage =
        bestTrack.unavailabilityReason ||
        `Lagu "${bestTrack.title}" ditemukan (${bestTrack.attribution}), tetapi sumber audio full-length yang dapat diputar tidak tersedia.`;

      if (
        failureCategory === 'metadata_only' &&
        (counts.requiresRightsReviewCount > 0 ||
          counts.licenseRejectedCount > 0 ||
          counts.durationTooShortCount > 0 ||
          counts.streamUnavailableCount > 0)
      ) {
        const policyTrack = ranked.find((t) => classifyTrackRejectionCategory(t) !== 'metadata_only');
        if (policyTrack?.unavailabilityReason) {
          errorMessage = `${errorMessage} (${policyTrack.unavailabilityReason})`;
        }
      }
    }

    const uniqueProviderFailures: CatalogProviderFailure[] = [];
    const seenFailureKeys = new Set<string>();
    for (const failure of providerFailures) {
      const key = `${failure.provider}::${failure.reason}`;
      if (seenFailureKeys.has(key)) continue;
      seenFailureKeys.add(key);
      uniqueProviderFailures.push(failure);
      if (uniqueProviderFailures.length >= 8) break;
    }

    return {
      bestTrack,
      bestPlayable,
      bestMetadataReference,
      tracks: ranked,
      providerStatuses,
      ...(failureCategory ? { failureCategory } : {}),
      ...(rejectionSummary ? { rejectionSummary } : {}),
      errorMessage,
      ...(uniqueProviderFailures.length > 0 ? { providerFailures: uniqueProviderFailures } : {}),
    };
  }

  async resolvePlayableSource(
    providerId: MusicProviderId,
    trackId: string,
    context: MusicCatalogContext
  ): Promise<PlayableSourceResolution> {
    const adapter = this.getAdapter(providerId);
    if (!adapter) {
      return { resolved: false, status: 'unavailable', reason: `Provider ${providerId} tidak dikenal.` };
    }
    return adapter.resolvePlayableSource(trackId, context);
  }
}

export const musicCatalogOrchestrator = new MusicCatalogOrchestrator();
