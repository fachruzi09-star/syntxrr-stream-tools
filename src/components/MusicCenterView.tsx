import React, { useState, useEffect } from 'react';
import {
  SongRequest,
  UnifiedQueueItem,
  LocalAudioTrackMeta,
  AppSettings,
  YouTubeSearchResult,
  SpotifySearchResult,
} from '../types';
import { audioEngine, AudioEngineState } from '../services/localAudioEngine';
import {
  songRequestEngine,
  type SongRequestHistoryEntry,
  type SongRequestItem,
  type SongRequestProvider,
  type SongRequestRequeueResult,
  type SongRequestState,
} from '../services/songRequestEngine';
import { LocalAudioPlayer } from './music/LocalAudioPlayer';
import { YouTubeConnector } from './music/YouTubeConnector';
import { SpotifyConnector } from './music/SpotifyConnector';
import { UnifiedQueueManager } from './music/UnifiedQueueManager';
import { ViewerRequestPortal } from './music/ViewerRequestPortal';
import {
  Disc3,
  FileAudio,
  ListMusic,
  Send,
  Sparkles,
  Play,
  Pause,
  SkipForward,
  SkipBack,
  ExternalLink,
  ShieldCheck,
  AlertTriangle,
  X,
  History,
  Plus,
  Volume2,
  VolumeX,
  Search,
  Loader2,
} from 'lucide-react';

interface MusicCenterViewProps {
  songRequests: SongRequest[];
  nowPlayingSong: SongRequest | null;
  isPlaying: boolean;
  onTogglePlay: () => void;
  onNextTrack: () => void;
  onPrevTrack: () => void;
  onAddSongRequest: (request: Omit<SongRequest, 'id' | 'requestedAt'>) => void;
  onDeleteRequest: (id: string) => void;
  onLoadPresetPack: (packName: string) => void;
  onSetNowPlaying: (song: SongRequest) => void;
  unifiedQueue: UnifiedQueueItem[];
  onUpdateUnifiedQueue: (queue: UnifiedQueueItem[]) => void;
  localTracksMeta: LocalAudioTrackMeta[];
  localFilesMap: Map<string, File>;
  onAddLocalFiles: (files: File[]) => void;
  onRemoveLocalTrack: (id: string) => void;
  onResolveLocalFile?: (trackId: string) => Promise<File | null>;
  settings: AppSettings;
  onNavigateToSettings: () => void;
  onUpdateSpotifyToken: (token: string, expiryMs?: number, refreshToken?: string) => void;
  songRequestState?: SongRequestState;
  onRequeueHistoryItem?: (
    historyEntryId: string
  ) => Promise<SongRequestRequeueResult> | SongRequestRequeueResult;
  musicMuted?: boolean;
  onToggleMusicMute?: () => void;
  musicVolumePercent?: number;
  onMusicVolumeChange?: (percent: number) => void;
}

type ActiveTab = 'local_audio' | 'youtube' | 'spotify' | 'queue' | 'history' | 'viewer_portal';

function formatHistoryProviderLabel(provider: SongRequestProvider): string {
  switch (provider) {
    case 'youtube_music':
      return 'YouTube Music';
    case 'youtube':
      return 'YouTube';
    case 'spotify':
      return 'Spotify';
    case 'backend_catalog':
      return 'Licensed Catalog';
    case 'jamendo':
      return 'Jamendo';
    case 'internet_archive':
      return 'Open CC Archive';
    case 'wikimedia_commons':
      return 'Wikimedia CC';
    case 'audius':
      return 'Audius Open CC';
    case 'local_authorized':
      return 'Local Authorized';
    case 'authorized_stream':
      return 'Authorized Stream';
    default:
      return 'Catalog';
  }
}

function formatHistoryStatusLabel(status: SongRequestHistoryEntry['status']): string {
  switch (status) {
    case 'playing':
      return 'Playing';
    case 'completed':
      return 'Completed';
    case 'skipped':
      return 'Skipped';
    case 'error':
      return 'Error';
    default:
      return status;
  }
}

function formatPlaybackTimestamp(ts: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return '-';
  try {
    return new Date(ts).toLocaleString('id-ID', {
      day: '2-digit',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return new Date(ts).toISOString();
  }
}

export const MusicCenterView: React.FC<MusicCenterViewProps> = ({
  nowPlayingSong,
  isPlaying,
  onTogglePlay,
  onNextTrack,
  onPrevTrack,
  onLoadPresetPack,
  unifiedQueue,
  onUpdateUnifiedQueue,
  localTracksMeta,
  localFilesMap,
  onAddLocalFiles,
  onRemoveLocalTrack,
  onResolveLocalFile,
  settings,
  onNavigateToSettings,
  onUpdateSpotifyToken,
  songRequestState,
  onRequeueHistoryItem,
  musicMuted = false,
  onToggleMusicMute,
  musicVolumePercent = 85,
  onMusicVolumeChange,
}) => {
  const [activeTab, setActiveTab] = useState<ActiveTab>('queue');
  const [audioState, setAudioState] = useState<AudioEngineState>(audioEngine.getState());
  const [notice, setNotice] = useState<{ text: string; tone: 'ok' | 'warn' | 'error' } | null>(null);
  const [catalogQuery, setCatalogQuery] = useState('');
  const [catalogSearching, setCatalogSearching] = useState(false);
  const [catalogResults, setCatalogResults] = useState<SongRequestItem[]>([]);
  const [catalogSearchError, setCatalogSearchError] = useState<string | null>(null);

  useEffect(() => {
    const unsub = audioEngine.subscribe(setAudioState);
    return () => unsub();
  }, []);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), 5000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const handleAddYouTubeResult = (item: YouTubeSearchResult) => {
    const exists = unifiedQueue.some(
      (q) =>
        q.externalUrl === item.videoUrl || q.title.toLowerCase() === item.title.toLowerCase()
    );
    if (exists) {
      setNotice({ text: `"${item.title}" sudah ada di dalam antrean.`, tone: 'warn' });
      return;
    }

    const newQueueItem: UnifiedQueueItem = {
      id: `yt_${item.id}_${Date.now()}`,
      title: item.title,
      artist: item.channelTitle,
      source: 'youtube',
      externalUrl: item.videoUrl,
      thumbnailUrl: item.thumbnailUrl,
      requesterName: 'Stream Host',
      platform: 'YouTube',
      addedAt: Date.now(),
      status: 'approved',
    };

    onUpdateUnifiedQueue([...unifiedQueue, newQueueItem]);
  };

  const handleAddSpotifyResult = (item: SpotifySearchResult) => {
    const exists = unifiedQueue.some(
      (q) =>
        q.externalUrl === item.spotifyUrl || q.title.toLowerCase() === item.title.toLowerCase()
    );
    if (exists) {
      setNotice({ text: `"${item.title}" sudah ada di dalam antrean.`, tone: 'warn' });
      return;
    }

    const newQueueItem: UnifiedQueueItem = {
      id: `sp_${item.id}_${Date.now()}`,
      title: item.title,
      artist: item.artist,
      source: 'spotify',
      externalUrl: item.spotifyUrl,
      thumbnailUrl: item.thumbnailUrl,
      duration: Math.round(item.durationMs / 1000),
      requesterName: 'Stream Host',
      platform: 'Spotify',
      addedAt: Date.now(),
      status: 'approved',
    };

    onUpdateUnifiedQueue([...unifiedQueue, newQueueItem]);
  };

  const handleAddLocalToQueue = (track: LocalAudioTrackMeta) => {
    const exists = unifiedQueue.some(
      (q) => q.localFileKey === track.id || (q.title === track.title && q.source === 'local')
    );
    if (exists) {
      setNotice({ text: `"${track.title}" sudah ada di dalam antrean.`, tone: 'warn' });
      return;
    }

    const newQueueItem: UnifiedQueueItem = {
      id: `local_${track.id}_${Date.now()}`,
      title: track.title,
      artist: track.artist,
      source: 'local',
      duration: track.duration,
      requesterName: 'Local Storage',
      platform: 'Local',
      addedAt: Date.now(),
      status: 'approved',
      localFileKey: track.id,
    };

    onUpdateUnifiedQueue([...unifiedQueue, newQueueItem]);
  };

  const handleViewerSubmit = async (
    request: Omit<UnifiedQueueItem, 'id' | 'addedAt'>
  ): Promise<{ success: boolean; message: string }> => {
    const duplicate = unifiedQueue.some(
      (q) =>
        (request.externalUrl && q.externalUrl === request.externalUrl) ||
        (q.title.toLowerCase() === request.title.toLowerCase() &&
          q.artist.toLowerCase() === request.artist.toLowerCase())
    );

    if (duplicate) {
      return { success: false, message: 'Lagu atau tautan ini sudah ada di antrean siaran.' };
    }

    if (!request.externalUrl) {
      const searchQuery =
        request.artist && request.artist !== 'Unknown Artist' && request.artist !== 'Web Link'
          ? `${request.title} ${request.artist}`
          : request.title;
      const res = await songRequestEngine.handlePlayCommand(request.requesterName, searchQuery, false);
      if (res.success) {
        return {
          success: true,
          message: res.item
            ? `Permintaan "${res.item.title}" (${res.item.artist}) diputar atau ditambahkan ke antrean.`
            : `Permintaan "${request.title}" diproses.`,
        };
      }
      return {
        success: false,
        message:
          res.error ||
          `Tidak ditemukan sumber audio playable untuk "${request.title}". Coba tab Pencarian Katalog atau tambahkan Audio Lokal.`,
      };
    }

    const newItem: UnifiedQueueItem = {
      ...request,
      id: `req_${Date.now()}`,
      addedAt: Date.now(),
    };

    onUpdateUnifiedQueue([...unifiedQueue, newItem]);
    return { success: true, message: `Kartu referensi "${request.title}" ditambahkan ke antrean.` };
  };

  const handlePlayLocalQueueItem = async (item: UnifiedQueueItem) => {
    const trackId = item.localFileKey || item.id.replace('local_', '').split('_')[0];
    let file = localFilesMap.get(trackId);
    if (!file && onResolveLocalFile) {
      file = (await onResolveLocalFile(trackId)) || undefined;
    }

    if (file) {
      if (songRequestState?.currentTrack || songRequestEngine.getState().isPlaying) {
        await songRequestEngine.stop();
      }
      await audioEngine.loadAndPlayFile(item.id, item.title, item.artist, file);
      const updated = unifiedQueue.map((q) => ({
        ...q,
        status: (q.id === item.id
          ? 'playing'
          : q.status === 'playing'
          ? 'approved'
          : q.status) as UnifiedQueueItem['status'],
      }));
      onUpdateUnifiedQueue(updated);
    } else {
      setNotice({
        text: `File lokal untuk "${item.title}" belum tersedia. Pilih ulang file lewat tab Local Audio Engine.`,
        tone: 'error',
      });
    }
  };

  const handleRequeueFromHistory = async (entry: SongRequestHistoryEntry) => {
    const result = onRequeueHistoryItem
      ? await onRequeueHistoryItem(entry.id)
      : songRequestEngine.requeueFromHistory(entry.id, 'Streamer');
    if (!result.success) {
      setNotice({
        text: result.error || `Antrean penuh. Tidak dapat menambahkan "${entry.title}".`,
        tone: 'error',
      });
      return;
    }
    setNotice({
      text: `"${result.item?.title || entry.title}" ditambahkan ke antrean (#${result.queuePosition ?? '-'}).`,
      tone: 'ok',
    });
  };

  const activeQueuePlaying = unifiedQueue.find((q) => q.status === 'playing');
  const isSongRequestActive = Boolean(songRequestState?.currentTrack);
  const displayTitle = isSongRequestActive
    ? songRequestState!.currentTrack!.title
    : audioState.currentTrackId
    ? audioState.title
    : activeQueuePlaying?.title || nowPlayingSong?.title || 'Tidak Ada Lagu Aktif';
  const displayArtist = isSongRequestActive
    ? songRequestState!.currentTrack!.artist
    : audioState.currentTrackId
    ? audioState.artist
    : activeQueuePlaying?.artist || nowPlayingSong?.artist || 'Pilih lagu dari antrean atau perangkat';
  const displayThumb =
    (isSongRequestActive ? songRequestState?.currentTrack?.thumbnailUrl : undefined) ||
    activeQueuePlaying?.thumbnailUrl;
  const isLocalEngineActive = Boolean(audioState.currentTrackId) && !isSongRequestActive;
  const isPlayingNow = isSongRequestActive
    ? !!songRequestState?.isPlaying
    : audioState.isPlaying || isPlaying;

  const pendingCount = unifiedQueue.filter((q) => q.status === 'pending').length;
  const srHistory = songRequestState?.history || [];
  const providerStatuses = songRequestEngine.getProviderStatuses();
  const srStatus = songRequestState?.playbackStatus;
  const nextQueuedItem = songRequestState?.queue[0] || unifiedQueue.find((q) => q.status === 'approved' || q.status === 'pending');

  const handleCatalogSearch = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = catalogQuery.trim();
    if (trimmed.length < 2) return;
    setCatalogSearching(true);
    setCatalogSearchError(null);
    try {
      const res = await songRequestEngine.searchCatalogTracks(trimmed, 'Streamer');
      setCatalogResults(res.items);
      if (res.error) setCatalogSearchError(res.error);
    } catch (err) {
      setCatalogSearchError(err instanceof Error ? err.message : 'Gagal mencari katalog musik.');
    } finally {
      setCatalogSearching(false);
    }
  };

  return (
    <div className="space-y-3.5 pb-2">
      {/* Compact Top Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-[var(--app-border)]">
        <div className="flex items-center gap-2 min-w-0">
          <Disc3 className="w-5 h-5 text-[var(--app-accent-text)] shrink-0" />
          <h1 className="font-display text-lg sm:text-xl font-bold text-[var(--app-text)] tracking-tight truncate">
            Music Center
          </h1>
        </div>

        <div className="flex flex-wrap items-center gap-1.5 text-[10px] font-mono-num">
          {providerStatuses
            .filter((p) => p.enabled || p.id === 'backend_catalog' || p.id === 'jamendo')
            .map((p) => (
              <span
                key={p.id}
                title={p.statusText}
                className={`px-2 py-0.5 rounded-md border font-semibold inline-flex items-center gap-1 ${
                  p.configured && p.supportsPlayableAudio
                    ? 'bg-emerald-950/50 border-emerald-700/60 text-emerald-200'
                    : p.configured
                    ? 'bg-amber-950/50 border-amber-700/60 text-amber-200'
                    : 'bg-[var(--app-surface-muted)] border-[var(--app-border)] text-[var(--app-text-muted)]'
                }`}
              >
                {p.supportsPlayableAudio && p.configured && <ShieldCheck className="w-3 h-3" />}
                <span>
                  {p.id === 'backend_catalog'
                    ? 'Backend'
                    : p.id === 'internet_archive'
                    ? 'Open CC'
                    : p.id === 'wikimedia_commons'
                    ? 'Wikimedia CC'
                    : p.id === 'audius'
                    ? 'Audius CC'
                    : p.id === 'local_authorized'
                    ? 'Local'
                    : p.id === 'youtube_music'
                    ? 'YT Discovery'
                    : p.name}
                </span>
              </span>
            ))}
        </div>
      </div>

      {notice && (
        <div
          role="status"
          className="anim-pop-in flex items-center justify-between gap-3 px-3.5 py-2.5 rounded-xl border text-xs"
          style={
            notice.tone === 'error'
              ? {
                  backgroundColor: 'var(--app-error-soft)',
                  borderColor: 'color-mix(in srgb, var(--app-error) 45%, transparent)',
                  color: 'var(--app-text)',
                }
              : notice.tone === 'ok'
              ? {
                  backgroundColor: 'var(--app-ok-soft)',
                  borderColor: 'color-mix(in srgb, var(--app-ok) 45%, transparent)',
                  color: 'var(--app-text)',
                }
              : {
                  backgroundColor: 'var(--app-warn-soft)',
                  borderColor: 'color-mix(in srgb, var(--app-warn) 45%, transparent)',
                  color: 'var(--app-text)',
                }
          }
        >
          <div className="flex items-start gap-2">
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-[var(--app-accent-text)]" />
            <span>{notice.text}</span>
          </div>
          <button
            type="button"
            onClick={() => setNotice(null)}
            className="btn-press min-w-[44px] min-h-[44px] -my-2 -mr-2 flex items-center justify-center rounded-xl hover:bg-[var(--app-surface-hover)] shrink-0"
            aria-label="Tutup pemberitahuan"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Compact Horizontal Now Playing Deck */}
      <section className="p-3.5 sm:p-4 rounded-2xl bg-[var(--app-surface)] border border-[var(--app-border-strong)] space-y-3">
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0 flex-1">
            <div className="relative w-14 h-14 sm:w-16 sm:h-16 rounded-xl bg-[var(--app-surface-muted)] border border-[var(--app-accent-border)] flex items-center justify-center shrink-0 overflow-hidden">
              {displayThumb ? (
                <img
                  src={displayThumb}
                  alt={displayTitle}
                  className="w-full h-full object-cover"
                  referrerPolicy="no-referrer"
                />
              ) : (
                <Disc3
                  className={`w-8 h-8 text-[var(--app-accent-text)] ${
                    isPlayingNow ? 'animate-spin motion-reduce:animate-none' : ''
                  }`}
                  style={{ animationDuration: '8s' }}
                />
              )}
            </div>

            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5 text-[10px] font-mono-num text-[var(--app-accent-text)] uppercase font-bold">
                <span
                  className="w-1.5 h-1.5 rounded-full shrink-0"
                  style={{
                    backgroundColor: isPlayingNow ? 'var(--app-accent)' : 'var(--app-border-strong)',
                  }}
                />
                <span className="truncate">
                  {isSongRequestActive
                    ? `Song Request (${songRequestState?.playbackStatus || 'idle'})${
                        songRequestState?.currentTrack?.platform
                          ? ` · ${songRequestState.currentTrack.platform}`
                          : ''
                      }`
                    : isLocalEngineActive
                    ? 'Local Audio'
                    : activeQueuePlaying?.platform || activeQueuePlaying?.source?.toUpperCase() || 'Standby'}
                </span>
                <span className="text-[var(--app-border-strong)]">·</span>
                <span className="text-[var(--app-text-muted)]">{unifiedQueue.length} Antrean</span>
              </div>
              <h2 className="font-display text-sm sm:text-base font-bold text-[var(--app-text)] truncate mt-0.5">
                {displayTitle}
              </h2>
              <div className="flex items-center gap-2 text-xs text-[var(--app-text-secondary)] truncate">
                <span className="truncate">{displayArtist}</span>
                {(isSongRequestActive ? songRequestState?.currentTrack?.requester : activeQueuePlaying?.requesterName) && (
                  <span className="text-[11px] text-[var(--app-text-muted)] shrink-0">
                    · @{isSongRequestActive ? songRequestState?.currentTrack?.requester : activeQueuePlaying?.requesterName}
                  </span>
                )}
                {isSongRequestActive && songRequestState?.currentTrack?.licenseType && (
                  <span className="text-[10px] px-1.5 py-0.5 rounded bg-[var(--app-surface-muted)] border border-[var(--app-border)] text-[var(--app-text-muted)] shrink-0">
                    {songRequestState.currentTrack.licenseType}
                  </span>
                )}
                {((isSongRequestActive && songRequestState?.currentTrack?.externalUrl) ||
                  activeQueuePlaying?.externalUrl) && (
                  <button
                    type="button"
                    onClick={() => {
                      const targetUrl =
                        (isSongRequestActive ? songRequestState?.currentTrack?.externalUrl : undefined) ||
                        activeQueuePlaying?.externalUrl;
                      if (targetUrl) {
                        window.open(targetUrl, '_blank', 'noopener,noreferrer');
                      }
                    }}
                    className="text-[11px] text-[var(--app-accent-text)] hover:underline inline-flex items-center gap-1 shrink-0"
                  >
                    <ExternalLink className="w-3 h-3" />{' '}
                    {songRequestState?.currentTrack?.provider === 'youtube_music' ||
                    activeQueuePlaying?.platform === 'YouTube Music'
                      ? 'YouTube Music'
                      : 'Tautan'}
                  </button>
                )}
              </div>
              {nextQueuedItem && (
                <p className="text-[11px] text-[var(--app-text-muted)] truncate mt-0.5">
                  Berikutnya: {nextQueuedItem.title}
                  {nextQueuedItem.artist ? ` — ${nextQueuedItem.artist}` : ''}
                </p>
              )}
              {isSongRequestActive && songRequestState?.lastError && (
                <p className="text-[11px] text-amber-300/90 truncate mt-1">
                  {songRequestState.lastError}
                </p>
              )}
            </div>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={onPrevTrack}
              className="btn-press min-h-[44px] min-w-[44px] flex items-center justify-center rounded-xl bg-[var(--app-surface-muted)] border border-[var(--app-border)] text-[var(--app-text-secondary)] hover:text-[var(--app-text)]"
              aria-label="Lagu sebelumnya"
            >
              <SkipBack className="w-4 h-4" />
            </button>

            <button
              type="button"
              onClick={() => {
                if (isSongRequestActive) {
                  onTogglePlay();
                } else if (isLocalEngineActive) {
                  audioEngine.togglePlay();
                } else {
                  onTogglePlay();
                }
              }}
              className="btn-press min-h-[44px] min-w-[44px] rounded-xl bg-[var(--app-accent)] hover:bg-[var(--app-accent-hover)] text-[var(--app-accent-ink)] flex items-center justify-center"
              aria-label={isPlayingNow ? 'Jeda musik' : 'Putar musik'}
            >
              {isPlayingNow ? <Pause className="w-4 h-4" /> : <Play className="w-4 h-4 ml-0.5" />}
            </button>

            <button
              type="button"
              onClick={onNextTrack}
              className="btn-press min-h-[44px] min-w-[44px] flex items-center justify-center rounded-xl bg-[var(--app-surface-muted)] border border-[var(--app-border)] text-[var(--app-text-secondary)] hover:text-[var(--app-text)]"
              aria-label="Lagu berikutnya"
            >
              <SkipForward className="w-4 h-4" />
            </button>

            {onToggleMusicMute && (
              <button
                type="button"
                onClick={onToggleMusicMute}
                className={`btn-press min-h-[44px] min-w-[44px] flex items-center justify-center rounded-xl border ${
                  musicMuted
                    ? 'bg-rose-950/60 border-rose-700 text-rose-200'
                    : 'bg-[var(--app-surface-muted)] border-[var(--app-border)] text-[var(--app-text-secondary)] hover:text-[var(--app-text)]'
                }`}
                aria-label={musicMuted ? 'Unmute musik' : 'Mute musik'}
                title={musicMuted ? 'Unmute musik' : 'Mute musik'}
              >
                {musicMuted ? <VolumeX className="w-4 h-4" /> : <Volume2 className="w-4 h-4" />}
              </button>
            )}
          </div>
        </div>

        {/* Synchronized Music Master Volume Slider */}
        {onMusicVolumeChange && (
          <div className="flex items-center gap-3 pt-1">
            <span className="text-[11px] font-semibold text-[var(--app-text-secondary)] shrink-0">
              Volume Musik
            </span>
            <input
              type="range"
              min={0}
              max={100}
              value={Math.max(0, Math.min(100, Math.round(musicVolumePercent)))}
              onChange={(e) => onMusicVolumeChange(Number(e.target.value))}
              className="flex-1 h-1.5 rounded-lg cursor-pointer accent-[var(--app-accent)]"
              aria-label="Volume Musik Utama"
            />
            <span className="text-[11px] font-mono-num font-bold text-[var(--app-accent-text)] w-10 text-right shrink-0">
              {musicMuted ? 'Mute' : `${Math.round(musicVolumePercent)}%`}
            </span>
          </div>
        )}

        {(songRequestState?.lastError ||
          srStatus === 'searching' ||
          srStatus === 'preparing' ||
          srStatus === 'buffering' ||
          srStatus === 'waiting_for_source') && (
          <div
            className={`px-3 py-2 rounded-xl border text-xs ${
              songRequestState?.lastError
                ? 'bg-rose-950/45 border-rose-700/60 text-rose-200'
                : 'bg-[var(--app-accent-soft)] border-[var(--app-accent-border)] text-[var(--app-accent-text)]'
            }`}
          >
            {songRequestState?.lastError ||
              (srStatus === 'searching'
                ? 'Mencari lagu di katalog musik terotorisasi...'
                : srStatus === 'buffering'
                ? 'Buffering audio stream...'
                : srStatus === 'waiting_for_source'
                ? 'Menunggu sumber audio yang dapat diputar...'
                : 'Memuat dan menyiapkan pemutaran lagu...')}
          </div>
        )}

        {/* Preset Packs Inline Row */}
        <div className="pt-2.5 border-t border-[var(--app-border)] flex flex-wrap items-center justify-between gap-2">
          <span className="text-[11px] font-semibold text-[var(--app-text-muted)] inline-flex items-center gap-1">
            <Sparkles className="w-3 h-3 text-[var(--app-accent-text)]" />
            <span>Paket Musik:</span>
          </span>
          <div className="flex flex-wrap gap-1.5">
            <button
              type="button"
              onClick={() => onLoadPresetPack('synthwave')}
              className="btn-press min-h-[36px] px-2.5 rounded-lg bg-[var(--app-surface-muted)] hover:bg-[var(--app-surface-hover)] border border-[var(--app-border)] hover:border-[var(--app-accent-border)] text-[11px] font-semibold text-[var(--app-text)]"
            >
              Synthwave
            </button>
            <button
              type="button"
              onClick={() => onLoadPresetPack('lofi')}
              className="btn-press min-h-[36px] px-2.5 rounded-lg bg-[var(--app-surface-muted)] hover:bg-[var(--app-surface-hover)] border border-[var(--app-border)] hover:border-[var(--app-accent-border)] text-[11px] font-semibold text-[var(--app-text)]"
            >
              Lo-Fi
            </button>
            <button
              type="button"
              onClick={() => onLoadPresetPack('gaming')}
              className="btn-press min-h-[36px] px-2.5 rounded-lg bg-[var(--app-surface-muted)] hover:bg-[var(--app-surface-hover)] border border-[var(--app-border)] hover:border-[var(--app-accent-border)] text-[11px] font-semibold text-[var(--app-text)]"
            >
              Esports
            </button>
          </div>
        </div>
      </section>

      {/* 6-Tab Segmented Navigation */}
      <div className="flex overflow-x-auto gap-1 p-1 bg-[var(--app-surface)] rounded-xl border border-[var(--app-border)] no-scrollbar">
        <button
          type="button"
          onClick={() => setActiveTab('queue')}
          className={`btn-press min-h-[44px] px-3.5 rounded-[9px] text-xs font-bold whitespace-nowrap inline-flex items-center gap-1.5 shrink-0 ${
            activeTab === 'queue'
              ? 'bg-[var(--app-accent)] text-[var(--app-accent-ink)]'
              : 'text-[var(--app-text-secondary)] hover:text-[var(--app-text)]'
          }`}
        >
          <ListMusic className="w-3.5 h-3.5 shrink-0" />
          <span>Queue</span>
          {pendingCount > 0 && (
            <span className="px-1.5 py-0.5 rounded-md bg-black/25 text-[10px] font-mono-num font-bold">
              {pendingCount}
            </span>
          )}
        </button>

        <button
          type="button"
          onClick={() => setActiveTab('history')}
          className={`btn-press min-h-[44px] px-3.5 rounded-[9px] text-xs font-bold whitespace-nowrap inline-flex items-center gap-1.5 shrink-0 ${
            activeTab === 'history'
              ? 'bg-[var(--app-accent)] text-[var(--app-accent-ink)]'
              : 'text-[var(--app-text-secondary)] hover:text-[var(--app-text)]'
          }`}
        >
          <History className="w-3.5 h-3.5 shrink-0" />
          <span>History</span>
          {srHistory.length > 0 && (
            <span className="px-1.5 py-0.5 rounded-md bg-black/25 text-[10px] font-mono-num font-bold">
              {srHistory.length}
            </span>
          )}
        </button>

        <button
          type="button"
          onClick={() => setActiveTab('local_audio')}
          className={`btn-press min-h-[44px] px-3.5 rounded-[9px] text-xs font-bold whitespace-nowrap inline-flex items-center gap-1.5 shrink-0 ${
            activeTab === 'local_audio'
              ? 'bg-[var(--app-accent)] text-[var(--app-accent-ink)]'
              : 'text-[var(--app-text-secondary)] hover:text-[var(--app-text)]'
          }`}
        >
          <FileAudio className="w-3.5 h-3.5 shrink-0" />
          <span>Local ({localTracksMeta.length})</span>
        </button>

        <button
          type="button"
          onClick={() => setActiveTab('youtube')}
          className={`btn-press min-h-[44px] px-3.5 rounded-[9px] text-xs font-bold whitespace-nowrap inline-flex items-center gap-1.5 shrink-0 ${
            activeTab === 'youtube'
              ? 'bg-[var(--app-accent)] text-[var(--app-accent-ink)]'
              : 'text-[var(--app-text-secondary)] hover:text-[var(--app-text)]'
          }`}
        >
          <span className="px-1 py-0.5 rounded bg-rose-600 text-white font-black text-[9px]">YT</span>
          <span>YouTube</span>
        </button>

        <button
          type="button"
          onClick={() => setActiveTab('spotify')}
          className={`btn-press min-h-[44px] px-3.5 rounded-[9px] text-xs font-bold whitespace-nowrap inline-flex items-center gap-1.5 shrink-0 ${
            activeTab === 'spotify'
              ? 'bg-[var(--app-accent)] text-[var(--app-accent-ink)]'
              : 'text-[var(--app-text-secondary)] hover:text-[var(--app-text)]'
          }`}
        >
          <span className="px-1 py-0.5 rounded bg-emerald-600 text-white font-black text-[9px]">
            SP
          </span>
          <span>Spotify</span>
        </button>

        <button
          type="button"
          onClick={() => setActiveTab('viewer_portal')}
          className={`btn-press min-h-[44px] px-3.5 rounded-[9px] text-xs font-bold whitespace-nowrap inline-flex items-center gap-1.5 shrink-0 ${
            activeTab === 'viewer_portal'
              ? 'bg-[var(--app-accent)] text-[var(--app-accent-ink)]'
              : 'text-[var(--app-text-secondary)] hover:text-[var(--app-text)]'
          }`}
        >
          <Send className="w-3.5 h-3.5 shrink-0" />
          <span>Request</span>
        </button>
      </div>

      {/* Tab Panels */}
      <div key={activeTab} className="anim-tab-panel">
        {activeTab === 'queue' && (
          <UnifiedQueueManager
            queue={unifiedQueue}
            onUpdateQueue={onUpdateUnifiedQueue}
            onPlayLocalItem={handlePlayLocalQueueItem}
            currentlyPlayingId={audioState.currentTrackId || activeQueuePlaying?.id}
          />
        )}

        {activeTab === 'history' && (
          <section className="p-3.5 sm:p-4 rounded-2xl bg-[var(--app-surface)] border border-[var(--app-border)] space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-[var(--app-border)]">
              <div>
                <h3 className="font-display text-sm font-bold text-[var(--app-text)]">
                  Riwayat Song Request
                </h3>
                <p className="text-[11px] text-[var(--app-text-secondary)]">
                  Menampilkan hingga 100 sesi pemutaran terakhir. Tambahkan kembali ke bagian belakang antrean tanpa memutus lagu aktif.
                </p>
              </div>
              <span className="px-2.5 py-1 rounded-lg bg-[var(--app-surface-muted)] border border-[var(--app-border)] text-[11px] font-mono-num text-[var(--app-text-secondary)]">
                {srHistory.length} / 100 Sesi
              </span>
            </div>

            {srHistory.length === 0 ? (
              <div className="py-10 text-center space-y-1.5">
                <History className="w-8 h-8 mx-auto text-[var(--app-text-muted)]" />
                <p className="text-sm font-semibold text-[var(--app-text)]">
                  Belum ada riwayat pemutaran Song Request
                </p>
                <p className="text-xs text-[var(--app-text-secondary)]">
                  Entri riwayat tercatat otomatis saat lagu Song Request mulai diputar.
                </p>
              </div>
            ) : (
              <div className="space-y-2.5">
                {srHistory.map((entry) => (
                  <div
                    key={entry.id}
                    className="p-3 rounded-xl bg-[var(--app-surface-muted)] border border-[var(--app-border)] flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                  >
                    <div className="flex items-start gap-3 min-w-0 flex-1">
                      <div className="w-12 h-12 rounded-lg bg-[var(--app-surface)] border border-[var(--app-border)] flex items-center justify-center shrink-0 overflow-hidden">
                        {entry.thumbnailUrl ? (
                          <img
                            src={entry.thumbnailUrl}
                            alt={entry.title}
                            className="w-full h-full object-cover"
                            referrerPolicy="no-referrer"
                          />
                        ) : (
                          <Disc3 className="w-5 h-5 text-[var(--app-accent-text)]" />
                        )}
                      </div>

                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-semibold text-sm text-[var(--app-text)] truncate max-w-full">
                            {entry.title}
                          </span>
                          <span className="px-1.5 py-0.5 rounded bg-[var(--app-surface)] border border-[var(--app-border)] text-[10px] font-semibold text-[var(--app-text-secondary)]">
                            {formatHistoryProviderLabel(entry.provider)}
                          </span>
                          <span
                            className={`px-1.5 py-0.5 rounded text-[10px] font-bold uppercase ${
                              entry.status === 'error'
                                ? 'bg-rose-950/60 border border-rose-700/60 text-rose-200'
                                : entry.status === 'skipped'
                                ? 'bg-amber-950/60 border border-amber-700/60 text-amber-200'
                                : entry.status === 'playing'
                                ? 'bg-sky-950/60 border border-sky-700/60 text-sky-200'
                                : 'bg-emerald-950/60 border border-emerald-700/60 text-emerald-200'
                            }`}
                          >
                            {formatHistoryStatusLabel(entry.status)}
                          </span>
                        </div>

                        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-[var(--app-text-secondary)]">
                          <span className="truncate">{entry.artist}</span>
                          {entry.album && (
                            <>
                              <span className="text-[var(--app-border-strong)]">·</span>
                              <span className="truncate">{entry.album}</span>
                            </>
                          )}
                          <span className="text-[var(--app-border-strong)]">·</span>
                          <span>@{entry.requester}</span>
                          {entry.licenseType && (
                            <>
                              <span className="text-[var(--app-border-strong)]">·</span>
                              <span className="truncate">{entry.licenseType}</span>
                            </>
                          )}
                          <span className="text-[var(--app-border-strong)]">·</span>
                          <span className="font-mono-num text-[11px]">
                            {formatPlaybackTimestamp(entry.startedAt || entry.timestamp)}
                          </span>
                        </div>

                        {(entry.attribution || entry.copyrightNotice) && (
                          <p className="text-[11px] text-[var(--app-text-muted)] truncate">
                            {entry.attribution || entry.copyrightNotice}
                          </p>
                        )}

                        {entry.errorMessage && (
                          <p className="text-[11px] text-rose-300">{entry.errorMessage}</p>
                        )}
                      </div>
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                      {(entry.sourcePageUrl || entry.externalUrl) && (
                        <a
                          href={entry.sourcePageUrl || entry.externalUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="btn-press min-h-[40px] px-2.5 rounded-xl bg-[var(--app-surface)] border border-[var(--app-border)] text-xs font-semibold text-[var(--app-text-secondary)] hover:text-[var(--app-text)] inline-flex items-center gap-1"
                        >
                          <ExternalLink className="w-3.5 h-3.5" />
                          <span>Referensi</span>
                        </a>
                      )}
                      {entry.licenseUrl && (
                        <a
                          href={entry.licenseUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="btn-press min-h-[40px] px-2.5 rounded-xl bg-[var(--app-surface)] border border-[var(--app-border)] text-xs font-semibold text-[var(--app-text-secondary)] hover:text-[var(--app-text)] inline-flex items-center gap-1"
                        >
                          <ExternalLink className="w-3.5 h-3.5" />
                          <span>Lisensi</span>
                        </a>
                      )}
                      <button
                        type="button"
                        onClick={() => void handleRequeueFromHistory(entry)}
                        className="btn-press min-h-[40px] px-3 rounded-xl bg-[var(--app-accent)] hover:bg-[var(--app-accent-hover)] text-[var(--app-accent-ink)] text-xs font-bold inline-flex items-center gap-1.5"
                      >
                        <Plus className="w-3.5 h-3.5" />
                        <span>Tambah ke antrean</span>
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>
        )}

        {activeTab === 'local_audio' && (
          <LocalAudioPlayer
            localTracksMeta={localTracksMeta}
            localFilesMap={localFilesMap}
            onAddLocalFiles={onAddLocalFiles}
            onRemoveTrack={onRemoveLocalTrack}
            onAddTrackToQueue={handleAddLocalToQueue}
            onResolveLocalFile={onResolveLocalFile}
          />
        )}

        {activeTab === 'youtube' && (
          <YouTubeConnector
            apiKey={settings.youtubeApiKey}
            onAddToQueue={handleAddYouTubeResult}
            onNavigateToSettings={onNavigateToSettings}
          />
        )}

        {activeTab === 'spotify' && (
          <SpotifyConnector
            clientId={settings.spotifyClientId}
            accessToken={settings.spotifyAccessToken}
            refreshToken={settings.spotifyRefreshToken}
            tokenExpiry={settings.spotifyTokenExpiry}
            onUpdateSpotifyToken={onUpdateSpotifyToken}
            onAddToQueue={handleAddSpotifyResult}
            onNavigateToSettings={onNavigateToSettings}
          />
        )}

        {activeTab === 'viewer_portal' && (
          <div className="space-y-3.5">
            <section className="p-3.5 sm:p-4 rounded-2xl bg-[var(--app-surface)] border border-[var(--app-border)] space-y-3">
              <div>
                <h3 className="font-display text-sm font-bold text-[var(--app-text)]">
                  Pencarian Katalog Musik Multi-Provider
                </h3>
                <p className="text-[11px] text-[var(--app-text-secondary)]">
                  Pemutaran LIVE otomatis hanya menerima audio full-length berizin (Audio Lokal, Audius Open CC, Open CC Archive, Wikimedia Commons CC, Jamendo komersial, dan Backend Resmi). Hasil YouTube dan Spotify ditampilkan sebagai metadata/referensi saja dan tidak dimasukkan ke antrean playback.
                </p>
              </div>
              <form onSubmit={(e) => void handleCatalogSearch(e)} className="flex gap-2">
                <input
                  type="text"
                  value={catalogQuery}
                  onChange={(e) => setCatalogQuery(e.target.value)}
                  placeholder="Cari judul lagu atau artis (min 2 huruf)..."
                  className="flex-1 min-h-[42px] px-3 rounded-xl bg-[var(--app-surface-muted)] border border-[var(--app-border)] text-xs text-[var(--app-text)] focus:outline-none focus:border-[var(--app-accent)]"
                />
                <button
                  type="submit"
                  disabled={catalogSearching || catalogQuery.trim().length < 2}
                  className="btn-press min-h-[42px] px-4 rounded-xl bg-[var(--app-accent)] hover:bg-[var(--app-accent-hover)] disabled:opacity-50 text-[var(--app-accent-ink)] text-xs font-bold inline-flex items-center gap-1.5"
                >
                  {catalogSearching ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Search className="w-3.5 h-3.5" />}
                  <span>Cari</span>
                </button>
              </form>
              {catalogSearchError && (
                <p className="text-xs text-amber-300 bg-amber-950/35 border border-amber-700/40 rounded-xl px-3 py-2">
                  {catalogSearchError}
                </p>
              )}
              {catalogResults.length > 0 && (
                <div className="space-y-2 max-h-72 overflow-y-auto pr-1">
                  {catalogResults.map((track) => (
                    <div
                      key={track.id}
                      className="p-2.5 rounded-xl bg-[var(--app-surface-muted)] border border-[var(--app-border)] flex items-center justify-between gap-2.5"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="text-xs font-bold text-[var(--app-text)] truncate">
                            {track.title}
                          </span>
                          <span className="px-1.5 py-0.5 rounded bg-[var(--app-surface)] border border-[var(--app-border)] text-[10px] font-semibold text-[var(--app-text-secondary)] shrink-0">
                            {formatHistoryProviderLabel(track.provider)}
                          </span>
                        </div>
                        <p className="text-[11px] text-[var(--app-text-muted)] truncate">
                          {track.artist}
                          {track.licenseType ? ` · ${track.licenseType}` : ''}
                          {track.playable
                            ? ' · Full-Length Playable'
                            : track.canonicalStatus === 'requires_rights_review'
                            ? ' · Perlu Tinjauan Hak Siar'
                            : track.canonicalStatus === 'rejected_by_policy'
                            ? track.rejectionCategory === 'duration_too_short'
                              ? ' · Ditolak Durasi (<45d)'
                              : ' · Ditolak Lisensi'
                            : track.canonicalStatus === 'unavailable'
                            ? ' · Stream Tidak Tersedia'
                            : track.canonicalStatus === 'pending_authorization'
                            ? ' · Perlu Otorisasi'
                            : ' · Metadata Only'}
                        </p>
                        {!track.playable && track.unavailabilityReason && (
                          <p className="text-[10px] text-amber-300/90 mt-0.5 line-clamp-2">
                            {track.unavailabilityReason}
                          </p>
                        )}
                        {(track.attribution || track.licenseUrl || track.sourcePageUrl || track.externalUrl) && (
                          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[10px] text-[var(--app-text-muted)] mt-0.5">
                            {track.attribution && <span className="truncate max-w-full">{track.attribution}</span>}
                            {(track.sourcePageUrl || track.externalUrl) && (
                              <a
                                href={track.sourcePageUrl || track.externalUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="underline hover:text-[var(--app-text)] shrink-0"
                              >
                                Sumber
                              </a>
                            )}
                            {track.licenseUrl && (
                              <a
                                href={track.licenseUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="underline hover:text-[var(--app-text)] shrink-0"
                              >
                                Lisensi
                              </a>
                            )}
                          </div>
                        )}
                      </div>
                      <button
                        type="button"
                        disabled={!track.playable}
                        onClick={() => {
                          void songRequestEngine.enqueueAndPlayItem(track).then((ok) => {
                            if (ok) {
                              setNotice({ text: `"${track.title}" ditambahkan ke pemutar.`, tone: 'ok' });
                            } else {
                              setNotice({
                                text:
                                  songRequestEngine.getState().lastError ||
                                  `Gagal memutar atau menambahkan "${track.title}" ke antrean.`,
                                tone: 'error',
                              });
                            }
                          });
                        }}
                        className="btn-press min-h-[38px] px-3 rounded-xl bg-[var(--app-accent)] hover:bg-[var(--app-accent-hover)] disabled:bg-[var(--app-surface)] disabled:text-[var(--app-text-muted)] text-[var(--app-accent-ink)] text-[11px] font-bold shrink-0"
                      >
                        {track.playable
                          ? 'Putar / Antre'
                          : track.canonicalStatus === 'rejected_by_policy'
                          ? 'Ditolak'
                          : track.canonicalStatus === 'unavailable'
                          ? 'Tak Tersedia'
                          : 'Metadata'}
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </section>
            <ViewerRequestPortal queue={unifiedQueue} onSubmitRequest={handleViewerSubmit} />
          </div>
        )}
      </div>
    </div>
  );
};
