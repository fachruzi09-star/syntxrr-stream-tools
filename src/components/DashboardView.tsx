import React, { useState, useEffect, useCallback } from 'react';
import {
  AppSettings,
  OperatingMode,
  isModeAOperatingMode,
  StudioPreset,
  NavigationTab,
  IntegrationProvider,
  TikTokAccountState,
  TikTokConnectorStatus,
  ModeASessionMode,
  ModeBAudioSource,
} from '../types';
import {
  buildModeAHonestStatus,
  isValidTikTokTargetUsername,
  resolveTikTokTargetUsername,
} from '../services/tiktokLiveConnector';
import type { ModeBStreamSnapshot } from '../services/nativeStreamingBridge';
import {
  isModeBSessionActive,
  isModeBStoppableStatus,
  validateModeBRtmpConfig,
} from '../services/modeBController';
import { useTranslation } from '../i18n/I18nContext';
import {
  Radio,
  Layers,
  ShieldAlert,
  AlertTriangle,
  Play,
  Square,
  Sliders,
  Loader2,
  Smartphone,
  Link2,
  X,
  RefreshCw,
  ArrowRight,
  PauseCircle,
  Settings2,
} from 'lucide-react';
import {
  isNativeAndroid,
  onFloatingHudClick,
} from '../services/nativeCompanionBridge';
import type { PermissionSnapshot } from '../services/permissionLifecycle';

interface DashboardViewProps {
  settings: AppSettings;
  activePreset: StudioPreset | null;
  integrations: IntegrationProvider[];
  tiktokAccount?: TikTokAccountState;
  tiktokStatus?: TikTokConnectorStatus;
  companionRunning?: boolean;
  modeASessionMode?: ModeASessionMode;
  modeBStatus?: ModeBStreamSnapshot;
  isModeBActionPending?: boolean;
  modeBNotificationWarning?: string | null;
  isHudVisible?: boolean;
  isStartGatePending?: boolean;
  permissionGateNotice?: string | null;
  permissionSnapshot?: PermissionSnapshot | null;
  onRefreshPermissionSnapshot?: () => Promise<PermissionSnapshot>;
  onOpenPermissionSetup?: () => void;
  onStartModeBStream?: () => Promise<void> | void;
  onStopModeBStream?: () => Promise<void> | void;
  onRequestModeBReshare?: () => Promise<void> | void;
  onToggleModeBHostWait?: () => Promise<void> | void;
  onUpdateSettings?: (settings: AppSettings) => Promise<boolean> | void;
  onStartModeAWithConnection?: () => Promise<void> | void;
  onStartModeAWithoutConnection?: () => Promise<void> | void;
  onStopModeASession?: () => Promise<void> | void;
  onOpenTikTokConnection?: () => void;
  onSelectMode: (mode: OperatingMode) => void;
  onNavigate: (nav: NavigationTab) => void;
}

const DEFAULT_ACCOUNT: TikTokAccountState = {
  isLinked: false,
  connectionMethod: 'direct',
  fallbackEnabled: true,
  accountLinkStatus: 'unlinked',
};

const DEFAULT_STATUS: TikTokConnectorStatus = {
  state: 'disconnected',
  transport: 'none',
  connectionMethod: 'direct',
  roomStatus: 'unknown',
  username: '',
  roomId: '',
  viewerCount: 0,
  totalLikeCount: 0,
  message: 'Belum terhubung ke TikTok LIVE.',
  updatedAt: 0,
};

const DEFAULT_MODE_B_STATUS: ModeBStreamSnapshot = {
  status: 'idle',
  message: 'Encoder Mode B siap dikonfigurasi.',
  isStreaming: false,
  bitrateKbps: 0,
};

type CheckedPermissionState = 'unchecked' | 'granted' | 'denied' | 'web_only';
type SemanticTone = 'ok' | 'warn' | 'error' | 'off' | 'neutral';

const getToneStyle = (tone?: SemanticTone) => {
  switch (tone) {
    case 'ok':
      return {
        color: 'var(--app-ok)',
        backgroundColor: 'var(--app-ok-soft)',
        borderColor: 'color-mix(in srgb, var(--app-ok) 36%, transparent)',
        dotColor: 'var(--app-ok)',
      };
    case 'warn':
      return {
        color: 'var(--app-warn)',
        backgroundColor: 'var(--app-warn-soft)',
        borderColor: 'color-mix(in srgb, var(--app-warn) 42%, transparent)',
        dotColor: 'var(--app-warn)',
      };
    case 'error':
      return {
        color: 'var(--app-error)',
        backgroundColor: 'var(--app-error-soft)',
        borderColor: 'color-mix(in srgb, var(--app-error) 45%, transparent)',
        dotColor: 'var(--app-error)',
      };
    case 'off':
      return {
        color: 'var(--app-text-muted)',
        backgroundColor: 'var(--app-surface-muted)',
        borderColor: 'var(--app-border)',
        dotColor: 'var(--app-text-muted)',
      };
    default:
      return {
        color: 'var(--app-text-secondary)',
        backgroundColor: 'var(--app-surface-muted)',
        borderColor: 'var(--app-border)',
        dotColor: 'var(--app-text-muted)',
      };
  }
};

export const DashboardView: React.FC<DashboardViewProps> = ({
  settings,
  activePreset,
  integrations: _integrations,
  tiktokAccount = DEFAULT_ACCOUNT,
  tiktokStatus = DEFAULT_STATUS,
  companionRunning = false,
  modeASessionMode = 'inactive',
  modeBStatus = DEFAULT_MODE_B_STATUS,
  isModeBActionPending = false,
  modeBNotificationWarning = null,
  isHudVisible = false,
  isStartGatePending = false,
  permissionGateNotice = null,
  permissionSnapshot = null,
  onRefreshPermissionSnapshot,
  onOpenPermissionSetup,
  onStartModeBStream,
  onStopModeBStream,
  onRequestModeBReshare,
  onToggleModeBHostWait,
  onUpdateSettings,
  onStartModeAWithConnection,
  onStartModeAWithoutConnection,
  onStopModeASession,
  onOpenTikTokConnection,
  onSelectMode,
  onNavigate,
}) => {
  const { t, isEnglish } = useTranslation();

  const isNative = isNativeAndroid();
  const isModeA = isModeAOperatingMode(settings.operatingMode);
  const targetUsername = resolveTikTokTargetUsername(settings, tiktokAccount);
  const hasValidTargetUsername = isValidTikTokTargetUsername(targetUsername);
  const honestStatus = buildModeAHonestStatus({
    account: tiktokAccount,
    connector: tiktokStatus,
    companionRunning,
    sessionMode: modeASessionMode,
  });

  const visibleElementsCount = activePreset?.elements.filter((e) => e.visible).length || 0;
  const [startSessionDialog, setStartSessionDialog] = useState<'unlinked' | 'linked' | null>(null);
  const [isSessionActionPending, setIsSessionActionPending] = useState(false);
  const [sessionValidationError, setSessionValidationError] = useState<string | null>(null);
  const [lastHudClickTime, setLastHudClickTime] = useState<string | null>(null);
  const [isReadinessChecking, setIsReadinessChecking] = useState(false);

  const overlayChecked = permissionSnapshot !== null;
  const isOverlayGranted = permissionSnapshot?.overlay === 'granted';
  const notifPermission: CheckedPermissionState =
    permissionSnapshot === null
      ? 'unchecked'
      : permissionSnapshot.notifications === 'web_only'
      ? 'web_only'
      : permissionSnapshot.notifications === 'granted'
      ? 'granted'
      : 'denied';
  const micPermission: CheckedPermissionState =
    permissionSnapshot === null
      ? 'unchecked'
      : permissionSnapshot.microphone === 'web_only'
      ? 'web_only'
      : permissionSnapshot.microphone === 'granted'
      ? 'granted'
      : 'denied';

  const handleRunReadinessCheck = useCallback(async () => {
    if (!onRefreshPermissionSnapshot) return;
    setIsReadinessChecking(true);
    try {
      await onRefreshPermissionSnapshot();
    } catch (err) {
      console.warn('Gagal memeriksa kesiapan izin perangkat:', err);
    } finally {
      setIsReadinessChecking(false);
    }
  }, [onRefreshPermissionSnapshot]);

  useEffect(() => {
    let isSubscribed = true;
    let listenerHandle: { remove?: () => Promise<void> | void } | null = null;

    async function setupClickListener() {
      try {
        listenerHandle = await onFloatingHudClick((data) => {
          if (!isSubscribed) return;
          const timeStr = new Date(data.timestamp || Date.now()).toLocaleTimeString('id-ID', {
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
          });
          setLastHudClickTime(timeStr);
        });
      } catch (err) {
        console.warn('Error setting up HUD click listener:', err);
      }
    }

    void setupClickListener();

    return () => {
      isSubscribed = false;
      if (listenerHandle && typeof listenerHandle.remove === 'function') {
        void listenerHandle.remove();
      }
    };
  }, []);

  const handlePressStartSession = () => {
    if (isSessionActionPending || isStartGatePending) return;
    setSessionValidationError(null);
    if (hasValidTargetUsername) {
      setStartSessionDialog('linked');
    } else {
      setStartSessionDialog('unlinked');
    }
  };

  const handleConfirmConnectAndStart = async () => {
    setStartSessionDialog(null);
    if (!hasValidTargetUsername) {
      setSessionValidationError(
        'Target @username TikTok belum diisi atau tidak valid. Atur target username di halaman Koneksi terlebih dahulu.'
      );
      return;
    }
    setSessionValidationError(null);
    setIsSessionActionPending(true);
    try {
      await onStartModeAWithConnection?.();
    } finally {
      setIsSessionActionPending(false);
    }
  };

  const handleConfirmStartWithoutConnection = async () => {
    setStartSessionDialog(null);
    setSessionValidationError(null);
    setIsSessionActionPending(true);
    try {
      await onStartModeAWithoutConnection?.();
    } finally {
      setIsSessionActionPending(false);
    }
  };

  const handleStopSession = async () => {
    setIsSessionActionPending(true);
    try {
      await onStopModeASession?.();
    } finally {
      setIsSessionActionPending(false);
    }
  };

  // Mode A derived honest states
  const isModeASessionActive = companionRunning || modeASessionMode !== 'inactive';
  const isLiveTransportConnected =
    tiktokStatus.state === 'connected_direct' || tiktokStatus.state === 'connected_euler';
  const hasLiveRoomNumbers = isLiveTransportConnected && tiktokStatus.roomStatus === 'live';

  // Mode B derived honest states
  const modeBRtmpCheck = validateModeBRtmpConfig(settings.rtmpServer, settings.streamKey);
  const modeBAudioSource: ModeBAudioSource =
    settings.modeBAudioSource === 'internal' || settings.modeBAudioSource === 'microphone'
      ? settings.modeBAudioSource
      : 'mix';
  const isModeBLiveVerified = modeBStatus.status === 'live' && modeBStatus.isStreaming;
  const isModeBBusy = isModeBSessionActive(modeBStatus);
  const needsModeBReshare =
    modeBStatus.status === 'capture_lost' || modeBStatus.status === 'reshare_waiting';

  const modeBBitrateDisplay =
    modeBStatus.bitrateKbps > 0 &&
    (modeBStatus.isStreaming ||
      modeBStatus.status === 'live' ||
      modeBStatus.status === 'host_wait' ||
      modeBStatus.status === 'reshare_waiting')
      ? `${modeBStatus.bitrateKbps.toLocaleString('en-US')} kbps`
      : '—';

  const heroStatusTone: 'ok' | 'warn' | 'error' | 'neutral' = isModeA
    ? isLiveTransportConnected
      ? 'ok'
      : tiktokStatus.state === 'error'
      ? 'error'
      : isModeASessionActive ||
        tiktokStatus.state === 'waiting_for_live' ||
        tiktokStatus.state === 'reconnecting'
      ? 'warn'
      : 'neutral'
    : isModeBLiveVerified
    ? 'ok'
    : modeBStatus.status === 'error' ||
      modeBStatus.status === 'capture_lost' ||
      modeBStatus.status === 'disconnected'
    ? 'error'
    : isModeBBusy
    ? 'warn'
    : 'neutral';

  const heroTonePalette = getToneStyle(heroStatusTone);

  const heroStatusHeadline = isModeA
    ? isLiveTransportConnected
      ? `${honestStatus.modeASession.label} · ${honestStatus.eventTransport.label}`
      : isModeASessionActive
      ? `${honestStatus.modeASession.label} · ${honestStatus.eventTransport.label}`
      : t('dash.statusNotConnected')
    : isModeBLiveVerified
    ? `RTMP LIVE${modeBStatus.bitrateKbps > 0 ? ` · ${modeBStatus.bitrateKbps} kbps` : ''}`
    : modeBStatus.status === 'host_wait'
    ? 'LIVE · Layar Tunggu Host'
    : modeBStatus.status === 'reshare_waiting'
    ? 'LIVE · Menunggu Share Layar'
    : modeBStatus.status === 'resharing'
    ? 'Menyambungkan Share Layar…'
    : modeBStatus.status === 'starting' || modeBStatus.status === 'connecting'
    ? 'Menghubungkan Encoder RTMP…'
    : modeBStatus.status === 'stopping'
    ? 'Menghentikan Encoder…'
    : modeBStatus.status === 'capture_lost'
    ? 'Capture Layar Terputus'
    : modeBStatus.status === 'error'
    ? 'Encoder Error'
    : modeBStatus.status === 'disconnected'
    ? 'RTMP Terputus'
    : modeBStatus.status === 'stopped'
    ? 'Siaran Berhenti'
    : isEnglish
    ? 'Encoder Standby'
    : 'Mode B Standby';

  // Contextual Recovery Banner calculation
  const recoveryItem: {
    severity: 'error' | 'warn';
    title: string;
    detail: string;
    actionLabel?: string;
    onAction?: () => void;
  } | null = (() => {
    if (permissionGateNotice) {
      return {
        severity: 'warn',
        title: isEnglish ? 'LIVE Permission Gate' : 'Gerbang Izin Mulai LIVE',
        detail: permissionGateNotice,
        actionLabel: onOpenPermissionSetup
          ? isEnglish
            ? 'Review Permissions'
            : 'Tinjau Izin'
          : undefined,
        onAction: onOpenPermissionSetup,
      };
    }

    if (isModeA) {
      if (sessionValidationError) {
        return {
          severity: 'error',
          title: isEnglish ? 'Target Username Required' : 'Target Username Diperlukan',
          detail: sessionValidationError,
          actionLabel: isEnglish ? 'Set in Connections' : 'Atur TikTok',
          onAction: () => onOpenTikTokConnection?.(),
        };
      }
      if (tiktokStatus.state === 'error') {
        return {
          severity: 'error',
          title: isEnglish ? 'TikTok Transport Error' : 'Kendala Koneksi Event TikTok',
          detail: tiktokStatus.message || 'Gagal menyambung ke room LIVE TikTok.',
          actionLabel: isEnglish ? 'Check Connection' : 'Periksa Koneksi',
          onAction: () => onOpenTikTokConnection?.(),
        };
      }
      if (modeASessionMode === 'without_live_connection') {
        return {
          severity: 'warn',
          title: isEnglish
            ? 'Companion Active Without LIVE Connection'
            : 'Sesi Mode A Aktif Tanpa Koneksi LIVE',
          detail: isEnglish
            ? 'Local overlay controls remain available, but TikTok LIVE chat, gift, and follow events are not connected.'
            : 'Event LIVE (chat, gift, follow) belum masuk. Overlay lokal dan kontrol HUD tetap berjalan.',
          actionLabel: hasValidTargetUsername ? undefined : isEnglish ? 'Set Target' : 'Atur Target',
          onAction: hasValidTargetUsername ? undefined : () => onOpenTikTokConnection?.(),
        };
      }
      return null;
    }

    if (needsModeBReshare) {
      return {
        severity: modeBStatus.status === 'capture_lost' ? 'error' : 'warn',
        title:
          modeBStatus.status === 'capture_lost'
            ? isEnglish
              ? 'Screen Capture Stopped'
              : 'Capture Layar Android Terputus'
            : isEnglish
            ? 'Waiting for Screen Reshare'
            : 'Menunggu Persetujuan Share Layar',
        detail:
          modeBStatus.status === 'capture_lost'
            ? modeBStatus.message ||
              (isEnglish
                ? 'Screen capture ended by Android or user. Grant screen capture permission again to resume.'
                : 'Capture layar dihentikan oleh sistem atau pengguna. Minta ulang share layar untuk memulihkan tampilan.')
            : isEnglish
            ? 'RTMP session remains active. Tap Share Screen Again to restore video frames.'
            : 'Sesi RTMP masih tersambung. Ketuk Bagikan Layar Lagi untuk memulihkan visual.',
        actionLabel:
          modeBStatus.status === 'reshare_waiting' || modeBStatus.isStreaming
            ? isEnglish
              ? 'Share Screen Again'
              : 'Bagikan Layar Lagi'
            : isEnglish
            ? 'Reshare & Restart'
            : 'Bagikan Layar & Mulai Ulang',
        onAction: () => {
          if (modeBStatus.status === 'reshare_waiting' || modeBStatus.isStreaming) {
            void onRequestModeBReshare?.();
          } else {
            void onStartModeBStream?.();
          }
        },
      };
    }

    if (modeBStatus.status === 'error' || modeBStatus.status === 'disconnected') {
      return {
        severity: 'error',
        title:
          modeBStatus.status === 'error'
            ? isEnglish
              ? 'Encoder Error'
              : 'Kesalahan Encoder RTMP'
            : isEnglish
            ? 'RTMP Disconnected'
            : 'Koneksi RTMP Terputus',
        detail:
          modeBStatus.message ||
          (isEnglish
            ? 'Check RTMP endpoint, stream key, and network connection before retrying.'
            : 'Periksa alamat server RTMP, Stream Key, dan jaringan sebelum memulai ulang.'),
        actionLabel: isEnglish ? 'RTMP Settings' : 'Pengaturan RTMP',
        onAction: () => onNavigate('settings'),
      };
    }

    if (!modeBRtmpCheck.valid) {
      return {
        severity: 'warn',
        title: isEnglish ? 'RTMP Configuration Incomplete' : 'Konfigurasi RTMP Belum Lengkap',
        detail:
          modeBRtmpCheck.summaryError ||
          (isEnglish
            ? 'Configure RTMP server URL and stream key before starting broadcast.'
            : 'Lengkapi URL server RTMP dan Stream Key sebelum memulai siaran.'),
        actionLabel: isEnglish ? 'Configure RTMP' : 'Atur RTMP',
        onAction: () => onNavigate('settings'),
      };
    }

    if (modeBNotificationWarning) {
      return {
        severity: 'warn',
        title: isEnglish ? 'Android Notification Permission' : 'Izin Notifikasi Android',
        detail: modeBNotificationWarning,
        actionLabel: isEnglish ? 'Manage Permissions' : 'Kelola Izin',
        onAction: () => onNavigate('settings'),
      };
    }

    return null;
  })();

  const readinessRows: Array<{
    id: string;
    label: string;
    value: string;
    tone: 'ok' | 'warn' | 'error' | 'neutral';
  }> = [
    {
      id: 'overlay',
      label: isEnglish ? 'Overlay (Mode A & B)' : 'Overlay (Mode A & B)',
      value: !isNative
        ? isEnglish
          ? 'APK only'
          : 'Khusus APK'
        : !overlayChecked
        ? isEnglish
          ? 'Unchecked'
          : 'Belum cek'
        : isOverlayGranted
        ? isEnglish
          ? 'Granted'
          : 'Diizinkan'
        : isEnglish
        ? 'Requires Settings'
        : 'Perlu Setelan',
      tone: !isNative
        ? 'neutral'
        : !overlayChecked
        ? 'neutral'
        : isOverlayGranted
        ? 'ok'
        : 'warn',
    },
    {
      id: 'notifications',
      label: isEnglish ? 'Notifications' : 'Notifikasi',
      value: !isNative
        ? isEnglish
          ? 'APK only'
          : 'Khusus APK'
        : modeBNotificationWarning
        ? isEnglish
          ? 'Denied'
          : 'Ditolak'
        : notifPermission === 'unchecked'
        ? isEnglish
          ? 'Unchecked'
          : 'Belum cek'
        : notifPermission === 'granted'
        ? isEnglish
          ? 'Granted'
          : 'Diizinkan'
        : isEnglish
        ? 'Required'
        : 'Diperlukan',
      tone: !isNative
        ? 'neutral'
        : modeBNotificationWarning || notifPermission === 'denied'
        ? 'warn'
        : notifPermission === 'granted'
        ? 'ok'
        : 'neutral',
    },
    {
      id: 'mic',
      label: isEnglish ? 'Microphone' : 'Mikrofon',
      value: !isNative
        ? isEnglish
          ? 'APK only'
          : 'Khusus APK'
        : micPermission === 'unchecked'
        ? isEnglish
          ? 'Unchecked'
          : 'Belum cek'
        : micPermission === 'granted'
        ? isEnglish
          ? 'Granted'
          : 'Diizinkan'
        : isEnglish
        ? 'Not granted'
        : 'Belum aktif',
      tone: !isNative
        ? 'neutral'
        : micPermission === 'granted'
        ? 'ok'
        : micPermission === 'denied'
        ? 'warn'
        : 'neutral',
    },
    {
      id: 'screen',
      label: isEnglish ? 'Screen Capture' : 'Capture Layar',
      value: needsModeBReshare
        ? isEnglish
          ? 'Reshare req.'
          : 'Share ulang'
        : isModeBLiveVerified
        ? isEnglish
          ? 'Active'
          : 'Aktif'
        : isEnglish
        ? 'Prompt on go-live'
        : 'Prompt live',
      tone: needsModeBReshare ? 'warn' : isModeBLiveVerified ? 'ok' : 'neutral',
    },
  ];

  const isPortraitPreset =
    (activePreset?.canvasOrientation || settings.canvasOrientation || '9:16') !== '16:9';

  return (
    <div className="space-y-3 sm:space-y-4 pb-2">
      {/* Dialog Mulai Sesi Mode A — Kondisi A */}
      {startSessionDialog === 'unlinked' && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="mode-a-unlinked-title"
          className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4"
        >
          <div className="anim-pop-in bg-[var(--app-surface)] border border-[var(--app-border-strong)] rounded-2xl max-w-md w-full p-5 shadow-2xl space-y-4">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-2.5 min-w-0">
                <div
                  className="w-10 h-10 rounded-xl border flex items-center justify-center shrink-0"
                  style={{
                    backgroundColor: 'var(--app-warn-soft)',
                    borderColor: 'color-mix(in srgb, var(--app-warn) 45%, transparent)',
                    color: 'var(--app-warn)',
                  }}
                >
                  <AlertTriangle className="w-5 h-5" />
                </div>
                <h3
                  id="mode-a-unlinked-title"
                  className="font-display text-base font-bold text-[var(--app-text)] leading-snug"
                >
                  Target username LIVE belum diatur
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setStartSessionDialog(null)}
                className="btn-press min-w-[44px] min-h-[44px] inline-flex items-center justify-center rounded-xl text-[var(--app-text-muted)] hover:text-[var(--app-text)] hover:bg-[var(--app-surface-elevated)] shrink-0"
                aria-label="Tutup dialog"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <p className="text-xs sm:text-sm text-[var(--app-text-secondary)] leading-relaxed">
              Overlay dan Floating HUD tetap tampil, tetapi gift, chat, dan follow tidak akan masuk sebelum target{' '}
              <span className="font-mono-num text-[var(--app-text)] font-semibold">@username</span> LIVE TikTok diisi di Koneksi (tanpa perlu login OAuth).
            </p>

            <div className="pt-1 flex flex-col sm:flex-row gap-2.5">
              <button
                type="button"
                onClick={() => {
                  setStartSessionDialog(null);
                  onOpenTikTokConnection?.();
                }}
                className="btn-press flex-1 min-h-[44px] py-2.5 px-4 rounded-xl bg-[var(--app-accent)] hover:bg-[var(--app-accent-hover)] text-[var(--app-accent-ink)] text-xs font-bold flex items-center justify-center gap-1.5"
              >
                <Link2 className="w-4 h-4 shrink-0" />
                <span>Atur Target di Koneksi</span>
              </button>
              <button
                type="button"
                onClick={() => void handleConfirmStartWithoutConnection()}
                className="btn-press flex-1 min-h-[44px] py-2.5 px-4 rounded-xl bg-[var(--app-surface-elevated)] hover:bg-[var(--app-surface-hover)] border border-[var(--app-border-strong)] text-[var(--app-text)] text-xs font-semibold"
              >
                Mulai tanpa koneksi
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Dialog Mulai Sesi Mode A — Kondisi B */}
      {startSessionDialog === 'linked' && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="mode-a-linked-title"
          className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4"
        >
          <div className="anim-pop-in bg-[var(--app-surface)] border border-[var(--app-border-strong)] rounded-2xl max-w-md w-full p-5 shadow-2xl space-y-4">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <h3
                  id="mode-a-linked-title"
                  className="font-display text-base font-bold text-[var(--app-text)] leading-snug"
                >
                  Siap memulai sesi Mode A?
                </h3>
                <div className="text-xs text-[var(--app-accent-text)] mt-1 font-mono-num truncate">
                  Target LIVE: @{targetUsername}
                </div>
              </div>
              <button
                type="button"
                onClick={() => setStartSessionDialog(null)}
                className="btn-press min-w-[44px] min-h-[44px] inline-flex items-center justify-center rounded-xl text-[var(--app-text-muted)] hover:text-[var(--app-text)] hover:bg-[var(--app-surface-elevated)] shrink-0"
                aria-label="Tutup dialog"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="space-y-2.5">
              <button
                type="button"
                onClick={() => void handleConfirmConnectAndStart()}
                className="btn-press w-full min-h-[44px] text-left p-3.5 rounded-xl bg-[var(--app-accent)] hover:bg-[var(--app-accent-hover)] text-[var(--app-accent-ink)] space-y-1"
              >
                <div className="text-xs font-bold flex items-center gap-1.5">
                  <Play className="w-3.5 h-3.5 shrink-0" />
                  <span>Sambungkan &amp; mulai</span>
                </div>
                <p className="text-[11px] opacity-85 leading-relaxed font-medium">
                  Hubungkan SYNTXRR ke room LIVE publik @{targetUsername}. Kalau belum LIVE di aplikasi TikTok, konektor menunggu sampai LIVE dimulai.
                </p>
              </button>

              <button
                type="button"
                onClick={() => void handleConfirmStartWithoutConnection()}
                className="btn-press w-full min-h-[44px] text-left p-3.5 rounded-xl bg-[var(--app-surface-muted)] hover:bg-[var(--app-surface-hover)] border border-[var(--app-border-strong)] text-[var(--app-text)] space-y-1"
              >
                <div className="text-xs font-bold">Mulai tanpa koneksi</div>
                <p className="text-[11px] text-[var(--app-text-muted)] leading-relaxed">
                  Companion dan Floating HUD tetap aktif tanpa menghubungkan event LIVE.
                </p>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Compact Command Top Bar (~48px) */}
      <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5 pb-2.5 border-b border-[var(--app-border)]">
        <div className="flex items-center gap-2 min-w-0">
          <h1 className="font-display text-lg sm:text-xl font-bold text-[var(--app-text)] tracking-tight whitespace-nowrap">
            {t('nav.dashboard', 'Dashboard')}
          </h1>
          <span className="text-[var(--app-border-strong)]" aria-hidden="true">/</span>
          <span className="font-mono-num text-[11px] text-[var(--app-text-muted)] truncate">
            {settings.targetResolution} · {settings.frameRate} FPS
          </span>
        </div>

        <div className="flex items-center w-full sm:w-auto sm:justify-end">
          <div
            className="grid grid-cols-2 flex-1 sm:flex-initial p-0.5 rounded-xl bg-[var(--app-surface-muted)] border border-[var(--app-border)]"
            role="tablist"
            aria-label="Pilih mode operasi"
          >
            <button
              type="button"
              role="tab"
              aria-selected={isModeA}
              aria-controls="mode-a-details"
              onClick={() => onSelectMode('MODE_A_TIKTOK_COMPANION')}
              className={`btn-press min-h-[44px] px-3 rounded-[9px] text-xs whitespace-nowrap flex items-center justify-center gap-1 ${
                isModeA
                  ? 'bg-[var(--app-surface-elevated)] text-[var(--app-accent-text)] border border-[var(--app-accent-border)] font-bold'
                  : 'text-[var(--app-text-muted)] hover:text-[var(--app-text-secondary)] border border-transparent font-medium'
              }`}
            >
              <span>Mode A</span>
              <span className="hidden md:inline text-[var(--app-text-muted)] font-normal">· Companion</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={!isModeA}
              aria-controls="mode-b-details"
              onClick={() => onSelectMode('MODE_B_STREAMING_ENCODER')}
              className={`btn-press min-h-[44px] px-3 rounded-[9px] text-xs whitespace-nowrap flex items-center justify-center gap-1 ${
                !isModeA
                  ? 'bg-[var(--app-surface-elevated)] text-[var(--app-accent-text)] border border-[var(--app-accent-border)] font-bold'
                  : 'text-[var(--app-text-muted)] hover:text-[var(--app-text-secondary)] border border-transparent font-medium'
              }`}
            >
              <span>Mode B</span>
              <span className="hidden md:inline text-[var(--app-text-muted)] font-normal">· Encoder</span>
            </button>
          </div>
        </div>
      </div>

      {/* Contextual Recovery Banner */}
      {recoveryItem && (() => {
        const alertPalette = getToneStyle(recoveryItem.severity);
        return (
          <section
            role="alert"
            className="anim-pop-in p-3 sm:p-3.5 rounded-xl border flex flex-col sm:flex-row sm:items-center justify-between gap-2.5"
            style={{
              backgroundColor: alertPalette.backgroundColor,
              borderColor: alertPalette.borderColor,
            }}
          >
            <div className="flex items-start gap-2.5 min-w-0">
              <AlertTriangle
                className="w-4 h-4 shrink-0 mt-0.5"
                style={{ color: alertPalette.color }}
              />
              <div className="min-w-0">
                <div
                  className="text-xs font-bold leading-snug"
                  style={{ color: alertPalette.color }}
                >
                  {recoveryItem.title}
                </div>
                <p className="text-[11px] sm:text-xs text-[var(--app-text-secondary)] leading-relaxed mt-0.5">
                  {recoveryItem.detail}
                </p>
              </div>
            </div>

            {recoveryItem.actionLabel && recoveryItem.onAction && (
              <button
                type="button"
                onClick={recoveryItem.onAction}
                className="btn-press min-h-[44px] px-4 rounded-xl bg-[var(--app-accent)] hover:bg-[var(--app-accent-hover)] text-[var(--app-accent-ink)] text-xs font-bold whitespace-nowrap shrink-0 self-stretch sm:self-center inline-flex items-center justify-center"
              >
                {recoveryItem.actionLabel}
              </button>
            )}
          </section>
        );
      })()}

      {/* Main Asymmetric Command Layout (8/4 Desktop, Priority Stack Mobile) */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-3.5 sm:gap-4 items-start">
        {/* Left 8 Cols — Unified Command Hero + Docked Mode Controls */}
        <div className="lg:col-span-8 space-y-3.5 min-w-0">
          {/* Unified Broadcast Command Hero (zero duplicated telemetry cards) */}
          <section
            className="rounded-2xl bg-[var(--app-surface)] border border-[var(--app-border)] overflow-hidden"
            style={{ boxShadow: 'var(--app-shadow)' }}
          >
            {/* Status Telemetry Ribbon */}
            <div className="px-3.5 sm:px-5 py-2.5 bg-[var(--app-surface-muted)] border-b border-[var(--app-border)] flex flex-wrap items-center justify-between gap-2">
              <span
                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-[11px] font-semibold min-w-0"
                style={{
                  color: heroTonePalette.color,
                  backgroundColor: heroTonePalette.backgroundColor,
                  borderColor: heroTonePalette.borderColor,
                }}
              >
                <span
                  className="w-2 h-2 rounded-full shrink-0"
                  style={{ backgroundColor: heroTonePalette.dotColor }}
                />
                <span className="truncate">{heroStatusHeadline}</span>
              </span>

              <div className="flex items-center gap-1.5 text-[11px] font-mono-num text-[var(--app-text-muted)] shrink-0">
                <span className="text-[var(--app-accent-text)] font-semibold">
                  {isModeA ? 'COMPANION' : 'ENCODER'}
                </span>
                <span aria-hidden="true">·</span>
                <span>
                  {isModeA
                    ? hasValidTargetUsername
                      ? `@${targetUsername}`
                      : isEnglish
                      ? 'No target'
                      : 'Tanpa target'
                    : modeBBitrateDisplay !== '—'
                    ? modeBBitrateDisplay
                    : `${settings.videoBitrateKbps} kbps`}
                </span>
              </div>
            </div>

            {/* Hero Title, Single-line Scope & Primary CTA */}
            <div className="p-3.5 sm:p-5 space-y-4">
              <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-3">
                <div className="min-w-0 space-y-1">
                  <h2 className="font-display text-xl sm:text-2xl font-bold text-[var(--app-text)] tracking-tight leading-tight break-words">
                    {isModeA
                      ? hasValidTargetUsername
                        ? `@${targetUsername}`
                        : isEnglish
                        ? 'TikTok Companion Ready'
                        : 'Companion TikTok Siap'
                      : isModeBLiveVerified
                      ? isEnglish
                        ? 'RTMP Broadcast Active'
                        : 'Siaran RTMP Aktif'
                      : isEnglish
                      ? 'Standalone RTMP Output'
                      : 'Output Siaran RTMP'}
                  </h2>
                  <p className="text-xs text-[var(--app-text-secondary)] leading-relaxed max-w-xl">
                    {isModeA
                      ? isEnglish
                        ? 'Runs alongside official TikTok for Floating HUD, comment TTS & live event triggers.'
                        : 'Pendamping resmi TikTok untuk Floating HUD, TTS komentar & pemicu event LIVE.'
                      : isEnglish
                      ? 'Hardware H.264/AAC Android MediaProjection streaming directly to your RTMP endpoint.'
                      : 'Pipeline hardware Android MediaProjection + H.264/AAC langsung ke endpoint RTMP.'}
                  </p>
                </div>
              </div>

              {/* Primary CTA Bar */}
              {isModeA ? (
                <div className="grid grid-cols-1 sm:flex sm:flex-wrap items-center gap-2">
                  {!isModeASessionActive ? (
                    <button
                      type="button"
                      disabled={isSessionActionPending || isStartGatePending}
                      onClick={handlePressStartSession}
                      className="btn-press min-h-[44px] px-5 py-2.5 rounded-xl bg-[var(--app-accent)] hover:bg-[var(--app-accent-hover)] text-[var(--app-accent-ink)] text-xs font-bold inline-flex items-center justify-center gap-2 disabled:opacity-50"
                    >
                      {isSessionActionPending || isStartGatePending ? (
                        <Loader2 className="w-4 h-4 animate-spin shrink-0" />
                      ) : (
                        <Play className="w-4 h-4 shrink-0" />
                      )}
                      <span>
                        {isStartGatePending
                          ? isEnglish
                            ? 'Checking Permissions…'
                            : 'Memeriksa Izin…'
                          : isEnglish
                          ? 'Start Companion Session'
                          : 'Mulai Sesi Companion'}
                      </span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      disabled={isSessionActionPending || isStartGatePending}
                      onClick={() => void handleStopSession()}
                      className="btn-press min-h-[44px] px-5 py-2.5 rounded-xl border text-xs font-bold inline-flex items-center justify-center gap-2 disabled:opacity-50"
                      style={{
                        backgroundColor: 'var(--app-error-soft)',
                        borderColor: 'color-mix(in srgb, var(--app-error) 55%, transparent)',
                        color: 'var(--app-error)',
                      }}
                    >
                      {isSessionActionPending ? (
                        <Loader2 className="w-4 h-4 animate-spin shrink-0" />
                      ) : (
                        <Square className="w-3.5 h-3.5 shrink-0" />
                      )}
                      <span>{isEnglish ? 'Stop Companion Session' : 'Hentikan Sesi'}</span>
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={() => onOpenTikTokConnection?.()}
                    className="btn-press min-h-[44px] px-4 py-2.5 rounded-xl bg-[var(--app-surface-elevated)] hover:bg-[var(--app-surface-hover)] border border-[var(--app-border-strong)] text-[var(--app-text)] text-xs font-semibold inline-flex items-center justify-center gap-2"
                  >
                    <Link2 className="w-3.5 h-3.5 text-[var(--app-accent-text)] shrink-0" />
                    <span>{isEnglish ? 'Configure TikTok' : 'Atur TikTok'}</span>
                  </button>
                </div>
              ) : (
                <div className="grid grid-cols-1 sm:flex sm:flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={
                      isModeBActionPending ||
                      modeBStatus.status === 'live' ||
                      modeBStatus.status === 'host_wait' ||
                      ['starting', 'connecting', 'stopping', 'resharing'].includes(
                        modeBStatus.status
                      )
                    }
                    onClick={() => {
                      if (
                        modeBStatus.status === 'reshare_waiting' ||
                        (modeBStatus.status === 'capture_lost' && modeBStatus.isStreaming)
                      ) {
                        void onRequestModeBReshare?.();
                      } else {
                        void onStartModeBStream?.();
                      }
                    }}
                    className="btn-press min-h-[44px] px-5 py-2.5 rounded-xl bg-[var(--app-accent)] hover:bg-[var(--app-accent-hover)] text-[var(--app-accent-ink)] text-xs font-bold inline-flex items-center justify-center gap-2 disabled:opacity-45 disabled:cursor-not-allowed"
                  >
                    {isModeBActionPending ? (
                      <Loader2 className="w-4 h-4 animate-spin shrink-0" />
                    ) : (
                      <Radio className="w-4 h-4 shrink-0" />
                    )}
                    <span>
                      {isModeBActionPending
                        ? 'Memproses…'
                        : modeBStatus.status === 'live'
                        ? 'Siaran LIVE Aktif'
                        : modeBStatus.status === 'reshare_waiting'
                        ? 'Bagikan Layar Lagi'
                        : modeBStatus.status === 'resharing'
                        ? 'Menyambungkan Layar…'
                        : modeBStatus.status === 'capture_lost'
                        ? 'Bagikan Layar Lagi & Mulai Ulang'
                        : 'Mulai Siaran RTMP (Go Live)'}
                    </span>
                  </button>

                  <button
                    type="button"
                    disabled={isModeBActionPending || !isModeBStoppableStatus(modeBStatus.status)}
                    onClick={() => void onStopModeBStream?.()}
                    className="btn-press min-h-[44px] px-4 py-2.5 rounded-xl border text-xs font-bold inline-flex items-center justify-center gap-2 disabled:opacity-40 disabled:cursor-not-allowed"
                    style={{
                      backgroundColor: 'var(--app-error-soft)',
                      borderColor: 'color-mix(in srgb, var(--app-error) 50%, transparent)',
                      color: 'var(--app-error)',
                    }}
                  >
                    <Square className="w-3.5 h-3.5 shrink-0" />
                    <span>{isEnglish ? 'Stop Broadcast' : 'Hentikan'}</span>
                  </button>

                  {['live', 'host_wait'].includes(modeBStatus.status) && (
                    <button
                      type="button"
                      disabled={isModeBActionPending}
                      onClick={() => void onToggleModeBHostWait?.()}
                      className="btn-press min-h-[44px] px-4 py-2.5 rounded-xl border text-xs font-semibold inline-flex items-center justify-center gap-2 disabled:opacity-40"
                      style={
                        modeBStatus.status === 'host_wait'
                          ? {
                              backgroundColor: 'var(--app-warn-soft)',
                              borderColor:
                                'color-mix(in srgb, var(--app-warn) 55%, transparent)',
                              color: 'var(--app-warn)',
                            }
                          : {
                              backgroundColor: 'var(--app-surface-elevated)',
                              borderColor: 'var(--app-border-strong)',
                              color: 'var(--app-text)',
                            }
                      }
                    >
                      <PauseCircle className="w-3.5 h-3.5 shrink-0" />
                      <span>
                        {modeBStatus.status === 'host_wait'
                          ? 'Lanjutkan Tampilan LIVE'
                          : 'Layar Tunggu Host'}
                      </span>
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={() => onNavigate('settings')}
                    className="btn-press min-h-[44px] px-4 py-2.5 rounded-xl bg-[var(--app-surface-elevated)] hover:bg-[var(--app-surface-hover)] border border-[var(--app-border-strong)] text-[var(--app-text)] text-xs font-semibold inline-flex items-center justify-center gap-2"
                  >
                    <Settings2 className="w-3.5 h-3.5 text-[var(--app-text-muted)] shrink-0" />
                    <span>RTMP Settings</span>
                  </button>
                </div>
              )}

              {/* Unified Hairline Telemetry Matrix (single card, 0 redundancy) */}
              {isModeA ? (
                <div id="mode-a-details" role="tabpanel" className="pt-3.5 border-t border-[var(--app-border)] space-y-3">
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
                    <div className="min-w-0">
                      <div className="text-[11px] text-[var(--app-text-muted)]">Target LIVE</div>
                      <div className="font-bold text-[var(--app-text)] mt-0.5 font-mono-num truncate">
                        {hasValidTargetUsername ? `@${targetUsername}` : 'Belum diatur'}
                      </div>
                      <div className="text-[10px] text-[var(--app-text-muted)] truncate">
                        {tiktokAccount.isLinked ? honestStatus.accountLinked.label : 'OAuth opsional'}
                      </div>
                    </div>

                    <div className="min-w-0">
                      <div className="text-[11px] text-[var(--app-text-muted)]">Sesi Mode A</div>
                      <div
                        className="font-bold mt-0.5 truncate"
                        style={{ color: getToneStyle(honestStatus.modeASession.tone).color }}
                      >
                        {honestStatus.modeASession.label}
                      </div>
                      <div className="text-[10px] text-[var(--app-text-muted)] truncate">
                        {honestStatus.modeASession.detail}
                      </div>
                    </div>

                    <div className="min-w-0">
                      <div className="text-[11px] text-[var(--app-text-muted)]">Room Status</div>
                      <div
                        className="font-bold mt-0.5 truncate"
                        style={{ color: getToneStyle(honestStatus.roomStatus.tone).color }}
                      >
                        {honestStatus.roomStatus.label}
                      </div>
                      <div className="text-[10px] text-[var(--app-text-muted)] truncate">
                        {tiktokAccount.connectionMethod === 'euler'
                          ? 'Via EulerStream'
                          : 'Direct TikTok WS'}
                      </div>
                    </div>

                    <div className="min-w-0">
                      <div className="text-[11px] text-[var(--app-text-muted)]">Event Transport</div>
                      <div
                        className="font-bold mt-0.5 truncate"
                        style={{ color: getToneStyle(honestStatus.eventTransport.tone).color }}
                      >
                        {honestStatus.eventTransport.label}
                      </div>
                      <div className="text-[10px] text-[var(--app-text-muted)] truncate">
                        {honestStatus.eventTransport.detail}
                      </div>
                    </div>
                  </div>

                  <div className="pt-2.5 border-t border-[var(--app-border)] grid grid-cols-3 gap-2 text-xs">
                    <div className="min-w-0">
                      <div className="text-[10px] uppercase tracking-wider text-[var(--app-text-muted)]">
                        {isEnglish ? 'Viewers' : 'Penonton'}
                      </div>
                      <div className="text-sm font-bold font-mono-num text-[var(--app-text)] mt-0.5">
                        {hasLiveRoomNumbers ? tiktokStatus.viewerCount.toLocaleString('en-US') : '—'}
                      </div>
                    </div>
                    <div className="min-w-0">
                      <div className="text-[10px] uppercase tracking-wider text-[var(--app-text-muted)]">
                        Likes
                      </div>
                      <div className="text-sm font-bold font-mono-num text-[var(--app-text)] mt-0.5">
                        {hasLiveRoomNumbers ? tiktokStatus.totalLikeCount.toLocaleString('en-US') : '—'}
                      </div>
                    </div>
                    <div className="min-w-0">
                      <div className="text-[10px] uppercase tracking-wider text-[var(--app-text-muted)]">
                        Room ID
                      </div>
                      <div className="text-xs font-mono-num text-[var(--app-text-secondary)] mt-1 truncate">
                        {hasLiveRoomNumbers && tiktokStatus.roomId
                          ? tiktokStatus.roomId
                          : isEnglish
                          ? 'Unavailable'
                          : '—'}
                      </div>
                    </div>
                  </div>
                </div>
              ) : (
                <div id="mode-b-details" role="tabpanel" className="pt-3.5 border-t border-[var(--app-border)] space-y-2.5">
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
                    <div className="min-w-0">
                      <div className="text-[11px] text-[var(--app-text-muted)]">
                        {isEnglish ? 'Encoder' : 'Status Encoder'}
                      </div>
                      <div
                        className="font-bold mt-0.5 truncate"
                        style={{ color: heroTonePalette.color }}
                      >
                        {heroStatusHeadline}
                      </div>
                    </div>
                    <div className="min-w-0">
                      <div className="text-[11px] text-[var(--app-text-muted)]">
                        {isEnglish ? 'Bitrate' : 'Bitrate Aktual'}
                      </div>
                      <div className="font-mono-num font-bold text-[var(--app-text)] mt-0.5 truncate">
                        {modeBBitrateDisplay}
                      </div>
                      <div className="text-[10px] font-mono-num text-[var(--app-text-muted)] truncate">
                        Target {settings.videoBitrateKbps} kbps
                      </div>
                    </div>
                    <div className="min-w-0">
                      <div className="text-[11px] text-[var(--app-text-muted)]">Ingest RTMP</div>
                      <div
                        className="font-bold mt-0.5 truncate"
                        style={{ color: modeBRtmpCheck.valid ? 'var(--app-ok)' : 'var(--app-warn)' }}
                      >
                        {modeBRtmpCheck.valid
                          ? isEnglish
                            ? 'Ready'
                            : 'Siap'
                          : isEnglish
                          ? 'Incomplete'
                          : 'Belum Lengkap'}
                      </div>
                      <div className="text-[10px] font-mono-num text-[var(--app-text-muted)] truncate">
                        {settings.rtmpServer?.trim() || '—'}
                      </div>
                    </div>
                    <div className="min-w-0">
                      <div className="text-[11px] text-[var(--app-text-muted)]">
                        {isEnglish ? 'Output' : 'Profil Output'}
                      </div>
                      <div className="font-mono-num font-bold text-[var(--app-text)] mt-0.5 truncate">
                        {settings.targetResolution} · {settings.frameRate} FPS
                      </div>
                      <div className="text-[10px] text-[var(--app-text-muted)] truncate">
                        H.264 HW · AAC
                        {isModeBBusy && modeBStatus.activeAudioRoute
                          ? ` · ${
                              modeBStatus.activeAudioRoute === 'mix'
                                ? isEnglish
                                  ? 'Mix'
                                  : 'Campuran'
                                : modeBStatus.activeAudioRoute === 'internal'
                                ? 'Internal'
                                : modeBStatus.audioFallbackActive
                                ? isEnglish
                                  ? 'Mic (Fallback)'
                                  : 'Mic (Fallback)'
                                : isEnglish
                                ? 'Mic'
                                : 'Mikrofon'
                            }`
                          : ''}
                      </div>
                    </div>
                  </div>
                  <p className="text-[11px] text-[var(--app-text-muted)] leading-relaxed pt-2 border-t border-[var(--app-border)]" role="status" aria-live="polite">
                    {modeBStatus.status === 'capture_lost'
                      ? isEnglish
                        ? 'Screen capture stopped by Android or user. Start again or reshare to grant fresh screen permission.'
                        : modeBStatus.message ||
                          'Capture layar dihentikan oleh sistem atau pengguna. Mulai ulang siaran untuk izin layar baru.'
                      : modeBStatus.status === 'reshare_waiting'
                      ? isEnglish
                        ? 'RTMP session remains active. Tap Share Screen Again to restore video frames.'
                        : 'Koneksi RTMP tetap aktif. Ketuk Bagikan Layar Lagi untuk memulihkan tampilan video.'
                      : modeBStatus.message}
                  </p>
                </div>
              )}
            </div>

            {/* Compact Single-Row Active Preset Launcher inside Main Panel */}
            <button
              type="button"
              onClick={() => onNavigate('studio')}
              className="btn-press w-full min-h-[44px] px-3.5 sm:px-5 py-2 border-t border-[var(--app-border)] bg-[var(--app-surface-muted)]/55 hover:bg-[var(--app-surface-hover)] flex items-center justify-between gap-2.5 text-left"
            >
              <div className="flex items-center gap-2 min-w-0 flex-1">
                <span
                  aria-hidden="true"
                  className={`shrink-0 rounded-[3px] border border-[var(--app-accent-border)] bg-[var(--app-accent-soft)] ${
                    isPortraitPreset ? 'w-3 h-4' : 'w-4 h-3'
                  }`}
                />
                <span className="font-display text-xs sm:text-sm font-bold text-[var(--app-text)] truncate min-w-0">
                  {activePreset ? activePreset.name : 'Mobile Gaming (9:16)'}
                </span>
                <span className="text-[11px] font-mono-num text-[var(--app-text-muted)] whitespace-nowrap shrink-0">
                  {activePreset?.canvasOrientation || settings.canvasOrientation || '9:16'} ·{' '}
                  {visibleElementsCount} {isEnglish ? 'elements' : 'elemen'}
                </span>
              </div>
              <span className="inline-flex items-center gap-1 text-xs font-semibold text-[var(--app-accent-text)] whitespace-nowrap shrink-0">
                <span>{t('dash.openStudioBtn')}</span>
                <ArrowRight className="w-3.5 h-3.5 shrink-0" />
              </span>
            </button>
          </section>

          {/* Automatic Floating HUD Lifecycle Card (Mode A & Mode B) */}
          {(() => {
            const hudDisabledInSettings = settings.hudEnabled === false;
            const hudModeBBadge =
              modeBStatus.status === 'reshare_waiting' || modeBStatus.status === 'resharing'
                ? isEnglish
                  ? 'Active · Waiting Reshare'
                  : 'Aktif · Menunggu Reshare'
                : modeBStatus.status === 'host_wait'
                ? isEnglish
                  ? 'Active · Host Wait Screen'
                  : 'Aktif · Layar Tunggu Host'
                : modeBStatus.status === 'connecting' || modeBStatus.status === 'starting'
                ? isEnglish
                  ? 'Active · Reconnecting RTMP'
                  : 'Aktif · Menyambung RTMP'
                : isHudVisible
                ? isEnglish
                  ? 'Active on Screen'
                  : 'HUD Aktif di Layar'
                : isEnglish
                ? 'Auto-Starts on LIVE'
                : 'Otomatis Saat LIVE';

            const hudStatusLabel = hudDisabledInSettings
              ? isEnglish
                ? 'Disabled in Settings'
                : 'Nonaktif di Pengaturan'
              : isStartGatePending
              ? isEnglish
                ? 'Checking Permissions…'
                : 'Memeriksa Izin…'
              : isModeA
              ? isHudVisible
                ? t('dash.hudActive')
                : isEnglish
                ? 'Auto-Starts on LIVE'
                : 'Otomatis Saat LIVE'
              : isModeBBusy || isHudVisible
              ? hudModeBBadge
              : isEnglish
              ? 'Auto-Starts on LIVE'
              : 'Otomatis Saat LIVE';

            const hudBadgeTone: SemanticTone = hudDisabledInSettings
              ? 'off'
              : isHudVisible || (!isModeA && isModeBBusy)
              ? 'ok'
              : isStartGatePending
              ? 'warn'
              : 'off';
            const hudBadgeStyle = getToneStyle(hudBadgeTone);

            const hudLifecycleNote = hudDisabledInSettings
              ? isEnglish
                ? 'Floating HUD is turned off in Settings. Turn it back on in Settings > Floating HUD if you want automatic overlay controls during LIVE.'
                : 'Floating HUD dimatikan di Pengaturan. Aktifkan lagi di Pengaturan > Floating HUD jika ingin kontrol overlay otomatis saat LIVE.'
              : isModeA
              ? isHudVisible
                ? isEnglish
                  ? 'Floating HUD started automatically with Mode A Companion and will hide when you stop the session.'
                  : 'Floating HUD aktif otomatis bersama Mode A Companion dan akan bersembunyi saat sesi dihentikan.'
                : isEnglish
                ? 'Floating HUD starts automatically after Companion starts (Overlay permission verified at Start LIVE) and hides automatically when stopped.'
                : 'Floating HUD muncul otomatis setelah Sesi Companion dimulai (izin Overlay diverifikasi saat Mulai) dan otomatis tutup saat berhenti.'
              : isModeBBusy || isHudVisible
              ? isEnglish
                ? 'Floating HUD stays visible while Mode B is starting, live, waiting on host screen, reconnecting, or waiting for reshare, and hides when broadcast ends.'
                : 'Floating HUD tetap aktif selama Mode B live, layar tunggu, reconnect, atau menunggu reshare, lalu otomatis tutup saat siaran berakhir.'
              : isEnglish
              ? 'Floating HUD starts automatically once native Mode B Go Live begins and hides automatically when broadcast ends.'
              : 'Floating HUD muncul otomatis saat Go Live Mode B diterima Android dan otomatis bersembunyi ketika siaran berhenti.';

            return (
              <section className="rounded-2xl bg-[var(--app-surface)] border border-[var(--app-border)] p-3.5 sm:p-4 space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <Layers className="w-4 h-4 text-[var(--app-accent-text)] shrink-0" />
                    <h3 className="font-display text-sm font-bold text-[var(--app-text)] truncate">
                      {isEnglish ? 'Automatic Floating HUD' : 'Floating HUD Otomatis'}
                    </h3>
                  </div>
                  <span
                    className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-lg border text-[11px] font-semibold shrink-0"
                    style={{
                      color: hudBadgeStyle.color,
                      backgroundColor: hudBadgeStyle.backgroundColor,
                      borderColor: hudBadgeStyle.borderColor,
                    }}
                  >
                    <span
                      className="w-1.5 h-1.5 rounded-full shrink-0"
                      style={{ backgroundColor: hudBadgeStyle.dotColor }}
                    />
                    <span>{hudStatusLabel}</span>
                  </span>
                </div>

                <p className="text-xs text-[var(--app-text-secondary)] leading-relaxed">
                  {hudLifecycleNote}
                </p>

                <div className="pt-2 border-t border-[var(--app-border)] text-[11px] flex flex-wrap items-center justify-between gap-2 text-[var(--app-text-muted)]">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <Smartphone className="w-3.5 h-3.5 shrink-0" />
                    <span className="truncate font-mono-num">
                      {lastHudClickTime
                        ? `Sentuhan bubble terdeteksi (${lastHudClickTime})`
                        : `${settings.hudButtonSize ?? 48}dp · ${settings.hudOpacity ?? 92}% · ${
                            (settings.hudPosition ?? 'right') === 'left'
                              ? isEnglish
                                ? 'Left'
                                : 'Kiri'
                              : isEnglish
                              ? 'Right'
                              : 'Kanan'
                          }`}
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => onNavigate('settings')}
                    className="btn-press min-h-[36px] px-2.5 rounded-lg text-[11px] font-semibold text-[var(--app-accent-text)] hover:bg-[var(--app-accent-soft)] inline-flex items-center shrink-0"
                  >
                    {isEnglish ? 'HUD Appearance' : 'Tampilan HUD'}
                  </button>
                </div>
              </section>
            );
          })()}

          {/* Mode B Broadcast Audio Source Card */}
          {!isModeA && (
            <section className="rounded-2xl bg-[var(--app-surface)] border border-[var(--app-border)] p-3.5 sm:p-4 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <h3 className="font-display text-sm font-bold text-[var(--app-text)] flex items-center gap-2">
                  <Sliders className="w-4 h-4 text-[var(--app-accent-text)] shrink-0" />
                  <span>{isEnglish ? 'Broadcast Audio Source' : 'Sumber Audio Siaran Mode B'}</span>
                </h3>
                <span className="text-[10px] font-mono-num text-[var(--app-text-muted)]">
                  Android 10+
                </span>
              </div>

              <div
                className="grid grid-cols-3 gap-2"
                role="group"
                aria-label={isEnglish ? 'Select Mode B audio source' : 'Pilih sumber audio Mode B'}
              >
                {[
                  {
                    value: 'mix' as const,
                    label: isEnglish ? 'Mixed' : 'Campuran',
                    detail: isEnglish ? 'Sys + Mic' : 'Sistem + Mic',
                  },
                  {
                    value: 'internal' as const,
                    label: 'Internal',
                    detail: 'Android 10+',
                  },
                  {
                    value: 'microphone' as const,
                    label: isEnglish ? 'Mic' : 'Mikrofon',
                    detail: isEnglish ? 'Mic only' : 'Mic saja',
                  },
                ].map((option) => {
                  const selected = modeBAudioSource === option.value;
                  return (
                    <button
                      key={option.value}
                      type="button"
                      aria-pressed={selected}
                      disabled={isModeBActionPending || isModeBBusy}
                      onClick={() =>
                        void onUpdateSettings?.({
                          ...settings,
                          modeBAudioSource: option.value,
                        })
                      }
                      className={`btn-press min-h-[48px] min-w-0 rounded-xl border px-2.5 py-2 text-left disabled:opacity-50 ${
                        selected
                          ? 'bg-[var(--app-surface-elevated)] border-[var(--app-accent-border)] text-[var(--app-text)]'
                          : 'bg-[var(--app-surface-muted)] border-[var(--app-border)] text-[var(--app-text-muted)] hover:text-[var(--app-text-secondary)]'
                      }`}
                    >
                      <span
                        className={`flex items-center justify-between gap-1 text-xs font-bold truncate ${
                          selected ? 'text-[var(--app-accent-text)]' : ''
                        }`}
                      >
                        <span className="truncate">{option.label}</span>
                        {selected && (
                          <span
                            aria-hidden="true"
                            className="w-1.5 h-1.5 rounded-full bg-[var(--app-accent)] shrink-0"
                          />
                        )}
                      </span>
                      <span className="block text-[10px] text-[var(--app-text-muted)] mt-0.5 truncate">
                        {option.detail}
                      </span>
                    </button>
                  );
                })}
              </div>

              {(modeBStatus.audioFallbackActive ||
                (modeBStatus.requestedAudioSource === 'mix' &&
                  modeBStatus.activeAudioRoute === 'microphone')) && (
                <div
                  role="alert"
                  className="rounded-xl border px-3 py-2 text-[11px] leading-relaxed flex items-start gap-2"
                  style={{
                    color: 'var(--app-warn)',
                    backgroundColor: 'var(--app-warn-soft)',
                    borderColor: 'color-mix(in srgb, var(--app-warn) 38%, transparent)',
                  }}
                >
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                  <div className="min-w-0">
                    <span className="font-bold">
                      {isEnglish
                        ? 'Fallback Active: Microphone Only'
                        : 'Fallback Aktif: Memakai Mikrofon Saja'}
                    </span>
                    <span className="block text-[var(--app-text-secondary)] mt-0.5">
                      {modeBStatus.audioFallbackReason ||
                        (isEnglish
                          ? 'Android system playback capture was unavailable for Mixed mode; broadcast audio is currently captured from microphone only.'
                          : 'Audio capture sistem Android tidak tersedia untuk mode Campuran; audio siaran saat ini hanya berasal dari mikrofon.')}
                    </span>
                  </div>
                </div>
              )}

              {activePreset?.backgroundUri && (
                <p
                  className="pt-2 border-t border-[var(--app-border)] text-[11px] leading-relaxed text-[var(--app-text-secondary)]"
                  role="note"
                >
                  Mode B menampilkan background lokal di bawah layer Tangkapan Layar. Pastikan elemen Tangkapan Layar berada pada layer paling bawah di Studio (Crop Fit &amp; rotasi 0°/90°/180°/270°).
                </p>
              )}
            </section>
          )}
        </div>

        {/* Right 4 Cols — Instant 2x2 Permission Readiness */}
        <aside className="lg:col-span-4 space-y-3.5 min-w-0">
          {/* Instant 2x2 Hardware & Permission Readiness (no collapsed blind accordion) */}
          <section className="rounded-2xl bg-[var(--app-surface)] border border-[var(--app-border)] p-3.5 sm:p-4 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 min-w-0">
                <ShieldAlert className="w-4 h-4 text-[var(--app-accent-text)] shrink-0" />
                <h3 className="font-display text-sm font-bold text-[var(--app-text)] truncate">
                  {t('dash.hardwareStatus')}
                </h3>
              </div>

              <button
                type="button"
                disabled={isReadinessChecking}
                onClick={() => void handleRunReadinessCheck()}
                className="btn-press min-h-[44px] px-3 rounded-xl bg-[var(--app-surface-muted)] hover:bg-[var(--app-surface-hover)] border border-[var(--app-border-strong)] text-[11px] font-semibold text-[var(--app-text)] inline-flex items-center gap-1.5 shrink-0 disabled:opacity-50"
              >
                <RefreshCw
                  className={`w-3.5 h-3.5 shrink-0 ${isReadinessChecking ? 'animate-spin' : ''}`}
                />
                <span>{isEnglish ? 'Check' : 'Periksa'}</span>
              </button>
            </div>

            <div className="grid grid-cols-2 gap-2 text-xs">
              {readinessRows.map((row) => (
                <div
                  key={row.id}
                  className="p-2.5 rounded-xl bg-[var(--app-surface-muted)] border border-[var(--app-border)] min-w-0"
                >
                  <div className="text-[10px] text-[var(--app-text-muted)] truncate">
                    {row.label}
                  </div>
                  <div
                    className="font-mono-num text-[11px] font-bold mt-0.5 truncate"
                    style={{ color: getToneStyle(row.tone).color }}
                  >
                    {row.value}
                  </div>
                </div>
              ))}
            </div>

            <div className="pt-1 border-t border-[var(--app-border)] flex items-center justify-between gap-2">
              {onOpenPermissionSetup ? (
                <button
                  type="button"
                  onClick={onOpenPermissionSetup}
                  className="btn-press min-h-[44px] px-2 -ml-2 rounded-lg text-xs font-semibold text-[var(--app-text-secondary)] hover:bg-[var(--app-surface-hover)] inline-flex items-center shrink-0"
                >
                  {isEnglish ? 'Setup Wizard' : 'Panduan Izin'}
                </button>
              ) : (
                <span className="text-[10px] text-[var(--app-text-muted)] truncate">
                  {isEnglish ? 'Verified runtime status only' : 'Status izin & runtime aktual'}
                </span>
              )}
              <button
                type="button"
                onClick={() => onNavigate('settings')}
                className="btn-press min-h-[44px] px-2 -mr-2 rounded-lg text-xs font-semibold text-[var(--app-accent-text)] hover:bg-[var(--app-accent-soft)] inline-flex items-center shrink-0"
              >
                {t('dash.managePerm')}
              </button>
            </div>
          </section>
        </aside>
      </div>
    </div>
  );
};
