import type { LocalAudioTrackMeta } from '../types';

export type CanonicalTrackStatus =
  | 'metadata_only'
  | 'pending_source'
  | 'pending_authorization'
  | 'requires_rights_review'
  | 'playable'
  | 'unavailable'
  | 'rejected_by_policy'
  | 'playback_error';

export type MusicProviderId =
  | 'backend_catalog'
  | 'jamendo'
  | 'internet_archive'
  | 'wikimedia_commons'
  | 'audius'
  | 'local_authorized'
  | 'authorized_stream'
  | 'youtube_music'
  | 'youtube'
  | 'spotify';

export type MusicProviderKind =
  | 'backend_proxy'
  | 'licensed_playable'
  | 'open_cc_playable'
  | 'preview_playable'
  | 'local_authorized'
  | 'discovery_metadata';

export interface TrackLicenseInfo {
  licenseName: string;
  licenseUrl?: string;
  commercialCleared: boolean;
  isPreviewClip?: boolean;
  attributionRequired: boolean;
  attributionText: string;
  policyNote?: string;
}

export interface NormalizedPlaybackSource {
  audioUrl?: string;
  mimeType?: string;
  isBlobBacked?: boolean;
  localAssetId?: string;
  localSessionTrackId?: string;
  streamVerified?: boolean;
  expiresAt?: number;
}

export type TrackRejectionCategory =
  | 'requires_rights_review'
  | 'license_rejected'
  | 'duration_too_short'
  | 'stream_unavailable'
  | 'metadata_only';

export type CatalogFailureCategory = 'not_found' | TrackRejectionCategory;

export interface NormalizedTrack {
  trackId: string;
  provider: MusicProviderId;
  providerTrackId: string;
  title: string;
  artist: string;
  album?: string;
  durationSec: number;
  durationSource?: 'provider_metadata' | 'media_player_prepared' | 'unknown';
  coverArtUrl?: string;
  externalUrl?: string;
  playbackSource?: NormalizedPlaybackSource;
  attribution: string;
  licenseInfo: TrackLicenseInfo;
  availability: 'available' | 'metadata_only' | 'requires_auth' | 'unavailable' | 'policy_blocked';
  status: CanonicalTrackStatus;
  playable: boolean;
  relevanceScore?: number;
  rejectionCategory?: TrackRejectionCategory;
  unavailabilityReason?: string;
}

export interface MusicProviderStatus {
  id: MusicProviderId;
  name: string;
  kind: MusicProviderKind;
  configured: boolean;
  enabled: boolean;
  supportsPlayableAudio: boolean;
  requiresCommercialLicense: boolean;
  statusText: string;
}

export interface PlayableSourceResolution {
  resolved: boolean;
  status: CanonicalTrackStatus;
  audioUrl?: string;
  mimeType?: string;
  blob?: Blob | File;
  localAssetId?: string;
  localSessionTrackId?: string;
  reason?: string;
}

export interface RightsValidationResult {
  allowed: boolean;
  status: CanonicalTrackStatus;
  commercialCleared: boolean;
  reason?: string;
}

export interface TrackAvailabilityResult {
  available: boolean;
  status: CanonicalTrackStatus;
  mimeType?: string;
  contentLength?: number;
  reason?: string;
}

export interface StudioAudioAssetSummary {
  id: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  createdAt?: number;
}

export interface MusicCatalogContext {
  backendUrl?: string;
  jamendoClientId?: string;
  jamendoCommercialLicensed?: boolean;
  youtubeApiKey?: string;
  spotifyAccessToken?: string;
  enableOpenCcCatalog?: boolean;
  enableWikimediaCatalog?: boolean;
  enableAudiusCatalog?: boolean;
  enableLocalAuthorizedCatalog?: boolean;
  requireCommercialCleared?: boolean;
  verifyRemoteStreamAvailability?: boolean;
  getLocalTracksMeta?: () => Promise<LocalAudioTrackMeta[]>;
  getStudioAudioAssetsMeta?: () => Promise<StudioAudioAssetSummary[]>;
  loadStudioAssetBlob?: (assetId: string) => Promise<{ blob: Blob; mimeType?: string; name?: string } | null>;
  getSessionLocalFile?: (trackId: string) => File | undefined;
}

export interface MusicCatalogAdapter {
  readonly id: MusicProviderId;
  readonly displayName: string;
  readonly kind: MusicProviderKind;
  search(query: string, context: MusicCatalogContext): Promise<NormalizedTrack[]>;
  getTrackDetails(trackId: string, context: MusicCatalogContext): Promise<NormalizedTrack | null>;
  resolvePlayableSource(trackId: string, context: MusicCatalogContext): Promise<PlayableSourceResolution>;
  validatePlaybackRights(track: NormalizedTrack, context: MusicCatalogContext): RightsValidationResult;
  getAttribution(track: NormalizedTrack): string;
  getAvailability(track: NormalizedTrack, context: MusicCatalogContext): Promise<TrackAvailabilityResult>;
  getProviderStatus(context: MusicCatalogContext): MusicProviderStatus;
}

/**
 * Kontrak Backend Katalog Musik Terlisensi (Owner/Project Owned Proxy)
 *
 * Dirancang agar aplikasi tidak pernah menyimpan rahasia API di WebView/APK dan
 * pengguna akhir tidak perlu mengisi API Key pribadi untuk pencarian musik resmi.
 */
export interface BackendMusicTrackDto {
  trackId: string;
  provider?: string;
  title: string;
  artist: string;
  album?: string;
  durationSec?: number;
  coverArtUrl?: string;
  externalUrl?: string;
  audioUrl?: string;
  mimeType?: string;
  playable?: boolean;
  licenseName?: string;
  licenseUrl?: string;
  commercialCleared?: boolean;
  attributionText?: string;
  availability?: 'available' | 'metadata_only' | 'requires_auth' | 'unavailable' | 'policy_blocked';
  unavailabilityReason?: string;
}

export interface BackendMusicSearchResponse {
  provider?: string;
  items: BackendMusicTrackDto[];
  nextCursor?: string;
}

export interface BackendMusicSourceResponse {
  trackId: string;
  audioUrl?: string;
  mimeType?: string;
  expiresAt?: number;
  commercialCleared?: boolean;
  attributionText?: string;
  available: boolean;
  reason?: string;
}

export interface BackendMusicHealthResponse {
  ok: boolean;
  configuredProviders: string[];
  commercialBroadcastCleared: boolean;
  message?: string;
}

export const MUSIC_BACKEND_API_CONTRACT = {
  envClientBaseUrl: 'VITE_MUSIC_BACKEND_URL',
  endpoints: {
    health: 'GET /api/music/health',
    search: 'GET /api/music/search?q=<query>&limit=10',
    trackDetails: 'GET /api/music/tracks/:trackId',
    playableSource: 'GET /api/music/tracks/:trackId/source',
  },
  ownerServerSecrets: [
    'YOUTUBE_DATA_API_KEY (metadata discovery only, never audio extraction)',
    'EPIDEMIC_SOUND_CLIENT_ID / EPIDEMIC_SOUND_CLIENT_SECRET (or Soundstripe / 7digital B2B credentials)',
    'JAMENDO_CLIENT_ID (commercial B2B licensing)',
    'SIGNING_SECRET / SHORT_LIVED_STREAM_SIGNER',
  ],
} as const;
