import React, { useState, useEffect, useMemo, useRef } from 'react';
import {
  DeckTelemetry,
  DeckButton,
  DeckPage,
  DeckPairingData,
  ConnectedRemoteDevice,
  AppSettings,
  StudioPreset,
  OperatingMode,
  isModeAOperatingMode,
} from '../types';
import {
  streamDeckService,
  DEFAULT_DECK_PAGES,
  DEFAULT_DECK_BUTTONS,
  isDeckCommandSupportedOnHost,
  resolveAdjacentPresetId,
  resolveDeckScenePreset,
  parseLanHostTarget,
  isBrowserLanRemoteRestricted,
  type LanRemoteSessionState,
} from '../services/streamDeckService';
import { generateQrCode } from '../services/qrCode';
import { showInAppNotice } from '../services/uiNotice';
import {
  Smartphone,
  Tv,
  Radio,
  Mic,
  MicOff,
  Volume2,
  VolumeX,
  Play,
  Pause,
  SkipBack,
  SkipForward,
  ShieldAlert,
  Layers,
  Sparkles,
  Megaphone,
  Bell,
  BellRing,
  Gift,
  Heart,
  QrCode,
  Wifi,
  WifiOff,
  CheckCircle2,
  Copy,
  RefreshCw,
  Sliders,
  Monitor,
  Activity,
  Battery,
  Flame,
  MessageSquare,
  Gamepad2,
  Eye,
  X,
} from 'lucide-react';

interface StreamDeckViewProps {
  settings: AppSettings;
  activePreset: StudioPreset | null;
  presets: StudioPreset[];
  operatingMode: OperatingMode;
  onSelectPreset: (presetId: string) => void;
  onSelectMode: (mode: OperatingMode) => void;
  onToggleLive?: () => void | Promise<void>;
  onToggleMicMute?: () => void | Promise<void>;
  onToggleAudioMute?: () => void;
  onToggleOverlayHud?: () => void | Promise<void>;
  onTriggerEmergencyBlank?: () => void | Promise<void>;
  onTriggerEvent?: (type: string, detail: string, amount?: number) => void;
  onPlaySound?: (soundId: string) => void;
  onToggleMusic?: () => void;
  onSkipMusic?: () => void;
  onPrevMusic?: () => void;
  isStreaming?: boolean;
  streamDurationSec?: number;
  liveBitrateKbps?: number;
  viewerCount?: number;
  micMuted?: boolean;
  overlayActive?: boolean;
  musicMuted?: boolean;
  musicNowPlaying?: string;
  musicIsPlaying?: boolean;
}

export const StreamDeckView: React.FC<StreamDeckViewProps> = ({
  settings,
  activePreset,
  presets,
  operatingMode,
  onSelectPreset,
  onSelectMode,
  onToggleLive,
  onToggleMicMute,
  onToggleAudioMute,
  onToggleOverlayHud,
  onTriggerEmergencyBlank,
  onTriggerEvent,
  onPlaySound,
  onToggleMusic,
  onSkipMusic,
  onPrevMusic,
  isStreaming = false,
  streamDurationSec = 0,
  liveBitrateKbps,
  viewerCount = 0,
  micMuted = false,
  overlayActive = false,
  musicMuted = false,
  musicNowPlaying,
  musicIsPlaying = false,
}) => {
  const [role, setRole] = useState<'host' | 'remote'>('host');
  const [pairingData, setPairingData] = useState<DeckPairingData | null>(null);
  const [connectedDevices, setConnectedDevices] = useState<ConnectedRemoteDevice[]>([]);
  const [telemetry, setTelemetry] = useState<DeckTelemetry>({
    isStreaming,
    streamDurationSec: 0,
    fps: settings.frameRate,
    bitrateKbps: liveBitrateKbps ?? settings.videoBitrateKbps,
    cpuPercent: null,
    batteryPercent: null,
    deviceTempC: null,
    activePresetName: activePreset?.name || 'Belum dipilih',
    micMuted,
    audioMuted: musicMuted,
    musicNowPlaying: musicNowPlaying || 'Belum memutar musik',
    musicIsPlaying,
    viewerCount,
  });

  const [pages, setPages] = useState<DeckPage[]>(DEFAULT_DECK_PAGES);
  const [activePageId, setActivePageId] = useState<string>('page_main');
  const [buttons, setButtons] = useState<DeckButton[]>(DEFAULT_DECK_BUTTONS);

  const [remoteMode, setRemoteMode] = useState<'lan' | 'local_tab'>('lan');
  const [remoteHostIp, setRemoteHostIp] = useState('');
  const [remotePort, setRemotePort] = useState('38420');
  const [remotePinOrToken, setRemotePinOrToken] = useState('');
  const [remoteExpectedFingerprint, setRemoteExpectedFingerprint] = useState('');
  const [remoteDeviceName, setRemoteDeviceName] = useState('HP Remote Pengendali');
  const [remoteConnecting, setRemoteConnecting] = useState(false);

  const [remoteConnected, setRemoteConnected] = useState(false);
  const [remoteReconnecting, setRemoteReconnecting] = useState(false);
  const [remoteTokenDraft, setRemoteTokenDraft] = useState('');
  const [remoteStatusMessage, setRemoteStatusMessage] = useState<string | null>(null);
  const [remoteSecurityState, setRemoteSecurityState] = useState<{
    fingerprintVerified?: boolean;
    hostFingerprint?: string;
    securityProtocol?: 'SYNTXRR-LAN-E2EE-v1' | 'LOCAL_TAB_ONLY';
  }>({});
  const [lastActionStatus, setLastActionStatus] = useState<{
    id: string;
    status: 'pending' | 'success' | 'error';
    label?: string;
  } | null>(null);

  const [hostLogs, setHostLogs] = useState<
    { id: string; time: string; text: string; success: boolean }[]
  >([]);

  const [mobileSheet, setMobileSheet] = useState<'pairing' | 'logs' | null>(null);

  const qrMatrix = useMemo(() => {
    if (
      pairingData?.transportMode === 'native_android_lan' &&
      pairingData?.lanReachable &&
      pairingData?.url
    ) {
      try {
        return generateQrCode(pairingData.url);
      } catch {
        return null;
      }
    }
    return null;
  }, [pairingData?.transportMode, pairingData?.lanReachable, pairingData?.url]);

  useEffect(() => {
    if (role !== 'host') return;
    const synced: Partial<DeckTelemetry> = {
      isStreaming,
      streamDurationSec,
      fps: settings.frameRate,
      bitrateKbps: liveBitrateKbps ?? settings.videoBitrateKbps,
      cpuPercent: null,
      batteryPercent: null,
      deviceTempC: null,
      activePresetName: activePreset?.name || 'Belum dipilih',
      micMuted,
      audioMuted: musicMuted,
      musicNowPlaying: musicNowPlaying || 'Belum memutar musik',
      musicIsPlaying,
      viewerCount,
    };
    setTelemetry((prev) => ({ ...prev, ...synced }));
    streamDeckService.updateTelemetry(synced);
  }, [
    role,
    isStreaming,
    streamDurationSec,
    liveBitrateKbps,
    settings.frameRate,
    settings.videoBitrateKbps,
    activePreset?.name,
    micMuted,
    musicMuted,
    musicNowPlaying,
    musicIsPlaying,
    viewerCount,
  ]);

  const executeHostCommand = async (
    command: DeckButton['command'],
    payload?: any,
  ): Promise<string> => {
    switch (command) {
      case 'toggle_live':
        if (!onToggleLive) throw new Error('Kontrol mulai/stop siaran belum tersedia.');
        await onToggleLive();
        return isStreaming ? 'Menghentikan siaran LIVE' : 'Memulai sesi LIVE';
      case 'mute_mic':
        if (!onToggleMicMute) throw new Error('Kontrol mute mikrofon belum tersedia.');
        await onToggleMicMute();
        return micMuted ? 'Mengaktifkan mikrofon' : 'Membisukan mikrofon';
      case 'mute_audio':
        if (!onToggleAudioMute) throw new Error('Kontrol mute master audio belum tersedia.');
        onToggleAudioMute();
        return musicMuted ? 'Mengaktifkan master audio' : 'Membisukan master audio';
      case 'toggle_overlay':
        if (!onToggleOverlayHud) throw new Error('Kontrol Floating HUD belum tersedia.');
        await onToggleOverlayHud();
        return overlayActive ? 'Menutup Floating HUD' : 'Membuka Floating HUD';
      case 'emergency_blank':
        if (!onTriggerEmergencyBlank) throw new Error('Kontrol blackout darurat belum tersedia.');
        await onTriggerEmergencyBlank();
        return 'Mengaktifkan / Toggle Blackout Darurat';
      case 'music_play_pause':
        if (!onToggleMusic) throw new Error('Kontrol putar/jeda musik belum tersedia.');
        onToggleMusic();
        return 'Musik Play/Pause';
      case 'music_skip':
        if (!onSkipMusic) throw new Error('Kontrol skip lagu belum tersedia.');
        onSkipMusic();
        return 'Skip Lagu Musik';
      case 'music_prev':
        if (!onPrevMusic) throw new Error('Kontrol lagu sebelumnya belum tersedia.');
        onPrevMusic();
        return 'Lagu Sebelumnya';
      case 'switch_scene': {
        if (payload?.direction === 'prev' || payload?.direction === 'next') {
          const targetId = resolveAdjacentPresetId(
            presets,
            activePreset?.id,
            payload.direction,
          );
          if (!targetId) {
            throw new Error('Tidak ada preset scene lain yang tersedia.');
          }
          const matchedPreset = presets.find((p) => p.id === targetId);
          onSelectPreset(targetId);
          return `Pindah ke Preset: ${matchedPreset?.name || targetId}`;
        }
        if (payload?.presetId) {
          const matchedPreset = resolveDeckScenePreset(presets, payload);
          if (!matchedPreset) {
            throw new Error(
              `Preset "${payload.name || payload.presetId}" tidak ditemukan di Studio.`,
            );
          }
          onSelectPreset(matchedPreset.id);
          return `Pindah ke Preset: ${matchedPreset.name || matchedPreset.id}`;
        }
        throw new Error('Target preset scene tidak ditentukan.');
      }
      case 'switch_mode': {
        const nextMode = isModeAOperatingMode(operatingMode)
          ? 'MODE_B_STREAMING_ENCODER'
          : 'MODE_A_TIKTOK_COMPANION';
        onSelectMode(nextMode);
        return `Beralih ke mode: ${nextMode}`;
      }
      case 'play_soundboard':
        if (!onPlaySound || !payload?.soundId) {
          throw new Error('Kontrol Soundboard atau target ID suara belum tersedia.');
        }
        onPlaySound(payload.soundId);
        return `Putar SFX: ${payload?.name || payload?.soundId}`;
      case 'trigger_event':
        if (!onTriggerEvent || !payload?.type) {
          throw new Error('Kontrol simulasi event belum tersedia.');
        }
        onTriggerEvent(payload.type, payload.detail || '', payload.amount);
        return `Simulasi Event: ${payload?.type}`;
      default:
        throw new Error(`Perintah '${command}' belum didukung melalui Stream Deck.`);
    }
  };

  const executeHostCommandRef = useRef(executeHostCommand);
  executeHostCommandRef.current = executeHostCommand;

  useEffect(() => {
    if (role === 'host') {
      let active = true;
      setPages(DEFAULT_DECK_PAGES);
      setButtons(DEFAULT_DECK_BUTTONS);

      void streamDeckService
        .startHostSession('Android Streaming Master', {
          pages: DEFAULT_DECK_PAGES,
          buttons: DEFAULT_DECK_BUTTONS,
        })
        .then((data) => {
          if (active) setPairingData(data);
        });

      const unsubDevices = streamDeckService.onRemoteDevicesChange((devices) => {
        setConnectedDevices(devices);
      });

      const unsubCommand = streamDeckService.onCommand((packet, reply) => {
        const timeStr = new Date().toLocaleTimeString('id-ID');

        if (!isDeckCommandSupportedOnHost(packet.command)) {
          const unsupportedMsg = `Perintah '${packet.command}' belum didukung melalui Stream Deck.`;
          reply({
            messageId: packet.messageId,
            status: 'FAILED',
            timestamp: Date.now(),
            error: unsupportedMsg,
          });
          setHostLogs((prev) => [
            { id: packet.messageId, time: timeStr, text: unsupportedMsg, success: false },
            ...prev.slice(0, 19),
          ]);
          return;
        }

        void executeHostCommandRef
          .current(packet.command, packet.payload)
          .then((logMessage) => {
            reply({
              messageId: packet.messageId,
              status: 'SUCCESS',
              timestamp: Date.now(),
            });
            setHostLogs((prev) => [
              { id: packet.messageId, time: timeStr, text: logMessage, success: true },
              ...prev.slice(0, 19),
            ]);
          })
          .catch((err: unknown) => {
            const message =
              err instanceof Error ? err.message : 'Gagal mengeksekusi perintah di host';
            reply({
              messageId: packet.messageId,
              status: 'FAILED',
              timestamp: Date.now(),
              error: message,
            });
            setHostLogs((prev) => [
              { id: packet.messageId, time: timeStr, text: message, success: false },
              ...prev.slice(0, 19),
            ]);
          });
      });

      return () => {
        active = false;
        unsubDevices();
        unsubCommand();
        streamDeckService.stopHost();
      };
    }

    const unsubTelemetry = streamDeckService.onTelemetry((t) => {
      setTelemetry(t);
    });
    const unsubRemoteState = streamDeckService.onRemoteConnectionChange((st: LanRemoteSessionState) => {
      setRemoteConnected(st.connected);
      setRemoteReconnecting(Boolean(st.reconnecting));
      setRemoteSecurityState({
        fingerprintVerified: st.fingerprintVerified,
        hostFingerprint: st.hostFingerprint,
        securityProtocol: st.securityProtocol,
      });
      if (st.pages && st.pages.length > 0) setPages(st.pages);
      if (st.buttons && st.buttons.length > 0) setButtons(st.buttons);
      if (st.error) {
        setRemoteStatusMessage(st.error);
      } else if (st.connected && st.hostIp && st.fingerprintVerified) {
        setRemoteStatusMessage(
          `Terhubung ke Host LAN ${st.hostDeviceName || ''} (${st.hostIp}:${st.port}) · E2EE · Host Terverifikasi`,
        );
      } else if (st.connected) {
        setRemoteStatusMessage('Terhubung melalui BroadcastChannel tab browser lokal.');
      }
    });

    return () => {
      unsubTelemetry();
      unsubRemoteState();
      streamDeckService.disconnectRemote();
    };
  }, [role]);

  const handleExecuteButton = async (btn: DeckButton) => {
    setLastActionStatus({ id: btn.id, status: 'pending', label: btn.label });

    try {
      if (role === 'remote') {
        const ack = await streamDeckService.sendCommand(btn.command, btn.payload);
        if (ack.status === 'SUCCESS') {
          setLastActionStatus({ id: btn.id, status: 'success', label: btn.label });
        } else {
          setLastActionStatus({ id: btn.id, status: 'error', label: ack.error || 'Ditolak' });
          showInAppNotice({
            tone: 'warn',
            title: 'Perintah Ditolak Host',
            message: ack.error || `Status: ${ack.status}`,
          });
        }
      } else {
        if (!isDeckCommandSupportedOnHost(btn.command)) {
          const unsupportedMsg = `Perintah "${btn.label}" belum dihubungkan ke kontrol live/native dari Stream Deck.`;
          setHostLogs((prev) => [
            {
              id: `local_err_${Date.now()}`,
              time: new Date().toLocaleTimeString('id-ID'),
              text: unsupportedMsg,
              success: false,
            },
            ...prev.slice(0, 19),
          ]);
          setLastActionStatus({ id: btn.id, status: 'error', label: 'Belum didukung' });
          showInAppNotice({
            tone: 'warn',
            title: 'Tombol Belum Didukung',
            message: unsupportedMsg,
          });
          return;
        }
        const message = await executeHostCommand(btn.command, btn.payload);
        setHostLogs((prev) => [
          {
            id: `local_${Date.now()}`,
            time: new Date().toLocaleTimeString('id-ID'),
            text: `Deck: ${message}`,
            success: true,
          },
          ...prev.slice(0, 19),
        ]);
        setLastActionStatus({ id: btn.id, status: 'success', label: btn.label });
      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Gagal mengirim';
      setLastActionStatus({ id: btn.id, status: 'error', label: message });
      showInAppNotice({
        tone: 'warn',
        title: 'Aksi Deck Gagal',
        message,
      });
    } finally {
      window.setTimeout(() => {
        setLastActionStatus(null);
      }, 1200);
    }
  };

  const handleHostInputChange = (value: string) => {
    setRemoteHostIp(value);
    if (/^https?:\/\//i.test(value.trim())) {
      const parsed = parseLanHostTarget(value, Number(remotePort || 38420));
      if (parsed.hostIp) setRemoteHostIp(parsed.hostIp);
      if (parsed.port) setRemotePort(String(parsed.port));
      if (parsed.expectedFingerprint) {
        setRemoteExpectedFingerprint(parsed.expectedFingerprint);
      }
    }
  };

  const handleConnectLanRemote = async () => {
    setRemoteConnecting(true);
    setRemoteStatusMessage(null);
    try {
      const rawPinOrToken = remotePinOrToken.trim();
      const isToken = rawPinOrToken.toLowerCase().startsWith('tok_');
      const parsed = parseLanHostTarget(
        remoteHostIp,
        Number(remotePort || 38420),
        remoteExpectedFingerprint,
      );
      if (!parsed.expectedFingerprint) {
        throw new Error(
          'Fingerprint Host LAN wajib dikonfirmasi. Tempel URL QR Host atau salin Fingerprint Host lengkap dari layar Host.',
        );
      }
      const state = await streamDeckService.connectLanRemote({
        hostIp: parsed.hostIp,
        port: parsed.port,
        ...(isToken ? { token: rawPinOrToken } : { pin: rawPinOrToken }),
        expectedFingerprint: parsed.expectedFingerprint,
        deviceName: remoteDeviceName.trim() || 'HP Remote Pengendali',
      });
      setRemoteConnected(state.connected);
      setRemoteSecurityState({
        fingerprintVerified: state.fingerprintVerified,
        hostFingerprint: state.hostFingerprint,
        securityProtocol: state.securityProtocol,
      });
      setRemoteStatusMessage(
        `Terhubung ke Host LAN ${state.hostDeviceName} (${state.hostIp}:${state.port}) · E2EE · Host Terverifikasi`,
      );
      showInAppNotice({
        tone: 'success',
        title: 'Remote LAN Terhubung',
        message: `Koneksi terenkripsi E2EE ke ${state.hostDeviceName} aktif dengan Fingerprint Host terverifikasi.`,
      });
    } catch (err: unknown) {
      const message =
        err instanceof Error ? err.message : 'Gagal terhubung ke server LAN Host.';
      setRemoteConnected(false);
      setRemoteStatusMessage(message);
      showInAppNotice({
        tone: 'warn',
        title: 'Pairing LAN Gagal',
        message,
      });
    } finally {
      setRemoteConnecting(false);
    }
  };

  const handleConnectRemoteDirect = (explicitToken?: string) => {
    const token = (explicitToken ?? remoteTokenDraft).trim();
    if (!token) {
      setRemoteStatusMessage('Masukkan token pairing dari tab Host untuk terhubung.');
      showInAppNotice({
        tone: 'warn',
        title: 'Token Pairing Kosong',
        message: 'Salin Token Pairing dari Host Siaran dan tempelkan sebelum menghubungkan.',
      });
      return;
    }
    streamDeckService.connectAsRemote(token, 'Tab Remote Sekunder');
    setRemoteConnected(true);
    setRemoteTokenDraft(token);
    setRemoteStatusMessage('Terhubung ke Host melalui BroadcastChannel tab browser yang sama.');
  };

  const copyTextWithNotice = (value: string | undefined, label: string) => {
    if (!value) return;
    if (navigator.clipboard?.writeText) {
      navigator.clipboard
        .writeText(value)
        .then(() => {
          showInAppNotice({
            tone: 'success',
            title: `${label} Disalin`,
            message: `${label} berhasil disalin ke clipboard.`,
          });
        })
        .catch(() => {
          showInAppNotice({
            tone: 'warn',
            title: 'Gagal Menyalin',
            message: `Browser menolak akses clipboard. Salin ${label.toLowerCase()} secara manual.`,
          });
        });
    } else {
      showInAppNotice({
        tone: 'warn',
        title: 'Clipboard Tidak Tersedia',
        message: `Salin ${label.toLowerCase()} secara manual dari layar.`,
      });
    }
  };

  const activePageButtons = buttons.filter((b) => b.pageId === activePageId);
  const isNativeLanActive = pairingData?.transportMode === 'native_android_lan';
  const browserLanRestricted = isBrowserLanRemoteRestricted();

  const renderIcon = (iconName: string, className = 'w-5 h-5') => {
    switch (iconName) {
      case 'Radio':
        return <Radio className={className} />;
      case 'Mic':
        return telemetry.micMuted ? (
          <MicOff className={`${className} text-rose-400`} />
        ) : (
          <Mic className={className} />
        );
      case 'VolumeX':
        return telemetry.audioMuted ? (
          <VolumeX className={`${className} text-rose-400`} />
        ) : (
          <Volume2 className={className} />
        );
      case 'Play':
        return telemetry.musicIsPlaying ? (
          <Pause className={className} />
        ) : (
          <Play className={className} />
        );
      case 'SkipBack':
        return <SkipBack className={className} />;
      case 'SkipForward':
        return <SkipForward className={className} />;
      case 'ShieldAlert':
        return <ShieldAlert className={className} />;
      case 'Monitor':
        return <Monitor className={className} />;
      case 'Eye':
        return <Eye className={className} />;
      case 'Gamepad2':
        return <Gamepad2 className={className} />;
      case 'MessageSquare':
        return <MessageSquare className={className} />;
      case 'Music2':
        return <Sparkles className={className} />;
      case 'Layers':
        return <Layers className={className} />;
      case 'Megaphone':
        return <Megaphone className={className} />;
      case 'Bell':
        return <Bell className={className} />;
      case 'BellRing':
        return <BellRing className={className} />;
      case 'Gift':
        return <Gift className={className} />;
      case 'Heart':
        return <Heart className={className} />;
      default:
        return <Sparkles className={className} />;
    }
  };

  const renderPairingStationContent = () => (
    <div className="space-y-4">
      {qrMatrix && pairingData?.url ? (
        <div className="flex flex-col items-center justify-center p-4 bg-white rounded-2xl max-w-[232px] mx-auto">
          <svg
            viewBox={`0 0 ${qrMatrix.size + 4} ${qrMatrix.size + 4}`}
            className="w-40 h-40"
            shapeRendering="crispEdges"
            role="img"
            aria-label={`QR Code URL LAN ${pairingData.url}`}
          >
            <rect width={qrMatrix.size + 4} height={qrMatrix.size + 4} fill="#ffffff" />
            <g fill="#111827">
              {qrMatrix.modules.flatMap((row, r) =>
                row.map((cell, c) =>
                  cell ? <rect key={`${r}_${c}`} x={c + 2} y={r + 2} width={1} height={1} /> : null,
                ),
              )}
            </g>
          </svg>
          <div className="text-[11px] font-mono-num font-bold text-neutral-900 mt-1.5 text-center break-all">
            {pairingData.url}
          </div>
          <div className="text-xs font-mono-num font-bold text-neutral-900 mt-0.5">
            PIN: {pairingData.pairingPin}
          </div>
        </div>
      ) : (
        <div className="p-3.5 rounded-xl bg-[var(--app-surface-muted)] border border-[var(--app-border)] text-xs space-y-2">
          <div className="font-bold text-[var(--app-text)] flex items-center justify-between gap-2">
            <span>
              {isNativeLanActive
                ? 'Alamat IP Wi-Fi / LAN Tidak Terdeteksi'
                : 'Mode Browser Web (Tanpa Server TCP LAN)'}
            </span>
            <span className="font-mono-num text-[var(--app-accent-text)]">
              PIN: {pairingData?.pairingPin || '—'}
            </span>
          </div>
          <p className="text-[11px] text-[var(--app-text-muted)] leading-relaxed">
            {isNativeLanActive
              ? 'Aktifkan Wi-Fi atau Hotspot agar HP kedua dapat memindai QR Code dan terhubung lewat jaringan LAN.'
              : 'Peramban web tidak dapat membuka server TCP LAN lintas perangkat. Gunakan APK Android sebagai Host untuk kontrol dari HP kedua via Wi-Fi; browser mendukung sinkronisasi antar-tab via BroadcastChannel.'}
          </p>
        </div>
      )}

      <div className="divide-y divide-[var(--app-border)] rounded-xl bg-[var(--app-surface-muted)] border border-[var(--app-border)] text-xs">
        {isNativeLanActive && pairingData?.url && (
          <div className="flex items-center justify-between gap-2 pl-3 pr-1.5 py-1">
            <span className="text-[var(--app-text-muted)]">Alamat LAN</span>
            <div className="flex items-center gap-1.5 min-w-0">
              <span className="font-mono-num text-[11px] font-bold text-[var(--app-accent-text)] truncate max-w-[165px]">
                {pairingData.url}
              </span>
              <button
                type="button"
                onClick={() => copyTextWithNotice(pairingData.url, 'Alamat LAN')}
                className="btn-press min-w-[40px] min-h-[40px] flex items-center justify-center rounded-lg text-[var(--app-text-muted)] hover:text-[var(--app-accent-text)] hover:bg-[var(--app-surface-hover)]"
                aria-label="Salin alamat LAN"
              >
                <Copy className="w-4 h-4" />
              </button>
            </div>
          </div>
        )}

        <div className="flex items-center justify-between gap-2 px-3 py-2.5">
          <span className="text-[var(--app-text-muted)]">Transport</span>
          <span className="font-mono-num font-bold text-[var(--app-text)] truncate max-w-[190px]">
            {isNativeLanActive
              ? `LAN HTTP (${pairingData?.hostIp}:${pairingData?.port})`
              : pairingData?.hostIp || 'BroadcastChannel lokal'}
          </span>
        </div>

        <div className="flex items-center justify-between gap-2 px-3 py-2.5">
          <span className="text-[var(--app-text-muted)]">PIN Pairing</span>
          <span className="font-mono-num font-bold text-[var(--app-accent-text)]">
            {pairingData?.pairingPin || '—'}
          </span>
        </div>

        <div className="flex items-center justify-between gap-2 px-3 py-2.5">
          <span className="text-[var(--app-text-muted)]">Keamanan LAN</span>
          <span className="font-mono-num font-bold text-[var(--app-ok)] text-right truncate max-w-[210px]">
            {isNativeLanActive
              ? 'E2EE (P-256 + AES-256-CTR)'
              : 'Lokal Tab (BroadcastChannel)'}
          </span>
        </div>

        {isNativeLanActive && pairingData?.hostFingerprint && (
          <div className="flex items-start justify-between gap-2 pl-3 pr-1.5 py-2">
            <span className="text-[var(--app-text-muted)] shrink-0 pt-0.5">Fingerprint Host</span>
            <div className="flex items-start gap-1.5 min-w-0">
              <span
                className="font-mono-num text-[10px] text-[var(--app-text)] break-all text-right select-all leading-relaxed"
                data-testid="host-fingerprint-full"
              >
                {pairingData.hostFingerprint}
              </span>
              <button
                type="button"
                onClick={() => copyTextWithNotice(pairingData.hostFingerprint, 'Fingerprint Host')}
                className="btn-press min-w-[44px] min-h-[44px] flex items-center justify-center rounded-lg text-[var(--app-text-muted)] hover:text-[var(--app-accent-text)] hover:bg-[var(--app-surface-hover)] shrink-0"
                aria-label="Salin fingerprint host"
              >
                <Copy className="w-4 h-4" />
              </button>
            </div>
          </div>
        )}

        <div className="flex items-center justify-between gap-2 pl-3 pr-1.5 py-1">
          <span className="text-[var(--app-text-muted)]">Token Pairing</span>
          <div className="flex items-center gap-1.5 min-w-0">
            <span className="font-mono-num text-[11px] text-[var(--app-text)] truncate max-w-[130px]">
              {pairingData?.pairingToken || '—'}
            </span>
            <button
              type="button"
              onClick={() => copyTextWithNotice(pairingData?.pairingToken, 'Token Pairing')}
              disabled={!pairingData?.pairingToken}
              className="btn-press min-w-[44px] min-h-[44px] flex items-center justify-center rounded-lg text-[var(--app-text-muted)] hover:text-[var(--app-accent-text)] hover:bg-[var(--app-surface-hover)] disabled:opacity-40"
              aria-label="Salin token pairing"
            >
              <Copy className="w-4 h-4" />
            </button>
          </div>
        </div>
      </div>

      {isNativeLanActive && (
        <div className="p-2.5 rounded-xl bg-[var(--app-surface-muted)] border border-[var(--app-border)] text-[11px] text-[var(--app-text-muted)] leading-relaxed">
          Seluruh pairing, perintah, dan telemetri dienkripsi end-to-end (ECDH P-256 + AES-256-CTR) dan mewajibkan verifikasi Fingerprint Host. Pairing via browser HTTP lokal dinonaktifkan karena tidak memiliki verifikasi kode halaman tanpa TLS — hubungkan melalui APK SYNTXRR di HP kedua.
        </div>
      )}

      {/* Connected Remotes */}
      <div className="space-y-2">
        <div className="text-xs font-bold text-[var(--app-text)] flex items-center gap-1.5">
          <Smartphone className="w-3.5 h-3.5 text-[var(--app-accent-text)]" />
          <span>Perangkat Terhubung ({connectedDevices.length})</span>
        </div>

        {connectedDevices.length === 0 ? (
          <div className="p-3 rounded-xl bg-[var(--app-surface-muted)] border border-dashed border-[var(--app-border-strong)] text-center text-[11px] text-[var(--app-text-muted)] leading-relaxed">
            {isNativeLanActive
              ? 'Belum ada remote terhubung. Buka APK SYNTXRR di HP kedua, pindai/tempel URL QR atau masukkan IP, PIN, dan Fingerprint Host lengkap.'
              : 'Belum ada tab remote terhubung via BroadcastChannel lokal.'}
          </div>
        ) : (
          <div className="space-y-1.5">
            {connectedDevices.map((dev) => (
              <div
                key={dev.deviceId}
                className="p-2.5 rounded-xl bg-[var(--app-surface-muted)] border border-[var(--app-border)] flex items-center justify-between gap-2 text-xs"
              >
                <div className="flex items-center gap-2 min-w-0">
                  <span className="w-2 h-2 rounded-full bg-[var(--app-ok)] shrink-0" />
                  <div className="min-w-0">
                    <div className="font-bold text-[var(--app-text)] truncate">
                      {dev.deviceName}
                    </div>
                    <div className="text-[10px] font-mono-num text-[var(--app-text-muted)]">
                      {dev.remoteAddress ? `${dev.remoteAddress} · ` : ''}
                      {new Date(dev.connectedAt).toLocaleTimeString('id-ID')}
                    </div>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => streamDeckService.revokeDevice(dev.deviceId)}
                  className="btn-press min-h-[44px] px-3 rounded-xl bg-rose-950/60 border border-rose-700/60 text-xs font-semibold text-rose-200 hover:bg-rose-900/80 shrink-0"
                >
                  Putuskan
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );

  const renderAckLogContent = () => (
    <div className="space-y-2.5">
      {hostLogs.length === 0 ? (
        <div className="text-center py-6 text-xs text-[var(--app-text-muted)]">
          Belum ada perintah yang dieksekusi. Tekan salah satu keycap Deck di atas.
        </div>
      ) : (
        <div className="space-y-1.5 max-h-56 overflow-y-auto font-mono-num text-[11px]">
          {hostLogs.map((log) => (
            <div
              key={log.id}
              className="p-2.5 rounded-xl bg-[var(--app-surface-muted)] border border-[var(--app-border)] flex items-center justify-between gap-2"
            >
              <div className="flex items-center gap-2 min-w-0">
                <span className="text-[var(--app-text-muted)] shrink-0">[{log.time}]</span>
                <span
                  className={`truncate ${
                    log.success ? 'text-[var(--app-ok)]' : 'text-[var(--app-error)]'
                  }`}
                >
                  {log.text}
                </span>
              </div>
              <span className="text-[10px] px-1.5 py-0.5 rounded bg-[var(--app-surface)] border border-[var(--app-border)] text-[var(--app-text-secondary)] shrink-0">
                {log.success ? 'ACK' : 'ERR'}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );

  const renderKeycapGrid = (isRemoteMode: boolean) => (
    <section
      className="rounded-2xl bg-[var(--app-surface)] border-2 border-[var(--app-border-strong)] p-3.5 sm:p-5 space-y-3.5"
      style={{ boxShadow: 'var(--app-shadow)' }}
    >
      {/* Deck Chassis Header + Page Switcher */}
      <div className="flex flex-wrap items-center justify-between gap-2 pb-2.5 border-b border-[var(--app-border)]">
        <div className="flex items-center gap-2 min-w-0">
          <Sliders className="w-4 h-4 text-[var(--app-accent-text)] shrink-0" />
          <h2 className="font-display text-sm font-bold text-[var(--app-text)] truncate">
            {isRemoteMode ? 'Stream Deck Touch Pad' : 'Matriks Keycap Deck'}
          </h2>
        </div>

        <div className="flex items-center gap-1 p-0.5 bg-[var(--app-surface-muted)] rounded-xl border border-[var(--app-border)] text-xs overflow-x-auto no-scrollbar max-w-full">
          {pages.map((p) => (
            <button
              key={p.id}
              type="button"
              onClick={() => setActivePageId(p.id)}
              className={`btn-press min-h-[40px] px-3 rounded-[9px] font-bold whitespace-nowrap shrink-0 ${
                activePageId === p.id
                  ? 'bg-[var(--app-accent)] text-[var(--app-accent-ink)]'
                  : 'text-[var(--app-text-secondary)] hover:text-[var(--app-text)]'
              }`}
            >
              {p.name}
            </button>
          ))}
        </div>
      </div>

      {/* Hardware Tactile 4x2 Keycaps (2x4 on mobile) */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 sm:gap-3">
        {activePageButtons.map((btn) => {
          const isPending =
            lastActionStatus?.id === btn.id && lastActionStatus.status === 'pending';
          const isSuccess =
            lastActionStatus?.id === btn.id && lastActionStatus.status === 'success';
          const isLiveActiveToggle =
            (btn.command === 'toggle_live' && telemetry.isStreaming) ||
            (btn.command === 'toggle_overlay' && overlayActive) ||
            (btn.command === 'mute_mic' && telemetry.micMuted) ||
            (btn.command === 'mute_audio' && telemetry.audioMuted) ||
            (btn.command === 'music_play_pause' && telemetry.musicIsPlaying);

          return (
            <button
              key={btn.id}
              type="button"
              onClick={() => void handleExecuteButton(btn)}
              disabled={isRemoteMode && !remoteConnected}
              className={`btn-press relative min-h-[92px] sm:min-h-[104px] p-3 rounded-2xl border text-left flex flex-col justify-between select-none disabled:opacity-40 disabled:cursor-not-allowed shadow-[inset_0_1px_0_rgba(255,255,255,0.08),0_4px_0_rgba(0,0,0,0.42)] ${btn.color} ${
                isPending ? 'ring-2 ring-[var(--app-accent)]' : ''
              } ${isSuccess ? 'ring-2 ring-emerald-400' : ''} ${
                isLiveActiveToggle ? 'ring-2 ring-[var(--app-accent-border)]' : ''
              }`}
            >
              <div className="flex items-start justify-between">
                <div className="w-8 h-8 rounded-lg bg-black/40 border border-white/15 flex items-center justify-center text-white">
                  {renderIcon(btn.icon)}
                </div>
                <span className="text-[10px] font-mono-num text-white/75">#{btn.order}</span>
              </div>

              <div className="mt-2">
                <div className="text-xs sm:text-[13px] font-bold text-white leading-snug line-clamp-2">
                  {btn.label}
                </div>
              </div>

              {isSuccess && (
                <div className="anim-pop-in absolute inset-0 bg-emerald-500/25 rounded-2xl flex items-center justify-center backdrop-blur-[1px]">
                  <CheckCircle2 className="w-7 h-7 text-white" />
                </div>
              )}
            </button>
          );
        })}
      </div>
    </section>
  );

  return (
    <div className="space-y-3 sm:space-y-4 pb-2">
      {/* Compact Header & Role Switch */}
      <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-[var(--app-border)]">
        <div className="flex items-center gap-2 min-w-0">
          <Smartphone className="w-5 h-5 text-[var(--app-accent-text)] shrink-0" />
          <h1 className="font-display text-lg sm:text-xl font-bold text-[var(--app-text)] tracking-tight truncate">
            Remote Stream Deck
          </h1>
        </div>

        <div className="flex items-center gap-2 w-full sm:w-auto justify-between sm:justify-end">
          <div className="grid grid-cols-2 flex-1 sm:flex-initial p-0.5 bg-[var(--app-surface-muted)] rounded-xl border border-[var(--app-border)]">
            <button
              type="button"
              onClick={() => setRole('host')}
              className={`btn-press min-h-[44px] px-3 rounded-[9px] text-xs font-bold inline-flex items-center justify-center gap-1.5 whitespace-nowrap ${
                role === 'host'
                  ? 'bg-[var(--app-accent)] text-[var(--app-accent-ink)]'
                  : 'text-[var(--app-text-secondary)] hover:text-[var(--app-text)]'
              }`}
            >
              <Tv className="w-3.5 h-3.5 shrink-0" />
              <span>Host Siaran</span>
            </button>
            <button
              type="button"
              onClick={() => setRole('remote')}
              className={`btn-press min-h-[44px] px-3 rounded-[9px] text-xs font-bold inline-flex items-center justify-center gap-1.5 whitespace-nowrap ${
                role === 'remote'
                  ? 'bg-[var(--app-accent)] text-[var(--app-accent-ink)]'
                  : 'text-[var(--app-text-secondary)] hover:text-[var(--app-text)]'
              }`}
            >
              <Smartphone className="w-3.5 h-3.5 shrink-0" />
              <span>Remote</span>
            </button>
          </div>

          {role === 'host' && (
            <div className="flex lg:hidden items-center gap-1.5 shrink-0">
              <button
                type="button"
                onClick={() => setMobileSheet('pairing')}
                className="btn-press min-h-[44px] px-2.5 rounded-xl bg-[var(--app-surface)] border border-[var(--app-border)] text-xs font-semibold text-[var(--app-text)] inline-flex items-center gap-1.5"
                title="Pairing QR & PIN"
              >
                <QrCode className="w-4 h-4 text-[var(--app-accent-text)]" />
                <span className="font-mono-num text-[11px]">{connectedDevices.length}</span>
              </button>
              <button
                type="button"
                onClick={() => setMobileSheet('logs')}
                className="btn-press min-h-[44px] px-2.5 rounded-xl bg-[var(--app-surface)] border border-[var(--app-border)] text-xs font-semibold text-[var(--app-text)] inline-flex items-center gap-1.5"
                title="Log ACK"
              >
                <Activity className="w-4 h-4 text-[var(--app-accent-text)]" />
                <span className="font-mono-num text-[11px]">{hostLogs.length}</span>
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Single-Line Telemetry Ribbon */}
      <div className="px-3 py-2 rounded-xl bg-[var(--app-surface)] border border-[var(--app-border)] flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-[11px] font-mono-num">
        <div className="flex flex-wrap items-center gap-2.5 text-[var(--app-text-secondary)] min-w-0">
          <span className="inline-flex items-center gap-1.5 font-bold text-[var(--app-text)]">
            <span
              className="w-2 h-2 rounded-full shrink-0"
              style={{
                backgroundColor: telemetry.isStreaming ? 'var(--app-ok)' : 'var(--app-warn)',
              }}
            />
            {telemetry.isStreaming ? 'LIVE' : 'Standby'}
          </span>
          <span className="text-[var(--app-border-strong)]">·</span>
          <span className="text-[var(--app-accent-text)] font-semibold">
            {telemetry.fps}fps / {telemetry.bitrateKbps}k
          </span>
          <span className="text-[var(--app-border-strong)]">·</span>
          <span className="truncate max-w-[130px]">
            {activePreset?.name || telemetry.activePresetName}
          </span>
        </div>

        <div className="flex items-center gap-2.5 shrink-0">
          <span className={telemetry.micMuted ? 'text-rose-400 font-bold' : 'text-[var(--app-ok)]'}>
            {telemetry.micMuted ? 'Mic Off' : 'Mic On'}
          </span>
          <span className={telemetry.audioMuted ? 'text-rose-400 font-bold' : 'text-[var(--app-ok)]'}>
            {telemetry.audioMuted ? 'Muted' : 'Audio On'}
          </span>
          <span className="hidden sm:inline-flex items-center gap-1 text-[var(--app-text-muted)]">
            <Battery className="w-3 h-3 text-[var(--app-accent-text)]" />
            {telemetry.batteryPercent != null ? `${telemetry.batteryPercent}%` : 'N/A'}
          </span>
          <span className="hidden sm:inline-flex items-center gap-1 text-[var(--app-text-muted)]">
            <Flame className="w-3 h-3 text-amber-400" />
            {telemetry.deviceTempC != null ? `${telemetry.deviceTempC}°C` : 'N/A'}
          </span>
        </div>
      </div>

      {/* HOST WORKSPACE */}
      {role === 'host' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
          <div className="lg:col-span-7 space-y-4 min-w-0">
            {renderKeycapGrid(false)}

            <section className="hidden lg:block rounded-2xl bg-[var(--app-surface)] border border-[var(--app-border)] p-4 space-y-3">
              <div className="flex items-center justify-between text-xs font-bold text-[var(--app-text)] border-b border-[var(--app-border)] pb-2">
                <span className="flex items-center gap-2">
                  <Activity className="w-4 h-4 text-[var(--app-accent-text)]" />
                  <span>Log Perintah &amp; ACK</span>
                </span>
                <button
                  type="button"
                  onClick={() => setHostLogs([])}
                  className="btn-press min-h-[36px] px-3 rounded-lg text-xs font-semibold text-[var(--app-text-muted)] hover:text-[var(--app-text)] hover:bg-[var(--app-surface-muted)]"
                >
                  Bersihkan
                </button>
              </div>
              {renderAckLogContent()}
            </section>
          </div>

          <div className="hidden lg:block lg:col-span-5 rounded-2xl bg-[var(--app-surface)] border border-[var(--app-border)] p-4 sm:p-5 space-y-4">
            <div className="flex items-center justify-between gap-2 border-b border-[var(--app-border)] pb-3">
              <div>
                <h2 className="font-display text-sm font-bold text-[var(--app-text)] flex items-center gap-2">
                  <QrCode className="w-4 h-4 text-[var(--app-accent-text)]" />
                  <span>
                    {isNativeLanActive ? 'Server LAN Stream Deck' : 'Sinkronisasi Tab Lokal'}
                  </span>
                </h2>
                <p className="text-[11px] text-[var(--app-text-muted)] mt-0.5">
                  {isNativeLanActive
                    ? 'Terbuka di Wi-Fi lokal untuk HP kedua atau peramban eksternal'
                    : 'BroadcastChannel pada browser yang sama (bukan server LAN lintas perangkat)'}
                </p>
              </div>
              <span
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg border text-[10px] font-bold shrink-0"
                style={{
                  backgroundColor: isNativeLanActive ? 'var(--app-ok-soft)' : 'var(--app-warn-soft)',
                  borderColor: isNativeLanActive
                    ? 'color-mix(in srgb, var(--app-ok) 40%, transparent)'
                    : 'color-mix(in srgb, var(--app-warn) 40%, transparent)',
                  color: isNativeLanActive ? 'var(--app-ok)' : 'var(--app-warn)',
                }}
              >
                <Wifi className="w-3 h-3" /> {isNativeLanActive ? 'Server LAN Aktif' : 'Tab Lokal'}
              </span>
            </div>
            {renderPairingStationContent()}
          </div>
        </div>
      )}

      {/* REMOTE WORKSPACE */}
      {role === 'remote' && (
        <div className="space-y-3.5">
          <div className="rounded-2xl bg-[var(--app-surface)] border border-[var(--app-border)] p-3.5 space-y-3">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="flex items-center gap-3 min-w-0">
                <div
                  className="w-10 h-10 rounded-xl border flex items-center justify-center shrink-0"
                  style={
                    remoteConnected && !remoteReconnecting
                      ? {
                          backgroundColor: 'var(--app-ok-soft)',
                          borderColor: 'color-mix(in srgb, var(--app-ok) 40%, transparent)',
                          color: 'var(--app-ok)',
                        }
                      : {
                          backgroundColor: 'var(--app-warn-soft)',
                          borderColor: 'color-mix(in srgb, var(--app-warn) 42%, transparent)',
                          color: 'var(--app-warn)',
                        }
                  }
                >
                  {remoteConnected && !remoteReconnecting ? (
                    <Wifi className="w-5 h-5" />
                  ) : (
                    <WifiOff className="w-5 h-5" />
                  )}
                </div>
                <div className="min-w-0">
                  <div className="text-xs font-bold text-[var(--app-text)] flex flex-wrap items-center gap-1.5">
                    <span>Status Remote:</span>
                    <span
                      style={{
                        color:
                          remoteConnected && !remoteReconnecting
                            ? 'var(--app-ok)'
                            : 'var(--app-warn)',
                      }}
                    >
                      {remoteReconnecting
                        ? 'MENYAMBUNG ULANG...'
                        : remoteConnected
                          ? 'TERHUBUNG KE HOST'
                          : 'MENUNGGU PAIRING'}
                    </span>
                  </div>
                  <div className="text-[11px] text-[var(--app-text-muted)]">
                    {remoteStatusMessage ||
                      (remoteMode === 'lan'
                        ? 'Masukkan IP (atau tempel URL QR Host), Port, PIN/Token, dan konfirmasi Fingerprint Host Android. Koneksi menggunakan E2EE P-256 + AES-256-CTR.'
                        : 'Masukkan Token Pairing dari tab Host pada browser yang sama.')}
                  </div>
                  {remoteConnected &&
                    remoteSecurityState.securityProtocol === 'SYNTXRR-LAN-E2EE-v1' &&
                    remoteSecurityState.fingerprintVerified && (
                      <div className="text-[10px] font-mono-num mt-1 flex flex-wrap items-center gap-2">
                        <span className="font-bold" style={{ color: 'var(--app-ok)' }}>
                          Terenkripsi E2EE · Host Terverifikasi (Fingerprint Cocok)
                        </span>
                        {remoteSecurityState.hostFingerprint && (
                          <span className="text-[var(--app-text-muted)]">
                            FPR:{remoteSecurityState.hostFingerprint.slice(0, 12)}
                          </span>
                        )}
                      </div>
                    )}
                </div>
              </div>

              {remoteConnected && (
                <button
                  type="button"
                  onClick={() => {
                    streamDeckService.disconnectRemote();
                    setRemoteConnected(false);
                    setRemoteReconnecting(false);
                    setRemoteStatusMessage('Koneksi remote diputus.');
                  }}
                  className="btn-press w-full sm:w-auto min-h-[44px] px-4 rounded-xl bg-rose-950/60 hover:bg-rose-900 border border-rose-700/70 text-rose-200 text-xs font-bold shrink-0"
                >
                  Putus Koneksi
                </button>
              )}
            </div>

            {!remoteConnected && (
              <div className="space-y-3 pt-2 border-t border-[var(--app-border)]">
                <div className="inline-flex p-0.5 rounded-xl bg-[var(--app-surface-muted)] border border-[var(--app-border)]">
                  <button
                    type="button"
                    onClick={() => setRemoteMode('lan')}
                    className={`btn-press min-h-[36px] px-3 rounded-[9px] text-xs font-bold ${
                      remoteMode === 'lan'
                        ? 'bg-[var(--app-accent)] text-[var(--app-accent-ink)]'
                        : 'text-[var(--app-text-secondary)]'
                    }`}
                  >
                    LAN Lintas Perangkat
                  </button>
                  <button
                    type="button"
                    onClick={() => setRemoteMode('local_tab')}
                    className={`btn-press min-h-[36px] px-3 rounded-[9px] text-xs font-bold ${
                      remoteMode === 'local_tab'
                        ? 'bg-[var(--app-accent)] text-[var(--app-accent-ink)]'
                        : 'text-[var(--app-text-secondary)]'
                    }`}
                  >
                    Tab Browser Lokal
                  </button>
                </div>

                {remoteMode === 'lan' ? (
                  browserLanRestricted ? (
                    <div
                      role="alert"
                      className="p-3.5 rounded-xl border text-xs space-y-2 leading-relaxed"
                      style={{
                        backgroundColor: 'var(--app-warn-soft)',
                        borderColor: 'color-mix(in srgb, var(--app-warn) 42%, transparent)',
                        color: 'var(--app-text)',
                      }}
                    >
                      <div className="font-bold text-[var(--app-warn)]">
                        Pairing Remote LAN via Browser Dinonaktifkan
                      </div>
                      <p className="text-[11px] text-[var(--app-text-secondary)]">
                        Pemuatan Remote LAN melalui browser HTTP lokal tanpa TLS tidak dapat memverifikasi keaslian kode klien sebelum E2EE dimulai. Untuk kendali nirkabel antar-perangkat yang terautentikasi, gunakan aplikasi APK SYNTXRR di HP kedua lalu pindai QR atau konfirmasi Fingerprint Host. Di browser desktop/tab yang sama, gunakan tab <strong>Tab Browser Lokal</strong>.
                      </p>
                    </div>
                  ) : (
                    <div className="space-y-2">
                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                        <input
                          type="text"
                          value={remoteHostIp}
                          onChange={(e) => handleHostInputChange(e.target.value)}
                          placeholder="IP Host LAN atau tempel URL QR (http://192.168.1.25:38420/?fp=...)"
                          aria-label="IP Address Host LAN"
                          className="sm:col-span-2 min-h-[44px] px-3 rounded-xl bg-[var(--app-surface-muted)] border border-[var(--app-border)] text-xs font-mono-num text-[var(--app-text)] placeholder-[var(--app-text-muted)] focus:outline-none focus:border-[var(--app-accent)]"
                        />
                        <input
                          type="number"
                          value={remotePort}
                          onChange={(e) => setRemotePort(e.target.value)}
                          placeholder="Port (38420)"
                          aria-label="Port Server LAN Host"
                          className="min-h-[44px] px-3 rounded-xl bg-[var(--app-surface-muted)] border border-[var(--app-border)] text-xs font-mono-num text-[var(--app-text)] placeholder-[var(--app-text-muted)] focus:outline-none focus:border-[var(--app-accent)]"
                        />
                      </div>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                        <input
                          type="text"
                          value={remotePinOrToken}
                          onChange={(e) => setRemotePinOrToken(e.target.value)}
                          placeholder="PIN 6-digit atau Token Pairing (tok_...)"
                          aria-label="PIN atau Token Pairing LAN"
                          className="min-h-[44px] px-3 rounded-xl bg-[var(--app-surface-muted)] border border-[var(--app-border)] text-xs font-mono-num text-[var(--app-text)] placeholder-[var(--app-text-muted)] focus:outline-none focus:border-[var(--app-accent)]"
                        />
                        <input
                          type="text"
                          required
                          value={remoteExpectedFingerprint}
                          onChange={(e) => setRemoteExpectedFingerprint(e.target.value)}
                          placeholder="Fingerprint Host (wajib — otomatis dari QR atau salin dari Host)"
                          aria-label="Fingerprint Host LAN (wajib)"
                          className="min-h-[44px] px-3 rounded-xl bg-[var(--app-surface-muted)] border border-[var(--app-border)] text-xs font-mono-num text-[var(--app-text)] placeholder-[var(--app-text-muted)] focus:outline-none focus:border-[var(--app-accent)]"
                        />
                      </div>
                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                        <input
                          type="text"
                          value={remoteDeviceName}
                          onChange={(e) => setRemoteDeviceName(e.target.value)}
                          placeholder="Nama Perangkat Remote"
                          aria-label="Nama Perangkat Remote"
                          className="sm:col-span-2 min-h-[44px] px-3 rounded-xl bg-[var(--app-surface-muted)] border border-[var(--app-border)] text-xs text-[var(--app-text)] placeholder-[var(--app-text-muted)] focus:outline-none focus:border-[var(--app-accent)]"
                        />
                        <button
                          type="button"
                          onClick={() => void handleConnectLanRemote()}
                          disabled={remoteConnecting || !remoteExpectedFingerprint.trim()}
                          className="btn-press min-h-[44px] px-4 rounded-xl bg-[var(--app-accent)] hover:bg-[var(--app-accent-hover)] disabled:opacity-50 text-[var(--app-accent-ink)] text-xs font-bold inline-flex items-center justify-center gap-2"
                        >
                          <RefreshCw className={`w-4 h-4 ${remoteConnecting ? 'animate-spin' : ''}`} />
                          <span>{remoteConnecting ? 'Menghubungkan...' : 'Hubungkan LAN'}</span>
                        </button>
                      </div>
                    </div>
                  )
                ) : (
                  <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
                    <input
                      type="text"
                      value={remoteTokenDraft}
                      onChange={(e) => setRemoteTokenDraft(e.target.value)}
                      placeholder="Tempel Token Pairing (tok_...) dari tab Host"
                      aria-label="Token Pairing Stream Deck"
                      className="flex-1 min-h-[44px] px-3 rounded-xl bg-[var(--app-surface-muted)] border border-[var(--app-border)] text-xs font-mono-num text-[var(--app-text)] placeholder-[var(--app-text-muted)] focus:outline-none focus:border-[var(--app-accent)]"
                    />
                    <button
                      type="button"
                      onClick={() => handleConnectRemoteDirect()}
                      className="btn-press min-h-[44px] px-4 rounded-xl bg-[var(--app-accent)] hover:bg-[var(--app-accent-hover)] text-[var(--app-accent-ink)] text-xs font-bold inline-flex items-center justify-center gap-2 shrink-0"
                    >
                      <RefreshCw className="w-4 h-4" />
                      <span>Hubungkan Tab Lokal</span>
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>

          {renderKeycapGrid(true)}
        </div>
      )}

      {/* Mobile Bottom Sheet Drawer */}
      {mobileSheet && (
        <div
          role="dialog"
          aria-modal="true"
          className="lg:hidden fixed inset-0 z-50 bg-black/75 backdrop-blur-xs flex items-end justify-center p-2.5"
          onClick={() => setMobileSheet(null)}
        >
          <div
            className="anim-sheet-up w-full max-w-md rounded-2xl bg-[var(--app-surface)] border border-[var(--app-border-strong)] p-4 space-y-3 max-h-[82vh] overflow-y-auto shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-2 pb-2 border-b border-[var(--app-border)]">
              <div className="flex items-center gap-2 text-sm font-bold text-[var(--app-text)] font-display">
                {mobileSheet === 'pairing' ? (
                  <>
                    <QrCode className="w-4 h-4 text-[var(--app-accent-text)]" />
                    <span>Pairing Remote Kontrol</span>
                  </>
                ) : (
                  <>
                    <Activity className="w-4 h-4 text-[var(--app-accent-text)]" />
                    <span>Log Perintah &amp; ACK</span>
                  </>
                )}
              </div>
              <div className="flex items-center gap-1">
                {mobileSheet === 'logs' && hostLogs.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setHostLogs([])}
                    className="btn-press min-h-[44px] px-2.5 rounded-xl text-xs font-semibold text-[var(--app-text-muted)] hover:text-[var(--app-text)]"
                  >
                    Bersihkan
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setMobileSheet(null)}
                  className="btn-press min-w-[44px] min-h-[44px] flex items-center justify-center rounded-xl text-[var(--app-text-muted)] hover:text-[var(--app-text)]"
                  aria-label="Tutup panel"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>
            </div>

            {mobileSheet === 'pairing' ? renderPairingStationContent() : renderAckLogContent()}
          </div>
        </div>
      )}
    </div>
  );
};
