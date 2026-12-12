// Dedicated Song Request Engine (Mode A & Mode B) — SYNTXRR STREAM
// Integrates with streamEventBus (!play, !sr, !songrequest, !queue, !np, !nowplaying, verified host !next/!skip),
// full-length audio catalogs (Local Authorized, Backend, Jamendo commercial/CC-BY/CC0, Audius Open CC, Wikimedia Commons CC, Open CC Internet Archive)
// + metadata discovery (YouTube Music, YouTube, Spotify — metadata only, never played in LIVE),
// Android NativeMusicPlayer (MediaPlayer + MediaSession + ALLOW_CAPTURE_BY_ALL), and HTML5 Audio fallback on Web.
// All Now Playing / isPlaying / progress / error states reflect actual confirmed playback engine state.

import type { PluginListenerHandle } from '@capacitor/core';
import { streamEventBus } from './eventBus';
import {
  nativeAudioBridge,
  type MusicStateEvent,
  type MusicStatusResult,
  type MusicTransportEvent,
  type PlayMusicTrackOptions,
  type PlayMusicTrackResult,
} from './nativeAudioBridge';
import { YouTubeService } from './youtubeService';
import { YouTubeMusicService } from './youtubeMusicService';
import { SpotifyService } from './spotifyService';
import {
  isPlayableAudioStreamUrl,
  MIN_FULL_LENGTH_DURATION_SEC,
  MusicCatalogOrchestrator,
  musicCatalogOrchestrator,
  verifyRemoteStreamAvailability,
} from './musicCatalogProviders';
import type {
  CanonicalTrackStatus,
  CatalogFailureCategory,
  MusicCatalogContext,
  MusicProviderStatus,
  NormalizedTrack,
  TrackRejectionCategory,
} from './musicProviderTypes';
import { playbackCoordinator } from './playbackCoordinator';
import {
  isModeBOperatingMode,
  type ModeBAudioSource,
  type OperatingMode,
  type StreamEvent,
} from '../types';

export type SongRequestProvider =
  | 'youtube_music'
  | 'youtube'
  | 'spotify'
  | 'authorized_stream'
  | 'backend_catalog'
  | 'jamendo'
  | 'internet_archive'
  | 'wikimedia_commons'
  | 'audius'
  | 'local_authorized';

export type SongRequestSourceType =
  | 'remote_url'
  | 'authorized_local_asset'
  | 'youtube_metadata'
  | 'spotify_metadata';

export interface SongRequestItem {
  id: string;
  title: string;
  artist: string;
  album?: string;
  requester: string;
  durationSec: number;
  durationSource?: 'provider_metadata' | 'media_player_prepared' | 'unknown';
  requestedAt: number;
  sourceType: SongRequestSourceType;
  provider: SongRequestProvider;
  providerTrackId?: string;
  playable: boolean;
  audioUrl?: string;
  externalUrl?: string;
  thumbnailUrl?: string;
  mimeType?: string;
  platform?:
    | 'TikTok'
    | 'Twitch'
    | 'YouTube'
    | 'YouTube Music'
    | 'Spotify'
    | 'Stream'
    | 'Manual'
    | 'Backend'
    | 'Jamendo'
    | 'Archive'
    | 'Wikimedia'
    | 'Audius'
    | 'Local';
  rightsHolder?: string;
  licenseType?: string;
  licenseUrl?: string;
  sourcePageUrl?: string;
  copyrightNotice?: string;
  attribution?: string;
  canonicalStatus?: CanonicalTrackStatus;
  rejectionCategory?: TrackRejectionCategory;
  commercialCleared?: boolean;
  localAssetId?: string;
  localSessionTrackId?: string;
  unavailabilityReason?: string;
  notes?: string;
}

export interface SongRequestPolicy {
  enabled: boolean;
  maxQueueSize: number;
  userCooldownSec: number;
  allowedRoles: 'all' | 'vip_only' | 'subscribers';
  blacklistedKeywords: string[];
}

export type SongPlaybackStatus =
  | 'idle'
  | 'searching'
  | 'preparing'
  | 'buffering'
  | 'playing'
  | 'paused'
  | 'skipped'
  | 'completed'
  | 'stopped'
  | 'error'
  | 'waiting_for_source';

export type AudioPlaybackMode =
  | 'idle'
  | 'native_android_media'
  | 'real_html5_audio'
  | 'pending_source';

export interface SongRequestHistoryTrackSnapshot {
  id: string;
  title: string;
  artist: string;
  album?: string;
  requester: string;
  durationSec: number;
  durationSource?: 'provider_metadata' | 'media_player_prepared' | 'unknown';
  requestedAt: number;
  sourceType: SongRequestSourceType;
  provider: SongRequestProvider;
  providerTrackId?: string;
  playable: boolean;
  audioUrl?: string;
  externalUrl?: string;
  thumbnailUrl?: string;
  mimeType?: string;
  platform?: SongRequestItem['platform'];
  rightsHolder?: string;
  licenseType?: string;
  licenseUrl?: string;
  sourcePageUrl?: string;
  copyrightNotice?: string;
  attribution?: string;
  notes?: string;
}

export interface SongRequestHistoryEntry {
  id: string;
  sessionId: string;
  trackId: string;
  title: string;
  artist: string;
  album?: string;
  provider: SongRequestProvider;
  providerTrackId?: string;
  sourceType: SongRequestSourceType;
  thumbnailUrl?: string;
  durationSec: number;
  externalUrl?: string;
  sourcePageUrl?: string;
  requester: string;
  rightsHolder?: string;
  licenseType?: string;
  licenseUrl?: string;
  copyrightNotice?: string;
  attribution?: string;
  startedAt: number;
  updatedAt: number;
  timestamp: number;
  status: 'playing' | 'completed' | 'skipped' | 'error';
  errorMessage?: string;
  trackSnapshot: SongRequestHistoryTrackSnapshot;
}

export interface SongRequestRequeueResult {
  success: boolean;
  item?: SongRequestItem;
  queuePosition?: number;
  error?: string;
}

export interface SongRequestState {
  currentTrack: SongRequestItem | null;
  queue: SongRequestItem[];
  history: SongRequestHistoryEntry[];
  isPlaying: boolean;
  playbackStatus: SongPlaybackStatus;
  currentTimeSec: number;
  durationSec: number;
  volume: number; // 0-100
  muted: boolean;
  policy: SongRequestPolicy;
  recentAnnouncements: string[];
  isLiveChatConnected: boolean;
  audioPlaybackMode: AudioPlaybackMode;
  audioSourceResolved: boolean;
  audioRoutedToStream: boolean;
  lastError: string | null;
  lastCatalogReference?: SongRequestItem | null;
  lastTestPipelineResult: SongRequestTestPipelineResult | null;
}

// 7-STAGE TEST PIPELINE RESULT
export interface SongRequestTestStage {
  name: string;
  stageNumber: number;
  status: 'success' | 'failed' | 'warning' | 'pending';
  summary: string;
  technicalDetail: string;
}

export interface SongRequestTestPipelineResult {
  command: string;
  requester: string;
  isSimulation: boolean;
  timestamp: number;
  overallSuccess: boolean;
  stages: {
    stage1_commandReceived: SongRequestTestStage;
    stage2_commandParsed: SongRequestTestStage;
    stage3_policyValidation: SongRequestTestStage;
    stage4_queueUpdated: SongRequestTestStage;
    stage5_audioSourceResolved: SongRequestTestStage;
    stage6_playbackStarted: SongRequestTestStage;
    stage7_audioRoutedToStream: SongRequestTestStage;
  };
}

export interface VerifiedRoomOwnerIdentity {
  roomId: string;
  ownerUserId: string;
  verifiedByTransport: true;
}

export interface NativeAudioBridgeAdapter {
  isNativeAndroid: () => boolean;
  playMusicTrack: (options: PlayMusicTrackOptions) => Promise<PlayMusicTrackResult>;
  pauseMusicTrack: () => Promise<{
    success: boolean;
    isPlaying: boolean;
    status: string;
    positionMs: number;
    durationMs: number;
    isNative: boolean;
  }>;
  resumeMusicTrack: () => Promise<{
    success: boolean;
    isPlaying: boolean;
    status: string;
    positionMs: number;
    durationMs: number;
    isNative: boolean;
  }>;
  stopMusicTrack: () => Promise<{ success: boolean; isNative: boolean }>;
  setMusicVolume: (volume: number) => Promise<{ success: boolean; volume: number; isNative: boolean }>;
  getMusicStatus: () => Promise<MusicStatusResult>;
  onMusicState: (callback: (data: MusicStateEvent) => void) => Promise<PluginListenerHandle | null>;
  onMusicTransport: (callback: (data: MusicTransportEvent) => void) => Promise<PluginListenerHandle | null>;
}

export const PLAYBACK_STALL_THRESHOLD_MS = 15_000;
export const PLAYBACK_BUFFERING_TIMEOUT_MS = 30_000;
export const NATIVE_POSITION_POLL_INTERVAL_MS = 1_000;
export const HTML5_WATCHDOG_CHECK_INTERVAL_MS = 1_000;
export const HTML5_METADATA_WAIT_TIMEOUT_MS = 5_000;

export interface SongRequestEngineOptions {
  nativeBridge?: NativeAudioBridgeAdapter;
  nativePrepareTimeoutMs?: number;
  stallThresholdMs?: number;
  bufferingTimeoutMs?: number;
  nativePollIntervalMs?: number;
  html5WatchdogIntervalMs?: number;
  html5MetadataWaitTimeoutMs?: number;
}

export interface SongRequestContextConfig {
  operatingMode?: OperatingMode;
  youtubeApiKey?: string;
  spotifyAccessToken?: string;
  volumeUnit?: number;
  muted?: boolean;
  verifiedRoomOwner?: VerifiedRoomOwnerIdentity | null;
  connectedRoomId?: string | null;
  modeBStreaming?: boolean;
  modeBAudioSource?: ModeBAudioSource;
  catalogContext?: Partial<MusicCatalogContext>;
}

export type LiveTransportLifecyclePhase =
  | 'uninitialized'
  | 'connected'
  | 'transient_interruption'
  | 'terminated';

export type LiveTransportLifecycleAction =
  | 'connect'
  | 'preserve_interruption'
  | 'terminate_live_end'
  | 'terminate_disconnect'
  | 'terminate_error';

export interface LiveTransportStatusInput {
  state: string;
  roomStatus?: string | null;
  errorCode?: string | null;
  diagnosticStage?: string | null;
  roomId?: string | null;
  username?: string | null;
  timestampMs?: number;
  resetSession?: boolean;
}

export interface LiveTransportLifecycleClassification {
  phase: LiveTransportLifecyclePhase;
  action: LiveTransportLifecycleAction;
  reason: string;
}

const CONNECTED_TRANSPORT_STATES = new Set(['connected_direct', 'connected_euler']);

const TRANSIENT_TRANSPORT_STATES = new Set([
  'reconnecting',
  'resolving_room',
  'room_resolved',
  'connecting_direct',
  'connecting_euler',
  'websocket_connecting',
  'websocket_open',
  'room_entry_sent',
  'waiting_room_ack',
]);

const TRANSIENT_WAITING_ERROR_CODES = new Set(['NETWORK_ERROR', 'NETWORK_UNAVAILABLE']);

export function classifyLiveTransportStatus(
  input: LiveTransportStatusInput
): LiveTransportLifecycleClassification {
  const state = (input.state || '').trim().toLowerCase();
  const roomStatus = (input.roomStatus || '').trim().toLowerCase();
  const errorCode = (input.errorCode || '').trim().toUpperCase();
  const diagnosticStage = (input.diagnosticStage || '').trim().toLowerCase();

  if (CONNECTED_TRANSPORT_STATES.has(state)) {
    return {
      phase: 'connected',
      action: 'connect',
      reason: `Authoritative LIVE transport connected (${state}).`,
    };
  }

  if (TRANSIENT_TRANSPORT_STATES.has(state)) {
    return {
      phase: 'transient_interruption',
      action: 'preserve_interruption',
      reason: `Transient transport state (${state}) — preserve active Song Request session.`,
    };
  }

  if (state === 'waiting_for_live') {
    if (TRANSIENT_WAITING_ERROR_CODES.has(errorCode)) {
      return {
        phase: 'transient_interruption',
        action: 'preserve_interruption',
        reason: `Network interruption during waiting_for_live (${errorCode}) — preserve session.`,
      };
    }
    if (errorCode === 'LIVE_ENDED' || (roomStatus === 'not_live' && errorCode === 'NOT_LIVE')) {
      return {
        phase: 'terminated',
        action: 'terminate_live_end',
        reason: `Confirmed LIVE end (${roomStatus || 'unknown'}/${errorCode}).`,
      };
    }
    return {
      phase: 'transient_interruption',
      action: 'preserve_interruption',
      reason: 'waiting_for_live without confirmed LIVE_ENDED/NOT_LIVE — do not infer LIVE termination.',
    };
  }

  if (state === 'error') {
    const isExplicitlyRetrying =
      TRANSIENT_TRANSPORT_STATES.has(diagnosticStage) ||
      (diagnosticStage === 'waiting_for_live' && TRANSIENT_WAITING_ERROR_CODES.has(errorCode));
    if (isExplicitlyRetrying) {
      return {
        phase: 'transient_interruption',
        action: 'preserve_interruption',
        reason: `Error payload explicitly retrying (${diagnosticStage}/${errorCode || 'none'}).`,
      };
    }
    return {
      phase: 'terminated',
      action: 'terminate_error',
      reason: `Terminal transport error (${errorCode || 'ERROR'}).`,
    };
  }

  if (state === 'disconnected') {
    const isExplicitlyRetrying =
      TRANSIENT_TRANSPORT_STATES.has(diagnosticStage) ||
      (diagnosticStage === 'waiting_for_live' && TRANSIENT_WAITING_ERROR_CODES.has(errorCode));
    if (isExplicitlyRetrying) {
      return {
        phase: 'transient_interruption',
        action: 'preserve_interruption',
        reason: `Disconnect payload explicitly retrying (${diagnosticStage}).`,
      };
    }
    return {
      phase: 'terminated',
      action: 'terminate_disconnect',
      reason: 'Explicit LIVE transport disconnect.',
    };
  }

  return {
    phase: 'terminated',
    action: 'terminate_disconnect',
    reason: `Unhandled transport state (${state || 'unknown'}).`,
  };
}

export type SongRequestCommandStageStatus =
  | 'accepted'
  | 'blocked'
  | 'completed'
  | 'queued'
  | 'failed';

export type SongRequestCommandStage =
  | 'received_on_bus'
  | 'command_parsed'
  | 'policy_validated'
  | 'catalog_resolved'
  | 'queued'
  | 'playback_started'
  | 'info_announced'
  // Tahap halus khusus trace eksekusi Mode A (background).
  | 'play_handler_started'
  | 'catalog_search_started'
  | 'catalog_search_completed'
  | 'catalog_validated'
  | 'play_invoked'
  | 'native_preparing'
  | 'native_playback_confirmed';

/** Satu tahap yang benar-benar dieksekusi, beserta waktunya. */
export interface SongRequestCommandStageEvent {
  stage: SongRequestCommandStage;
  atMs: number;
}

/** Kategori perintah saja; teks chat lengkap tidak pernah disimpan di trace. */
export function normalizeSongRequestCommandCategory(command: string): string {
  const head = (command || '').trim().toLowerCase().replace(/^!/, '');
  if (head === 'play' || head === 'sr' || head === 'songrequest') return 'play';
  if (head === 'skip') return 'skip';
  if (head === 'next') return 'next';
  if (head === 'queue') return 'queue';
  if (head === 'np' || head === 'nowplaying') return 'now_playing';
  return head || 'unknown';
}

export type SongRequestCommandBlockReason =
  | 'disabled'
  | 'replay'
  | 'commands_blocked'
  | 'disconnected'
  | 'watermark'
  | 'expired'
  | 'duplicate'
  | 'unauthorized_host'
  | 'host_already_playing'
  | 'policy_rejected'
  | 'not_found'
  | 'requires_rights_review'
  | 'license_rejected'
  | 'duration_too_short'
  | 'stream_unavailable'
  | 'metadata_only'
  | 'playback_failed';

export interface SongRequestCommandDiagnostic {
  traceId: string;
  receivedAtMs: number;
  completedAtMs?: number;
  /**
   * Tidak ada eventId, username, maupun teks perintah di sini: diagnostik hanya butuh
   * kategori perintah, panjang query, status, dan tahap. Identitas penonton, id pesan,
   * teks chat, dan query lagu tidak pernah disimpan.
   */
  /** Kategori perintah ('play', 'skip', ...), bukan teks chat. */
  commandCategory: string;
  /** Panjang query saja (bukan isinya) agar teks chat tidak pernah disimpan. */
  queryLength: number;
  isSimulation: boolean;
  nativeDeliveryMode?: StreamEvent['nativeDeliveryMode'];
  commandsAllowed?: boolean;
  sideEffectsAllowed?: boolean;
  displayOnly?: boolean;
  ipcDelayMs: number | null;
  transportLifecyclePhase: LiveTransportLifecyclePhase;
  isLiveChatConnected: boolean;
  status: SongRequestCommandStageStatus;
  lastSuccessfulStage: SongRequestCommandStage;
  /** Tahap halus yang benar-benar dieksekusi, urut sesuai eksekusi. */
  stageTrace: SongRequestCommandStageEvent[];
  /** Tahap terakhir yang tercatat ketika perintah gagal. */
  failedStage?: SongRequestCommandStage;
  /** Hasil katalog: 'playable' atau kategori kegagalan (not_found/license_rejected/duration_too_short/...). */
  catalogResultCategory?: string;
  reason?: SongRequestCommandBlockReason;
  detail: string;
  resolvedProvider?: SongRequestProvider;
  resolvedTrackTitle?: string;
  queuePosition?: number;
}

const MAX_COMMAND_DIAGNOSTICS = 50;

type SongRequestListener = (state: SongRequestState) => void;

export const MAX_SONG_REQUEST_HISTORY = 100;

const SENSITIVE_URL_PARAM_PATTERN = /(token|api[_-]?key|key|secret|signature|sig|expires|auth|credential|x-amz-)/i;

export function normalizeSongRequestProvider(
  provider: unknown,
  sourceType?: SongRequestSourceType
): SongRequestProvider {
  if (
    provider === 'youtube_music' ||
    provider === 'youtube' ||
    provider === 'spotify' ||
    provider === 'authorized_stream' ||
    provider === 'backend_catalog' ||
    provider === 'jamendo' ||
    provider === 'internet_archive' ||
    provider === 'wikimedia_commons' ||
    provider === 'audius' ||
    provider === 'local_authorized'
  ) {
    return provider;
  }
  if (sourceType === 'youtube_metadata') return 'youtube';
  if (sourceType === 'spotify_metadata') return 'spotify';
  if (sourceType === 'authorized_local_asset') return 'local_authorized';
  return 'authorized_stream';
}

export function normalizeSongRequestSourceType(
  sourceType: unknown,
  provider?: SongRequestProvider
): SongRequestSourceType {
  if (
    sourceType === 'youtube_metadata' ||
    sourceType === 'spotify_metadata' ||
    sourceType === 'remote_url' ||
    sourceType === 'authorized_local_asset'
  ) {
    return sourceType;
  }
  if (provider === 'youtube' || provider === 'youtube_music') return 'youtube_metadata';
  if (provider === 'spotify') return 'spotify_metadata';
  if (provider === 'local_authorized') return 'authorized_local_asset';
  return 'remote_url';
}

const NON_AUDIO_CATALOG_PAGE_HOSTS = [
  'youtube.com',
  'youtu.be',
  'music.youtube.com',
  'open.spotify.com',
  'music.apple.com',
  'music.amazon.com',
  'soundcloud.com',
  'tiktok.com',
  'instagram.com',
  'facebook.com',
  'x.com',
  'twitter.com',
  'wikipedia.org',
];

const SUPPORTED_AUDIO_PATH_EXT_PATTERN =
  /\.(mp3|m4a|aac|ogg|oga|opus|wav|flac|webm|weba|m3u8|mpd|caf|aif|aiff)$/i;

const NON_AUDIO_WEBPAGE_EXT_PATTERN =
  /\.(html?|xhtml|php|aspx?|jsp|cgi|txt|md|json|xml|rss|atom|pdf|svg|png|jpe?g|webp|gif|ico|css|m?js|woff2?|ttf)$/i;

const NON_AUDIO_WEBPAGE_PATH_PATTERN =
  /(^|\/)(watch|embed|playlist|album|artist|channel|shorts|wiki|article|blog|about|home|index)(\/|$)/i;

const SUPPORTED_AUDIO_MIME_PATTERN =
  /^(audio\/[a-z0-9.+-]+|application\/(vnd\.apple\.mpegurl|x-mpegurl|dash\+xml|ogg))(\s*;.*)?$/i;

const SUPPORTED_AUDIO_FORMAT_QUERY_PATTERN =
  /^(mp3|m4a|aac|ogg|oga|opus|wav|flac|webm|weba|m3u8|mpd|caf|aif|aiff)$/i;

export function isPersistentAuthorizedAudioUrl(url: unknown, mimeType?: unknown): url is string {
  if (!isAuthorizedPlaybackAudioUrl(url, mimeType)) return false;
  try {
    const parsed = new URL(url.trim());
    if (parsed.username || parsed.password) return false;
    for (const [paramKey] of parsed.searchParams.entries()) {
      if (SENSITIVE_URL_PARAM_PATTERN.test(paramKey)) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

export function isAuthorizedPlaybackAudioUrl(url: unknown, mimeType?: unknown): url is string {
  if (typeof url !== 'string') return false;
  const trimmed = url.trim();
  if (!trimmed || /^(blob|data):/i.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
    if (parsed.username || parsed.password) return false;

    const host = parsed.hostname.toLowerCase();
    if (NON_AUDIO_CATALOG_PAGE_HOSTS.some((blocked) => host === blocked || host.endsWith(`.${blocked}`))) {
      return false;
    }

    const pathname = (parsed.pathname || '').toLowerCase();
    if (NON_AUDIO_WEBPAGE_EXT_PATTERN.test(pathname)) {
      return false;
    }

    const hasAudioExtension = SUPPORTED_AUDIO_PATH_EXT_PATTERN.test(pathname);
    if (!hasAudioExtension && NON_AUDIO_WEBPAGE_PATH_PATTERN.test(pathname)) {
      return false;
    }

    if (hasAudioExtension) {
      return true;
    }

    if (pathname === '' || pathname === '/') {
      const formatParam =
        parsed.searchParams.get('format') ||
        parsed.searchParams.get('ext') ||
        parsed.searchParams.get('codec') ||
        '';
      const mimeParam =
        parsed.searchParams.get('mime') ||
        parsed.searchParams.get('mime_type') ||
        parsed.searchParams.get('content_type') ||
        '';
      return (
        SUPPORTED_AUDIO_FORMAT_QUERY_PATTERN.test(formatParam.trim()) ||
        SUPPORTED_AUDIO_MIME_PATTERN.test(mimeParam.trim())
      );
    }

    if (typeof mimeType === 'string' && SUPPORTED_AUDIO_MIME_PATTERN.test(mimeType.trim())) {
      return true;
    }

    const mimeParam =
      parsed.searchParams.get('mime') ||
      parsed.searchParams.get('mime_type') ||
      parsed.searchParams.get('content_type') ||
      parsed.searchParams.get('type') ||
      '';
    if (SUPPORTED_AUDIO_MIME_PATTERN.test(mimeParam.trim())) {
      return true;
    }

    const formatParam =
      parsed.searchParams.get('format') ||
      parsed.searchParams.get('ext') ||
      parsed.searchParams.get('codec') ||
      '';
    if (SUPPORTED_AUDIO_FORMAT_QUERY_PATTERN.test(formatParam.trim())) {
      return true;
    }

    return false;
  } catch {
    return false;
  }
}

export function isPlayableSongRequestItem(
  item: Partial<SongRequestItem> | null | undefined
): boolean {
  if (!item || typeof item !== 'object') return false;
  if (item.playable !== true) return false;
  if (String(item.provider || '').toLowerCase() === 'itunes_preview') return false;
  if (typeof item.licenseType === 'string' && /30s\s*preview/i.test(item.licenseType)) {
    return false;
  }
  if (item.sourceType === 'authorized_local_asset') {
    return Boolean(item.localAssetId?.trim() || item.localSessionTrackId?.trim());
  }
  if (item.sourceType !== 'remote_url') return false;
  if (
    typeof item.durationSec !== 'number' ||
    !Number.isFinite(item.durationSec) ||
    item.durationSec < MIN_FULL_LENGTH_DURATION_SEC
  ) {
    return false;
  }
  return (
    isAuthorizedPlaybackAudioUrl(item.audioUrl, item.mimeType) ||
    isPlayableAudioStreamUrl(item.audioUrl, item.mimeType)
  );
}

export function formatCatalogPlatformLabel(item: Partial<SongRequestItem>): string {
  if (item.provider === 'youtube_music' || item.platform === 'YouTube Music') {
    return 'YouTube Music';
  }
  if (item.sourceType === 'youtube_metadata' || item.provider === 'youtube' || item.platform === 'YouTube') {
    return 'YouTube';
  }
  if (item.sourceType === 'spotify_metadata' || item.provider === 'spotify' || item.platform === 'Spotify') {
    return 'Spotify';
  }
  if (item.provider === 'backend_catalog') return 'Katalog Resmi';
  if (item.provider === 'jamendo') return 'Jamendo';
  if (item.provider === 'internet_archive') return 'Open CC Archive';
  if (item.provider === 'wikimedia_commons') return 'Wikimedia CC';
  if (item.provider === 'audius' || item.platform === 'Audius') return 'Audius';
  if (item.provider === 'local_authorized') return 'Audio Lokal';
  return 'Katalog';
}

export function buildMetadataPlaybackUnavailableMessage(item: Partial<SongRequestItem>): string {
  const safeExternal = sanitizeReferenceUrl(item.externalUrl);
  if (typeof item.unavailabilityReason === 'string' && item.unavailabilityReason.trim()) {
    const base = item.unavailabilityReason.trim();
    if (safeExternal && !base.includes(safeExternal)) {
      return `${base} Buka eksternal: ${safeExternal}`;
    }
    return base;
  }
  const title = typeof item.title === 'string' && item.title.trim() ? item.title.trim() : 'Lagu ini';
  const platformLabel = formatCatalogPlatformLabel(item);
  return safeExternal
    ? `Lagu "${title}" ditemukan di katalog ${platformLabel}, tetapi playback otomatis belum tersedia (sumber audio berizin tidak tersedia). Buka eksternal: ${safeExternal}`
    : `Lagu "${title}" ditemukan di katalog ${platformLabel}, tetapi playback otomatis belum tersedia (sumber audio berizin tidak tersedia).`;
}

export function sanitizeReferenceUrl(url: unknown): string | undefined {
  if (typeof url !== 'string') return undefined;
  const trimmed = url.trim();
  if (!trimmed || /^(blob|data):/i.test(trimmed)) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return undefined;
    if (parsed.username || parsed.password) return undefined;
    for (const [paramKey] of parsed.searchParams.entries()) {
      if (SENSITIVE_URL_PARAM_PATTERN.test(paramKey)) {
        return undefined;
      }
    }
    return parsed.toString();
  } catch {
    return undefined;
  }
}

export function sanitizeHistoryTrackSnapshot(
  item: Partial<SongRequestItem | SongRequestHistoryTrackSnapshot>
): SongRequestHistoryTrackSnapshot {
  const isLegacyRemovedItunes =
    String(item.provider || '').toLowerCase() === 'itunes_preview' ||
    String(item.platform || '').toLowerCase() === 'itunes';
  const provider = normalizeSongRequestProvider(
    item.provider,
    item.sourceType === 'youtube_metadata' || item.sourceType === 'spotify_metadata' || item.sourceType === 'remote_url'
      ? item.sourceType
      : undefined
  );
  const sourceType = normalizeSongRequestSourceType(item.sourceType, provider);
  const cleanDurationSec =
    typeof item.durationSec === 'number' && Number.isFinite(item.durationSec) && item.durationSec > 0
      ? Math.round(item.durationSec)
      : 0;
  const cleanDurationSource =
    item.durationSource === 'provider_metadata' ||
    item.durationSource === 'media_player_prepared' ||
    item.durationSource === 'unknown'
      ? item.durationSource
      : undefined;
  const hasTrustedRemoteDuration = cleanDurationSec >= MIN_FULL_LENGTH_DURATION_SEC;
  const safeAudioUrl =
    !isLegacyRemovedItunes &&
    sourceType === 'remote_url' &&
    item.playable === true &&
    hasTrustedRemoteDuration &&
    isPersistentAuthorizedAudioUrl(item.audioUrl, item.mimeType)
      ? item.audioUrl.trim()
      : undefined;
  const safeExternalUrl = sanitizeReferenceUrl(item.externalUrl);
  const safeSourcePageUrl =
    sanitizeReferenceUrl((item as { sourcePageUrl?: unknown }).sourcePageUrl) || safeExternalUrl;
  const safeLicenseUrl = sanitizeReferenceUrl((item as { licenseUrl?: unknown }).licenseUrl);
  const safeThumbnailUrl = sanitizeReferenceUrl(item.thumbnailUrl);
  const cleanProviderTrackId =
    typeof item.providerTrackId === 'string' && item.providerTrackId.trim()
      ? item.providerTrackId.trim()
      : undefined;
  const cleanRightsHolder =
    typeof item.rightsHolder === 'string' && item.rightsHolder.trim() ? item.rightsHolder.trim() : undefined;
  const cleanLicenseType =
    typeof item.licenseType === 'string' && item.licenseType.trim() ? item.licenseType.trim() : undefined;
  const cleanCopyrightNotice =
    typeof item.copyrightNotice === 'string' && item.copyrightNotice.trim()
      ? item.copyrightNotice.trim()
      : undefined;
  const cleanAttribution =
    typeof (item as { attribution?: unknown }).attribution === 'string' &&
    ((item as { attribution?: string }).attribution || '').trim()
      ? ((item as { attribution?: string }).attribution || '').trim()
      : cleanCopyrightNotice;
  const isPlayableSnapshot =
    !isLegacyRemovedItunes &&
    sourceType === 'remote_url' &&
    item.playable === true &&
    Boolean(safeAudioUrl) &&
    hasTrustedRemoteDuration;

  return {
    id: typeof item.id === 'string' && item.id.trim() ? item.id.trim() : `sr_hist_item_${Date.now()}`,
    title: typeof item.title === 'string' && item.title.trim() ? item.title.trim() : 'Untitled Track',
    artist: typeof item.artist === 'string' && item.artist.trim() ? item.artist.trim() : 'Unknown Artist',
    ...(typeof item.album === 'string' && item.album.trim() ? { album: item.album.trim() } : {}),
    requester: typeof item.requester === 'string' && item.requester.trim() ? item.requester.trim() : 'Viewer',
    durationSec: cleanDurationSec,
    ...(cleanDurationSource ? { durationSource: cleanDurationSource } : {}),
    requestedAt:
      typeof item.requestedAt === 'number' && Number.isFinite(item.requestedAt) && item.requestedAt > 0
        ? Math.round(item.requestedAt)
        : Date.now(),
    sourceType,
    provider,
    ...(cleanProviderTrackId ? { providerTrackId: cleanProviderTrackId } : {}),
    playable: isPlayableSnapshot,
    ...(safeAudioUrl ? { audioUrl: safeAudioUrl } : {}),
    ...(safeExternalUrl ? { externalUrl: safeExternalUrl } : {}),
    ...(safeSourcePageUrl ? { sourcePageUrl: safeSourcePageUrl } : {}),
    ...(safeThumbnailUrl ? { thumbnailUrl: safeThumbnailUrl } : {}),
    ...(typeof item.mimeType === 'string' && item.mimeType.trim() ? { mimeType: item.mimeType.trim() } : {}),
    ...(item.platform ? { platform: item.platform } : {}),
    ...(cleanRightsHolder ? { rightsHolder: cleanRightsHolder } : {}),
    ...(cleanLicenseType ? { licenseType: cleanLicenseType } : {}),
    ...(safeLicenseUrl ? { licenseUrl: safeLicenseUrl } : {}),
    ...(cleanCopyrightNotice ? { copyrightNotice: cleanCopyrightNotice } : {}),
    ...(cleanAttribution ? { attribution: cleanAttribution } : {}),
    ...(typeof item.notes === 'string' && item.notes.trim() ? { notes: item.notes.trim() } : {}),
  };
}

export function sanitizeSongRequestHistoryEntries(entries: unknown): SongRequestHistoryEntry[] {
  if (!Array.isArray(entries)) return [];
  const bySession = new Map<string, SongRequestHistoryEntry>();

  for (const raw of entries) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const candidate = raw as Partial<SongRequestHistoryEntry>;
    const rawSnapshot =
      candidate.trackSnapshot && typeof candidate.trackSnapshot === 'object'
        ? candidate.trackSnapshot
        : {
            id: candidate.trackId || candidate.id || `track_${Date.now()}`,
            title: candidate.title || 'Untitled Track',
            artist: candidate.artist || 'Unknown Artist',
            album: candidate.album,
            requester: candidate.requester || 'Viewer',
            durationSec: candidate.durationSec || 0,
            requestedAt: candidate.startedAt || candidate.timestamp || Date.now(),
            sourceType: candidate.sourceType,
            provider: candidate.provider,
            providerTrackId: candidate.providerTrackId,
            playable: false,
            externalUrl: candidate.externalUrl,
            sourcePageUrl: candidate.sourcePageUrl,
            thumbnailUrl: candidate.thumbnailUrl,
            rightsHolder: candidate.rightsHolder,
            licenseType: candidate.licenseType,
            licenseUrl: candidate.licenseUrl,
            copyrightNotice: candidate.copyrightNotice,
            attribution: candidate.attribution,
          };

    const snapshot = sanitizeHistoryTrackSnapshot(rawSnapshot);
    const sessionId =
      typeof candidate.sessionId === 'string' && candidate.sessionId.trim()
        ? candidate.sessionId.trim()
        : typeof candidate.id === 'string' && candidate.id.trim()
        ? candidate.id.trim()
        : `sr_session_${snapshot.requestedAt}_${Math.random().toString(36).slice(2, 6)}`;
    const startedAt =
      typeof candidate.startedAt === 'number' && Number.isFinite(candidate.startedAt) && candidate.startedAt > 0
        ? Math.round(candidate.startedAt)
        : typeof candidate.timestamp === 'number' && Number.isFinite(candidate.timestamp) && candidate.timestamp > 0
        ? Math.round(candidate.timestamp)
        : snapshot.requestedAt;
    const updatedAt =
      typeof candidate.updatedAt === 'number' && Number.isFinite(candidate.updatedAt) && candidate.updatedAt > 0
        ? Math.round(candidate.updatedAt)
        : startedAt;
    const status: SongRequestHistoryEntry['status'] =
      candidate.status === 'playing' ||
      candidate.status === 'completed' ||
      candidate.status === 'skipped' ||
      candidate.status === 'error'
        ? candidate.status
        : 'completed';

    const sanitized: SongRequestHistoryEntry = {
      id: sessionId,
      sessionId,
      trackId:
        typeof candidate.trackId === 'string' && candidate.trackId.trim()
          ? candidate.trackId.trim()
          : snapshot.id,
      title: snapshot.title,
      artist: snapshot.artist,
      ...(snapshot.album ? { album: snapshot.album } : {}),
      provider: snapshot.provider,
      ...(snapshot.providerTrackId ? { providerTrackId: snapshot.providerTrackId } : {}),
      sourceType: snapshot.sourceType,
      ...(snapshot.thumbnailUrl ? { thumbnailUrl: snapshot.thumbnailUrl } : {}),
      durationSec: snapshot.durationSec,
      ...(snapshot.externalUrl ? { externalUrl: snapshot.externalUrl } : {}),
      ...(snapshot.sourcePageUrl ? { sourcePageUrl: snapshot.sourcePageUrl } : {}),
      requester: snapshot.requester,
      ...(snapshot.rightsHolder ? { rightsHolder: snapshot.rightsHolder } : {}),
      ...(snapshot.licenseType ? { licenseType: snapshot.licenseType } : {}),
      ...(snapshot.licenseUrl ? { licenseUrl: snapshot.licenseUrl } : {}),
      ...(snapshot.copyrightNotice ? { copyrightNotice: snapshot.copyrightNotice } : {}),
      ...(snapshot.attribution ? { attribution: snapshot.attribution } : {}),
      startedAt,
      updatedAt,
      timestamp: startedAt,
      status,
      ...(status === 'error' && typeof candidate.errorMessage === 'string' && candidate.errorMessage.trim()
        ? { errorMessage: candidate.errorMessage.trim() }
        : {}),
      trackSnapshot: snapshot,
    };

    const existing = bySession.get(sessionId);
    if (!existing || sanitized.updatedAt >= existing.updatedAt) {
      bySession.set(sessionId, sanitized);
    }
  }

  return Array.from(bySession.values())
    .sort((a, b) => (b.startedAt !== a.startedAt ? b.startedAt - a.startedAt : b.updatedAt - a.updatedAt))
    .slice(0, MAX_SONG_REQUEST_HISTORY);
}

export class SongRequestEngine {
  private state: SongRequestState = {
    currentTrack: null,
    queue: [],
    history: [],
    isPlaying: false,
    playbackStatus: 'idle',
    currentTimeSec: 0,
    durationSec: 0,
    volume: 85,
    muted: false,
    policy: {
      enabled: true,
      maxQueueSize: 5,
      userCooldownSec: 15,
      allowedRoles: 'all',
      blacklistedKeywords: ['hate', 'spam', 'nsfw', 'toxic', 'rasis'],
    },
    recentAnnouncements: [
      'Song Request siap (Mode A & Mode B). Ketik !play <judul lagu> di chat.',
    ],
    isLiveChatConnected: false,
    audioPlaybackMode: 'idle',
    audioSourceResolved: false,
    audioRoutedToStream: false,
    lastError: null,
    lastCatalogReference: null,
    lastTestPipelineResult: null,
  };

  private listeners: Set<SongRequestListener> = new Set();
  private userLastRequestTime: Map<string, number> = new Map();
  private processedEventIdSet: Set<string> = new Set();
  private processedEventIdQueue: string[] = [];
  private audioElement: HTMLAudioElement | null = null;
  private nativePollTimer: ReturnType<typeof setInterval> | null = null;
  private html5WatchdogTimer: ReturnType<typeof setInterval> | null = null;
  private nativeListenersAttached = false;
  private nativeMusicStateHandle: PluginListenerHandle | null = null;
  private nativeMusicTransportHandle: PluginListenerHandle | null = null;
  private pendingNativeWaiter: {
    trackId: string;
    playbackGeneration: number;
    sessionGeneration: number;
    resolve: (result: { ok: boolean; durationMs?: number; errorMessage?: string }) => void;
    timer: ReturnType<typeof setTimeout> | null;
  } | null = null;
  private cancelPendingHtml5MetadataWait: ((reason?: string) => void) | null = null;
  private watchdogState: {
    trackId: string;
    playbackGeneration: number;
    sessionGeneration: number;
    lastPositionMs: number;
    lastProgressAtMs: number;
    bufferingStartedAtMs: number | null;
  } | null = null;
  private sessionGeneration = 0;
  private playbackGeneration = 0;
  private html5PreparingPlaybackGen = -1;
  private html5PrepareRejection: {
    playbackGeneration: number;
    sessionGeneration: number;
    message: string;
  } | null = null;
  private activePlaybackSessionId: string | null = null;
  private requeueCounter = 0;
  private failureRecoveryCounter = 0;
  private activeFailureRecoveryId = 0;
  private handlingTrackEnd = false;
  private handlingPlaybackFailure = false;
  private lastEndedPlaybackGen = -1;
  private lastHandledFailurePlaybackGen = -1;
  private suppressAudioEvents = false;
  private busUnsubscribe: (() => void) | null = null;

  // Context supplied by App.tsx
  private operatingMode: OperatingMode = 'MODE_A_TIKTOK_COMPANION';
  private youtubeApiKey = '';
  private spotifyAccessToken = '';
  private verifiedRoomOwner: VerifiedRoomOwnerIdentity | null = null;
  private activeLiveRoomId: string | null = null;
  private activeLiveRoomKey: string | null = null;
  private sessionRoomId: string | null = null;
  private sessionUsername: string | null = null;
  private transportLifecyclePhase: LiveTransportLifecyclePhase = 'uninitialized';
  private liveSessionWatermarkMs = 0;
  private modeBStreaming = false;
  private modeBAudioSource: ModeBAudioSource = 'mix';
  private catalogContext: MusicCatalogContext = {};
  private catalogOrchestrator: MusicCatalogOrchestrator = musicCatalogOrchestrator;
  private nativeBridge: NativeAudioBridgeAdapter = nativeAudioBridge;
  private nativePrepareTimeoutMs = 12_000;
  private playbackStallThresholdMs = PLAYBACK_STALL_THRESHOLD_MS;
  private playbackBufferingTimeoutMs = PLAYBACK_BUFFERING_TIMEOUT_MS;
  private nativePollIntervalMs = NATIVE_POSITION_POLL_INTERVAL_MS;
  private html5WatchdogIntervalMs = HTML5_WATCHDOG_CHECK_INTERVAL_MS;
  private html5MetadataWaitTimeoutMs = HTML5_METADATA_WAIT_TIMEOUT_MS;
  private activeLocalObjectUrl: string | null = null;
  private coordinatorUnsubscribe: (() => void) | null = null;
  private commandDiagnostics: SongRequestCommandDiagnostic[] = [];
  private commandStageCounters: Partial<Record<SongRequestCommandStage, number>> = {};
  private commandTraceCounter = 0;

  constructor(
    orchestrator: MusicCatalogOrchestrator = musicCatalogOrchestrator,
    options: SongRequestEngineOptions = {}
  ) {
    this.catalogOrchestrator = orchestrator;
    if (options.nativeBridge) {
      this.nativeBridge = options.nativeBridge;
    }
    if (
      typeof options.nativePrepareTimeoutMs === 'number' &&
      Number.isFinite(options.nativePrepareTimeoutMs) &&
      options.nativePrepareTimeoutMs > 0
    ) {
      this.nativePrepareTimeoutMs = Math.max(50, Math.round(options.nativePrepareTimeoutMs));
    }
    if (
      typeof options.stallThresholdMs === 'number' &&
      Number.isFinite(options.stallThresholdMs) &&
      options.stallThresholdMs > 0
    ) {
      this.playbackStallThresholdMs = Math.max(20, Math.round(options.stallThresholdMs));
    }
    if (
      typeof options.bufferingTimeoutMs === 'number' &&
      Number.isFinite(options.bufferingTimeoutMs) &&
      options.bufferingTimeoutMs > 0
    ) {
      this.playbackBufferingTimeoutMs = Math.max(20, Math.round(options.bufferingTimeoutMs));
    }
    if (
      typeof options.nativePollIntervalMs === 'number' &&
      Number.isFinite(options.nativePollIntervalMs) &&
      options.nativePollIntervalMs > 0
    ) {
      this.nativePollIntervalMs = Math.max(10, Math.round(options.nativePollIntervalMs));
    }
    if (
      typeof options.html5WatchdogIntervalMs === 'number' &&
      Number.isFinite(options.html5WatchdogIntervalMs) &&
      options.html5WatchdogIntervalMs > 0
    ) {
      this.html5WatchdogIntervalMs = Math.max(10, Math.round(options.html5WatchdogIntervalMs));
    }
    if (
      typeof options.html5MetadataWaitTimeoutMs === 'number' &&
      Number.isFinite(options.html5MetadataWaitTimeoutMs) &&
      options.html5MetadataWaitTimeoutMs > 0
    ) {
      this.html5MetadataWaitTimeoutMs = Math.max(20, Math.round(options.html5MetadataWaitTimeoutMs));
    }
    this.coordinatorUnsubscribe = playbackCoordinator.registerChannel('song_request', {
      pauseForFocusLoss: async () => {
        if (this.state.isPlaying) {
          await this.pause();
          return;
        }
        if (
          this.state.playbackStatus === 'searching' ||
          this.state.playbackStatus === 'preparing' ||
          this.state.playbackStatus === 'buffering'
        ) {
          this.playbackGeneration += 1;
          this.clearAllPlaybackWatchdogs();
          this.cancelPendingNativeWaiter('Pemutaran dijeda karena fokus audio berpindah.');
          await this.stopActivePlaybackOnly();
          this.updateState({
            isPlaying: false,
            playbackStatus: this.state.currentTrack ? 'paused' : 'idle',
          });
        }
      },
    });
    this.initAudioElement();
    this.attachNativeListeners();
    this.startChatCommandListener();
  }

  private effectiveVolumeUnit(): number {
    if (this.state.muted) return 0;
    return Math.max(0, Math.min(1, this.state.volume / 100));
  }

  private resetPlaybackWatchdogState(
    trackId: string,
    playbackGeneration: number,
    sessionGeneration: number,
    positionMs: number = 0,
    buffering: boolean = false
  ) {
    const now = Date.now();
    this.watchdogState = {
      trackId,
      playbackGeneration,
      sessionGeneration,
      lastPositionMs: Math.max(0, positionMs),
      lastProgressAtMs: now,
      bufferingStartedAtMs: buffering ? now : null,
    };
  }

  private clearAllPlaybackWatchdogs() {
    this.stopNativePositionPoll();
    this.stopHtml5Watchdog();
    this.watchdogState = null;
  }

  private isSessionTerminated(): boolean {
    return this.transportLifecyclePhase === 'terminated';
  }

  private getMatchingHtml5PrepareRejection(
    gen: number,
    sessionGen: number
  ): { playbackGeneration: number; sessionGeneration: number; message: string } | null {
    const r = this.html5PrepareRejection;
    if (r && r.playbackGeneration === gen && r.sessionGeneration === sessionGen) {
      return r;
    }
    return null;
  }

  private rejectHtml5PrepareShortDuration(
    audio: HTMLAudioElement,
    actualDurationSec: number,
    gen: number,
    sessionGen: number
  ) {
    if (
      this.html5PrepareRejection &&
      this.html5PrepareRejection.playbackGeneration === gen &&
      this.html5PrepareRejection.sessionGeneration === sessionGen
    ) {
      return;
    }
    const message = `Durasi audio aktual terlalu pendek (${Math.round(actualDurationSec)} detik < minimum ${MIN_FULL_LENGTH_DURATION_SEC} detik).`;
    this.html5PrepareRejection = {
      playbackGeneration: gen,
      sessionGeneration: sessionGen,
      message,
    };
    if (this.html5PreparingPlaybackGen === gen) {
      this.html5PreparingPlaybackGen = -1;
    }
    this.activePlaybackSessionId = null;
    this.clearAllPlaybackWatchdogs();
    this.suppressAudioEvents = true;
    try {
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
    } catch {
      // ignore cleanup errors
    } finally {
      this.suppressAudioEvents = false;
    }
    if (this.activeLocalObjectUrl) {
      try {
        URL.revokeObjectURL(this.activeLocalObjectUrl);
      } catch {
        // ignore
      }
      this.activeLocalObjectUrl = null;
    }
    if (gen === this.playbackGeneration && sessionGen === this.sessionGeneration) {
      this.updateState({
        currentTrack: null,
        isPlaying: false,
        playbackStatus: 'error',
        currentTimeSec: 0,
        durationSec: 0,
        audioPlaybackMode: 'idle',
        audioSourceResolved: false,
        audioRoutedToStream: false,
        lastError: message,
      });
    }
  }

  private async handleActivePlaybackFailure(params: {
    trackId: string;
    playbackGeneration: number;
    sessionGeneration: number;
    errorMessage: string;
  }): Promise<void> {
    if (
      params.sessionGeneration !== this.sessionGeneration ||
      params.playbackGeneration !== this.playbackGeneration ||
      this.isSessionTerminated()
    ) {
      return;
    }
    if (
      this.pendingNativeWaiter &&
      this.pendingNativeWaiter.trackId === params.trackId &&
      this.pendingNativeWaiter.playbackGeneration === params.playbackGeneration
    ) {
      return;
    }
    if (
      this.activeFailureRecoveryId !== 0 ||
      this.handlingPlaybackFailure ||
      this.lastHandledFailurePlaybackGen === params.playbackGeneration ||
      this.lastEndedPlaybackGen === params.playbackGeneration
    ) {
      return;
    }
    const active = this.state.currentTrack;
    if (!active || active.id !== params.trackId) {
      return;
    }

    // Record failure and claim recovery ownership synchronously BEFORE any await
    // so duplicate callbacks cannot double-advance and user actions (Stop/Skip/Play) preempt cleanly.
    const recoveryId = ++this.failureRecoveryCounter;
    this.activeFailureRecoveryId = recoveryId;
    this.handlingPlaybackFailure = true;
    this.lastHandledFailurePlaybackGen = params.playbackGeneration;
    const failurePlaybackGen = ++this.playbackGeneration;
    this.html5PreparingPlaybackGen = -1;
    this.html5PrepareRejection = null;
    this.clearAllPlaybackWatchdogs();

    const failedSessionId = this.activePlaybackSessionId;
    this.activePlaybackSessionId = null;
    if (failedSessionId) {
      this.recordSessionHistory(active, 'error', params.errorMessage, failedSessionId);
    }

    const stillOwnsFailureRecovery = (): boolean =>
      this.activeFailureRecoveryId === recoveryId &&
      params.sessionGeneration === this.sessionGeneration &&
      !this.isSessionTerminated();

    try {
      await this.stopActivePlaybackOnly();
      if (!stillOwnsFailureRecovery() || this.playbackGeneration !== failurePlaybackGen) {
        return;
      }

      if (this.state.queue.length > 0) {
        const advancement = await this.playNextPlayableFromQueue({
          failureRecoveryToken: recoveryId,
        });
        if (!stillOwnsFailureRecovery() || advancement.preempted) {
          return;
        }
        if (advancement.started && advancement.playedTrack) {
          this.announce(
            `⚠️ Pemutaran "${active.title}" gagal (${params.errorMessage}). Melanjutkan ke "${advancement.playedTrack.title}".`
          );
          return;
        }
        const failSummary =
          advancement.lastFailureMessage ||
          this.state.lastError ||
          `Pemutaran "${active.title}" gagal (${params.errorMessage}) dan antrean berikutnya tidak dapat diputar.`;
        this.updateState({
          currentTrack: null,
          isPlaying: false,
          playbackStatus: 'error',
          currentTimeSec: 0,
          durationSec: 0,
          audioPlaybackMode: 'idle',
          audioSourceResolved: false,
          audioRoutedToStream: false,
          lastError: failSummary,
        });
        this.announce(`⚠️ ${failSummary}`);
        return;
      }

      this.updateState({
        currentTrack: null,
        isPlaying: false,
        playbackStatus: 'error',
        currentTimeSec: 0,
        durationSec: 0,
        audioPlaybackMode: 'idle',
        audioSourceResolved: false,
        audioRoutedToStream: false,
        lastError: params.errorMessage,
      });
      this.announce(`⚠️ Pemutaran "${active.title}" gagal: ${params.errorMessage}`);
    } finally {
      if (this.activeFailureRecoveryId === recoveryId) {
        this.activeFailureRecoveryId = 0;
        this.handlingPlaybackFailure = false;
      }
    }
  }

  private handleHtml5BufferingSignal() {
    if (this.suppressAudioEvents || !this.state.currentTrack) return;
    if (
      this.state.playbackStatus === 'paused' ||
      this.state.playbackStatus === 'stopped' ||
      this.state.playbackStatus === 'idle' ||
      this.state.playbackStatus === 'completed' ||
      this.state.playbackStatus === 'error'
    ) {
      return;
    }
    if (this.html5PreparingPlaybackGen === this.playbackGeneration) {
      return;
    }
    const active = this.state.currentTrack;
    const now = Date.now();
    if (
      !this.watchdogState ||
      this.watchdogState.trackId !== active.id ||
      this.watchdogState.playbackGeneration !== this.playbackGeneration ||
      this.watchdogState.sessionGeneration !== this.sessionGeneration
    ) {
      const posMs = Math.max(0, Math.round((this.audioElement?.currentTime || 0) * 1000));
      this.watchdogState = {
        trackId: active.id,
        playbackGeneration: this.playbackGeneration,
        sessionGeneration: this.sessionGeneration,
        lastPositionMs: posMs,
        lastProgressAtMs: now,
        bufferingStartedAtMs: now,
      };
    } else if (this.watchdogState.bufferingStartedAtMs === null) {
      this.watchdogState.bufferingStartedAtMs = now;
    }
    this.startHtml5Watchdog();
    if (this.state.isPlaying || this.state.playbackStatus !== 'buffering') {
      this.updateState({
        isPlaying: false,
        playbackStatus: 'buffering',
      });
    }
  }

  private initAudioElement() {
    if (typeof Audio === 'undefined') return;
    try {
      const audio = new Audio();
      audio.preload = 'metadata';
      audio.volume = this.effectiveVolumeUnit();

      audio.addEventListener('waiting', () => {
        this.handleHtml5BufferingSignal();
      });

      audio.addEventListener('stalled', () => {
        this.handleHtml5BufferingSignal();
      });

      audio.addEventListener('playing', () => {
        if (
          this.suppressAudioEvents ||
          !this.state.currentTrack ||
          playbackCoordinator.getSnapshot().activeChannel !== 'song_request'
        ) {
          return;
        }
        if (
          this.html5PrepareRejection &&
          this.html5PrepareRejection.playbackGeneration === this.playbackGeneration &&
          this.html5PrepareRejection.sessionGeneration === this.sessionGeneration
        ) {
          this.suppressAudioEvents = true;
          try {
            if (!audio.paused) audio.pause();
          } catch {
            // ignore
          } finally {
            this.suppressAudioEvents = false;
          }
          return;
        }
        const active = this.state.currentTrack;
        const hasConfirmedDuration = Number.isFinite(audio.duration) && audio.duration > 0;
        if (
          active.sourceType === 'remote_url' &&
          hasConfirmedDuration &&
          audio.duration < MIN_FULL_LENGTH_DURATION_SEC
        ) {
          if (this.html5PreparingPlaybackGen === this.playbackGeneration) {
            this.cancelPendingHtml5MetadataWait?.('Durasi audio aktual terlalu pendek (< 45 detik).');
            this.rejectHtml5PrepareShortDuration(
              audio,
              audio.duration,
              this.playbackGeneration,
              this.sessionGeneration
            );
            return;
          }
          void this.handleActivePlaybackFailure({
            trackId: active.id,
            playbackGeneration: this.playbackGeneration,
            sessionGeneration: this.sessionGeneration,
            errorMessage: `Durasi audio aktual terlalu pendek (${Math.round(audio.duration)} detik < minimum ${MIN_FULL_LENGTH_DURATION_SEC} detik).`,
          });
          return;
        }

        if (this.html5PreparingPlaybackGen === this.playbackGeneration) {
          // While playItem() is awaiting audio.play(), defer history recording and final playing confirmation
          // until playItem() revalidates actual duration after audio.play() resolves.
          return;
        }

        const posMs = Math.max(0, Math.round((audio.currentTime || 0) * 1000));
        this.resetPlaybackWatchdogState(
          active.id,
          this.playbackGeneration,
          this.sessionGeneration,
          posMs,
          false
        );
        this.startHtml5Watchdog();

        const duration = hasConfirmedDuration
          ? Math.round(audio.duration)
          : active.durationSec;
        const confirmedTrack: SongRequestItem = hasConfirmedDuration
          ? {
              ...active,
              durationSec: duration,
              durationSource: 'media_player_prepared',
            }
          : active;
        if (this.activePlaybackSessionId) {
          this.recordSessionHistory(
            confirmedTrack,
            'playing',
            undefined,
            this.activePlaybackSessionId
          );
        }
        this.updateState({
          currentTrack: confirmedTrack,
          isPlaying: true,
          playbackStatus: 'playing',
          durationSec: duration,
          audioPlaybackMode: 'real_html5_audio',
          audioSourceResolved: true,
          audioRoutedToStream: true,
          lastError: null,
        });
      });

      audio.addEventListener('pause', () => {
        if (this.suppressAudioEvents) return;
        if (this.state.playbackStatus === 'stopped' || this.state.playbackStatus === 'idle' || this.state.playbackStatus === 'completed') {
          return;
        }
        if (!audio.ended && this.state.currentTrack) {
          this.clearAllPlaybackWatchdogs();
          this.updateState({
            isPlaying: false,
            playbackStatus: 'paused',
          });
        }
      });

      audio.addEventListener('timeupdate', () => {
        if (this.suppressAudioEvents || !this.state.currentTrack) return;
        const posMs = Math.max(0, Math.round((audio.currentTime || 0) * 1000));
        const w = this.watchdogState;
        if (
          w &&
          w.trackId === this.state.currentTrack.id &&
          w.playbackGeneration === this.playbackGeneration &&
          w.sessionGeneration === this.sessionGeneration &&
          posMs > w.lastPositionMs
        ) {
          w.lastPositionMs = posMs;
          w.lastProgressAtMs = Date.now();
          w.bufferingStartedAtMs = null;
          if (this.state.playbackStatus === 'buffering' && !audio.paused) {
            this.updateState({
              isPlaying: true,
              playbackStatus: 'playing',
            });
          }
        }
        const nextSec = Math.floor(audio.currentTime || 0);
        const dur = Number.isFinite(audio.duration) && audio.duration > 0 ? Math.round(audio.duration) : this.state.durationSec;
        if (nextSec !== this.state.currentTimeSec || dur !== this.state.durationSec) {
          this.updateState({
            currentTimeSec: nextSec,
            durationSec: dur,
          });
        }
      });

      audio.addEventListener('durationchange', () => {
        if (this.suppressAudioEvents) return;
        if (Number.isFinite(audio.duration) && audio.duration > 0) {
          const active = this.state.currentTrack;
          if (
            active &&
            active.sourceType === 'remote_url' &&
            audio.duration < MIN_FULL_LENGTH_DURATION_SEC
          ) {
            if (this.html5PreparingPlaybackGen === this.playbackGeneration) {
              if (this.cancelPendingHtml5MetadataWait !== null) {
                // Pre-play metadata waiter handles short duration before play()
                return;
              }
              this.rejectHtml5PrepareShortDuration(
                audio,
                audio.duration,
                this.playbackGeneration,
                this.sessionGeneration
              );
              return;
            }
            if (
              this.html5PrepareRejection &&
              this.html5PrepareRejection.playbackGeneration === this.playbackGeneration &&
              this.html5PrepareRejection.sessionGeneration === this.sessionGeneration
            ) {
              return;
            }
            void this.handleActivePlaybackFailure({
              trackId: active.id,
              playbackGeneration: this.playbackGeneration,
              sessionGeneration: this.sessionGeneration,
              errorMessage: `Durasi audio aktual terlalu pendek (${Math.round(audio.duration)} detik < minimum ${MIN_FULL_LENGTH_DURATION_SEC} detik).`,
            });
            return;
          }
          if (
            this.html5PrepareRejection &&
            this.html5PrepareRejection.playbackGeneration === this.playbackGeneration &&
            this.html5PrepareRejection.sessionGeneration === this.sessionGeneration
          ) {
            return;
          }
          this.updateState({ durationSec: Math.round(audio.duration) });
        }
      });

      audio.addEventListener('ended', () => {
        if (this.suppressAudioEvents) return;
        this.clearAllPlaybackWatchdogs();
        void this.handleTrackEnded();
      });

      audio.addEventListener('error', () => {
        if (this.suppressAudioEvents) return;
        const active = this.state.currentTrack;
        if (!active) return;
        if (
          this.html5PreparingPlaybackGen === this.playbackGeneration ||
          this.state.playbackStatus === 'preparing'
        ) {
          // Prepare-time error is handled by waitForHtml5RemoteMetadata / playItem() waterfall
          return;
        }
        if (
          !this.activePlaybackSessionId &&
          this.state.playbackStatus !== 'playing' &&
          this.state.playbackStatus !== 'buffering' &&
          this.state.playbackStatus !== 'paused'
        ) {
          return;
        }
        const mediaErr = audio.error;
        const msg = mediaErr
          ? `Gagal memutar audio (kode ${mediaErr.code}). Format atau sumber tidak didukung.`
          : 'Gagal mendekode aliran audio.';
        void this.handleActivePlaybackFailure({
          trackId: active.id,
          playbackGeneration: this.playbackGeneration,
          sessionGeneration: this.sessionGeneration,
          errorMessage: msg,
        });
      });

      this.audioElement = audio;
    } catch (err) {
      console.warn('SongRequest HTMLAudioElement init warning:', err);
    }
  }

  private startHtml5Watchdog() {
    this.stopHtml5Watchdog();
    if (!this.audioElement || this.nativeBridge.isNativeAndroid()) return;
    this.html5WatchdogTimer = setInterval(() => {
      const w = this.watchdogState;
      if (
        !w ||
        w.playbackGeneration !== this.playbackGeneration ||
        w.sessionGeneration !== this.sessionGeneration ||
        this.transportLifecyclePhase === 'terminated'
      ) {
        this.stopHtml5Watchdog();
        return;
      }
      const active = this.state.currentTrack;
      if (!active || active.id !== w.trackId || !this.audioElement) {
        this.stopHtml5Watchdog();
        return;
      }
      if (
        this.state.playbackStatus === 'paused' ||
        this.state.playbackStatus === 'stopped' ||
        this.state.playbackStatus === 'idle' ||
        this.state.playbackStatus === 'completed' ||
        this.state.playbackStatus === 'error'
      ) {
        this.stopHtml5Watchdog();
        return;
      }
      if (this.state.playbackStatus === 'preparing') {
        return;
      }

      const now = Date.now();
      const posMs = Math.max(0, Math.round((this.audioElement.currentTime || 0) * 1000));
      if (posMs > w.lastPositionMs) {
        w.lastPositionMs = posMs;
        w.lastProgressAtMs = now;
        w.bufferingStartedAtMs = null;
        return;
      }

      if (this.state.playbackStatus === 'buffering' || w.bufferingStartedAtMs !== null) {
        const bufStart = w.bufferingStartedAtMs ?? w.lastProgressAtMs;
        if (now - bufStart >= this.playbackBufferingTimeoutMs) {
          void this.handleActivePlaybackFailure({
            trackId: active.id,
            playbackGeneration: w.playbackGeneration,
            sessionGeneration: w.sessionGeneration,
            errorMessage: `Buffering audio melebihi batas ${Math.round(this.playbackBufferingTimeoutMs / 1000)} detik.`,
          });
        }
        return;
      }

      if (this.state.playbackStatus === 'playing') {
        if (now - w.lastProgressAtMs >= this.playbackStallThresholdMs) {
          void this.handleActivePlaybackFailure({
            trackId: active.id,
            playbackGeneration: w.playbackGeneration,
            sessionGeneration: w.sessionGeneration,
            errorMessage: `Pemutaran audio macet (posisi tidak bergerak selama ${Math.round(this.playbackStallThresholdMs / 1000)} detik).`,
          });
        }
      }
    }, this.html5WatchdogIntervalMs);
  }

  private stopHtml5Watchdog() {
    if (this.html5WatchdogTimer !== null) {
      clearInterval(this.html5WatchdogTimer);
      this.html5WatchdogTimer = null;
    }
  }

  private waitForHtml5RemoteMetadata(
    audio: HTMLAudioElement,
    gen: number,
    sessionGen: number
  ): Promise<{
    ok: boolean;
    durationSec: number | null;
    unavailableReason: string | null;
    errorMessage?: string;
  }> {
    this.cancelPendingHtml5MetadataWait?.('Digantikan oleh pemeriksaan metadata baru.');

    const getKnownDuration = (): number | null =>
      Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : null;

    const immediateDur = getKnownDuration();
    if (immediateDur !== null) {
      return Promise.resolve({
        ok: true,
        durationSec: immediateDur,
        unavailableReason: null,
      });
    }

    if (typeof audio.readyState === 'number' && audio.readyState >= 1) {
      return Promise.resolve({
        ok: true,
        durationSec: null,
        unavailableReason: 'Durasi aktual audio tidak dilaporkan oleh browser.',
      });
    }

    return new Promise((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;

      const cleanup = () => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        if (typeof audio.removeEventListener === 'function') {
          audio.removeEventListener('loadedmetadata', onMetadata);
          audio.removeEventListener('durationchange', onDurationChange);
          audio.removeEventListener('canplay', onMetadata);
          audio.removeEventListener('error', onError);
        }
        if (this.cancelPendingHtml5MetadataWait === cancelFn) {
          this.cancelPendingHtml5MetadataWait = null;
        }
      };

      const finish = (result: {
        ok: boolean;
        durationSec: number | null;
        unavailableReason: string | null;
        errorMessage?: string;
      }) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(result);
      };

      const isStale = () =>
        gen !== this.playbackGeneration ||
        sessionGen !== this.sessionGeneration ||
        this.transportLifecyclePhase === 'terminated';

      const onDurationChange = () => {
        if (settled) return;
        if (isStale()) {
          finish({ ok: false, durationSec: null, unavailableReason: null, errorMessage: 'Pemutaran dibatalkan.' });
          return;
        }
        const dur = getKnownDuration();
        if (dur !== null) {
          finish({ ok: true, durationSec: dur, unavailableReason: null });
        }
      };

      const onMetadata = () => {
        if (settled) return;
        if (isStale()) {
          finish({ ok: false, durationSec: null, unavailableReason: null, errorMessage: 'Pemutaran dibatalkan.' });
          return;
        }
        const dur = getKnownDuration();
        finish({
          ok: true,
          durationSec: dur,
          unavailableReason: dur === null ? 'Durasi aktual audio tidak dilaporkan oleh browser.' : null,
        });
      };

      const onError = () => {
        if (settled) return;
        const mediaErr = audio.error;
        finish({
          ok: false,
          durationSec: null,
          unavailableReason: null,
          errorMessage: mediaErr
            ? `Gagal memuat metadata audio (kode ${mediaErr.code}).`
            : 'Gagal memuat sumber audio.',
        });
      };

      const cancelFn = (reason: string = 'Menunggu metadata audio dibatalkan.') => {
        finish({ ok: false, durationSec: null, unavailableReason: null, errorMessage: reason });
      };

      this.cancelPendingHtml5MetadataWait = cancelFn;

      audio.addEventListener('loadedmetadata', onMetadata);
      audio.addEventListener('durationchange', onDurationChange);
      audio.addEventListener('canplay', onMetadata);
      audio.addEventListener('error', onError);

      timer = setTimeout(() => {
        if (isStale()) {
          finish({ ok: false, durationSec: null, unavailableReason: null, errorMessage: 'Pemutaran dibatalkan.' });
          return;
        }
        const dur = getKnownDuration();
        finish({
          ok: true,
          durationSec: dur,
          unavailableReason:
            dur === null
              ? 'Durasi aktual audio tidak tersedia dalam batas waktu tunggu metadata; memakai metadata provider.'
              : null,
        });
      }, this.html5MetadataWaitTimeoutMs);
    });
  }

  private armNativePrepareWaiter(
    trackId: string,
    playbackGeneration: number,
    sessionGeneration: number
  ): Promise<{ ok: boolean; durationMs?: number; errorMessage?: string }> {
    this.cancelPendingNativeWaiter('Pemutaran native digantikan oleh trek baru.');
    return new Promise((resolve) => {
      const waiter: NonNullable<SongRequestEngine['pendingNativeWaiter']> = {
        trackId,
        playbackGeneration,
        sessionGeneration,
        resolve,
        timer: setTimeout(() => {
          if (this.pendingNativeWaiter === waiter) {
            this.pendingNativeWaiter = null;
            resolve({
              ok: false,
              errorMessage: 'Timeout menunggu konfirmasi Android MediaPlayer.',
            });
          }
        }, this.nativePrepareTimeoutMs),
      };
      this.pendingNativeWaiter = waiter;
    });
  }

  private resolvePendingNativeWaiter(
    trackId: string,
    result: { ok: boolean; durationMs?: number; errorMessage?: string }
  ) {
    const waiter = this.pendingNativeWaiter;
    if (!waiter) return;
    if (waiter.trackId !== trackId) return;
    if (
      waiter.playbackGeneration !== this.playbackGeneration ||
      waiter.sessionGeneration !== this.sessionGeneration
    ) {
      this.pendingNativeWaiter = null;
      if (waiter.timer !== null) {
        clearTimeout(waiter.timer);
      }
      waiter.resolve({
        ok: false,
        errorMessage: 'Pemutaran native dibatalkan karena generasi/sesi berubah.',
      });
      return;
    }
    this.pendingNativeWaiter = null;
    if (waiter.timer !== null) {
      clearTimeout(waiter.timer);
    }
    waiter.resolve(result);
  }

  private cancelPendingNativeWaiter(reason: string = 'Pemutaran native dibatalkan.') {
    const waiter = this.pendingNativeWaiter;
    if (!waiter) return;
    this.pendingNativeWaiter = null;
    if (waiter.timer !== null) {
      clearTimeout(waiter.timer);
    }
    waiter.resolve({ ok: false, errorMessage: reason });
  }

  private attachNativeListeners() {
    if (this.nativeListenersAttached || !this.nativeBridge.isNativeAndroid()) return;
    this.nativeListenersAttached = true;

    void this.nativeBridge
      .onMusicState((ev: MusicStateEvent) => {
        this.handleNativeMusicState(ev);
      })
      .then((handle) => {
        this.nativeMusicStateHandle = handle;
      });

    void this.nativeBridge
      .onMusicTransport((ev) => {
        if (ev.command === 'play') {
          void this.resume();
        } else if (ev.command === 'pause') {
          void this.pause();
        } else if (ev.command === 'next') {
          void this.skipTrack('MediaSession');
        } else if (ev.command === 'stop') {
          void this.stop();
        }
      })
      .then((handle) => {
        this.nativeMusicTransportHandle = handle;
      });
  }

  private handleNativeMusicState(ev: MusicStateEvent) {
    const active = this.state.currentTrack;
    const waiter = this.pendingNativeWaiter;

    if (waiter) {
      if (
        waiter.playbackGeneration !== this.playbackGeneration ||
        waiter.sessionGeneration !== this.sessionGeneration
      ) {
        this.cancelPendingNativeWaiter('Sesi atau generasi pemutaran berubah.');
        return;
      }
      if (ev.trackId && ev.trackId === waiter.trackId) {
        if (ev.status === 'playing') {
          this.resolvePendingNativeWaiter(ev.trackId, {
            ok: true,
            durationMs: ev.durationMs,
          });
        } else if (ev.status === 'error') {
          const errMsg = ev.errorMessage || 'Terjadi kesalahan pemutaran native Android.';
          this.resolvePendingNativeWaiter(ev.trackId, {
            ok: false,
            errorMessage: errMsg,
          });
          // playItem() handles cleanup & waterfall transition cleanly when waiter rejects
          return;
        }
      } else if (ev.trackId && ev.trackId !== waiter.trackId) {
        // Stale event from a previous track while preparing a new candidate
        return;
      }
    }

    if (!active && ev.status !== 'stopped' && ev.status !== 'idle') {
      return;
    }
    if (active && ev.trackId && ev.trackId !== active.id) {
      return;
    }

    const posMs = Math.max(0, ev.positionMs || 0);
    const posSec = Math.floor(posMs / 1000);
    const durSec =
      ev.durationMs && ev.durationMs > 0
        ? Math.round(ev.durationMs / 1000)
        : active?.durationSec || this.state.durationSec;

    switch (ev.status) {
      case 'preparing':
        this.updateState({
          isPlaying: false,
          playbackStatus: 'preparing',
          currentTimeSec: posSec,
          durationSec: durSec,
          audioPlaybackMode: 'native_android_media',
          lastError: null,
        });
        break;
      case 'buffering': {
        if (!active || this.pendingNativeWaiter) return;
        const now = Date.now();
        if (
          !this.watchdogState ||
          this.watchdogState.trackId !== active.id ||
          this.watchdogState.playbackGeneration !== this.playbackGeneration ||
          this.watchdogState.sessionGeneration !== this.sessionGeneration
        ) {
          this.watchdogState = {
            trackId: active.id,
            playbackGeneration: this.playbackGeneration,
            sessionGeneration: this.sessionGeneration,
            lastPositionMs: posMs,
            lastProgressAtMs: now,
            bufferingStartedAtMs: now,
          };
        } else if (this.watchdogState.bufferingStartedAtMs === null) {
          this.watchdogState.bufferingStartedAtMs = now;
        }
        this.updateState({
          isPlaying: false,
          playbackStatus: 'buffering',
          currentTimeSec: posSec,
          durationSec: durSec,
          audioPlaybackMode: 'native_android_media',
        });
        this.startNativePositionPoll();
        break;
      }
      case 'playing': {
        if (active) {
          const now = Date.now();
          if (
            !this.watchdogState ||
            this.watchdogState.trackId !== active.id ||
            this.watchdogState.playbackGeneration !== this.playbackGeneration ||
            this.watchdogState.sessionGeneration !== this.sessionGeneration
          ) {
            this.resetPlaybackWatchdogState(
              active.id,
              this.playbackGeneration,
              this.sessionGeneration,
              posMs,
              false
            );
          } else {
            this.watchdogState.bufferingStartedAtMs = null;
            this.watchdogState.lastPositionMs = Math.max(this.watchdogState.lastPositionMs, posMs);
            this.watchdogState.lastProgressAtMs = now;
          }
        }
        this.startNativePositionPoll();
        const hasConfirmedDuration =
          typeof ev.durationMs === 'number' && Number.isFinite(ev.durationMs) && ev.durationMs > 0;
        const updatedTrack = active
          ? hasConfirmedDuration
            ? {
                ...active,
                durationSec: Math.round(ev.durationMs! / 1000),
                durationSource: 'media_player_prepared' as const,
              }
            : active
          : undefined;
        if (updatedTrack && this.activePlaybackSessionId) {
          this.recordSessionHistory(updatedTrack, 'playing', undefined, this.activePlaybackSessionId);
        }
        this.updateState({
          ...(updatedTrack ? { currentTrack: updatedTrack } : {}),
          isPlaying: true,
          playbackStatus: 'playing',
          currentTimeSec: posSec,
          durationSec: durSec,
          audioPlaybackMode: 'native_android_media',
          audioRoutedToStream: true,
          lastError: null,
        });
        break;
      }
      case 'paused':
        this.clearAllPlaybackWatchdogs();
        this.updateState({
          isPlaying: false,
          playbackStatus: 'paused',
          currentTimeSec: posSec,
          durationSec: durSec,
        });
        break;
      case 'completed':
        if (this.pendingNativeWaiter) {
          return;
        }
        this.clearAllPlaybackWatchdogs();
        void this.handleTrackEnded();
        break;
      case 'stopped':
        this.clearAllPlaybackWatchdogs();
        if (!this.pendingNativeWaiter) {
          this.updateState({
            isPlaying: false,
            playbackStatus: 'stopped',
            currentTimeSec: 0,
            audioPlaybackMode: 'idle',
            audioRoutedToStream: false,
          });
        }
        break;
      case 'error': {
        this.clearAllPlaybackWatchdogs();
        const errMsg = ev.errorMessage || 'Terjadi kesalahan pemutaran native Android.';
        if (active) {
          void this.handleActivePlaybackFailure({
            trackId: active.id,
            playbackGeneration: this.playbackGeneration,
            sessionGeneration: this.sessionGeneration,
            errorMessage: errMsg,
          });
        } else {
          this.activePlaybackSessionId = null;
          this.updateState({
            isPlaying: false,
            playbackStatus: 'error',
            currentTimeSec: 0,
            audioPlaybackMode: 'idle',
            audioSourceResolved: false,
            audioRoutedToStream: false,
            lastError: errMsg,
          });
        }
        break;
      }
      default:
        break;
    }
  }

  private startNativePositionPoll() {
    this.stopNativePositionPoll();
    if (!this.nativeBridge.isNativeAndroid()) return;
    this.nativePollTimer = setInterval(() => {
      if (
        this.state.playbackStatus !== 'playing' &&
        this.state.playbackStatus !== 'preparing' &&
        this.state.playbackStatus !== 'buffering'
      ) {
        this.stopNativePositionPoll();
        return;
      }
      const expectedTrackId = this.state.currentTrack?.id;
      const expectedPlaybackGen = this.playbackGeneration;
      const expectedSessionGen = this.sessionGeneration;
      void this.nativeBridge.getMusicStatus().then((snap) => {
        if (
          expectedSessionGen !== this.sessionGeneration ||
          expectedPlaybackGen !== this.playbackGeneration ||
          this.transportLifecyclePhase === 'terminated'
        ) {
          return;
        }
        const active = this.state.currentTrack;
        if (!active || active.id !== expectedTrackId || (snap.trackId && snap.trackId !== active.id)) return;
        if (this.pendingNativeWaiter) {
          if (snap.status === 'playing' && snap.trackId === this.pendingNativeWaiter.trackId) {
            this.resolvePendingNativeWaiter(snap.trackId, { ok: true, durationMs: snap.durationMs });
          } else if (snap.status === 'error' && snap.trackId === this.pendingNativeWaiter.trackId) {
            this.resolvePendingNativeWaiter(snap.trackId, {
              ok: false,
              errorMessage: snap.errorMessage || 'Kesalahan pemutaran native Android.',
            });
          }
          return;
        }
        if (snap.status === 'completed') {
          this.clearAllPlaybackWatchdogs();
          void this.handleTrackEnded();
          return;
        }
        if (snap.status === 'error') {
          void this.handleActivePlaybackFailure({
            trackId: active.id,
            playbackGeneration: expectedPlaybackGen,
            sessionGeneration: expectedSessionGen,
            errorMessage: snap.errorMessage || 'Kesalahan pemutaran native Android.',
          });
          return;
        }
        if (snap.status === 'paused') {
          this.clearAllPlaybackWatchdogs();
          this.updateState({
            isPlaying: false,
            playbackStatus: 'paused',
            currentTimeSec: Math.max(0, Math.floor((snap.positionMs || 0) / 1000)),
            durationSec: snap.durationMs > 0 ? Math.round(snap.durationMs / 1000) : this.state.durationSec,
          });
          return;
        }
        if (snap.status === 'stopped' || snap.status === 'idle') {
          this.clearAllPlaybackWatchdogs();
          this.updateState({
            isPlaying: false,
            playbackStatus: snap.status,
            currentTimeSec: 0,
            audioPlaybackMode: 'idle',
            audioRoutedToStream: false,
          });
          return;
        }

        const now = Date.now();
        const posMs = Math.max(0, snap.positionMs || 0);
        const posSec = Math.floor(posMs / 1000);
        const durSec = snap.durationMs > 0 ? Math.round(snap.durationMs / 1000) : this.state.durationSec;

        if (
          !this.watchdogState ||
          this.watchdogState.trackId !== active.id ||
          this.watchdogState.playbackGeneration !== expectedPlaybackGen ||
          this.watchdogState.sessionGeneration !== expectedSessionGen
        ) {
          this.watchdogState = {
            trackId: active.id,
            playbackGeneration: expectedPlaybackGen,
            sessionGeneration: expectedSessionGen,
            lastPositionMs: posMs,
            lastProgressAtMs: now,
            bufferingStartedAtMs: snap.status === 'buffering' ? now : null,
          };
        }

        if (snap.status === 'buffering') {
          if (this.watchdogState.bufferingStartedAtMs === null) {
            this.watchdogState.bufferingStartedAtMs = now;
          }
          if (
            posSec !== this.state.currentTimeSec ||
            durSec !== this.state.durationSec ||
            this.state.isPlaying !== false ||
            this.state.playbackStatus !== 'buffering'
          ) {
            this.updateState({
              currentTimeSec: posSec,
              durationSec: durSec,
              isPlaying: false,
              playbackStatus: 'buffering',
            });
          }
          if (now - this.watchdogState.bufferingStartedAtMs >= this.playbackBufferingTimeoutMs) {
            void this.handleActivePlaybackFailure({
              trackId: active.id,
              playbackGeneration: expectedPlaybackGen,
              sessionGeneration: expectedSessionGen,
              errorMessage: `Buffering audio melebihi batas ${Math.round(this.playbackBufferingTimeoutMs / 1000)} detik.`,
            });
          }
          return;
        }

        if (snap.status === 'playing') {
          if (snap.isPlaying) {
            this.watchdogState.bufferingStartedAtMs = null;
            if (posMs > this.watchdogState.lastPositionMs) {
              this.watchdogState.lastPositionMs = posMs;
              this.watchdogState.lastProgressAtMs = now;
            } else if (now - this.watchdogState.lastProgressAtMs >= this.playbackStallThresholdMs) {
              void this.handleActivePlaybackFailure({
                trackId: active.id,
                playbackGeneration: expectedPlaybackGen,
                sessionGeneration: expectedSessionGen,
                errorMessage: `Pemutaran audio macet (posisi tidak bergerak selama ${Math.round(this.playbackStallThresholdMs / 1000)} detik).`,
              });
              return;
            }
          } else {
            // Native status says 'playing' but player reports isPlaying=false: reflect honestly and guard stall
            if (posMs > this.watchdogState.lastPositionMs) {
              this.watchdogState.lastPositionMs = posMs;
              this.watchdogState.lastProgressAtMs = now;
            } else if (now - this.watchdogState.lastProgressAtMs >= this.playbackStallThresholdMs) {
              void this.handleActivePlaybackFailure({
                trackId: active.id,
                playbackGeneration: expectedPlaybackGen,
                sessionGeneration: expectedSessionGen,
                errorMessage: `Pemutaran audio terhenti (isPlaying=false selama ${Math.round(this.playbackStallThresholdMs / 1000)} detik).`,
              });
              return;
            }
          }

          const desiredStatus: SongPlaybackStatus = snap.isPlaying ? 'playing' : 'buffering';
          if (
            posSec !== this.state.currentTimeSec ||
            durSec !== this.state.durationSec ||
            snap.isPlaying !== this.state.isPlaying ||
            desiredStatus !== this.state.playbackStatus
          ) {
            this.updateState({
              currentTimeSec: posSec,
              durationSec: durSec,
              isPlaying: snap.isPlaying,
              playbackStatus: desiredStatus,
            });
          }
        }
      });
    }, this.nativePollIntervalMs);
  }

  private stopNativePositionPoll() {
    if (this.nativePollTimer !== null) {
      clearInterval(this.nativePollTimer);
      this.nativePollTimer = null;
    }
  }

  private isDuplicateChatEvent(eventId?: string): boolean {
    const id = (eventId || '').trim();
    if (!id) return false;
    if (this.processedEventIdSet.has(id)) {
      return true;
    }
    this.processedEventIdSet.add(id);
    this.processedEventIdQueue.push(id);
    if (this.processedEventIdQueue.length > 200) {
      const oldest = this.processedEventIdQueue.shift();
      if (oldest) {
        this.processedEventIdSet.delete(oldest);
      }
    }
    return false;
  }

  private isAuthorizedHostChatSender(event: StreamEvent): boolean {
    const verifiedOwner = this.verifiedRoomOwner;
    if (!verifiedOwner || verifiedOwner.verifiedByTransport !== true) {
      return false;
    }
    const ownerId = (verifiedOwner.ownerUserId || '').trim();
    const ownerRoomId = (verifiedOwner.roomId || '').trim();
    const senderUserId = typeof event.userId === 'string' ? event.userId.trim() : '';
    if (!ownerId || !ownerRoomId || !senderUserId) {
      return false;
    }
    if (!this.activeLiveRoomId || this.activeLiveRoomId !== ownerRoomId) {
      return false;
    }
    return senderUserId === ownerId;
  }

  private resetSessionForLiveBoundary(nextConnected: boolean) {
    this.activeFailureRecoveryId = 0;
    this.handlingPlaybackFailure = false;
    this.sessionGeneration += 1;
    this.playbackGeneration += 1;
    this.html5PreparingPlaybackGen = -1;
    this.html5PrepareRejection = null;
    this.clearAllPlaybackWatchdogs();
    this.cancelPendingHtml5MetadataWait?.('Sesi TikTok LIVE berubah atau terputus.');
    this.cancelPendingNativeWaiter('Sesi TikTok LIVE berubah atau terputus.');

    const prevTrack = this.state.currentTrack;
    const prevSessionId = this.activePlaybackSessionId;
    this.activePlaybackSessionId = null;
    if (prevTrack && prevSessionId) {
      this.recordSessionHistory(prevTrack, 'skipped', undefined, prevSessionId);
    }

    this.userLastRequestTime.clear();
    this.processedEventIdSet.clear();
    this.processedEventIdQueue = [];

    void this.stopActivePlaybackOnly();

    this.updateState({
      isLiveChatConnected: nextConnected,
      currentTrack: null,
      queue: [],
      isPlaying: false,
      playbackStatus: 'idle',
      currentTimeSec: 0,
      durationSec: 0,
      audioPlaybackMode: 'idle',
      audioSourceResolved: false,
      audioRoutedToStream: false,
      lastError: null,
      lastCatalogReference: null,
    });
  }

  public getLiveTransportLifecyclePhase(): LiveTransportLifecyclePhase {
    return this.transportLifecyclePhase;
  }

  public getSessionGeneration(): number {
    return this.sessionGeneration;
  }

  /**
   * Mengklasifikasikan status transport TikTok LIVE secara eksplisit agar gangguan sementara
   * (reconnecting / resolving_room / NETWORK_UNAVAILABLE) menjaga lagu & antrean aktif,
   * sementara LIVE_ENDED, disconnect eksplisit, error terminal, dan pindah room mereset sesi sekali saja.
   */
  public handleLiveTransportStatus(
    input: LiveTransportStatusInput
  ): LiveTransportLifecycleClassification {
    const classification = classifyLiveTransportStatus(input);
    const nextRoomId = (input.roomId || '').trim();
    const nextUsername = (input.username || '').trim().replace(/^@+/, '').toLowerCase();
    const hasMetaKey = Boolean(nextRoomId || nextUsername);
    const nextRoomKey = hasMetaKey ? `${nextRoomId}::${nextUsername}` : null;
    const timestampMs =
      typeof input.timestampMs === 'number' && Number.isFinite(input.timestampMs) && input.timestampMs > 0
        ? input.timestampMs
        : Date.now();

    if (classification.action === 'connect') {
      const prevRoomId = this.sessionRoomId || this.activeLiveRoomId;
      const prevUsername = this.sessionUsername;
      const roomIdSwitched =
        Boolean(prevRoomId) && Boolean(nextRoomId) && prevRoomId !== nextRoomId;
      const usernameSwitched =
        Boolean(prevUsername) && Boolean(nextUsername) && prevUsername !== nextUsername;
      const switchedRoomOrAccount =
        roomIdSwitched ||
        usernameSwitched ||
        (this.activeLiveRoomKey !== null &&
          nextRoomKey !== null &&
          !prevRoomId &&
          !nextRoomId &&
          this.activeLiveRoomKey !== nextRoomKey);

      const enteringFreshSession =
        this.transportLifecyclePhase === 'uninitialized' ||
        this.transportLifecyclePhase === 'terminated';
      const resumingInterruption = this.transportLifecyclePhase === 'transient_interruption';

      if (switchedRoomOrAccount || input.resetSession) {
        this.liveSessionWatermarkMs = Math.max(this.liveSessionWatermarkMs, timestampMs);
        this.sessionRoomId = nextRoomId || null;
        this.sessionUsername = nextUsername || null;
        this.activeLiveRoomKey = nextRoomKey;
        this.activeLiveRoomId = nextRoomId || null;
        if (!this.verifiedRoomOwner || !nextRoomId || this.verifiedRoomOwner.roomId !== nextRoomId) {
          this.verifiedRoomOwner = null;
        }
        this.transportLifecyclePhase = 'connected';
        this.resetSessionForLiveBoundary(true);
        return classification;
      }

      if (enteringFreshSession) {
        this.liveSessionWatermarkMs = Math.max(this.liveSessionWatermarkMs, timestampMs);
      }

      if (nextRoomId) {
        this.sessionRoomId = nextRoomId;
        this.activeLiveRoomId = nextRoomId;
      }
      if (nextUsername) {
        this.sessionUsername = nextUsername;
      }
      if (this.sessionRoomId || this.sessionUsername) {
        this.activeLiveRoomKey = `${this.sessionRoomId || ''}::${this.sessionUsername || ''}`;
      } else if (nextRoomKey) {
        this.activeLiveRoomKey = nextRoomKey;
      }

      this.transportLifecyclePhase = 'connected';
      if (!this.state.isLiveChatConnected) {
        this.updateState({ isLiveChatConnected: true });
      }
      return classification;
    }

    if (classification.action === 'preserve_interruption') {
      // Hanya menandai sesi aktif/inisialisasi sebagai terganggu sementara.
      // Setelah LIVE_ENDED / disconnect, polling berikutnya tetap terminated hingga room LIVE kembali.
      if (this.transportLifecyclePhase !== 'terminated') {
        this.transportLifecyclePhase = 'transient_interruption';
      }
      if (this.state.isLiveChatConnected) {
        this.updateState({ isLiveChatConnected: false });
      }
      return classification;
    }

    const hadActiveSession =
      this.transportLifecyclePhase === 'connected' ||
      this.transportLifecyclePhase === 'transient_interruption' ||
      this.state.isLiveChatConnected ||
      this.sessionRoomId !== null ||
      this.sessionUsername !== null ||
      this.activeLiveRoomKey !== null ||
      this.activeLiveRoomId !== null ||
      Boolean(this.pendingNativeWaiter) ||
      Boolean(input.resetSession);

    const alreadyTerminatedWithoutSession =
      this.transportLifecyclePhase === 'terminated' && !hadActiveSession;

    this.sessionRoomId = null;
    this.sessionUsername = null;
    this.activeLiveRoomKey = null;
    this.activeLiveRoomId = null;
    this.verifiedRoomOwner = null;
    this.transportLifecyclePhase = 'terminated';

    if (alreadyTerminatedWithoutSession) {
      return classification;
    }

    if (hadActiveSession) {
      this.resetSessionForLiveBoundary(false);
    } else if (this.state.isLiveChatConnected) {
      this.updateState({ isLiveChatConnected: false });
    }
    return classification;
  }

  /**
   * Dipanggil saat koneksi, akun target, atau room TikTok LIVE berubah agar watermark &
   * batas sesi mengisolasi antrean dan playback antar sesi LIVE secara ketat.
   */
  public handleLiveConnectionChange(
    connected: boolean,
    connectedAtMs: number = Date.now(),
    sessionMeta?: { roomId?: string | null; username?: string | null; resetSession?: boolean }
  ) {
    this.handleLiveTransportStatus({
      state: connected ? 'connected_direct' : 'disconnected',
      roomStatus: connected ? 'live' : 'unknown',
      roomId: sessionMeta?.roomId,
      username: sessionMeta?.username,
      timestampMs: connectedAtMs,
      resetSession: sessionMeta?.resetSession,
    });
  }

  public getCommandDiagnostics(): SongRequestCommandDiagnostic[] {
    return this.commandDiagnostics.map((entry) => ({
      ...entry,
      stageTrace: entry.stageTrace.map((item) => ({ ...item })),
    }));
  }

  /**
   * Penghitung tahap. Setiap tahap hanya naik saat tahap itu benar-benar dieksekusi,
   * sehingga penghitung tidak bisa dipakai untuk mengklaim tahap yang dilewati.
   */
  public getCommandStageCounters(): Partial<Record<SongRequestCommandStage, number>> {
    return { ...this.commandStageCounters };
  }

  public clearCommandDiagnostics(): void {
    this.commandDiagnostics = [];
    this.commandStageCounters = {};
  }

  private noteCommandStageCount(stage: SongRequestCommandStage): void {
    this.commandStageCounters[stage] = (this.commandStageCounters[stage] || 0) + 1;
  }

  /** Catat satu tahap untuk satu perintah. Satu tahap paling banyak tercatat sekali. */
  private recordCommandStage(traceId: string | undefined, stage: SongRequestCommandStage): void {
    if (!traceId) return;
    const target = this.commandDiagnostics.find((item) => item.traceId === traceId);
    if (!target) return;
    if (target.stageTrace.some((item) => item.stage === stage)) return;
    target.stageTrace.push({ stage, atMs: Date.now() });
    this.noteCommandStageCount(stage);
  }

  private recordCommandDiagnostic(
    event: StreamEvent,
    status: SongRequestCommandStageStatus,
    detail: string,
    reason?: SongRequestCommandBlockReason,
    lastSuccessfulStage: SongRequestCommandStage = 'received_on_bus'
  ): string {
    const rawText = (event.detail || '').trim();
    const parts = rawText.split(/\s+/);
    const command = (parts[0] || '').toLowerCase();
    const query = parts.slice(1).join(' ').trim();
    const nativeReceivedAtMs =
      typeof event.nativeReceivedAtMs === 'number' &&
      Number.isFinite(event.nativeReceivedAtMs) &&
      event.nativeReceivedAtMs > 0
        ? event.nativeReceivedAtMs
        : null;
    const ipcDelayMs =
      nativeReceivedAtMs !== null ? Math.max(0, Date.now() - nativeReceivedAtMs) : null;

    const receivedAtMs = Date.now();
    const traceId = `sr_cmd_${++this.commandTraceCounter}_${receivedAtMs}`;
    const stageTrace: SongRequestCommandStageEvent[] = [
      { stage: 'received_on_bus', atMs: receivedAtMs },
    ];
    if (lastSuccessfulStage !== 'received_on_bus') {
      stageTrace.push({ stage: lastSuccessfulStage, atMs: receivedAtMs });
    }
    const entry: SongRequestCommandDiagnostic = {
      traceId,
      receivedAtMs,
      commandCategory: normalizeSongRequestCommandCategory(command),
      queryLength: query.length,
      isSimulation: Boolean(event.isSimulation),
      nativeDeliveryMode: event.nativeDeliveryMode,
      commandsAllowed: event.commandsAllowed,
      sideEffectsAllowed: event.sideEffectsAllowed,
      displayOnly: event.displayOnly,
      ipcDelayMs,
      transportLifecyclePhase: this.transportLifecyclePhase,
      isLiveChatConnected: this.state.isLiveChatConnected,
      status,
      lastSuccessfulStage,
      stageTrace,
      ...(reason ? { reason } : {}),
      detail,
    };

    this.noteCommandStageCount('received_on_bus');
    if (lastSuccessfulStage !== 'received_on_bus') {
      this.noteCommandStageCount(lastSuccessfulStage);
    }
    this.commandDiagnostics.push(entry);
    if (this.commandDiagnostics.length > MAX_COMMAND_DIAGNOSTICS) {
      this.commandDiagnostics.shift();
    }
    return traceId;
  }

  private updateCommandDiagnostic(
    traceId: string | undefined,
    patch: Partial<
      Pick<
        SongRequestCommandDiagnostic,
        | 'status'
        | 'lastSuccessfulStage'
        | 'reason'
        | 'detail'
        | 'completedAtMs'
        | 'resolvedProvider'
        | 'resolvedTrackTitle'
        | 'queuePosition'
        | 'catalogResultCategory'
      >
    >
  ): void {
    if (!traceId) return;
    const target = this.commandDiagnostics.find((item) => item.traceId === traceId);
    if (!target) return;
    if (patch.lastSuccessfulStage) {
      this.recordCommandStage(traceId, patch.lastSuccessfulStage);
    }
    Object.assign(target, patch, { completedAtMs: patch.completedAtMs ?? Date.now() });
    if (patch.status === 'failed' && !target.failedStage) {
      const last = target.stageTrace[target.stageTrace.length - 1];
      target.failedStage = last ? last.stage : 'received_on_bus';
    }
  }

  // Subscribe to Mode A & Mode B chat events on streamEventBus
  private startChatCommandListener() {
    if (this.busUnsubscribe) {
      this.busUnsubscribe();
    }
    this.busUnsubscribe = streamEventBus.subscribe((event: StreamEvent) => {
      if (event.type !== 'chat') return;
      const message = (event.detail || '').trim();
      const isCommandMessage = message.startsWith('!');

      if (!this.state.policy.enabled) {
        if (isCommandMessage) {
          this.recordCommandDiagnostic(
            event,
            'blocked',
            'Subsistem Song Request sedang dinonaktifkan.',
            'disabled',
            'received_on_bus'
          );
        }
        return;
      }

      // Event replay dilarang memicu command; untuk event LIVE aktif, hormati commandsAllowed
      // agar command (!play, !sr, !next, !queue) tetap berjalan walau TTS/SFX sudah ditangani native.
      if (event.nativeDeliveryMode === 'replay') {
        if (isCommandMessage) {
          this.recordCommandDiagnostic(
            event,
            'blocked',
            'Event replay diblokir agar backlog historis tidak memicu pemutaran lagu.',
            'replay',
            'received_on_bus'
          );
        }
        return;
      }

      if (typeof event.commandsAllowed === 'boolean') {
        if (!event.commandsAllowed) {
          if (isCommandMessage) {
            this.recordCommandDiagnostic(
              event,
              'blocked',
              'commandsAllowed=false dari ownership transport (stale-session/duplicate/replay).',
              'commands_blocked',
              'received_on_bus'
            );
          }
          return;
        }
      } else if (event.displayOnly === true || event.sideEffectsAllowed === false) {
        if (isCommandMessage) {
          this.recordCommandDiagnostic(
            event,
            'blocked',
            'Event displayOnly/non-sideEffect tanpa commandsAllowed=true ditolak.',
            'commands_blocked',
            'received_on_bus'
          );
        }
        return;
      }

      const isSim = !!event.isSimulation;
      if (
        !isSim &&
        this.transportLifecyclePhase !== 'uninitialized' &&
        (this.transportLifecyclePhase !== 'connected' || !this.state.isLiveChatConnected)
      ) {
        if (isCommandMessage) {
          this.recordCommandDiagnostic(
            event,
            'blocked',
            `Transport LIVE belum connected (phase=${this.transportLifecyclePhase}).`,
            'disconnected',
            'received_on_bus'
          );
        }
        return;
      }

      const eventTs = Number(event.timestamp);
      if (!isSim && Number.isFinite(eventTs) && eventTs > 0) {
        if (this.liveSessionWatermarkMs > 0 && eventTs < this.liveSessionWatermarkMs - 2000) {
          if (isCommandMessage) {
            this.recordCommandDiagnostic(
              event,
              'blocked',
              `Event lebih lama dari watermark sesi LIVE (${eventTs} < ${this.liveSessionWatermarkMs - 2000}).`,
              'watermark',
              'received_on_bus'
            );
          }
          return;
        }
        const hasActiveWatermarkedCommand =
          event.commandsAllowed === true && this.liveSessionWatermarkMs > 0;
        const hasNativeLiveBridgeCommand =
          event.commandsAllowed === true &&
          typeof event.nativeReceivedAtMs === 'number' &&
          Number.isFinite(event.nativeReceivedAtMs) &&
          event.nativeReceivedAtMs > 0;
        const maxCommandAgeMs =
          hasActiveWatermarkedCommand || hasNativeLiveBridgeCommand ? 900_000 : 60_000;
        if (Date.now() - eventTs > maxCommandAgeMs) {
          if (isCommandMessage) {
            this.recordCommandDiagnostic(
              event,
              'blocked',
              `Usia event melewati batas aman (${Math.round((Date.now() - eventTs) / 1000)}s > ${Math.round(maxCommandAgeMs / 1000)}s).`,
              'expired',
              'received_on_bus'
            );
          }
          return;
        }
      }

      if (this.isDuplicateChatEvent(event.id)) {
        if (isCommandMessage) {
          this.recordCommandDiagnostic(
            event,
            'blocked',
            `Event duplikat (${event.id}) sudah pernah diproses.`,
            'duplicate',
            'received_on_bus'
          );
        }
        return;
      }

      if (!isCommandMessage) return;

      const parts = message.split(/\s+/);
      const command = (parts[0] || '').toLowerCase();
      const query = parts.slice(1).join(' ').trim();
      const requester = event.username || 'Viewer';

      if (!isSim && this.transportLifecyclePhase === 'uninitialized' && !this.state.isLiveChatConnected) {
        this.updateState({ isLiveChatConnected: true });
      }

      if (command === '!play' || command === '!sr' || command === '!songrequest') {
        if (!query) {
          if (this.isAuthorizedHostChatSender(event)) {
            if (
              this.state.currentTrack &&
              (this.state.playbackStatus === 'paused' || this.state.playbackStatus === 'stopped')
            ) {
              const resumedTrack = this.state.currentTrack;
              const traceId = this.recordCommandDiagnostic(
                event,
                'accepted',
                'Host meminta lanjutkan pemutaran lagu aktif (!play tanpa argumen).',
                undefined,
                'command_parsed'
              );
              void this.resume().then(() => {
                const resumedOk =
                  !this.state.lastError &&
                  (this.state.isPlaying ||
                    this.state.playbackStatus === 'playing' ||
                    this.state.playbackStatus === 'buffering');
                if (resumedOk) {
                  this.updateCommandDiagnostic(traceId, {
                    status: 'completed',
                    lastSuccessfulStage: 'playback_started',
                    detail: `Host melanjutkan pemutaran "${resumedTrack.title}" (!play tanpa argumen).`,
                    resolvedProvider: resumedTrack.provider,
                    resolvedTrackTitle: resumedTrack.title,
                  });
                } else {
                  this.updateCommandDiagnostic(traceId, {
                    status: 'failed',
                    lastSuccessfulStage: 'command_parsed',
                    reason: 'playback_failed',
                    detail: this.state.lastError || `Gagal melanjutkan pemutaran "${resumedTrack.title}".`,
                    resolvedProvider: resumedTrack.provider,
                    resolvedTrackTitle: resumedTrack.title,
                  });
                }
              });
              return;
            }
            if (!this.state.currentTrack && this.state.queue.length > 0) {
              const traceId = this.recordCommandDiagnostic(
                event,
                'accepted',
                'Host meminta memulai lagu berikutnya dari antrean (!play tanpa argumen).',
                undefined,
                'command_parsed'
              );
              void this.playNextPlayableFromQueue().then((adv) => {
                if (adv.started && adv.playedTrack) {
                  this.updateCommandDiagnostic(traceId, {
                    status: 'completed',
                    lastSuccessfulStage: 'playback_started',
                    detail: `Host memulai "${adv.playedTrack.title}" dari antrean (!play tanpa argumen).`,
                    resolvedProvider: adv.playedTrack.provider,
                    resolvedTrackTitle: adv.playedTrack.title,
                  });
                } else {
                  this.updateCommandDiagnostic(traceId, {
                    status: 'failed',
                    lastSuccessfulStage: 'command_parsed',
                    reason: 'playback_failed',
                    detail: adv.lastFailureMessage || this.state.lastError || 'Gagal memulai lagu dari antrean.',
                  });
                }
              });
              return;
            }
            if (this.state.isPlaying && this.state.currentTrack) {
              // Sudah aktif memutar: jangan toggle pause secara tidak konsisten.
              this.recordCommandDiagnostic(
                event,
                'blocked',
                'Lagu sedang aktif diputar oleh host.',
                'host_already_playing',
                'command_parsed'
              );
              return;
            }
          }
          const traceId = this.recordCommandDiagnostic(
            event,
            'accepted',
            'Perintah !play tanpa query diteruskan ke validasi.',
            undefined,
            'command_parsed'
          );
          void this.handlePlayCommand(requester, '', isSim, traceId);
          return;
        }
        const traceId = this.recordCommandDiagnostic(
          event,
          'accepted',
          `Perintah ${command} diterima untuk query "${query}".`,
          undefined,
          'command_parsed'
        );
        void this.handlePlayCommand(requester, query, isSim, traceId);
      } else if (command === '!next' || command === '!skip') {
        // Fail-closed: !next / !skip melalui chat HANYA dieksekusi jika pengirim terverifikasi oleh transport sebagai owner room.
        if (this.isAuthorizedHostChatSender(event)) {
          const traceId = this.recordCommandDiagnostic(
            event,
            'accepted',
            `Host terverifikasi menjalankan ${command}.`,
            undefined,
            'command_parsed'
          );
          void this.handleSkipCommand(requester, isSim, traceId);
        } else {
          this.recordCommandDiagnostic(
            event,
            'blocked',
            `${command} dari @${requester} ditolak karena bukan host/owner room terverifikasi.`,
            'unauthorized_host',
            'command_parsed'
          );
        }
      } else if (command === '!queue') {
        this.recordCommandDiagnostic(
          event,
          'completed',
          'Menampilkan ringkasan antrean (!queue).',
          undefined,
          'info_announced'
        );
        this.handleQueueCommand(isSim);
      } else if (command === '!np' || command === '!nowplaying') {
        this.recordCommandDiagnostic(
          event,
          'completed',
          'Menampilkan lagu aktif (!np).',
          undefined,
          'info_announced'
        );
        this.handleNowPlayingCommand(isSim);
      }
    });
  }

  public configureContext(config: SongRequestContextConfig) {
    if (config.operatingMode) {
      this.operatingMode = config.operatingMode;
    }
    if (typeof config.youtubeApiKey === 'string') {
      this.youtubeApiKey = config.youtubeApiKey;
    }
    if (typeof config.spotifyAccessToken === 'string') {
      this.spotifyAccessToken = config.spotifyAccessToken;
    }
    if (config.connectedRoomId !== undefined) {
      const nextRoomId = (config.connectedRoomId || '').trim();
      this.activeLiveRoomId = nextRoomId || null;
    }
    if (config.verifiedRoomOwner !== undefined) {
      const nextOwner = config.verifiedRoomOwner;
      if (
        nextOwner &&
        nextOwner.verifiedByTransport === true &&
        nextOwner.roomId?.trim() &&
        nextOwner.ownerUserId?.trim()
      ) {
        this.verifiedRoomOwner = {
          roomId: nextOwner.roomId.trim(),
          ownerUserId: nextOwner.ownerUserId.trim(),
          verifiedByTransport: true,
        };
      } else {
        this.verifiedRoomOwner = null;
      }
    }
    if (typeof config.modeBStreaming === 'boolean') {
      this.modeBStreaming = config.modeBStreaming;
    }
    if (config.modeBAudioSource) {
      this.modeBAudioSource = config.modeBAudioSource;
    }
    if (config.catalogContext) {
      this.catalogContext = {
        ...this.catalogContext,
        ...config.catalogContext,
      };
    }
    if (typeof config.volumeUnit === 'number' && Number.isFinite(config.volumeUnit)) {
      const pct = Math.round(Math.max(0, Math.min(1, config.volumeUnit)) * 100);
      this.setVolume(pct);
    }
    if (typeof config.muted === 'boolean') {
      this.setMuted(config.muted);
    }
  }

  public getCatalogContext(): MusicCatalogContext {
    return {
      ...this.catalogContext,
      youtubeApiKey: this.youtubeApiKey,
      spotifyAccessToken: this.spotifyAccessToken,
    };
  }

  public getProviderStatuses(): MusicProviderStatus[] {
    return this.catalogOrchestrator.getProviderStatuses(this.getCatalogContext());
  }

  public mapNormalizedTrackToItem(track: NormalizedTrack, requester: string): SongRequestItem {
    const isLocal = track.provider === 'local_authorized';
    const isYouTube = track.provider === 'youtube_music' || track.provider === 'youtube';
    const isSpotify = track.provider === 'spotify';
    const sourceType: SongRequestSourceType = isLocal
      ? 'authorized_local_asset'
      : isYouTube
      ? 'youtube_metadata'
      : isSpotify
      ? 'spotify_metadata'
      : 'remote_url';
    const platform: SongRequestItem['platform'] =
      track.provider === 'youtube_music'
        ? 'YouTube Music'
        : track.provider === 'youtube'
        ? 'YouTube'
        : track.provider === 'spotify'
        ? 'Spotify'
        : track.provider === 'backend_catalog'
        ? 'Backend'
        : track.provider === 'jamendo'
        ? 'Jamendo'
        : track.provider === 'internet_archive'
        ? 'Archive'
        : track.provider === 'wikimedia_commons'
        ? 'Wikimedia'
        : track.provider === 'audius'
        ? 'Audius'
        : track.provider === 'local_authorized'
        ? 'Local'
        : 'Stream';

    const hasTrustedRemoteDuration =
      track.durationSource === 'provider_metadata' &&
      typeof track.durationSec === 'number' &&
      Number.isFinite(track.durationSec) &&
      track.durationSec >= MIN_FULL_LENGTH_DURATION_SEC;
    const playable =
      track.playable &&
      track.status === 'playable' &&
      (isLocal || hasTrustedRemoteDuration);

    return {
      id: `sr_${track.provider}_${track.providerTrackId}_${Date.now()}`,
      title: track.title,
      artist: track.artist,
      ...(track.album ? { album: track.album } : {}),
      requester,
      durationSec: track.durationSec || 0,
      ...(track.durationSource ? { durationSource: track.durationSource } : {}),
      requestedAt: Date.now(),
      sourceType,
      provider: track.provider,
      providerTrackId: track.providerTrackId,
      playable,
      ...(playable && track.playbackSource?.audioUrl ? { audioUrl: track.playbackSource.audioUrl } : {}),
      ...(track.externalUrl ? { externalUrl: track.externalUrl, sourcePageUrl: track.externalUrl } : {}),
      ...(track.coverArtUrl ? { thumbnailUrl: track.coverArtUrl } : {}),
      ...(track.playbackSource?.mimeType ? { mimeType: track.playbackSource.mimeType } : {}),
      platform,
      licenseType: track.licenseInfo.licenseName,
      ...(track.licenseInfo.licenseUrl ? { licenseUrl: track.licenseInfo.licenseUrl } : {}),
      copyrightNotice: track.licenseInfo.attributionText,
      attribution: track.attribution,
      canonicalStatus: track.status,
      ...(track.rejectionCategory ? { rejectionCategory: track.rejectionCategory } : {}),
      commercialCleared: track.licenseInfo.commercialCleared,
      ...(playable && track.playbackSource?.localAssetId
        ? { localAssetId: track.playbackSource.localAssetId }
        : {}),
      ...(playable && track.playbackSource?.localSessionTrackId
        ? { localSessionTrackId: track.playbackSource.localSessionTrackId }
        : {}),
      ...(track.unavailabilityReason ? { unavailabilityReason: track.unavailabilityReason } : {}),
    };
  }

  public async searchCatalogTracks(
    query: string,
    requester: string = 'Streamer'
  ): Promise<{ items: SongRequestItem[]; providerStatuses: MusicProviderStatus[]; error?: string }> {
    const summary = await this.catalogOrchestrator.searchCatalog(query, this.getCatalogContext());
    return {
      items: summary.tracks.map((track) => this.mapNormalizedTrackToItem(track, requester)),
      providerStatuses: summary.providerStatuses,
      error: summary.errorMessage,
    };
  }

  private validatePolicy(query: string, requester: string, isSimulation: boolean): {
    stage1: SongRequestTestStage;
    stage2: SongRequestTestStage;
    stage3: SongRequestTestStage;
    stage4: SongRequestTestStage;
    passed: boolean;
    failReason?: string;
  } {
    const timestamp = Date.now();
    const cleanQuery = (query || '').trim();

    const stage1: SongRequestTestStage = {
      name: 'Command Received',
      stageNumber: 1,
      status: cleanQuery ? 'success' : 'failed',
      summary: cleanQuery ? `Perintah !play diterima dari @${requester}` : 'Format salah. Ketik: !play <judul lagu>',
      technicalDetail: `RAW: !play ${cleanQuery} | Mode: ${this.operatingMode} | Source: ${isSimulation ? 'Simulated Chat' : 'Mode A Chat Event'}`,
    };

    const stage2: SongRequestTestStage = {
      name: 'Command Parsed',
      stageNumber: 2,
      status: cleanQuery.length >= 2 ? 'success' : 'failed',
      summary:
        cleanQuery.length === 0
          ? 'Format salah. Ketik: !play <judul lagu>'
          : cleanQuery.length >= 2
          ? `Query lagu valid: "${cleanQuery}"`
          : 'Query terlalu pendek (min 2 karakter)',
      technicalDetail: `Command: !play | Query: "${cleanQuery}"`,
    };

    const lowerQuery = cleanQuery.toLowerCase();
    const hasBlacklisted = this.state.policy.blacklistedKeywords.some((word) =>
      lowerQuery.includes(word.toLowerCase())
    );
    const lastTime = this.userLastRequestTime.get(requester) || 0;
    const cooldownMs = this.state.policy.userCooldownSec * 1000;
    const isCooldownActive = timestamp - lastTime < cooldownMs && !isSimulation;
    const isQueueFull = this.state.queue.length >= this.state.policy.maxQueueSize;

    let stage3Status: 'success' | 'failed' = 'success';
    let stage3Summary = 'Policy valid (Blacklist, Cooldown, Kuota OK)';
    if (!this.state.policy.enabled) {
      stage3Status = 'failed';
      stage3Summary = 'Ditolak: Subsistem Song Request sedang dinonaktifkan';
    } else if (hasBlacklisted) {
      stage3Status = 'failed';
      stage3Summary = 'Ditolak: Mengandung kata terlarang dalam blacklist';
    } else if (isCooldownActive) {
      stage3Status = 'failed';
      const waitSec = Math.ceil((cooldownMs - (timestamp - lastTime)) / 1000);
      stage3Summary = `Ditolak: Cooldown aktif, tunggu ${waitSec} detik lagi`;
    } else if (isQueueFull) {
      stage3Status = 'failed';
      stage3Summary = `Ditolak: Antrean penuh (${this.state.policy.maxQueueSize} lagu)`;
    }

    const stage3: SongRequestTestStage = {
      name: 'Policy Validation',
      stageNumber: 3,
      status: stage3Status,
      summary: stage3Summary,
      technicalDetail: `Enabled: ${this.state.policy.enabled} | Blacklist: ${hasBlacklisted ? 'MATCH' : 'CLEAR'} | Cooldown: ${isCooldownActive ? 'ACTIVE' : 'PASS'} | Queue: ${this.state.queue.length}/${this.state.policy.maxQueueSize}`,
    };

    const passed = stage1.status === 'success' && stage2.status === 'success' && stage3.status === 'success';

    const stage4: SongRequestTestStage = {
      name: 'Queue Ready',
      stageNumber: 4,
      status: passed ? 'success' : 'failed',
      summary: passed
        ? `Siap diproses ke posisi antrean #${this.state.queue.length + 1}`
        : stage3Status === 'failed'
        ? stage3Summary
        : stage2.summary,
      technicalDetail: `Queue Size: ${this.state.queue.length}/${this.state.policy.maxQueueSize}`,
    };

    return {
      stage1,
      stage2,
      stage3,
      stage4,
      passed,
      failReason: passed ? undefined : stage4.summary,
    };
  }

  private async resolveSongFromProviders(
    query: string,
    requester: string
  ): Promise<{
    item?: SongRequestItem;
    candidates?: SongRequestItem[];
    metadataFallback?: SongRequestItem;
    failureCategory?: CatalogFailureCategory;
    error?: string;
    providerNote?: string;
  }> {
    const cleanQuery = query.trim();
    const ctx = this.getCatalogContext();
    const statuses = this.catalogOrchestrator.getProviderStatuses(ctx);
    const hasAnyOrchestratorProvider = statuses.some(
      (s) => s.enabled && s.supportsPlayableAudio
    );
    const hasEnvYoutubeKey = Boolean(
      statuses.find((s) => s.id === 'youtube_music')?.configured
    );

    if (hasAnyOrchestratorProvider || hasEnvYoutubeKey) {
      const summary = await this.catalogOrchestrator.searchCatalog(cleanQuery, ctx);
      if (summary.tracks.length > 0) {
        const mapped = summary.tracks.map((track) => this.mapNormalizedTrackToItem(track, requester));
        const playableList = mapped.filter((t) => isPlayableSongRequestItem(t));
        const metadataRef = mapped.find((t) => !isPlayableSongRequestItem(t));
        const primaryItem = playableList[0] || metadataRef || mapped[0];
        return {
          item: primaryItem,
          candidates: playableList,
          ...(metadataRef ? { metadataFallback: metadataRef } : {}),
          ...(summary.failureCategory ? { failureCategory: summary.failureCategory } : {}),
          ...(summary.bestPlayable ? {} : { error: summary.errorMessage }),
        };
      }
      if (summary.bestTrack) {
        const primaryItem = this.mapNormalizedTrackToItem(summary.bestTrack, requester);
        return {
          item: primaryItem,
          candidates: isPlayableSongRequestItem(primaryItem) ? [primaryItem] : [],
          ...(!isPlayableSongRequestItem(primaryItem) ? { metadataFallback: primaryItem } : {}),
          ...(summary.failureCategory ? { failureCategory: summary.failureCategory } : {}),
          ...(summary.bestPlayable ? {} : { error: summary.errorMessage }),
        };
      }
      if (summary.errorMessage) {
        return {
          failureCategory: summary.failureCategory || 'not_found',
          error: summary.errorMessage,
        };
      }
    }

    const errors: string[] = [];
    let anyCatalogSucceededEmpty = false;

    const hasYoutubeKey = Boolean(this.youtubeApiKey.trim());
    const hasSpotifyToken = Boolean(this.spotifyAccessToken.trim());

    if (!hasYoutubeKey && !hasSpotifyToken) {
      return {
        error:
          'YouTube Data API v3 Key belum dikonfigurasi di Settings untuk mencari katalog YouTube Music.',
      };
    }

    // 1. Primary discovery fallback: YouTube Music (official YouTube Data API v3 videoCategoryId=10 — metadata & music.youtube.com deep-link)
    if (hasYoutubeKey) {
      const ytmRes = await YouTubeMusicService.searchMusicCatalog(cleanQuery, this.youtubeApiKey);
      if (ytmRes.success && ytmRes.results.length > 0) {
        const first = ytmRes.results[0];
        return {
          item: {
            id: `sr_ytm_${first.id}_${Date.now()}`,
            title: first.title,
            artist: first.artist || first.channelTitle || 'YouTube Music',
            requester,
            durationSec: 0,
            requestedAt: Date.now(),
            sourceType: 'youtube_metadata',
            provider: 'youtube_music',
            providerTrackId: first.id,
            playable: false,
            externalUrl: first.musicUrl,
            thumbnailUrl: first.thumbnailUrl,
            platform: 'YouTube Music',
            canonicalStatus: 'metadata_only',
            notes: 'Metadata katalog YouTube Music (sumber playback berizin belum tersedia).',
          },
        };
      }
      if (ytmRes.success) {
        anyCatalogSucceededEmpty = true;
        // Fallback within same API key to general YouTube Data API v3 only when Music category (10) returns empty
        const ytRes = await YouTubeService.searchCatalog(cleanQuery, this.youtubeApiKey);
        if (ytRes.success && ytRes.results.length > 0) {
          const first = ytRes.results[0];
          return {
            item: {
              id: `sr_yt_${first.id}_${Date.now()}`,
              title: first.title,
              artist: first.channelTitle || 'YouTube',
              requester,
              durationSec: 0,
              requestedAt: Date.now(),
              sourceType: 'youtube_metadata',
              provider: 'youtube',
              providerTrackId: first.id,
              playable: false,
              externalUrl: first.videoUrl,
              thumbnailUrl: first.thumbnailUrl,
              platform: 'YouTube',
              canonicalStatus: 'metadata_only',
              notes: 'Metadata katalog YouTube (sumber playback berizin belum tersedia).',
            },
          };
        }
        if (ytRes.success) {
          anyCatalogSucceededEmpty = true;
        } else if (ytRes.error) {
          errors.push(`YouTube: ${ytRes.error}`);
        }
      } else if (ytmRes.error) {
        errors.push(`YouTube Music: ${ytmRes.error}`);
      }
    }

    // 2. Optional metadata fallback: Spotify Web API catalog (zero audio extraction)
    if (hasSpotifyToken) {
      const spRes = await SpotifyService.searchCatalog(cleanQuery, this.spotifyAccessToken);
      if (spRes.success && spRes.results.length > 0) {
        const first = spRes.results[0];
        return {
          item: {
            id: `sr_sp_${first.id}_${Date.now()}`,
            title: first.title,
            artist: first.artist || 'Spotify',
            ...(first.albumName ? { album: first.albumName } : {}),
            requester,
            durationSec: Math.max(0, Math.round((first.durationMs || 0) / 1000)),
            requestedAt: Date.now(),
            sourceType: 'spotify_metadata',
            provider: 'spotify',
            providerTrackId: first.id,
            playable: false,
            externalUrl: first.spotifyUrl,
            thumbnailUrl: first.thumbnailUrl,
            platform: 'Spotify',
            canonicalStatus: 'metadata_only',
            notes: 'Metadata katalog Spotify (sumber playback berizin belum tersedia).',
          },
        };
      }
      if (spRes.success) {
        anyCatalogSucceededEmpty = true;
      } else if (spRes.error) {
        errors.push(`Spotify: ${spRes.error}`);
      }
    }

    if (errors.length > 0 && !anyCatalogSucceededEmpty) {
      return { error: errors.join(' | ') };
    }

    const baseNotFound = `Lagu "${cleanQuery}" tidak ditemukan di katalog metadata YouTube Music${
      hasSpotifyToken ? '/YouTube/Spotify' : '/YouTube'
    }.`;
    return {
      error: errors.length > 0 ? `${baseNotFound} (${errors.join(' | ')})` : baseNotFound,
    };
  }

  private async verifyCandidateStreamIfConfigured(item: SongRequestItem): Promise<{ ok: boolean; reason?: string }> {
    if (
      this.catalogContext.verifyRemoteStreamAvailability !== true ||
      item.sourceType !== 'remote_url' ||
      !item.audioUrl
    ) {
      return { ok: true };
    }
    const availability = await verifyRemoteStreamAvailability(item.audioUrl);
    return {
      ok: availability.available,
      reason: availability.reason,
    };
  }

  public async handlePlayCommand(
    username: string,
    query: string,
    isSimulation: boolean = false,
    traceId?: string
  ): Promise<{
    success: boolean;
    item?: SongRequestItem;
    failureCategory?: CatalogFailureCategory;
    error?: string;
  }> {
    const commandSessionGen = this.sessionGeneration;
    const cleanQuery = (query || '').trim();
    this.recordCommandStage(traceId, 'play_handler_started');
    const policyCheck = this.validatePolicy(cleanQuery, username, isSimulation);

    if (!policyCheck.passed) {
      const errMsg = policyCheck.failReason || 'Permintaan ditolak oleh kebijakan Song Request.';
      this.updateState({
        lastError: errMsg,
        lastTestPipelineResult: this.buildPipelineResult(cleanQuery, username, isSimulation, policyCheck, {
          resolved: false,
          resolveSummary: errMsg,
          resolveDetail: 'Policy check gagal sebelum pencarian sumber.',
          playbackStarted: false,
          playbackSummary: 'Pemutaran tidak dijalankan.',
        }),
      });
      this.updateCommandDiagnostic(traceId, {
        status: 'failed',
        lastSuccessfulStage: 'command_parsed',
        reason: 'policy_rejected',
        detail: errMsg,
      });
      this.announce(`[${isSimulation ? 'SIMULASI' : 'LIVE'}] @${username}: ${errMsg}`);
      return { success: false, error: errMsg };
    }

    this.updateCommandDiagnostic(traceId, {
      lastSuccessfulStage: 'policy_validated',
    });

    const wasIdleBeforeSearch =
      !this.state.currentTrack ||
      this.state.playbackStatus === 'idle' ||
      this.state.playbackStatus === 'stopped' ||
      this.state.playbackStatus === 'completed' ||
      this.state.playbackStatus === 'error' ||
      this.state.playbackStatus === 'waiting_for_source';
    if (wasIdleBeforeSearch) {
      this.updateState({ playbackStatus: 'searching', lastError: null });
    }

    this.recordCommandStage(traceId, 'catalog_search_started');
    const resolution = await this.resolveSongFromProviders(cleanQuery, username);
    this.recordCommandStage(traceId, 'catalog_search_completed');
    this.updateCommandDiagnostic(traceId, {
      catalogResultCategory:
        Array.isArray(resolution.candidates) && resolution.candidates.length > 0
          ? 'candidates'
          : resolution.item
          ? 'single_candidate'
          : resolution.failureCategory || 'not_found',
    });
    if (commandSessionGen !== this.sessionGeneration) {
      const cancelMsg = 'Permintaan lagu dibatalkan karena sesi LIVE telah berakhir atau berpindah.';
      this.updateCommandDiagnostic(traceId, {
        status: 'failed',
        reason: 'disconnected',
        detail: cancelMsg,
      });
      return {
        success: false,
        error: cancelMsg,
      };
    }

    const candidatePool = Array.isArray(resolution.candidates) && resolution.candidates.length > 0
      ? resolution.candidates
      : resolution.item
      ? [resolution.item]
      : [];

    if (candidatePool.length === 0) {
      const errMsg = resolution.error || `Sumber lagu "${cleanQuery}" tidak ditemukan.`;
      const failureCategory: CatalogFailureCategory = resolution.failureCategory || 'not_found';
      this.updateState({
        audioSourceResolved: false,
        ...(wasIdleBeforeSearch ? { playbackStatus: 'idle' } : {}),
        lastError: errMsg,
        lastTestPipelineResult: this.buildPipelineResult(cleanQuery, username, isSimulation, policyCheck, {
          resolved: false,
          resolveSummary: errMsg,
          resolveDetail: `FailureCategory: ${failureCategory} | YT key: ${this.youtubeApiKey ? 'set' : 'missing'}, Spotify token: ${this.spotifyAccessToken ? 'set' : 'missing'}`,
          playbackStarted: false,
          playbackSummary: 'Pemutaran dibatalkan karena sumber tidak tersedia.',
        }),
      });
      this.updateCommandDiagnostic(traceId, {
        status: 'failed',
        reason: failureCategory,
        detail: errMsg,
        catalogResultCategory: failureCategory,
      });
      this.announce(`❌ [${isSimulation ? 'SIMULASI' : 'LIVE'}] @${username}: ${errMsg}`);
      return { success: false, failureCategory, error: errMsg };
    }

    const playableCandidates = candidatePool.filter((cand) => isPlayableSongRequestItem(cand));
    const isIdle =
      !this.state.currentTrack ||
      this.state.playbackStatus === 'idle' ||
      this.state.playbackStatus === 'searching' ||
      this.state.playbackStatus === 'stopped' ||
      this.state.playbackStatus === 'completed' ||
      this.state.playbackStatus === 'error' ||
      this.state.playbackStatus === 'waiting_for_source';

    // Metadata-only or policy-rejected catalog entries MUST NOT enter playback queue
    // and MUST NOT consume viewer cooldown.
    if (playableCandidates.length === 0) {
      const fallbackItem = resolution.metadataFallback || candidatePool[0];
      const metadataRefItem: SongRequestItem = {
        ...fallbackItem,
        playable: false,
        audioUrl: undefined,
      };
      const failureCategory: CatalogFailureCategory =
        resolution.failureCategory || fallbackItem.rejectionCategory || 'metadata_only';
      const errMsg = buildMetadataPlaybackUnavailableMessage(metadataRefItem);
      this.updateState({
        audioSourceResolved: false,
        lastError: errMsg,
        lastCatalogReference: metadataRefItem,
        ...(isIdle
          ? {
              isPlaying: false,
              playbackStatus: 'waiting_for_source',
              audioPlaybackMode: 'pending_source',
            }
          : {}),
        lastTestPipelineResult: this.buildPipelineResult(cleanQuery, username, isSimulation, policyCheck, {
          resolved: false,
          resolveSummary: errMsg,
          resolveDetail: `Provider: ${metadataRefItem.provider} | SourceType: ${metadataRefItem.sourceType} | FailureCategory: ${failureCategory} | Playable: false | ExternalUrl: ${metadataRefItem.externalUrl || '-'}`,
          playbackStarted: false,
          playbackSummary:
            failureCategory === 'requires_rights_review'
              ? 'Memerlukan tinjauan hak siar atau lisensi alternatif (CC0 / CC BY / CC BY-SA) untuk siar ulang TikTok LIVE.'
              : failureCategory === 'license_rejected'
              ? 'Ditolak karena lisensi trek tidak lolos clearance komersial LIVE.'
              : failureCategory === 'duration_too_short'
              ? 'Ditolak karena durasi trek kurang dari minimum full-length.'
              : failureCategory === 'stream_unavailable'
              ? 'Ditolak karena stream audio provider tidak tersedia/valid.'
              : 'Playback otomatis tidak tersedia untuk item metadata katalog.',
        }),
      });
      // Tahap 12: kandidat ada tetapi ditolak validasi lisensi/durasi/stream.
      this.recordCommandStage(traceId, 'catalog_validated');
      this.updateCommandDiagnostic(traceId, {
        status: 'failed',
        lastSuccessfulStage: 'policy_validated',
        reason: failureCategory,
        detail: errMsg,
        catalogResultCategory: failureCategory,
        resolvedProvider: metadataRefItem.provider,
        resolvedTrackTitle: metadataRefItem.title,
      });
      this.announce(`⚠️ [${isSimulation ? 'SIMULASI' : 'LIVE'}] @${username}: ${errMsg}`);
      return { success: false, item: metadataRefItem, failureCategory, error: errMsg };
    }

    this.recordCommandStage(traceId, 'catalog_validated');
    this.updateCommandDiagnostic(traceId, {
      lastSuccessfulStage: 'catalog_resolved',
      catalogResultCategory: 'playable',
      resolvedProvider: playableCandidates[0]?.provider,
      resolvedTrackTitle: playableCandidates[0]?.title,
    });

    if (isIdle) {
      const maxAttempts = Math.min(playableCandidates.length, 5);
      const failureReasons: string[] = [];

      for (let idx = 0; idx < maxAttempts; idx++) {
        if (commandSessionGen !== this.sessionGeneration) {
          this.updateCommandDiagnostic(traceId, {
            status: 'failed',
            reason: 'disconnected',
            detail: 'Permintaan lagu dibatalkan karena sesi LIVE berubah.',
          });
          return {
            success: false,
            error: 'Permintaan lagu dibatalkan karena sesi LIVE berubah.',
          };
        }
        const candidate = playableCandidates[idx];
        const streamCheck = await this.verifyCandidateStreamIfConfigured(candidate);
        if (commandSessionGen !== this.sessionGeneration) {
          this.updateCommandDiagnostic(traceId, {
            status: 'failed',
            reason: 'disconnected',
            detail: 'Permintaan lagu dibatalkan karena sesi LIVE berubah.',
          });
          return {
            success: false,
            error: 'Permintaan lagu dibatalkan karena sesi LIVE berubah.',
          };
        }
        if (!streamCheck.ok) {
          failureReasons.push(`${candidate.platform || candidate.provider}: ${streamCheck.reason || 'Stream tidak tersedia'}`);
          continue;
        }

        const started = await this.playItem(candidate, { traceId });
        if (commandSessionGen !== this.sessionGeneration) {
          this.updateCommandDiagnostic(traceId, {
            status: 'failed',
            reason: 'disconnected',
            detail: 'Pemutaran dibatalkan karena sesi LIVE berubah.',
          });
          return {
            success: false,
            error: 'Pemutaran dibatalkan karena sesi LIVE berubah.',
          };
        }
        if (started) {
          // Consume cooldown ONLY after a valid, playable audio source starts cleanly.
          this.userLastRequestTime.set(username, Date.now());
          const playedTrack = this.state.currentTrack || candidate;
          this.updateState({
            audioSourceResolved: true,
            lastCatalogReference: null,
            lastTestPipelineResult: this.buildPipelineResult(cleanQuery, username, isSimulation, policyCheck, {
              resolved: true,
              resolveSummary: `Sumber audio full-length ditemukan (${formatCatalogPlatformLabel(candidate)}): "${candidate.title}"`,
              resolveDetail: `Provider: ${candidate.provider} | SourceType: ${candidate.sourceType} | Playable: true | Attempts: ${idx + 1}`,
              playbackStarted: true,
              playbackSummary: `Pemutaran dimulai melalui ${
                this.nativeBridge.isNativeAndroid()
                  ? 'NativeMusicPlayer (MediaPlayer)'
                  : 'HTML5 Audio'
              }${idx > 0 ? ` setelah fallback ke kandidat #${idx + 1}` : ''}`,
            }),
          });
          this.updateCommandDiagnostic(traceId, {
            status: 'completed',
            lastSuccessfulStage: 'playback_started',
            detail: `Memutar "${playedTrack.title}" (${formatCatalogPlatformLabel(playedTrack)}).`,
            resolvedProvider: playedTrack.provider,
            resolvedTrackTitle: playedTrack.title,
          });
          this.announce(
            `🎵 [${isSimulation ? 'SIMULASI' : 'LIVE'}] @${username} memutar "${candidate.title}"`
          );
          return { success: true, item: playedTrack };
        }

        failureReasons.push(
          `${candidate.platform || candidate.provider}: ${this.state.lastError || 'Gagal memulai audio'}`
        );
      }

      if (commandSessionGen !== this.sessionGeneration) {
        this.updateCommandDiagnostic(traceId, {
          status: 'failed',
          reason: 'disconnected',
          detail: 'Permintaan lagu dibatalkan karena sesi LIVE berubah.',
        });
        return {
          success: false,
          error: 'Permintaan lagu dibatalkan karena sesi LIVE berubah.',
        };
      }

      const combinedErr =
        failureReasons[0] || this.state.lastError || `Semua kandidat audio untuk "${cleanQuery}" gagal diputar.`;
      this.updateState({
        audioSourceResolved: false,
        lastError: combinedErr,
        lastTestPipelineResult: this.buildPipelineResult(cleanQuery, username, isSimulation, policyCheck, {
          resolved: false,
          resolveSummary: combinedErr,
          resolveDetail: `Tried ${maxAttempts} playable candidates: ${failureReasons.join(' | ')}`,
          playbackStarted: false,
          playbackSummary: combinedErr,
        }),
      });
      this.updateCommandDiagnostic(traceId, {
        status: 'failed',
        lastSuccessfulStage: 'catalog_resolved',
        reason: 'playback_failed',
        detail: combinedErr,
        resolvedProvider: playableCandidates[0]?.provider,
        resolvedTrackTitle: playableCandidates[0]?.title,
      });
      this.announce(`⚠️ [${isSimulation ? 'SIMULASI' : 'LIVE'}] @${username}: ${combinedErr}`);
      return { success: false, item: playableCandidates[0], failureCategory: 'stream_unavailable', error: combinedErr };
    }

    // Queueing (when another song is currently playing): verify stream if strict verification enabled
    let chosenCandidate: SongRequestItem | null = null;
    const queueCheckErrors: string[] = [];
    for (const cand of playableCandidates.slice(0, 5)) {
      if (commandSessionGen !== this.sessionGeneration) {
        this.updateCommandDiagnostic(traceId, {
          status: 'failed',
          reason: 'disconnected',
          detail: 'Permintaan antrean dibatalkan karena sesi LIVE berubah.',
        });
        return {
          success: false,
          error: 'Permintaan antrean dibatalkan karena sesi LIVE berubah.',
        };
      }
      const streamCheck = await this.verifyCandidateStreamIfConfigured(cand);
      if (commandSessionGen !== this.sessionGeneration) {
        this.updateCommandDiagnostic(traceId, {
          status: 'failed',
          reason: 'disconnected',
          detail: 'Permintaan antrean dibatalkan karena sesi LIVE berubah.',
        });
        return {
          success: false,
          error: 'Permintaan antrean dibatalkan karena sesi LIVE berubah.',
        };
      }
      if (streamCheck.ok) {
        chosenCandidate = cand;
        break;
      }
      queueCheckErrors.push(`${cand.platform || cand.provider}: ${streamCheck.reason || 'Stream tidak tersedia'}`);
    }

    if (commandSessionGen !== this.sessionGeneration) {
      this.updateCommandDiagnostic(traceId, {
        status: 'failed',
        reason: 'disconnected',
        detail: 'Permintaan antrean dibatalkan karena sesi LIVE berubah.',
      });
      return {
        success: false,
        error: 'Permintaan antrean dibatalkan karena sesi LIVE berubah.',
      };
    }

    if (!chosenCandidate) {
      const errMsg = queueCheckErrors[0] || `Sumber audio untuk "${cleanQuery}" tidak dapat diverifikasi.`;
      this.updateState({
        audioSourceResolved: false,
        lastError: errMsg,
        lastTestPipelineResult: this.buildPipelineResult(cleanQuery, username, isSimulation, policyCheck, {
          resolved: false,
          resolveSummary: errMsg,
          resolveDetail: queueCheckErrors.join(' | '),
          playbackStarted: false,
          playbackSummary: 'Gagal menambahkan ke antrean karena verifikasi stream gagal.',
        }),
      });
      this.updateCommandDiagnostic(traceId, {
        status: 'failed',
        lastSuccessfulStage: 'catalog_resolved',
        reason: 'stream_unavailable',
        detail: errMsg,
        resolvedProvider: playableCandidates[0]?.provider,
        resolvedTrackTitle: playableCandidates[0]?.title,
      });
      this.announce(`⚠️ [${isSimulation ? 'SIMULASI' : 'LIVE'}] @${username}: ${errMsg}`);
      return { success: false, item: playableCandidates[0], failureCategory: 'stream_unavailable', error: errMsg };
    }

    // Consume cooldown ONLY after a valid, playable audio source is queued.
    this.userLastRequestTime.set(username, Date.now());
    const newQueue = [...this.state.queue, chosenCandidate];
    this.updateState({
      queue: newQueue,
      audioSourceResolved: true,
      lastCatalogReference: null,
      lastTestPipelineResult: this.buildPipelineResult(cleanQuery, username, isSimulation, policyCheck, {
        resolved: true,
        resolveSummary: `Ditambahkan ke antrean #${newQueue.length}: "${chosenCandidate.title}" (${formatCatalogPlatformLabel(chosenCandidate)})`,
        resolveDetail: `Queue length: ${newQueue.length}`,
        playbackStarted: false,
        playbackQueued: true,
        playbackSummary: 'Lagu masuk antrean playback; menunggu giliran pemutaran.',
      }),
    });
    this.updateCommandDiagnostic(traceId, {
      status: 'queued',
      lastSuccessfulStage: 'queued',
      detail: `Ditambahkan ke antrean #${newQueue.length}: "${chosenCandidate.title}" (${formatCatalogPlatformLabel(chosenCandidate)}).`,
      resolvedProvider: chosenCandidate.provider,
      resolvedTrackTitle: chosenCandidate.title,
      queuePosition: newQueue.length,
    });
    this.announce(
      `🎵 [${isSimulation ? 'SIMULASI' : 'LIVE'}] @${username} menambahkan "${chosenCandidate.title}" ke antrean (#${newQueue.length}).`
    );
    return { success: true, item: chosenCandidate };
  }

  public async enqueueAndPlayItem(item: SongRequestItem): Promise<boolean> {
    if (!isPlayableSongRequestItem(item)) {
      const metadataRefItem: SongRequestItem = {
        ...item,
        playable: false,
        audioUrl: undefined,
      };
      const errMsg = buildMetadataPlaybackUnavailableMessage(metadataRefItem);
      const isIdle =
        !this.state.currentTrack ||
        this.state.playbackStatus === 'idle' ||
        this.state.playbackStatus === 'stopped' ||
        this.state.playbackStatus === 'completed' ||
        this.state.playbackStatus === 'error';
      this.updateState({
        audioSourceResolved: false,
        lastError: errMsg,
        lastCatalogReference: metadataRefItem,
        ...(isIdle ? { isPlaying: false, audioPlaybackMode: 'pending_source' } : {}),
      });
      return false;
    }

    const isIdle =
      !this.state.currentTrack ||
      this.state.playbackStatus === 'idle' ||
      this.state.playbackStatus === 'searching' ||
      this.state.playbackStatus === 'stopped' ||
      this.state.playbackStatus === 'completed' ||
      this.state.playbackStatus === 'error' ||
      this.state.playbackStatus === 'waiting_for_source';
    if (isIdle) {
      return this.playItem(item);
    }

    if (this.state.queue.length >= this.state.policy.maxQueueSize) {
      this.updateState({
        lastError: `Antrean penuh (${this.state.queue.length}/${this.state.policy.maxQueueSize} lagu).`,
      });
      return false;
    }

    this.updateState({ queue: [...this.state.queue, item] });
    return true;
  }

  private async blobToBase64Chunked(blob: Blob): Promise<string> {
    const buffer = await blob.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    const chunkSize = 0x8000;
    let binary = '';
    for (let offset = 0; offset < bytes.length; offset += chunkSize) {
      const slice = bytes.subarray(offset, offset + chunkSize);
      binary += String.fromCharCode(...slice);
    }
    return btoa(binary);
  }

  public async playItem(
    item: SongRequestItem,
    internalOptions?: { failureRecoveryToken?: number; traceId?: string }
  ): Promise<boolean> {
    const traceId = internalOptions?.traceId;
    const recoveryToken = internalOptions?.failureRecoveryToken;
    const hasRecoveryToken =
      typeof recoveryToken === 'number' && recoveryToken > 0;
    const preservesActiveRecovery =
      hasRecoveryToken && recoveryToken === this.activeFailureRecoveryId;
    if (hasRecoveryToken && !preservesActiveRecovery) {
      return false;
    }
    if (!preservesActiveRecovery) {
      this.activeFailureRecoveryId = 0;
      this.handlingPlaybackFailure = false;
    }
    this.html5PrepareRejection = null;
    const gen = ++this.playbackGeneration;
    const sessionGen = this.sessionGeneration;
    const prevTrack = this.state.currentTrack;
    const prevSessionId = this.activePlaybackSessionId;
    this.activePlaybackSessionId = null;
    await this.stopActivePlaybackOnly();
    if (prevTrack && prevSessionId) {
      this.recordSessionHistory(prevTrack, 'skipped', undefined, prevSessionId);
    }
    if (gen !== this.playbackGeneration || sessionGen !== this.sessionGeneration) return false;

    if (!isPlayableSongRequestItem(item)) {
      const metadataRefItem: SongRequestItem = {
        ...item,
        playable: false,
        audioUrl: undefined,
      };
      const errMsg = buildMetadataPlaybackUnavailableMessage(metadataRefItem);
      this.updateState({
        currentTrack: metadataRefItem,
        isPlaying: false,
        playbackStatus: 'error',
        currentTimeSec: 0,
        durationSec: item.durationSec || 0,
        audioPlaybackMode: 'pending_source',
        audioSourceResolved: false,
        audioRoutedToStream: false,
        lastError: errMsg,
        lastCatalogReference: metadataRefItem,
      });
      return false;
    }

    await playbackCoordinator.acquireMusicFocus('song_request');
    if (gen !== this.playbackGeneration || sessionGen !== this.sessionGeneration) return false;

    const activeItem = item;
    let authorizedUrl = '';
    let localBase64Audio: string | undefined;
    let localMimeType: string | undefined = activeItem.mimeType;

    if (activeItem.sourceType === 'authorized_local_asset') {
      const trackRef = activeItem.localAssetId
        ? `local_studio_${activeItem.localAssetId}`
        : `local_session_${activeItem.localSessionTrackId || ''}`;
      const localResolution = await this.catalogOrchestrator.resolvePlayableSource(
        'local_authorized',
        trackRef,
        this.getCatalogContext()
      );
      if (
        gen !== this.playbackGeneration ||
        sessionGen !== this.sessionGeneration ||
        playbackCoordinator.getSnapshot().activeChannel !== 'song_request'
      ) {
        return false;
      }
      if (!localResolution.resolved || !localResolution.blob) {
        const msg = localResolution.reason || `File audio lokal untuk "${activeItem.title}" tidak ditemukan.`;
        this.updateState({
          currentTrack: activeItem,
          isPlaying: false,
          playbackStatus: 'error',
          currentTimeSec: 0,
          durationSec: activeItem.durationSec || 0,
          audioPlaybackMode: 'pending_source',
          audioSourceResolved: false,
          audioRoutedToStream: false,
          lastError: msg,
        });
        return false;
      }

      localMimeType = localResolution.mimeType || localResolution.blob.type || 'audio/mpeg';
      if (this.nativeBridge.isNativeAndroid()) {
        const maxNativeBytes = 18 * 1024 * 1024;
        if (localResolution.blob.size > maxNativeBytes) {
          const msg = `Ukuran file lokal "${activeItem.title}" melebihi batas aman pemutaran native (${Math.round(localResolution.blob.size / (1024 * 1024))} MB > 18 MB).`;
          this.updateState({
            currentTrack: activeItem,
            isPlaying: false,
            playbackStatus: 'error',
            currentTimeSec: 0,
            durationSec: activeItem.durationSec || 0,
            audioPlaybackMode: 'idle',
            audioSourceResolved: false,
            audioRoutedToStream: false,
            lastError: msg,
          });
          return false;
        }
        localBase64Audio = await this.blobToBase64Chunked(localResolution.blob);
        if (gen !== this.playbackGeneration || sessionGen !== this.sessionGeneration) {
          return false;
        }
      } else {
        this.activeLocalObjectUrl = URL.createObjectURL(localResolution.blob);
        authorizedUrl = this.activeLocalObjectUrl;
      }
    } else {
      const candidateUrl = activeItem.audioUrl?.trim() || '';
      authorizedUrl =
        isAuthorizedPlaybackAudioUrl(candidateUrl, activeItem.mimeType) ||
        isPlayableAudioStreamUrl(candidateUrl, activeItem.mimeType)
          ? candidateUrl
          : '';
    }

    if (!authorizedUrl && !localBase64Audio) {
      const msg = `Sumber playback berizin untuk "${activeItem.title}" belum tersedia.`;
      this.updateState({
        currentTrack: activeItem,
        isPlaying: false,
        playbackStatus: 'error',
        currentTimeSec: 0,
        durationSec: activeItem.durationSec || 0,
        audioPlaybackMode: 'pending_source',
        audioSourceResolved: false,
        audioRoutedToStream: false,
        lastError: msg,
      });
      return false;
    }

    const sessionId = `sr_session_${Date.now()}_${gen}_${Math.random().toString(36).slice(2, 6)}`;
    this.activePlaybackSessionId = sessionId;

    // Android Native MediaPlayer Path (tunggu konfirmasi preparing -> playing / error sebelum sukses)
    if (this.nativeBridge.isNativeAndroid()) {
      this.attachNativeListeners();
      this.updateState({
        currentTrack: activeItem,
        isPlaying: false,
        playbackStatus: 'preparing',
        currentTimeSec: 0,
        durationSec: activeItem.durationSec || 0,
        audioPlaybackMode: 'native_android_media',
        audioSourceResolved: true,
        audioRoutedToStream: false,
        lastError: null,
      });

      const waiterPromise = this.armNativePrepareWaiter(activeItem.id, gen, sessionGen);

      const minimumDurationMs =
        activeItem.sourceType === 'remote_url'
          ? MIN_FULL_LENGTH_DURATION_SEC * 1000
          : 0;

      let res: {
        success: boolean;
        status?: string;
        message?: string;
      };
      this.recordCommandStage(traceId, 'play_invoked');
      try {
        res = await this.nativeBridge.playMusicTrack({
          trackId: activeItem.id,
          title: activeItem.title,
          artist: activeItem.artist,
          ...(localBase64Audio ? { base64Audio: localBase64Audio } : { sourceUri: authorizedUrl }),
          mimeType: localMimeType || 'audio/mpeg',
          volume: this.effectiveVolumeUnit(),
          minimumDurationMs,
        });
      } catch (err: any) {
        const errMsg = err?.message || 'Gagal memanggil native playMusicTrack.';
        this.cancelPendingNativeWaiter(errMsg);
        await waiterPromise.catch(() => undefined);
        if (gen !== this.playbackGeneration || sessionGen !== this.sessionGeneration) {
          return false;
        }
        if (this.activePlaybackSessionId === sessionId) {
          this.activePlaybackSessionId = null;
        }
        this.updateState({
          isPlaying: false,
          playbackStatus: 'error',
          currentTimeSec: 0,
          audioPlaybackMode: 'idle',
          audioSourceResolved: false,
          audioRoutedToStream: false,
          lastError: errMsg,
        });
        return false;
      }

      if (gen !== this.playbackGeneration || sessionGen !== this.sessionGeneration) {
        this.cancelPendingNativeWaiter('Pemutaran native dibatalkan karena sesi atau generasi berubah.');
        if (sessionGen !== this.sessionGeneration) {
          await this.nativeBridge.stopMusicTrack().catch(() => undefined);
        }
        return false;
      }

      if (!res.success) {
        const msg = res.message || 'Gagal memulai pemutaran di Android MediaPlayer.';
        this.cancelPendingNativeWaiter(msg);
        await waiterPromise.catch(() => undefined);
        if (this.activePlaybackSessionId === sessionId) {
          this.activePlaybackSessionId = null;
        }
        this.updateState({
          isPlaying: false,
          playbackStatus: 'error',
          currentTimeSec: 0,
          audioPlaybackMode: 'idle',
          audioSourceResolved: false,
          audioRoutedToStream: false,
          lastError: msg,
        });
        return false;
      }

      // Tahap 14: perintah sudah diterima native dan player masuk tahap menyiapkan stream.
      this.recordCommandStage(traceId, 'native_preparing');

      if (res.status === 'playing' && this.pendingNativeWaiter) {
        const snap = await this.nativeBridge.getMusicStatus().catch(() => null);
        this.resolvePendingNativeWaiter(activeItem.id, {
          ok: true,
          durationMs: snap && snap.durationMs > 0 ? snap.durationMs : undefined,
        });
      }

      const confirmResult = await waiterPromise;
      if (gen !== this.playbackGeneration || sessionGen !== this.sessionGeneration) {
        if (sessionGen !== this.sessionGeneration) {
          await this.nativeBridge.stopMusicTrack().catch(() => undefined);
        }
        return false;
      }

      if (!confirmResult.ok) {
        const msg = confirmResult.errorMessage || 'Android MediaPlayer gagal menyiapkan stream audio.';
        this.stopNativePositionPoll();
        await this.nativeBridge.stopMusicTrack().catch(() => undefined);
        if (gen !== this.playbackGeneration || sessionGen !== this.sessionGeneration) {
          return false;
        }
        if (this.activePlaybackSessionId === sessionId) {
          this.activePlaybackSessionId = null;
        }
        this.updateState({
          isPlaying: false,
          playbackStatus: 'error',
          currentTimeSec: 0,
          audioPlaybackMode: 'idle',
          audioSourceResolved: false,
          audioRoutedToStream: false,
          lastError: msg,
        });
        return false;
      }

      const hasConfirmedDuration =
        typeof confirmResult.durationMs === 'number' &&
        Number.isFinite(confirmResult.durationMs) &&
        confirmResult.durationMs > 0;
      const confirmedDurSec = hasConfirmedDuration
        ? Math.round(confirmResult.durationMs! / 1000)
        : activeItem.durationSec || 0;
      const confirmedTrack: SongRequestItem = hasConfirmedDuration
        ? {
            ...activeItem,
            durationSec: confirmedDurSec,
            durationSource: 'media_player_prepared',
          }
        : activeItem;

      // Tahap 15 hanya tercatat setelah NativeMusicPlayer benar-benar melaporkan playing.
      this.recordCommandStage(traceId, 'native_playback_confirmed');
      if (this.activePlaybackSessionId === sessionId) {
        this.recordSessionHistory(confirmedTrack, 'playing', undefined, sessionId);
      }
      this.resetPlaybackWatchdogState(
        confirmedTrack.id,
        gen,
        sessionGen,
        0,
        false
      );
      this.updateState({
        currentTrack: confirmedTrack,
        isPlaying: true,
        playbackStatus: 'playing',
        durationSec: confirmedDurSec,
        audioPlaybackMode: 'native_android_media',
        audioSourceResolved: true,
        audioRoutedToStream: true,
        lastCatalogReference: null,
        lastError: null,
      });
      this.startNativePositionPoll();
      return true;
    }

    // Web / Browser HTML5 Audio Path (authorized direct stream or lazy single local object URL)
    if (!this.audioElement) {
      const msg = 'HTML5 Audio tidak tersedia pada lingkungan ini.';
      this.activePlaybackSessionId = null;
      this.updateState({
        currentTrack: activeItem,
        isPlaying: false,
        playbackStatus: 'error',
        currentTimeSec: 0,
        audioPlaybackMode: 'idle',
        audioSourceResolved: false,
        audioRoutedToStream: false,
        lastError: msg,
      });
      return false;
    }

    this.updateState({
      currentTrack: activeItem,
      isPlaying: false,
      playbackStatus: 'preparing',
      currentTimeSec: 0,
      durationSec: activeItem.durationSec || 0,
      audioPlaybackMode: 'real_html5_audio',
      audioSourceResolved: true,
      audioRoutedToStream: false,
      lastError: null,
    });

    this.html5PreparingPlaybackGen = gen;
    this.html5PrepareRejection = null;
    try {
      if (gen !== this.playbackGeneration || sessionGen !== this.sessionGeneration) {
        if (this.html5PreparingPlaybackGen === gen) {
          this.html5PreparingPlaybackGen = -1;
        }
        return false;
      }
      if (playbackCoordinator.getSnapshot().activeChannel !== 'song_request') {
        if (this.html5PreparingPlaybackGen === gen) {
          this.html5PreparingPlaybackGen = -1;
        }
        await this.stopActivePlaybackOnly();
        if (sessionGen === this.sessionGeneration && gen === this.playbackGeneration) {
          this.updateState({
            isPlaying: false,
            playbackStatus: this.state.currentTrack ? 'paused' : 'idle',
          });
        }
        return false;
      }
      this.audioElement.volume = this.effectiveVolumeUnit();
      this.audioElement.src = authorizedUrl;
      this.audioElement.load();

      let html5MetadataUnavailableNote: string | null = null;
      if (activeItem.sourceType === 'remote_url') {
        const metaCheck = await this.waitForHtml5RemoteMetadata(this.audioElement, gen, sessionGen);
        if (gen !== this.playbackGeneration || sessionGen !== this.sessionGeneration) {
          if (this.html5PreparingPlaybackGen === gen) {
            this.html5PreparingPlaybackGen = -1;
          }
          return false;
        }
        if (playbackCoordinator.getSnapshot().activeChannel !== 'song_request') {
          if (this.html5PreparingPlaybackGen === gen) {
            this.html5PreparingPlaybackGen = -1;
          }
          await this.stopActivePlaybackOnly();
          if (sessionGen === this.sessionGeneration && gen === this.playbackGeneration) {
            this.updateState({
              isPlaying: false,
              playbackStatus: this.state.currentTrack ? 'paused' : 'idle',
            });
          }
          return false;
        }
        if (!metaCheck.ok) {
          if (this.html5PreparingPlaybackGen === gen) {
            this.html5PreparingPlaybackGen = -1;
          }
          if (this.activePlaybackSessionId === sessionId) {
            this.activePlaybackSessionId = null;
          }
          await this.stopActivePlaybackOnly();
          if (gen !== this.playbackGeneration || sessionGen !== this.sessionGeneration) return false;
          const msg = metaCheck.errorMessage || 'Gagal memuat metadata audio.';
          this.updateState({
            currentTrack: null,
            isPlaying: false,
            playbackStatus: 'error',
            currentTimeSec: 0,
            durationSec: 0,
            audioPlaybackMode: 'idle',
            audioSourceResolved: false,
            audioRoutedToStream: false,
            lastError: msg,
          });
          return false;
        }
        if (metaCheck.durationSec !== null && metaCheck.durationSec < MIN_FULL_LENGTH_DURATION_SEC) {
          if (this.html5PreparingPlaybackGen === gen) {
            this.html5PreparingPlaybackGen = -1;
          }
          if (this.activePlaybackSessionId === sessionId) {
            this.activePlaybackSessionId = null;
          }
          await this.stopActivePlaybackOnly();
          if (gen !== this.playbackGeneration || sessionGen !== this.sessionGeneration) return false;
          const msg = `Durasi audio aktual terlalu pendek (${Math.round(metaCheck.durationSec)} detik < minimum ${MIN_FULL_LENGTH_DURATION_SEC} detik).`;
          this.updateState({
            currentTrack: null,
            isPlaying: false,
            playbackStatus: 'error',
            currentTimeSec: 0,
            durationSec: 0,
            audioPlaybackMode: 'idle',
            audioSourceResolved: false,
            audioRoutedToStream: false,
            lastError: msg,
          });
          return false;
        }
        if (metaCheck.durationSec === null && metaCheck.unavailableReason) {
          html5MetadataUnavailableNote = metaCheck.unavailableReason;
        }
      }

      await this.audioElement.play();
      const prepareRejection = this.getMatchingHtml5PrepareRejection(gen, sessionGen);
      if (this.html5PreparingPlaybackGen === gen) {
        this.html5PreparingPlaybackGen = -1;
      }
      if (gen !== this.playbackGeneration || sessionGen !== this.sessionGeneration) {
        if (prepareRejection) {
          this.html5PrepareRejection = null;
        }
        return false;
      }
      if (playbackCoordinator.getSnapshot().activeChannel !== 'song_request') {
        if (prepareRejection) {
          this.html5PrepareRejection = null;
        }
        await this.stopActivePlaybackOnly();
        if (sessionGen === this.sessionGeneration && gen === this.playbackGeneration) {
          this.updateState({
            isPlaying: false,
            playbackStatus: this.state.currentTrack ? 'paused' : 'idle',
          });
        }
        return false;
      }
      if (prepareRejection) {
        this.html5PrepareRejection = null;
        if (this.activePlaybackSessionId === sessionId) {
          this.activePlaybackSessionId = null;
        }
        await this.stopActivePlaybackOnly();
        if (gen !== this.playbackGeneration || sessionGen !== this.sessionGeneration) {
          return false;
        }
        this.updateState({
          currentTrack: null,
          isPlaying: false,
          playbackStatus: 'error',
          currentTimeSec: 0,
          durationSec: 0,
          audioPlaybackMode: 'idle',
          audioSourceResolved: false,
          audioRoutedToStream: false,
          lastError: prepareRejection.message,
        });
        return false;
      }
      const hasConfirmedDuration =
        Number.isFinite(this.audioElement.duration) && this.audioElement.duration > 0;
      if (
        activeItem.sourceType === 'remote_url' &&
        hasConfirmedDuration &&
        this.audioElement.duration < MIN_FULL_LENGTH_DURATION_SEC
      ) {
        const msg = `Durasi audio aktual terlalu pendek (${Math.round(this.audioElement.duration)} detik < minimum ${MIN_FULL_LENGTH_DURATION_SEC} detik).`;
        if (this.activePlaybackSessionId === sessionId) {
          this.activePlaybackSessionId = null;
        }
        await this.stopActivePlaybackOnly();
        if (gen !== this.playbackGeneration || sessionGen !== this.sessionGeneration) {
          return false;
        }
        this.updateState({
          currentTrack: null,
          isPlaying: false,
          playbackStatus: 'error',
          currentTimeSec: 0,
          durationSec: 0,
          audioPlaybackMode: 'idle',
          audioSourceResolved: false,
          audioRoutedToStream: false,
          lastError: msg,
        });
        return false;
      }
      const actualDur = hasConfirmedDuration
        ? Math.round(this.audioElement.duration)
        : activeItem.durationSec || 0;
      const confirmedTrack: SongRequestItem = hasConfirmedDuration
        ? {
            ...activeItem,
            durationSec: actualDur,
            durationSource: 'media_player_prepared',
          }
        : html5MetadataUnavailableNote
        ? {
            ...activeItem,
            durationSource: activeItem.durationSource || 'provider_metadata',
            notes: html5MetadataUnavailableNote,
          }
        : activeItem;
      if (this.activePlaybackSessionId === sessionId) {
        this.recordSessionHistory(confirmedTrack, 'playing', undefined, sessionId);
      }
      this.resetPlaybackWatchdogState(
        confirmedTrack.id,
        gen,
        sessionGen,
        Math.max(0, Math.round((this.audioElement.currentTime || 0) * 1000)),
        false
      );
      this.startHtml5Watchdog();
      this.updateState({
        currentTrack: confirmedTrack,
        isPlaying: true,
        playbackStatus: 'playing',
        durationSec: actualDur,
        audioPlaybackMode: 'real_html5_audio',
        audioSourceResolved: true,
        audioRoutedToStream: true,
        lastCatalogReference: null,
        lastError: null,
      });
      if (html5MetadataUnavailableNote) {
        this.announce(
          `ℹ️ Durasi aktual "${confirmedTrack.title}" tidak tersedia dari browser; memakai metadata provider (${confirmedTrack.durationSec} detik).`
        );
      }
      return true;
    } catch (err: any) {
      const prepareRejection = this.getMatchingHtml5PrepareRejection(gen, sessionGen);
      if (prepareRejection) {
        this.html5PrepareRejection = null;
      }
      if (this.html5PreparingPlaybackGen === gen) {
        this.html5PreparingPlaybackGen = -1;
      }
      if (gen !== this.playbackGeneration || sessionGen !== this.sessionGeneration) return false;
      const msg = prepareRejection
        ? prepareRejection.message
        : err?.message || 'Pemutaran audio ditolak oleh browser atau format tidak didukung.';
      if (this.activePlaybackSessionId === sessionId) {
        this.activePlaybackSessionId = null;
      }
      await this.stopActivePlaybackOnly();
      if (gen !== this.playbackGeneration || sessionGen !== this.sessionGeneration) return false;
      this.updateState({
        currentTrack: null,
        isPlaying: false,
        playbackStatus: 'error',
        currentTimeSec: 0,
        durationSec: 0,
        audioPlaybackMode: 'idle',
        audioSourceResolved: false,
        audioRoutedToStream: false,
        lastError: msg,
      });
      return false;
    }
  }

  private async stopActivePlaybackOnly() {
    this.clearAllPlaybackWatchdogs();
    this.cancelPendingHtml5MetadataWait?.('Playback dihentikan.');
    this.cancelPendingNativeWaiter('Playback dihentikan.');
    if (this.nativeBridge.isNativeAndroid()) {
      await this.nativeBridge.stopMusicTrack().catch(() => undefined);
    }
    if (this.audioElement) {
      this.suppressAudioEvents = true;
      try {
        this.audioElement.pause();
        this.audioElement.removeAttribute('src');
        this.audioElement.load();
      } catch {
        // ignore cleanup errors
      } finally {
        this.suppressAudioEvents = false;
      }
    }
    if (this.activeLocalObjectUrl) {
      try {
        URL.revokeObjectURL(this.activeLocalObjectUrl);
      } catch {
        // ignore revoke issues
      }
      this.activeLocalObjectUrl = null;
    }
  }

  private async playNextPlayableFromQueue(options?: {
    failureRecoveryToken?: number;
  }): Promise<{
    started: boolean;
    preempted?: boolean;
    playedTrack?: SongRequestItem;
    skippedInvalidCount: number;
    failedCount: number;
    lastSkippedTitle?: string;
    lastFailureMessage?: string;
  }> {
    const failureRecoveryToken =
      typeof options?.failureRecoveryToken === 'number' && options.failureRecoveryToken > 0
        ? options.failureRecoveryToken
        : undefined;
    const isRecoveryPreempted = (): boolean =>
      failureRecoveryToken !== undefined && this.activeFailureRecoveryId !== failureRecoveryToken;
    const startSessionGen = this.sessionGeneration;
    let skippedInvalidCount = 0;
    let failedCount = 0;
    let lastSkippedTitle: string | undefined;
    let lastFailedTrack: SongRequestItem | undefined;
    let lastFailureMessage: string | undefined;

    while (this.state.queue.length > 0) {
      if (startSessionGen !== this.sessionGeneration || this.isSessionTerminated() || isRecoveryPreempted()) {
        return {
          started: false,
          preempted: true,
          skippedInvalidCount,
          failedCount,
          lastSkippedTitle,
          lastFailureMessage: 'Antrean dihentikan karena sesi LIVE berubah.',
        };
      }
      const candidate = this.state.queue[0];
      const remaining = this.state.queue.slice(1);
      this.updateState({
        queue: remaining,
        currentTimeSec: 0,
      });

      if (!isPlayableSongRequestItem(candidate)) {
        skippedInvalidCount += 1;
        lastSkippedTitle = candidate?.title || 'Track tidak valid';
        continue;
      }

      const genBeforePlay = this.playbackGeneration;
      const started = await this.playItem(
        candidate,
        failureRecoveryToken !== undefined ? { failureRecoveryToken } : undefined
      );
      if (startSessionGen !== this.sessionGeneration || this.isSessionTerminated() || isRecoveryPreempted()) {
        return {
          started: false,
          preempted: true,
          skippedInvalidCount,
          failedCount,
          lastSkippedTitle,
          lastFailureMessage: 'Antrean dihentikan karena sesi LIVE berubah.',
        };
      }
      if (started) {
        return {
          started: true,
          playedTrack: this.state.currentTrack || candidate,
          skippedInvalidCount,
          failedCount,
          lastSkippedTitle,
        };
      }
      if (this.playbackGeneration !== genBeforePlay + 1) {
        // Preempted by stop() / skipTrack() / another playItem() call while preparing
        return {
          started: false,
          preempted: true,
          skippedInvalidCount,
          failedCount,
          lastSkippedTitle,
        };
      }

      failedCount += 1;
      lastFailedTrack = candidate;
      lastFailureMessage =
        this.state.lastError || `Gagal memutar "${candidate.title}".`;
    }

    if (startSessionGen !== this.sessionGeneration || this.isSessionTerminated() || isRecoveryPreempted()) {
      return {
        started: false,
        preempted: true,
        skippedInvalidCount,
        failedCount,
        lastSkippedTitle,
      };
    }

    if (failedCount > 0 || skippedInvalidCount > 0) {
      const preStopGen = this.playbackGeneration;
      await this.stopActivePlaybackOnly();
      if (
        startSessionGen !== this.sessionGeneration ||
        this.playbackGeneration !== preStopGen ||
        this.isSessionTerminated() ||
        isRecoveryPreempted()
      ) {
        return { started: false, preempted: true, skippedInvalidCount, failedCount, lastSkippedTitle };
      }
      const summaryMessage =
        failedCount > 0 && skippedInvalidCount > 0
          ? `${failedCount} lagu gagal diputar dan ${skippedInvalidCount} item non-playable dilewati (${lastFailureMessage || 'Error playback'}).`
          : failedCount > 1
          ? `${failedCount} lagu berikutnya gagal diputar beruntun (${lastFailureMessage || 'Error playback'}).`
          : failedCount === 1
          ? lastFailureMessage || `Gagal memutar "${lastFailedTrack?.title || 'lagu berikutnya'}".`
          : `${skippedInvalidCount} item antrean tidak playable dilewati; tidak ada sumber audio berizin tersisa.`;
      this.activePlaybackSessionId = null;
      this.updateState({
        currentTrack: null,
        isPlaying: false,
        playbackStatus: failedCount > 0 ? 'error' : 'idle',
        currentTimeSec: 0,
        durationSec: 0,
        audioPlaybackMode: 'idle',
        audioSourceResolved: false,
        audioRoutedToStream: false,
        lastError: summaryMessage,
      });
      return {
        started: false,
        playedTrack: lastFailedTrack,
        skippedInvalidCount,
        failedCount,
        lastSkippedTitle,
        lastFailureMessage: summaryMessage,
      };
    }

    return {
      started: false,
      skippedInvalidCount,
      failedCount,
      lastSkippedTitle,
    };
  }

  public async handleSkipCommand(
    username: string = 'Streamer',
    isSimulation: boolean = false,
    traceId?: string
  ): Promise<boolean> {
    this.activeFailureRecoveryId = 0;
    this.handlingPlaybackFailure = false;
    this.html5PreparingPlaybackGen = -1;
    this.html5PrepareRejection = null;
    const startSessionGen = this.sessionGeneration;
    const skippedTrack = this.state.currentTrack;
    const skippedSessionId = this.activePlaybackSessionId;
    this.activePlaybackSessionId = null;
    const skipGen = ++this.playbackGeneration;
    if (skippedTrack && skippedSessionId) {
      this.recordSessionHistory(skippedTrack, 'skipped', undefined, skippedSessionId);
    }
    await this.stopActivePlaybackOnly();
    if (
      startSessionGen !== this.sessionGeneration ||
      skipGen !== this.playbackGeneration ||
      this.isSessionTerminated()
    ) {
      this.updateCommandDiagnostic(traceId, {
        status: 'failed',
        reason: 'disconnected',
        detail: 'Skip dibatalkan karena sesi LIVE berubah atau dihentikan.',
      });
      return false;
    }

    if (this.state.queue.length === 0) {
      this.updateState({
        currentTrack: null,
        isPlaying: false,
        playbackStatus: 'idle',
        currentTimeSec: 0,
        durationSec: 0,
        audioPlaybackMode: 'idle',
        audioSourceResolved: false,
        audioRoutedToStream: false,
        lastError: null,
      });
      this.updateCommandDiagnostic(traceId, {
        status: 'completed',
        lastSuccessfulStage: 'info_announced',
        detail: `Skip oleh @${username}: antrean kosong — pemutaran dihentikan.`,
      });
      this.announce(
        `⏭️ [${isSimulation ? 'SIMULASI' : 'LIVE'}] @${username}: Antrean kosong — pemutaran dihentikan.`
      );
      return false;
    }

    this.updateCommandDiagnostic(traceId, {
      lastSuccessfulStage: 'policy_validated',
    });
    this.updateState({ lastError: null });
    const advancement = await this.playNextPlayableFromQueue();
    if (startSessionGen !== this.sessionGeneration || advancement.preempted) {
      this.updateCommandDiagnostic(traceId, {
        status: 'failed',
        reason: 'disconnected',
        detail: 'Skip dibatalkan karena sesi/pemutaran digantikan.',
      });
      return false;
    }
    if (advancement.started && advancement.playedTrack) {
      const notes: string[] = [];
      if (advancement.skippedInvalidCount > 0) {
        notes.push(`${advancement.skippedInvalidCount} item non-playable dilewati`);
      }
      if (advancement.failedCount > 0) {
        notes.push(`${advancement.failedCount} lagu gagal dilewati`);
      }
      const skipNote = notes.length > 0 ? ` (${notes.join(', ')})` : '';
      this.updateCommandDiagnostic(traceId, {
        status: 'completed',
        lastSuccessfulStage: 'playback_started',
        detail: `Di-skip oleh @${username}. Memutar "${advancement.playedTrack.title}".`,
        resolvedProvider: advancement.playedTrack.provider,
        resolvedTrackTitle: advancement.playedTrack.title,
      });
      this.announce(
        `⏭️ [${isSimulation ? 'SIMULASI' : 'LIVE'}] Di-skip oleh @${username}. Memutar: "${advancement.playedTrack.title}"${skipNote}.`
      );
      return true;
    }

    const failSummary =
      advancement.lastFailureMessage ||
      this.state.lastError ||
      'Tidak ada lagu playable tersisa dalam antrean.';
    this.updateCommandDiagnostic(traceId, {
      status: 'failed',
      lastSuccessfulStage: 'policy_validated',
      reason: 'playback_failed',
      detail: failSummary,
    });
    this.announce(`⚠️ [${isSimulation ? 'SIMULASI' : 'LIVE'}] @${username}: ${failSummary}`);
    return false;
  }

  private handleQueueCommand(isSimulation: boolean) {
    if (this.state.queue.length === 0) {
      this.announce(`[${isSimulation ? 'SIMULASI' : 'LIVE'}] Antrean Song Request kosong. Ketik !play <judul lagu>.`);
    } else {
      const top3 = this.state.queue
        .slice(0, 3)
        .map((item, idx) => `#${idx + 1} "${item.title}" (@${item.requester})`)
        .join(' | ');
      this.announce(`[${isSimulation ? 'SIMULASI' : 'LIVE'}] Antrean (${this.state.queue.length} lagu): ${top3}`);
    }
  }

  private handleNowPlayingCommand(isSimulation: boolean) {
    if (this.state.currentTrack) {
      const statusLabel = this.state.isPlaying ? 'Memutar' : this.state.playbackStatus;
      this.announce(
        `🎶 [${isSimulation ? 'SIMULASI' : 'LIVE'}] Now Playing (${statusLabel}): "${this.state.currentTrack.title}" — ${this.state.currentTrack.artist} (@${this.state.currentTrack.requester})`
      );
    } else {
      this.announce(`[${isSimulation ? 'SIMULASI' : 'LIVE'}] Tidak ada lagu Song Request yang aktif.`);
    }
  }

  public async handleTrackEnded() {
    if (this.handlingTrackEnd || this.activeFailureRecoveryId !== 0 || this.handlingPlaybackFailure) return;
    if (
      this.lastEndedPlaybackGen === this.playbackGeneration ||
      this.lastHandledFailurePlaybackGen === this.playbackGeneration
    ) {
      return;
    }
    const endedSessionGen = this.sessionGeneration;
    const endedGen = this.playbackGeneration;
    this.handlingTrackEnd = true;
    this.lastEndedPlaybackGen = this.playbackGeneration;
    this.clearAllPlaybackWatchdogs();

    try {
      const completedTrack = this.state.currentTrack;
      const completedSessionId = this.activePlaybackSessionId;
      this.activePlaybackSessionId = null;
      if (completedTrack && completedSessionId) {
        this.recordSessionHistory(completedTrack, 'completed', undefined, completedSessionId);
      }

      if (this.state.queue.length > 0) {
        const advancement = await this.playNextPlayableFromQueue();
        if (endedSessionGen !== this.sessionGeneration || advancement.preempted) return;
        if (advancement.started && advancement.playedTrack) {
          this.announce(
            `🎶 Otomatis memutar lagu berikutnya: "${advancement.playedTrack.title}" (@${advancement.playedTrack.requester})`
          );
          return;
        }
        if (advancement.failedCount > 0 || advancement.skippedInvalidCount > 0) {
          this.announce(
            `⚠️ ${advancement.lastFailureMessage || this.state.lastError || 'Gagal melanjutkan antrean lagu.'}`
          );
          return;
        }
      }

      if (endedSessionGen !== this.sessionGeneration || endedGen !== this.playbackGeneration) {
        return;
      }
      await this.stopActivePlaybackOnly();
      if (endedSessionGen !== this.sessionGeneration || endedGen !== this.playbackGeneration) return;
      this.updateState({
        currentTrack: null,
        isPlaying: false,
        playbackStatus: 'completed',
        currentTimeSec: 0,
        durationSec: 0,
        audioPlaybackMode: 'idle',
        audioSourceResolved: false,
        audioRoutedToStream: false,
      });
      this.announce('Antrean Song Request selesai.');
    } finally {
      this.handlingTrackEnd = false;
    }
  }

  public execute7StageTestPipeline(
    query: string,
    requester: string,
    isSimulation: boolean
  ): SongRequestTestPipelineResult {
    const cleanQuery = (query || '').trim();
    const policyCheck = this.validatePolicy(cleanQuery, requester, isSimulation);
    const hasRemoteConfig = Boolean(this.youtubeApiKey.trim() || this.spotifyAccessToken.trim());

    const stage5: SongRequestTestStage = {
      name: 'Audio Source Resolved',
      stageNumber: 5,
      status: policyCheck.passed ? 'pending' : 'failed',
      summary: policyCheck.passed
        ? hasRemoteConfig
          ? 'API katalog terkonfigurasi, tetapi belum ada sumber audio playable yang terverifikasi'
          : 'API katalog belum dikonfigurasi dan belum ada sumber audio playable'
        : 'Resolusi sumber dibatalkan karena validasi policy gagal',
      technicalDetail: `YTKey: ${!!this.youtubeApiKey.trim()} | SpotifyToken: ${!!this.spotifyAccessToken.trim()} | PlayableSourceVerified: false`,
    };

    const stage6: SongRequestTestStage = {
      name: 'Playback Started',
      stageNumber: 6,
      status: policyCheck.passed ? 'pending' : 'failed',
      summary: 'Pemutaran belum dimulai; menunggu sumber audio berizin yang benar-benar playable',
      technicalDetail: this.nativeBridge.isNativeAndroid()
        ? 'Engine: Android MediaPlayer + MediaSession (CompanionService foreground)'
        : 'Engine: HTML5 Audio Element',
    };

    const isModeB = isModeBOperatingMode(this.operatingMode);
    const stage7: SongRequestTestStage = {
      name: 'Audio Routed to Stream Output',
      stageNumber: 7,
      status: policyCheck.passed ? 'pending' : 'failed',
      summary: isModeB
        ? 'Output audio Mode B belum aktif; kedatangan frame PCM ke encoder RTMP Mode B belum terverifikasi sebelum playback berjalan'
        : 'Output audio belum aktif; penangkapan audio oleh TikTok LIVE tidak dapat diverifikasi otomatis di Mode A',
      technicalDetail: `Mode: ${this.operatingMode} | PlaybackStatus: ${this.state.playbackStatus} | AudioRouted: false | NativeAndroid: ${this.nativeBridge.isNativeAndroid()}`,
    };

    return {
      command: `!play ${cleanQuery}`,
      requester,
      isSimulation,
      timestamp: Date.now(),
      overallSuccess: false,
      stages: {
        stage1_commandReceived: policyCheck.stage1,
        stage2_commandParsed: policyCheck.stage2,
        stage3_policyValidation: policyCheck.stage3,
        stage4_queueUpdated: policyCheck.stage4,
        stage5_audioSourceResolved: stage5,
        stage6_playbackStarted: stage6,
        stage7_audioRoutedToStream: stage7,
      },
    };
  }

  private buildPipelineResult(
    cleanQuery: string,
    requester: string,
    isSimulation: boolean,
    policyCheck: ReturnType<SongRequestEngine['validatePolicy']>,
    outcome: {
      resolved: boolean;
      resolveSummary: string;
      resolveDetail: string;
      playbackStarted: boolean;
      playbackQueued?: boolean;
      playbackSummary: string;
    }
  ): SongRequestTestPipelineResult {
    const stage5: SongRequestTestStage = {
      name: 'Audio Source Resolved',
      stageNumber: 5,
      status: policyCheck.passed ? (outcome.resolved ? 'success' : 'failed') : 'pending',
      summary: outcome.resolveSummary,
      technicalDetail: outcome.resolveDetail,
    };

    const stage6: SongRequestTestStage = {
      name: 'Playback Started',
      stageNumber: 6,
      status:
        policyCheck.passed && outcome.resolved
          ? outcome.playbackStarted
            ? 'success'
            : outcome.playbackQueued
            ? 'warning'
            : 'failed'
          : 'failed',
      summary: outcome.playbackSummary,
      technicalDetail: this.nativeBridge.isNativeAndroid()
        ? 'Engine: Android MediaPlayer + MediaSession (ALLOW_CAPTURE_BY_ALL)'
        : 'Engine: HTML5 Audio Element',
    };

    const isLocalAudioActive = outcome.playbackStarted && (this.state.isPlaying || this.state.playbackStatus === 'preparing');
    const isModeB = isModeBOperatingMode(this.operatingMode);
    const stage7Summary = !isLocalAudioActive
      ? 'Belum ada pemutaran audio aktif yang dirutekan ke output perangkat atau overlay'
      : isModeB
      ? this.modeBAudioSource === 'microphone'
        ? 'Audio diputar di speaker perangkat; sumber audio Mode B saat ini disetel ke Microphone saja'
        : this.modeBStreaming
        ? `Audio diputar dengan ALLOW_CAPTURE_BY_ALL (${this.modeBAudioSource}); kedatangan frame PCM aktual ke encoder RTMP Mode B tidak diverifikasi telemetri real-time`
        : 'Audio diputar di perangkat dengan izin ALLOW_CAPTURE_BY_ALL; encoder Mode B belum aktif'
      : this.state.audioRoutedToStream
      ? 'Audio perangkat & sinkronisasi Studio/HUD aktif; penangkapan audio oleh siaran TikTok LIVE belum terverifikasi otomatis'
      : 'Playback perangkat sedang disiapkan; penangkapan audio oleh TikTok LIVE belum terverifikasi';

    // Jujur: speaker/player aktif !== konfirmasi PCM tiba di RTMP encoder, sehingga Mode B tidak mengklaim 'success'.
    const stage7Status: SongRequestTestStage['status'] = !isLocalAudioActive
      ? 'failed'
      : 'warning';

    const stage7: SongRequestTestStage = {
      name: 'Audio Routed to Stream Output',
      stageNumber: 7,
      status: stage7Status,
      summary: stage7Summary,
      technicalDetail: `Mode: ${this.operatingMode} | PlaybackStatus: ${this.state.playbackStatus} | DeviceRouted: ${this.state.audioRoutedToStream} | ModeBStreaming: ${this.modeBStreaming} (${this.modeBAudioSource}) | PcmTelemetryVerified: false | NativeAndroid: ${this.nativeBridge.isNativeAndroid()}`,
    };

    const overallSuccess =
      policyCheck.passed &&
      stage5.status === 'success' &&
      stage6.status === 'success';

    return {
      command: `!play ${cleanQuery}`,
      requester,
      isSimulation,
      timestamp: Date.now(),
      overallSuccess,
      stages: {
        stage1_commandReceived: policyCheck.stage1,
        stage2_commandParsed: policyCheck.stage2,
        stage3_policyValidation: policyCheck.stage3,
        stage4_queueUpdated: policyCheck.stage4,
        stage5_audioSourceResolved: stage5,
        stage6_playbackStarted: stage6,
        stage7_audioRoutedToStream: stage7,
      },
    };
  }

  private announce(message: string) {
    const updated = [message, ...this.state.recentAnnouncements.slice(0, 9)];
    this.updateState({ recentAnnouncements: updated });
  }

  // Public Controls
  public async pause(): Promise<void> {
    this.clearAllPlaybackWatchdogs();
    if (this.nativeBridge.isNativeAndroid()) {
      const res = await this.nativeBridge.pauseMusicTrack();
      this.clearAllPlaybackWatchdogs();
      this.updateState({
        isPlaying: false,
        playbackStatus: res.success ? 'paused' : this.state.playbackStatus,
      });
      return;
    }
    if (this.audioElement && !this.audioElement.paused) {
      this.audioElement.pause();
      this.clearAllPlaybackWatchdogs();
      this.updateState({ isPlaying: false, playbackStatus: 'paused' });
    }
  }

  public async resume(): Promise<void> {
    const resumeSessionGen = this.sessionGeneration;
    if (!this.state.currentTrack) {
      if (this.state.queue.length > 0) {
        await this.playNextPlayableFromQueue();
      }
      return;
    }

    if (!isPlayableSongRequestItem(this.state.currentTrack)) {
      const invalidCurrent = this.state.currentTrack;
      const prevSessionId = this.activePlaybackSessionId;
      const preservedRef: SongRequestItem | null = invalidCurrent.externalUrl
        ? { ...invalidCurrent, playable: false, audioUrl: undefined }
        : this.state.lastCatalogReference || null;
      const skippedMsg = buildMetadataPlaybackUnavailableMessage(invalidCurrent);

      this.activePlaybackSessionId = null;
      this.playbackGeneration++;
      await this.stopActivePlaybackOnly();
      if (resumeSessionGen !== this.sessionGeneration) return;
      if (prevSessionId) {
        this.recordSessionHistory(invalidCurrent, 'error', skippedMsg, prevSessionId);
      }

      this.updateState({
        currentTrack: null,
        isPlaying: false,
        playbackStatus: 'idle',
        currentTimeSec: 0,
        durationSec: 0,
        audioPlaybackMode: 'idle',
        audioSourceResolved: false,
        audioRoutedToStream: false,
        lastCatalogReference: preservedRef,
        lastError: skippedMsg,
      });

      if (this.state.queue.length > 0) {
        const advancement = await this.playNextPlayableFromQueue();
        if (resumeSessionGen !== this.sessionGeneration) return;
        if (advancement.started && advancement.playedTrack) {
          this.announce(
            `⏭️ Melewati item non-playable "${invalidCurrent.title}" dan memutar "${advancement.playedTrack.title}".`
          );
        } else if (advancement.lastFailureMessage) {
          this.announce(`⚠️ ${advancement.lastFailureMessage}`);
        }
      } else {
        this.updateState({
          audioPlaybackMode: 'pending_source',
        });
        this.announce(`⚠️ ${skippedMsg}`);
      }
      return;
    }

    await playbackCoordinator.acquireMusicFocus('song_request');
    if (resumeSessionGen !== this.sessionGeneration) return;

    if (this.nativeBridge.isNativeAndroid()) {
      const res = await this.nativeBridge.resumeMusicTrack();
      if (resumeSessionGen !== this.sessionGeneration) {
        if (res.success) {
          await this.nativeBridge.stopMusicTrack().catch(() => undefined);
        }
        return;
      }
      if (res.success) {
        if (this.state.currentTrack) {
          this.resetPlaybackWatchdogState(
            this.state.currentTrack.id,
            this.playbackGeneration,
            resumeSessionGen,
            Math.max(0, res.positionMs || 0),
            false
          );
        }
        this.startNativePositionPoll();
        this.updateState({
          isPlaying: true,
          playbackStatus: 'playing',
          audioSourceResolved: true,
          lastError: null,
        });
      } else if (this.state.currentTrack) {
        const started = await this.playItem(this.state.currentTrack);
        if (resumeSessionGen === this.sessionGeneration && !started && this.state.queue.length > 0) {
          await this.playNextPlayableFromQueue();
        }
      }
      return;
    }

    if (this.audioElement && this.audioElement.src) {
      try {
        await this.audioElement.play();
        if (resumeSessionGen !== this.sessionGeneration) {
          await this.stopActivePlaybackOnly();
          return;
        }
        if (this.state.currentTrack) {
          this.resetPlaybackWatchdogState(
            this.state.currentTrack.id,
            this.playbackGeneration,
            resumeSessionGen,
            Math.max(0, Math.round((this.audioElement.currentTime || 0) * 1000)),
            false
          );
          this.startHtml5Watchdog();
        }
        this.updateState({
          isPlaying: true,
          playbackStatus: 'playing',
          audioSourceResolved: true,
          audioRoutedToStream: true,
          lastError: null,
        });
      } catch (err: any) {
        if (resumeSessionGen !== this.sessionGeneration) return;
        const msg = err?.message || 'Gagal melanjutkan pemutaran audio.';
        if (this.state.currentTrack && this.activePlaybackSessionId) {
          this.recordSessionHistory(this.state.currentTrack, 'error', msg, this.activePlaybackSessionId);
        }
        this.activePlaybackSessionId = null;
        await this.stopActivePlaybackOnly();
        if (resumeSessionGen !== this.sessionGeneration) return;
        this.updateState({
          isPlaying: false,
          playbackStatus: 'error',
          currentTimeSec: 0,
          audioPlaybackMode: 'idle',
          audioSourceResolved: false,
          audioRoutedToStream: false,
          lastError: msg,
        });
        if (this.state.queue.length > 0) {
          await this.playNextPlayableFromQueue();
        }
      }
    } else if (this.state.currentTrack) {
      const started = await this.playItem(this.state.currentTrack);
      if (resumeSessionGen === this.sessionGeneration && !started && this.state.queue.length > 0) {
        await this.playNextPlayableFromQueue();
      }
    }
  }

  public async togglePlayPause(): Promise<void> {
    if (this.state.isPlaying) {
      await this.pause();
    } else {
      await this.resume();
    }
  }

  public async skipTrack(actor: string = 'Streamer'): Promise<boolean> {
    return this.handleSkipCommand(actor, false);
  }

  public async stop(): Promise<void> {
    this.activeFailureRecoveryId = 0;
    this.handlingPlaybackFailure = false;
    const stopSessionGen = this.sessionGeneration;
    const stoppedTrack = this.state.currentTrack;
    const stoppedSessionId = this.activePlaybackSessionId;
    this.activePlaybackSessionId = null;
    const stopGen = ++this.playbackGeneration;
    this.html5PreparingPlaybackGen = -1;
    this.html5PrepareRejection = null;
    this.clearAllPlaybackWatchdogs();
    if (stoppedTrack && stoppedSessionId) {
      this.recordSessionHistory(stoppedTrack, 'skipped', undefined, stoppedSessionId);
    }
    this.updateState({
      currentTrack: null,
      isPlaying: false,
      playbackStatus: 'stopped',
      currentTimeSec: 0,
      durationSec: 0,
      audioPlaybackMode: 'idle',
      audioSourceResolved: false,
      audioRoutedToStream: false,
      lastError: null,
    });
    await this.stopActivePlaybackOnly();
    if (stopSessionGen !== this.sessionGeneration || stopGen !== this.playbackGeneration) {
      return;
    }
  }

  public removeQueueItem(id: string) {
    const updated = this.state.queue.filter((q) => q.id !== id);
    this.updateState({ queue: updated });
  }

  public clearQueue() {
    this.updateState({ queue: [] });
  }

  public setQueue(items: SongRequestItem[]) {
    const incoming = Array.isArray(items) ? items : [];
    const playableItems = incoming.filter((item) => isPlayableSongRequestItem(item));
    const rejectedCount = incoming.length - playableItems.length;
    this.updateState({
      queue: playableItems,
      ...(rejectedCount > 0
        ? {
            lastError: `${rejectedCount} item metadata/non-playable ditolak dari antrean playback.`,
          }
        : {}),
    });
  }

  public hydrateQueue(items: Partial<SongRequestItem>[]): SongRequestItem[] {
    const incoming = Array.isArray(items) ? items : [];
    const playableItems = incoming.filter((item): item is SongRequestItem => isPlayableSongRequestItem(item));
    this.updateState({ queue: playableItems });
    return playableItems;
  }

  public updatePolicy(partial: Partial<SongRequestPolicy>) {
    let nextMaxQueueSize = this.state.policy.maxQueueSize;
    if (typeof partial.maxQueueSize === 'number' && Number.isFinite(partial.maxQueueSize)) {
      nextMaxQueueSize = Math.max(1, Math.min(20, Math.round(partial.maxQueueSize)));
    }
    this.updateState({
      policy: {
        ...this.state.policy,
        ...partial,
        maxQueueSize: nextMaxQueueSize,
      },
    });
  }

  public hydrateHistory(entries: SongRequestHistoryEntry[]): SongRequestHistoryEntry[] {
    const sanitizedStored = sanitizeSongRequestHistoryEntries(entries);
    const merged = sanitizeSongRequestHistoryEntries([...this.state.history, ...sanitizedStored]);
    this.updateState({ history: merged });
    return merged;
  }

  public requeueFromHistory(
    historyEntryId: string,
    actor: string = 'Streamer'
  ): SongRequestRequeueResult {
    if (!this.state.policy.enabled) {
      return {
        success: false,
        error: 'Subsistem Song Request sedang dinonaktifkan.',
      };
    }

    const sourceEntry = this.state.history.find(
      (entry) => entry.id === historyEntryId || entry.sessionId === historyEntryId
    );
    if (!sourceEntry) {
      return {
        success: false,
        error: 'Entri riwayat lagu tidak ditemukan.',
      };
    }

    const snapshot = sanitizeHistoryTrackSnapshot(sourceEntry.trackSnapshot);
    if (!isPlayableSongRequestItem(snapshot)) {
      const errMsg = buildMetadataPlaybackUnavailableMessage(snapshot);
      return {
        success: false,
        error: errMsg,
      };
    }

    if (this.state.queue.length >= this.state.policy.maxQueueSize) {
      const errMsg = `Antrean penuh (${this.state.queue.length}/${this.state.policy.maxQueueSize} lagu).`;
      return {
        success: false,
        error: errMsg,
      };
    }

    const requesterName = actor.trim() || 'Streamer';
    const newId = `sr_requeue_${Date.now()}_${++this.requeueCounter}_${Math.random().toString(36).slice(2, 6)}`;
    const newItem: SongRequestItem = {
      ...snapshot,
      id: newId,
      requester: requesterName,
      requestedAt: Date.now(),
    };

    const nextQueue = [...this.state.queue, newItem];
    this.updateState({ queue: nextQueue });
    this.announce(
      `🔁 @${requesterName} menambahkan ulang "${newItem.title}" ke antrean (#${nextQueue.length}).`
    );

    return {
      success: true,
      item: newItem,
      queuePosition: nextQueue.length,
    };
  }

  public async playPreviousFromHistory(): Promise<boolean> {
    if (!this.state.policy.enabled && this.state.history.length === 0) {
      return false;
    }
    const currentTrackId = this.state.currentTrack?.id;
    const candidates = this.state.history.filter(
      (entry) =>
        (entry.status === 'completed' || entry.status === 'skipped') &&
        isPlayableSongRequestItem(entry.trackSnapshot)
    );
    const chosen =
      candidates.find((entry) => entry.trackId !== currentTrackId) || candidates[0];
    if (!chosen) {
      return false;
    }
    const snapshot = sanitizeHistoryTrackSnapshot(chosen.trackSnapshot);
    if (!isPlayableSongRequestItem(snapshot)) {
      return false;
    }
    const prevItem: SongRequestItem = {
      ...snapshot,
      id: `sr_prev_${Date.now()}_${++this.requeueCounter}`,
      requestedAt: Date.now(),
    };
    const started = await this.playItem(prevItem);
    if (started) {
      this.announce(`⏮️ Memutar ulang lagu sebelumnya: "${prevItem.title}"`);
    }
    return started;
  }

  private pauseLocalHtml5AudioForNativeSync() {
    this.clearAllPlaybackWatchdogs();
    this.cancelPendingHtml5MetadataWait?.('Sinkronisasi pemutaran latar belakang native.');
    this.cancelPendingNativeWaiter('Sinkronisasi pemutaran latar belakang native.');
    if (this.audioElement) {
      this.suppressAudioEvents = true;
      try {
        this.audioElement.pause();
        this.audioElement.removeAttribute('src');
        this.audioElement.load();
      } catch {
        // ignore cleanup errors
      } finally {
        this.suppressAudioEvents = false;
      }
    }
    if (this.activeLocalObjectUrl) {
      try {
        URL.revokeObjectURL(this.activeLocalObjectUrl);
      } catch {
        // ignore revoke issues
      }
      this.activeLocalObjectUrl = null;
    }
  }

  public reconcileFromNativeBackgroundState(snapshot: {
    dirty?: boolean;
    lastStatus?: string;
    muted?: boolean;
    volumeUnit?: number;
    currentTrack?: {
      id: string;
      title: string;
      artist: string;
      provider: string;
      providerTrackId?: string;
      sourceType?: string;
      url: string;
      mimeType?: string;
      durationSec?: number;
      requester?: string;
      licenseType?: string;
      attribution?: string;
      externalUrl?: string;
      requestedAt?: number;
      localAssetId?: string;
      localSessionTrackId?: string;
      localAssetKey?: string;
    } | null;
    queue?: Array<{
      id: string;
      title: string;
      artist: string;
      provider: string;
      providerTrackId?: string;
      sourceType?: string;
      url: string;
      mimeType?: string;
      durationSec?: number;
      requester?: string;
      licenseType?: string;
      attribution?: string;
      externalUrl?: string;
      requestedAt?: number;
      localAssetId?: string;
      localSessionTrackId?: string;
      localAssetKey?: string;
    }>;
    notices?: Array<{ message: string; timestamp?: number }>;
    player?: {
      trackId?: string;
      title?: string;
      artist?: string;
      status?: string;
      isPlaying?: boolean;
      positionMs?: number;
      durationMs?: number;
    };
  }): boolean {
    if (!snapshot || typeof snapshot !== 'object') return false;

    const mapNativeEntry = (entry: NonNullable<typeof snapshot.currentTrack>): SongRequestItem | null => {
      if (!entry || !entry.id || !entry.title) {
        return null;
      }
      const trimmedUrl = typeof entry.url === 'string' ? entry.url.trim() : '';
      const isLocalEntry =
        entry.sourceType === 'authorized_local_asset' ||
        entry.provider === 'local_authorized' ||
        trimmedUrl.startsWith('native-local://');

      const durSec =
        typeof entry.durationSec === 'number' && Number.isFinite(entry.durationSec)
          ? Math.max(0, Math.round(entry.durationSec))
          : 0;

      if (isLocalEntry) {
        const keyFromUrl = trimmedUrl.startsWith('native-local://')
          ? trimmedUrl.slice('native-local://'.length).trim()
          : '';
        const localAssetId =
          typeof entry.localAssetId === 'string' && entry.localAssetId.trim()
            ? entry.localAssetId.trim()
            : keyFromUrl.startsWith('studio_')
            ? keyFromUrl.slice('studio_'.length)
            : '';
        const localSessionTrackId =
          typeof entry.localSessionTrackId === 'string' && entry.localSessionTrackId.trim()
            ? entry.localSessionTrackId.trim()
            : keyFromUrl.startsWith('session_')
            ? keyFromUrl.slice('session_'.length)
            : '';
        if (!localAssetId && !localSessionTrackId) {
          return null;
        }
        return {
          id: entry.id,
          title: entry.title,
          artist: entry.artist || 'Local Audio',
          requester: entry.requester || 'Viewer',
          durationSec: durSec,
          durationSource: durSec > 0 ? 'provider_metadata' : 'media_player_prepared',
          requestedAt: entry.requestedAt || Date.now(),
          sourceType: 'authorized_local_asset',
          provider: 'local_authorized',
          providerTrackId: entry.providerTrackId || localAssetId || localSessionTrackId || entry.id,
          playable: true,
          ...(localAssetId ? { localAssetId } : {}),
          ...(localSessionTrackId ? { localSessionTrackId } : {}),
          ...(entry.mimeType ? { mimeType: entry.mimeType } : {}),
          platform: 'Local',
          licenseType: entry.licenseType || 'Local Authorized Asset',
          ...(entry.attribution ? { attribution: entry.attribution } : {}),
          canonicalStatus: 'playable',
          commercialCleared: true,
        };
      }

      if (!isPlayableAudioStreamUrl(trimmedUrl, entry.mimeType)) {
        return null;
      }
      const provider = normalizeSongRequestProvider(entry.provider, 'remote_url');
      const platform: SongRequestItem['platform'] =
        provider === 'backend_catalog'
          ? 'Backend'
          : provider === 'jamendo'
          ? 'Jamendo'
          : provider === 'internet_archive'
          ? 'Archive'
          : provider === 'wikimedia_commons'
          ? 'Wikimedia'
          : provider === 'audius'
          ? 'Audius'
          : 'Stream';
      return {
        id: entry.id,
        title: entry.title,
        artist: entry.artist || 'Unknown Artist',
        requester: entry.requester || 'Viewer',
        durationSec: durSec,
        durationSource: durSec >= MIN_FULL_LENGTH_DURATION_SEC ? 'provider_metadata' : 'media_player_prepared',
        requestedAt: entry.requestedAt || Date.now(),
        sourceType: 'remote_url',
        provider,
        ...(entry.providerTrackId ? { providerTrackId: entry.providerTrackId } : {}),
        playable: durSec >= MIN_FULL_LENGTH_DURATION_SEC,
        audioUrl: trimmedUrl,
        ...(entry.externalUrl ? { externalUrl: entry.externalUrl, sourcePageUrl: entry.externalUrl } : {}),
        ...(entry.mimeType ? { mimeType: entry.mimeType } : {}),
        platform,
        ...(entry.licenseType ? { licenseType: entry.licenseType } : {}),
        ...(entry.attribution ? { attribution: entry.attribution } : {}),
        canonicalStatus: 'playable',
        commercialCleared: true,
      };
    };

    const player = snapshot.player;
    const nativeTrackDiffers = Boolean(
      player?.trackId &&
        (player.isPlaying || player.status === 'preparing' || player.status === 'buffering' || player.status === 'paused') &&
        player.trackId !== this.state.currentTrack?.id
    );
    const mappedPlayerStatus: SongPlaybackStatus | null =
      player?.status === 'paused'
        ? 'paused'
        : player?.status === 'preparing'
        ? 'preparing'
        : player?.status === 'buffering'
        ? 'buffering'
        : player?.isPlaying || player?.status === 'playing'
        ? 'playing'
        : null;
    const expectedNativePlaying = Boolean(
      player?.isPlaying || player?.status === 'playing'
    );
    const nativePlaybackDiffers = Boolean(
      player?.trackId &&
        this.state.currentTrack?.id &&
        player.trackId === this.state.currentTrack.id &&
        mappedPlayerStatus !== null &&
        (this.state.isPlaying !== expectedNativePlaying ||
          this.state.playbackStatus !== mappedPlayerStatus)
    );
    const hasMutedSync =
      typeof snapshot.muted === 'boolean' && snapshot.muted !== this.state.muted;
    const targetVolumePct =
      typeof snapshot.volumeUnit === 'number' && Number.isFinite(snapshot.volumeUnit)
        ? Math.max(0, Math.min(100, Math.round(snapshot.volumeUnit * 100)))
        : null;
    const hasVolumeSync =
      targetVolumePct !== null && targetVolumePct !== this.state.volume;

    if (
      !snapshot.dirty &&
      !nativeTrackDiffers &&
      !nativePlaybackDiffers &&
      !hasMutedSync &&
      !hasVolumeSync &&
      (!snapshot.notices || snapshot.notices.length === 0)
    ) {
      return false;
    }

    const mappedCurrent =
      snapshot.currentTrack !== undefined
        ? snapshot.currentTrack
          ? mapNativeEntry(snapshot.currentTrack)
          : null
        : nativePlaybackDiffers
        ? this.state.currentTrack
        : null;
    const mappedQueue = Array.isArray(snapshot.queue)
      ? snapshot.queue
          .map((q) => mapNativeEntry(q))
          .filter((item): item is SongRequestItem => Boolean(item && isPlayableSongRequestItem(item)))
      : this.state.queue;

    const noticeMsgs = Array.isArray(snapshot.notices)
      ? snapshot.notices
          .map((n) => (typeof n?.message === 'string' ? n.message.trim() : ''))
          .filter(Boolean)
      : [];
    const mergedAnnouncements =
      noticeMsgs.length > 0
        ? Array.from(new Set([...noticeMsgs.reverse(), ...this.state.recentAnnouncements])).slice(0, 10)
        : this.state.recentAnnouncements;

    const playerStatus = player?.status;
    const isNativeActive = Boolean(
      mappedCurrent &&
        (player?.isPlaying ||
          playerStatus === 'playing' ||
          playerStatus === 'preparing' ||
          playerStatus === 'buffering' ||
          playerStatus === 'paused')
    );

    let nextPlaybackStatus: SongPlaybackStatus = this.state.playbackStatus;
    if (isNativeActive) {
      nextPlaybackStatus =
        playerStatus === 'paused'
          ? 'paused'
          : playerStatus === 'preparing'
          ? 'preparing'
          : playerStatus === 'buffering'
          ? 'buffering'
          : 'playing';
    } else if ((snapshot.dirty || nativeTrackDiffers) && !mappedCurrent) {
      nextPlaybackStatus = playerStatus === 'error' ? 'error' : 'completed';
    }

    const nextDurSec =
      player?.durationMs && player.durationMs > 0
        ? Math.round(player.durationMs / 1000)
        : mappedCurrent?.durationSec || 0;
    const nextPosSec =
      player?.positionMs && player.positionMs > 0 ? Math.floor(player.positionMs / 1000) : 0;

    const audioPatch: Partial<SongRequestState> = {};
    if (typeof snapshot.muted === 'boolean') {
      audioPatch.muted = snapshot.muted;
    }
    if (targetVolumePct !== null) {
      audioPatch.volume = targetVolumePct;
    }

    const shouldSyncTrackState = Boolean(
      snapshot.dirty || nativeTrackDiffers || nativePlaybackDiffers
    );
    let shouldAutoAdvanceCompleted = false;

    if (shouldSyncTrackState) {
      const trackOrActivityChanged =
        !this.state.currentTrack ||
        this.state.currentTrack.id !== mappedCurrent?.id ||
        this.state.isPlaying !== Boolean(isNativeActive && (player?.isPlaying || playerStatus === 'playing'));

      if (isNativeActive && mappedCurrent && trackOrActivityChanged) {
        this.pauseLocalHtml5AudioForNativeSync();
        this.playbackGeneration += 1;
        this.lastEndedPlaybackGen = -1;
        this.lastHandledFailurePlaybackGen = -1;
        this.handlingTrackEnd = false;
        this.handlingPlaybackFailure = false;
        this.activeFailureRecoveryId = 0;
        this.html5PreparingPlaybackGen = -1;
        this.html5PrepareRejection = null;
        this.resetPlaybackWatchdogState(
          mappedCurrent.id,
          this.playbackGeneration,
          this.sessionGeneration,
          Math.max(0, player?.positionMs || 0),
          playerStatus === 'preparing' || playerStatus === 'buffering'
        );
        void playbackCoordinator.acquireMusicFocus('song_request');
        playbackCoordinator.reportChannelState('song_request', {
          status: nextPlaybackStatus === 'paused' ? 'paused' : nextPlaybackStatus === 'preparing' ? 'preparing' : nextPlaybackStatus === 'buffering' ? 'buffering' : 'playing',
          trackId: mappedCurrent.id,
          title: mappedCurrent.title,
          artist: mappedCurrent.artist || 'Unknown Artist',
          requester: mappedCurrent.requester,
          provider: mappedCurrent.platform,
          volume: targetVolumePct ?? this.state.volume,
          muted: typeof snapshot.muted === 'boolean' ? snapshot.muted : this.state.muted,
          errorMessage: null,
        });
      } else if (!isNativeActive && mappedQueue.length > 0 && (playerStatus === 'completed' || !mappedCurrent)) {
        this.lastEndedPlaybackGen = -1;
        this.lastHandledFailurePlaybackGen = -1;
        this.handlingTrackEnd = false;
        this.handlingPlaybackFailure = false;
        this.activeFailureRecoveryId = 0;
        shouldAutoAdvanceCompleted = true;
      }

      if (mappedCurrent && (!this.activePlaybackSessionId || this.state.currentTrack?.id !== mappedCurrent.id)) {
        this.activePlaybackSessionId = `native_bg_${Date.now()}`;
      } else if (!mappedCurrent) {
        this.activePlaybackSessionId = null;
      }
      if (mappedCurrent && this.activePlaybackSessionId && (nextPlaybackStatus === 'playing' || player?.isPlaying)) {
        this.recordSessionHistory(mappedCurrent, 'playing', undefined, this.activePlaybackSessionId);
      }

      this.updateState({
        ...audioPatch,
        currentTrack: shouldAutoAdvanceCompleted ? null : mappedCurrent,
        queue: mappedQueue,
        isPlaying: Boolean(isNativeActive && (player?.isPlaying || playerStatus === 'playing')),
        playbackStatus: nextPlaybackStatus,
        currentTimeSec: shouldAutoAdvanceCompleted ? 0 : nextPosSec,
        durationSec: shouldAutoAdvanceCompleted ? 0 : nextDurSec,
        audioPlaybackMode: isNativeActive ? 'native_android_media' : 'idle',
        audioSourceResolved: Boolean(isNativeActive && mappedCurrent),
        audioRoutedToStream: Boolean(isNativeActive),
        recentAnnouncements: mergedAnnouncements,
      });
    } else if (hasMutedSync || hasVolumeSync || noticeMsgs.length > 0) {
      this.updateState({
        ...audioPatch,
        ...(noticeMsgs.length > 0 ? { recentAnnouncements: mergedAnnouncements } : {}),
      });
    }

    if (
      isNativeActive &&
      mappedCurrent &&
      (nextPlaybackStatus === 'playing' || nextPlaybackStatus === 'preparing' || nextPlaybackStatus === 'buffering')
    ) {
      this.startNativePositionPoll();
    }

    if (shouldAutoAdvanceCompleted) {
      queueMicrotask(() => {
        if (this.state.queue.length > 0 && !this.state.currentTrack && !this.handlingTrackEnd) {
          void this.handleTrackEnded();
        }
      });
    }
    return true;
  }

  public setVolume(vol: number) {
    const clampedPct = Math.max(0, Math.min(100, Math.round(Number.isFinite(vol) ? vol : 85)));
    this.updateState({ volume: clampedPct });
    const unit = this.state.muted ? 0 : clampedPct / 100;
    if (this.audioElement) {
      this.audioElement.volume = unit;
    }
    if (this.nativeBridge.isNativeAndroid()) {
      void this.nativeBridge.setMusicVolume(unit);
    }
  }

  public setMuted(muted: boolean) {
    this.updateState({ muted });
    const unit = muted ? 0 : this.state.volume / 100;
    if (this.audioElement) {
      this.audioElement.volume = unit;
    }
    if (this.nativeBridge.isNativeAndroid()) {
      void this.nativeBridge.setMusicVolume(unit);
    }
  }

  public subscribe(listener: SongRequestListener): () => void {
    this.listeners.add(listener);
    listener(this.state);
    return () => {
      this.listeners.delete(listener);
    };
  }

  public getState(): SongRequestState {
    return this.state;
  }

  private recordSessionHistory(
    item: SongRequestItem,
    status: SongRequestHistoryEntry['status'],
    errorMessage: string | undefined,
    sessionId: string
  ) {
    if (!sessionId) return;
    const now = Date.now();
    const existingIndex = this.state.history.findIndex(
      (entry) => entry.sessionId === sessionId || entry.id === sessionId
    );

    if (existingIndex === -1) {
      // History entry is created only when a playback session actually starts playing.
      if (status !== 'playing') return;
      const snapshot = sanitizeHistoryTrackSnapshot(item);
      const entry: SongRequestHistoryEntry = {
        id: sessionId,
        sessionId,
        trackId: snapshot.id,
        title: snapshot.title,
        artist: snapshot.artist,
        ...(snapshot.album ? { album: snapshot.album } : {}),
        provider: snapshot.provider,
        ...(snapshot.providerTrackId ? { providerTrackId: snapshot.providerTrackId } : {}),
        sourceType: snapshot.sourceType,
        ...(snapshot.thumbnailUrl ? { thumbnailUrl: snapshot.thumbnailUrl } : {}),
        durationSec: snapshot.durationSec,
        ...(snapshot.externalUrl ? { externalUrl: snapshot.externalUrl } : {}),
        ...(snapshot.sourcePageUrl ? { sourcePageUrl: snapshot.sourcePageUrl } : {}),
        requester: snapshot.requester,
        ...(snapshot.rightsHolder ? { rightsHolder: snapshot.rightsHolder } : {}),
        ...(snapshot.licenseType ? { licenseType: snapshot.licenseType } : {}),
        ...(snapshot.licenseUrl ? { licenseUrl: snapshot.licenseUrl } : {}),
        ...(snapshot.copyrightNotice ? { copyrightNotice: snapshot.copyrightNotice } : {}),
        ...(snapshot.attribution ? { attribution: snapshot.attribution } : {}),
        startedAt: now,
        updatedAt: now,
        timestamp: now,
        status: 'playing',
        trackSnapshot: snapshot,
      };
      this.updateState({
        history: sanitizeSongRequestHistoryEntries([entry, ...this.state.history]),
      });
      return;
    }

    const updatedHistory = this.state.history.map((entry, idx) => {
      if (idx !== existingIndex) return entry;
      const nextDuration = item.durationSec > 0 ? item.durationSec : entry.durationSec;
      const nextDurationSource = item.durationSource || entry.trackSnapshot.durationSource;
      const snapshotNeedsUpdate =
        (nextDuration > 0 && nextDuration !== entry.trackSnapshot.durationSec) ||
        (nextDurationSource && nextDurationSource !== entry.trackSnapshot.durationSource);
      return {
        ...entry,
        status,
        durationSec: nextDuration,
        trackSnapshot: snapshotNeedsUpdate
          ? {
              ...entry.trackSnapshot,
              ...(nextDuration > 0 ? { durationSec: nextDuration } : {}),
              ...(nextDurationSource ? { durationSource: nextDurationSource } : {}),
            }
          : entry.trackSnapshot,
        updatedAt: now,
        ...(status === 'error' && errorMessage ? { errorMessage } : { errorMessage: undefined }),
      };
    });
    this.updateState({
      history: sanitizeSongRequestHistoryEntries(updatedHistory),
    });
  }

  public destroy() {
    this.activeFailureRecoveryId = 0;
    this.handlingPlaybackFailure = false;
    this.playbackGeneration += 1;
    this.sessionGeneration += 1;
    this.html5PreparingPlaybackGen = -1;
    this.html5PrepareRejection = null;
    this.clearAllPlaybackWatchdogs();
    this.cancelPendingHtml5MetadataWait?.('SongRequestEngine dihancurkan.');
    this.cancelPendingNativeWaiter('SongRequestEngine dihancurkan.');
    if (this.nativeMusicStateHandle) {
      void this.nativeMusicStateHandle.remove().catch(() => {});
      this.nativeMusicStateHandle = null;
    }
    if (this.nativeMusicTransportHandle) {
      void this.nativeMusicTransportHandle.remove().catch(() => {});
      this.nativeMusicTransportHandle = null;
    }
    if (this.busUnsubscribe) {
      this.busUnsubscribe();
      this.busUnsubscribe = null;
    }
    if (this.coordinatorUnsubscribe) {
      this.coordinatorUnsubscribe();
      this.coordinatorUnsubscribe = null;
    }
    if (this.activeLocalObjectUrl) {
      try {
        URL.revokeObjectURL(this.activeLocalObjectUrl);
      } catch {
        // ignore
      }
      this.activeLocalObjectUrl = null;
    }
    this.listeners.clear();
  }

  private updateState(partial: Partial<SongRequestState>) {
    this.state = { ...this.state, ...partial };
    const coordStatus =
      this.state.playbackStatus === 'error'
        ? 'failed'
        : this.state.playbackStatus === 'stopped'
        ? 'idle'
        : this.state.playbackStatus;
    playbackCoordinator.reportChannelState('song_request', {
      status: coordStatus,
      trackId: this.state.currentTrack?.id || null,
      title: this.state.currentTrack?.title || '',
      artist: this.state.currentTrack?.artist || '',
      requester: this.state.currentTrack?.requester,
      provider: this.state.currentTrack?.provider,
      volume: this.state.volume,
      muted: this.state.muted,
      errorMessage: this.state.lastError,
    });
    this.listeners.forEach((listener) => {
      try {
        listener(this.state);
      } catch (err) {
        console.error('SongRequest listener error:', err);
      }
    });
  }
}

export async function hydrateSongRequestHistoryWithGuard(params: {
  readHistory: () => Promise<SongRequestHistoryEntry[]>;
  hydrateHistory: (entries: SongRequestHistoryEntry[]) => SongRequestHistoryEntry[];
  syncReadyRef: { current: boolean };
  lastPersistedJsonRef: { current: string };
}): Promise<{ hydrated: boolean; entries: SongRequestHistoryEntry[]; error?: unknown }> {
  try {
    const savedHistory = await params.readHistory();
    const hydratedEntries = params.hydrateHistory(savedHistory);
    params.lastPersistedJsonRef.current = JSON.stringify(hydratedEntries);
    params.syncReadyRef.current = true;
    return { hydrated: true, entries: hydratedEntries };
  } catch (error) {
    return { hydrated: false, entries: [], error };
  }
}

export function persistSongRequestHistoryIfReady(params: {
  history: SongRequestHistoryEntry[];
  syncReadyRef: { current: boolean };
  lastPersistedJsonRef: { current: string };
  saveHistory: (history: SongRequestHistoryEntry[]) => Promise<void>;
  onError?: (err: unknown) => void;
}): Promise<boolean> | null {
  if (!params.syncReadyRef.current) return null;
  const serialized = JSON.stringify(params.history);
  if (serialized === params.lastPersistedJsonRef.current) return null;
  return params.saveHistory(params.history)
    .then(() => {
      params.lastPersistedJsonRef.current = serialized;
      return true;
    })
    .catch((err) => {
      params.onError?.(err);
      return false;
    });
}

export const songRequestEngine = new SongRequestEngine();
