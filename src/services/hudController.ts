/**
 * hudController.ts
 *
 * Penerjemah state aplikasi (single source of truth) menjadi model panel Floating HUD
 * yang digambar oleh overlay native. Modul ini murni: tidak menyimpan state, tidak
 * memutar audio, tidak memalsukan data. Semua nilai berasal dari App.tsx.
 */

import type {
  HudButtonModel,
  HudChatTab,
  HudGridModel,
  HudMetricItem,
  HudPanelId,
  HudRowModel,
  HudSectionModel,
  HudSliderModel,
  HudStateModel,
  HudStatusTone,
} from './nativeCompanionBridge';
import type {
  ModeASessionMode,
  ModeBAudioSource,
  OperatingMode,
  TikTokConnectionMethod,
  TikTokConnectionState,
  TikTokRoomStatus,
} from '../types';

/** Batas buffer event di memori agar HUD ringan. */
export const HUD_EVENT_BUFFER_LIMIT = 60;

/** Event yang lebih tua dari ini tidak dianggap sebagai sumber yang aktif. */
const SOURCE_FRESH_MS = 120_000;

export interface HudChatEntry {
  id: string;
  type: string;
  username: string;
  detail: string;
  timestamp: number;
  isSimulation?: boolean;
}

export interface HudSoundEntry {
  id: string;
  name: string;
  icon?: string;
  isFavorite?: boolean;
  isQuickSlot?: boolean;
}

export interface HudQueueEntry {
  id: string;
  title: string;
  artist?: string;
}

export interface HudOverviewOptions {
  operatingMode: OperatingMode;
  // Mode A state
  modeASessionMode?: ModeASessionMode;
  connectionState?: TikTokConnectionState;
  connectionMethod?: TikTokConnectionMethod;
  roomStatus?: TikTokRoomStatus;
  tiktokUsername?: string;
  viewerCount?: number;
  totalLikeCount?: number;
  events?: HudChatEntry[];
  unreadCount?: number;
  tiktokErrorMessage?: string | null;
  // Mode B state
  modeBStatus?: string;
  modeBMessage?: string;
  modeBBitrateKbps?: number;
  modeBOutputFps?: number;
  modeBOutputWidth?: number;
  modeBOutputHeight?: number;
  modeBActiveRoute?: ModeBAudioSource | string;
  modeBAudioFallbackActive?: boolean;
  modeBMicMuted?: boolean;
  modeBMicGain?: number;
  modeBMicControlSupported?: boolean;
  // Shared Music & Audio state
  nowPlaying?: { title: string; artist?: string; requester?: string } | null;
  musicIsPlaying?: boolean;
  musicMuted?: boolean;
  musicVolumePercent?: number;
  sfxVolumePercent?: number;
  ttsVolumePercent?: number;
  queueCount?: number;
  musicErrorMessage?: string | null;
  enabledPanels?: HudPanelId[];
}

const TAB_DEFS: { id: HudChatTab; label: string }[] = [
  { id: 'chat', label: 'Chat' },
  { id: 'gift', label: 'Gift' },
  { id: 'like', label: 'Like' },
  { id: 'follow', label: 'Follow' },
];

function formatClock(timestamp: number): string {
  const date = new Date(timestamp);
  const hh = `${date.getHours()}`.padStart(2, '0');
  const mm = `${date.getMinutes()}`.padStart(2, '0');
  return `${hh}:${mm}`;
}

function status(text: string, tone: HudStatusTone): { text: string; tone: HudStatusTone } {
  return { text, tone };
}

function clampPercent(value: number, fallback: number, max = 100): number {
  return Math.max(0, Math.min(max, Math.round(Number.isFinite(value) ? value : fallback)));
}

function formatModeBAudioRouteLabel(route?: string): string {
  if (route === 'internal') return 'Internal Saja';
  if (route === 'microphone') return 'Mikrofon Saja';
  return 'Mix (Mic + Internal)';
}

/** Event yang relevan untuk tab aktif, terbaru lebih dulu, identitas unik. */
export function filterHudEvents(events: HudChatEntry[], tab: HudChatTab): HudChatEntry[] {
  const seen = new Set<string>();
  const result: HudChatEntry[] = [];

  for (const event of events) {
    if (event.type !== tab) continue;
    if (seen.has(event.id)) continue;
    seen.add(event.id);
    result.push(event);
    if (result.length >= HUD_EVENT_BUFFER_LIMIT) break;
  }

  return result.sort((a, b) => b.timestamp - a.timestamp);
}

/**
 * Status sumber event dilaporkan apa adanya:
 * - belum ada event sama sekali -> belum terhubung
 * - event terakhir adalah simulasi lokal -> sumber simulasi
 * - event asli masih segar -> terhubung
 */
export function hudEventSourceStatus(
  events: HudChatEntry[],
  connectionState?: TikTokConnectionState,
  modeASessionMode?: ModeASessionMode
): { text: string; tone: HudStatusTone } {
  if (modeASessionMode === 'without_live_connection') {
    return status('Tanpa koneksi LIVE', 'off');
  }
  if (connectionState === 'connected_direct') {
    return status('Terhubung (Direct)', 'ok');
  }
  if (connectionState === 'connected_euler') {
    return status('Terhubung (Euler)', 'ok');
  }
  if (
    connectionState === 'resolving_room' ||
    connectionState === 'connecting_direct' ||
    connectionState === 'connecting_euler' ||
    connectionState === 'reconnecting'
  ) {
    return status('Menghubungkan', 'warn');
  }
  if (connectionState === 'waiting_for_live') {
    return status('Menunggu LIVE', 'warn');
  }
  if (connectionState === 'error') {
    return status('Gagal terhubung', 'off');
  }

  if (events.length === 0) return status('Belum terhubung', 'off');

  const newest = events.reduce((acc, item) => (item.timestamp > acc.timestamp ? item : acc), events[0]);
  if (newest.isSimulation) return status('Sumber simulasi', 'warn');
  if (Date.now() - newest.timestamp > SOURCE_FRESH_MS) return status('Sumber tidak aktif', 'warn');
  return status('Terhubung', 'ok');
}

function mapEventsToRows(events: HudChatEntry[], tab: HudChatTab): HudRowModel[] {
  return filterHudEvents(events, tab).map((event) => ({
    label: event.username,
    sub: event.detail,
    trailing: formatClock(event.timestamp),
  }));
}

function chatEmptyTextForTab(tab: HudChatTab, modeASessionMode?: ModeASessionMode): string {
  if (modeASessionMode === 'without_live_connection') {
    return 'Mode A aktif tanpa koneksi LIVE. Event LIVE belum tersedia.';
  }
  return tab === 'chat'
    ? 'Belum ada chat. Panel tetap mengumpulkan event selama sumber aktif.'
    : `Belum ada event ${tab}.`;
}

export function buildOverviewModel(options: HudOverviewOptions): HudStateModel {
  const isModeB = options.operatingMode === 'MODE_B_STREAMING_ENCODER';
  const enabled = new Set<HudPanelId>(
    options.enabledPanels && options.enabledPanels.length > 0
      ? options.enabledPanels
      : ['chat', 'soundboard', 'music', 'mixer']
  );

  const musicVol = clampPercent(options.musicVolumePercent ?? 85, 85);
  const sfxVol = clampPercent(options.sfxVolumePercent ?? 85, 85);
  const ttsVol = clampPercent(options.ttsVolumePercent ?? 90, 90);
  const queueCount = Math.max(0, Math.round(options.queueCount ?? 0));
  const nowPlaying = options.nowPlaying ?? null;
  const musicPlaying = Boolean(options.musicIsPlaying && nowPlaying);
  const musicMuted = Boolean(options.musicMuted);

  const musicMetricValue = nowPlaying
    ? musicPlaying
      ? 'Memutar'
      : 'Dijeda'
    : queueCount > 0
    ? `${queueCount} antre`
    : 'Idle';

  const quickJumpButtons: HudButtonModel[] = [];
  if (enabled.has('chat')) {
    const unread = Math.max(0, Math.round(options.unreadCount ?? 0));
    quickJumpButtons.push({
      id: 'chat',
      label: unread > 0 ? `Chat (${unread > 99 ? '99+' : unread})` : 'Chat',
      action: 'hud.openPanel',
      active: unread > 0,
    });
  }
  if (enabled.has('soundboard')) {
    quickJumpButtons.push({
      id: 'soundboard',
      label: 'Sound',
      action: 'hud.openPanel',
    });
  }
  if (enabled.has('music')) {
    quickJumpButtons.push({
      id: 'music',
      label: 'Music',
      action: 'hud.openPanel',
      active: musicPlaying,
    });
  }
  if (enabled.has('mixer')) {
    quickJumpButtons.push({
      id: 'mixer',
      label: 'Mixer',
      action: 'hud.openPanel',
    });
  }

  if (isModeB) {
    const modeBStatus = (options.modeBStatus || 'idle').toLowerCase();
    const bitrate = Math.max(0, Math.round(options.modeBBitrateKbps ?? 0));
    const fps = Math.max(0, Math.round(options.modeBOutputFps ?? 0));
    const outW = Math.max(0, Math.round(options.modeBOutputWidth ?? 0));
    const outH = Math.max(0, Math.round(options.modeBOutputHeight ?? 0));
    const route = options.modeBActiveRoute || 'mix';
    const routeLabel = formatModeBAudioRouteLabel(route);
    const micSupported =
      route !== 'internal' &&
      (options.modeBMicControlSupported !== false || route === 'microphone' || route === 'mix');
    const micMuted = Boolean(options.modeBMicMuted);
    const micGain = clampPercent(options.modeBMicGain ?? 100, 100, 200);

    let statusInfo: { text: string; tone: HudStatusTone };
    let rtmpShort: string;
    if (modeBStatus === 'live') {
      statusInfo = status('RTMP LIVE', 'ok');
      rtmpShort = 'LIVE';
    } else if (modeBStatus === 'connecting' || modeBStatus === 'starting') {
      statusInfo = status('Menghubungkan RTMP', 'warn');
      rtmpShort = 'Connecting';
    } else if (modeBStatus === 'reshare_waiting' || modeBStatus === 'resharing') {
      statusInfo = status('Reshare Layar', 'warn');
      rtmpShort = 'Reshare';
    } else if (modeBStatus === 'host_wait') {
      statusInfo = status('Host Wait / Jeda', 'warn');
      rtmpShort = 'Jeda';
    } else if (modeBStatus === 'stopping') {
      statusInfo = status('Menghentikan...', 'warn');
      rtmpShort = 'Stopping';
    } else if (modeBStatus === 'capture_lost' || modeBStatus === 'error') {
      statusInfo = status(modeBStatus === 'capture_lost' ? 'Capture Terputus' : 'Encoder Error', 'off');
      rtmpShort = modeBStatus === 'capture_lost' ? 'Terputus' : 'Error';
    } else {
      statusInfo = status('Encoder Standby', 'off');
      rtmpShort = 'Standby';
    }

    const metrics: HudMetricItem[] = [
      { label: 'Encoder', value: rtmpShort, tone: statusInfo.tone },
      {
        label: 'Bitrate',
        value: bitrate > 0 ? `${bitrate} kbps` : '—',
        tone: bitrate > 0 ? 'ok' : undefined,
      },
      {
        label: 'Video Out',
        value: outW > 0 && outH > 0 ? `${outW}x${outH}${fps > 0 ? ` · ${fps}fps` : ''}` : fps > 0 ? `${fps} fps` : '—',
      },
      {
        label: 'Audio Route',
        value: routeLabel,
        tone: options.modeBAudioFallbackActive ? 'warn' : 'ok',
      },
    ];

    const sections: HudSectionModel[] = [
      {
        title: 'Status Encoder & Audio',
        items: [
          {
            label: 'Rute Audio',
            value: options.modeBAudioFallbackActive ? `${routeLabel} (Fallback)` : routeLabel,
            tone: options.modeBAudioFallbackActive ? 'warn' : 'ok',
          },
          {
            label: 'Mikrofon',
            value: micSupported
              ? `${micMuted ? 'Mute' : 'Aktif'} · Gain ${micGain}%`
              : 'Nonaktif (Internal Saja)',
            tone: micSupported ? (micMuted ? 'warn' : 'ok') : 'off',
          },
          {
            label: 'Musik',
            value: nowPlaying
              ? `${nowPlaying.title}${musicMuted ? ' (Mute)' : ''}`
              : 'Tidak ada lagu',
          },
        ],
      },
    ];

    const buttons = [...quickJumpButtons];
    if (micSupported) {
      buttons.push({
        id: 'mic_mute',
        label: micMuted ? 'Unmute Mic' : 'Mute Mic',
        action: 'mic.mute',
        active: micMuted,
      });
    } else if (nowPlaying || queueCount > 0) {
      buttons.push({
        id: 'play',
        label: musicPlaying ? 'Jeda Musik' : 'Putar Musik',
        action: 'music.toggle',
        active: musicPlaying,
      });
    }

    const alert =
      modeBStatus === 'error' || modeBStatus === 'capture_lost'
        ? {
            text:
              options.modeBMessage ||
              (modeBStatus === 'capture_lost'
                ? 'Screen capture terputus. Buka Reshare dari Mode B.'
                : 'Encoder mengalami error. Periksa setelan RTMP.'),
            tone: 'off' as HudStatusTone,
          }
        : options.musicErrorMessage
        ? { text: options.musicErrorMessage, tone: 'warn' as HudStatusTone }
        : undefined;

    return {
      panel: 'overview',
      title: 'LIVE Overview',
      subtitle: 'Mode B · RTMP Encoder',
      status: statusInfo,
      mode: 'mode_b',
      routeLabel,
      micControlSupported: micSupported,
      alert,
      metrics,
      sections,
      buttons,
    };
  }

  // Mode A (TikTok Companion): bedakan status transport connector vs roomStatus === 'live'
  const conn = options.connectionState ?? 'disconnected';
  const roomStatus = options.roomStatus ?? 'unknown';
  const events = options.events ?? [];
  const unreadCount = Math.max(0, Math.round(options.unreadCount ?? 0));
  const targetUser = (options.tiktokUsername || '').replace(/^@+/, '').trim();
  const isConnectorConnected = conn === 'connected_direct' || conn === 'connected_euler';
  const isRoomLive = isConnectorConnected && roomStatus === 'live';
  const isConnecting =
    conn === 'resolving_room' ||
    conn === 'connecting_direct' ||
    conn === 'connecting_euler' ||
    conn === 'reconnecting';

  let statusInfo: { text: string; tone: HudStatusTone };
  let transportLabel: string;
  if (options.modeASessionMode === 'without_live_connection') {
    statusInfo = status('Companion Lokal', 'off');
    transportLabel = 'Tanpa koneksi LIVE';
  } else if (isRoomLive) {
    statusInfo = status('Sedang LIVE', 'ok');
    transportLabel = conn === 'connected_euler' ? 'Euler Stream' : 'Direct WebSocket';
  } else if (isConnectorConnected) {
    if (roomStatus === 'not_found') {
      statusInfo = status('Room Tidak Ditemukan', 'off');
    } else if (roomStatus === 'unreadable') {
      statusInfo = status('Room Tidak Terbaca', 'warn');
    } else {
      statusInfo = status('Koneksi Siap · Belum LIVE', 'warn');
    }
    transportLabel = conn === 'connected_euler' ? 'Euler Stream' : 'Direct WebSocket';
  } else if (isConnecting) {
    statusInfo = status('Menghubungkan', 'warn');
    transportLabel = options.connectionMethod === 'euler' ? 'Euler Stream' : 'Direct WebSocket';
  } else if (conn === 'waiting_for_live') {
    statusInfo = status('Menunggu Room LIVE', 'warn');
    transportLabel = options.connectionMethod === 'euler' ? 'Euler Stream' : 'Direct WebSocket';
  } else if (conn === 'error') {
    statusInfo = status('Koneksi Gagal', 'off');
    transportLabel = 'Terputus (Error)';
  } else {
    statusInfo = status('Standby', 'off');
    transportLabel = 'Belum terhubung';
  }

  const chatCount = events.filter((e) => e.type === 'chat').length;
  const giftCount = events.filter((e) => e.type === 'gift').length;
  const likeCount = events.filter((e) => e.type === 'like').length;
  const followCount = events.filter((e) => e.type === 'follow').length;
  const latestEvent =
    events.length > 0
      ? events.reduce((acc, item) => (item.timestamp > acc.timestamp ? item : acc), events[0])
      : null;

  const viewerText =
    typeof options.viewerCount === 'number' && (isRoomLive || options.viewerCount > 0)
      ? options.viewerCount.toLocaleString('id-ID')
      : '—';
  const totalLikesText =
    typeof options.totalLikeCount === 'number' && (isRoomLive || options.totalLikeCount > 0)
      ? options.totalLikeCount.toLocaleString('id-ID')
      : '—';

  const metrics: HudMetricItem[] = [
    { label: 'Penonton', value: viewerText, tone: isRoomLive ? 'ok' : undefined },
    { label: 'Total Like', value: totalLikesText },
    {
      label: 'Event Masuk',
      value: unreadCount > 0 ? `${events.length} (${unreadCount} baru)` : `${events.length}`,
      tone: unreadCount > 0 ? 'warn' : undefined,
    },
    { label: 'Musik', value: musicMetricValue, tone: musicPlaying ? 'ok' : undefined },
  ];

  const sections: HudSectionModel[] = [
    {
      title: 'Koneksi & Aktivitas',
      items: [
        {
          label: 'Target Room',
          value: targetUser ? `@${targetUser}` : 'Belum diisi',
          tone: isRoomLive ? 'ok' : undefined,
        },
        { label: 'Transport', value: transportLabel, tone: isConnectorConnected ? 'ok' : isConnecting ? 'warn' : 'off' },
        {
          label: 'Ringkasan',
          value: `Chat ${chatCount} · Gift ${giftCount} · Like ${likeCount} · Follow ${followCount}`,
        },
        ...(latestEvent
          ? [
              {
                label: `Terbaru (${formatClock(latestEvent.timestamp)})`,
                value: `${latestEvent.username}: ${latestEvent.detail}`,
              },
            ]
          : []),
      ],
    },
    {
      title: 'Audio & Musik',
      items: [
        {
          label: 'Lagu Aktif',
          value: nowPlaying
            ? `${nowPlaying.title}${musicMuted ? ' (Mute)' : ''}`
            : 'Tidak ada lagu',
          tone: musicPlaying ? 'ok' : undefined,
        },
        {
          label: 'Level Mixer',
          value: `Musik ${musicVol}% · SFX ${sfxVol}% · TTS ${ttsVol}%`,
        },
      ],
    },
  ];

  const alert =
    conn === 'error' || options.tiktokErrorMessage
      ? {
          text: options.tiktokErrorMessage || 'Koneksi TikTok LIVE gagal. Periksa username atau jaringan.',
          tone: 'off' as HudStatusTone,
        }
      : options.musicErrorMessage
      ? { text: options.musicErrorMessage, tone: 'warn' as HudStatusTone }
      : undefined;

  const buttons = [...quickJumpButtons];
  if (nowPlaying || queueCount > 0) {
    buttons.push({
      id: 'play',
      label: musicPlaying ? 'Jeda Musik' : 'Putar Musik',
      action: 'music.toggle',
      active: musicPlaying,
    });
  }

  return {
    panel: 'overview',
    title: 'LIVE Overview',
    subtitle: targetUser ? `Mode A · @${targetUser}` : 'Mode A · TikTok Companion',
    status: statusInfo,
    mode: 'mode_a',
    unreadCount,
    alert,
    metrics,
    sections,
    buttons,
  };
}

export function buildChatModel(
  events: HudChatEntry[],
  tab: HudChatTab,
  paused: boolean,
  unreadCount: number,
  connectionState?: TikTokConnectionState,
  modeASessionMode?: ModeASessionMode
): HudStateModel {
  const sourceStatus = hudEventSourceStatus(events, connectionState, modeASessionMode);

  const rowsByTab: Record<HudChatTab, HudRowModel[]> = {
    chat: mapEventsToRows(events, 'chat'),
    gift: mapEventsToRows(events, 'gift'),
    like: mapEventsToRows(events, 'like'),
    follow: mapEventsToRows(events, 'follow'),
  };

  const tabCounts: Record<HudChatTab, number> = {
    chat: rowsByTab.chat.length,
    gift: rowsByTab.gift.length,
    like: rowsByTab.like.length,
    follow: rowsByTab.follow.length,
  };

  const emptyTextByTab: Record<HudChatTab, string> = {
    chat: chatEmptyTextForTab('chat', modeASessionMode),
    gift: chatEmptyTextForTab('gift', modeASessionMode),
    like: chatEmptyTextForTab('like', modeASessionMode),
    follow: chatEmptyTextForTab('follow', modeASessionMode),
  };

  const rows = rowsByTab[tab] ?? [];
  const safeUnread = Math.max(0, Math.round(unreadCount));
  const buttons: HudButtonModel[] = [
    {
      id: 'pause',
      label: paused ? 'Lanjutkan' : 'Jeda',
      action: 'chat.pause',
      active: paused,
    },
    {
      id: 'latest',
      label: safeUnread > 0 ? `Terbaru (+${safeUnread})` : 'Ke Terbaru',
      action: 'chat.latest',
      active: safeUnread > 0,
    },
  ];

  return {
    panel: 'chat',
    title: 'Live Chat',
    subtitle: safeUnread > 0 ? `${safeUnread} event belum dibaca` : 'Stream event real-time',
    status: paused
      ? status(safeUnread > 0 ? `Dijeda · ${safeUnread} baru` : 'Dijeda', 'warn')
      : sourceStatus,
    tabs: TAB_DEFS,
    activeTab: tab,
    paused,
    unreadCount: safeUnread,
    tabCounts,
    buttons,
    rows,
    rowsByTab,
    emptyTextByTab,
    listHeightDp: 176,
    emptyText: emptyTextByTab[tab] ?? chatEmptyTextForTab(tab, modeASessionMode),
  };
}

export function buildSoundboardModel(
  sounds: HudSoundEntry[],
  playingId: string | null,
  soundboardVolume: number,
  ttsVolume: number
): HudStateModel {
  const favorites = sounds.filter((sound) => sound.isFavorite || sound.isQuickSlot);
  const others = sounds.filter((sound) => !sound.isFavorite && !sound.isQuickSlot);
  // Prioritaskan favorit & quick-slot lebih dulu, lalu lengkapi dengan sound lain hingga 12 item.
  const source = favorites.concat(others).slice(0, 12);

  // Grid tombol nyaman dibaca (3 kolom, target >= 44dp). Label teks pendek, tanpa emoji.
  const grid: HudGridModel = {
    columns: 3,
    items: source.map((sound) => ({
      label: sound.name,
      id: sound.id,
      action: 'soundboard.play',
      active: playingId === sound.id,
    })),
  };

  const clampPct = (v: number) => Math.max(0, Math.min(100, Math.round(Number.isFinite(v) ? v : 0)));
  const sliders: HudSliderModel[] = [
    {
      id: 'soundboardVolume',
      label: 'Volume efek',
      value: clampPct(soundboardVolume * 100),
      max: 100,
      action: 'soundboard.volume',
    },
    {
      id: 'ttsVolume',
      label: 'Volume TTS',
      value: clampPct(ttsVolume * 100),
      max: 100,
      action: 'tts.volume',
    },
  ];

  const playingSound = playingId ? sounds.find((s) => s.id === playingId) : null;

  return {
    panel: 'soundboard',
    title: 'Soundboard',
    subtitle: playingSound
      ? `Memutar: ${playingSound.name}`
      : `${source.length} pad siap (${favorites.length} prioritas)`,
    status: playingId ? status('Memutar', 'ok') : status('Siap', 'ok'),
    sliders,
    grid,
    emptyText: 'Belum ada sound tersedia. Tambahkan di Studio → Soundboard.',
  };
}

export function buildMusicModel(options: {
  nowPlaying: {
    title: string;
    artist?: string;
    requester?: string;
    provider?: string;
    licenseType?: string;
  } | null;
  isPlaying: boolean;
  muted: boolean;
  volume: number;
  queue: HudQueueEntry[];
  requestSourceConnected: boolean;
  playbackStatus?:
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
  errorMessage?: string | null;
}): HudStateModel {
  const {
    nowPlaying,
    isPlaying,
    muted,
    volume,
    queue,
    requestSourceConnected,
    playbackStatus,
    errorMessage,
  } = options;

  // Play/Pause, Next, Mute (indeks 0..2 stabil) serta Prev agar kontrol lengkap di HUD.
  const buttons: HudButtonModel[] = [
    { id: 'play', label: isPlaying ? 'Pause' : 'Play', action: 'music.toggle', active: isPlaying },
    { id: 'next', label: 'Next', action: 'music.next' },
    { id: 'mute', label: muted ? 'Unmute' : 'Mute', action: 'music.mute', active: muted },
    { id: 'prev', label: 'Prev', action: 'music.prev' },
  ];

  const rows: HudRowModel[] = [];

  const trailingLabel =
    playbackStatus === 'searching'
      ? 'Mencari'
      : playbackStatus === 'preparing'
      ? 'Memuat'
      : playbackStatus === 'buffering'
      ? 'Buffering'
      : playbackStatus === 'waiting_for_source'
      ? 'Menunggu sumber'
      : playbackStatus === 'error'
      ? 'Gagal'
      : nowPlaying
      ? isPlaying
        ? 'Memutar'
        : 'Dijeda'
      : '';

  const activeSubParts = nowPlaying
    ? [
        nowPlaying.artist,
        nowPlaying.requester ? `Req: @${nowPlaying.requester}` : undefined,
        nowPlaying.provider,
        muted ? 'Mute' : undefined,
      ].filter(Boolean)
    : [];

  rows.push({
    label: nowPlaying
      ? nowPlaying.title
      : playbackStatus === 'searching'
      ? 'Mencari lagu...'
      : 'Tidak ada lagu aktif',
    sub: nowPlaying
      ? activeSubParts.join(' · ')
      : errorMessage
      ? errorMessage
      : 'Ketik !play <judul> di chat atau pilih dari Music',
    trailing: trailingLabel,
  });

  if (errorMessage && nowPlaying) {
    rows.push({
      label: 'Info pemutaran',
      sub: errorMessage,
    });
  }

  queue.slice(0, 4).forEach((item, index) => {
    rows.push({
      label: index === 0 ? `Berikutnya: ${item.title}` : `${index + 1}. ${item.title}`,
      sub: item.artist || 'Queue',
    });
  });

  const sliders: HudSliderModel[] = [
    {
      id: 'audioVolume',
      label: 'Volume musik',
      value: Math.max(0, Math.min(100, Math.round(Number.isFinite(volume) ? volume : 85))),
      max: 100,
      action: 'music.volume',
    },
  ];

  const statusInfo =
    playbackStatus === 'error'
      ? status('Gagal putar', 'warn')
      : playbackStatus === 'searching'
      ? status('Mencari lagu', 'warn')
      : playbackStatus === 'preparing'
      ? status('Memuat lagu', 'warn')
      : playbackStatus === 'buffering'
      ? status('Buffering', 'warn')
      : playbackStatus === 'waiting_for_source'
      ? status('Menunggu sumber', 'warn')
      : nowPlaying
      ? isPlaying
        ? status('Memutar', 'ok')
        : status('Dijeda', 'warn')
      : status('Tidak ada lagu', 'off');

  const queueSummary = queue.length > 0 ? `${queue.length} antrean berikutnya` : 'Antrean kosong';
  const subtitle = nowPlaying
    ? [nowPlaying.requester ? `Req @${nowPlaying.requester}` : nowPlaying.artist, nowPlaying.provider]
        .filter(Boolean)
        .join(' · ') || queueSummary
    : queueSummary;

  return {
    panel: 'music',
    title: 'Music & Request',
    subtitle,
    status: statusInfo,
    alert: errorMessage ? { text: errorMessage, tone: 'warn' } : undefined,
    buttons,
    sliders,
    rows,
    listHeightDp: 148,
    emptyText: requestSourceConnected
      ? 'Antrean kosong.'
      : 'Antrean kosong. Perintah !play menunggu sumber event TikTok aktif.',
  };
}

export function buildMixerModel(options: {
  available: boolean;
  metering: boolean;
  muted: boolean;
  level: number;
  reason?: string;
  musicVolume?: number;
  sfxVolume?: number;
  ttsVolume?: number;
  operatingMode?: OperatingMode;
  activeAudioRoute?: ModeBAudioSource | string;
  audioFallbackActive?: boolean;
  micGain?: number;
  micControlSupported?: boolean;
}): HudStateModel {
  const {
    available,
    metering,
    muted,
    level,
    reason,
    musicVolume = 85,
    sfxVolume = 85,
    ttsVolume = 90,
    operatingMode,
    activeAudioRoute,
    audioFallbackActive = false,
    micGain = 100,
    micControlSupported,
  } = options;

  const isModeB = operatingMode === 'MODE_B_STREAMING_ENCODER';
  const resolvedRoute = activeAudioRoute || (isModeB ? 'mix' : undefined);
  const routeLabel = resolvedRoute ? formatModeBAudioRouteLabel(resolvedRoute) : undefined;
  const isInternalOnly = isModeB && resolvedRoute === 'internal';
  const allowModeBMicControls =
    isModeB &&
    !isInternalOnly &&
    (micControlSupported !== false || resolvedRoute === 'microphone' || resolvedRoute === 'mix');

  const sliders: HudSliderModel[] = [
    {
      id: 'mixer_music',
      label: 'Musik',
      value: clampPercent(musicVolume, 85),
      max: 100,
      action: 'mixer.music',
    },
    {
      id: 'mixer_sfx',
      label: 'Soundboard',
      value: clampPercent(sfxVolume, 85),
      max: 100,
      action: 'mixer.sfx',
    },
    {
      id: 'mixer_tts',
      label: 'TTS Donasi',
      value: clampPercent(ttsVolume, 90),
      max: 100,
      action: 'mixer.tts',
    },
  ];

  let buttons: HudButtonModel[] = [];
  if (isModeB) {
    if (allowModeBMicControls) {
      buttons = [
        {
          id: 'mic_mute',
          label: muted ? 'Unmute Mic' : 'Mute Mic',
          action: 'mic.mute',
          active: muted,
        },
      ];
      sliders.push({
        id: 'mixer_mic_gain',
        label: 'Gain Mic (0-200%)',
        value: clampPercent(micGain, 100, 200),
        max: 200,
        action: 'mixer.micGain',
      });
    }
  } else {
    buttons = [
      { id: 'mic_mute', label: muted ? 'Unmute monitor' : 'Mute monitor', action: 'mic.mute', active: muted },
    ];
  }

  const rows: HudRowModel[] = [];
  if (routeLabel) {
    rows.push({
      label: audioFallbackActive ? `Rute Audio: ${routeLabel} (Fallback)` : `Rute Audio: ${routeLabel}`,
      sub:
        resolvedRoute === 'mix'
          ? 'Mute & gain hanya mengatur mikrofon; audio internal tetap penuh.'
          : resolvedRoute === 'internal'
          ? 'Mode internal hanya menangkap audio perangkat; kontrol mic dinonaktifkan.'
          : 'Mute & gain mengatur input mikrofon encoder Mode B.',
    });
  }
  if (reason) {
    rows.push({ label: isModeB ? 'Info Audio' : 'Status Monitor', sub: reason });
  }

  let statusInfo: { text: string; tone: HudStatusTone };
  if (isModeB) {
    if (isInternalOnly) {
      statusInfo = status('Internal Saja', 'ok');
    } else if (muted) {
      statusInfo = status('Mic Mute', 'warn');
    } else if (allowModeBMicControls) {
      statusInfo = status(`Mic ${clampPercent(micGain, 100, 200)}%`, 'ok');
    } else {
      statusInfo = status('Siap', 'ok');
    }
  } else if (!available) {
    statusInfo = status('Monitor Nonaktif', 'off');
  } else if (muted) {
    statusInfo = status('Monitor Mute', 'warn');
  } else if (!metering) {
    statusInfo = status('Meter tidak aktif', 'warn');
  } else {
    statusInfo = status('Monitor Aktif', 'ok');
  }

  return {
    panel: 'mixer',
    title: 'Audio Mixer',
    subtitle: isModeB
      ? routeLabel
        ? `Mode B · ${routeLabel}`
        : 'Mode B · Audio Encoder'
      : 'Mode A · Level lokal & monitor mic',
    mode: isModeB ? 'mode_b' : 'mode_a',
    routeLabel,
    micControlSupported: isModeB ? allowModeBMicControls : available,
    status: statusInfo,
    // Mode B never fabricates an RMS level from micGain; meter is strictly for real Mode A foreground monitor
    meter: {
      label: isModeB ? 'Level mic (encoder)' : 'Level monitor mic',
      value: isModeB || muted ? 0 : level,
      muted,
      available: !isModeB && available && metering,
    },
    buttons,
    sliders,
    rows,
    emptyText: 'Mikrofon tidak terdeteksi.',
  };
}

/**
 * Snapshot semua panel sekaligus.
 *
 * Dikirim ke overlay native agar panel mana pun dapat digambar tanpa WebView aktif.
 * Ini hanya cache tampilan: tidak ada event LIVE yang dibuat atau diproses di native.
 */
export interface HudSnapshot {
  panels: Partial<Record<HudPanelId, HudStateModel>>;
  generatedAt: number;
}

export function buildHudSnapshot(
  panels: Partial<Record<HudPanelId, HudStateModel>>
): HudSnapshot {
  return { panels, generatedAt: Date.now() };
}
