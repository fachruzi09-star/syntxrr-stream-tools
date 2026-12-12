/**
 * nativeCompanionBridge.ts
 *
 * TypeScript wrapper for SYNTXRR STREAM Mode A (TikTok LIVE Companion) native bridge.
 * Interfaces with FloatingCompanionPlugin on Android devices running under Capacitor.
 * Provides safe, truthful fallbacks for desktop and standard browser environments.
 */

import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core';
import type {
  TikTokConnectionDiagnostics,
  TikTokConnectionMethod,
  TikTokConnectionState,
  TikTokCookieWarmUpResult,
  TikTokDiagnosticStage,
  TikTokHandshakeBodyKind,
  TikTokHandshakeResponseClass,
  TikTokRoomStatus,
  TikTokTransportMode,
} from '../types';
import type { NativeDeliveryMode } from './liveEventOwnership';
import {
  buildBackgroundRuntimeRules,
  type BackgroundRuntimeConfigInput,
  type BackgroundRuntimeRules,
} from './backgroundRuntimeConfig';
import { createTikTokEventAckBatcher } from './tiktokEventAck';

export interface OverlayPermissionResult {
  granted: boolean;
  openedSettings?: boolean;
  message?: string;
}

export interface NotificationPermissionResult {
  granted: boolean;
  message?: string;
}

export interface MicPermissionResult {
  granted: boolean;
  message?: string;
}

export interface StartCompanionOptions {
  requireOverlay?: boolean;
}

export interface CompanionStatusResult {
  isRunning: boolean;
  success?: boolean;
  overlayActive?: boolean;
  overlayPermissionGranted?: boolean;
  message?: string;
}

export interface FloatingHudStatusResult {
  success?: boolean;
  isVisible: boolean;
  message?: string;
}

// =========================================================================
// Floating HUD model (native overlay panel content)
// =========================================================================

export type HudPanelId = 'overview' | 'chat' | 'soundboard' | 'music' | 'mixer';
export type HudChatTab = 'chat' | 'gift' | 'like' | 'follow';
export type HudStatusTone = 'ok' | 'warn' | 'off';

export interface HudMetricItem {
  label: string;
  value: string;
  tone?: HudStatusTone;
}

export interface HudSectionItem {
  label: string;
  value: string;
  tone?: HudStatusTone;
}

export interface HudSectionModel {
  title: string;
  items: HudSectionItem[];
}

export interface HudRowModel {
  label: string;
  sub?: string;
  trailing?: string;
  /** Aksi yang dikirim balik lewat hudCommand. Kosong = baris pasif. */
  action?: string;
  id?: string;
}

export interface HudTabModel {
  id: string;
  label: string;
}

export interface HudSliderModel {
  id: string;
  label: string;
  value: number;
  max?: number;
  action: string;
}

export interface HudMeterModel {
  label: string;
  value: number;
  muted: boolean;
  available: boolean;
}

/** Tombol aksi ringkas di panel (mis. Play/Pause, Next). Teks saja, tanpa emoji. */
export interface HudButtonModel {
  label: string;
  action: string;
  id?: string;
  active?: boolean;
}

/** Grid tombol persegi (mis. Soundboard 3/4 kolom). */
export interface HudGridModel {
  columns: number;
  items: HudButtonModel[];
}

export interface HudStateModel {
  panel: HudPanelId;
  title: string;
  subtitle?: string;
  status: { text: string; tone: HudStatusTone };
  alert?: { text: string; tone: HudStatusTone };
  metrics?: HudMetricItem[];
  sections?: HudSectionModel[];
  tabs?: HudTabModel[];
  activeTab?: string;
  paused?: boolean;
  unreadCount?: number;
  tabCounts?: Partial<Record<HudChatTab, number>>;
  mode?: 'mode_a' | 'mode_b';
  routeLabel?: string;
  micControlSupported?: boolean;
  buttons?: HudButtonModel[];
  grid?: HudGridModel;
  sliders?: HudSliderModel[];
  meter?: HudMeterModel;
  rows?: HudRowModel[];
  /** Cache baris untuk tiap tab chat agar native HUD dapat berpindah tab instan tanpa menunggu JS. */
  rowsByTab?: Partial<Record<HudChatTab, HudRowModel[]>>;
  /** Teks kosong per tab chat untuk fallback cache native. */
  emptyTextByTab?: Partial<Record<HudChatTab, string>>;
  /** Tinggi area daftar (dp) agar panel tidak berubah ukuran saat event baru masuk. */
  listHeightDp?: number;
  emptyText?: string;
}

export interface HudCommandPayload {
  action: string;
  id?: string;
  value?: number;
  handledByNative?: boolean;
}

export interface HudPanelChangedPayload {
  panel?: HudPanelId;
}

/** Dikirim native saat aplikasi kembali ke foreground agar panel menyegarkan status. */
export interface HudResyncPayload {
  panel?: HudPanelId | null;
  isVisible?: boolean;
  timestamp?: number;
}

export interface NativeTikTokStatePayload {
  state: TikTokConnectionState;
  transport: TikTokTransportMode;
  connectionMethod?: TikTokConnectionMethod;
  roomStatus?: TikTokRoomStatus;
  username: string;
  roomId: string;
  roomOwnerUserId?: string;
  viewerCount: number;
  totalLikeCount: number;
  message: string;
  errorCode?: string;
  timestamp?: number;
  diagnosticStage?: TikTokDiagnosticStage;
  roomLookupHttpStatus?: number | null;
  hasTtwidCookie?: boolean;
  cookieWarmUpHomepageHttpStatus?: number | null;
  cookieWarmUpHomepageHasSetCookie?: boolean | null;
  cookieWarmUpHomepageCookieCount?: number | null;
  cookieWarmUpHomepageHasTtwid?: boolean | null;
  cookieWarmUpLivePageAttempted?: boolean | null;
  cookieWarmUpLivePageHttpStatus?: number | null;
  cookieWarmUpLivePageHasSetCookie?: boolean | null;
  cookieWarmUpLivePageCookieCount?: number | null;
  cookieWarmUpLivePageHasTtwid?: boolean | null;
  cookieWarmUpResult?: TikTokCookieWarmUpResult | null;
  websocketHttpStatus?: number | null;
  websocketAttemptHost?: string | null;
  websocketContentType?: string | null;
  websocketRedirectLocation?: string | null;
  websocketServerHeader?: string | null;
  websocketUpgradeHeader?: string | null;
  websocketConnectionHeader?: string | null;
  websocketHasAcceptHeader?: boolean | null;
  websocketBodyBytes?: number | null;
  websocketBodyKind?: TikTokHandshakeBodyKind | null;
  websocketResponseClass?: TikTokHandshakeResponseClass | null;
  websocketRejectionReason?: string | null;
  roomEntryFrameSent?: boolean;
  roomEntryConfirmed?: boolean;
  eventReceivedBeforeRoomAck?: boolean;
  lastPayloadType?: string | null;
  lastFrameReceivedAt?: number | null;
  decodedEventCount?: number;
  lastDecodedEventMethod?: string | null;
  lastEventReceivedAt?: number | null;
  lastTransportError?: string | null;
  diagnostics?: Partial<TikTokConnectionDiagnostics> | null;
}

export interface NativeTikTokRawEventPayload {
  method: string;
  nativeSequence?: number;
  nativeSessionId?: number;
  /** Keputusan ownership dari native runtime: live | native_executed | replay. */
  nativeDeliveryMode?: NativeDeliveryMode;
  /** True bila native sudah menjalankan side effect event ini (TTS/SFX). */
  nativeSideEffectApplied?: boolean;
  /** True bila command chat sudah diproses langsung oleh NativeSongRequestManager. */
  nativeSongRequestHandled?: boolean;
  nativeSongRequestStage?: string;
  nativeSongRequestReason?: string;
  nativeRuntimeGeneration?: number;
  /** Timestamp lokal Android (System.currentTimeMillis) saat frame diterima native. */
  nativeReceivedAtMs?: number;
  msgId?: string;
  createTime?: number;
  userId?: string;
  username?: string;
  nickname?: string;
  avatarUrl?: string;
  content?: string;
  giftId?: string;
  giftName?: string;
  repeatCount?: number;
  groupCount?: number;
  repeatEnd?: number;
  diamondCount?: number;
  giftImage?: string;
  likeCount?: number;
  totalLikeCount?: number;
  action?: number;
  followCount?: number;
  displayKey?: string;
  memberCount?: number;
  viewerCount?: number;
  controlAction?: number;
}

export interface NativeTikTokEventBatchPayload {
  sessionId: number;
  events: NativeTikTokRawEventPayload[];
  firstSequence: number;
  lastSequence: number;
  droppedPendingCount: number;
  coalescedViewerCount: number;
}

export interface NativeTikTokReplaySnapshot {
  sessionId: number;
  events: NativeTikTokRawEventPayload[];
  oldestSequence: number;
  latestSequence: number;
  overflow: boolean;
  droppedCount: number;
  hasMore: boolean;
  sessionChanged: boolean;
}

export interface FloatingCompanionPluginInterface {
  checkOverlayPermission(): Promise<{ granted: boolean }>;
  requestOverlayPermission(): Promise<{ granted: boolean; openedSettings: boolean }>;
  checkNotificationPermission(): Promise<{ granted: boolean }>;
  requestNotificationPermission(): Promise<{ granted: boolean }>;
  checkMicPermission(): Promise<{ granted: boolean }>;
  requestMicPermission(): Promise<{ granted: boolean }>;
  startCompanion(options?: { requireOverlay?: boolean }): Promise<{
    success: boolean;
    isRunning: boolean;
    overlayActive?: boolean;
    overlayPermissionGranted?: boolean;
    message: string;
  }>;
  stopCompanion(): Promise<{
    success: boolean;
    isRunning: boolean;
    overlayActive?: boolean;
    message: string;
  }>;
  isCompanionRunning(): Promise<{ isRunning: boolean }>;
  // Phase 4.3B: Native Floating HUD Methods
  showFloatingHud(options?: FloatingHudOptions): Promise<FloatingHudStatusResult>;
  updateFloatingHud(options?: FloatingHudOptions): Promise<FloatingHudStatusResult>;
  hideFloatingHud(): Promise<FloatingHudStatusResult>;
  isFloatingHudVisible(): Promise<{ isVisible: boolean }>;
  // Phase 4.4: HUD model + command channel
  pushHudState(options: { model: string }): Promise<{ accepted: boolean }>;
  collapseHudContent(): Promise<{ success: boolean }>;
  getHudState(): Promise<{ isVisible: boolean; activePanel?: HudPanelId }>;
  // Tahap 2A-3: Mode A TikTok LIVE native connector
  connectTikTokLive(options: {
    username: string;
    eulerApiKey?: string;
    eulerJwtKey?: string;
    allowEulerFallback?: boolean;
    connectionMethod?: TikTokConnectionMethod;
  }): Promise<{ accepted: boolean; status?: NativeTikTokStatePayload }>;
  disconnectTikTokLive(): Promise<{ success: boolean; status?: NativeTikTokStatePayload }>;
  getTikTokLiveStatus(): Promise<NativeTikTokStatePayload>;
  getTikTokLiveEventsSince(options?: {
    sessionId?: number;
    afterSequence?: number;
    limit?: number;
  }): Promise<NativeTikTokReplaySnapshot>;
  addListener(
    eventName: 'floatingHudClick',
    listenerFunc: (data: { timestamp: number }) => void
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'hudCommand',
    listenerFunc: (data: HudCommandPayload) => void
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'hudPanelChanged',
    listenerFunc: (data: HudPanelChangedPayload) => void
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'hudResync',
    listenerFunc: (data: HudResyncPayload) => void
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'tiktokLiveState',
    listenerFunc: (data: NativeTikTokStatePayload) => void
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'tiktokLiveEventBatch',
    listenerFunc: (data: NativeTikTokEventBatchPayload) => void
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'tiktokLiveEvent',
    listenerFunc: (data: NativeTikTokRawEventPayload) => void
  ): Promise<PluginListenerHandle>;
  /**
   * ACK eksplisit bahwa event batch sudah diterima dan masuk jalur pemrosesan
   * TikTokLiveConnector. Native hanya boleh menutup utang efek setelah ACK ini.
   */
  ackTikTokEventBatch(options: {
    sessionId: number;
    sequences: number[];
  }): Promise<{ accepted?: boolean; confirmed?: number; duplicates?: number; ignored?: number }>;
  syncSongRequestState(options: NativeSongRequestSyncPayload): Promise<{ synced?: boolean }>;
  getNativeSongRequestState(): Promise<NativeSongRequestStateSnapshot>;
  stageLocalSongRequestAudio(options: {
    assetKey: string;
    dataBase64: string;
    mimeType: string;
    fileName?: string;
  }): Promise<NativeLocalSongRequestStagingResult>;
  getStagedLocalSongRequestAudioKeys(): Promise<{ keys?: string[] }>;
  syncHudCustomSounds(options: {
    sounds?: NativeHudCustomSoundEntry[];
    removeIds?: string[];
  }): Promise<{ loaded?: number }>;
  exportJsonFile(options: {
    filename: string;
    content: string;
  }): Promise<{ success?: boolean; filename?: string }>;
}

export interface NativeLocalSongRequestStagingResult {
  staged: boolean;
  assetKey: string;
  nativeUri?: string;
  sizeBytes?: number;
  mimeType?: string;
  error?: string;
}

export interface NativeSongRequestQueueEntry {
  id: string;
  title: string;
  artist: string;
  provider: string;
  providerTrackId: string;
  sourceType: string;
  url: string;
  mimeType: string;
  durationSec: number;
  requester: string;
  requesterUserId?: string;
  licenseType: string;
  attribution: string;
  externalUrl?: string;
  requestedAt: number;
  localAssetId?: string;
  localSessionTrackId?: string;
  localAssetKey?: string;
}

export interface NativeSongRequestSyncPayload {
  enabled: boolean;
  maxQueueSize: number;
  cooldownSec: number;
  allowHostOverride: boolean;
  muted: boolean;
  volumeUnit: number;
  operatingMode: string;
  backendUrl?: string;
  jamendoClientId?: string;
  jamendoCommercialLicensed?: boolean;
  enableAudiusCatalog?: boolean;
  enableWikimediaCatalog?: boolean;
  enableOpenCcCatalog?: boolean;
  queue: NativeSongRequestQueueEntry[];
  currentTrack: NativeSongRequestQueueEntry | null;
  localStagingWarnings?: string[];
}

export interface NativeSongRequestNotice {
  id?: string;
  actor?: string;
  message: string;
  timestamp: number;
}

export interface NativeSongRequestStateSnapshot {
  dirty?: boolean;
  lastStatus?: string;
  muted?: boolean;
  volumeUnit?: number;
  currentTrack?: NativeSongRequestQueueEntry | null;
  queue?: NativeSongRequestQueueEntry[];
  notices?: NativeSongRequestNotice[];
  player?: {
    trackId?: string;
    title?: string;
    artist?: string;
    status?: string;
    isPlaying?: boolean;
    positionMs?: number;
    durationMs?: number;
  };
}

export interface NativeHudCustomSoundEntry {
  id: string;
  dataBase64: string;
  mimeType: string;
}

// Register the custom Capacitor native plugin
const FloatingCompanion = registerPlugin<FloatingCompanionPluginInterface>('FloatingCompanion');

/**
 * Mengirim ACK event TikTok ke native. Kegagalan dikembalikan sebagai `sent: false` agar
 * batcher bisa mencoba lagi (native akan mengirim ulang setelah batas waktu ACK).
 */
async function sendTikTokEventAck(sessionId: number, sequences: number[]): Promise<boolean> {
  if (!isNativeAndroid() || sequences.length === 0) {
    return false;
  }
  try {
    const result = await FloatingCompanion.ackTikTokEventBatch({ sessionId, sequences });
    return !!result && result.accepted !== false;
  } catch (error: any) {
    console.warn('Gagal mengirim ACK event TikTok ke native:', error);
    return false;
  }
}

/**
 * Batcher ACK: satu panggilan native per sesi/window, duplikat ditekan, sesi lama
 * diabaikan. ACK dikirim setelah event benar-benar masuk jalur pemrosesan connector.
 */
export const tiktokEventAckBatcher = createTikTokEventAckBatcher({
  send: sendTikTokEventAck,
});

/**
 * Dicatat oleh TikTokLiveConnector setelah event diterima jalur pemrosesan. Mengembalikan
 * `true` hanya setelah native mengonfirmasi penerimaan (atau `false` bila sesi berakhir/gagal).
 */
export function acknowledgeNativeTikTokEvent(sessionId: number, sequence: number): Promise<boolean> {
  return tiktokEventAckBatcher.record(sessionId, sequence);
}

/** Bersihkan antrean ACK tertunda ketika sesi berakhir. */
export function resetNativeTikTokEventAcks(sessionId?: number): void {
  if (sessionId === undefined) {
    tiktokEventAckBatcher.reset();
  } else {
    tiktokEventAckBatcher.endSession(sessionId);
  }
}

/** Kirim ACK yang masih tertunda (dipakai saat shutdown/uji). */
export async function flushTikTokEventAcks(): Promise<void> {
  await tiktokEventAckBatcher.flush();
}

/**
 * Check if the current execution runtime is a native Android environment.
 */
export function isNativeAndroid(): boolean {
  try {
    return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android';
  } catch {
    return false;
  }
}

/**
 * Check whether SYSTEM_ALERT_WINDOW (display over other apps) permission is granted.
 */
export async function checkOverlayPermission(): Promise<OverlayPermissionResult> {
  if (!isNativeAndroid()) {
    return {
      granted: false,
      message: 'Izin Overlay hanya berlaku pada aplikasi Android (APK). Di browser web/desktop, fitur overlay native tidak didukung.',
    };
  }

  try {
    const res = await FloatingCompanion.checkOverlayPermission();
    return {
      granted: !!res?.granted,
    };
  } catch (error: any) {
    return {
      granted: false,
      message: error?.message || 'Gagal memeriksa izin overlay Android.',
    };
  }
}

/**
 * Request SYSTEM_ALERT_WINDOW permission by directing the user to Android Settings.
 */
export async function requestOverlayPermission(): Promise<OverlayPermissionResult> {
  if (!isNativeAndroid()) {
    return {
      granted: false,
      openedSettings: false,
      message: 'Permintaan izin overlay tidak didukung di luar aplikasi Android (APK).',
    };
  }

  try {
    const res = await FloatingCompanion.requestOverlayPermission();
    return {
      granted: !!res?.granted,
      openedSettings: !!res?.openedSettings,
    };
  } catch (error: any) {
    return {
      granted: false,
      openedSettings: false,
      message: error?.message || 'Gagal membuka halaman izin overlay sistem Android.',
    };
  }
}

/**
 * Check whether POST_NOTIFICATIONS permission is granted for persistent status display.
 */
export async function checkNotificationPermission(): Promise<NotificationPermissionResult> {
  if (!isNativeAndroid()) {
    return {
      granted: false,
      message: 'Izin notifikasi native Android hanya dapat diperiksa pada runtime APK.',
    };
  }

  try {
    const res = await FloatingCompanion.checkNotificationPermission();
    return {
      granted: !!res?.granted,
    };
  } catch (error: any) {
    return {
      granted: false,
      message: error?.message || 'Gagal memeriksa izin notifikasi Android.',
    };
  }
}

/**
 * Request POST_NOTIFICATIONS permission from the user.
 */
export async function requestNotificationPermission(): Promise<NotificationPermissionResult> {
  if (!isNativeAndroid()) {
    return {
      granted: false,
      message: 'Izin notifikasi native Android tidak dapat diminta di browser web.',
    };
  }

  try {
    const res = await FloatingCompanion.requestNotificationPermission();
    return {
      granted: !!res?.granted,
    };
  } catch (error: any) {
    return {
      granted: false,
      message: error?.message || 'Gagal meminta izin notifikasi Android.',
    };
  }
}

/**
 * Check whether RECORD_AUDIO permission is granted for native mic monitoring.
 */
export async function checkMicPermission(): Promise<MicPermissionResult> {
  if (!isNativeAndroid()) {
    return {
      granted: false,
      message: 'Izin mikrofon native Android hanya dapat diperiksa pada runtime APK.',
    };
  }

  try {
    const res = await FloatingCompanion.checkMicPermission();
    return {
      granted: !!res?.granted,
    };
  } catch (error: any) {
    return {
      granted: false,
      message: error?.message || 'Gagal memeriksa izin mikrofon Android.',
    };
  }
}

/**
 * Request RECORD_AUDIO permission from the foreground Activity and refresh
 * CompanionService microphone foreground type when granted.
 */
export async function requestMicPermission(): Promise<MicPermissionResult> {
  if (!isNativeAndroid()) {
    return {
      granted: false,
      message: 'Izin mikrofon native Android tidak dapat diminta di browser web.',
    };
  }

  try {
    const res = await FloatingCompanion.requestMicPermission();
    return {
      granted: !!res?.granted,
    };
  } catch (error: any) {
    return {
      granted: false,
      message: error?.message || 'Gagal meminta izin mikrofon Android.',
    };
  }
}

/**
 * Start the native Android Companion Service.
 * Does NOT fake success in non-Android environments.
 */
export async function startCompanion(options?: StartCompanionOptions): Promise<CompanionStatusResult> {
  if (!isNativeAndroid()) {
    return {
      isRunning: false,
      success: false,
      overlayActive: false,
      overlayPermissionGranted: false,
      message: 'Companion Service hanya dapat dijalankan pada perangkat Android (Mode A). Di browser desktop atau OBS, gunakan Mode B.',
    };
  }

  try {
    const res = await FloatingCompanion.startCompanion({
      requireOverlay: options?.requireOverlay ?? false,
    });
    return {
      isRunning: !!res?.isRunning,
      success: !!res?.success,
      overlayActive: !!res?.overlayActive,
      overlayPermissionGranted: !!res?.overlayPermissionGranted,
      message: res?.message || 'Companion Service berhasil diaktifkan.',
    };
  } catch (error: any) {
    return {
      isRunning: false,
      success: false,
      overlayActive: false,
      overlayPermissionGranted: false,
      message: error?.message || 'Gagal menjalankan Companion Service.',
    };
  }
}

/**
 * Stop the native Android Companion Service.
 */
export async function stopCompanion(): Promise<CompanionStatusResult> {
  if (!isNativeAndroid()) {
    return {
      isRunning: false,
      success: false,
      overlayActive: false,
      message: 'Companion Service tidak aktif pada browser.',
    };
  }

  try {
    const res = await FloatingCompanion.stopCompanion();
    return {
      isRunning: !!res?.isRunning,
      success: !!res?.success,
      overlayActive: false,
      message: res?.message || 'Companion Service telah dihentikan.',
    };
  } catch (error: any) {
    return {
      isRunning: false,
      success: false,
      overlayActive: false,
      message: error?.message || 'Gagal menghentikan Companion Service.',
    };
  }
}

/**
 * Check whether the native Companion Service is currently running.
 */
export async function isCompanionRunning(): Promise<CompanionStatusResult> {
  if (!isNativeAndroid()) {
    return {
      isRunning: false,
      message: 'Native Companion Service tidak berjalan di lingkungan browser.',
    };
  }

  try {
    const res = await FloatingCompanion.isCompanionRunning();
    return {
      isRunning: !!res?.isRunning,
    };
  } catch (error: any) {
    return {
      isRunning: false,
      message: error?.message || 'Gagal membaca status Companion Service.',
    };
  }
}

/**
 * Display the native Android Floating HUD bubble overlay over other apps.
 * Fallback gracefully in web/browser environment.
 */
export interface FloatingHudOptions {
  /** Ukuran bubble dalam dp (native men-clamp ke 40-64). */
  sizeDp?: number;
  /** Opacity 30-100 (%). */
  opacity?: number;
  /** Sisi layar tempat bubble menempel. */
  position?: 'left' | 'right';
  /** Apakah kartu LIVE Overview disertakan sebagai beranda utama HUD. */
  includeOverview?: boolean;
  /** Daftar panel HUD yang aktif sesuai preferensi Settings. */
  enabledPanels?: HudPanelId[];
}

export async function showFloatingHud(
  options?: FloatingHudOptions
): Promise<FloatingHudStatusResult> {
  if (!isNativeAndroid()) {
    return {
      success: false,
      isVisible: false,
      message: 'Floating HUD native hanya didukung saat dijalankan di aplikasi Android (APK).',
    };
  }

  try {
    const res = await FloatingCompanion.showFloatingHud(options ?? {});
    return {
      success: !!res?.success,
      isVisible: !!res?.isVisible,
      message: res?.message || 'Floating HUD berhasil ditampilkan.',
    };
  } catch (error: any) {
    return {
      success: false,
      isVisible: false,
      message: error?.message || 'Gagal menampilkan Floating HUD.',
    };
  }
}

/**
 * Terapkan ukuran/opacity/sisi pada bubble yang SEDANG tampil, tanpa hide/show.
 * Native memakai updateViewLayout pada view yang sama, jadi tidak ada overlay ganda.
 * Di luar Android (atau saat bubble belum tampil) panggilan ini aman dan tidak
 * mengubah apa pun.
 */
export async function updateFloatingHud(
  options?: FloatingHudOptions
): Promise<FloatingHudStatusResult> {
  if (!isNativeAndroid()) {
    return {
      success: false,
      isVisible: false,
      message: 'Floating HUD native hanya didukung saat dijalankan di aplikasi Android (APK).',
    };
  }

  try {
    const res = await FloatingCompanion.updateFloatingHud(options ?? {});
    return {
      success: !!res?.success,
      isVisible: !!res?.isVisible,
      message: res?.message || 'Tampilan Floating HUD diperbarui.',
    };
  } catch (error: any) {
    return {
      success: false,
      isVisible: false,
      message: error?.message || 'Gagal memperbarui Floating HUD.',
    };
  }
}

/**
 * Hide and remove the native Android Floating HUD bubble overlay from screen.
 */
export async function hideFloatingHud(): Promise<FloatingHudStatusResult> {
  if (!isNativeAndroid()) {
    return {
      success: true,
      isVisible: false,
      message: 'Floating HUD tidak aktif pada browser.',
    };
  }

  try {
    const res = await FloatingCompanion.hideFloatingHud();
    return {
      success: !!res?.success,
      isVisible: false,
      message: res?.message || 'Floating HUD disembunyikan.',
    };
  } catch (error: any) {
    return {
      success: false,
      isVisible: false,
      message: error?.message || 'Gagal menyembunyikan Floating HUD.',
    };
  }
}

/**
 * Check whether the native Android Floating HUD is currently attached and visible.
 */
export async function isFloatingHudVisible(): Promise<FloatingHudStatusResult> {
  if (!isNativeAndroid()) {
    return {
      success: true,
      isVisible: false,
      message: 'Floating HUD tidak berjalan di lingkungan browser.',
    };
  }

  try {
    const res = await FloatingCompanion.isFloatingHudVisible();
    return {
      success: true,
      isVisible: !!res?.isVisible,
    };
  } catch (error: any) {
    return {
      success: false,
      isVisible: false,
      message: error?.message || 'Gagal memeriksa status Floating HUD.',
    };
  }
}

/**
 * Subscribe to native Floating HUD click events.
 * Returns a PluginListenerHandle for unsubscribing, or null in non-native environments.
 */
export async function onFloatingHudClick(
  callback: (data: { timestamp: number }) => void
): Promise<PluginListenerHandle | null> {
  if (!isNativeAndroid()) {
    return null;
  }

  try {
    return await FloatingCompanion.addListener('floatingHudClick', callback);
  } catch (error: any) {
    console.warn('Gagal mendaftarkan listener floatingHudClick:', error);
    return null;
  }
}

/**
 * Snapshot semua panel untuk overlay native (lihat buildHudSnapshot di hudController).
 * Native menyimpan tiap panel agar tetap dapat digambar saat WebView ditangguhkan.
 */
export interface HudSnapshotPayload {
  panels: Partial<Record<HudPanelId, HudStateModel>>;
  generatedAt: number;
}

/**
 * Kirim model panel (atau snapshot semua panel) HUD ke overlay native.
 * Native hanya menggambar; semua nilai berasal dari state aplikasi.
 */
export async function pushHudState(
  model: HudStateModel | HudSnapshotPayload
): Promise<{ accepted: boolean }> {
  if (!isNativeAndroid()) {
    return { accepted: false };
  }

  try {
    const res = await FloatingCompanion.pushHudState({ model: JSON.stringify(model) });
    return { accepted: !!res?.accepted };
  } catch (error: any) {
    console.warn('Gagal mengirim model HUD:', error);
    return { accepted: false };
  }
}

/** Tutup toolbar/panel HUD tanpa menyembunyikan bubble. */
export async function collapseHudContent(): Promise<{ success: boolean }> {
  if (!isNativeAndroid()) {
    return { success: false };
  }

  try {
    const res = await FloatingCompanion.collapseHudContent();
    return { success: !!res?.success };
  } catch (error: any) {
    console.warn('Gagal menutup panel HUD:', error);
    return { success: false };
  }
}

/** Status HUD sebenarnya (terpasang atau tidak, panel aktif). */
export async function getHudState(): Promise<{ isVisible: boolean; activePanel: HudPanelId | null }> {
  if (!isNativeAndroid()) {
    return { isVisible: false, activePanel: null };
  }

  try {
    const res = await FloatingCompanion.getHudState();
    return {
      isVisible: !!res?.isVisible,
      activePanel: (res?.activePanel as HudPanelId | undefined) ?? null,
    };
  } catch (error: any) {
    console.warn('Gagal membaca status HUD:', error);
    return { isVisible: false, activePanel: null };
  }
}

/** Perintah dari toolbar/panel HUD native. */
export async function onHudCommand(
  callback: (data: HudCommandPayload) => void
): Promise<PluginListenerHandle | null> {
  if (!isNativeAndroid()) {
    return null;
  }

  try {
    return await FloatingCompanion.addListener('hudCommand', callback);
  } catch (error: any) {
    console.warn('Gagal mendaftarkan listener hudCommand:', error);
    return null;
  }
}

/** Panel HUD dibuka/ditutup di sisi native. */
export async function onHudPanelChanged(
  callback: (data: HudPanelChangedPayload) => void
): Promise<PluginListenerHandle | null> {
  if (!isNativeAndroid()) {
    return null;
  }

  try {
    return await FloatingCompanion.addListener('hudPanelChanged', callback);
  } catch (error: any) {
    console.warn('Gagal mendaftarkan listener hudPanelChanged:', error);
    return null;
  }
}

/**
 * Aplikasi kembali ke foreground. Dipakai untuk menyegarkan model panel HUD agar status
 * tidak tertinggal setelah proses dibekukan sistem selama aplikasi di background.
 */
export async function onHudResync(
  callback: (data: HudResyncPayload) => void
): Promise<PluginListenerHandle | null> {
  if (!isNativeAndroid()) {
    return null;
  }

  try {
    return await FloatingCompanion.addListener('hudResync', callback);
  } catch (error: any) {
    console.warn('Gagal mendaftarkan listener hudResync:', error);
    return null;
  }
}

export async function connectTikTokLiveNative(options: {
  username: string;
  eulerApiKey?: string;
  eulerJwtKey?: string;
  allowEulerFallback?: boolean;
  connectionMethod?: TikTokConnectionMethod;
}): Promise<{ accepted: boolean; status?: NativeTikTokStatePayload; message?: string }> {
  if (!isNativeAndroid()) {
    return {
      accepted: false,
      message:
        'Koneksi langsung TikTok LIVE memerlukan runtime Android APK native karena browser web memblokir Cookie/User-Agent dan handshake WebSocket kustom.',
    };
  }

  try {
    return await FloatingCompanion.connectTikTokLive(options);
  } catch (error: any) {
    return {
      accepted: false,
      message: error?.message || 'Gagal memulai koneksi TikTok LIVE native.',
    };
  }
}

export async function disconnectTikTokLiveNative(): Promise<{
  success: boolean;
  status?: NativeTikTokStatePayload;
}> {
  if (!isNativeAndroid()) {
    tiktokEventAckBatcher.reset();
    return { success: true };
  }

  try {
    return await FloatingCompanion.disconnectTikTokLive();
  } catch {
    return { success: false };
  } finally {
    tiktokEventAckBatcher.reset();
  }
}

export async function getTikTokLiveStatusNative(): Promise<NativeTikTokStatePayload | null> {
  if (!isNativeAndroid()) {
    return null;
  }

  try {
    return await FloatingCompanion.getTikTokLiveStatus();
  } catch {
    return null;
  }
}

export async function onTikTokLiveState(
  callback: (data: NativeTikTokStatePayload) => void
): Promise<PluginListenerHandle | null> {
  if (!isNativeAndroid()) {
    return null;
  }

  try {
    return await FloatingCompanion.addListener('tiktokLiveState', callback);
  } catch (error: any) {
    console.warn('Gagal mendaftarkan listener tiktokLiveState:', error);
    return null;
  }
}

function isValidNativeTikTokRawEvent(value: unknown): value is NativeTikTokRawEventPayload {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.method !== 'string' || candidate.method.trim().length === 0) {
    return false;
  }
  if (
    candidate.nativeSequence !== undefined &&
    (typeof candidate.nativeSequence !== 'number' || !Number.isFinite(candidate.nativeSequence))
  ) {
    return false;
  }
  if (
    candidate.nativeSessionId !== undefined &&
    (typeof candidate.nativeSessionId !== 'number' || !Number.isFinite(candidate.nativeSessionId))
  ) {
    return false;
  }
  return true;
}

export interface BackgroundCatchUpResult {
  /** True bila konfirmasi benar-benar dikirim ke native. */
  requested: boolean;
  /** True bila catch-up ditutup oleh konfirmasi ini (backlog benar-benar selesai). */
  closed: boolean;
  catchUpPending: boolean;
  deliveredThrough: number;
  latestBufferedSequence: number | null;
  generation: number | null;
}

/**
 * Mengonfirmasi ke native bahwa backlog tampilan sudah selesai diproses.
 *
 * Revisi 26: konfirmasi membawa cursor pengiriman, dan native hanya menutup catch-up bila
 * cursor tersebut sudah mencapai sequence terakhir di buffer. Timer/grace tidak dipakai
 * sebagai bukti backlog selesai.
 */
export async function finishBackgroundCatchUp(
  latestBufferedSequence?: number
): Promise<BackgroundCatchUpResult> {
  const requestedSequence =
    typeof latestBufferedSequence === 'number' && Number.isFinite(latestBufferedSequence)
      ? Math.max(0, Math.trunc(latestBufferedSequence))
      : null;
  const skipped: BackgroundCatchUpResult = {
    requested: false,
    closed: false,
    catchUpPending: false,
    deliveredThrough: 0,
    latestBufferedSequence: requestedSequence,
    generation: null,
  };
  if (!isNativeAndroid()) {
    return skipped;
  }
  try {
    const plugin = FloatingCompanion as unknown as {
      finishBackgroundCatchUp?: (options?: {
        latestBufferedSequence?: number;
      }) => Promise<unknown>;
    };
    if (typeof plugin.finishBackgroundCatchUp !== 'function') {
      return skipped;
    }
    const raw = await plugin.finishBackgroundCatchUp(
      requestedSequence === null ? undefined : { latestBufferedSequence: requestedSequence }
    );
    const result = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
    return {
      requested: true,
      closed: result.closed === true,
      catchUpPending: result.catchUpPending === true,
      deliveredThrough:
        typeof result.deliveredThrough === 'number' && Number.isFinite(result.deliveredThrough)
          ? Math.max(0, Math.trunc(result.deliveredThrough))
          : 0,
      latestBufferedSequence:
        typeof result.latestBufferedSequence === 'number' && Number.isFinite(result.latestBufferedSequence)
          ? Math.max(0, Math.trunc(result.latestBufferedSequence))
          : requestedSequence,
      generation:
        typeof result.generation === 'number' && Number.isFinite(result.generation)
          ? Math.trunc(result.generation)
          : null,
    };
  } catch (error: any) {
    console.warn('Gagal mengonfirmasi catch-up background ke native:', error);
    return skipped;
  }
}

export interface BackgroundRuntimeConfigResult {
  applied: boolean;
  sessionGeneration: number;
}

export interface NativeCommandDispatchTelemetry {
  /** Native hanya menerima event chat '!' (bukan bukti JS memproses). */
  cmdReceivedNative: number;
  /** Perintah masuk antrean batch native (belum tentu terkirim). */
  cmdQueuedInNativeBatch: number;
  cmdDispatchedToJs: number;
  cmdBufferedNativeOnly: number;
  cmdDispatchFailed: number;
  cmdProcessedByNative: number;
  lastCmdDispatchSessionId: number;
  lastCmdDispatchSequence: number;
  lastCmdDispatchStage:
    | 'none'
    | 'dispatched_to_js_batch'
    | 'buffered_native_webview_inactive'
    | 'processed_by_native_song_request'
    | 'js_dispatch_failed'
    | string;
  lastCmdDispatchReason: string;
}

export interface BackgroundRuntimeStatsResult {
  interactive: boolean;
  sessionGeneration: number;
  stats: Record<string, unknown>;
  commandDispatch: NativeCommandDispatchTelemetry;
}

function readFiniteCounter(stats: Record<string, unknown>, key: string): number {
  const val = stats[key];
  return typeof val === 'number' && Number.isFinite(val) ? Math.max(0, Math.round(val)) : 0;
}

/**
 * Mengirim aturan native (TTS/SFX) ke runtime background.
 *
 * Konfigurasi ulang BUKAN sesi baru: plugin memakai adoptSession sehingga
 * generation dan ledger dedup tetap dipertahankan.
 */
export async function configureBackgroundRuntime(
  rules: BackgroundRuntimeRules
): Promise<BackgroundRuntimeConfigResult | null> {
  if (!isNativeAndroid()) {
    return null;
  }
  try {
    const plugin = FloatingCompanion as unknown as {
      configureBackgroundRuntime?: (options: { rules: BackgroundRuntimeRules }) => Promise<unknown>;
    };
    if (typeof plugin.configureBackgroundRuntime !== 'function') {
      return null;
    }
    const raw = (await plugin.configureBackgroundRuntime({ rules })) as Record<string, unknown> | null;
    if (!raw || typeof raw !== 'object') {
      return null;
    }
    return {
      applied: raw.applied === true,
      sessionGeneration:
        typeof raw.sessionGeneration === 'number' && Number.isFinite(raw.sessionGeneration)
          ? raw.sessionGeneration
          : 0,
    };
  } catch (error: any) {
    console.warn('Gagal mengirim konfigurasi background runtime ke native:', error);
    return null;
  }
}

/** Diagnostik ownership runtime native; null bila bukan Android atau plugin gagal. */
export async function getBackgroundRuntimeStats(): Promise<BackgroundRuntimeStatsResult | null> {
  if (!isNativeAndroid()) {
    return null;
  }
  try {
    const plugin = FloatingCompanion as unknown as {
      getBackgroundRuntimeStats?: () => Promise<unknown>;
    };
    if (typeof plugin.getBackgroundRuntimeStats !== 'function') {
      return null;
    }
    const raw = (await plugin.getBackgroundRuntimeStats()) as Record<string, unknown> | null;
    if (!raw || typeof raw !== 'object') {
      return null;
    }
    const rawStats = raw.stats;
    const stats =
      rawStats && typeof rawStats === 'object' && !Array.isArray(rawStats)
        ? (rawStats as Record<string, unknown>)
        : {};
    return {
      interactive: raw.interactive === true,
      sessionGeneration:
        typeof raw.sessionGeneration === 'number' && Number.isFinite(raw.sessionGeneration)
          ? raw.sessionGeneration
          : 0,
      stats,
      commandDispatch: {
        cmdReceivedNative: readFiniteCounter(stats, 'cmdReceivedNative'),
        cmdQueuedInNativeBatch: readFiniteCounter(stats, 'cmdQueuedInNativeBatch'),
        cmdDispatchedToJs: readFiniteCounter(stats, 'cmdDispatchedToJs'),
        cmdBufferedNativeOnly: readFiniteCounter(stats, 'cmdBufferedNativeOnly'),
        cmdDispatchFailed: readFiniteCounter(stats, 'cmdDispatchFailed'),
        cmdProcessedByNative: readFiniteCounter(stats, 'cmdProcessedByNative'),
        lastCmdDispatchSessionId: readFiniteCounter(stats, 'lastCmdDispatchSessionId'),
        lastCmdDispatchSequence: readFiniteCounter(stats, 'lastCmdDispatchSequence'),
        lastCmdDispatchStage:
          typeof stats.lastCmdDispatchStage === 'string' ? stats.lastCmdDispatchStage : 'none',
        lastCmdDispatchReason:
          typeof stats.lastCmdDispatchReason === 'string' ? stats.lastCmdDispatchReason : '',
      },
    };
  } catch (error: any) {
    console.warn('Gagal membaca statistik background runtime:', error);
    return null;
  }
}

/** Memetakan pengaturan aplikasi nyata lalu menerapkannya ke runtime native. */
export async function applyBackgroundRuntimeSettings(
  input: BackgroundRuntimeConfigInput
): Promise<BackgroundRuntimeConfigResult | null> {
  return configureBackgroundRuntime(buildBackgroundRuntimeRules(input));
}

export async function getTikTokLiveEventsSinceNative(options?: {
  sessionId?: number;
  afterSequence?: number;
  limit?: number;
}): Promise<NativeTikTokReplaySnapshot | null> {
  if (!isNativeAndroid()) {
    return null;
  }

  try {
    const raw = await FloatingCompanion.getTikTokLiveEventsSince({
      sessionId: options?.sessionId ?? 0,
      afterSequence: options?.afterSequence ?? 0,
      limit: options?.limit ?? 256,
    });
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return null;
    }
    const rawEvents = Array.isArray(raw.events) ? raw.events : [];
    const validEvents = rawEvents.filter(isValidNativeTikTokRawEvent);
    const snapshot: NativeTikTokReplaySnapshot = {
      sessionId: typeof raw.sessionId === 'number' && Number.isFinite(raw.sessionId) ? raw.sessionId : 0,
      events: validEvents,
      oldestSequence:
        typeof raw.oldestSequence === 'number' && Number.isFinite(raw.oldestSequence) ? raw.oldestSequence : 0,
      latestSequence:
        typeof raw.latestSequence === 'number' && Number.isFinite(raw.latestSequence) ? raw.latestSequence : 0,
      overflow: !!raw.overflow,
      droppedCount:
        typeof raw.droppedCount === 'number' && Number.isFinite(raw.droppedCount) ? raw.droppedCount : 0,
      hasMore: !!raw.hasMore,
      sessionChanged: !!raw.sessionChanged,
    };
    if (!snapshot.hasMore) {
      // Replay habis: tampilan/histori backlog sudah dipulihkan. Konfirmasi membawa
      // cursor sequence terakhir sehingga native hanya menutup catch-up bila backlog
      // benar-benar sudah diserahkan (bukan karena timer).
      void finishBackgroundCatchUp(snapshot.latestSequence);
    }
    return snapshot;
  } catch (error: any) {
    console.warn('Gagal mengambil replay buffer tiktokLiveEventsSince:', error);
    return null;
  }
}

export async function onTikTokLiveEventBatch(
  callback: (data: NativeTikTokEventBatchPayload) => void
): Promise<PluginListenerHandle | null> {
  if (!isNativeAndroid()) {
    return null;
  }

  try {
    return await FloatingCompanion.addListener('tiktokLiveEventBatch', (batch) => {
      if (!batch || typeof batch !== 'object' || Array.isArray(batch) || !Array.isArray(batch.events)) {
        return;
      }
      const validEvents = batch.events.filter(isValidNativeTikTokRawEvent);
      callback({
        sessionId: typeof batch.sessionId === 'number' && Number.isFinite(batch.sessionId) ? batch.sessionId : 0,
        events: validEvents,
        firstSequence:
          typeof batch.firstSequence === 'number' && Number.isFinite(batch.firstSequence) ? batch.firstSequence : 0,
        lastSequence:
          typeof batch.lastSequence === 'number' && Number.isFinite(batch.lastSequence) ? batch.lastSequence : 0,
        droppedPendingCount:
          typeof batch.droppedPendingCount === 'number' && Number.isFinite(batch.droppedPendingCount)
            ? batch.droppedPendingCount
            : 0,
        coalescedViewerCount:
          typeof batch.coalescedViewerCount === 'number' && Number.isFinite(batch.coalescedViewerCount)
            ? batch.coalescedViewerCount
            : 0,
      });
    });
  } catch (error: any) {
    console.warn('Gagal mendaftarkan listener tiktokLiveEventBatch:', error);
    return null;
  }
}

export async function onTikTokLiveEvent(
  callback: (data: NativeTikTokRawEventPayload) => void
): Promise<PluginListenerHandle | null> {
  if (!isNativeAndroid()) {
    return null;
  }

  try {
    return await FloatingCompanion.addListener('tiktokLiveEventBatch', (batch) => {
      if (!batch || typeof batch !== 'object' || Array.isArray(batch) || !Array.isArray(batch.events)) {
        return;
      }
      for (const rawEvent of batch.events) {
        if (!isValidNativeTikTokRawEvent(rawEvent)) {
          continue;
        }
        try {
          callback(rawEvent);
        } catch (err) {
          // Callback gagal: JANGAN ACK. Native akan mengirim ulang setelah batas waktu.
          console.warn('Gagal memproses item dalam tiktokLiveEventBatch:', err);
        }
      }
      // ACK BUKAN di sini: TikTokLiveConnector memutuskan ACK setelah pemrosesan/drain
      // berhasil, lalu memanggil adapter.acknowledgeEvent (batcher di atas).
    });
  } catch (error: any) {
    console.warn('Gagal mendaftarkan listener tiktokLiveEventBatch:', error);
    return null;
  }
}

export async function syncSongRequestStateNative(
  payload: NativeSongRequestSyncPayload
): Promise<{ synced: boolean }> {
  if (!isNativeAndroid()) {
    return { synced: false };
  }
  try {
    const res = await FloatingCompanion.syncSongRequestState(payload);
    return { synced: !!res?.synced };
  } catch (error: any) {
    console.warn('Gagal menyinkronkan state Song Request ke native:', error);
    return { synced: false };
  }
}

export async function getNativeSongRequestStateNative(): Promise<NativeSongRequestStateSnapshot | null> {
  if (!isNativeAndroid()) {
    return null;
  }
  try {
    const raw = await FloatingCompanion.getNativeSongRequestState();
    return raw && typeof raw === 'object' ? raw : null;
  } catch (error: any) {
    console.warn('Gagal membaca state Song Request background dari native:', error);
    return null;
  }
}

export async function stageLocalSongRequestAudioNative(options: {
  assetKey: string;
  dataBase64: string;
  mimeType: string;
  fileName?: string;
}): Promise<NativeLocalSongRequestStagingResult> {
  if (!isNativeAndroid()) {
    return {
      staged: false,
      assetKey: options.assetKey,
      error: 'Staging audio native hanya tersedia di Android.',
    };
  }
  try {
    const raw = await FloatingCompanion.stageLocalSongRequestAudio(options);
    return {
      staged: !!raw?.staged,
      assetKey: typeof raw?.assetKey === 'string' ? raw.assetKey : options.assetKey,
      ...(typeof raw?.nativeUri === 'string' ? { nativeUri: raw.nativeUri } : {}),
      ...(typeof raw?.sizeBytes === 'number' ? { sizeBytes: raw.sizeBytes } : {}),
      ...(typeof raw?.mimeType === 'string' ? { mimeType: raw.mimeType } : {}),
      ...(typeof raw?.error === 'string' ? { error: raw.error } : {}),
    };
  } catch (error: any) {
    return {
      staged: false,
      assetKey: options.assetKey,
      error: error instanceof Error ? error.message : 'Gagal menyalin audio lokal ke penyimpanan native.',
    };
  }
}

export async function getStagedLocalSongRequestAudioKeysNative(): Promise<string[]> {
  if (!isNativeAndroid()) {
    return [];
  }
  try {
    const raw = await FloatingCompanion.getStagedLocalSongRequestAudioKeys();
    return Array.isArray(raw?.keys)
      ? raw.keys.filter((k): k is string => typeof k === 'string' && k.trim().length > 0)
      : [];
  } catch {
    return [];
  }
}

export async function syncHudCustomSoundsNative(options: {
  sounds?: NativeHudCustomSoundEntry[];
  removeIds?: string[];
}): Promise<{ loaded: number }> {
  if (!isNativeAndroid()) {
    return { loaded: 0 };
  }
  try {
    const res = await FloatingCompanion.syncHudCustomSounds(options);
    return { loaded: typeof res?.loaded === 'number' ? res.loaded : 0 };
  } catch (error: any) {
    console.warn('Gagal menyinkronkan audio Soundboard HUD ke native:', error);
    return { loaded: 0 };
  }
}

export async function exportJsonFileNative(
  filename: string,
  content: string
): Promise<{ success: boolean; filename?: string }> {
  if (!isNativeAndroid()) {
    return { success: false };
  }
  const res = await FloatingCompanion.exportJsonFile({ filename, content });
  return {
    success: !!res?.success,
    filename: typeof res?.filename === 'string' ? res.filename : filename,
  };
}

export const nativeCompanionBridge = {
  isNativeAndroid,
  checkOverlayPermission,
  requestOverlayPermission,
  checkNotificationPermission,
  requestNotificationPermission,
  checkMicPermission,
  requestMicPermission,
  startCompanion,
  stopCompanion,
  isCompanionRunning,
  // Phase 4.3B HUD Methods
  showFloatingHud,
  updateFloatingHud,
  hideFloatingHud,
  isFloatingHudVisible,
  onFloatingHudClick,
  // Phase 4.4 HUD model + command channel
  pushHudState,
  collapseHudContent,
  getHudState,
  onHudCommand,
  onHudPanelChanged,
  onHudResync,
  // Tahap 2A-3 TikTok LIVE connector
  connectTikTokLiveNative,
  disconnectTikTokLiveNative,
  getTikTokLiveStatusNative,
  getTikTokLiveEventsSinceNative,
  onTikTokLiveState,
  onTikTokLiveEventBatch,
  onTikTokLiveEvent,
  acknowledgeNativeTikTokEvent,
  resetNativeTikTokEventAcks,
  flushTikTokEventAcks,
  syncSongRequestStateNative,
  getNativeSongRequestStateNative,
  stageLocalSongRequestAudioNative,
  getStagedLocalSongRequestAudioKeysNative,
  syncHudCustomSoundsNative,
  exportJsonFileNative,
};

export default nativeCompanionBridge;
