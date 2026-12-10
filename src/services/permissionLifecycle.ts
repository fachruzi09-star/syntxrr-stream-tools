import type {
  AppSettings,
  StudioElement,
  StudioPreset,
} from '../types';
import { isModeBOperatingMode } from '../types';
import {
  checkMicPermission,
  checkNotificationPermission,
  checkOverlayPermission,
  hideFloatingHud,
  isCompanionRunning,
  isFloatingHudVisible,
  isNativeAndroid,
  requestMicPermission,
  requestNotificationPermission,
  requestOverlayPermission,
  showFloatingHud,
  startCompanion,
  stopCompanion,
  type CompanionStatusResult,
  type FloatingHudOptions,
  type FloatingHudStatusResult,
  type MicPermissionResult,
  type NotificationPermissionResult,
  type OverlayPermissionResult,
  type StartCompanionOptions,
} from './nativeCompanionBridge';
import {
  stopModeBStream,
  type ModeBStreamSnapshot,
} from './nativeStreamingBridge';
import {
  isModeBSessionActive,
  prepareAndStartModeBStream,
  stopModeBStreamAndWaitForCleanup,
  validateModeBRtmpConfig,
  type PrepareAndStartModeBOutcome,
  type PrepareAndStartModeBParams,
} from './modeBController';
import { isValidTikTokTargetUsername } from './tiktokLiveConnector';

export const PERMISSION_ONBOARDING_STORAGE_KEY = 'syntxrr_permission_onboarding_v1';

export type PermissionStatusKind =
  | 'granted'
  | 'not_granted'
  | 'requires_android_settings'
  | 'web_only';

export type CameraPermissionOutcome = 'granted' | 'denied' | 'unavailable';

export interface PermissionOnboardingRecord {
  completed: boolean;
  skipped: boolean;
  updatedAt: number;
  version: 1;
}

export interface PermissionSnapshot {
  isNativeAndroid: boolean;
  overlay: PermissionStatusKind;
  microphone: PermissionStatusKind;
  notifications: PermissionStatusKind;
  camera: PermissionStatusKind;
  cameraNeededInScene: boolean;
  screenCaptureNote: 'per_session_prompt';
  checkedAt: number;
}

export interface PermissionBridgeAdapter {
  isNativeAndroid: () => boolean;
  isForegrounded: () => boolean;
  checkOverlayPermission: () => Promise<OverlayPermissionResult>;
  requestOverlayPermission: () => Promise<OverlayPermissionResult>;
  checkNotificationPermission: () => Promise<NotificationPermissionResult>;
  requestNotificationPermission: () => Promise<NotificationPermissionResult>;
  checkMicPermission: () => Promise<MicPermissionResult>;
  requestMicPermission: () => Promise<MicPermissionResult>;
  checkCameraPermission: () => Promise<PermissionStatusKind>;
  requestCameraPermission: () => Promise<{ outcome: CameraPermissionOutcome; message?: string }>;
  startCompanion: (options?: StartCompanionOptions) => Promise<CompanionStatusResult>;
  stopCompanion: () => Promise<CompanionStatusResult>;
  isCompanionRunning: () => Promise<CompanionStatusResult>;
  showFloatingHud: (options?: FloatingHudOptions) => Promise<FloatingHudStatusResult>;
  hideFloatingHud: () => Promise<FloatingHudStatusResult>;
  isFloatingHudVisible: () => Promise<FloatingHudStatusResult>;
  prepareAndStartModeBStream: (
    params: PrepareAndStartModeBParams,
  ) => Promise<PrepareAndStartModeBOutcome>;
  stopModeBStream: () => Promise<ModeBStreamSnapshot>;
  stopModeBStreamAndWaitForCleanup: typeof stopModeBStreamAndWaitForCleanup;
}

const inMemoryStorage = new Map<string, string>();

function getSafeStorage(storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null) {
  if (storage) return storage;
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage;
    }
  } catch {
    // Ignore storage restriction errors in sandboxed/test contexts
  }
  return {
    getItem: (key: string) => inMemoryStorage.get(key) ?? null,
    setItem: (key: string, value: string) => {
      inMemoryStorage.set(key, value);
    },
    removeItem: (key: string) => {
      inMemoryStorage.delete(key);
    },
  };
}

export function __resetPermissionOnboardingForTests(
  storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null,
): void {
  inMemoryStorage.delete(PERMISSION_ONBOARDING_STORAGE_KEY);
  try {
    getSafeStorage(storage).removeItem(PERMISSION_ONBOARDING_STORAGE_KEY);
  } catch {
    // No-op
  }
}

export function readPermissionOnboardingState(
  storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null,
): PermissionOnboardingRecord | null {
  try {
    const raw = getSafeStorage(storage).getItem(PERMISSION_ONBOARDING_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PermissionOnboardingRecord> | null;
    if (!parsed || typeof parsed !== 'object' || parsed.completed !== true) {
      return null;
    }
    return {
      completed: true,
      skipped: parsed.skipped === true,
      updatedAt:
        typeof parsed.updatedAt === 'number' && Number.isFinite(parsed.updatedAt)
          ? parsed.updatedAt
          : Date.now(),
      version: 1,
    };
  } catch {
    return null;
  }
}

export function shouldShowFirstLaunchPermissionSetup(
  storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null,
): boolean {
  return readPermissionOnboardingState(storage) === null;
}

export function markPermissionOnboardingCompleted(
  options: { skipped?: boolean } = {},
  storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null,
): PermissionOnboardingRecord {
  const record: PermissionOnboardingRecord = {
    completed: true,
    skipped: options.skipped === true,
    updatedAt: Date.now(),
    version: 1,
  };
  try {
    getSafeStorage(storage).setItem(
      PERMISSION_ONBOARDING_STORAGE_KEY,
      JSON.stringify(record),
    );
  } catch {
    inMemoryStorage.set(PERMISSION_ONBOARDING_STORAGE_KEY, JSON.stringify(record));
  }
  return record;
}

export function hasVisibleCameraElementInScene(
  elements: StudioElement[],
  activePreset?: StudioPreset | null,
): boolean {
  const sourceList =
    Array.isArray(elements) && elements.length > 0
      ? elements
      : activePreset?.elements ?? [];
  return sourceList.some(
    (element) =>
      Boolean(element) &&
      element.type === 'camera' &&
      element.visible !== false &&
      (typeof element.opacity !== 'number' || element.opacity > 0) &&
      (typeof element.width !== 'number' || element.width > 0) &&
      (typeof element.height !== 'number' || element.height > 0),
  );
}

export function isCameraPermissionNeededForConfig(params: {
  operatingMode: AppSettings['operatingMode'];
  elements: StudioElement[];
  activePreset?: StudioPreset | null;
}): boolean {
  if (!isModeBOperatingMode(params.operatingMode)) {
    return false;
  }
  return hasVisibleCameraElementInScene(params.elements, params.activePreset);
}

async function defaultCheckCameraPermission(): Promise<PermissionStatusKind> {
  if (!isNativeAndroid()) {
    try {
      if (typeof navigator !== 'undefined' && navigator.permissions?.query) {
        const res = await navigator.permissions.query({ name: 'camera' as PermissionName });
        return res.state === 'granted' ? 'granted' : 'not_granted';
      }
    } catch {
      return 'web_only';
    }
    return 'web_only';
  }

  try {
    if (typeof navigator !== 'undefined' && navigator.permissions?.query) {
      const res = await navigator.permissions.query({ name: 'camera' as PermissionName });
      if (res.state === 'granted') return 'granted';
      return 'not_granted';
    }
  } catch {
    // WebView on older Android may throw for permissions.query('camera')
  }
  return 'not_granted';
}

async function defaultRequestCameraPermission(): Promise<{
  outcome: CameraPermissionOutcome;
  message?: string;
}> {
  if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
    return {
      outcome: 'unavailable',
      message: 'Permintaan kamera WebView tidak tersedia; Android akan meminta izin saat kamera Mode B dipakai.',
    };
  }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ video: true });
    stream.getTracks().forEach((track) => track.stop());
    return { outcome: 'granted' };
  } catch (error) {
    return {
      outcome: 'denied',
      message: error instanceof Error ? error.message : 'Izin kamera ditolak.',
    };
  }
}

export function createDefaultPermissionBridgeAdapter(
  overrides: Partial<PermissionBridgeAdapter> = {},
): PermissionBridgeAdapter {
  return {
    isNativeAndroid,
    isForegrounded: () => {
      if (typeof document === 'undefined') return true;
      return document.visibilityState !== 'hidden';
    },
    checkOverlayPermission,
    requestOverlayPermission,
    checkNotificationPermission,
    requestNotificationPermission,
    checkMicPermission,
    requestMicPermission,
    checkCameraPermission: defaultCheckCameraPermission,
    requestCameraPermission: defaultRequestCameraPermission,
    startCompanion,
    stopCompanion,
    isCompanionRunning,
    showFloatingHud,
    hideFloatingHud,
    isFloatingHudVisible,
    prepareAndStartModeBStream,
    stopModeBStream,
    stopModeBStreamAndWaitForCleanup,
    ...overrides,
  };
}

export async function checkAllPermissionsSnapshot(
  adapter: PermissionBridgeAdapter,
  options: { cameraNeededInScene?: boolean } = {},
): Promise<PermissionSnapshot> {
  const nativeAndroid = adapter.isNativeAndroid();
  const cameraNeededInScene = options.cameraNeededInScene === true;

  if (!nativeAndroid) {
    const cameraWebStatus = await adapter.checkCameraPermission().catch(() => 'web_only' as const);
    return {
      isNativeAndroid: false,
      overlay: 'web_only',
      microphone: 'web_only',
      notifications:
        typeof Notification !== 'undefined'
          ? Notification.permission === 'granted'
            ? 'granted'
            : 'not_granted'
          : 'web_only',
      camera: cameraWebStatus === 'granted' ? 'granted' : 'web_only',
      cameraNeededInScene,
      screenCaptureNote: 'per_session_prompt',
      checkedAt: Date.now(),
    };
  }

  const [overlayRes, micRes, notifRes, cameraStatus] = await Promise.all([
    adapter.checkOverlayPermission().catch(() => ({ granted: false })),
    adapter.checkMicPermission().catch(() => ({ granted: false })),
    adapter.checkNotificationPermission().catch(() => ({ granted: false })),
    adapter.checkCameraPermission().catch(() => 'not_granted' as PermissionStatusKind),
  ]);

  return {
    isNativeAndroid: true,
    overlay: overlayRes.granted ? 'granted' : 'requires_android_settings',
    microphone: micRes.granted ? 'granted' : 'not_granted',
    notifications: notifRes.granted ? 'granted' : 'not_granted',
    camera: cameraStatus === 'granted' ? 'granted' : 'not_granted',
    cameraNeededInScene,
    screenCaptureNote: 'per_session_prompt',
    checkedAt: Date.now(),
  };
}

export type OnboardingSetupStep =
  | 'checking'
  | 'microphone'
  | 'notifications'
  | 'camera'
  | 'overlay'
  | 'done';

export interface SequentialPermissionSetupResult {
  snapshot: PermissionSnapshot;
  openedOverlaySettings: boolean;
  abortedNotForeground: boolean;
  missingSummary: string[];
}

export async function runSequentialPermissionSetup(
  adapter: PermissionBridgeAdapter,
  options: {
    cameraNeededInScene: boolean;
    onProgress?: (step: OnboardingSetupStep, snapshot: PermissionSnapshot) => void;
  },
): Promise<SequentialPermissionSetupResult> {
  let snapshot = await checkAllPermissionsSnapshot(adapter, {
    cameraNeededInScene: options.cameraNeededInScene,
  });
  options.onProgress?.('checking', snapshot);

  if (!adapter.isNativeAndroid()) {
    options.onProgress?.('done', snapshot);
    return {
      snapshot,
      openedOverlaySettings: false,
      abortedNotForeground: false,
      missingSummary: ['APK Android diperlukan untuk izin Overlay & Encoder native.'],
    };
  }

  const ensureForeground = () => adapter.isForegrounded();

  // 1. Microphone (foreground runtime dialog)
  if (snapshot.microphone !== 'granted') {
    if (!ensureForeground()) {
      return {
        snapshot,
        openedOverlaySettings: false,
        abortedNotForeground: true,
        missingSummary: ['Aplikasi tidak berada di foreground saat meminta izin mikrofon.'],
      };
    }
    options.onProgress?.('microphone', snapshot);
    const micRes = await adapter.requestMicPermission();
    snapshot = {
      ...snapshot,
      microphone: micRes.granted ? 'granted' : 'not_granted',
      checkedAt: Date.now(),
    };
  }

  // 2. Android 13+ Notifications (foreground runtime dialog)
  if (snapshot.notifications !== 'granted') {
    if (!ensureForeground()) {
      return {
        snapshot,
        openedOverlaySettings: false,
        abortedNotForeground: true,
        missingSummary: ['Aplikasi tidak berada di foreground saat meminta izin notifikasi.'],
      };
    }
    options.onProgress?.('notifications', snapshot);
    const notifRes = await adapter.requestNotificationPermission();
    snapshot = {
      ...snapshot,
      notifications: notifRes.granted ? 'granted' : 'not_granted',
      checkedAt: Date.now(),
    };
  }

  // 3. Camera ONLY when camera functionality is actually needed in active workflow
  if (options.cameraNeededInScene && snapshot.camera !== 'granted') {
    if (!ensureForeground()) {
      return {
        snapshot,
        openedOverlaySettings: false,
        abortedNotForeground: true,
        missingSummary: ['Aplikasi tidak berada di foreground saat memeriksa izin kamera.'],
      };
    }
    options.onProgress?.('camera', snapshot);
    const camRes = await adapter.requestCameraPermission();
    const verifiedCam =
      camRes.outcome === 'granted' ? 'granted' : await adapter.checkCameraPermission();
    snapshot = {
      ...snapshot,
      camera: verifiedCam === 'granted' ? 'granted' : 'not_granted',
      checkedAt: Date.now(),
    };
  }

  // 4. Overlay (SYSTEM_ALERT_WINDOW -> Android System Settings, NEVER auto-marked granted)
  let openedOverlaySettings = false;
  const freshOverlay = await adapter.checkOverlayPermission();
  snapshot = {
    ...snapshot,
    overlay: freshOverlay.granted ? 'granted' : 'requires_android_settings',
    checkedAt: Date.now(),
  };

  if (!freshOverlay.granted) {
    if (!ensureForeground()) {
      return {
        snapshot,
        openedOverlaySettings: false,
        abortedNotForeground: true,
        missingSummary: ['Aplikasi tidak berada di foreground untuk membuka Setelan Overlay.'],
      };
    }
    options.onProgress?.('overlay', snapshot);
    const openRes = await adapter.requestOverlayPermission();
    openedOverlaySettings = openRes.openedSettings === true;
    // Never assume Overlay is granted just because Android Settings opened;
    // preserve exact verified status from OS response.
    const verifiedAfterOpen =
      openRes.granted === true ? true : (await adapter.checkOverlayPermission()).granted;
    snapshot = {
      ...snapshot,
      overlay: verifiedAfterOpen ? 'granted' : 'requires_android_settings',
      checkedAt: Date.now(),
    };
  }

  const missingSummary: string[] = [];
  if (snapshot.overlay !== 'granted') {
    missingSummary.push(
      'Izin Overlay (Tampilkan di atas aplikasi lain) perlu diaktifkan di Setelan Android sebelum memulai LIVE.',
    );
  }
  if (snapshot.microphone !== 'granted') {
    missingSummary.push('Izin Mikrofon belum aktif (diperlukan untuk capture audio Mode B).');
  }
  if (snapshot.notifications !== 'granted') {
    missingSummary.push('Izin Notifikasi belum aktif (peringatan & kontrol status service tidak tampil).');
  }
  if (options.cameraNeededInScene && snapshot.camera !== 'granted') {
    missingSummary.push('Izin Kamera belum aktif untuk elemen Kamera pada scene Mode B.');
  }

  options.onProgress?.('done', snapshot);
  return {
    snapshot,
    openedOverlaySettings,
    abortedNotForeground: false,
    missingSummary,
  };
}

export type ModeBHudTransitionAction =
  | 'keep_visible'
  | 'hold_until_stopped'
  | 'hide_and_cleanup';

/**
 * Classifies whether the Floating HUD should remain visible or hide + clean up
 * for a given native Mode B stream snapshot.
 */
export function classifyModeBHudTransition(
  snapshot: Pick<ModeBStreamSnapshot, 'status' | 'isStreaming'>,
): ModeBHudTransitionAction {
  if (snapshot.status === 'stopping') {
    return 'hold_until_stopped';
  }
  if (
    snapshot.status === 'starting' ||
    snapshot.status === 'connecting' ||
    snapshot.status === 'live' ||
    snapshot.status === 'host_wait' ||
    snapshot.status === 'reshare_waiting' ||
    snapshot.status === 'resharing' ||
    snapshot.isStreaming === true
  ) {
    return 'keep_visible';
  }
  // Terminal shutdown states: stopped, idle, disconnected, error, or non-streaming capture_lost
  return 'hide_and_cleanup';
}

export function resolveFloatingHudOptionsFromSettings(
  settings: Pick<
    AppSettings,
    | 'hudButtonSize'
    | 'hudOpacity'
    | 'hudPosition'
    | 'hudPanelOverview'
    | 'hudPanelChat'
    | 'hudPanelSoundboard'
    | 'hudPanelMusic'
    | 'hudPanelMixer'
  >,
): FloatingHudOptions {
  const rawSize = Number(settings.hudButtonSize ?? 48);
  const rawOpacity = Number(settings.hudOpacity ?? 92);
  const sizeDp = Number.isFinite(rawSize)
    ? Math.max(40, Math.min(64, Math.round(rawSize)))
    : 48;
  const opacity = Number.isFinite(rawOpacity)
    ? Math.max(30, Math.min(100, Math.round(rawOpacity)))
    : 92;
  const position = settings.hudPosition === 'left' ? 'left' : 'right';
  const includeOverview = settings.hudPanelOverview !== false;
  const enabledPanels: NonNullable<FloatingHudOptions['enabledPanels']> = [];
  if (settings.hudPanelChat !== false) enabledPanels.push('chat');
  if (settings.hudPanelSoundboard !== false) enabledPanels.push('soundboard');
  if (settings.hudPanelMusic !== false) enabledPanels.push('music');
  if (settings.hudPanelMixer !== false) enabledPanels.push('mixer');
  return { sizeDp, opacity, position, includeOverview, enabledPanels };
}

export type PendingStartOperationKind =
  | 'mode_a_with_connection'
  | 'mode_a_without_connection'
  | 'mode_b_stream';

export interface PendingStartOperation {
  kind: PendingStartOperationKind;
  requestedAt: number;
}

export type GateAttemptStatus =
  | 'started'
  | 'awaiting_overlay_settings'
  | 'blocked_duplicate'
  | 'blocked_validation'
  | 'blocked_permission'
  | 'failed_rolled_back';

export interface GateAttemptResult {
  status: GateAttemptStatus;
  message?: string;
  hudVisible?: boolean;
  modeBSnapshot?: ModeBStreamSnapshot;
  notificationWarning?: string | null;
}

export interface ModeBHudOwnershipSnapshot {
  hudActiveForModeB: boolean;
  companionOwnedByModeBHud: boolean;
}

export interface StartLiveRuntimeParams {
  kind: PendingStartOperationKind;
  settings: AppSettings;
  targetUsername?: string;
  micMuted?: boolean;
  elements: StudioElement[];
  activePreset: StudioPreset | null;
  resolveAssets?: PrepareAndStartModeBParams['resolveAssets'];
  isModeAActive: () => boolean;
  onModeAStarted: (payload: {
    mode: 'with_live_connector' | 'without_live_connection';
    companionRunning: boolean;
    hudVisible: boolean;
    connectTargetUsername?: string;
  }) => Promise<void> | void;
  onModeARolledBack: (reason: string) => void;
  onModeBStatusCommit: (snapshot: ModeBStreamSnapshot) => void;
  onModeBNotificationWarning: (warning: string | null) => void;
  onHudVisibilityChange: (visible: boolean) => void;
  onNotice: (notice: {
    tone: 'info' | 'warn' | 'error' | 'success';
    message: string;
  }) => void;
  onPermissionSnapshotUpdate?: (snapshot: PermissionSnapshot) => void;
}

export interface LivePermissionAndHudCoordinator {
  getPendingOperation: () => PendingStartOperation | null;
  isGatePending: () => boolean;
  getModeBHudOwnership: () => ModeBHudOwnershipSnapshot;
  clearPendingOperation: () => void;
  attemptStartLive: (params: StartLiveRuntimeParams) => Promise<GateAttemptResult>;
  resumePendingStartOnForeground: (
    latestParamsProvider: () => Omit<StartLiveRuntimeParams, 'kind'>,
  ) => Promise<{ resumed: boolean; result?: GateAttemptResult }>;
  handleModeBSnapshotTransition: (
    snapshot: ModeBStreamSnapshot,
    options: {
      settings: AppSettings;
      isModeAActive: () => boolean;
      onHudVisibilityChange: (visible: boolean) => void;
      onCompanionRunningChange?: (running: boolean) => void;
    },
  ) => Promise<void>;
  stopModeBSessionWithHudCleanup: (options: {
    isModeAActive: () => boolean;
    onStopSnapshot?: (snapshot: ModeBStreamSnapshot) => void;
    getStatusFn?: () => Promise<ModeBStreamSnapshot>;
    onHudVisibilityChange: (visible: boolean) => void;
    onCompanionRunningChange?: (running: boolean) => void;
  }) => ReturnType<typeof stopModeBStreamAndWaitForCleanup>;
  stopModeASessionWithHudCleanup: (options: {
    disconnectTikTok: () => Promise<unknown> | void;
    onHudVisibilityChange: (visible: boolean) => void;
    onCompanionStateChange: (running: boolean, mode: 'inactive' | 'without_live_connection') => void;
  }) => Promise<boolean>;
}

export function createLivePermissionAndHudCoordinator(
  adapter: PermissionBridgeAdapter,
): LivePermissionAndHudCoordinator {
  let pendingOperation: PendingStartOperation | null = null;
  let isGateInFlight = false;
  let isResumingPending = false;
  let hudActiveForModeB = false;
  let companionOwnedByModeBHud = false;
  let hudTransitionChain: Promise<void> = Promise.resolve();

  const enqueueHudTransition = (task: () => Promise<void>): Promise<void> => {
    const next = hudTransitionChain.catch(() => {}).then(task);
    hudTransitionChain = next.catch(() => {});
    return next;
  };

  const isModeAKind = (kind: PendingStartOperationKind) =>
    kind === 'mode_a_with_connection' || kind === 'mode_a_without_connection';

  const teardownModeBHudUnlocked = async (options: {
    isModeAActive: () => boolean;
    onHudVisibilityChange: (visible: boolean) => void;
    onCompanionRunningChange?: (running: boolean) => void;
  }): Promise<void> => {
    const shouldHideHud = hudActiveForModeB || companionOwnedByModeBHud;
    const shouldStopOwnedCompanion = companionOwnedByModeBHud;

    hudActiveForModeB = false;
    companionOwnedByModeBHud = false;

    if (shouldHideHud) {
      try {
        await adapter.hideFloatingHud();
      } catch {
        // Best-effort hide
      }
      options.onHudVisibilityChange(false);
    }

    if (shouldStopOwnedCompanion && !options.isModeAActive()) {
      try {
        const stopRes = await adapter.stopCompanion();
        options.onCompanionRunningChange?.(!!stopRes?.isRunning);
      } catch {
        // Best-effort cleanup
      }
    }
  };

  const executeGatedStartInternal = async (
    params: StartLiveRuntimeParams,
  ): Promise<GateAttemptResult> => {
    const { kind, settings, elements, activePreset } = params;
    const nativeAndroid = adapter.isNativeAndroid();
    const isModeA = isModeAKind(kind);
    const cameraNeededInScene =
      !isModeA && hasVisibleCameraElementInScene(elements, activePreset);

    // 1. Pre-flight mode validation before prompting OS permissions
    if (kind === 'mode_a_with_connection') {
      if (!isValidTikTokTargetUsername(params.targetUsername || '')) {
        const reason =
          'Target @username TikTok belum diisi atau tidak valid. Atur target username di halaman Koneksi terlebih dahulu.';
        params.onNotice({ tone: 'error', message: reason });
        return { status: 'blocked_validation', message: reason };
      }
    }

    if (kind === 'mode_b_stream') {
      const rtmpCheck = validateModeBRtmpConfig(settings.rtmpServer, settings.streamKey);
      if (!rtmpCheck.valid || !rtmpCheck.rtmpUrl) {
        const reason =
          rtmpCheck.summaryError || 'Konfigurasi RTMP Mode B belum lengkap.';
        params.onModeBStatusCommit({
          status: 'error',
          message: reason,
          isStreaming: false,
          bitrateKbps: 0,
          canStartNewSession: false,
        });
        params.onNotice({ tone: 'error', message: reason });
        return { status: 'blocked_validation', message: reason };
      }
    }

    // 2. Native Android Permission Gate (Overlay + Foreground Runtime Permissions)
    const hudRequired = isModeA || settings.hudEnabled !== false;
    let notificationWarning: string | null = null;

    if (nativeAndroid) {
      if (!adapter.isForegrounded()) {
        const reason = 'Buka kembali SYNTXRR STREAM ke layar depan sebelum memulai LIVE.';
        params.onNotice({ tone: 'warn', message: reason });
        return { status: 'blocked_permission', message: reason };
      }

      if (hudRequired) {
        const overlayCheck = await adapter.checkOverlayPermission();
        if (!overlayCheck.granted) {
          pendingOperation = { kind, requestedAt: Date.now() };
          const openRes = await adapter.requestOverlayPermission();
          if (openRes.granted) {
            pendingOperation = null;
          } else if (openRes.openedSettings) {
            const waitMessage =
              'Aktifkan izin "Tampilkan di atas aplikasi lain" di Setelan Android, lalu kembali ke SYNTXRR STREAM untuk melanjutkan otomatis.';
            params.onNotice({ tone: 'info', message: waitMessage });
            const snap = await checkAllPermissionsSnapshot(adapter, {
              cameraNeededInScene,
            });
            params.onPermissionSnapshotUpdate?.(snap);
            return {
              status: 'awaiting_overlay_settings',
              message: waitMessage,
            };
          } else {
            pendingOperation = null;
            const errMessage =
              openRes.message ||
              'Izin Overlay (Tampilkan di atas aplikasi lain) diperlukan untuk menjalankan Floating HUD saat LIVE.';
            params.onNotice({ tone: 'error', message: errMessage });
            return {
              status: 'blocked_permission',
              message: errMessage,
            };
          }
        }
      }

      // Foreground check before runtime permission dialogs
      if (!adapter.isForegrounded()) {
        const reason = 'SYNTXRR harus berada di foreground untuk meminta izin runtime Android.';
        params.onNotice({ tone: 'warn', message: reason });
        return { status: 'blocked_permission', message: reason };
      }

      // Android 13+ Notifications check/request
      const notifCheck = await adapter.checkNotificationPermission();
      if (!notifCheck.granted) {
        const notifReq = await adapter.requestNotificationPermission();
        if (!notifReq.granted) {
          notificationWarning =
            'Izin notifikasi Android belum diberikan. Status service foreground dan peringatan encoder mungkin tidak tampil.';
        }
      }

      // Mode B audio capture requires RECORD_AUDIO on Android 10+ across mix / internal / microphone
      if (kind === 'mode_b_stream') {
        const micCheck = await adapter.checkMicPermission();
        if (!micCheck.granted) {
          const micReq = await adapter.requestMicPermission();
          if (!micReq.granted) {
            const micDeniedMessage =
              'Izin perekaman audio (Mikrofon) wajib diberikan agar Mode B dapat menangkap audio sesuai pilihan sumber Anda.';
            params.onModeBStatusCommit({
              status: 'error',
              message: micDeniedMessage,
              isStreaming: false,
              bitrateKbps: 0,
              canStartNewSession: false,
            });
            params.onNotice({ tone: 'error', message: micDeniedMessage });
            const snap = await checkAllPermissionsSnapshot(adapter, { cameraNeededInScene });
            params.onPermissionSnapshotUpdate?.(snap);
            return {
              status: 'blocked_permission',
              message: micDeniedMessage,
              notificationWarning,
            };
          }
        }

        // Camera only requested when Studio scene actually uses a visible Camera element
        if (cameraNeededInScene) {
          const camStatus = await adapter.checkCameraPermission();
          if (camStatus !== 'granted') {
            const camReq = await adapter.requestCameraPermission();
            if (camReq.outcome === 'denied') {
              const camDeniedMsg =
                'Preset Studio memakai elemen Kamera. Berikan izin Kamera Android atau sembunyikan elemen Kamera di Studio.';
              params.onModeBStatusCommit({
                status: 'error',
                message: camDeniedMsg,
                isStreaming: false,
                bitrateKbps: 0,
                canStartNewSession: false,
              });
              params.onNotice({ tone: 'error', message: camDeniedMsg });
              const snap = await checkAllPermissionsSnapshot(adapter, { cameraNeededInScene });
              params.onPermissionSnapshotUpdate?.(snap);
              return {
                status: 'blocked_permission',
                message: camDeniedMsg,
                notificationWarning,
              };
            }
          }
        }
      }

      const refreshedSnap = await checkAllPermissionsSnapshot(adapter, {
        cameraNeededInScene,
      });
      params.onPermissionSnapshotUpdate?.(refreshedSnap);
    }

    // 3A. Mode A Start + Strict Overlay + Automatic Floating HUD + Rollback
    if (isModeA) {
      if (!nativeAndroid) {
        await params.onModeAStarted({
          mode:
            kind === 'mode_a_with_connection'
              ? 'with_live_connector'
              : 'without_live_connection',
          companionRunning: false,
          hudVisible: false,
          connectTargetUsername:
            kind === 'mode_a_with_connection' ? params.targetUsername : undefined,
        });
        return {
          status: 'started',
          hudVisible: false,
          notificationWarning,
        };
      }

      const companionRes = await adapter.startCompanion({ requireOverlay: true });
      if (!companionRes?.isRunning || companionRes.overlayPermissionGranted === false) {
        try {
          await adapter.hideFloatingHud();
        } catch {
          // Ignore rollback hide error
        }
        if (companionRes?.isRunning) {
          try {
            await adapter.stopCompanion();
          } catch {
            // Ignore rollback stop error
          }
        }
        params.onHudVisibilityChange(false);
        const failMsg =
          companionRes?.message ||
          'Companion Service tidak dapat dijalankan karena izin Overlay belum aktif.';
        params.onModeARolledBack(failMsg);
        params.onNotice({ tone: 'error', message: failMsg });
        return {
          status: 'failed_rolled_back',
          message: failMsg,
          hudVisible: false,
          notificationWarning,
        };
      }

      let hudVisible = false;
      if (settings.hudEnabled !== false) {
        const hudOpts = resolveFloatingHudOptionsFromSettings(settings);
        const hudRes = await adapter.showFloatingHud(hudOpts);
        hudVisible = Boolean(hudRes?.success || hudRes?.isVisible);
        if (!hudVisible) {
          // Strict rollback: never leave an orphaned CompanionService when required HUD failed
          try {
            await adapter.hideFloatingHud();
          } catch {
            // Best-effort
          }
          try {
            await adapter.stopCompanion();
          } catch {
            // Best-effort
          }
          params.onHudVisibilityChange(false);
          const failMsg =
            hudRes?.message ||
            'Floating HUD gagal ditampilkan. Sesi Companion dibatalkan dan layanan dihentikan.';
          params.onModeARolledBack(failMsg);
          params.onNotice({ tone: 'error', message: failMsg });
          return {
            status: 'failed_rolled_back',
            message: failMsg,
            hudVisible: false,
            notificationWarning,
          };
        }
      }

      // Clear any residual Mode B HUD ownership now that Mode A legitimately owns CompanionService
      hudActiveForModeB = false;
      companionOwnedByModeBHud = false;
      params.onHudVisibilityChange(hudVisible);

      await params.onModeAStarted({
        mode:
          kind === 'mode_a_with_connection'
            ? 'with_live_connector'
            : 'without_live_connection',
        companionRunning: true,
        hudVisible,
        connectTargetUsername:
          kind === 'mode_a_with_connection' ? params.targetUsername : undefined,
      });

      return {
        status: 'started',
        hudVisible,
        notificationWarning,
      };
    }

    // 3B. Mode B Start + Native Accepted HUD + Ownership Tracking + Rollback
    const outcome = await adapter.prepareAndStartModeBStream({
      settings,
      elements,
      activePreset,
      micMuted: Boolean(params.micMuted),
      resolveAssets: params.resolveAssets,
      notificationAdapter: {
        isNativeAndroid: () => adapter.isNativeAndroid(),
        checkNotificationPermission: async () =>
          adapter.checkNotificationPermission(),
        requestNotificationPermission: async () =>
          adapter.requestNotificationPermission(),
      },
    });

    const effectiveWarning =
      outcome.notification.state === 'denied'
        ? outcome.notification.warningMessage ||
          'Izin notifikasi Android belum diberikan.'
        : notificationWarning;
    params.onModeBNotificationWarning(effectiveWarning);
    params.onModeBStatusCommit(outcome.snapshot);

    const accepted =
      nativeAndroid &&
      outcome.snapshot.status !== 'error' &&
      (outcome.snapshot.status === 'starting' || isModeBSessionActive(outcome.snapshot));

    if (!accepted) {
      if (outcome.snapshot.status === 'error' && outcome.snapshot.message) {
        params.onNotice({ tone: 'error', message: outcome.snapshot.message });
      }
      return {
        status: 'failed_rolled_back',
        message: outcome.snapshot.message,
        hudVisible: false,
        modeBSnapshot: outcome.snapshot,
        notificationWarning: effectiveWarning,
      };
    }

    if (settings.hudEnabled === false) {
      params.onHudVisibilityChange(false);
      return {
        status: 'started',
        hudVisible: false,
        modeBSnapshot: outcome.snapshot,
        notificationWarning: effectiveWarning,
      };
    }

    // Snapshot whether CompanionService was already active before Mode B shows HUD
    let wasCompanionRunningBeforeHud = false;
    try {
      const beforeStatus = await adapter.isCompanionRunning();
      wasCompanionRunningBeforeHud = !!beforeStatus?.isRunning;
    } catch {
      wasCompanionRunningBeforeHud = false;
    }

    const hudOpts = resolveFloatingHudOptionsFromSettings(settings);
    const hudRes = await adapter.showFloatingHud(hudOpts);
    const hudVisible = Boolean(hudRes?.success || hudRes?.isVisible);

    if (!hudVisible) {
      // Partial-failure rollback: HUD failed after native startStream accepted
      const failMsg =
        hudRes?.message ||
        'Floating HUD gagal ditampilkan saat memulai Mode B. Siaran dibatalkan dengan aman.';
      try {
        await adapter.hideFloatingHud();
      } catch {
        // Best-effort
      }
      if (!wasCompanionRunningBeforeHud) {
        try {
          const afterStatus = await adapter.isCompanionRunning();
          if (afterStatus?.isRunning) {
            await adapter.stopCompanion();
          }
        } catch {
          // Best-effort
        }
      }
      hudActiveForModeB = false;
      companionOwnedByModeBHud = false;
      params.onHudVisibilityChange(false);

      try {
        await adapter.stopModeBStream();
      } catch {
        // Best-effort stop
      }

      const rolledBackSnapshot: ModeBStreamSnapshot = {
        status: 'error',
        message: failMsg,
        isStreaming: false,
        bitrateKbps: 0,
        canStartNewSession: false,
      };
      params.onModeBStatusCommit(rolledBackSnapshot);
      params.onNotice({ tone: 'error', message: failMsg });
      return {
        status: 'failed_rolled_back',
        message: failMsg,
        hudVisible: false,
        modeBSnapshot: rolledBackSnapshot,
        notificationWarning: effectiveWarning,
      };
    }

    await enqueueHudTransition(async () => {
      hudActiveForModeB = true;
      companionOwnedByModeBHud = !wasCompanionRunningBeforeHud;
      params.onHudVisibilityChange(true);
    });

    return {
      status: 'started',
      hudVisible: true,
      modeBSnapshot: outcome.snapshot,
      notificationWarning: effectiveWarning,
    };
  };

  return {
    getPendingOperation: () => pendingOperation,
    isGatePending: () =>
      isGateInFlight || isResumingPending || pendingOperation !== null,
    getModeBHudOwnership: () => ({
      hudActiveForModeB,
      companionOwnedByModeBHud,
    }),
    clearPendingOperation: () => {
      pendingOperation = null;
    },

    attemptStartLive: async (params: StartLiveRuntimeParams): Promise<GateAttemptResult> => {
      if (isGateInFlight || isResumingPending || pendingOperation !== null) {
        const reason = pendingOperation
          ? 'Menunggu pengaktifan izin Overlay dari Setelan Android sebelum melanjutkan LIVE.'
          : 'Permintaan mulai LIVE sedang diproses. Tunggu hingga selesai.';
        params.onNotice({ tone: 'warn', message: reason });
        return {
          status: 'blocked_duplicate',
          message: reason,
        };
      }

      isGateInFlight = true;
      try {
        return await executeGatedStartInternal(params);
      } finally {
        isGateInFlight = false;
      }
    },

    resumePendingStartOnForeground: async (latestParamsProvider) => {
      const baseParams = latestParamsProvider();
      const pendingKind = pendingOperation?.kind ?? null;
      if (adapter.isNativeAndroid()) {
        const cameraNeededInScene =
          (pendingKind ? !isModeAKind(pendingKind) : isModeBOperatingMode(baseParams.settings.operatingMode)) &&
          hasVisibleCameraElementInScene(baseParams.elements, baseParams.activePreset);
        const snap = await checkAllPermissionsSnapshot(adapter, { cameraNeededInScene });
        baseParams.onPermissionSnapshotUpdate?.(snap);
      }

      if (!pendingOperation || isResumingPending || isGateInFlight) {
        return { resumed: false };
      }

      // Claim and clear pendingOperation synchronously BEFORE awaiting so it can NEVER run twice
      const claimed = pendingOperation;
      pendingOperation = null;
      isResumingPending = true;

      try {
        const overlayRes = await adapter.checkOverlayPermission();
        if (!overlayRes.granted) {
          const abortMsg =
            'Izin Overlay (Tampilkan di atas aplikasi lain) masih nonaktif. Sesi LIVE dibatalkan karena Floating HUD memerlukan izin ini.';
          baseParams.onNotice({ tone: 'error', message: abortMsg });
          return {
            resumed: true,
            result: {
              status: 'blocked_permission',
              message: abortMsg,
              hudVisible: false,
            },
          };
        }

        const result = await executeGatedStartInternal({
          ...baseParams,
          kind: claimed.kind,
        });
        return { resumed: true, result };
      } finally {
        isResumingPending = false;
      }
    },

    handleModeBSnapshotTransition: async (snapshot, options) => {
      await enqueueHudTransition(async () => {
        const action = classifyModeBHudTransition(snapshot);
        if (action === 'hold_until_stopped') {
          return;
        }
        if (action === 'keep_visible') {
          if (options.settings.hudEnabled === false) return;
          if (!adapter.isNativeAndroid()) return;
          // Initial HUD startup is handled deterministically by executeGatedStartInternal once startStream accepts.
          // Handle already-tracked Mode B HUDs, OR active streaming sessions restored after Activity recreation.
          const shouldMaintainHud = hudActiveForModeB || snapshot.isStreaming === true;
          if (!shouldMaintainHud) return;

          try {
            const vis = await adapter.isFloatingHudVisible();
            if (vis?.isVisible) {
              hudActiveForModeB = true;
              options.onHudVisibilityChange(true);
              return;
            }
          } catch {
            // Fall through to ensure show
          }

          const overlay = await adapter.checkOverlayPermission();
          if (!overlay.granted) return;
          const beforeCompanion = companionOwnedByModeBHud
            ? { isRunning: true }
            : await adapter.isCompanionRunning().catch(() => ({ isRunning: false }));
          const res = await adapter.showFloatingHud(
            resolveFloatingHudOptionsFromSettings(options.settings),
          );
          if (res.success || res.isVisible) {
            hudActiveForModeB = true;
            if (!companionOwnedByModeBHud && !beforeCompanion.isRunning) {
              companionOwnedByModeBHud = true;
            }
            options.onHudVisibilityChange(true);
          }
          return;
        }

        // Terminal shutdown state
        await teardownModeBHudUnlocked({
          isModeAActive: options.isModeAActive,
          onHudVisibilityChange: options.onHudVisibilityChange,
          onCompanionRunningChange: options.onCompanionRunningChange,
        });
      });
    },

    stopModeBSessionWithHudCleanup: async (options) => {
      const cleanupResult = await adapter.stopModeBStreamAndWaitForCleanup({
        stopFn: () => adapter.stopModeBStream(),
        onStopSnapshot: options.onStopSnapshot,
        getStatusFn: options.getStatusFn,
      });

      await enqueueHudTransition(async () => {
        await teardownModeBHudUnlocked({
          isModeAActive: options.isModeAActive,
          onHudVisibilityChange: options.onHudVisibilityChange,
          onCompanionRunningChange: options.onCompanionRunningChange,
        });
      });

      return cleanupResult;
    },

    stopModeASessionWithHudCleanup: async (options) => {
      await options.disconnectTikTok();
      await enqueueHudTransition(async () => {
        hudActiveForModeB = false;
        companionOwnedByModeBHud = false;
        try {
          await adapter.hideFloatingHud();
        } catch {
          // Best-effort
        }
        options.onHudVisibilityChange(false);
      });
      const res = await adapter.stopCompanion();
      const stillRunning = !!res?.isRunning;
      options.onCompanionStateChange(
        stillRunning,
        stillRunning ? 'without_live_connection' : 'inactive',
      );
      return !stillRunning;
    },
  };
}
