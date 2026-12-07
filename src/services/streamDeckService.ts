import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core';
import {
  DeckCommandPacket,
  DeckCommandAck,
  DeckCommandType,
  DeckTelemetry,
  DeckButton,
  DeckPage,
  DeckPairingData,
  ConnectedRemoteDevice,
} from '../types';

export interface StreamDeckNativePlugin {
  startLanHost(options: {
    port?: number;
    hostDeviceName?: string;
    pages?: DeckPage[];
    buttons?: DeckButton[];
    telemetry?: DeckTelemetry;
  }): Promise<DeckPairingData>;
  stopLanHost(): Promise<{ stopped: boolean }>;
  updateLanTelemetry(options: { telemetry: DeckTelemetry }): Promise<{ updated: boolean }>;
  setLanCatalog(options: { pages?: DeckPage[]; buttons?: DeckButton[] }): Promise<{ updated: boolean }>;
  acknowledgeCommand(options: DeckCommandAck): Promise<{ matched: boolean }>;
  revokeLanDevice(options: { deviceId: string }): Promise<{ removed: boolean }>;
  pairRemoteLan(options: {
    hostIp: string;
    port: number;
    pin?: string;
    token?: string;
    deviceId?: string;
    deviceName?: string;
  }): Promise<Record<string, any>>;
  pollRemoteLanTelemetry(options: {
    hostIp: string;
    port: number;
    token: string;
  }): Promise<Record<string, any>>;
  sendRemoteLanCommand(options: {
    hostIp: string;
    port: number;
    token: string;
    packet: Record<string, any>;
  }): Promise<Record<string, any>>;
  disconnectRemoteLan(options: {
    hostIp: string;
    port: number;
    token: string;
  }): Promise<{ disconnected: boolean }>;
  addListener(
    eventName: 'deckCommand',
    listenerFunc: (packet: DeckCommandPacket) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'remoteDevicesChanged',
    listenerFunc: (event: { devices: ConnectedRemoteDevice[] }) => void,
  ): Promise<PluginListenerHandle>;
}

const StreamDeckNative = registerPlugin<StreamDeckNativePlugin>('StreamDeck');

export function isNativeAndroidLanHostSupported(): boolean {
  try {
    return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android';
  } catch {
    return false;
  }
}

export interface LanRemoteSessionState {
  connected: boolean;
  reconnecting?: boolean;
  hostIp?: string;
  port?: number;
  hostDeviceName?: string;
  sessionToken?: string;
  deviceId?: string;
  error?: string;
  pages?: DeckPage[];
  buttons?: DeckButton[];
}

export const DEFAULT_DECK_PAGES: DeckPage[] = [
  {
    id: 'page_main',
    name: 'Siaran & Audio',
    icon: 'Radio',
    buttonIds: ['btn_live', 'btn_mic', 'btn_audio', 'btn_overlay', 'btn_play', 'btn_skip', 'btn_mode', 'btn_emergency'],
  },
  {
    id: 'page_scenes',
    name: 'Preset Scene',
    icon: 'Layers',
    buttonIds: ['btn_sc_gaming', 'btn_sc_chat', 'btn_sc_music', 'btn_sc_blank', 'btn_sc_prev', 'btn_sc_next'],
  },
  {
    id: 'page_sfx',
    name: 'Soundboard & SFX',
    icon: 'Music2',
    buttonIds: ['btn_sfx_horn', 'btn_sfx_cheer', 'btn_sfx_bell', 'btn_sfx_tada', 'btn_evt_gift', 'btn_evt_saweria'],
  },
];

export const DEFAULT_DECK_BUTTONS: DeckButton[] = [
  // Page 1
  {
    id: 'btn_live',
    label: 'Mulai / Stop Siaran',
    command: 'toggle_live',
    icon: 'Radio',
    color: 'bg-red-600 hover:bg-red-500 border-red-500/50',
    order: 1,
    pageId: 'page_main',
  },
  {
    id: 'btn_mic',
    label: 'Mute Mikrofon',
    command: 'mute_mic',
    icon: 'Mic',
    color: 'bg-amber-600 hover:bg-amber-500 border-amber-500/50',
    order: 2,
    pageId: 'page_main',
  },
  {
    id: 'btn_audio',
    label: 'Mute Master Audio',
    command: 'mute_audio',
    icon: 'VolumeX',
    color: 'bg-purple-600 hover:bg-purple-500 border-purple-500/50',
    order: 3,
    pageId: 'page_main',
  },
  {
    id: 'btn_overlay',
    label: 'Toggle Overlay HUD',
    command: 'toggle_overlay',
    icon: 'Eye',
    color: 'bg-blue-600 hover:bg-blue-500 border-blue-500/50',
    order: 4,
    pageId: 'page_main',
  },
  {
    id: 'btn_play',
    label: 'Play / Jeda Musik',
    command: 'music_play_pause',
    icon: 'Play',
    color: 'bg-emerald-600 hover:bg-emerald-500 border-emerald-500/50',
    order: 5,
    pageId: 'page_main',
  },
  {
    id: 'btn_skip',
    label: 'Lagu Berikutnya',
    command: 'music_skip',
    icon: 'SkipForward',
    color: 'bg-cyan-600 hover:bg-cyan-500 border-cyan-500/50',
    order: 6,
    pageId: 'page_main',
  },
  {
    id: 'btn_mode',
    label: 'Ganti Mode A / B',
    command: 'switch_mode',
    icon: 'Monitor',
    color: 'bg-indigo-600 hover:bg-indigo-500 border-indigo-500/50',
    order: 7,
    pageId: 'page_main',
  },
  {
    id: 'btn_emergency',
    label: 'Blackout Darurat',
    command: 'emergency_blank',
    icon: 'ShieldAlert',
    color: 'bg-rose-700 hover:bg-rose-600 border-rose-600/50',
    order: 8,
    pageId: 'page_main',
  },

  // Page 2 - Presets
  {
    id: 'btn_sc_gaming',
    label: 'Preset Gaming 9:16',
    command: 'switch_scene',
    payload: { presetId: 'preset_gaming_916', name: 'TikTok Gaming Pro' },
    icon: 'Gamepad2',
    color: 'bg-blue-600 hover:bg-blue-500 border-blue-500/50',
    order: 1,
    pageId: 'page_scenes',
  },
  {
    id: 'btn_sc_chat',
    label: 'Preset Ngobrol / Just Chat',
    command: 'switch_scene',
    payload: { presetId: 'preset_chat_916', name: 'Just Chatting & QnA' },
    icon: 'MessageSquare',
    color: 'bg-sky-600 hover:bg-sky-500 border-sky-500/50',
    order: 2,
    pageId: 'page_scenes',
  },
  {
    id: 'btn_sc_music',
    label: 'Preset Music Session',
    command: 'switch_scene',
    payload: { presetId: 'preset_music_916', name: 'Music Showcase' },
    icon: 'Music2',
    color: 'bg-violet-600 hover:bg-violet-500 border-violet-500/50',
    order: 3,
    pageId: 'page_scenes',
  },
  {
    id: 'btn_sc_blank',
    label: 'Canvas Polos (Blank)',
    command: 'switch_scene',
    payload: { presetId: 'preset_blank', name: 'Blank Canvas' },
    icon: 'Layers',
    color: 'bg-slate-700 hover:bg-slate-600 border-slate-600/50',
    order: 4,
    pageId: 'page_scenes',
  },
  {
    id: 'btn_sc_prev',
    label: 'Scene Sebelumnya',
    command: 'switch_scene',
    payload: { direction: 'prev', name: 'Scene Sebelumnya' },
    icon: 'SkipBack',
    color: 'bg-indigo-700 hover:bg-indigo-600 border-indigo-500/50',
    order: 5,
    pageId: 'page_scenes',
  },
  {
    id: 'btn_sc_next',
    label: 'Scene Berikutnya',
    command: 'switch_scene',
    payload: { direction: 'next', name: 'Scene Berikutnya' },
    icon: 'SkipForward',
    color: 'bg-teal-700 hover:bg-teal-600 border-teal-500/50',
    order: 6,
    pageId: 'page_scenes',
  },

  // Page 3 - SFX & Events
  {
    id: 'btn_sfx_horn',
    label: 'Air Horn (Hype)',
    command: 'play_soundboard',
    payload: { soundId: 'sb_horn', synthType: 'horn', name: 'Air Horn' },
    icon: 'Megaphone',
    color: 'bg-amber-600 hover:bg-amber-500 border-amber-500/50',
    order: 1,
    pageId: 'page_sfx',
  },
  {
    id: 'btn_sfx_cheer',
    label: 'Sorakan Penonton',
    command: 'play_soundboard',
    payload: { soundId: 'sb_cheer', synthType: 'cheer', name: 'Cheering Crowd' },
    icon: 'Sparkles',
    color: 'bg-emerald-600 hover:bg-emerald-500 border-emerald-500/50',
    order: 2,
    pageId: 'page_sfx',
  },
  {
    id: 'btn_sfx_tada',
    label: 'Tada! Berhasil',
    command: 'play_soundboard',
    payload: { soundId: 'sb_tada', synthType: 'tada', name: 'Tada Fanfare' },
    icon: 'Bell',
    color: 'bg-purple-600 hover:bg-purple-500 border-purple-500/50',
    order: 3,
    pageId: 'page_sfx',
  },
  {
    id: 'btn_sfx_bell',
    label: 'Bel Ringing',
    command: 'play_soundboard',
    payload: { soundId: 'sb_bell', synthType: 'bell', name: 'Service Bell' },
    icon: 'BellRing',
    color: 'bg-blue-600 hover:bg-blue-500 border-blue-500/50',
    order: 4,
    pageId: 'page_sfx',
  },
  {
    id: 'btn_evt_gift',
    label: 'Simulasi Paus TikTok',
    command: 'trigger_event',
    payload: { type: 'gift', detail: 'Mengirimkan Paus Biru (Whale)', amount: 2150 },
    icon: 'Gift',
    color: 'bg-pink-600 hover:bg-pink-500 border-pink-500/50',
    order: 5,
    pageId: 'page_sfx',
  },
  {
    id: 'btn_evt_saweria',
    label: 'Simulasi Saweria Rp50k',
    command: 'trigger_event',
    payload: { type: 'donation', detail: 'Donasi Saweria: Semangat Bang!', amount: 50000, currency: 'IDR' },
    icon: 'Heart',
    color: 'bg-red-600 hover:bg-red-500 border-red-500/50',
    order: 6,
    pageId: 'page_sfx',
  },
];

// Command Allowlist for security & protocol governance
export const DECK_COMMAND_ALLOWLIST: Set<DeckCommandType> = new Set([
  'start_live',
  'stop_live',
  'toggle_live',
  'switch_scene',
  'toggle_overlay',
  'mute_mic',
  'mute_audio',
  'music_play_pause',
  'music_skip',
  'music_prev',
  'play_soundboard',
  'trigger_event',
  'switch_mode',
  'emergency_blank',
]);

export const SUPPORTED_HOST_DECK_COMMANDS: Set<DeckCommandType> = new Set([
  'toggle_live',
  'mute_mic',
  'mute_audio',
  'toggle_overlay',
  'emergency_blank',
  'switch_scene',
  'music_play_pause',
  'music_skip',
  'music_prev',
  'play_soundboard',
  'trigger_event',
  'switch_mode',
]);

export function isDeckCommandSupportedOnHost(command: DeckCommandType): boolean {
  return SUPPORTED_HOST_DECK_COMMANDS.has(command);
}

export function resolveAdjacentPresetId(
  presets: ReadonlyArray<{ id: string }>,
  activePresetId: string | null | undefined,
  direction: 'prev' | 'next',
): string | null {
  if (!Array.isArray(presets) || presets.length === 0) return null;
  const currentIdx = activePresetId
    ? presets.findIndex((p) => p.id === activePresetId)
    : -1;
  if (currentIdx < 0) {
    return direction === 'prev' ? presets[presets.length - 1].id : presets[0].id;
  }
  const offset = direction === 'prev' ? -1 : 1;
  const nextIdx = (currentIdx + offset + presets.length) % presets.length;
  return presets[nextIdx]?.id || null;
}

class StreamDeckService {
  private channel: BroadcastChannel | null = null;
  private pairingData: DeckPairingData | null = null;
  private connectedRemotes: Map<string, ConnectedRemoteDevice> = new Map();
  private commandListeners: Set<(packet: DeckCommandPacket, reply: (ack: DeckCommandAck) => void) => void> = new Set();
  private telemetryListeners: Set<(telemetry: DeckTelemetry) => void> = new Set();
  private ackListeners: Set<(ack: DeckCommandAck) => void> = new Set();
  private remoteDeviceListListeners: Set<(devices: ConnectedRemoteDevice[]) => void> = new Set();
  private remoteStateListeners: Set<(state: LanRemoteSessionState) => void> = new Set();

  private heartbeatInterval: any = null;
  private lanPollInterval: any = null;
  private currentRole: 'idle' | 'host' | 'remote' = 'idle';
  private remoteTransport: 'none' | 'local_channel' | 'lan_native' | 'lan_http' = 'none';
  private remotePairingToken: string = '';
  private lanRemoteState: LanRemoteSessionState = { connected: false };
  private nativeListeners: PluginListenerHandle[] = [];
  private nativeHostActive = false;

  private currentTelemetry: DeckTelemetry = {
    isStreaming: false,
    streamDurationSec: 0,
    fps: 0,
    bitrateKbps: 0,
    cpuPercent: null,
    batteryPercent: null,
    deviceTempC: null,
    activePresetName: 'Belum dipilih',
    micMuted: false,
    audioMuted: false,
    musicNowPlaying: 'Belum memutar musik',
    musicIsPlaying: false,
    viewerCount: 0,
  };

  constructor() {
    this.initChannel();
  }

  private initChannel() {
    if (typeof window !== 'undefined' && 'BroadcastChannel' in window) {
      try {
        this.channel = new BroadcastChannel('syntxrr_stream_deck_bus');
        this.channel.onmessage = (event) => {
          this.handleIncomingMessage(event.data);
        };
      } catch (e) {
        console.warn('BroadcastChannel not supported or error:', e);
      }
    }
  }

  private handleIncomingMessage(data: any) {
    if (!data || typeof data !== 'object') return;

    switch (data.type) {
      case 'DECK_COMMAND':
        this.onReceiveCommand(data.packet as DeckCommandPacket, 'local_channel');
        break;
      case 'DECK_ACK':
        this.ackListeners.forEach((fn) => fn(data.ack as DeckCommandAck));
        break;
      case 'DECK_TELEMETRY':
        this.currentTelemetry = data.telemetry as DeckTelemetry;
        this.telemetryListeners.forEach((fn) => fn(this.currentTelemetry));
        break;
      case 'DECK_PING':
        if (this.currentRole === 'host') {
          this.handleRemotePing(data.deviceId, data.deviceName, data.token);
        }
        break;
    }
  }

  // --- HOST ROLE METHODS ---
  public startHost(hostDeviceName = 'Android Streaming Phone'): DeckPairingData {
    this.currentRole = 'host';
    this.nativeHostActive = false;
    const pairingPin = Math.floor(100000 + Math.random() * 900000).toString();
    const token = `tok_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;
    const sessionId = `ses_${Date.now()}`;

    const hostIp =
      typeof window !== 'undefined' && window.location.hostname
        ? `${window.location.hostname} (tab lokal)`
        : 'browser-local-channel';

    this.pairingData = {
      hostIp,
      port: 0,
      pairingPin,
      pairingToken: token,
      sessionId,
      hostDeviceName,
      createdAt: Date.now(),
      lanReachable: false,
      transportMode: 'browser_local_channel',
    };

    if (this.heartbeatInterval) clearInterval(this.heartbeatInterval);
    this.heartbeatInterval = setInterval(() => {
      this.broadcastTelemetry(this.currentTelemetry);
    }, 1500);

    return this.pairingData;
  }

  public async startHostSession(
    hostDeviceName = 'Android Streaming Master',
    catalog?: { pages?: DeckPage[]; buttons?: DeckButton[] },
  ): Promise<DeckPairingData> {
    if (!isNativeAndroidLanHostSupported()) {
      return this.startHost(hostDeviceName);
    }

    await this.cleanupNativeListeners();
    this.currentRole = 'host';
    try {
      const cmdHandle = await StreamDeckNative.addListener('deckCommand', (packet) => {
        this.onReceiveCommand(packet, 'native_lan');
      });
      const devHandle = await StreamDeckNative.addListener('remoteDevicesChanged', (event) => {
        const nextMap = new Map<string, ConnectedRemoteDevice>();
        for (const dev of event?.devices || []) {
          if (dev?.deviceId) {
            nextMap.set(dev.deviceId, dev);
          }
        }
        this.connectedRemotes = nextMap;
        this.notifyRemoteListChange();
      });
      this.nativeListeners.push(cmdHandle, devHandle);

      const info = await StreamDeckNative.startLanHost({
        port: 38420,
        hostDeviceName,
        pages: catalog?.pages || DEFAULT_DECK_PAGES,
        buttons: catalog?.buttons || DEFAULT_DECK_BUTTONS,
        telemetry: this.currentTelemetry,
      });

      this.nativeHostActive = true;
      this.pairingData = {
        ...info,
        transportMode: 'native_android_lan',
      };

      if (this.heartbeatInterval) clearInterval(this.heartbeatInterval);
      this.heartbeatInterval = setInterval(() => {
        this.broadcastTelemetry(this.currentTelemetry);
        void StreamDeckNative.updateLanTelemetry({ telemetry: this.currentTelemetry }).catch(() => {});
      }, 1500);

      return this.pairingData;
    } catch (err) {
      console.warn('Native LAN Stream Deck host failed to start, falling back to local channel:', err);
      await this.cleanupNativeListeners();
      return this.startHost(hostDeviceName);
    }
  }

  private async cleanupNativeListeners() {
    const handles = this.nativeListeners.splice(0, this.nativeListeners.length);
    for (const handle of handles) {
      try {
        await handle.remove();
      } catch {
        // ignore listener cleanup errors
      }
    }
  }

  public stopHost() {
    this.currentRole = 'idle';
    if (this.heartbeatInterval) {
      clearInterval(this.heartbeatInterval);
      this.heartbeatInterval = null;
    }
    if (this.nativeHostActive) {
      this.nativeHostActive = false;
      void StreamDeckNative.stopLanHost().catch(() => {});
      void this.cleanupNativeListeners();
    }
    this.connectedRemotes.clear();
    this.notifyRemoteListChange();
  }

  public async stopHostSession(): Promise<void> {
    this.stopHost();
    await this.cleanupNativeListeners();
  }

  public getPairingData(): DeckPairingData | null {
    return this.pairingData;
  }

  public updateTelemetry(partial: Partial<DeckTelemetry>) {
    this.currentTelemetry = { ...this.currentTelemetry, ...partial };
    if (this.currentRole === 'host') {
      this.broadcastTelemetry(this.currentTelemetry);
      if (this.nativeHostActive) {
        void StreamDeckNative.updateLanTelemetry({ telemetry: this.currentTelemetry }).catch(() => {});
      }
    }
  }

  public updateDeckCatalog(pages: DeckPage[], buttons: DeckButton[]) {
    if (this.nativeHostActive) {
      void StreamDeckNative.setLanCatalog({ pages, buttons }).catch(() => {});
    }
  }

  public broadcastTelemetry(telemetry: DeckTelemetry) {
    if (this.channel) {
      this.channel.postMessage({
        type: 'DECK_TELEMETRY',
        telemetry,
      });
    }
  }

  private handleRemotePing(deviceId: string, deviceName: string, token: string) {
    if (!this.pairingData || this.pairingData.pairingToken !== token) {
      return;
    }

    const existing = this.connectedRemotes.get(deviceId);
    if (!existing) {
      const newDev: ConnectedRemoteDevice = {
        deviceId,
        deviceName: deviceName || 'HP Remote Pengendali',
        connectedAt: Date.now(),
        lastPing: Date.now(),
        isApproved: true,
      };
      this.connectedRemotes.set(deviceId, newDev);
      this.notifyRemoteListChange();
    } else {
      existing.lastPing = Date.now();
    }
  }

  public revokeDevice(deviceId: string) {
    if (this.nativeHostActive) {
      void StreamDeckNative.revokeLanDevice({ deviceId }).catch(() => {});
    }
    this.connectedRemotes.delete(deviceId);
    this.notifyRemoteListChange();
  }

  private notifyRemoteListChange() {
    const list = Array.from(this.connectedRemotes.values());
    this.remoteDeviceListListeners.forEach((fn) => fn(list));
  }

  private notifyRemoteStateChange() {
    this.remoteStateListeners.forEach((fn) => fn({ ...this.lanRemoteState }));
  }

  public onCommand(callback: (packet: DeckCommandPacket, reply: (ack: DeckCommandAck) => void) => void) {
    this.commandListeners.add(callback);
    return () => this.commandListeners.delete(callback);
  }

  private onReceiveCommand(packet: DeckCommandPacket, via: 'local_channel' | 'native_lan') {
    if (this.currentRole !== 'host') return;

    const sendFinalAck = (ack: DeckCommandAck) => {
      if (via === 'native_lan') {
        void StreamDeckNative.acknowledgeCommand({
          ...ack,
          hostTelemetry: this.currentTelemetry,
        }).catch(() => {});
      } else {
        this.sendAck(ack);
      }
    };

    // Enforce Host command allowlist + supported command policy
    if (!DECK_COMMAND_ALLOWLIST.has(packet.command) || !isDeckCommandSupportedOnHost(packet.command)) {
      sendFinalAck({
        messageId: packet.messageId,
        status: 'REJECTED',
        timestamp: Date.now(),
        error: `Perintah '${packet.command}' tidak diizinkan melalui remote Stream Deck.`,
      });
      return;
    }

    if (via === 'local_channel') {
      if (this.pairingData && packet.token !== this.pairingData.pairingToken) {
        sendFinalAck({
          messageId: packet.messageId,
          status: 'REJECTED',
          timestamp: Date.now(),
          error: 'Token otentikasi remote tidak cocok dengan Host.',
        });
        return;
      }
      this.sendAck({
        messageId: packet.messageId,
        status: 'RECEIVED',
        timestamp: Date.now(),
      });
    }

    if (this.commandListeners.size === 0) {
      sendFinalAck({
        messageId: packet.messageId,
        status: 'FAILED',
        timestamp: Date.now(),
        error: 'Belum ada handler kontrol Host yang aktif.',
      });
      return;
    }

    this.commandListeners.forEach((listener) => {
      listener(packet, (ack) => {
        sendFinalAck(ack);
      });
    });
  }

  private sendAck(ack: DeckCommandAck) {
    if (this.channel) {
      this.channel.postMessage({
        type: 'DECK_ACK',
        ack: {
          ...ack,
          hostTelemetry: this.currentTelemetry,
        },
      });
    }
  }

  // --- REMOTE ROLE METHODS ---
  public connectAsRemote(token: string, deviceName = 'Remote Phone HP2') {
    this.disconnectRemote();
    this.currentRole = 'remote';
    this.remoteTransport = 'local_channel';
    this.remotePairingToken = token;
    const deviceId = `remote_${Math.random().toString(36).substring(2, 8)}`;

    const sendPing = () => {
      if (this.channel) {
        this.channel.postMessage({
          type: 'DECK_PING',
          deviceId,
          deviceName,
          token: this.remotePairingToken,
        });
      }
    };

    sendPing();
    this.heartbeatInterval = setInterval(sendPing, 2000);
    this.lanRemoteState = {
      connected: true,
      reconnecting: false,
      deviceId,
      sessionToken: token,
      hostDeviceName: 'Host Tab Browser Lokal',
    };
    this.notifyRemoteStateChange();
  }

  public async connectLanRemote(options: {
    hostIp: string;
    port?: number;
    pin?: string;
    token?: string;
    deviceName?: string;
  }): Promise<LanRemoteSessionState> {
    const cleanHost = options.hostIp.trim();
    const port = Number(options.port || 38420);
    const pin = options.pin?.trim() || '';
    const token = options.token?.trim() || '';
    const deviceName = options.deviceName?.trim() || 'SYNTXRR Remote';

    if (!cleanHost) {
      throw new Error('Masukkan IP Address Host LAN (contoh: 192.168.1.25).');
    }
    if (!Number.isFinite(port) || port <= 0 || port > 65535) {
      throw new Error('Port server LAN Host tidak valid (1–65535).');
    }
    if (!pin && !token) {
      throw new Error('Masukkan 6-digit PIN atau Token Pairing dari layar Host Android.');
    }

    this.disconnectRemote();
    const useNativeSocket = isNativeAndroidLanHostSupported();

    if (!useNativeSocket && typeof window !== 'undefined' && window.location?.protocol === 'https:') {
      const isLocalLoopback = cleanHost === 'localhost' || cleanHost === '127.0.0.1';
      if (!isLocalLoopback) {
        throw new Error(
          `Browser membuka aplikasi melalui HTTPS sehingga memblokir permintaan langsung ke http://${cleanHost}:${port}. Buka http://${cleanHost}:${port} langsung di browser perangkat kedua atau gunakan APK Android sebagai Remote.`,
        );
      }
    }

    const deviceId = `remote_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    let resp: Record<string, any>;

    if (useNativeSocket) {
      resp = await StreamDeckNative.pairRemoteLan({
        hostIp: cleanHost,
        port,
        pin: pin || undefined,
        token: token || undefined,
        deviceId,
        deviceName,
      });
    } else {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 4500);
      try {
        const httpRes = await fetch(`http://${cleanHost}:${port}/api/deck/pair`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ...(pin ? { pin } : {}),
            ...(token ? { token } : {}),
            deviceId,
            deviceName,
          }),
          signal: controller.signal,
        });
        resp = await httpRes.json().catch(() => ({}));
        resp.httpStatus = httpRes.status;
      } finally {
        clearTimeout(timeout);
      }
    }

    if (!resp?.success || !resp?.sessionToken) {
      throw new Error(resp?.error || `Pairing LAN ditolak Host (HTTP ${resp?.httpStatus || 401}).`);
    }

    this.currentRole = 'remote';
    this.remoteTransport = useNativeSocket ? 'lan_native' : 'lan_http';
    this.remotePairingToken = String(resp.sessionToken);
    if (resp.telemetry) {
      this.currentTelemetry = resp.telemetry as DeckTelemetry;
      this.telemetryListeners.forEach((fn) => fn(this.currentTelemetry));
    }

    this.lanRemoteState = {
      connected: true,
      reconnecting: false,
      hostIp: cleanHost,
      port,
      hostDeviceName: resp.hostDeviceName || 'SYNTXRR Android Host',
      sessionToken: String(resp.sessionToken),
      deviceId: String(resp.deviceId || deviceId),
      pages: Array.isArray(resp.pages) ? resp.pages : undefined,
      buttons: Array.isArray(resp.buttons) ? resp.buttons : undefined,
    };
    this.notifyRemoteStateChange();

    if (this.lanPollInterval) clearInterval(this.lanPollInterval);
    this.lanPollInterval = setInterval(() => {
      void this.pollLanHostOnce();
    }, 1500);

    return { ...this.lanRemoteState };
  }

  private async pollLanHostOnce(): Promise<void> {
    if (this.currentRole !== 'remote') return;
    if (this.remoteTransport !== 'lan_native' && this.remoteTransport !== 'lan_http') return;
    const { hostIp, port, sessionToken } = this.lanRemoteState;
    if (!hostIp || !port || !sessionToken) return;

    try {
      let resp: Record<string, any>;
      if (this.remoteTransport === 'lan_native') {
        resp = await StreamDeckNative.pollRemoteLanTelemetry({
          hostIp,
          port,
          token: sessionToken,
        });
      } else {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 3500);
        try {
          const httpRes = await fetch(`http://${hostIp}:${port}/api/deck/telemetry`, {
            headers: { Authorization: `Bearer ${sessionToken}` },
            signal: controller.signal,
          });
          resp = await httpRes.json().catch(() => ({}));
          resp.httpStatus = httpRes.status;
        } finally {
          clearTimeout(timeout);
        }
      }

      if (resp?.httpStatus === 401 || resp?.httpStatus === 403) {
        const errMsg = resp?.error || 'Sesi remote diputus atau dicabut oleh Host.';
        this.disconnectRemote(false);
        this.lanRemoteState = { connected: false, reconnecting: false, error: errMsg };
        this.notifyRemoteStateChange();
        return;
      }

      if (resp?.telemetry) {
        this.currentTelemetry = resp.telemetry as DeckTelemetry;
        this.telemetryListeners.forEach((fn) => fn(this.currentTelemetry));
      }

      if (this.lanRemoteState.reconnecting || !this.lanRemoteState.connected) {
        this.lanRemoteState = {
          ...this.lanRemoteState,
          connected: true,
          reconnecting: false,
          error: undefined,
        };
        this.notifyRemoteStateChange();
      }
    } catch {
      this.lanRemoteState = {
        ...this.lanRemoteState,
        reconnecting: true,
        error: 'Koneksi ke Host LAN terputus sementara — mencoba menyambung ulang...',
      };
      this.notifyRemoteStateChange();
    }
  }

  public disconnectRemote(notifyHost = true) {
    const prevTransport = this.remoteTransport;
    const { hostIp, port, sessionToken } = this.lanRemoteState;

    if (notifyHost && hostIp && port && sessionToken) {
      if (prevTransport === 'lan_native') {
        void StreamDeckNative.disconnectRemoteLan({ hostIp, port, token: sessionToken }).catch(() => {});
      } else if (prevTransport === 'lan_http') {
        void fetch(`http://${hostIp}:${port}/api/deck/disconnect`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${sessionToken}` },
        }).catch(() => {});
      }
    }

    this.currentRole = 'idle';
    this.remoteTransport = 'none';
    this.remotePairingToken = '';
    if (this.heartbeatInterval) {
      clearInterval(this.heartbeatInterval);
      this.heartbeatInterval = null;
    }
    if (this.lanPollInterval) {
      clearInterval(this.lanPollInterval);
      this.lanPollInterval = null;
    }
    this.lanRemoteState = { connected: false };
    this.notifyRemoteStateChange();
  }

  public async sendCommand(command: DeckCommandType, payload?: any): Promise<DeckCommandAck> {
    const messageId = `msg_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
    const packet: DeckCommandPacket = {
      messageId,
      command,
      payload,
      timestamp: Date.now(),
      sessionId: 'syntxrr_session',
      senderDeviceId: this.lanRemoteState.deviceId || 'remote_client',
      token: this.remotePairingToken,
    };

    if (this.remoteTransport === 'lan_native' || this.remoteTransport === 'lan_http') {
      const { hostIp, port, sessionToken } = this.lanRemoteState;
      if (!hostIp || !port || !sessionToken) {
        throw new Error('Remote LAN belum terhubung ke Host.');
      }

      let resp: Record<string, any>;
      if (this.remoteTransport === 'lan_native') {
        resp = await StreamDeckNative.sendRemoteLanCommand({
          hostIp,
          port,
          token: sessionToken,
          packet,
        });
      } else {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 5000);
        try {
          const httpRes = await fetch(`http://${hostIp}:${port}/api/deck/command`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${sessionToken}`,
            },
            body: JSON.stringify(packet),
            signal: controller.signal,
          });
          resp = await httpRes.json().catch(() => ({}));
          resp.httpStatus = httpRes.status;
        } finally {
          clearTimeout(timeout);
        }
      }

      if (resp?.httpStatus === 401) {
        this.disconnectRemote(false);
        throw new Error(resp?.error || 'Sesi remote dicabut oleh Host. Lakukan pairing ulang.');
      }
      if (resp?.hostTelemetry) {
        this.currentTelemetry = resp.hostTelemetry as DeckTelemetry;
        this.telemetryListeners.forEach((fn) => fn(this.currentTelemetry));
      }
      return {
        messageId: String(resp?.messageId || messageId),
        status: (resp?.status || 'FAILED') as DeckCommandAck['status'],
        timestamp: Number(resp?.timestamp || Date.now()),
        error: resp?.error,
        hostTelemetry: resp?.hostTelemetry,
      };
    }

    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        cleanup();
        reject(new Error('Waktu tunggu balasan dari Host habis (Timeout 4s). Pastikan Host aktif di tab yang sama.'));
      }, 4000);

      const cleanup = () => {
        clearTimeout(timeout);
        this.ackListeners.delete(handleAck);
      };

      const handleAck = (ack: DeckCommandAck) => {
        if (ack.messageId === messageId) {
          if (ack.status === 'SUCCESS' || ack.status === 'REJECTED' || ack.status === 'FAILED') {
            cleanup();
            resolve(ack);
          }
        }
      };

      this.ackListeners.add(handleAck);

      if (this.channel) {
        this.channel.postMessage({
          type: 'DECK_COMMAND',
          packet,
        });
      } else {
        cleanup();
        reject(new Error('Kanal komunikasi browser tidak tersedia.'));
      }
    });
  }

  public onTelemetry(callback: (telemetry: DeckTelemetry) => void) {
    this.telemetryListeners.add(callback);
    callback(this.currentTelemetry);
    return () => this.telemetryListeners.delete(callback);
  }

  public onRemoteDevicesChange(callback: (devices: ConnectedRemoteDevice[]) => void) {
    this.remoteDeviceListListeners.add(callback);
    callback(Array.from(this.connectedRemotes.values()));
    return () => this.remoteDeviceListListeners.delete(callback);
  }

  public onRemoteConnectionChange(callback: (state: LanRemoteSessionState) => void) {
    this.remoteStateListeners.add(callback);
    callback({ ...this.lanRemoteState });
    return () => this.remoteStateListeners.delete(callback);
  }
}

export const streamDeckService = new StreamDeckService();
