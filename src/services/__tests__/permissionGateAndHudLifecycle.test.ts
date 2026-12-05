import type { AppSettings, StudioElement, StudioPreset } from '../../types';
import { DEFAULT_SETTINGS, DEFAULT_STUDIO_ELEMENTS } from '../storage';
import type { ModeBStreamSnapshot } from '../nativeStreamingBridge';
import {
  __resetPermissionOnboardingForTests,
  checkAllPermissionsSnapshot,
  classifyModeBHudTransition,
  createLivePermissionAndHudCoordinator,
  hasVisibleCameraElementInScene,
  isCameraPermissionNeededForConfig,
  markPermissionOnboardingCompleted,
  resolveFloatingHudOptionsFromSettings,
  runSequentialPermissionSetup,
  shouldShowFirstLaunchPermissionSetup,
  type PermissionBridgeAdapter,
  type CameraPermissionOutcome,
} from '../permissionLifecycle';

let assertionCount = 0;

function assert(condition: unknown, message: string): void {
  assertionCount += 1;
  if (!condition) {
    throw new Error(`Assertion failed: ${message}`);
  }
}

function assertEqual<T>(actual: T, expected: T, message: string): void {
  assertionCount += 1;
  if (actual !== expected) {
    throw new Error(
      `Assertion failed (${message}): expected=${String(expected)} actual=${String(actual)}`,
    );
  }
}

interface FakeAdapterState {
  nativeAndroid: boolean;
  foregrounded: boolean;
  overlayGranted: boolean;
  overlayRequestOpenedSettings: boolean;
  micGranted: boolean;
  micRequestGrants: boolean;
  notifGranted: boolean;
  notifRequestGrants: boolean;
  cameraOutcome: CameraPermissionOutcome;
  companionRunning: boolean;
  hudVisible: boolean;
  hudShowShouldSucceed: boolean;
  modeBStartAccepted: boolean;
  calls: string[];
  lastStartCompanionOptions: unknown;
  lastShowHudOptions: unknown;
}

function createFakeAdapter(overrides: Partial<FakeAdapterState> = {}): {
  state: FakeAdapterState;
  adapter: PermissionBridgeAdapter;
} {
  const state: FakeAdapterState = {
    nativeAndroid: true,
    foregrounded: true,
    overlayGranted: true,
    overlayRequestOpenedSettings: true,
    micGranted: true,
    micRequestGrants: true,
    notifGranted: true,
    notifRequestGrants: true,
    cameraOutcome: 'granted',
    companionRunning: false,
    hudVisible: false,
    hudShowShouldSucceed: true,
    modeBStartAccepted: true,
    calls: [],
    lastStartCompanionOptions: undefined,
    lastShowHudOptions: undefined,
    ...overrides,
  };

  const adapter: PermissionBridgeAdapter = {
    isNativeAndroid: () => state.nativeAndroid,
    isForegrounded: () => state.foregrounded,
    checkOverlayPermission: async () => {
      state.calls.push('checkOverlayPermission');
      return { granted: state.overlayGranted };
    },
    requestOverlayPermission: async () => {
      state.calls.push('requestOverlayPermission');
      return {
        granted: state.overlayGranted,
        openedSettings: !state.overlayGranted && state.overlayRequestOpenedSettings,
      };
    },
    checkNotificationPermission: async () => {
      state.calls.push('checkNotificationPermission');
      return { granted: state.notifGranted };
    },
    requestNotificationPermission: async () => {
      state.calls.push('requestNotificationPermission');
      if (state.notifRequestGrants) state.notifGranted = true;
      return { granted: state.notifGranted };
    },
    checkMicPermission: async () => {
      state.calls.push('checkMicPermission');
      return { granted: state.micGranted };
    },
    requestMicPermission: async () => {
      state.calls.push('requestMicPermission');
      if (state.micRequestGrants) state.micGranted = true;
      return { granted: state.micGranted };
    },
    checkCameraPermission: async () => {
      state.calls.push('checkCameraPermission');
      return state.cameraOutcome === 'granted' ? 'granted' : 'not_granted';
    },
    requestCameraPermission: async () => {
      state.calls.push('requestCameraPermission');
      return { outcome: state.cameraOutcome };
    },
    startCompanion: async (options) => {
      state.calls.push('startCompanion');
      state.lastStartCompanionOptions = options;
      if (options?.requireOverlay && !state.overlayGranted) {
        return {
          isRunning: false,
          success: false,
          overlayPermissionGranted: false,
          message: 'Overlay required by startCompanion.',
        };
      }
      state.companionRunning = true;
      return {
        isRunning: true,
        success: true,
        overlayPermissionGranted: state.overlayGranted,
      };
    },
    stopCompanion: async () => {
      state.calls.push('stopCompanion');
      state.companionRunning = false;
      return { isRunning: false, success: true };
    },
    isCompanionRunning: async () => {
      state.calls.push('isCompanionRunning');
      return { isRunning: state.companionRunning };
    },
    showFloatingHud: async (options) => {
      state.calls.push('showFloatingHud');
      state.lastShowHudOptions = options;
      if (!state.hudShowShouldSucceed) {
        return { success: false, isVisible: false, message: 'HUD failed to attach window.' };
      }
      // Mimic native FloatingCompanionPlugin.java behavior: showing HUD starts CompanionService if not running
      if (!state.companionRunning) {
        state.companionRunning = true;
      }
      state.hudVisible = true;
      return { success: true, isVisible: true };
    },
    hideFloatingHud: async () => {
      state.calls.push('hideFloatingHud');
      state.hudVisible = false;
      return { success: true, isVisible: false };
    },
    isFloatingHudVisible: async () => {
      state.calls.push('isFloatingHudVisible');
      return { isVisible: state.hudVisible };
    },
    prepareAndStartModeBStream: async () => {
      state.calls.push('prepareAndStartModeBStream');
      if (!state.modeBStartAccepted) {
        return {
          notification: { state: state.notifGranted ? 'granted' : 'denied', requested: false },
          snapshot: {
            status: 'error',
            message: 'MediaProjection denied by user.',
            isStreaming: false,
            bitrateKbps: 0,
          },
        };
      }
      return {
        notification: { state: state.notifGranted ? 'granted' : 'denied', requested: false },
        snapshot: {
          status: 'starting',
          message: 'Starting native encoder.',
          isStreaming: false,
          bitrateKbps: 0,
        },
      };
    },
    stopModeBStream: async () => {
      state.calls.push('stopModeBStream');
      return {
        status: 'stopped',
        message: 'Stopped',
        isStreaming: false,
        bitrateKbps: 0,
      };
    },
    stopModeBStreamAndWaitForCleanup: async (options) => {
      state.calls.push('stopModeBStreamAndWaitForCleanup');
      const stopSnap = await (options?.stopFn ? options.stopFn() : adapter.stopModeBStream());
      options?.onStopSnapshot?.(stopSnap);
      return {
        ready: true,
        attempts: 1,
        message: 'Cleaned up',
        snapshot: {
          status: 'idle',
          message: 'Cleaned up',
          isStreaming: false,
          bitrateKbps: 0,
          canStartNewSession: true,
        },
        stopSnapshot: stopSnap,
        reason: 'ready',
      };
    },
  };

  return { state, adapter };
}

function makePresetWithCamera(visible: boolean): StudioPreset {
  const elements: StudioElement[] = [
    {
      ...DEFAULT_STUDIO_ELEMENTS[0],
      type: 'camera',
      visible,
      opacity: 100,
      width: 40,
      height: 25,
    },
  ];
  return {
    id: 'preset_cam_test',
    name: 'Cam Test',
    category: 'hp_screen',
    canvasOrientation: '9:16',
    elements,
    createdAt: 1000,
    isFavorite: false,
    description: 'Test preset',
    thumbnailColor: '#2563EB',
  };
}

function createValidModeBSettings(overrides: Partial<AppSettings> = {}): AppSettings {
  return {
    ...DEFAULT_SETTINGS,
    operatingMode: 'MODE_B_STREAMING_ENCODER',
    rtmpServer: 'rtmp://a.rtmp.youtube.com/live2',
    streamKey: 'test-stream-key-1234',
    hudEnabled: true,
    hudButtonSize: 54,
    hudOpacity: 88,
    hudPosition: 'left',
    ...overrides,
  };
}

async function runTests(): Promise<void> {
  // 1. First-launch onboarding trigger, persistence, and safe skip
  __resetPermissionOnboardingForTests();
  assertEqual(
    shouldShowFirstLaunchPermissionSetup(),
    true,
    'first launch without record shows onboarding',
  );
  markPermissionOnboardingCompleted({ skipped: true });
  assertEqual(
    shouldShowFirstLaunchPermissionSetup(),
    false,
    'completed/skipped onboarding does not auto-prompt on subsequent launch',
  );
  __resetPermissionOnboardingForTests();

  // 2. Real OS permission snapshot & never marking Overlay granted from opening settings
  {
    const { state, adapter } = createFakeAdapter({
      overlayGranted: false,
      micGranted: false,
      notifGranted: false,
      cameraOutcome: 'denied',
    });
    const beforeSnap = await checkAllPermissionsSnapshot(adapter, {
      cameraNeededInScene: false,
    });
    assertEqual(beforeSnap.overlay, 'requires_android_settings', 'missing overlay requires Android Settings');
    assertEqual(beforeSnap.microphone, 'not_granted', 'missing mic is not_granted');
    assertEqual(beforeSnap.notifications, 'not_granted', 'missing notifications is not_granted');

    const setupResult = await runSequentialPermissionSetup(adapter, {
      cameraNeededInScene: false,
    });
    assertEqual(setupResult.openedOverlaySettings, true, 'sequential setup opens overlay settings when missing');
    assertEqual(
      setupResult.snapshot.overlay,
      'requires_android_settings',
      'overlay must NEVER be marked granted merely because settings opened',
    );
    assertEqual(
      state.calls.includes('requestCameraPermission'),
      false,
      'camera permission must NOT be requested when camera is not needed',
    );
    assertEqual(
      setupResult.snapshot.microphone,
      'granted',
      'mic requested sequentially and verified granted',
    );
    assertEqual(
      setupResult.snapshot.notifications,
      'granted',
      'notifications requested sequentially and verified granted',
    );

    // Simulate user enabling overlay in Android Settings and returning to foreground
    state.overlayGranted = true;
    const resumedSnap = await checkAllPermissionsSnapshot(adapter, {
      cameraNeededInScene: false,
    });
    assertEqual(resumedSnap.overlay, 'granted', 'overlay flips to granted only after real OS re-check');
  }

  // 3. Foreground safety: sequential setup refuses runtime dialogs if not foregrounded
  {
    const { state, adapter } = createFakeAdapter({
      foregrounded: false,
      micGranted: false,
      notifGranted: false,
    });
    const res = await runSequentialPermissionSetup(adapter, {
      cameraNeededInScene: true,
    });
    assertEqual(res.abortedNotForeground, true, 'runtime permission request aborts if not foregrounded');
    assertEqual(state.calls.includes('requestMicPermission'), false, 'must not request mic in background');
  }

  // 4. Camera detection helper (only needed in Mode B with visible camera element)
  {
    const presetNoCam = makePresetWithCamera(false);
    const presetWithCam = makePresetWithCamera(true);
    assertEqual(
      hasVisibleCameraElementInScene(presetNoCam.elements, presetNoCam),
      false,
      'hidden camera element does not need camera',
    );
    assertEqual(
      hasVisibleCameraElementInScene(presetWithCam.elements, presetWithCam),
      true,
      'visible camera element needs camera',
    );
    assertEqual(
      isCameraPermissionNeededForConfig({
        operatingMode: 'MODE_A_TIKTOK_COMPANION',
        elements: presetWithCam.elements,
        activePreset: presetWithCam,
      }),
      false,
      'Mode A never requests SYNTXRR camera permission (TikTok owns camera)',
    );
    assertEqual(
      isCameraPermissionNeededForConfig({
        operatingMode: 'MODE_B_STREAMING_ENCODER',
        elements: presetWithCam.elements,
        activePreset: presetWithCam,
      }),
      true,
      'Mode B requests camera only when scene uses visible camera element',
    );
  }

  // 5. Mode A Start LIVE gate: Overlay missing -> opens Settings -> duplicate blocked -> resume granted -> continues ONCE
  {
    const { state, adapter } = createFakeAdapter({
      overlayGranted: false,
      micGranted: true,
      notifGranted: true,
    });
    const coordinator = createLivePermissionAndHudCoordinator(adapter);
    let modeAStartedCount = 0;
    let hudStateUpdates: boolean[] = [];

    const makeModeAParams = () => ({
      kind: 'mode_a_with_connection' as const,
      settings: {
        ...DEFAULT_SETTINGS,
        hudButtonSize: 56,
        hudOpacity: 85,
        hudPosition: 'left' as const,
      },
      targetUsername: 'streamer_uji',
      elements: DEFAULT_STUDIO_ELEMENTS,
      activePreset: null,
      isModeAActive: () => modeAStartedCount > 0,
      onModeAStarted: () => {
        modeAStartedCount += 1;
      },
      onModeARolledBack: () => {},
      onModeBStatusCommit: () => {},
      onModeBNotificationWarning: () => {},
      onHudVisibilityChange: (visible: boolean) => hudStateUpdates.push(visible),
      onNotice: () => {},
    });

    const firstAttempt = await coordinator.attemptStartLive(makeModeAParams());
    assertEqual(
      firstAttempt.status,
      'awaiting_overlay_settings',
      'Mode A blocks and opens overlay settings when overlay missing',
    );
    assertEqual(state.companionRunning, false, 'Companion must not start before overlay granted');
    assert(coordinator.isGatePending(), 'gate remains pending while waiting for overlay settings');

    // Duplicate start tap while waiting must be blocked
    const dupAttempt = await coordinator.attemptStartLive(makeModeAParams());
    assertEqual(dupAttempt.status, 'blocked_duplicate', 'duplicate start blocked while pending');

    // User enables Overlay in Android Settings and resumes app
    state.overlayGranted = true;
    const resume1 = await coordinator.resumePendingStartOnForeground(makeModeAParams);
    assertEqual(resume1.resumed, true, 'first foreground resume processes pending start');
    assertEqual(resume1.result?.status, 'started', 'pending Mode A start succeeds after overlay granted');
    assertEqual(modeAStartedCount, 1, 'Mode A started exactly once');
    assertEqual(
      (state.lastStartCompanionOptions as { requireOverlay?: boolean } | undefined)?.requireOverlay,
      true,
      'Mode A passes requireOverlay: true',
    );
    assertEqual(state.hudVisible, true, 'Floating HUD shown automatically on Mode A start');
    assertEqual(
      (state.lastShowHudOptions as { sizeDp?: number; opacity?: number; position?: string })?.position,
      'left',
      'Floating HUD respects Settings appearance',
    );

    // Second resume event must NOT re-trigger start
    const resume2 = await coordinator.resumePendingStartOnForeground(makeModeAParams);
    assertEqual(resume2.resumed, false, 'subsequent resume does NOT re-trigger already consumed pending start');
    assertEqual(modeAStartedCount, 1, 'Mode A still started only once');
  }

  // 6. Resume after Overlay Settings DENIED/CANCELLED: aborts cleanly without starting Companion or HUD
  {
    const { state, adapter } = createFakeAdapter({
      overlayGranted: false,
    });
    const coordinator = createLivePermissionAndHudCoordinator(adapter);
    const notices: string[] = [];

    const makeModeAParams = () => ({
      kind: 'mode_a_without_connection' as const,
      settings: DEFAULT_SETTINGS,
      elements: DEFAULT_STUDIO_ELEMENTS,
      activePreset: null,
      isModeAActive: () => false,
      onModeAStarted: () => {
        throw new Error('Should not start Mode A when overlay still denied');
      },
      onModeARolledBack: () => {},
      onModeBStatusCommit: () => {},
      onModeBNotificationWarning: () => {},
      onHudVisibilityChange: () => {},
      onNotice: (n: { message: string }) => notices.push(n.message),
    });

    await coordinator.attemptStartLive(makeModeAParams());
    // User backs out without enabling overlay
    const resumeDenied = await coordinator.resumePendingStartOnForeground(makeModeAParams);
    assertEqual(resumeDenied.resumed, true, 'resume checked and cleared pending operation');
    assertEqual(
      resumeDenied.result?.status,
      'blocked_permission',
      'denying overlay aborts pending start cleanly',
    );
    assertEqual(state.companionRunning, false, 'Companion NOT started without overlay');
    assertEqual(state.hudVisible, false, 'HUD NOT shown without overlay');
    assertEqual(coordinator.isGatePending(), false, 'gate clears after denied abort so user can retry');
    assert(notices.some((m) => m.includes('Overlay')), 'user receives clear overlay abort notice');
  }

  // 7. Mode A Rollback when showFloatingHud fails after startCompanion succeeded
  {
    const { state, adapter } = createFakeAdapter({
      overlayGranted: true,
      hudShowShouldSucceed: false,
    });
    const coordinator = createLivePermissionAndHudCoordinator(adapter);
    let rolledBack = false;
    let connectedTikTok = false;

    const res = await coordinator.attemptStartLive({
      kind: 'mode_a_with_connection',
      settings: DEFAULT_SETTINGS,
      targetUsername: 'creator_test',
      elements: DEFAULT_STUDIO_ELEMENTS,
      activePreset: null,
      isModeAActive: () => false,
      onModeAStarted: () => {
        connectedTikTok = true;
      },
      onModeARolledBack: () => {
        rolledBack = true;
      },
      onModeBStatusCommit: () => {},
      onModeBNotificationWarning: () => {},
      onHudVisibilityChange: () => {},
      onNotice: () => {},
    });

    assertEqual(res.status, 'failed_rolled_back', 'Mode A rolls back when HUD fails');
    assertEqual(rolledBack, true, 'onModeARolledBack invoked');
    assertEqual(connectedTikTok, false, 'TikTok connector must NOT connect on Mode A rollback');
    assertEqual(state.companionRunning, false, 'CompanionService stopped cleanly on rollback (no orphan)');
    assert(state.calls.includes('stopCompanion'), 'stopCompanion called during rollback');
  }

  // 8. Mode B Start LIVE Gate + Mic requirement + Conditional Camera + Auto HUD + Ownership + Recoverable States + Terminal Stop
  {
    const presetNoCam = makePresetWithCamera(false);
    const { state, adapter } = createFakeAdapter({
      overlayGranted: false,
      micGranted: false,
      micRequestGrants: true,
      notifGranted: false,
      notifRequestGrants: true,
      companionRunning: false,
    });
    const coordinator = createLivePermissionAndHudCoordinator(adapter);
    const committedSnapshots: ModeBStreamSnapshot[] = [];
    let hudVisibleUi = false;

    const makeModeBParams = () => ({
      kind: 'mode_b_stream' as const,
      settings: createValidModeBSettings(),
      elements: presetNoCam.elements,
      activePreset: presetNoCam,
      isModeAActive: () => false,
      onModeAStarted: () => {},
      onModeARolledBack: () => {},
      onModeBStatusCommit: (snap: ModeBStreamSnapshot) => committedSnapshots.push(snap),
      onModeBNotificationWarning: () => {},
      onHudVisibilityChange: (vis: boolean) => {
        hudVisibleUi = vis;
      },
      onNotice: () => {},
    });

    // Tap Go Live with missing overlay -> pauses in Settings gate
    const step1 = await coordinator.attemptStartLive(makeModeBParams());
    assertEqual(step1.status, 'awaiting_overlay_settings', 'Mode B awaits overlay permission first');
    assertEqual(state.calls.includes('prepareAndStartModeBStream'), false, 'Mode B native start not called before overlay');

    // Grant overlay & resume -> runs mic + notif -> starts Mode B -> shows HUD automatically
    state.overlayGranted = true;
    const step2 = await coordinator.resumePendingStartOnForeground(makeModeBParams);
    assertEqual(step2.result?.status, 'started', 'Mode B starts after overlay granted on resume');
    assertEqual(state.calls.includes('requestCameraPermission'), false, 'camera NOT requested when scene has no visible camera');
    assertEqual(state.hudVisible, true, 'Mode B automatically displays Floating HUD');
    assertEqual(hudVisibleUi, true, 'UI notified HUD is visible');
    assertEqual(
      coordinator.getModeBHudOwnership().companionOwnedByModeBHud,
      true,
      'Mode B tracks ownership of CompanionService started for its Floating HUD',
    );
    assertEqual(
      resolveFloatingHudOptionsFromSettings(createValidModeBSettings()).sizeDp,
      54,
      'HUD options read from Settings',
    );

    // Recoverable Mode B transitions MUST keep Floating HUD visible
    const recoverableStates: ModeBStreamSnapshot[] = [
      { status: 'connecting', message: 'Reconnecting RTMP', isStreaming: true, bitrateKbps: 1500 },
      { status: 'live', message: 'LIVE', isStreaming: true, bitrateKbps: 4500 },
      { status: 'host_wait', message: 'Host Wait', isStreaming: true, bitrateKbps: 3800 },
      { status: 'reshare_waiting', message: 'Waiting reshare', isStreaming: true, bitrateKbps: 2000 },
      { status: 'resharing', message: 'Resharing', isStreaming: true, bitrateKbps: 2400 },
    ];
    for (const snap of recoverableStates) {
      await coordinator.handleModeBSnapshotTransition(snap, {
        settings: createValidModeBSettings(),
        isModeAActive: () => false,
        onHudVisibilityChange: (vis) => {
          hudVisibleUi = vis;
        },
      });
      assertEqual(state.hudVisible, true, `HUD stays visible during recoverable state: ${snap.status}`);
      assertEqual(state.companionRunning, true, `Companion stays alive during recoverable state: ${snap.status}`);
    }

    // Explicit Stop hides HUD and cleans up Mode B-owned CompanionService
    await coordinator.stopModeBSessionWithHudCleanup({
      isModeAActive: () => false,
      onHudVisibilityChange: (vis) => {
        hudVisibleUi = vis;
      },
    });
    assertEqual(state.hudVisible, false, 'HUD hidden after Mode B explicit stop');
    assertEqual(hudVisibleUi, false, 'UI notified HUD hidden');
    assertEqual(state.companionRunning, false, 'Mode B-owned CompanionService stopped cleanly');
    assertEqual(
      coordinator.getModeBHudOwnership().companionOwnedByModeBHud,
      false,
      'Mode B ownership flag cleared after cleanup',
    );
  }

  // 9. Mode B terminal crash (`error` / `disconnected` / non-streaming `capture_lost`) cleans up HUD & owned CompanionService,
  //    AND preserves pre-existing external/Mode A CompanionService if Mode B did NOT own it!
  {
    const { state, adapter } = createFakeAdapter({
      overlayGranted: true,
      companionRunning: true, // Already running BEFORE Mode B showed HUD (not owned by Mode B)
    });
    const coordinator = createLivePermissionAndHudCoordinator(adapter);
    await coordinator.attemptStartLive({
      kind: 'mode_b_stream',
      settings: createValidModeBSettings(),
      elements: makePresetWithCamera(false).elements,
      activePreset: makePresetWithCamera(false),
      isModeAActive: () => false,
      onModeAStarted: () => {},
      onModeARolledBack: () => {},
      onModeBStatusCommit: () => {},
      onModeBNotificationWarning: () => {},
      onHudVisibilityChange: () => {},
      onNotice: () => {},
    });
    assertEqual(
      coordinator.getModeBHudOwnership().companionOwnedByModeBHud,
      false,
      'Mode B does NOT claim ownership if CompanionService was already running',
    );

    await coordinator.handleModeBSnapshotTransition(
      { status: 'capture_lost', message: 'Capture lost', isStreaming: false, bitrateKbps: 0 },
      {
        settings: createValidModeBSettings(),
        isModeAActive: () => false,
        onHudVisibilityChange: () => {},
      },
    );
    assertEqual(state.hudVisible, false, 'non-streaming capture_lost hides Mode B HUD');
    assertEqual(state.companionRunning, true, 'pre-existing CompanionService is NOT stopped because Mode B did not own it');
  }

  // 10. Mode B partial-failure rollback when showFloatingHud fails after native startStream accepted
  {
    const { state, adapter } = createFakeAdapter({
      overlayGranted: true,
      hudShowShouldSucceed: false,
      modeBStartAccepted: true,
    });
    const coordinator = createLivePermissionAndHudCoordinator(adapter);
    const snaps: ModeBStreamSnapshot[] = [];

    const res = await coordinator.attemptStartLive({
      kind: 'mode_b_stream',
      settings: createValidModeBSettings(),
      elements: makePresetWithCamera(false).elements,
      activePreset: makePresetWithCamera(false),
      isModeAActive: () => false,
      onModeAStarted: () => {},
      onModeARolledBack: () => {},
      onModeBStatusCommit: (s) => snaps.push(s),
      onModeBNotificationWarning: () => {},
      onHudVisibilityChange: () => {},
      onNotice: () => {},
    });

    assertEqual(res.status, 'failed_rolled_back', 'Mode B rolls back if HUD show fails after startStream acceptance');
    assert(state.calls.includes('stopModeBStream'), 'stopModeBStream invoked on HUD partial-failure rollback');
    assertEqual(state.hudVisible, false, 'HUD remains hidden after rollback');
    assertEqual(snaps[snaps.length - 1]?.status, 'error', 'final Mode B state reflects rollback error');
  }

  // 11. Mode B Mic denial & Conditional Camera denial block cleanly before startStream
  {
    const { state, adapter } = createFakeAdapter({
      overlayGranted: true,
      micGranted: false,
      micRequestGrants: false,
    });
    const coordinator = createLivePermissionAndHudCoordinator(adapter);
    const micBlocked = await coordinator.attemptStartLive({
      kind: 'mode_b_stream',
      settings: createValidModeBSettings({ modeBAudioSource: 'internal' }),
      elements: makePresetWithCamera(false).elements,
      activePreset: makePresetWithCamera(false),
      isModeAActive: () => false,
      onModeAStarted: () => {},
      onModeARolledBack: () => {},
      onModeBStatusCommit: () => {},
      onModeBNotificationWarning: () => {},
      onHudVisibilityChange: () => {},
      onNotice: () => {},
    });
    assertEqual(micBlocked.status, 'blocked_permission', 'Mode B blocks cleanly when mic denied (including internal audio Android 10+)');
    assertEqual(state.calls.includes('prepareAndStartModeBStream'), false, 'startStream not called when mic denied');

    const camAdapter = createFakeAdapter({
      overlayGranted: true,
      micGranted: true,
      cameraOutcome: 'denied',
    });
    const camCoord = createLivePermissionAndHudCoordinator(camAdapter.adapter);
    const camBlocked = await camCoord.attemptStartLive({
      kind: 'mode_b_stream',
      settings: createValidModeBSettings(),
      elements: makePresetWithCamera(true).elements,
      activePreset: makePresetWithCamera(true),
      isModeAActive: () => false,
      onModeAStarted: () => {},
      onModeARolledBack: () => {},
      onModeBStatusCommit: () => {},
      onModeBNotificationWarning: () => {},
      onHudVisibilityChange: () => {},
      onNotice: () => {},
    });
    assertEqual(camBlocked.status, 'blocked_permission', 'Mode B blocks cleanly when visible camera permission is denied');
    assertEqual(
      camAdapter.state.calls.includes('prepareAndStartModeBStream'),
      false,
      'startStream not called when camera denied',
    );
  }

  // 12. Pure classifyModeBHudTransition unit coverage
  assertEqual(classifyModeBHudTransition({ status: 'starting', isStreaming: false }), 'keep_visible', 'starting keeps HUD');
  assertEqual(classifyModeBHudTransition({ status: 'connecting', isStreaming: true }), 'keep_visible', 'connecting keeps HUD');
  assertEqual(classifyModeBHudTransition({ status: 'live', isStreaming: true }), 'keep_visible', 'live keeps HUD');
  assertEqual(classifyModeBHudTransition({ status: 'host_wait', isStreaming: true }), 'keep_visible', 'host_wait keeps HUD');
  assertEqual(classifyModeBHudTransition({ status: 'reshare_waiting', isStreaming: true }), 'keep_visible', 'reshare_waiting keeps HUD');
  assertEqual(classifyModeBHudTransition({ status: 'resharing', isStreaming: true }), 'keep_visible', 'resharing keeps HUD');
  assertEqual(classifyModeBHudTransition({ status: 'stopping', isStreaming: false }), 'hold_until_stopped', 'stopping holds transition');
  assertEqual(classifyModeBHudTransition({ status: 'stopped', isStreaming: false }), 'hide_and_cleanup', 'stopped hides HUD');
  assertEqual(classifyModeBHudTransition({ status: 'idle', isStreaming: false }), 'hide_and_cleanup', 'idle hides HUD');
  assertEqual(classifyModeBHudTransition({ status: 'disconnected', isStreaming: false }), 'hide_and_cleanup', 'disconnected hides HUD');
  assertEqual(classifyModeBHudTransition({ status: 'error', isStreaming: false }), 'hide_and_cleanup', 'error hides HUD');
  assertEqual(classifyModeBHudTransition({ status: 'capture_lost', isStreaming: false }), 'hide_and_cleanup', 'non-streaming capture_lost hides HUD');
  assertEqual(classifyModeBHudTransition({ status: 'capture_lost', isStreaming: true }), 'keep_visible', 'streaming capture_lost keeps HUD');

  console.log(`permissionGateAndHudLifecycle.test.ts: ${assertionCount} assertions passed.`);
}

await runTests().catch((error) => {
  console.error(error);
  process.exit(1);
});
