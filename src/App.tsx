import { useState, useEffect, useRef, useCallback } from 'react';
import {
  NavigationTab,
  NavigationRequest,
  LegacyCompatibilitySubview,
  AppSettings,
  Scene,
  SongRequest,
  AlertSettings,
  AlertEvent,
  AlertType,
  OperatingMode,
  isModeAOperatingMode,
  isModeBOperatingMode,
  normalizeOperatingMode,
  normalizeUnitVolume,
  unitVolumeToPercent,
  percentToUnitVolume,
  CanvasOrientation,
  UnifiedQueueItem,
  LocalAudioTrackMeta,
  StudioPreset,
  StudioElement,
  SoundboardItem,
  MarketplaceItem,
  IntegrationProvider,
  TTSConfig,
  TikTokConnectorStatus,
  ModeASessionMode,
  TikTokAccountState,
  TikTokConnectionMethod,
} from './types';
import {
  StorageService,
  ensureUniqueElementIds,
  DEFAULT_SETTINGS,
  DEFAULT_SCENES,
  DEFAULT_SONG_REQUESTS,
  DEFAULT_ALERT_SETTINGS,
  DEFAULT_PRESETS,
  DEFAULT_STUDIO_ELEMENTS,
  DEFAULT_SOUNDBOARD,
  DEFAULT_MARKETPLACE_ITEMS,
  DEFAULT_INTEGRATIONS,
  DEFAULT_TIKTOK_ACCOUNT_STATE,
} from './services/storage';
import { normalizeStudioPreset } from './services/presetModel';
import { triggerHaptic } from './services/haptics';
import { audioEngine, type AudioEngineState } from './services/localAudioEngine';
import { soundboardEngine } from './services/soundboardEngine';
import {
  dispatchSoundboard,
  hydrateSoundboardItems,
  isBlobSchemeAudioUrl,
} from './services/soundboardDispatcher';
import { ttsService, DEFAULT_TTS_CONFIG } from './services/ttsService';
import { streamEventBus } from './services/eventBus';
import {
  songRequestEngine,
  hydrateSongRequestHistoryWithGuard,
  persistSongRequestHistoryIfReady,
  type SongRequestItem,
  type SongRequestState,
} from './services/songRequestEngine';
import {
  tiktokLiveConnector,
  buildModeAHonestStatus,
  isValidTikTokTargetUsername,
  normalizeTikTokTargetUsername,
  resolveTikTokTargetUsername,
} from './services/tiktokLiveConnector';
import {
  applyVerifiedProfileToAccountState,
  handleTikTokAuthCallbackUrl,
  startTikTokOAuthLogin,
} from './services/tiktokAuthService';
import {
  completeSpotifyPkceCallback,
  ensureValidSpotifySession,
} from './services/spotifyService';
import { appendAlertHistory } from './services/alertHistory';
import {
  buildLocalSongRequestView,
  stepLocalPlaylistTrack,
} from './services/musicTransportHelper';
import { Header } from './components/Header';
import { BottomNav } from './components/BottomNav';
import { AlertBannerOverlay } from './components/AlertBannerOverlay';
import { ModeLauncherModal } from './components/ModeLauncherModal';
import { DashboardView } from './components/DashboardView';
import { StudioView } from './components/StudioView';
import { SourcesLibraryView } from './components/SourcesLibraryView';
import { PresetManagerView } from './components/PresetManagerView';
import { LiveCenterView } from './components/LiveCenterView';
import { MusicCenterView } from './components/MusicCenterView';
import { MarketplaceView } from './components/MarketplaceView';
import { IntegrationsView } from './components/IntegrationsView';
import { SettingsView } from './components/SettingsView';
import { StreamDeckView } from './components/StreamDeckView';
import { Radio } from 'lucide-react';
import { Capacitor } from '@capacitor/core';
import { App as CapApp } from '@capacitor/app';
import { StatusBar, Style } from '@capacitor/status-bar';
import {
  applyBackgroundRuntimeSettings,
  exportJsonFileNative,
  getNativeSongRequestStateNative,
  getStagedLocalSongRequestAudioKeysNative,
  hideFloatingHud,
  isFloatingHudVisible,
  onFloatingHudClick,
  onHudCommand,
  onHudPanelChanged,
  onHudResync,
  pushHudState,
  showFloatingHud,
  stageLocalSongRequestAudioNative,
  syncHudCustomSoundsNative,
  syncSongRequestStateNative,
  updateFloatingHud,
  isCompanionRunning,
  type NativeHudCustomSoundEntry,
  type NativeSongRequestQueueEntry,
  type NativeSongRequestStateSnapshot,
} from './services/nativeCompanionBridge';
import {
  collectLocalStagingWarnings,
  ensureLocalItemsStagedForNative,
  mapSongRequestItemToNativeEntry,
  type LocalNativeStageRecord,
} from './services/nativeSongRequestSync';
import {
  canChangeActivePresetDuringModeB,
  forwardModeBOverlayEvent,
  getModeBStreamStatus,
  isModeBSceneMutationLocked,
  isNativeStreamingAvailable,
  onModeBStreamState,
  pushModeBOverlayEvent,
  requestModeBScreenReshare,
  setModeBHostWait,
  setModeBMicConfig,
  stopModeBStream,
  type ModeBStreamSnapshot,
} from './services/nativeStreamingBridge';
import {
  buildLyricsLookupKey,
  buildLyricsRenderModel,
  fetchLyricsFromLrclib,
  getCachedLyricsLookup,
  resolveActiveLyricsPlaybackSource,
  type LyricsLookupResult,
} from './services/lyricsService';
import { shouldLockModeBSceneMutations } from './services/modeBSceneMutationPolicy';
import {
  applyLiveSceneChangeToModeB,
  createModeBLifecycleCoordinator,
  executeOperatingModeSwitch,
  isModeBSessionActive,
  type ModeBLifecycleCoordinator,
} from './services/modeBController';
import {
  checkAllPermissionsSnapshot,
  createDefaultPermissionBridgeAdapter,
  createLivePermissionAndHudCoordinator,
  isCameraPermissionNeededForConfig,
  markPermissionOnboardingCompleted,
  resolveFloatingHudOptionsFromSettings,
  runSequentialPermissionSetup,
  shouldShowFirstLaunchPermissionSetup,
  type LivePermissionAndHudCoordinator,
  type OnboardingSetupStep,
  type PermissionSnapshot,
  type PermissionStatusKind,
} from './services/permissionLifecycle';
import type { HudChatTab, HudPanelId, HudStateModel } from './services/nativeCompanionBridge';
import { FloatingHudPanel } from './components/FloatingHudPanel';
import type { HudMixerKey } from './components/FloatingHudPanel';
import {
  HUD_EVENT_BUFFER_LIMIT,
  buildHudSnapshot,
  buildChatModel,
  buildMixerModel,
  buildMusicModel,
  buildOverviewModel,
  buildSoundboardModel,
  hudEventSourceStatus,
} from './services/hudController';
import type { HudChatEntry } from './services/hudController';
import { applyTheme, DEFAULT_APP_THEME } from './theme/themeEngine';
import { I18nProvider } from './i18n/I18nContext';
import { InAppNoticeBanner } from './components/InAppNoticeBanner';
import { showInAppNotice } from './services/uiNotice';
import {
  resolveBackNavigationStep,
  resolveNavigationTarget,
} from './services/navigationModel';
import {
  STUDIO_PERSISTENCE_DEBOUNCE_MS,
  applyElementsMutationToPresetState,
  clonePresetWithRemappedIds,
  createStudioPersistenceController,
  createUniquePresetId,
  type StudioPersistenceController,
  type StudioSaveState,
} from './services/studioPresetActions';

export default function App() {
  const isNativeAndroidPlatform = Capacitor.getPlatform() === 'android';
  const [loading, setLoading] = useState(true);
  const [activeNav, setActiveNav] = useState<NavigationTab>('dashboard');
  const [legacySubview, setLegacySubview] = useState<LegacyCompatibilitySubview | null>(null);
  const [isModeModalOpen, setIsModeModalOpen] = useState(false);
  const [isStudioFullscreen, setIsStudioFullscreen] = useState(false);

  // Restore global shell immediately whenever navigating outside Studio root view
  useEffect(() => {
    if (activeNav !== 'studio' || legacySubview !== null) {
      setIsStudioFullscreen(false);
    }
  }, [activeNav, legacySubview]);

  // App Settings
  const [settings, setSettings] = useState<AppSettings>(DEFAULT_SETTINGS);

  /**
   * Centralized navigation handler for both the six primary menus and legacy compatibility routes.
   * Navigating directly to a primary menu always clears any temporary legacy subview.
   */
  const handleNavigate = useCallback(
    (route: NavigationRequest) => {
      triggerHaptic(settings, 'light');
      const target = resolveNavigationTarget(route);
      setActiveNav(target.primaryTab);
      setLegacySubview(target.legacySubview);
    },
    [settings]
  );

  // Studio & Presets State
  const [presets, setPresets] = useState<StudioPreset[]>(DEFAULT_PRESETS);
  const [activePresetId, setActivePresetId] = useState<string>(DEFAULT_PRESETS[0].id);
  const [studioElements, setStudioElements] = useState<StudioElement[]>(DEFAULT_STUDIO_ELEMENTS);
  const [studioSaveState, setStudioSaveState] = useState<StudioSaveState>({ status: 'saved' });
  const presetsRef = useRef<StudioPreset[]>(DEFAULT_PRESETS);
  const activePresetIdRef = useRef<string>(DEFAULT_PRESETS[0].id);
  const studioElementsRef = useRef<StudioElement[]>(DEFAULT_STUDIO_ELEMENTS);
  const studioPersistenceControllerRef = useRef<StudioPersistenceController | null>(null);

  const commitPresetsState = useCallback((next: StudioPreset[]) => {
    presetsRef.current = next;
    setPresets(next);
  }, []);

  const commitActivePresetIdState = useCallback((next: string) => {
    activePresetIdRef.current = next;
    setActivePresetId(next);
  }, []);

  const commitStudioElementsState = useCallback((next: StudioElement[]) => {
    studioElementsRef.current = next;
    setStudioElements(next);
  }, []);

  if (!studioPersistenceControllerRef.current) {
    studioPersistenceControllerRef.current = createStudioPersistenceController({
      debounceMs: STUDIO_PERSISTENCE_DEBOUNCE_MS,
      writeSnapshot: async (snapshot) => {
        await StorageService.saveStudioSnapshotAtomically({
          presets: snapshot.presets,
          studioElements: snapshot.elements,
        });
      },
      onStateChange: (nextState) => {
        setStudioSaveState(nextState);
      },
    });
  }

  // Studio drag emits many visual updates per second. Keep UI state immediate, but coalesce
  // IndexedDB writes so a gesture cannot flood storage or race a preset switch.
  const flushStudioPersistence = useCallback(async (): Promise<{ success: boolean; errorMessage?: string }> => {
    if (!studioPersistenceControllerRef.current) {
      return { success: true };
    }
    return studioPersistenceControllerRef.current.flush();
  }, []);

  useEffect(() => {
    return () => {
      studioPersistenceControllerRef.current?.dispose();
    };
  }, []);

  // Soundboard & TTS State
  const [soundboardItems, setSoundboardItems] = useState<SoundboardItem[]>(DEFAULT_SOUNDBOARD);
  const previousSoundboardUrls = useRef<Map<string, string>>(new Map());
  const [ttsConfig, setTTSConfig] = useState<TTSConfig>(DEFAULT_TTS_CONFIG);
  const ttsConfigRef = useRef<TTSConfig>(DEFAULT_TTS_CONFIG);

  // Marketplace & Integrations State
  const [marketplaceItems, setMarketplaceItems] = useState<MarketplaceItem[]>(DEFAULT_MARKETPLACE_ITEMS);
  const [integrations, setIntegrations] = useState<IntegrationProvider[]>(DEFAULT_INTEGRATIONS);
  const [tiktokStatus, setTiktokStatus] = useState<TikTokConnectorStatus>(() =>
    tiktokLiveConnector.getStatus()
  );
  const [tiktokAccount, setTiktokAccount] = useState<TikTokAccountState>(
    DEFAULT_TIKTOK_ACCOUNT_STATE
  );
  const [modeASessionMode, setModeASessionMode] = useState<ModeASessionMode>('inactive');
  const modeASessionModeRef = useRef<ModeASessionMode>('inactive');
  const [openTikTokSettingsNonce, setOpenTikTokSettingsNonce] = useState(0);
  const tiktokAccountRef = useRef<TikTokAccountState>(DEFAULT_TIKTOK_ACCOUNT_STATE);
  const settingsRef = useRef<AppSettings>(DEFAULT_SETTINGS);

  // Unified Permission Gate + Automatic Floating HUD Lifecycle State
  const permissionAdapterRef = useRef(createDefaultPermissionBridgeAdapter());
  const liveLifecycleCoordinatorRef = useRef<LivePermissionAndHudCoordinator | null>(null);
  if (!liveLifecycleCoordinatorRef.current) {
    liveLifecycleCoordinatorRef.current = createLivePermissionAndHudCoordinator(
      permissionAdapterRef.current,
    );
  }
  const getLiveCoordinator = () => liveLifecycleCoordinatorRef.current!;
  const [isHudVisible, setIsHudVisible] = useState(false);
  const [isStartGatePending, setIsStartGatePending] = useState(false);
  const [permissionGateNotice, setPermissionGateNotice] = useState<string | null>(null);
  const [permissionSnapshot, setPermissionSnapshot] = useState<PermissionSnapshot | null>(null);
  const [isPermissionOnboardingOpen, setIsPermissionOnboardingOpen] = useState(false);
  const [onboardingBusyStep, setOnboardingBusyStep] = useState<OnboardingSetupStep | null>(null);
  const [onboardingNotes, setOnboardingNotes] = useState<string[]>([]);

  // Mode B Standalone RTMP Encoder State (single source of truth synced with native streamState)
  const INITIAL_MODE_B_STATUS: ModeBStreamSnapshot = {
    status: 'idle',
    message: 'Encoder Mode B siap dikonfigurasi.',
    isStreaming: false,
    bitrateKbps: 0,
  };
  const [modeBStatus, setModeBStatus] = useState<ModeBStreamSnapshot>(INITIAL_MODE_B_STATUS);
  const modeBStatusRef = useRef<ModeBStreamSnapshot>(modeBStatus);
  const [isModeBActionPending, setIsModeBActionPending] = useState(false);
  const modeBActionPendingRef = useRef(false);
  const modeBCoordinatorRef = useRef<ModeBLifecycleCoordinator | null>(null);
  if (!modeBCoordinatorRef.current) {
    modeBCoordinatorRef.current = createModeBLifecycleCoordinator(INITIAL_MODE_B_STATUS, {
      onSnapshotChange: (next) => {
        modeBStatusRef.current = next;
        setModeBStatus(next);
      },
      onPendingChange: (pending) => {
        modeBActionPendingRef.current = pending;
        setIsModeBActionPending(pending);
      },
    });
  }
  const getModeBCoordinator = () => modeBCoordinatorRef.current!;
  const [modeBNotificationWarning, setModeBNotificationWarning] = useState<string | null>(null);
  const [modeBNoticeBanner, setModeBNoticeBanner] = useState<string | null>(null);
  const [pendingConfirmModal, setPendingConfirmModal] = useState<{
    title: string;
    message: string;
    confirmLabel: string;
    tone: 'warn' | 'danger';
    onConfirm: () => Promise<void> | void;
  } | null>(null);

  useEffect(() => {
    tiktokAccountRef.current = tiktokAccount;
  }, [tiktokAccount]);

  useEffect(() => {
    settingsRef.current = settings;
  }, [settings]);

  useEffect(() => {
    ttsConfigRef.current = ttsConfig;
  }, [ttsConfig]);

  useEffect(() => {
    modeASessionModeRef.current = modeASessionMode;
  }, [modeASessionMode]);

  // Music Center State (HTML5 local audio + Queue + Song Requests)
  const [songRequests, setSongRequests] = useState<SongRequest[]>(DEFAULT_SONG_REQUESTS);
  const [nowPlayingSong, setNowPlayingSong] = useState<SongRequest | null>(null);
  const [audioEngineState, setAudioEngineState] = useState<AudioEngineState>(audioEngine.getState());
  const [srState, setSrState] = useState<SongRequestState>(songRequestEngine.getState());
  const srHistorySyncReadyRef = useRef<boolean>(false);
  const lastPersistedSrHistoryJsonRef = useRef<string>('');
  const [unifiedQueue, setUnifiedQueue] = useState<UnifiedQueueItem[]>([]);
  const [localTracksMeta, setLocalTracksMeta] = useState<LocalAudioTrackMeta[]>([]);
  const localTracksMetaRef = useRef<LocalAudioTrackMeta[]>([]);
  localTracksMetaRef.current = localTracksMeta;
  const [localFilesMap, setLocalFilesMap] = useState<Map<string, File>>(new Map());
  const localFilesMapRef = useRef<Map<string, File>>(new Map());
  localFilesMapRef.current = localFilesMap;
  const handleNextTrackRef = useRef<() => Promise<void>>(async () => {});

  // Alerts & Scenes Backwards-Compatibility State
  const [scenes, setScenes] = useState<Scene[]>(DEFAULT_SCENES);
  const [activeSceneId, setActiveSceneId] = useState<string>(DEFAULT_SCENES[0].id);
  const [alertSettings, setAlertSettings] = useState<AlertSettings>(DEFAULT_ALERT_SETTINGS);
  const [alertHistory, setAlertHistory] = useState<AlertEvent[]>([]);
  const alertHistoryRef = useRef<AlertEvent[]>([]);
  alertHistoryRef.current = alertHistory;
  const [activeFloatingAlert, setActiveFloatingAlert] = useState<AlertEvent | null>(null);
  const [deckMicMuted, setDeckMicMuted] = useState(false);
  const deckMicMutedRef = useRef(false);
  deckMicMutedRef.current = deckMicMuted;
  const [streamDurationSec, setStreamDurationSec] = useState(0);

  // Load from IndexedDB on startup
  useEffect(() => {
    async function loadInitialData() {
      try {
        const [
          savedSettings,
          savedPresets,
          savedActivePresetId,
          savedStudioElements,
          savedSoundboard,
          savedMarketplace,
          savedIntegrations,
          savedTTSConfig,
          savedQueue,
          savedLocalMeta,
          savedRequests,
          savedScenes,
          savedActiveSceneId,
          savedAlertSettings,
          savedAlertHistory,
          savedTikTokAccount,
        ] = await Promise.all([
          StorageService.getSettings(),
          StorageService.getPresets(),
          StorageService.getActivePresetId(),
          StorageService.getStudioElements(),
          StorageService.getSoundboard(),
          StorageService.getMarketplace(),
          StorageService.getIntegrations(),
          StorageService.getTTSConfig(),
          StorageService.getUnifiedQueue(),
          StorageService.getLocalTracksMeta(),
          StorageService.getSongRequests(),
          StorageService.getScenes(),
          StorageService.getActiveSceneId(),
          StorageService.getAlertSettings(),
          StorageService.getAlertHistory(),
          StorageService.getTikTokAccount(),
        ]);

        // The dedicated canvas record is the same source previously used by Studio on load.
        // Keep it authoritative when reconciling legacy preset data, including a deliberately
        // empty canvas; then repair the selected preset so both records become consistent.
        const activePresetFromStorage =
          savedPresets.find((preset) => preset.id === savedActivePresetId) || savedPresets[0] || null;
        const effectiveActivePresetId = activePresetFromStorage?.id || savedActivePresetId;
        const hydratedSettings = activePresetFromStorage
          ? { ...savedSettings, canvasOrientation: activePresetFromStorage.canvasOrientation }
          : savedSettings;
        setSettings(hydratedSettings);
        settingsRef.current = hydratedSettings;
        const sanitizedElements = ensureUniqueElementIds(savedStudioElements);
        const hydratedPresets = activePresetFromStorage
          ? savedPresets.map((preset) =>
              preset.id === activePresetFromStorage.id
                ? normalizeStudioPreset({ ...preset, elements: sanitizedElements })
                : preset,
            )
          : savedPresets;
        commitPresetsState(hydratedPresets);
        commitActivePresetIdState(effectiveActivePresetId);
        commitStudioElementsState(sanitizedElements);
        studioPersistenceControllerRef.current?.resetSavedState();
        if (effectiveActivePresetId !== savedActivePresetId) {
          await StorageService.saveActivePresetId(effectiveActivePresetId);
        }
        if (hydratedSettings.canvasOrientation !== savedSettings.canvasOrientation) {
          await StorageService.saveSettings(hydratedSettings);
        }
        if (JSON.stringify(savedStudioElements) !== JSON.stringify(sanitizedElements)) {
          await StorageService.saveStudioElements(sanitizedElements);
        }
        if (JSON.stringify(savedPresets) !== JSON.stringify(hydratedPresets)) {
          await StorageService.savePresets(hydratedPresets);
        }
        const hydratedSoundboard = await hydrateSoundboardItems(savedSoundboard, {
          getSoundboardAudio: (id) => StorageService.getSoundboardAudio(id),
          createObjectUrl: (blob) => URL.createObjectURL(blob),
        });
        setSoundboardItems(hydratedSoundboard);
        setMarketplaceItems(savedMarketplace);
        setTiktokAccount(savedTikTokAccount);
        const liveNow = tiktokLiveConnector.isConnected();
        const savedTargetUser = resolveTikTokTargetUsername(savedSettings, savedTikTokAccount);
        setIntegrations(
          savedIntegrations.map((item) =>
            item.id === 'tiktok'
              ? {
                  ...item,
                  status: liveNow ? 'ACTIVE' : 'NOT_CONNECTED',
                  connectedUser: liveNow
                    ? tiktokLiveConnector.getStatus().username || savedTargetUser || undefined
                    : savedTargetUser ||
                      (savedTikTokAccount.isLinked
                        ? savedTikTokAccount.displayName || savedTikTokAccount.openId
                        : undefined),
                }
              : item
          )
        );
        setTTSConfig(savedTTSConfig);
        ttsService.updateConfig(savedTTSConfig);
        setUnifiedQueue(savedQueue);
        setLocalTracksMeta(savedLocalMeta);
        localTracksMetaRef.current = savedLocalMeta;

        const hydratedLocalFiles = new Map<string, File>();
        await Promise.all(
          savedLocalMeta.map(async (meta) => {
            try {
              const blob = await StorageService.getLocalAudioBlob(meta.id);
              if (!blob) return;
              const restoredFile = new File(
                [blob],
                meta.filename || `${meta.title || meta.id}.mp3`,
                {
                  type: meta.mimeType || blob.type || 'audio/mpeg',
                  lastModified: meta.addedAt || Date.now(),
                },
              );
              hydratedLocalFiles.set(meta.id, restoredFile);
            } catch {
              // Ignore per-track IDB read errors safely
            }
          }),
        );
        localFilesMapRef.current = hydratedLocalFiles;
        setLocalFilesMap(hydratedLocalFiles);

        setSongRequests(savedRequests);
        setScenes(savedScenes);
        setActiveSceneId(savedActiveSceneId);
        setAlertSettings(savedAlertSettings);
        setAlertHistory(savedAlertHistory);
        alertHistoryRef.current = savedAlertHistory;

        // Apply audio volumes (canonical 0.0-1.0)
        const initialVolumeUnit = normalizeUnitVolume(savedSettings.audioVolume, 0.85);
        audioEngine.setVolume(initialVolumeUnit);
        const startupStatus = tiktokLiveConnector.getStatus();
        const startupLive =
          startupStatus.state === 'connected_direct' || startupStatus.state === 'connected_euler';
        songRequestEngine.configureContext({
          operatingMode: savedSettings.operatingMode,
          youtubeApiKey: savedSettings.youtubeApiKey || '',
          spotifyAccessToken: savedSettings.spotifyAccessToken || '',
          volumeUnit: initialVolumeUnit,
          verifiedRoomOwner:
            startupLive && startupStatus.roomId && startupStatus.roomOwnerUserId
              ? {
                  roomId: startupStatus.roomId,
                  ownerUserId: startupStatus.roomOwnerUserId,
                  verifiedByTransport: true,
                }
              : null,
          connectedRoomId: startupStatus.roomId || null,
          modeBStreaming: false,
          modeBAudioSource: savedSettings.modeBAudioSource || 'mix',
          catalogContext: {
            backendUrl: import.meta.env.VITE_MUSIC_BACKEND_URL || '',
            jamendoClientId: import.meta.env.VITE_JAMENDO_CLIENT_ID || '',
            jamendoCommercialLicensed: import.meta.env.VITE_JAMENDO_COMMERCIAL_LICENSED === 'true',
            enableAudiusCatalog: true,
            enableWikimediaCatalog: true,
            enableOpenCcCatalog: true,
            enableLocalAuthorizedCatalog: true,
            verifyRemoteStreamAvailability: false,
            getLocalTracksMeta: () => StorageService.getLocalTracksMeta(),
            getStudioAudioAssetsMeta: async () => {
              const list = await StorageService.getStudioMediaAssetsIndex('audio');
              return list.map((asset) => ({
                id: asset.id,
                name: asset.name,
                mimeType: asset.mimeType,
                sizeBytes: asset.sizeBytes,
                createdAt: asset.addedAt,
              }));
            },
            loadStudioAssetBlob: async (assetId: string) => {
              const assets = await StorageService.getStudioMediaAssetsForPresetTransfer([assetId]);
              const match = assets.find((asset) => asset.id === assetId) || assets[0];
              return match?.blob
                ? { blob: match.blob, mimeType: match.mimeType, name: match.name }
                : null;
            },
            getSessionLocalFile: (trackId: string) => localFilesMapRef.current.get(trackId),
          },
        });
        const srHydration = await hydrateSongRequestHistoryWithGuard({
          readHistory: () => StorageService.getSongRequestHistory(),
          hydrateHistory: (entries) => songRequestEngine.hydrateHistory(entries),
          syncReadyRef: srHistorySyncReadyRef,
          lastPersistedJsonRef: lastPersistedSrHistoryJsonRef,
        });
        if (!srHydration.hydrated) {
          console.error('Error loading Song Request history from IndexedDB:', srHydration.error);
        }
        soundboardEngine.setVolume(normalizeUnitVolume(savedSettings.soundboardVolume, 0.85));

        // Apply saved theme immediately on startup
        applyTheme(savedSettings.theme || DEFAULT_APP_THEME);

        if (
          savedSettings.spotifyClientId?.trim() &&
          savedSettings.spotifyRefreshToken?.trim() &&
          savedSettings.spotifyAccessToken?.trim()
        ) {
          void ensureValidSpotifySession({
            clientId: savedSettings.spotifyClientId,
            accessToken: savedSettings.spotifyAccessToken,
            refreshToken: savedSettings.spotifyRefreshToken,
            tokenExpiry: savedSettings.spotifyTokenExpiry,
          }).then((ensured) => {
            if (ensured.status === 'refreshed') {
              const refreshedSettings: AppSettings = {
                ...settingsRef.current,
                spotifyAccessToken: ensured.accessToken,
                spotifyRefreshToken:
                  ensured.refreshToken ?? settingsRef.current.spotifyRefreshToken,
                spotifyTokenExpiry: ensured.tokenExpiry,
              };
              settingsRef.current = refreshedSettings;
              setSettings(refreshedSettings);
              songRequestEngine.configureContext({
                spotifyAccessToken: ensured.accessToken,
              });
              void StorageService.saveSettings(refreshedSettings).catch(() => {});
            } else if (ensured.status === 'reauth_required') {
              const clearedSettings: AppSettings = {
                ...settingsRef.current,
                spotifyAccessToken: '',
                spotifyRefreshToken: '',
                spotifyTokenExpiry: undefined,
              };
              settingsRef.current = clearedSettings;
              setSettings(clearedSettings);
              songRequestEngine.configureContext({ spotifyAccessToken: '' });
              void StorageService.saveSettings(clearedSettings).catch(() => {});
            }
          }).catch(() => {});
        }

        // Initial honest permission check + first-launch permission setup gate
        const initialCameraNeeded = isCameraPermissionNeededForConfig({
          operatingMode: hydratedSettings.operatingMode,
          elements: sanitizedElements,
          activePreset: activePresetFromStorage,
        });
        const initialSnap = await checkAllPermissionsSnapshot(permissionAdapterRef.current, {
          cameraNeededInScene: initialCameraNeeded,
        });
        setPermissionSnapshot(initialSnap);
        if (shouldShowFirstLaunchPermissionSetup()) {
          setIsPermissionOnboardingOpen(true);
        }
      } catch (err) {
        console.error('Error loading data from IndexedDB:', err);
      } finally {
        setLoading(false);
      }
    }

    loadInitialData();
  }, []);

  // Keep Soundboard master volume and native background TTS/SFX runtime volumes synced with saved settings.
  useEffect(() => {
    if (loading) return;
    const sbVol = normalizeUnitVolume(settings.soundboardVolume, 0.85);
    soundboardEngine.setVolume(sbVol);
    if (isNativeAndroidPlatform) {
      void applyBackgroundRuntimeSettings({
        tts: ttsConfig,
        soundboardVolume: sbVol,
      }).catch(() => undefined);
    }
  }, [isNativeAndroidPlatform, loading, settings.soundboardVolume, ttsConfig]);

  // Synchronize theme tokens & native Capacitor StatusBar in real time across the application
  useEffect(() => {
    const appliedMeta = applyTheme(settings.theme || DEFAULT_APP_THEME);
    if (Capacitor.isNativePlatform()) {
      StatusBar.setStyle({
        style: appliedMeta.appearance === 'light' ? Style.Light : Style.Dark,
      }).catch(() => {});
      StatusBar.setBackgroundColor({ color: appliedMeta.bg }).catch(() => {});
    }
  }, [settings.theme]);

  useEffect(() => {
    const activeUrls = new Map(
      soundboardItems
        .filter((item) => item.audioUrl)
        .map((item) => [item.id, item.audioUrl as string]),
    );
    previousSoundboardUrls.current.forEach((url, id) => {
      if (activeUrls.get(id) !== url) {
        soundboardEngine.removeCustomFile(id);
        if (isBlobSchemeAudioUrl(url)) URL.revokeObjectURL(url);
      }
    });
    previousSoundboardUrls.current = activeUrls;
  }, [soundboardItems]);

  useEffect(() => () => {
    previousSoundboardUrls.current.forEach((url, id) => {
      soundboardEngine.removeCustomFile(id);
      if (isBlobSchemeAudioUrl(url)) URL.revokeObjectURL(url);
    });
    previousSoundboardUrls.current.clear();
  }, []);

  // Subscribe to Song Request Engine state
  useEffect(() => {
    return songRequestEngine.subscribe(setSrState);
  }, []);

  // Synchronize App-level music mute flag with SongRequestEngine changes (e.g. from StudioView)
  useEffect(() => {
    setMusicMuted(srState.muted);
  }, [srState.muted]);

  // Persist Song Request history sequentially only AFTER startup hydration succeeds
  useEffect(() => {
    if (!srHistorySyncReadyRef.current) return;
    void persistSongRequestHistoryIfReady({
      history: srState.history,
      syncReadyRef: srHistorySyncReadyRef,
      lastPersistedJsonRef: lastPersistedSrHistoryJsonRef,
      saveHistory: (history) => StorageService.saveSongRequestHistory(history),
      onError: (err) => {
        console.error('Failed to persist Song Request history:', err);
      },
    });
  }, [srState.history]);

  // Keep Song Request Engine context synchronized with app configuration and lazy authorized catalogs
  useEffect(() => {
    const isLiveConnected =
      tiktokStatus.state === 'connected_direct' || tiktokStatus.state === 'connected_euler';
    const verifiedRoomOwner =
      isLiveConnected && tiktokStatus.roomId && tiktokStatus.roomOwnerUserId
        ? {
            roomId: tiktokStatus.roomId,
            ownerUserId: tiktokStatus.roomOwnerUserId,
            verifiedByTransport: true as const,
          }
        : null;
    songRequestEngine.configureContext({
      operatingMode: settings.operatingMode,
      youtubeApiKey: settings.youtubeApiKey || '',
      spotifyAccessToken: settings.spotifyAccessToken || '',
      volumeUnit: normalizeUnitVolume(settings.audioVolume, 0.85),
      verifiedRoomOwner,
      connectedRoomId: tiktokStatus.roomId || null,
      modeBStreaming: modeBStatus.isStreaming,
      modeBAudioSource: settings.modeBAudioSource || 'mix',
      catalogContext: {
        backendUrl: import.meta.env.VITE_MUSIC_BACKEND_URL || '',
        jamendoClientId: import.meta.env.VITE_JAMENDO_CLIENT_ID || '',
        jamendoCommercialLicensed: import.meta.env.VITE_JAMENDO_COMMERCIAL_LICENSED === 'true',
        enableAudiusCatalog: true,
        enableWikimediaCatalog: true,
        enableOpenCcCatalog: true,
        enableLocalAuthorizedCatalog: true,
        verifyRemoteStreamAvailability: false,
        getLocalTracksMeta: () => StorageService.getLocalTracksMeta(),
        getStudioAudioAssetsMeta: async () => {
          const list = await StorageService.getStudioMediaAssetsIndex('audio');
          return list.map((asset) => ({
            id: asset.id,
            name: asset.name,
            mimeType: asset.mimeType,
            sizeBytes: asset.sizeBytes,
            createdAt: asset.addedAt,
          }));
        },
        loadStudioAssetBlob: async (assetId: string) => {
          const assets = await StorageService.getStudioMediaAssetsForPresetTransfer([assetId]);
          const match = assets.find((asset) => asset.id === assetId) || assets[0];
          return match?.blob
            ? { blob: match.blob, mimeType: match.mimeType, name: match.name }
            : null;
        },
        getSessionLocalFile: (trackId: string) => localFilesMapRef.current.get(trackId),
      },
    });
  }, [
    settings.operatingMode,
    settings.youtubeApiKey,
    settings.spotifyAccessToken,
    settings.audioVolume,
    settings.modeBAudioSource,
    tiktokStatus.state,
    tiktokStatus.username,
    tiktokStatus.roomId,
    tiktokStatus.roomOwnerUserId,
    modeBStatus.isStreaming,
  ]);

  // Synchronize manual audioEngine playback state and automatic track progression
  useEffect(() => {
    const unsub = audioEngine.subscribe((state) => {
      setAudioEngineState(state);
    });
    audioEngine.setOnEnded(() => {
      void handleNextTrackRef.current();
    });
    return () => {
      unsub();
      audioEngine.setOnEnded(null);
    };
  }, []);

  // Synchronize live Song Request & Lyrics widget state into native Mode B overlay compositor
  const [modeBLyricsLookup, setModeBLyricsLookup] = useState<{
    lookupKey: string;
    result: LyricsLookupResult | null;
    loading: boolean;
  }>({ lookupKey: '', result: null, loading: false });
  const lastModeBSrDetailRef = useRef<string>('');
  const lastModeBLyricsDetailRef = useRef<string>('');

  const modeBActiveForMediaSync =
    isModeBOperatingMode(settings.operatingMode) &&
    (modeBStatus.isStreaming ||
      ['connecting', 'live', 'host_wait', 'reshare_waiting', 'resharing'].includes(
        modeBStatus.status,
      )) &&
    isNativeStreamingAvailable();

  const visibleLyricsElementForModeB = studioElements.find(
    (el) => el.visible !== false && el.type === 'lyrics',
  );
  const modeBLyricsAutoFetchEnabled = visibleLyricsElementForModeB
    ? visibleLyricsElementForModeB.properties?.autoFetchLyrics !== false
    : false;
  const modeBActiveLyricsPlayback = modeBActiveForMediaSync && visibleLyricsElementForModeB
    ? resolveActiveLyricsPlaybackSource(srState, audioEngineState)
    : null;
  const modeBLyricsLookupKey = modeBActiveLyricsPlayback
    ? buildLyricsLookupKey({
        trackName: modeBActiveLyricsPlayback.title,
        artistName: modeBActiveLyricsPlayback.artist,
        albumName: modeBActiveLyricsPlayback.album,
        durationSec: modeBActiveLyricsPlayback.durationSec,
      })
    : '';

  useEffect(() => {
    if (!modeBActiveForMediaSync || !visibleLyricsElementForModeB || !modeBLyricsAutoFetchEnabled) {
      return;
    }
    if (!modeBActiveLyricsPlayback || !modeBLyricsLookupKey) {
      return;
    }
    const cached = getCachedLyricsLookup(modeBLyricsLookupKey);
    if (cached) {
      setModeBLyricsLookup((prev) =>
        prev.lookupKey === modeBLyricsLookupKey && !prev.loading && prev.result === cached
          ? prev
          : { lookupKey: modeBLyricsLookupKey, result: cached, loading: false },
      );
      return;
    }

    const controller = new AbortController();
    setModeBLyricsLookup({ lookupKey: modeBLyricsLookupKey, result: null, loading: true });
    void fetchLyricsFromLrclib(
      {
        trackName: modeBActiveLyricsPlayback.title,
        artistName: modeBActiveLyricsPlayback.artist,
        albumName: modeBActiveLyricsPlayback.album,
        durationSec: modeBActiveLyricsPlayback.durationSec,
      },
      { signal: controller.signal },
    ).then((result) => {
      if (controller.signal.aborted || result.status === 'aborted') return;
      setModeBLyricsLookup({ lookupKey: modeBLyricsLookupKey, result, loading: false });
    });

    return () => {
      controller.abort();
    };
  }, [
    modeBActiveForMediaSync,
    Boolean(visibleLyricsElementForModeB),
    modeBLyricsAutoFetchEnabled,
    modeBLyricsLookupKey,
  ]);

  useEffect(() => {
    if (!modeBActiveForMediaSync) {
      lastModeBSrDetailRef.current = '';
      lastModeBLyricsDetailRef.current = '';
      return;
    }

    const trunc = (val: unknown, max: number): string => {
      const s = typeof val === 'string' ? val.replace(/[\r\n]+/g, ' ').trim() : '';
      return s.length <= max ? s : s.slice(0, max - 1) + '…';
    };

    const srPayloadObj = {
      t: trunc(srState.currentTrack?.title, 72),
      a: trunc(srState.currentTrack?.artist, 48),
      p: trunc(srState.currentTrack?.platform, 20),
      r: trunc(srState.currentTrack?.requester, 32),
      s: trunc(srState.playbackStatus, 24),
      pl: srState.isPlaying === true,
      q: Array.isArray(srState.queue) ? srState.queue.length : 0,
      nt: trunc(srState.queue?.[0]?.title, 52),
      err: trunc(srState.lastError, 68),
    };
    const srDetailJson = JSON.stringify(srPayloadObj);
    if (srDetailJson !== lastModeBSrDetailRef.current && srDetailJson.length <= 450) {
      lastModeBSrDetailRef.current = srDetailJson;
      void pushModeBOverlayEvent({
        id: `sr_state_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        type: 'song_request',
        username: srPayloadObj.r || 'song_request',
        detail: srDetailJson,
        timestamp: Date.now(),
      });
    }

    if (visibleLyricsElementForModeB) {
      const props = (visibleLyricsElementForModeB.properties || {}) as Record<string, unknown>;
      const manualInput =
        typeof props.lyricsText === 'string'
          ? props.lyricsText
          : typeof props.currentLine === 'string'
            ? props.currentLine
            : '';
      const matchingLookup =
        modeBLyricsLookup.lookupKey === modeBLyricsLookupKey ? modeBLyricsLookup.result : null;
      const matchingLoading =
        modeBLyricsLookup.lookupKey === modeBLyricsLookupKey && modeBLyricsLookup.loading;
      const model = buildLyricsRenderModel({
        manualInput,
        autoFetchEnabled: props.autoFetchLyrics !== false,
        playback: modeBActiveLyricsPlayback,
        lookupResult: matchingLookup,
        isLoading: matchingLoading,
      });

      const lyricsPayloadObj = {
        tr: trunc(model.trackLabel, 64),
        st: trunc(model.statusLabel, 28),
        p1: trunc(model.primaryText, 120),
        p2: trunc(model.secondaryText, 90),
        sy: model.synced === true,
        lr: model.usesLrclibAttribution === true,
      };
      const lyricsDetailJson = JSON.stringify(lyricsPayloadObj);
      if (lyricsDetailJson !== lastModeBLyricsDetailRef.current && lyricsDetailJson.length <= 450) {
        lastModeBLyricsDetailRef.current = lyricsDetailJson;
        void pushModeBOverlayEvent({
          id: `lyrics_state_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          type: 'lyrics',
          username: 'lyrics',
          detail: lyricsDetailJson,
          timestamp: Date.now(),
        });
      }
    }
  }, [
    modeBActiveForMediaSync,
    srState,
    audioEngineState,
    visibleLyricsElementForModeB,
    modeBActiveLyricsPlayback,
    modeBLyricsLookupKey,
    modeBLyricsLookup,
  ]);

  const handleDismissAlert = useCallback(() => {
    setActiveFloatingAlert(null);
  }, []);

  // Subscribe to Stream Event Bus to display floating overlay alerts
  useEffect(() => {
    const mapStreamEventToAlertType = (eventType: string): AlertType => {
      switch (eventType) {
        case 'gift':
          return 'gift';
        case 'donation':
          return 'donation';
        case 'follow':
        case 'follower':
          return 'follow';
        case 'like':
          return 'like';
        case 'share':
          return 'share';
        case 'sub':
          return 'sub';
        case 'chat':
        case 'chat_event':
        case 'join':
        case 'viewer':
        case 'custom':
        default:
          return 'chat_event';
      }
    };

    const unsubscribe = streamEventBus.subscribe((streamEvent) => {
      // Forward only real (non-simulated) events to active native Mode B overlay compositor.
      if (!streamEvent.isSimulation && isModeBOperatingMode(settingsRef.current.operatingMode)) {
        forwardModeBOverlayEvent(streamEvent);
      }

      // Map stream event to floating alert banner using canonical `message` property
      const alert: AlertEvent = {
        id: streamEvent.id,
        type: mapStreamEventToAlertType(streamEvent.type),
        username: streamEvent.username,
        message: streamEvent.detail,
        amount: streamEvent.amount,
        currency: streamEvent.currency,
        timestamp: streamEvent.timestamp,
        formattedTime: new Date(streamEvent.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      };
      const nextHistory = appendAlertHistory(alertHistoryRef.current, alert);
      alertHistoryRef.current = nextHistory;
      setAlertHistory(nextHistory);
      void StorageService.saveAlertHistory(nextHistory).catch(() => {});
      setActiveFloatingAlert(alert);
    });

    return () => unsubscribe();
  }, []);

  // Prime TTS engine on first user gesture (Android WebView requires this)
  useEffect(() => {
    const primeTTS = () => {
      ttsService.prime();
      window.removeEventListener('pointerdown', primeTTS);
      window.removeEventListener('keydown', primeTTS);
    };
    window.addEventListener('pointerdown', primeTTS, { once: true });
    window.addEventListener('keydown', primeTTS, { once: true });
    return () => {
      window.removeEventListener('pointerdown', primeTTS);
      window.removeEventListener('keydown', primeTTS);
    };
  }, []);

  // Quick Slots keyboard shortcuts
  useEffect(() => {
    const handleQuickSlotKeyDown = (event: KeyboardEvent) => {
      if (event.repeat || event.isComposing) return;

      const target = event.target;
      if (
        target instanceof HTMLElement &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable ||
          target.closest(
            '[contenteditable="true"], button, a[href], [role="button"], [role="link"], [role="menuitem"], [role="tab"], [role="slider"], [role="dialog"], [aria-haspopup], [tabindex]:not([tabindex="-1"])'
          )
        )
      ) {
        return;
      }

      const slot = Number(event.key);
      if (!Number.isInteger(slot) || slot < 1 || slot > 4) return;

      const sbVolume = normalizeUnitVolume(settings.soundboardVolume, 0.85);
      void dispatchSoundboard(slot, soundboardItems, sbVolume).then((result) => {
        switch (result.status) {
          case 'played':
            return;
          case 'not_found':
            if (result.reason === 'slot_collision') return;
            return;
          case 'invalid_audio':
          case 'error':
            return;
        }
      });
    };

    window.addEventListener('keydown', handleQuickSlotKeyDown);
    return () => window.removeEventListener('keydown', handleQuickSlotKeyDown);
  }, [settings.soundboardVolume, soundboardItems]);

  // Android Native Hardware Back Button Handling (Capacitor)
  useEffect(() => {
    const backListenerPromise = CapApp.addListener('backButton', () => {
      // 1. If permission setup, confirmation modal, mode modal, or alert is open, dismiss it
      if (isPermissionOnboardingOpen) {
        markPermissionOnboardingCompleted({ skipped: true });
        setIsPermissionOnboardingOpen(false);
        return;
      }
      if (pendingConfirmModal) {
        setPendingConfirmModal(null);
        return;
      }
      if (isModeModalOpen) {
        setIsModeModalOpen(false);
        return;
      }
      if (activeFloatingAlert) {
        setActiveFloatingAlert(null);
        return;
      }
      // 2. Step back cleanly: legacy subview -> owner primary menu -> dashboard -> exit
      const step = resolveBackNavigationStep({ activeNav, legacySubview });
      if (step.action === 'clear_legacy_subview') {
        setLegacySubview(null);
        return;
      }
      if (step.action === 'navigate_dashboard') {
        setActiveNav('dashboard');
        setLegacySubview(null);
        return;
      }
      // 3. If on dashboard, exit app
      CapApp.exitApp();
    });

    return () => {
      backListenerPromise.then((handle) => handle.remove()).catch(() => {});
    };
  }, [isPermissionOnboardingOpen, pendingConfirmModal, isModeModalOpen, activeFloatingAlert, activeNav, legacySubview]);

  const activePreset = presets.find((p) => p.id === activePresetId) || presets[0] || null;
  const isModeBSelected = isModeBOperatingMode(settings.operatingMode);
  const isModeBMutationLocked =
    isModeBSelected &&
    (shouldLockModeBSceneMutations(modeBStatus) || isModeBSceneMutationLocked());

  // Mode Selection with safe Mode A <-> Mode B isolation and user confirmation
  const applyModeSwitch = async (targetMode: OperatingMode) => {
    getLiveCoordinator().clearPendingOperation();
    setIsStartGatePending(false);
    setPermissionGateNotice(null);
    const actionResult = await getModeBCoordinator().runExclusiveAction('Perpindahan Mode', async () => {
      const switchOutcome = await executeOperatingModeSwitch({
        currentMode: settingsRef.current.operatingMode,
        targetMode,
        companionRunning,
        modeASessionMode,
        isTikTokActive: tiktokLiveConnector.isActiveSession(),
        modeBStatus: modeBStatusRef.current,
        isNativeStreaming: isNativeStreamingAvailable(),
        stopModeASession: async () => {
          return stopModeASessionVerified();
        },
        verifyModeAStopped: async () => {
          if (tiktokLiveConnector.isActiveSession()) return false;
          if (!isNativeAndroidPlatform) return true;
          try {
            const st = await isCompanionRunning();
            const running = !!st?.isRunning;
            setCompanionRunning(running);
            if (running) {
              setModeASessionMode(
                tiktokLiveConnector.isActiveSession()
                  ? 'with_live_connector'
                  : 'without_live_connection',
              );
              return false;
            }
            return true;
          } catch {
            return false;
          }
        },
        hideHudIfNeeded: async () => {
          try {
            await hideFloatingHud();
          } catch (err) {
            console.warn('Gagal menyembunyikan Floating HUD saat berpindah ke Mode B:', err);
          }
        },
        stopModeBSession: async () => {
          const capturedRev = getModeBCoordinator().getRevision();
          const res = await stopModeBStream();
          getModeBCoordinator().commitPromiseSnapshotIfUnchanged(capturedRev, res);
          return res;
        },
        getModeBStatus: async () => {
          const capturedRev = getModeBCoordinator().getRevision();
          const res = await getModeBStreamStatus();
          getModeBCoordinator().commitPromiseSnapshotIfUnchanged(capturedRev, res);
          return res;
        },
      });

      if (!switchOutcome.switched) {
        setModeBNoticeBanner(
          switchOutcome.errorMessage ||
            'Perpindahan mode dibatalkan karena sesi aktif belum selesai dibersihkan.',
        );
        return;
      }

      const updated = { ...settingsRef.current, operatingMode: switchOutcome.nextMode };
      settingsRef.current = updated;
      setSettings(updated);
      setModeBNoticeBanner(null);
      await StorageService.saveSettings(updated);
    });

    if (!actionResult.acquired) {
      setModeBNoticeBanner(actionResult.reason);
    }
  };

  const handleSelectMode = async (mode: OperatingMode) => {
    if (modeBActionPendingRef.current) {
      setModeBNoticeBanner(
        'Operasi Mode B lain sedang berjalan. Tunggu hingga selesai sebelum berpindah mode.',
      );
      return;
    }

    const normalizedMode = normalizeOperatingMode(mode);
    const isCurrentModeA = isModeAOperatingMode(settingsRef.current.operatingMode);
    const isCurrentModeB = isModeBOperatingMode(settingsRef.current.operatingMode);
    const isTargetModeB = isModeBOperatingMode(normalizedMode);
    const isTargetModeA = isModeAOperatingMode(normalizedMode);

    if (
      isCurrentModeA &&
      isTargetModeB &&
      (companionRunning || modeASessionMode !== 'inactive' || tiktokLiveConnector.isActiveSession())
    ) {
      setPendingConfirmModal({
        title: 'Hentikan Sesi Mode A?',
        message:
          'Berpindah ke Mode B akan memutus konektor TikTok LIVE, menyembunyikan Floating HUD, dan menghentikan Companion Service yang sedang aktif. Lanjutkan?',
        confirmLabel: 'Hentikan Mode A & Pindah',
        tone: 'warn',
        onConfirm: () => applyModeSwitch(normalizedMode),
      });
      return;
    }

    if (isCurrentModeB && isTargetModeA && isModeBSessionActive(modeBStatusRef.current)) {
      setPendingConfirmModal({
        title: 'Hentikan Siaran RTMP Mode B?',
        message:
          'Berpindah ke Mode A saat encoder RTMP aktif akan menghentikan siaran LIVE Mode B terlebih dahulu. Lanjutkan?',
        confirmLabel: 'Hentikan Siaran & Pindah',
        tone: 'danger',
        onConfirm: () => applyModeSwitch(normalizedMode),
      });
      return;
    }

    await applyModeSwitch(normalizedMode);
  };

  const refreshPermissionSnapshotNow = useCallback(async () => {
    const currentPreset =
      presetsRef.current.find((p) => p.id === activePresetIdRef.current) ||
      presetsRef.current[0] ||
      null;
    const cameraNeededInScene = isCameraPermissionNeededForConfig({
      operatingMode: settingsRef.current.operatingMode,
      elements: studioElementsRef.current,
      activePreset: currentPreset,
    });
    const snap = await checkAllPermissionsSnapshot(permissionAdapterRef.current, {
      cameraNeededInScene,
    });
    setPermissionSnapshot(snap);
    return snap;
  }, []);

  const buildStartLiveParams = (
    kind: 'mode_a_with_connection' | 'mode_a_without_connection' | 'mode_b_stream',
  ) => {
    const currentSettings = settingsRef.current;
    const currentAcct = tiktokAccountRef.current;
    const currentPreset =
      presetsRef.current.find((p) => p.id === activePresetIdRef.current) ||
      presetsRef.current[0] ||
      null;
    const targetUsername = resolveTikTokTargetUsername(currentSettings, currentAcct);

    return {
      kind,
      settings: currentSettings,
      targetUsername,
      micMuted: deckMicMutedRef.current,
      elements: studioElementsRef.current,
      activePreset: currentPreset,
      resolveAssets: (ids: string[]) => StorageService.getStudioMediaAssetsByIds(ids),
      isModeAActive: () =>
        modeASessionModeRef.current !== 'inactive' || tiktokLiveConnector.isActiveSession(),
      onModeAStarted: async (payload: {
        mode: 'with_live_connector' | 'without_live_connection';
        companionRunning: boolean;
        hudVisible: boolean;
        connectTargetUsername?: string;
      }) => {
        setCompanionRunning(payload.companionRunning);
        modeASessionModeRef.current = payload.mode;
        setModeASessionMode(payload.mode);
        setIsHudVisible(payload.hudVisible);
        setPermissionGateNotice(null);

        if (payload.mode === 'with_live_connector' && payload.connectTargetUsername) {
          await tiktokLiveConnector.connect({
            username: payload.connectTargetUsername,
            connectionMethod:
              currentAcct.connectionMethod ?? currentSettings.tiktokConnectionMethod ?? 'direct',
            eulerApiKey: currentSettings.eulerStreamApiKey,
            eulerJwtKey: currentSettings.eulerStreamJwtKey,
            allowEulerFallback:
              currentAcct.fallbackEnabled ?? currentSettings.tiktokEulerFallbackEnabled ?? true,
          });
        } else if (
          payload.mode === 'without_live_connection' &&
          (tiktokLiveConnector.isActiveSession() || tiktokLiveConnector.isConnected())
        ) {
          await tiktokLiveConnector.disconnect();
        }
      },
      onModeARolledBack: (reason: string) => {
        setCompanionRunning(false);
        modeASessionModeRef.current = 'inactive';
        setModeASessionMode('inactive');
        setIsHudVisible(false);
        setPermissionGateNotice(reason);
      },
      onModeBStatusCommit: (snapshot: ModeBStreamSnapshot) => {
        getModeBCoordinator().commitNativeEvent(snapshot);
        if (snapshot.status === 'error' && snapshot.message) {
          setModeBNoticeBanner(snapshot.message);
        }
      },
      onModeBNotificationWarning: (warning: string | null) => {
        setModeBNotificationWarning(warning);
      },
      onHudVisibilityChange: (visible: boolean) => {
        setIsHudVisible(visible);
      },
      onNotice: (notice: { tone: 'info' | 'warn' | 'error' | 'success'; message: string }) => {
        if (notice.tone === 'error' || notice.tone === 'warn') {
          setPermissionGateNotice(notice.message);
        } else if (notice.tone === 'info') {
          setPermissionGateNotice(notice.message);
        } else {
          setPermissionGateNotice(null);
        }
        showInAppNotice({
          tone: notice.tone,
          title:
            notice.tone === 'error'
              ? 'Izin / Sesi LIVE'
              : notice.tone === 'warn'
              ? 'Perhatian Izin'
              : 'Status Izin LIVE',
          message: notice.message,
        });
      },
      onPermissionSnapshotUpdate: (snap: PermissionSnapshot) => {
        setPermissionSnapshot(snap);
      },
    };
  };

  // Mode B RTMP Actions (Single source of truth + Permission Gate + Automatic HUD)
  const handleStartModeBStream = async () => {
    if (getLiveCoordinator().isGatePending()) {
      const msg = getLiveCoordinator().getPendingOperation()
        ? 'Menunggu izin Overlay di Setelan Android sebelum melanjutkan Mode B.'
        : 'Permintaan mulai LIVE sedang diproses.';
      setPermissionGateNotice(msg);
      return;
    }

    const actionResult = await getModeBCoordinator().runExclusiveAction('Go Live Mode B', async () => {
      setModeBNoticeBanner(null);
      setPermissionGateNotice(null);
      setIsStartGatePending(true);
      try {
        const result = await getLiveCoordinator().attemptStartLive(
          buildStartLiveParams('mode_b_stream'),
        );
        if (result.status === 'started') {
          setPermissionGateNotice(null);
        }
      } finally {
        setIsStartGatePending(getLiveCoordinator().isGatePending());
      }
    });

    if (!actionResult.acquired) {
      setModeBNoticeBanner(actionResult.reason);
    }
  };

  const executeStopModeBStream = async () => {
    const actionResult = await getModeBCoordinator().runExclusiveAction('Stop LIVE Mode B', async () => {
      const stopRevision = getModeBCoordinator().getRevision();
      const cleanupResult = await getLiveCoordinator().stopModeBSessionWithHudCleanup({
        isModeAActive: () =>
          modeASessionModeRef.current !== 'inactive' || tiktokLiveConnector.isActiveSession(),
        onStopSnapshot: (stopSnapshot) => {
          getModeBCoordinator().commitPromiseSnapshotIfUnchanged(stopRevision, stopSnapshot);
        },
        getStatusFn: async () => {
          const pollRevision = getModeBCoordinator().getRevision();
          const snapshot = await getModeBStreamStatus();
          getModeBCoordinator().commitPromiseSnapshotIfUnchanged(pollRevision, snapshot);
          return snapshot;
        },
        onHudVisibilityChange: setIsHudVisible,
        onCompanionRunningChange: setCompanionRunning,
      });
      if (!cleanupResult.ready && cleanupResult.message) {
        setModeBNoticeBanner(cleanupResult.message);
      }
    });

    if (!actionResult.acquired) {
      setModeBNoticeBanner(actionResult.reason);
    }
  };

  const handleStopModeBStream = async () => {
    if (modeBActionPendingRef.current) {
      setModeBNoticeBanner(
        'Operasi Mode B lain sedang berjalan. Tunggu hingga selesai sebelum menghentikan siaran.',
      );
      return;
    }
    const isActiveLive =
      modeBStatusRef.current.isStreaming ||
      ['live', 'host_wait', 'connecting', 'starting', 'reshare_waiting', 'resharing'].includes(
        modeBStatusRef.current.status,
      );
    if (settingsRef.current.confirmBeforeEndLive && isActiveLive) {
      setPendingConfirmModal({
        title: 'Akhiri Siaran RTMP Mode B?',
        message:
          'Siaran RTMP yang sedang aktif akan dihentikan dan koneksi ke server streaming akan diputus.',
        confirmLabel: 'Ya, Akhiri Siaran',
        tone: 'danger',
        onConfirm: executeStopModeBStream,
      });
      return;
    }
    await executeStopModeBStream();
  };

  const handleRequestModeBReshare = async () => {
    const actionResult = await getModeBCoordinator().runExclusiveAction('Bagikan Layar Lagi', async () => {
      const capturedRevision = getModeBCoordinator().getRevision();
      const result = await requestModeBScreenReshare();
      getModeBCoordinator().commitPromiseSnapshotIfUnchanged(capturedRevision, result);
    });

    if (!actionResult.acquired) {
      setModeBNoticeBanner(actionResult.reason);
    }
  };

  const handleToggleModeBHostWait = async () => {
    const actionResult = await getModeBCoordinator().runExclusiveAction('Layar Tunggu Host', async () => {
      const capturedRevision = getModeBCoordinator().getRevision();
      const nextEnabled = modeBStatusRef.current.status !== 'host_wait';
      const result = await setModeBHostWait(nextEnabled);
      getModeBCoordinator().commitPromiseSnapshotIfUnchanged(capturedRevision, result);
    });

    if (!actionResult.acquired) {
      setModeBNoticeBanner(actionResult.reason);
    }
  };

  const handleApplyLiveSceneToModeB = async (
    elementsOverride?: StudioElement[],
    presetOverride?: StudioPreset | null,
  ): Promise<{ success: boolean; message: string }> => {
    const actionResult = await getModeBCoordinator().runExclusiveAction('Terapkan Perubahan ke LIVE', async () => {
      const targetPreset = presetOverride ?? activePreset;
      const result = await applyLiveSceneChangeToModeB({
        elements: elementsOverride ?? studioElements,
        targetPreset,
        activePreset,
        modeBStatus: modeBStatusRef.current,
        resolveAssets: (ids) => StorageService.getStudioMediaAssetsByIds(ids),
      });
      const msg =
        result.message ||
        (result.applied
          ? 'Perubahan scene berhasil diterapkan ke siaran LIVE.'
          : 'Scene siap.');
      setModeBNoticeBanner(msg);
      return { success: result.allowed && result.applied, message: msg };
    });

    if (!actionResult.acquired) {
      setModeBNoticeBanner(actionResult.reason);
      return { success: false, message: actionResult.reason };
    }
    return actionResult.value;
  };

  const handleUpdatePresetModeBSettings = async (
    presetId: string,
    patch: Pick<
      Partial<StudioPreset>,
      'backgroundUri' | 'screensaver' | 'transitionIn' | 'transitionOut'
    >,
  ) => {
    // Background / screensaver / transisi adalah perubahan struktur scene. Jalur ini
    // sebelumnya melewati guard Mode B sehingga preset aktif bisa diubah saat RTMP LIVE.
    if (!(await guardModeBStructuralPresetAction())) return;
    await flushStudioPersistence();
    const updatedPresets = presetsRef.current.map((p) =>
      p.id === presetId ? normalizeStudioPreset({ ...p, ...patch }) : p,
    );
    commitPresetsState(updatedPresets);
    await StorageService.savePresets(updatedPresets);
  };

  const guardModeBStructuralPresetAction = async (): Promise<boolean> => {
    if (!isModeBOperatingMode(settingsRef.current.operatingMode)) return true;
    const allowed = await canChangeActivePresetDuringModeB();
    if (!allowed) {
      setModeBNoticeBanner(
        'Saat Mode B aktif atau sibuk, pembuatan/penghapusan/perubahan struktur preset diblokir. Hentikan siaran terlebih dahulu atau pilih preset statis yang kompatibel saat LIVE.',
      );
      return false;
    }
    return true;
  };

  const handleUpdateActivePresetMetadata = async (patch: Partial<StudioPreset>) => {
    if (!(await guardModeBStructuralPresetAction())) return;
    await flushStudioPersistence();
    const latestElements = ensureUniqueElementIds(studioElementsRef.current);
    const currentActiveId = activePresetIdRef.current;
    const updated = presetsRef.current.map((preset) =>
      preset.id === currentActiveId
        ? normalizeStudioPreset({
            ...preset,
            ...patch,
            elements: latestElements,
          })
        : preset,
    );
    commitPresetsState(updated);
    await StorageService.savePresets(updated);
  };

  // Canvas Orientation
  const handleOrientationChange = async (orientation: CanvasOrientation) => {
    if (isModeBMutationLocked) {
      setModeBNoticeBanner(
        'Orientasi kanvas tidak dapat diubah saat siaran Mode B aktif. Hentikan siaran terlebih dahulu.',
      );
      return;
    }
    await flushStudioPersistence();
    const updated = { ...settingsRef.current, canvasOrientation: orientation };
    const currentActiveId = activePresetIdRef.current;
    const updatedPresets = presetsRef.current.map((preset) =>
      preset.id === currentActiveId
        ? normalizeStudioPreset({
            ...preset,
            canvasOrientation: orientation,
            category: (orientation === '9:16' ? 'hp_screen' : orientation === '16:9' ? 'landscape' : 'portrait') as StudioPreset['category'],
            canvas: undefined,
          })
        : preset,
    );
    settingsRef.current = updated;
    setSettings(updated);
    commitPresetsState(updatedPresets);
    await Promise.all([
      StorageService.saveSettings(updated),
      StorageService.savePresets(updatedPresets),
    ]);
  };

  // Studio Elements Handlers (synchronous refs prevent rapid-update stale closures)
  const handleUpdateStudioElements = (newElements: StudioElement[]) => {
    if (isModeBMutationLocked && modeBStatusRef.current.status !== 'live') {
      setModeBNoticeBanner(
        'Kanvas Studio dikunci sementara selama Mode B memulai/mengakhiri atau berbagi layar.',
      );
      return;
    }
    const nextSnapshot = applyElementsMutationToPresetState({
      presets: presetsRef.current,
      activePresetId: activePresetIdRef.current,
      newElements,
    });
    commitStudioElementsState(nextSnapshot.elements);
    commitPresetsState(nextSnapshot.presets);
    studioPersistenceControllerRef.current?.schedule(nextSnapshot, STUDIO_PERSISTENCE_DEBOUNCE_MS);
  };

  const handleAddSingleElementToStudio = async (newElement: StudioElement) => {
    const currentElements = studioElementsRef.current;
    const uniqueId =
      newElement.id && !currentElements.some((e) => e.id === newElement.id)
        ? newElement.id
        : `elem_${newElement.type}_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    const updated = [...currentElements, { ...newElement, id: uniqueId }];
    handleUpdateStudioElements(updated);
    await flushStudioPersistence();
  };

  const handleInstallMarketplaceElements = async (elementsPayload: StudioElement[]) => {
    const currentElements = studioElementsRef.current;
    const existingIds = new Set(currentElements.map((e) => e.id));
    const freshElements = elementsPayload.map((elem, index) => {
      let id = `elem_${elem.type}_${Date.now()}_${index}_${Math.random().toString(36).substring(2, 7)}`;
      while (existingIds.has(id)) {
        id = `elem_${elem.type}_${Date.now()}_${index}_${Math.random().toString(36).substring(2, 8)}`;
      }
      existingIds.add(id);
      return { ...elem, id };
    });
    const updated = [...currentElements, ...freshElements];
    handleUpdateStudioElements(updated);
    await flushStudioPersistence();
  };

  // Save active preset directly via flush/saveNow without duplicating or changing activePresetId
  const handleSaveActivePreset = async (): Promise<{ success: boolean; message: string }> => {
    if (isModeBMutationLocked && modeBStatusRef.current.status !== 'live') {
      const msg =
        'Kanvas Studio dikunci sementara selama Mode B memulai/mengakhiri atau berbagi layar.';
      setModeBNoticeBanner(msg);
      return { success: false, message: msg };
    }
    const syncedSnapshot = applyElementsMutationToPresetState({
      presets: presetsRef.current,
      activePresetId: activePresetIdRef.current,
      newElements: studioElementsRef.current,
    });
    commitStudioElementsState(syncedSnapshot.elements);
    commitPresetsState(syncedSnapshot.presets);
    const result = studioPersistenceControllerRef.current
      ? await studioPersistenceControllerRef.current.saveNow(syncedSnapshot)
      : { success: true };
    if (!result.success) {
      const msg = result.errorMessage || 'Gagal menyimpan perubahan ke preset aktif.';
      setModeBNoticeBanner(msg);
      return { success: false, message: msg };
    }
    return { success: true, message: 'Perubahan preset aktif tersimpan.' };
  };

  // Save As Copy: creates a new isolated preset copy preserving elements, Group/Supergroup, and Mode B metadata
  const handleSaveCanvasAsPreset = async (): Promise<boolean> => {
    if (!(await guardModeBStructuralPresetAction())) return false;
    const flushResult = await flushStudioPersistence();
    if (!flushResult.success) {
      setModeBNoticeBanner(
        flushResult.errorMessage || 'Gagal menyimpan perubahan terakhir sebelum membuat salinan preset.',
      );
      return false;
    }

    const currentPresets = presetsRef.current;
    const currentActiveId = activePresetIdRef.current;
    const currentElements = studioElementsRef.current;
    const currentOrientation = settingsRef.current.canvasOrientation;
    const sourcePreset =
      currentPresets.find((p) => p.id === currentActiveId) || currentPresets[0] || null;

    const newPreset = clonePresetWithRemappedIds({
      sourcePreset,
      currentElements,
      existingPresets: currentPresets,
      canvasOrientation: currentOrientation,
    });

    const updated = [newPreset, ...currentPresets];
    const updatedSettings = {
      ...settingsRef.current,
      canvasOrientation: newPreset.canvasOrientation,
    };

    try {
      await StorageService.savePresetActivationAtomically({
        presets: updated,
        activePresetId: newPreset.id,
        studioElements: newPreset.elements,
        settings: updatedSettings,
      });
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'Gagal menyimpan salinan preset secara atomik.';
      setModeBNoticeBanner(message);
      return false;
    }

    commitPresetsState(updated);
    commitActivePresetIdState(newPreset.id);
    commitStudioElementsState(newPreset.elements);
    settingsRef.current = updatedSettings;
    setSettings(updatedSettings);
    studioPersistenceControllerRef.current?.resetSavedState();
    return true;
  };

  // Preset Handlers
  const handleSelectPreset = async (presetId: string) => {
    await flushStudioPersistence();
    const currentPresets = presetsRef.current;
    const target = currentPresets.find((p) => p.id === presetId);
    if (!target || presetId === activePresetIdRef.current) return;
    const currentActivePreset =
      currentPresets.find((p) => p.id === activePresetIdRef.current) || currentPresets[0] || null;

    if (isModeBOperatingMode(settingsRef.current.operatingMode)) {
      const actionResult = await getModeBCoordinator().runExclusiveAction('Mengganti Preset Mode B', async () => {
        const liveCheck = await applyLiveSceneChangeToModeB({
          elements: target.elements,
          targetPreset: target,
          activePreset: currentActivePreset,
          modeBStatus: modeBStatusRef.current,
          resolveAssets: (ids) => StorageService.getStudioMediaAssetsByIds(ids),
        });
        if (!liveCheck.allowed) {
          if (liveCheck.message) setModeBNoticeBanner(liveCheck.message);
          return;
        }
        if (liveCheck.applied && liveCheck.message) {
          setModeBNoticeBanner(liveCheck.message);
        }

        const sanitizedElements = ensureUniqueElementIds(target.elements);
        const updatedSettings = {
          ...settingsRef.current,
          canvasOrientation: target.canvasOrientation,
        };
        await StorageService.savePresetActivationAtomically({
          presets: presetsRef.current,
          activePresetId: presetId,
          studioElements: sanitizedElements,
          settings: updatedSettings,
        });
        commitActivePresetIdState(presetId);
        commitStudioElementsState(sanitizedElements);
        settingsRef.current = updatedSettings;
        setSettings(updatedSettings);
        studioPersistenceControllerRef.current?.resetSavedState();
      });

      if (!actionResult.acquired) {
        setModeBNoticeBanner(actionResult.reason);
      }
      return;
    }

    const sanitizedElements = ensureUniqueElementIds(target.elements);
    const updatedSettings = {
      ...settingsRef.current,
      canvasOrientation: target.canvasOrientation,
    };
    await StorageService.savePresetActivationAtomically({
      presets: presetsRef.current,
      activePresetId: presetId,
      studioElements: sanitizedElements,
      settings: updatedSettings,
    });
    commitActivePresetIdState(presetId);
    commitStudioElementsState(sanitizedElements);
    settingsRef.current = updatedSettings;
    setSettings(updatedSettings);
    studioPersistenceControllerRef.current?.resetSavedState();
  };

  const handleCreatePreset = async (presetData: Omit<StudioPreset, 'id' | 'createdAt'>): Promise<boolean> => {
    if (!(await guardModeBStructuralPresetAction())) return false;
    const flushResult = await flushStudioPersistence();
    if (!flushResult.success) {
      throw new Error(
        flushResult.errorMessage || 'Gagal menyimpan perubahan aktif sebelum membuat preset baru.',
      );
    }
    const currentPresets = presetsRef.current;
    const newPreset: StudioPreset = normalizeStudioPreset({
      ...presetData,
      id: createUniquePresetId(currentPresets, 'preset'),
      elements: ensureUniqueElementIds(presetData.elements),
      createdAt: Date.now(),
    });
    const updated = [newPreset, ...currentPresets];
    const updatedSettings = {
      ...settingsRef.current,
      canvasOrientation: newPreset.canvasOrientation,
    };
    await StorageService.savePresetActivationAtomically({
      presets: updated,
      activePresetId: newPreset.id,
      studioElements: newPreset.elements,
      settings: updatedSettings,
    });
    commitPresetsState(updated);
    commitActivePresetIdState(newPreset.id);
    commitStudioElementsState(newPreset.elements);
    settingsRef.current = updatedSettings;
    setSettings(updatedSettings);
    studioPersistenceControllerRef.current?.resetSavedState();
    return true;
  };

  const handleDuplicatePreset = async (presetId: string) => {
    if (!(await guardModeBStructuralPresetAction())) return;
    await flushStudioPersistence();
    const currentPresets = presetsRef.current;
    const source = currentPresets.find((p) => p.id === presetId);
    if (!source) return;
    const duplicated = clonePresetWithRemappedIds({
      sourcePreset: source,
      currentElements: source.elements,
      existingPresets: currentPresets,
      canvasOrientation: source.canvasOrientation,
    });
    const updated = [...currentPresets, duplicated];
    commitPresetsState(updated);
    await StorageService.savePresets(updated);
  };

  const handleDeletePreset = async (presetId: string) => {
    if (presetsRef.current.length <= 1) return;
    if (!(await guardModeBStructuralPresetAction())) return;
    await flushStudioPersistence();
    const updated = presetsRef.current.filter((p) => p.id !== presetId);
    if (updated.length === 0) return;
    if (activePresetIdRef.current === presetId) {
      const nextPreset = updated[0];
      const sanitizedElements = ensureUniqueElementIds(nextPreset.elements);
      const updatedSettings = {
        ...settingsRef.current,
        canvasOrientation: nextPreset.canvasOrientation,
      };
      await StorageService.savePresetActivationAtomically({
        presets: updated,
        activePresetId: nextPreset.id,
        studioElements: sanitizedElements,
        settings: updatedSettings,
      });
      commitPresetsState(updated);
      commitActivePresetIdState(nextPreset.id);
      commitStudioElementsState(sanitizedElements);
      settingsRef.current = updatedSettings;
      setSettings(updatedSettings);
      studioPersistenceControllerRef.current?.resetSavedState();
    } else {
      commitPresetsState(updated);
      await StorageService.savePresets(updated);
    }
  };

  const handleRenamePreset = async (presetId: string, newName: string) => {
    await flushStudioPersistence();
    const updated = presetsRef.current.map((p) =>
      p.id === presetId ? normalizeStudioPreset({ ...p, name: newName }) : p,
    );
    commitPresetsState(updated);
    await StorageService.savePresets(updated);
  };

  const handleToggleFavoritePreset = async (presetId: string) => {
    await flushStudioPersistence();
    const updated = presetsRef.current.map((p) =>
      p.id === presetId ? normalizeStudioPreset({ ...p, isFavorite: !p.isFavorite }) : p,
    );
    commitPresetsState(updated);
    await StorageService.savePresets(updated);
  };

  // TTS & Integrations Handlers
  const handleUpdateTTSConfig = async (newConfig: TTSConfig) => {
    ttsConfigRef.current = newConfig;
    setTTSConfig(newConfig);
    ttsService.updateConfig(newConfig);
    await StorageService.saveTTSConfig(newConfig);
  };

  const handleUpdateIntegrations = async (newIntegrations: IntegrationProvider[]) => {
    setIntegrations(newIntegrations);
    await StorageService.saveIntegrations(newIntegrations);
  };

  // Sinkronisasi status konektor TikTok LIVE yang sebenarnya (tanpa status palsu).
  useEffect(() => {
    const unsubscribe = tiktokLiveConnector.subscribe((nextStatus) => {
      setTiktokStatus(nextStatus);
      const trulyConnected =
        nextStatus.state === 'connected_direct' || nextStatus.state === 'connected_euler';
      songRequestEngine.handleLiveTransportStatus({
        state: nextStatus.state,
        roomStatus: nextStatus.roomStatus,
        errorCode: nextStatus.errorCode,
        diagnosticStage: nextStatus.diagnostics?.diagnosticStage,
        roomId: nextStatus.roomId,
        username: nextStatus.username,
        timestampMs: nextStatus.updatedAt || Date.now(),
      });
      setIntegrations((prev) => {
        let changed = false;
        const next = prev.map((item) => {
          if (item.id !== 'tiktok') return item;
          const desiredStatus = trulyConnected ? 'ACTIVE' : 'NOT_CONNECTED';
          const configuredTarget = resolveTikTokTargetUsername(
            settingsRef.current,
            tiktokAccountRef.current
          );
          const linkedLabel = tiktokAccountRef.current.isLinked
            ? tiktokAccountRef.current.username ||
              tiktokAccountRef.current.displayName ||
              tiktokAccountRef.current.openId
            : undefined;
          const desiredUser = nextStatus.username || configuredTarget || linkedLabel;
          if (item.status !== desiredStatus || item.connectedUser !== desiredUser) {
            changed = true;
            return {
              ...item,
              status: desiredStatus as IntegrationProvider['status'],
              connectedUser: desiredUser,
            };
          }
          return item;
        });
        return changed ? next : prev;
      });
    });

    if (Capacitor.getPlatform() === 'android') {
      void tiktokLiveConnector.syncFromNative();
    }

    return () => unsubscribe();
  }, []);

  // Proses callback OAuth PKCE TikTok (deep link Android atau postMessage popup Web).
  const processTikTokOAuthCallback = useCallback(async (callbackUrl: string) => {
    setTiktokAccount((prev) => ({
      ...prev,
      accountLinkStatus: 'linking',
      linkErrorMessage: undefined,
    }));

    const result = await handleTikTokAuthCallbackUrl(callbackUrl);
    const current = tiktokAccountRef.current;

    if (result.success) {
      const nextAccount = await StorageService.saveTikTokAccount(
        applyVerifiedProfileToAccountState(current, result.profile)
      );
      setTiktokAccount(nextAccount);

      const nextSettings: AppSettings = {
        ...settingsRef.current,
        tiktokUsername: resolveTikTokTargetUsername(settingsRef.current, nextAccount),
      };
      settingsRef.current = nextSettings;
      setSettings(nextSettings);
      await writeSettingsToStorage(nextSettings);
      return;
    }

    const failedAccount = await StorageService.saveTikTokAccount({
      ...current,
      isLinked: false,
      openId: undefined,
      username: undefined,
      displayName: undefined,
      avatarUrl: undefined,
      grantedScopes: undefined,
      accountLinkStatus: 'failed',
      linkErrorMessage: result.message,
    });
    setTiktokAccount(failedAccount);
  }, []);

  const processSpotifyOAuthCallback = useCallback(async (callbackUrl: string) => {
    const result = await completeSpotifyPkceCallback({ callbackUrl });

    if (!result.success) {
      showInAppNotice({
        tone: 'warn',
        title: 'Otorisasi Spotify Gagal',
        message: result.message,
      });
      return;
    }

    const updatedSettings: AppSettings = {
      ...settingsRef.current,
      spotifyAccessToken: result.accessToken,
      ...(result.refreshToken ? { spotifyRefreshToken: result.refreshToken } : {}),
      spotifyTokenExpiry: result.expiresAtMs,
    };
    settingsRef.current = updatedSettings;
    setSettings(updatedSettings);
    songRequestEngine.configureContext({
      spotifyAccessToken: result.accessToken,
    });
    await StorageService.saveSettings(updatedSettings);
    showInAppNotice({
      tone: 'success',
      title: 'Spotify Terhubung (PKCE)',
      message: 'Access token dan sesi PKCE Spotify berhasil disimpan.',
    });
  }, []);

  useEffect(() => {
    let disposed = false;
    const isSpotifyCallbackUrl = (url: string) => {
      try {
        const base = typeof window !== 'undefined' ? window.location.origin : 'https://localhost';
        const parsed = new URL(url, base);
        const rawHash = parsed.hash.startsWith('#') ? parsed.hash.slice(1) : parsed.hash;
        const hashParams = new URLSearchParams(rawHash);
        const state = parsed.searchParams.get('state') || hashParams.get('state') || '';
        return state.startsWith('sp_');
      } catch {
        return url.includes('state=sp_');
      }
    };

    const urlListenerPromise = CapApp.addListener('appUrlOpen', ({ url }) => {
      if (disposed || !url) return;
      if (isSpotifyCallbackUrl(url)) {
        void processSpotifyOAuthCallback(url);
        return;
      }
      if (url.includes('state=') && (url.includes('code=') || url.includes('error='))) {
        void processTikTokOAuthCallback(url);
      }
    });

    const handleWindowMessage = (event: MessageEvent) => {
      if (disposed) return;
      const isAllowedOrigin =
        event.origin === window.location.origin ||
        event.origin.endsWith('.run.app') ||
        event.origin.startsWith('http://localhost');
      if (!isAllowedOrigin) return;
      const payload = event.data as { type?: string; url?: string } | null;
      if (payload?.type === 'SPOTIFY_OAUTH_CALLBACK' && typeof payload.url === 'string') {
        void processSpotifyOAuthCallback(payload.url);
      } else if (payload?.type === 'TIKTOK_OAUTH_CALLBACK' && typeof payload.url === 'string') {
        void processTikTokOAuthCallback(payload.url);
      }
    };
    window.addEventListener('message', handleWindowMessage);

    if (typeof window !== 'undefined') {
      const currentHref = window.location.href;
      if (isSpotifyCallbackUrl(currentHref)) {
        void processSpotifyOAuthCallback(currentHref).finally(() => {
          try {
            window.history.replaceState(null, '', '/');
          } catch {
            // ignore history API errors
          }
        });
      } else if (
        window.location.search.includes('state=') &&
        (window.location.search.includes('code=') || window.location.search.includes('error='))
      ) {
        void processTikTokOAuthCallback(currentHref).finally(() => {
          try {
            window.history.replaceState(null, '', '/');
          } catch {
            // ignore history API errors
          }
        });
      }
    }

    return () => {
      disposed = true;
      void urlListenerPromise.then((handle) => handle.remove()).catch(() => {});
      window.removeEventListener('message', handleWindowMessage);
    };
  }, [processSpotifyOAuthCallback, processTikTokOAuthCallback]);

  const handleLoginTikTok = async () => {
    setTiktokAccount((prev) => ({
      ...prev,
      accountLinkStatus: 'linking',
      linkErrorMessage: undefined,
    }));

    const startRes = await startTikTokOAuthLogin();
    if (!startRes.started) {
      const failedAccount = await StorageService.saveTikTokAccount({
        ...tiktokAccountRef.current,
        isLinked: false,
        accountLinkStatus: 'failed',
        linkErrorMessage: startRes.message,
      });
      setTiktokAccount(failedAccount);
    }
  };

  const handleSaveTikTokTargetUsername = async (rawUsername: string) => {
    const trimmed = (rawUsername || '').trim();
    const normalized = trimmed === '' ? '' : normalizeTikTokTargetUsername(trimmed);
    if (normalized !== '' && !isValidTikTokTargetUsername(normalized)) {
      return;
    }

    const nextSettings: AppSettings = {
      ...settingsRef.current,
      tiktokUsername: normalized,
    };
    settingsRef.current = nextSettings;
    setSettings(nextSettings);
    await writeSettingsToStorage(nextSettings);

    const resolvedPreview = resolveTikTokTargetUsername(nextSettings, tiktokAccountRef.current);
    setIntegrations((prev) =>
      prev.map((item) =>
        item.id === 'tiktok'
          ? {
              ...item,
              connectedUser: tiktokLiveConnector.isConnected()
                ? tiktokLiveConnector.getStatus().username || resolvedPreview || undefined
                : resolvedPreview || undefined,
            }
          : item
      )
    );
  };

  const handleUnlinkTikTok = async () => {
    await tiktokLiveConnector.disconnect();
    const cleared = await StorageService.clearTikTokAccount();
    tiktokAccountRef.current = cleared;
    setTiktokAccount(cleared);

    const persistedSettings = await StorageService.getSettings();
    settingsRef.current = persistedSettings;
    setSettings(persistedSettings);

    const remainingTarget = resolveTikTokTargetUsername(persistedSettings, cleared);
    setIntegrations((prev) =>
      prev.map((item) =>
        item.id === 'tiktok'
          ? {
              ...item,
              status: 'NOT_CONNECTED',
              connectedUser: remainingTarget || undefined,
            }
          : item
      )
    );
  };

  const handleUpdateTikTokConnectionPrefs = async (prefs: {
    connectionMethod: TikTokConnectionMethod;
    fallbackEnabled: boolean;
    eulerApiKey?: string;
    clearEulerApiKey?: boolean;
    eulerJwtKey?: string;
    clearEulerJwtKey?: boolean;
  }) => {
    const savedAccount = await StorageService.saveTikTokAccount({
      ...tiktokAccountRef.current,
      connectionMethod: prefs.connectionMethod,
      fallbackEnabled: prefs.fallbackEnabled,
    });
    setTiktokAccount(savedAccount);

    const credentialUpdates: Partial<AppSettings> = {};
    if (prefs.clearEulerApiKey) {
      credentialUpdates.eulerStreamApiKey = '';
    } else if (prefs.eulerApiKey !== undefined) {
      const trimmedApiKey = prefs.eulerApiKey.trim();
      credentialUpdates.eulerStreamApiKey = trimmedApiKey;
      if (trimmedApiKey) {
        // Exactly one Euler credential may be active at a time.
        credentialUpdates.eulerStreamJwtKey = '';
      }
    }

    if (prefs.clearEulerJwtKey) {
      credentialUpdates.eulerStreamJwtKey = '';
    } else if (prefs.eulerJwtKey !== undefined) {
      const trimmedJwtKey = prefs.eulerJwtKey.trim();
      credentialUpdates.eulerStreamJwtKey = trimmedJwtKey;
      if (trimmedJwtKey) {
        // Exactly one Euler credential may be active at a time.
        credentialUpdates.eulerStreamApiKey = '';
      }
    }

    const nextSettings: AppSettings = {
      ...settingsRef.current,
      tiktokConnectionMethod: prefs.connectionMethod,
      tiktokEulerFallbackEnabled: prefs.fallbackEnabled,
      ...credentialUpdates,
    };
    settingsRef.current = nextSettings;
    setSettings(nextSettings);
    await writeSettingsToStorage(nextSettings);

    const activeStatus = tiktokLiveConnector.getStatus();
    if (
      (prefs.clearEulerApiKey || prefs.clearEulerJwtKey) &&
      (tiktokLiveConnector.isActiveSession() || activeStatus.state === 'waiting_for_live') &&
      (prefs.connectionMethod === 'euler' ||
        activeStatus.connectionMethod === 'euler' ||
        activeStatus.transport === 'euler')
    ) {
      await tiktokLiveConnector.disconnect();
    }
  };

  const handleConnectTikTok = async (
    username: string,
    eulerApiKey?: string,
    allowEulerFallback?: boolean,
    connectionMethod?: TikTokConnectionMethod,
    eulerJwtKey?: string
  ) => {
    const normalized = normalizeTikTokTargetUsername(username);
    if (!isValidTikTokTargetUsername(normalized)) {
      return;
    }

    const useCallerCredentials = eulerApiKey !== undefined || eulerJwtKey !== undefined;
    await tiktokLiveConnector.connect({
      username: normalized,
      eulerApiKey: useCallerCredentials ? eulerApiKey : settingsRef.current.eulerStreamApiKey,
      eulerJwtKey: useCallerCredentials ? eulerJwtKey : settingsRef.current.eulerStreamJwtKey,
      allowEulerFallback:
        allowEulerFallback ??
        tiktokAccountRef.current.fallbackEnabled ??
        settingsRef.current.tiktokEulerFallbackEnabled ??
        true,
      connectionMethod:
        connectionMethod ??
        tiktokAccountRef.current.connectionMethod ??
        settingsRef.current.tiktokConnectionMethod ??
        'direct',
    });
  };

  const handleDisconnectTikTok = async () => {
    await tiktokLiveConnector.disconnect();
  };

  const handleOpenTikTokConnection = () => {
    setOpenTikTokSettingsNonce((n) => n + 1);
    handleNavigate('integrations');
  };

  const mapSrItemToUnifiedQueueItem = (
    item: SongRequestItem,
    status: 'playing' | 'approved'
  ): UnifiedQueueItem => ({
    id: item.id,
    title: item.title,
    artist: item.artist,
    source:
      item.sourceType === 'youtube_metadata'
        ? 'youtube'
        : item.sourceType === 'spotify_metadata'
        ? 'spotify'
        : 'viewer_request',
    externalUrl: item.externalUrl,
    thumbnailUrl: item.thumbnailUrl,
    duration: item.durationSec,
    requesterName: item.requester,
    platform:
      item.platform || (item.provider === 'youtube_music' ? 'YouTube Music' : 'TikTok'),
    addedAt: item.requestedAt,
    status,
    notes: item.notes,
  });

  const srActiveIds = new Set<string>([
    ...(srState.currentTrack ? [srState.currentTrack.id] : []),
    ...srState.queue.map((item) => item.id),
  ]);

  const combinedUnifiedQueue: UnifiedQueueItem[] = [
    ...(srState.currentTrack
      ? [mapSrItemToUnifiedQueueItem(srState.currentTrack, 'playing')]
      : []),
    ...srState.queue.map((item) => mapSrItemToUnifiedQueueItem(item, 'approved')),
    ...unifiedQueue.filter((item) => !srActiveIds.has(item.id)),
  ];

  const effectiveNowPlayingSong: SongRequest | null = srState.currentTrack
    ? {
        id: srState.currentTrack.id,
        title: srState.currentTrack.title,
        artist: srState.currentTrack.artist,
        duration: srState.durationSec || srState.currentTrack.durationSec,
        requesterName: srState.currentTrack.requester,
        platform:
          srState.currentTrack.platform ||
          (srState.currentTrack.provider === 'youtube_music' ? 'YouTube Music' : 'TikTok'),
        status: srState.isPlaying ? 'playing' : 'queued',
        requestedAt: srState.currentTrack.requestedAt,
        source:
          srState.currentTrack.sourceType === 'youtube_metadata'
            ? 'youtube'
            : srState.currentTrack.sourceType === 'spotify_metadata'
            ? 'spotify'
            : 'viewer_request',
        externalUrl: srState.currentTrack.externalUrl,
        thumbnailUrl: srState.currentTrack.thumbnailUrl,
      }
    : audioEngineState.currentTrackId
    ? {
        id: audioEngineState.currentTrackId,
        title: audioEngineState.title,
        artist: audioEngineState.artist,
        duration: Math.round(audioEngineState.duration || 0),
        requesterName: nowPlayingSong?.requesterName || 'Streamer',
        platform: nowPlayingSong?.platform || 'Local',
        status: audioEngineState.isPlaying ? 'playing' : 'queued',
        requestedAt: nowPlayingSong?.requestedAt || Date.now(),
      }
    : nowPlayingSong;

  const effectiveIsPlayingMusic = srState.currentTrack
    ? srState.isPlaying
    : audioEngineState.isPlaying;

  const resolveLocalAudioFile = useCallback(async (trackId: string): Promise<File | null> => {
    if (!trackId) return null;
    const cached = localFilesMapRef.current.get(trackId);
    if (cached) return cached;

    try {
      const blob = await StorageService.getLocalAudioBlob(trackId);
      if (!blob) return null;
      const meta = localTracksMetaRef.current.find((item) => item.id === trackId);
      const restored = new File(
        [blob],
        meta?.filename || `${meta?.title || trackId}.mp3`,
        {
          type: meta?.mimeType || blob.type || 'audio/mpeg',
          lastModified: meta?.addedAt || Date.now(),
        },
      );
      const nextMap = new Map(localFilesMapRef.current);
      nextMap.set(trackId, restored);
      localFilesMapRef.current = nextMap;
      setLocalFilesMap(nextMap);
      return restored;
    } catch {
      return null;
    }
  }, []);

  // Music Player Controls (Mode A SongRequestEngine + HTML5 LocalAudioEngine)
  const handleTogglePlayMusic = () => {
    if (srState.currentTrack || srState.queue.length > 0) {
      if (audioEngine.getState().isPlaying) {
        audioEngine.pause();
      }
      void songRequestEngine.togglePlayPause();
      return;
    }

    const audioState = audioEngine.getState();
    if (audioState.isPlaying) {
      audioEngine.pause();
    } else if (audioState.currentTrackId) {
      void audioEngine.play();
    } else {
      const activeSong = unifiedQueue.find((s) => s.status === 'playing') || unifiedQueue[0];
      if (activeSong?.localFileKey) {
        const localKey = activeSong.localFileKey;
        void resolveLocalAudioFile(localKey).then((file) => {
          if (file) {
            void audioEngine.loadAndPlayFile(activeSong.id, activeSong.title, activeSong.artist, file);
          }
        });
      } else if (activeSong?.externalUrl && activeSong.source === 'local') {
        void audioEngine.loadAndPlayUrl(activeSong.id, activeSong.title, activeSong.artist, activeSong.externalUrl);
      }
    }
  };

  const playLocalTrackFromMeta = async (target: LocalAudioTrackMeta): Promise<boolean> => {
    const file = await resolveLocalAudioFile(target.id);
    if (!file) {
      showInAppNotice({
        tone: 'warn',
        title: 'Berkas Audio Tidak Ditemukan',
        message: `File "${target.filename || target.title}" tidak ditemukan di IndexedDB dan perlu dipilih ulang.`,
      });
      return false;
    }
    setNowPlayingSong(buildLocalSongRequestView(target, 'playing'));
    await audioEngine.loadAndPlayFile(target.id, target.title, target.artist, file);
    return true;
  };

  const handleNextTrack = async () => {
    if (srState.currentTrack || srState.queue.length > 0) {
      await songRequestEngine.skipTrack('Streamer');
      return;
    }

    const queued = unifiedQueue.filter((s) => s.status === 'approved' || s.status === 'pending');
    if (queued.length > 0) {
      const nextItem = queued[0];
      const updatedQueue = unifiedQueue.map((item) => {
        if (item.status === 'playing') return { ...item, status: 'completed' as const };
        if (item.id === nextItem.id) return { ...item, status: 'playing' as const };
        return item;
      });
      setUnifiedQueue(updatedQueue);
      await StorageService.saveUnifiedQueue(updatedQueue);

      const legacyItem: SongRequest = {
        id: nextItem.id,
        title: nextItem.title,
        artist: nextItem.artist,
        duration: nextItem.duration || 180,
        requesterName: nextItem.requesterName,
        platform: nextItem.platform || 'Manual',
        status: 'playing',
        requestedAt: nextItem.addedAt,
      };
      setNowPlayingSong(legacyItem);
      if (nextItem.localFileKey) {
        const file = await resolveLocalAudioFile(nextItem.localFileKey);
        if (file) {
          await audioEngine.loadAndPlayFile(nextItem.id, nextItem.title, nextItem.artist, file);
        }
      } else if (nextItem.externalUrl && nextItem.source === 'local') {
        await audioEngine.loadAndPlayUrl(nextItem.id, nextItem.title, nextItem.artist, nextItem.externalUrl);
      }
      return;
    }

    const activeLocalTrackId = audioEngine.getState().currentTrackId || nowPlayingSong?.id;
    const nextLocal = stepLocalPlaylistTrack(localTracksMetaRef.current, activeLocalTrackId, 'next');
    if (nextLocal) {
      const played = await playLocalTrackFromMeta(nextLocal);
      if (played) return;
    }

    audioEngine.pause();
    setNowPlayingSong(null);
  };
  handleNextTrackRef.current = handleNextTrack;

  const handlePrevTrack = async () => {
    if (srState.currentTrack) {
      const playedPrev = await songRequestEngine.playPreviousFromHistory();
      if (playedPrev) return;
    }

    const completed = unifiedQueue.filter((s) => s.status === 'completed');
    if (completed.length > 0) {
      const prevItem = completed[completed.length - 1];
      const updatedQueue = unifiedQueue.map((item) => {
        if (item.id === prevItem.id) return { ...item, status: 'playing' as const };
        if (item.status === 'playing') return { ...item, status: 'approved' as const };
        return item;
      });
      setUnifiedQueue(updatedQueue);
      await StorageService.saveUnifiedQueue(updatedQueue);

      const legacyItem: SongRequest = {
        id: prevItem.id,
        title: prevItem.title,
        artist: prevItem.artist,
        duration: prevItem.duration || 180,
        requesterName: prevItem.requesterName,
        platform: prevItem.platform || 'Manual',
        status: 'playing',
        requestedAt: prevItem.addedAt,
      };
      setNowPlayingSong(legacyItem);
      if (prevItem.localFileKey) {
        const file = await resolveLocalAudioFile(prevItem.localFileKey);
        if (file) {
          await audioEngine.loadAndPlayFile(prevItem.id, prevItem.title, prevItem.artist, file);
        }
      } else if (prevItem.externalUrl && prevItem.source === 'local') {
        await audioEngine.loadAndPlayUrl(prevItem.id, prevItem.title, prevItem.artist, prevItem.externalUrl);
      }
      return;
    }

    const activeLocalTrackId = audioEngine.getState().currentTrackId || nowPlayingSong?.id;
    const isPlayingFromLocal =
      Boolean(activeLocalTrackId) &&
      localTracksMetaRef.current.some((track) => track.id === activeLocalTrackId);

    if (isPlayingFromLocal) {
      const prevLocal = stepLocalPlaylistTrack(localTracksMetaRef.current, activeLocalTrackId, 'prev');
      if (prevLocal && (await playLocalTrackFromMeta(prevLocal))) {
        return;
      }
    }

    const playedFromHistory = await songRequestEngine.playPreviousFromHistory();
    if (playedFromHistory) return;

    const fallbackPrevLocal = stepLocalPlaylistTrack(localTracksMetaRef.current, activeLocalTrackId, 'prev');
    if (fallbackPrevLocal) {
      await playLocalTrackFromMeta(fallbackPrevLocal);
    }
  };

  const handleAddSongRequest = async (newRequest: Omit<SongRequest, 'id' | 'requestedAt'>) => {
    const newSong: SongRequest = {
      ...newRequest,
      id: `req_${Date.now()}`,
      requestedAt: Date.now(),
    };
    const updated = [...songRequests, newSong];
    setSongRequests(updated);
    await StorageService.saveSongRequests(updated);

    if (newRequest.title?.trim()) {
      await songRequestEngine.handlePlayCommand(
        newRequest.requesterName || 'Streamer',
        newRequest.title.trim(),
        false
      );
      return;
    }

    const queueItem: UnifiedQueueItem = {
      id: newSong.id,
      title: newSong.title,
      artist: newSong.artist,
      source: 'viewer_request',
      duration: newSong.duration,
      requesterName: newSong.requesterName,
      platform: newSong.platform,
      addedAt: newSong.requestedAt,
      status: 'pending',
    };
    const updatedQueue = [...unifiedQueue, queueItem];
    setUnifiedQueue(updatedQueue);
    await StorageService.saveUnifiedQueue(updatedQueue);
  };

  /**
   * Buffer event LIVE untuk panel Chat HUD.
   * - terbatas di memori (HUD_EVENT_BUFFER_LIMIT), terbaru lebih dulu
   * - identitas event unik agar tidak duplikat saat reconnect
   * - perintah !play / !sr / !songrequest / !queue / !np Mode A diproses oleh songRequestEngine.
   */
  useEffect(() => {
    type BusEvent = ReturnType<typeof streamEventBus.getHistory>[number];

    const pushEvent = (streamEvent: BusEvent) => {
      setHudEvents((prev) => {
        if (prev.some((item) => item.id === streamEvent.id)) return prev;
        const next: HudChatEntry[] = [
          {
            id: streamEvent.id,
            type: streamEvent.type,
            username: streamEvent.username,
            detail: streamEvent.detail,
            timestamp: streamEvent.timestamp,
            isSimulation: streamEvent.isSimulation,
          },
          ...prev,
        ];
        return next.length > HUD_EVENT_BUFFER_LIMIT ? next.slice(0, HUD_EVENT_BUFFER_LIMIT) : next;
      });
      if (hudPausedRef.current) setHudUnread((count) => count + 1);
    };

    streamEventBus.getHistory().forEach((item) => pushEvent(item));

    const unsubLive = streamEventBus.subscribe((streamEvent) => {
      pushEvent(streamEvent);
    });
    const unsubReplay = streamEventBus.subscribeReplay((streamEvent) => {
      pushEvent(streamEvent);
    });
    return () => {
      unsubLive();
      unsubReplay();
    };
  }, []);

  const handleDeleteSongRequest = async (id: string) => {
    const updated = songRequests.filter((s) => s.id !== id);
    setSongRequests(updated);
    if (srState.currentTrack?.id === id) {
      await songRequestEngine.stop();
    } else if (srState.queue.some((q) => q.id === id)) {
      songRequestEngine.removeQueueItem(id);
    }
    if (nowPlayingSong?.id === id) {
      setNowPlayingSong(null);
    }
    await StorageService.saveSongRequests(updated);

    const updatedQueue = unifiedQueue.filter((q) => q.id !== id);
    setUnifiedQueue(updatedQueue);
    await StorageService.saveUnifiedQueue(updatedQueue);
  };

  const handleSetNowPlaying = async (song: SongRequest) => {
    const updated = songRequests.map((s) => {
      if (s.id === song.id) return { ...s, status: 'playing' as const };
      if (s.id === nowPlayingSong?.id) return { ...s, status: 'queued' as const };
      return s;
    });
    setSongRequests(updated);
    setNowPlayingSong(song);
    await StorageService.saveSongRequests(updated);
  };

  const handleLoadPresetPack = async (packName: string) => {
    const queryMap: Record<string, string> = {
      synthwave: 'synthwave',
      lofi: 'lofi chill',
      gaming: 'electronic',
    };
    const query = queryMap[packName] || packName || 'instrumental';
    const labelMap: Record<string, string> = {
      synthwave: 'Synthwave',
      lofi: 'Lo-Fi',
      gaming: 'Esports / Gaming',
    };
    const packLabel = labelMap[packName] || packName;

    try {
      const res = await songRequestEngine.searchCatalogTracks(query, 'Streamer');
      const playableTracks = res.items.filter((item) => item.playable);
      if (playableTracks.length === 0) {
        showInAppNotice({
          tone: 'warn',
          title: `Paket ${packLabel} Tidak Tersedia`,
          message:
            res.error ||
            'Tidak ditemukan trek CC berizin yang dapat diputar untuk paket ini. Periksa koneksi internet atau coba lagi.',
        });
        return;
      }

      let addedCount = 0;
      for (const candidate of playableTracks.slice(0, 2)) {
        const ok = await songRequestEngine.enqueueAndPlayItem(candidate);
        if (ok) addedCount += 1;
      }

      if (addedCount > 0) {
        showInAppNotice({
          tone: 'success',
          title: `Paket ${packLabel} Dimuat`,
          message: `${addedCount} trek berizin dari katalog aktif ditambahkan ke pemutar.`,
        });
      } else {
        showInAppNotice({
          tone: 'warn',
          title: `Paket ${packLabel} Gagal Dimuat`,
          message:
            songRequestEngine.getState().lastError ||
            'Antrean penuh atau trek tidak dapat diputar saat ini.',
        });
      }
    } catch (err) {
      showInAppNotice({
        tone: 'error',
        title: `Paket ${packLabel} Gagal`,
        message: err instanceof Error ? err.message : 'Gagal memuat paket musik dari katalog.',
      });
    }
  };

  const handleAddLocalFiles = async (files: File[]) => {
    const newMetaList: LocalAudioTrackMeta[] = [];
    const newFilesMap = new Map(localFilesMapRef.current);
    const failedFiles: string[] = [];

    for (const file of files) {
      if (!file || file.size <= 0) {
        failedFiles.push(file?.name || 'berkas kosong');
        continue;
      }
      const trackId = `track_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
      const cleanName = file.name.replace(/\.[^/.]+$/, '');
      const parts = cleanName.split('-');
      const artist = parts.length > 1 ? parts[0].trim() : 'Local Audio';
      const title = parts.length > 1 ? parts.slice(1).join('-').trim() : cleanName;

      const tempAudio = new Audio();
      const objUrl = URL.createObjectURL(file);
      tempAudio.src = objUrl;

      const duration: number = await new Promise((resolve) => {
        tempAudio.onloadedmetadata = () => {
          URL.revokeObjectURL(objUrl);
          resolve(tempAudio.duration || 180);
        };
        tempAudio.onerror = () => {
          URL.revokeObjectURL(objUrl);
          resolve(180);
        };
      });

      const meta: LocalAudioTrackMeta = {
        id: trackId,
        title,
        artist,
        filename: file.name,
        duration: Math.round(duration),
        sizeBytes: file.size,
        mimeType: file.type || 'audio/mpeg',
        addedAt: Date.now(),
      };

      try {
        await StorageService.saveLocalAudioBlob(trackId, file);
        newMetaList.push(meta);
        newFilesMap.set(trackId, file);
      } catch (err) {
        console.error('[LocalAudio] Gagal menyimpan blob audio lokal:', err);
        failedFiles.push(file.name);
      }
    }

    if (newMetaList.length > 0) {
      const mergedMeta = [...localTracksMetaRef.current, ...newMetaList];
      localTracksMetaRef.current = mergedMeta;
      setLocalTracksMeta(mergedMeta);
      localFilesMapRef.current = newFilesMap;
      setLocalFilesMap(newFilesMap);
      try {
        await StorageService.saveLocalTracksMeta(mergedMeta);
      } catch (err) {
        console.error('[LocalAudio] Gagal menyimpan metadata audio lokal:', err);
        showInAppNotice({
          tone: 'error',
          title: 'Gagal Menyimpan Metadata Audio',
          message:
            err instanceof Error
              ? err.message
              : 'Penyimpanan lokal penuh atau tidak dapat diakses.',
        });
      }
    }

    if (failedFiles.length > 0) {
      showInAppNotice({
        tone: 'error',
        title: 'Gagal Menyimpan Audio Lokal',
        message: `Tidak dapat menyimpan ${failedFiles.join(', ')}. Kuota IndexedDB penuh atau penyimpanan tidak tersedia.`,
      });
    }
  };

  const handleRemoveLocalTrack = async (id: string) => {
    if (audioEngine.getState().currentTrackId === id) {
      audioEngine.pause();
    }
    const updated = localTracksMetaRef.current.filter((t) => t.id !== id);
    localTracksMetaRef.current = updated;
    setLocalTracksMeta(updated);
    const updatedMap = new Map(localFilesMapRef.current);
    updatedMap.delete(id);
    localFilesMapRef.current = updatedMap;
    setLocalFilesMap(updatedMap);
    await StorageService.saveLocalTracksMeta(updated);
    await StorageService.deleteLocalAudioBlob(id);
  };

  const handleUpdateUnifiedQueue = async (nextQueue: UnifiedQueueItem[]) => {
    const currentSrId = srState.currentTrack?.id;
    const queuedSrMap = new Map(srState.queue.map((item) => [item.id, item]));

    if (currentSrId && !nextQueue.some((item) => item.id === currentSrId)) {
      await songRequestEngine.stop();
    }

    const updatedSrQueue: SongRequestItem[] = [];
    const manualQueue: UnifiedQueueItem[] = [];
    for (const item of nextQueue) {
      if (item.id === currentSrId) {
        continue;
      }
      const existingSr = queuedSrMap.get(item.id);
      if (existingSr) {
        updatedSrQueue.push(existingSr);
      } else {
        manualQueue.push(item);
      }
    }

    songRequestEngine.setQueue(updatedSrQueue);
    setUnifiedQueue(manualQueue);
    await StorageService.saveUnifiedQueue(manualQueue);
  };

  const handleUpdateSpotifyToken = async (
    token: string,
    expiryMs?: number,
    refreshToken?: string,
  ) => {
    const updated: AppSettings = {
      ...settingsRef.current,
      spotifyAccessToken: token,
      spotifyRefreshToken:
        refreshToken !== undefined
          ? refreshToken
          : token
            ? settingsRef.current.spotifyRefreshToken || ''
            : '',
      spotifyTokenExpiry: token ? expiryMs : undefined,
    };
    settingsRef.current = updated;
    setSettings(updated);
    await StorageService.saveSettings(updated);
  };

  // Settings Handlers & Backup Export/Import
  // Phase 2: persistensi settings yang andal (debounce, flush, status nyata)
  const SETTINGS_SAVE_DEBOUNCE_MS = 400;
  const settingsSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingSettingsRef = useRef<AppSettings | null>(null);
  const pendingSaveResolversRef = useRef<Array<(success: boolean) => void>>([]);
  const settingsSaveChainRef = useRef<Promise<boolean>>(Promise.resolve(true));

  const writeSettingsToStorage = (next: AppSettings): Promise<boolean> => {
    const write = settingsSaveChainRef.current.then(async () => {
      try {
        await StorageService.saveSettings(next);
        return true;
      } catch (error) {
        console.error('Gagal menyimpan pengaturan:', error instanceof Error ? error.message : 'unknown error');
        return false;
      }
    });
    settingsSaveChainRef.current = write.catch(() => false);
    return write;
  };

  /** Tulis segera semua perubahan settings yang masih tertunda. */
  const flushPendingSettings = (): Promise<boolean> => {
    if (settingsSaveTimerRef.current !== null) {
      clearTimeout(settingsSaveTimerRef.current);
      settingsSaveTimerRef.current = null;
    }
    const resolvers = pendingSaveResolversRef.current;
    pendingSaveResolversRef.current = [];
    const pending = pendingSettingsRef.current;
    pendingSettingsRef.current = null;

    if (!pending) {
      const inFlight = settingsSaveChainRef.current;
      resolvers.forEach((resolve) => {
        void inFlight.then(resolve);
      });
      return inFlight;
    }

    const write = writeSettingsToStorage(pending);
    resolvers.forEach((resolve) => {
      void write.then(resolve);
    });
    return write;
  };

  const handleUpdateSettings = (newSettings: AppSettings): Promise<boolean> => {
    const prevMicGain = settingsRef.current.micGain;
    settingsRef.current = newSettings;
    setSettings(newSettings); // UI tetap responsif saat mengetik
    if (
      newSettings.micGain !== prevMicGain &&
      isModeBOperatingMode(newSettings.operatingMode) &&
      isModeBSessionActive(modeBStatusRef.current)
    ) {
      void setModeBMicConfig({
        muted: deckMicMutedRef.current,
        gainPercent: newSettings.micGain ?? 100,
      });
    }
    pendingSettingsRef.current = newSettings; // tulisan terakhir yang menang
    if (settingsSaveTimerRef.current !== null) clearTimeout(settingsSaveTimerRef.current);
    return new Promise<boolean>((resolve) => {
      pendingSaveResolversRef.current.push(resolve);
      settingsSaveTimerRef.current = setTimeout(() => {
        settingsSaveTimerRef.current = null;
        void flushPendingSettings();
      }, SETTINGS_SAVE_DEBOUNCE_MS);
    });
  };

  // ===================== FLOATING HUD PANEL (Phase 1) =====================
  const [isHudPanelOpen, setIsHudPanelOpen] = useState(false);
  const [companionRunning, setCompanionRunning] = useState(false);

  // State panel HUD native. Sumber kebenaran tetap state aplikasi di bawah ini.
  const [hudPanel, setHudPanel] = useState<HudPanelId | null>(null);
  const [hudChatTab, setHudChatTab] = useState<HudChatTab>('chat');
  const [hudChatPaused, setHudChatPaused] = useState(false);
  const [hudPausedSnapshot, setHudPausedSnapshot] = useState<HudChatEntry[] | null>(null);
  const [hudEvents, setHudEvents] = useState<HudChatEntry[]>([]);
  const [hudUnread, setHudUnread] = useState(0);
  const [hudPlayingSoundId, setHudPlayingSoundId] = useState<string | null>(null);
  const [musicMuted, setMusicMuted] = useState(false);
  const musicMutedRef = useRef(musicMuted);
  musicMutedRef.current = musicMuted;

  const nativeSrReconcileInFlightRef = useRef<Promise<NativeSongRequestStateSnapshot | null> | null>(null);
  const reconcileNativeSongRequestFromResume = useCallback(
    async (options?: { forceFetchAfterPending?: boolean; isDisposed?: () => boolean }): Promise<NativeSongRequestStateSnapshot | null> => {
      if (!isNativeAndroidPlatform) return null;
      const pending = nativeSrReconcileInFlightRef.current;
      if (pending) {
        if (!options?.forceFetchAfterPending) {
          return pending;
        }
        await pending.catch(() => null);
        if (options?.isDisposed?.()) return null;
      }

      const task = (async (): Promise<NativeSongRequestStateSnapshot | null> => {
        try {
          const snapshot = await getNativeSongRequestStateNative();
          if (options?.isDisposed?.() || !snapshot) return snapshot;
          songRequestEngine.reconcileFromNativeBackgroundState(snapshot);

          if (typeof snapshot.muted === 'boolean' && (snapshot.dirty || snapshot.muted !== musicMutedRef.current)) {
            musicMutedRef.current = snapshot.muted;
            setMusicMuted(snapshot.muted);
            const effectiveVol = snapshot.muted
              ? 0
              : normalizeUnitVolume(snapshot.volumeUnit ?? settingsRef.current.audioVolume, 0.85);
            audioEngine.setVolume(effectiveVol);
          }

          if (
            !snapshot.muted &&
            typeof snapshot.volumeUnit === 'number' &&
            Number.isFinite(snapshot.volumeUnit) &&
            snapshot.dirty
          ) {
            const clampedVol = Math.max(0, Math.min(1, Number(snapshot.volumeUnit.toFixed(2))));
            const prevVol = normalizeUnitVolume(settingsRef.current.audioVolume, 0.85);
            if (Math.abs(clampedVol - prevVol) >= 0.01) {
              audioEngine.setVolume(clampedVol);
              void handleUpdateSettings({ ...settingsRef.current, audioVolume: clampedVol });
            }
          }
          return snapshot;
        } catch {
          return null;
        }
      })();

      nativeSrReconcileInFlightRef.current = task;
      try {
        return await task;
      } finally {
        if (nativeSrReconcileInFlightRef.current === task) {
          nativeSrReconcileInFlightRef.current = null;
        }
      }
    },
    [isNativeAndroidPlatform]
  );

  // Stage authorized local audio assets once into Android app-private storage for background playback
  const stagedLocalSrAudioCacheRef = useRef<Map<string, LocalNativeStageRecord>>(new Map());
  const stagingLocalSrInFlightRef = useRef<Set<string>>(new Set());
  const shownLocalSrWarningSetRef = useRef<Set<string>>(new Set());
  const [localSrStageRevision, setLocalSrStageRevision] = useState<number>(0);

  useEffect(() => {
    if (!isNativeAndroidPlatform) return;
    let cancelled = false;
    const allItems: Array<SongRequestItem | null | undefined> = [
      srState.currentTrack,
      ...srState.queue,
    ];
    void (async () => {
      const { newlyResolvedCount, warnings } = await ensureLocalItemsStagedForNative(
        allItems,
        stagedLocalSrAudioCacheRef.current,
        {
          loadStudioAssetBlob: async (assetId: string) => {
            const assets = await StorageService.getStudioMediaAssetsForPresetTransfer([assetId]);
            const match = assets.find((asset) => asset.id === assetId) || assets[0];
            return match?.blob
              ? { blob: match.blob, mimeType: match.mimeType, name: match.name }
              : null;
          },
          getSessionLocalFile: (trackId: string) => localFilesMapRef.current.get(trackId),
          stageAudio: stageLocalSongRequestAudioNative,
          getStagedKeys: getStagedLocalSongRequestAudioKeysNative,
        },
        stagingLocalSrInFlightRef.current
      );
      if (cancelled) return;
      for (const warning of warnings) {
        if (!shownLocalSrWarningSetRef.current.has(warning)) {
          shownLocalSrWarningSetRef.current.add(warning);
          showInAppNotice({
            tone: 'warn',
            title: 'Audio Lokal Background',
            message: warning,
          });
        }
      }
      if (newlyResolvedCount > 0) {
        setLocalSrStageRevision((rev) => rev + 1);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [isNativeAndroidPlatform, srState.queue, srState.currentTrack]);

  // Synchronize Song Request state & policy to NativeSongRequestManager for background Android execution
  const lastNativeSrSyncJsonRef = useRef<string>('');
  useEffect(() => {
    if (!isNativeAndroidPlatform || nativeSrReconcileInFlightRef.current) return;
    const cache = stagedLocalSrAudioCacheRef.current;
    const localStagingWarnings = collectLocalStagingWarnings(
      [srState.currentTrack, ...srState.queue],
      cache
    );

    const payload = {
      enabled: srState.policy.enabled,
      maxQueueSize: srState.policy.maxQueueSize,
      cooldownSec: srState.policy.userCooldownSec,
      allowHostOverride: true,
      muted: Boolean(srState.muted || musicMuted),
      volumeUnit: normalizeUnitVolume(settings.audioVolume, 0.85),
      operatingMode: settings.operatingMode,
      backendUrl: import.meta.env.VITE_MUSIC_BACKEND_URL || '',
      jamendoClientId: import.meta.env.VITE_JAMENDO_CLIENT_ID || '',
      jamendoCommercialLicensed: import.meta.env.VITE_JAMENDO_COMMERCIAL_LICENSED === 'true',
      enableAudiusCatalog: true,
      enableWikimediaCatalog: true,
      enableOpenCcCatalog: true,
      queue: srState.queue
        .map((item) => mapSongRequestItemToNativeEntry(item, cache))
        .filter((entry): entry is NativeSongRequestQueueEntry => entry !== null),
      currentTrack: mapSongRequestItemToNativeEntry(srState.currentTrack, cache),
      ...(localStagingWarnings.length > 0 ? { localStagingWarnings } : {}),
    };

    const serialized = JSON.stringify(payload);
    if (serialized === lastNativeSrSyncJsonRef.current) return;
    lastNativeSrSyncJsonRef.current = serialized;
    void syncSongRequestStateNative(payload);
  }, [
    isNativeAndroidPlatform,
    srState.policy.enabled,
    srState.policy.maxQueueSize,
    srState.policy.userCooldownSec,
    srState.muted,
    srState.queue,
    srState.currentTrack,
    musicMuted,
    settings.audioVolume,
    settings.operatingMode,
    localSrStageRevision,
  ]);

  // Synchronize custom imported Soundboard blobs to Android native SoundPool when soundboard changes
  const syncedHudSoundSignaturesRef = useRef<Map<string, string>>(new Map());
  useEffect(() => {
    if (!isNativeAndroidPlatform) return;
    let cancelled = false;

    const blobToBase64 = async (blob: Blob): Promise<string> => {
      const bytes = new Uint8Array(await blob.arrayBuffer());
      let binary = '';
      for (let i = 0; i < bytes.length; i += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      }
      return btoa(binary);
    };

    void (async () => {
      const customItems = soundboardItems.filter((item) => Boolean(item.audioUrl));
      const activeIds = new Set(customItems.map((item) => item.id));
      const removeIds: string[] = [];
      for (const existingId of syncedHudSoundSignaturesRef.current.keys()) {
        if (!activeIds.has(existingId)) {
          removeIds.push(existingId);
        }
      }

      const soundsToSync: NativeHudCustomSoundEntry[] = [];
      const nextSignatures = new Map(syncedHudSoundSignaturesRef.current);
      removeIds.forEach((id) => nextSignatures.delete(id));

      for (const item of customItems) {
        if (cancelled) return;
        const blob = await StorageService.getSoundboardAudio(item.id).catch(() => null);
        if (!blob || blob.size <= 0 || blob.size > 4_500_000) continue;
        const signature = `${item.id}:${blob.size}:${blob.type}`;
        if (nextSignatures.get(item.id) === signature) continue;
        try {
          const dataBase64 = await blobToBase64(blob);
          soundsToSync.push({
            id: item.id,
            dataBase64,
            mimeType: blob.type || 'audio/mpeg',
          });
          nextSignatures.set(item.id, signature);
        } catch {
          // Ignore single audio encoding failure
        }
      }

      if (cancelled || (soundsToSync.length === 0 && removeIds.length === 0)) return;
      syncedHudSoundSignaturesRef.current = nextSignatures;
      await syncHudCustomSoundsNative({ sounds: soundsToSync, removeIds });
    })();

    return () => {
      cancelled = true;
    };
  }, [isNativeAndroidPlatform, soundboardItems]);

  /**
   * Bubble native mengirim event "floatingHudClick" lewat bridge. Listener didaftarkan
   * sekali dan dilepas saat unmount agar tidak ada listener ganda.
   */
  useEffect(() => {
    let disposed = false;
    let handle: Awaited<ReturnType<typeof onFloatingHudClick>> = null;

    // Bubble adalah master toggle: buka launcher/panel, tekan lagi untuk menutup semuanya.
    // Di Android, bubble mengendalikan toolbar/panel native sepenuhnya, jadi state WebView
    // hanya dipakai sebagai fallback web.
    onFloatingHudClick(() => {
      if (disposed) return;
      if (Capacitor.getPlatform() === 'android') return;
      setIsHudPanelOpen((prev) => !prev);
    })
      .then((registered) => {
        if (disposed) {
          void registered?.remove();
          return;
        }
        handle = registered;
      })
      .catch((err) => {
        console.warn('Gagal mendaftarkan listener Floating HUD:', err);
      });

    return () => {
      disposed = true;
      void handle?.remove();
    };
  }, []);

  // Status Companion Service & Native Mode B Encoder yang sebenarnya (bukan asumsi dari UI).
  useEffect(() => {
    let cancelled = false;
    let modeBListenerHandle: { remove: () => Promise<void> } | null = null;

    const handleModeBHudTransition = (snapshot: ModeBStreamSnapshot) => {
      if (snapshot.micControlSupported && typeof snapshot.micMuted === 'boolean') {
        setDeckMicMuted(snapshot.micMuted);
      }
      void getLiveCoordinator().handleModeBSnapshotTransition(snapshot, {
        settings: settingsRef.current,
        isModeAActive: () =>
          modeASessionModeRef.current !== 'inactive' || tiktokLiveConnector.isActiveSession(),
        onHudVisibilityChange: setIsHudVisible,
        onCompanionRunningChange: setCompanionRunning,
      });
    };

    const syncModeBState = () => {
      if (!isNativeStreamingAvailable()) return;
      const capturedRevision = getModeBCoordinator().getRevision();
      void getModeBStreamStatus()
        .then((snapshot) => {
          if (!cancelled) {
            getModeBCoordinator().commitPromiseSnapshotIfUnchanged(capturedRevision, snapshot);
            handleModeBHudTransition(snapshot);
          }
        })
        .catch(() => {});
    };

    syncModeBState();
    void onModeBStreamState((snapshot) => {
      if (!cancelled) {
        getModeBCoordinator().commitNativeEvent(snapshot);
        handleModeBHudTransition(snapshot);
      }
    })
      .then((handle) => {
        if (!handle) return;
        if (cancelled) void handle.remove();
        else modeBListenerHandle = handle;
      })
      .catch(() => {});

    const syncNativeSessionState = () => {
      if (!isNativeAndroidPlatform) return;
      void isFloatingHudVisible()
        .then((hudRes) => {
          if (!cancelled) setIsHudVisible(!!hudRes?.isVisible);
        })
        .catch(() => {});
      void isCompanionRunning()
        .then((res) => {
          if (cancelled) return;
          const running = !!res?.isRunning;
          const ownership = getLiveCoordinator().getModeBHudOwnership();
          // Do not misclassify Mode B Floating HUD's underlying CompanionService as an active Mode A session
          if (
            !tiktokLiveConnector.isActiveSession() &&
            (ownership.companionOwnedByModeBHud ||
              ownership.hudActiveForModeB ||
              (isModeBOperatingMode(settingsRef.current.operatingMode) &&
                modeASessionModeRef.current === 'inactive'))
          ) {
            setCompanionRunning(false);
            setModeASessionMode('inactive');
            return;
          }
          setCompanionRunning(running);
          setModeASessionMode((prev) => {
            if (!running) return 'inactive';
            if (tiktokLiveConnector.isActiveSession()) return 'with_live_connector';
            return prev === 'inactive' ? 'without_live_connection' : prev;
          });
        })
        .catch(() => {});
    };

    syncNativeSessionState();

    const handleForegroundResume = () => {
      if (cancelled) return;
      syncNativeSessionState();
      syncModeBState();
      void tiktokLiveConnector.syncFromNative();
      void reconcileNativeSongRequestFromResume({ isDisposed: () => cancelled });
      void refreshPermissionSnapshotNow();

      const pendingBeforeResume = getLiveCoordinator().getPendingOperation();
      if (pendingBeforeResume?.kind === 'mode_b_stream') {
        void getModeBCoordinator().runExclusiveAction('Lanjutkan Go Live Mode B', async () => {
          setIsStartGatePending(true);
          try {
            const resumeOutcome = await getLiveCoordinator().resumePendingStartOnForeground(() =>
              buildStartLiveParams('mode_b_stream'),
            );
            if (resumeOutcome.result?.status === 'started') {
              setPermissionGateNotice(null);
            }
          } finally {
            setIsStartGatePending(getLiveCoordinator().isGatePending());
          }
        });
      } else {
        const fallbackKind = pendingBeforeResume?.kind ?? 'mode_a_without_connection';
        void getLiveCoordinator()
          .resumePendingStartOnForeground(() => buildStartLiveParams(fallbackKind))
          .then((resumeOutcome) => {
            if (!cancelled && resumeOutcome.result?.status === 'started') {
              setPermissionGateNotice(null);
            }
          })
          .finally(() => {
            if (!cancelled) {
              setIsStartGatePending(getLiveCoordinator().isGatePending());
            }
          });
      }
    };

    const appStateListener = isNativeAndroidPlatform
      ? CapApp.addListener('appStateChange', ({ isActive }) => {
          if (!isActive || cancelled) return;
          handleForegroundResume();
        })
      : null;

    const handleVisibilityResume = () => {
      if (document.visibilityState === 'visible') {
        handleForegroundResume();
      }
    };
    document.addEventListener('visibilitychange', handleVisibilityResume);

    return () => {
      cancelled = true;
      void modeBListenerHandle?.remove();
      void appStateListener?.then((handle) => handle.remove()).catch(() => {});
      document.removeEventListener('visibilitychange', handleVisibilityResume);
    };
  }, [isNativeAndroidPlatform]);

  // Panel yang diizinkan mengikuti preferensi di Settings.
  const hudPanels: HudPanelId[] = [];
  if (settings.hudPanelChat !== false) hudPanels.push('chat');
  if (settings.hudPanelSoundboard !== false) hudPanels.push('soundboard');
  if (settings.hudPanelMusic !== false) hudPanels.push('music');
  if (settings.hudPanelMixer !== false) hudPanels.push('mixer');
  // Live Control dan Settings sengaja tidak lagi menjadi ikon HUD.

  const lastSyncedHudAppearanceRef = useRef<string>('');
  useEffect(() => {
    if (!isNativeAndroidPlatform || loading) return;
    const opts = resolveFloatingHudOptionsFromSettings(settings);
    const sig = `${opts.sizeDp}|${opts.opacity}|${opts.position}|${opts.includeOverview !== false}|${(opts.enabledPanels ?? []).join(',')}`;
    if (lastSyncedHudAppearanceRef.current === sig) return;
    lastSyncedHudAppearanceRef.current = sig;
    void updateFloatingHud(opts).catch(() => {});
  }, [
    isNativeAndroidPlatform,
    loading,
    settings.hudButtonSize,
    settings.hudOpacity,
    settings.hudPosition,
    settings.hudPanelOverview,
    settings.hudPanelChat,
    settings.hudPanelSoundboard,
    settings.hudPanelMusic,
    settings.hudPanelMixer,
  ]);

  /**
   * Mixer FloatingHudPanel mengirim slider UI (0–100 untuk audio/soundboard, 0–200 untuk micGain).
   * Nilai volume audio disimpan ke settings pada skala kanonik 0.0–1.0.
   */
  const handleHudMixerChange = (key: HudMixerKey, sliderValue: number) => {
    const currentSettings = settingsRef.current;
    const next: AppSettings = { ...currentSettings };
    if (key === 'audioVolume') {
      const unit = percentToUnitVolume(sliderValue, 0.85);
      next.audioVolume = unit;
      if (!musicMuted) audioEngine.setVolume(unit);
      songRequestEngine.setVolume(Math.round(unit * 100));
    } else if (key === 'soundboardVolume') {
      const unit = percentToUnitVolume(sliderValue, 0.85);
      next.soundboardVolume = unit;
      soundboardEngine.setVolume(unit);
    } else {
      const safeGain = Number.isFinite(sliderValue) ? sliderValue : (currentSettings.micGain ?? 100);
      next.micGain = Math.max(0, Math.min(200, Math.round(safeGain)));
    }
    void handleUpdateSettings(next);
  };

  // Kondisi C: Sambungkan & mulai (Mode A dengan izin Overlay + Floating HUD + konektor TikTok LIVE).
  const handleStartModeAWithConnection = async () => {
    setPermissionGateNotice(null);
    setIsStartGatePending(true);
    try {
      const res = await getLiveCoordinator().attemptStartLive(
        buildStartLiveParams('mode_a_with_connection'),
      );
      if (res.status === 'started') {
        setPermissionGateNotice(null);
      }
    } finally {
      setIsStartGatePending(getLiveCoordinator().isGatePending());
    }
  };

  // Kondisi D: Mulai tanpa koneksi (Mode A dengan izin Overlay + Floating HUD tanpa konektor TikTok).
  const handleStartModeAWithoutConnection = async () => {
    setPermissionGateNotice(null);
    setIsStartGatePending(true);
    try {
      const res = await getLiveCoordinator().attemptStartLive(
        buildStartLiveParams('mode_a_without_connection'),
      );
      if (res.status === 'started') {
        setPermissionGateNotice(null);
      }
    } finally {
      setIsStartGatePending(getLiveCoordinator().isGatePending());
    }
  };

  const stopModeASessionVerified = async (): Promise<boolean> => {
    return getLiveCoordinator().stopModeASessionWithHudCleanup({
      disconnectTikTok: () => tiktokLiveConnector.disconnect(),
      onHudVisibilityChange: setIsHudVisible,
      onCompanionStateChange: (running, mode) => {
        setCompanionRunning(running);
        modeASessionModeRef.current = mode;
        setModeASessionMode(mode);
      },
    });
  };

  const handleStopModeASession = async () => {
    await stopModeASessionVerified();
  };

  const handleToggleCompanion = async () => {
    try {
      if (companionRunning) {
        await handleStopModeASession();
        return;
      }
      await handleStartModeAWithoutConnection();
    } catch (err) {
      console.warn('Gagal mengubah status Companion Service:', err);
    }
  };

  // Pastikan tulisan tertunda tidak hilang saat app di-background atau ditutup.
  useEffect(() => {
    const flushPending = () => {
      if (settingsSaveTimerRef.current !== null) {
        clearTimeout(settingsSaveTimerRef.current);
        settingsSaveTimerRef.current = null;
      }
      const pending = pendingSettingsRef.current;
      pendingSettingsRef.current = null;
      if (pending) void writeSettingsToStorage(pending);
      void flushStudioPersistence();
    };
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') flushPending();
    };
    window.addEventListener('beforeunload', flushPending);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      window.removeEventListener('beforeunload', flushPending);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      flushPending();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleExportData = async () => {
    await flushStudioPersistence();
    const jsonString = await StorageService.exportAllData();
    const filename = `syntxrr_stream_backup_${new Date().toISOString().slice(0, 10)}.json`;
    if (isNativeAndroidPlatform) {
      try {
        const res = await exportJsonFileNative(filename, jsonString);
        if (!res.success) {
          showInAppNotice({
            tone: 'error',
            title: 'Ekspor Backup Gagal',
            message: 'Gagal menyiapkan file backup JSON melalui Android Share.',
          });
        }
      } catch (err) {
        showInAppNotice({
          tone: 'error',
          title: 'Ekspor Backup Gagal',
          message: err instanceof Error ? err.message : 'Gagal mengekspor data backup di Android.',
        });
      }
      return;
    }
    const blob = new Blob([jsonString], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  const handleImportData = async (json: string): Promise<boolean> => {
    // Selesaikan tulisan tertunda agar tidak menimpa hasil pemulihan.
    await flushPendingSettings();
    await flushStudioPersistence();
    const success = await StorageService.importData(json);
    if (success) {
      const [reloadedSettings, reloadedPresets, reloadedActivePresetId, reloadedElements, reloadedIntegrations] = await Promise.all([
        StorageService.getSettings(),
        StorageService.getPresets(),
        StorageService.getActivePresetId(),
        StorageService.getStudioElements(),
        StorageService.getIntegrations(),
      ]);
      setSettings(reloadedSettings);
      settingsRef.current = reloadedSettings;
      commitPresetsState(reloadedPresets);
      commitActivePresetIdState(reloadedActivePresetId);
      commitStudioElementsState(reloadedElements);
      studioPersistenceControllerRef.current?.resetSavedState();
      setIntegrations(reloadedIntegrations);
    }
    return success;
  };

  const handleResetDefaults = async () => {
    setPendingConfirmModal({
      title: 'Atur Ulang Semua ke Bawaan?',
      message:
        'Koneksi TikTok yang sedang aktif akan diputus, dan seluruh data berikut akan dikembalikan ke bawaan awal: pengaturan aplikasi, daftar preset & preset aktif, elemen Studio, soundboard beserta audio kustomnya, item marketplace & integrasi, status akun TikTok, konfigurasi TTS, serta antrean musik terpadu dan metadata trek lokal. Tindakan ini tidak dapat dibatalkan dari aplikasi setelah dikonfirmasi.',
      confirmLabel: 'Ya, Atur Ulang Semua',
      tone: 'danger',
      onConfirm: async () => {
        // Selesaikan tulisan tertunda agar data lama tidak dibangkitkan setelah reset.
        await flushPendingSettings();
        await flushStudioPersistence();
        soundboardItems.forEach((item) => {
          soundboardEngine.removeCustomFile(item.id);
          if (item.audioUrl && isBlobSchemeAudioUrl(item.audioUrl)) {
            URL.revokeObjectURL(item.audioUrl);
          }
        });
        previousSoundboardUrls.current.clear();
        await tiktokLiveConnector.disconnect();
        await StorageService.resetToDefaults();
        setSettings(DEFAULT_SETTINGS);
        settingsRef.current = DEFAULT_SETTINGS;
        setTiktokAccount(DEFAULT_TIKTOK_ACCOUNT_STATE);
        setModeASessionMode('inactive');
        commitPresetsState(DEFAULT_PRESETS);
        commitActivePresetIdState(DEFAULT_PRESETS[0].id);
        commitStudioElementsState(DEFAULT_STUDIO_ELEMENTS);
        studioPersistenceControllerRef.current?.resetSavedState();
        setSoundboardItems(DEFAULT_SOUNDBOARD);
        setMarketplaceItems(DEFAULT_MARKETPLACE_ITEMS);
        setIntegrations(DEFAULT_INTEGRATIONS);
        setTTSConfig(DEFAULT_TTS_CONFIG);
        setUnifiedQueue([]);
        localTracksMetaRef.current = [];
        setLocalTracksMeta([]);
        const clearedLocalMap = new Map<string, File>();
        localFilesMapRef.current = clearedLocalMap;
        setLocalFilesMap(clearedLocalMap);
        alertHistoryRef.current = [];
        setAlertHistory([]);
        showInAppNotice({
          tone: 'success',
          title: 'Pengaturan Direset',
          message: 'Seluruh pengaturan berhasil dikembalikan ke nilai bawaan.',
        });
      },
    });
  };

  const handleSimulateEventFromDeck = (type: string, detail: string, amount?: number) => {
    const timestamp = Date.now();
    const id = `deck_evt_${timestamp}`;
    const eventType = type || 'gift';
    streamEventBus.emit({
      id,
      type: eventType as any,
      username: 'Viewer_Deck',
      detail: detail || '',
      amount,
      timestamp,
      isSimulation: true,
    });
    if (ttsConfig.enabled) {
      ttsService.prime();
      ttsService.speakEvent(eventType, 'Viewer_Deck', detail);
    }
  };

  const handlePlaySoundFromDeck = (soundId: string) => {
    const normalized = String(soundId || '').trim();
    const matched = soundboardItems.find(
      (item) =>
        item.id === normalized ||
        (item.synthType && `sb_${item.synthType}` === normalized)
    );
    if (matched) {
      void dispatchSoundboard(matched, soundboardItems, soundboardVolumeUnit).then((res) => {
        if (res.status !== 'played') {
          showInAppNotice({
            tone: 'warn',
            title: 'Soundboard Tidak Dapat Diputar',
            message: `Efek suara "${matched.name}" belum siap diputar.`,
          });
        }
      });
      return;
    }

    const candidateSynth = normalized.replace(/^sb_/, '');
    const exactSynths = ['horn', 'cheer', 'tada', 'bell', 'level_up', 'game_over'] as const;
    if ((exactSynths as readonly string[]).includes(candidateSynth)) {
      void soundboardEngine.playSynthesizedSFX(
        candidateSynth as (typeof exactSynths)[number],
        soundboardVolumeUnit
      );
      return;
    }

    showInAppNotice({
      tone: 'warn',
      title: 'Soundboard Tidak Ditemukan',
      message: `ID efek suara "${normalized || '-'}" tidak terdaftar di Soundboard.`,
    });
  };

  const isLiveForDeck = isModeBOperatingMode(settings.operatingMode)
    ? modeBStatus.isStreaming
    : companionRunning;

  useEffect(() => {
    if (!isLiveForDeck) {
      setStreamDurationSec(0);
      return;
    }
    const timer = window.setInterval(() => {
      setStreamDurationSec((prev) => prev + 1);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [isLiveForDeck]);

  const handleDeckToggleLive = async () => {
    if (isModeBOperatingMode(settingsRef.current.operatingMode)) {
      if (modeBStatusRef.current.isStreaming) {
        await handleStopModeBStream();
      } else {
        await handleStartModeBStream();
      }
      return;
    }
    await handleToggleCompanion();
  };

  const handleDeckToggleMicMute = async () => {
    const nextMuted = !deckMicMutedRef.current;
    deckMicMutedRef.current = nextMuted;
    setDeckMicMuted(nextMuted);
    if (isModeBOperatingMode(settingsRef.current.operatingMode) && isModeBSessionActive(modeBStatusRef.current)) {
      const res = await setModeBMicConfig({
        muted: nextMuted,
        gainPercent: settingsRef.current.micGain ?? 100,
      });
      showInAppNotice({
        tone: res.appliedToLiveEncoder ? 'info' : 'warn',
        title: res.appliedToLiveEncoder
          ? nextMuted
            ? 'Mikrofon Mode B: Mute'
            : 'Mikrofon Mode B: Aktif'
          : 'Status Mic Deck',
        message: res.message,
      });
    }
  };

  const handleDeckToggleOverlayHud = async () => {
    if (isNativeAndroidPlatform) {
      if (isHudVisible) {
        await hideFloatingHud().catch(() => {});
        setIsHudVisible(false);
      } else {
        const res = await showFloatingHud(resolveFloatingHudOptionsFromSettings(settingsRef.current));
        if (res?.isVisible) {
          setIsHudVisible(true);
        } else {
          showInAppNotice({
            tone: 'warn',
            title: 'Floating HUD Gagal Dibuka',
            message: res?.message || 'Pastikan izin Overlay Android telah diberikan.',
          });
        }
      }
      return;
    }
    setIsHudPanelOpen((prev) => !prev);
  };

  const handleDeckEmergencyBlank = async () => {
    if (
      isModeBOperatingMode(settingsRef.current.operatingMode) &&
      isModeBSessionActive(modeBStatusRef.current)
    ) {
      await handleToggleModeBHostWait();
      return;
    }
    const blankPreset = presetsRef.current.find((p) => p.id === 'preset_blank');
    if (blankPreset) {
      await handleSelectPreset(blankPreset.id);
      return;
    }
    showInAppNotice({
      tone: 'warn',
      title: 'Blackout Darurat',
      message: 'Gunakan Layar Tunggu Host saat siaran Mode B aktif atau siapkan preset Kanvas Polos.',
    });
  };

  // ===================== FLOATING HUD — NATIVE MODEL SYNC =====================
  // Overlay native hanya menggambar. Semua nilai berasal dari state aplikasi di atas,
  // sehingga HUD dan aplikasi utama memakai satu sumber kebenaran.
  const hudSoundTimerRef = useRef<number | null>(null);
  const hudLastModelRef = useRef('');
  const hudPausedRef = useRef(false);
  const hudEventsRef = useRef<HudChatEntry[]>([]);
  // Dinaikkan saat native meminta resync agar model panel dikirim ulang setelah app kembali foreground.
  const [hudResyncNonce, setHudResyncNonce] = useState(0);

  const musicVolumeUnit = normalizeUnitVolume(settings.audioVolume, 0.85);
  const soundboardVolumeUnit = normalizeUnitVolume(settings.soundboardVolume, 0.85);
  const ttsVolumeUnit = normalizeUnitVolume(ttsConfig.volume, 0.9);

  const pulseHudSoundIndicator = (soundId: string, durationHintSec?: number) => {
    setHudPlayingSoundId(soundId);
    if (hudSoundTimerRef.current !== null) window.clearTimeout(hudSoundTimerRef.current);
    const durationMs = Math.max(600, Math.min(15, Number(durationHintSec) || 3) * 1000);
    hudSoundTimerRef.current = window.setTimeout(() => {
      hudSoundTimerRef.current = null;
      setHudPlayingSoundId(null);
    }, durationMs);
  };

  /** Tap sound di HUD: memakai engine Soundboard yang sama, satu suara pada satu waktu. */
  const handleHudPlaySound = (soundId: string) => {
    const item = soundboardItems.find((sound) => sound.id === soundId);
    if (!item) return;

    void dispatchSoundboard(item, soundboardItems, soundboardVolumeUnit).then((result) => {
      if (result.status !== 'played') return;
      pulseHudSoundIndicator(item.id, item.durationSec);
    });
  };

  const handleHudToggleMusicMute = () => {
    const nextMuted = !(musicMuted || srState.muted);
    setMusicMuted(nextMuted);
    audioEngine.setVolume(nextMuted ? 0 : musicVolumeUnit);
    songRequestEngine.setMuted(nextMuted);
  };

  const handleHudMusicVolume = (percent: number) => {
    const unit = percentToUnitVolume(percent, 0.85);
    const shouldMute = unit <= 0;
    if (shouldMute !== (musicMuted || srState.muted)) {
      setMusicMuted(shouldMute);
      songRequestEngine.setMuted(shouldMute);
    }
    audioEngine.setVolume(shouldMute ? 0 : unit);
    if (!shouldMute) {
      songRequestEngine.setVolume(Math.round(unit * 100));
    }
    void handleUpdateSettings({ ...settingsRef.current, audioVolume: unit });
  };

  const handleHudSoundboardVolume = (percent: number) => {
    const unit = percentToUnitVolume(percent, 0.85);
    soundboardEngine.setVolume(unit);
    void handleUpdateSettings({ ...settingsRef.current, soundboardVolume: unit });
  };

  const handleHudTtsVolume = (percent: number) => {
    const unit = percentToUnitVolume(percent, 0.9);
    void handleUpdateTTSConfig({ ...ttsConfigRef.current, volume: unit });
  };

  const hudCommandHandlersRef = useRef({
    playSound: handleHudPlaySound,
    pulseSound: (soundId: string) => pulseHudSoundIndicator(soundId),
    toggleMusic: handleTogglePlayMusic,
    nextTrack: handleNextTrack,
    prevTrack: handlePrevTrack,
    toggleMute: handleHudToggleMusicMute,
    musicVolume: handleHudMusicVolume,
    soundboardVolume: handleHudSoundboardVolume,
    ttsVolume: handleHudTtsVolume,
  });

  useEffect(() => {
    hudCommandHandlersRef.current = {
      playSound: handleHudPlaySound,
      pulseSound: (soundId: string) => {
        const matched = soundboardItems.find((s) => s.id === soundId);
        pulseHudSoundIndicator(soundId, matched?.durationSec);
      },
      toggleMusic: handleTogglePlayMusic,
      nextTrack: handleNextTrack,
      prevTrack: handlePrevTrack,
      toggleMute: handleHudToggleMusicMute,
      musicVolume: handleHudMusicVolume,
      soundboardVolume: handleHudSoundboardVolume,
      ttsVolume: handleHudTtsVolume,
    };
  });

  useEffect(() => {
    hudPausedRef.current = hudChatPaused;
  }, [hudChatPaused]);

  useEffect(() => {
    hudEventsRef.current = hudEvents;
  }, [hudEvents]);

  // Pemantauan level mikrofon dan mute/unmute Audio Mixer dijalankan langsung oleh NativeMicMonitor di Android.

  // Event native: panel yang dibuka/ditutup + perintah dari panel.
  useEffect(() => {
    if (!isNativeAndroidPlatform) return;

    let disposed = false;
    const handles: Array<{ remove: () => Promise<void> }> = [];

    void onHudPanelChanged((payload) => {
      if (disposed) return;
      const panel = (payload?.panel ?? null) as HudPanelId | null;
      setHudPanel(panel);
      if (panel === 'chat') setHudUnread(0);
    }).then((handle) => {
      if (!handle) return;
      if (disposed) void handle.remove();
      else handles.push(handle);
    });

    const reconcileNativeMusicHud = () => {
      void reconcileNativeSongRequestFromResume({
        forceFetchAfterPending: true,
        isDisposed: () => disposed,
      });
    };

    void onHudCommand((payload) => {
      if (disposed || !payload) return;

      const { action, id, value } = payload;
      const handlers = hudCommandHandlersRef.current;

      switch (action) {
        case 'hud.openPanel': {
          if (
            id === 'overview' ||
            id === 'chat' ||
            id === 'soundboard' ||
            id === 'music' ||
            id === 'mixer'
          ) {
            setHudPanel(id);
            if (id === 'chat' && !hudPausedRef.current) setHudUnread(0);
          }
          return;
        }
        case 'chat.tab':
          if (id) setHudChatTab(id as HudChatTab);
          setHudUnread(0);
          return;
        case 'chat.pause':
          setHudPausedSnapshot(hudEventsRef.current);
          setHudChatPaused(true);
          return;
        case 'chat.latest':
          setHudChatPaused(false);
          setHudPausedSnapshot(null);
          setHudUnread(0);
          return;
        case 'soundboard.play':
          if (id) {
            if (payload.handledByNative === true) handlers.pulseSound(id);
            else handlers.playSound(id);
          }
          return;
        case 'soundboard.volume':
        case 'mixer.sfx':
          handlers.soundboardVolume(Number(value) || 0);
          return;
        case 'tts.volume':
        case 'mixer.tts':
          handlers.ttsVolume(Number(value) || 0);
          return;
        case 'music.toggle':
          if (payload.handledByNative === true) reconcileNativeMusicHud();
          else handlers.toggleMusic();
          return;
        case 'music.next':
          // Next hanya dari streamer (HUD/aplikasi), tidak pernah dari chat viewer.
          if (payload.handledByNative === true) reconcileNativeMusicHud();
          else void handlers.nextTrack();
          return;
        case 'music.prev':
          if (payload.handledByNative === true) reconcileNativeMusicHud();
          else void handlers.prevTrack();
          return;
        case 'music.mute':
          if (payload.handledByNative === true) reconcileNativeMusicHud();
          else handlers.toggleMute();
          return;
        case 'music.volume':
        case 'mixer.music':
          handlers.musicVolume(Number(value) || 0);
          return;
        case 'mixer.micGain': {
          const clampedGain = Math.max(0, Math.min(200, Math.round(Number(value) || 0)));
          const prevGain = settingsRef.current.micGain ?? 100;
          if (clampedGain !== prevGain) {
            void handleUpdateSettings({
              ...settingsRef.current,
              micGain: clampedGain,
            });
          } else if (
            payload.handledByNative !== true &&
            isModeBOperatingMode(settingsRef.current.operatingMode) &&
            isModeBSessionActive(modeBStatusRef.current)
          ) {
            void setModeBMicConfig({
              muted: deckMicMutedRef.current,
              gainPercent: clampedGain,
            });
          }
          return;
        }
        case 'mic.mute': {
          const nextMuted =
            typeof value === 'number' ? value > 0 : !deckMicMutedRef.current;
          deckMicMutedRef.current = nextMuted;
          setDeckMicMuted(nextMuted);
          if (
            payload.handledByNative !== true &&
            isModeBOperatingMode(settingsRef.current.operatingMode) &&
            isModeBSessionActive(modeBStatusRef.current)
          ) {
            void setModeBMicConfig({
              muted: nextMuted,
              gainPercent: settingsRef.current.micGain ?? 100,
            });
          }
          return;
        }
        default:
          return;
      }
    }).then((handle) => {
      if (!handle) return;
      if (disposed) void handle.remove();
      else handles.push(handle);
    });

    // Setelah proses dibekukan sistem (HUD dipakai di atas aplikasi lain), model panel bisa
    // tertinggal. Native mengirim hudResync saat app kembali foreground; paksa kirim ulang
    // agar status musik, mic, dan event sesuai kondisi sebenarnya.
    void onHudResync(() => {
      if (disposed) return;
      hudLastModelRef.current = '';
      void tiktokLiveConnector.syncFromNative();
      void reconcileNativeSongRequestFromResume({ isDisposed: () => disposed });
      setHudResyncNonce((value) => value + 1);
    }).then((handle) => {
      if (!handle) return;
      if (disposed) void handle.remove();
      else handles.push(handle);
    });

    return () => {
      disposed = true;
      handles.forEach((handle) => {
        void handle.remove();
      });
    };
  }, [isNativeAndroidPlatform]);

  // Bangun model untuk panel mana pun dari state aplikasi yang sama (single source of truth).
  const buildHudModelFor = useCallback(
    (panel: HudPanelId): HudStateModel => {
      const chatEvents = hudChatPaused ? hudPausedSnapshot ?? hudEvents : hudEvents;
      const enabledQuickPanels: HudPanelId[] = [];
      if (settings.hudPanelChat !== false) enabledQuickPanels.push('chat');
      if (settings.hudPanelSoundboard !== false) enabledQuickPanels.push('soundboard');
      if (settings.hudPanelMusic !== false) enabledQuickPanels.push('music');
      if (settings.hudPanelMixer !== false) enabledQuickPanels.push('mixer');

      if (panel === 'overview') {
        const activeModeBRoute = modeBStatus.activeAudioRoute ?? settings.modeBAudioSource ?? 'mix';
        const effectiveModeBMicMuted = modeBStatus.micMuted ?? deckMicMuted;
        const effectiveModeBMicGain = modeBStatus.micGain ?? settings.micGain ?? 100;
        const effectiveOverviewMusicError =
          srState.lastError || (audioEngineState.currentTrackId ? audioEngineState.error : null);
        return buildOverviewModel({
          operatingMode: settings.operatingMode,
          modeASessionMode,
          connectionState: tiktokStatus.state,
          connectionMethod: tiktokStatus.connectionMethod,
          roomStatus: tiktokStatus.roomStatus,
          tiktokUsername: settings.tiktokUsername || tiktokStatus.username,
          viewerCount: tiktokStatus.viewerCount,
          totalLikeCount: tiktokStatus.totalLikeCount,
          events: hudEvents,
          unreadCount: hudUnread,
          tiktokErrorMessage: tiktokStatus.state === 'error' ? tiktokStatus.message : null,
          modeBStatus: modeBStatus.status,
          modeBMessage: modeBStatus.message,
          modeBBitrateKbps: modeBStatus.bitrateKbps,
          modeBOutputFps: modeBStatus.outputFps,
          modeBOutputWidth: modeBStatus.outputWidth,
          modeBOutputHeight: modeBStatus.outputHeight,
          modeBActiveRoute: activeModeBRoute,
          modeBAudioFallbackActive: modeBStatus.audioFallbackActive,
          modeBMicMuted: effectiveModeBMicMuted,
          modeBMicGain: effectiveModeBMicGain,
          modeBMicControlSupported: modeBStatus.micControlSupported,
          nowPlaying: effectiveNowPlayingSong
            ? {
                title: effectiveNowPlayingSong.title,
                artist: effectiveNowPlayingSong.artist,
                requester:
                  srState.currentTrack?.requester || effectiveNowPlayingSong.requesterName,
              }
            : null,
          musicIsPlaying: effectiveIsPlayingMusic,
          musicMuted: musicMuted || srState.muted,
          musicVolumePercent: Math.round(musicVolumeUnit * 100),
          sfxVolumePercent: Math.round(soundboardVolumeUnit * 100),
          ttsVolumePercent: Math.round(ttsVolumeUnit * 100),
          queueCount: combinedUnifiedQueue
            .filter(
              (item) =>
                item.status === 'approved' || item.status === 'pending' || item.status === 'playing'
            )
            .filter((item) => item.id !== effectiveNowPlayingSong?.id).length,
          musicErrorMessage: effectiveOverviewMusicError,
          enabledPanels: enabledQuickPanels,
        });
      }

      if (panel === 'chat') {
        return buildChatModel(
          chatEvents,
          hudChatTab,
          hudChatPaused,
          hudUnread,
          tiktokStatus.state,
          modeASessionMode
        );
      }
      if (panel === 'soundboard') {
        return buildSoundboardModel(
          soundboardItems.map((sound) => ({
            id: sound.id,
            name: sound.name,
            icon: sound.icon,
            isFavorite: sound.isFavorite,
            isQuickSlot: sound.isQuickSlot,
          })),
          hudPlayingSoundId,
          soundboardVolumeUnit,
          ttsVolumeUnit
        );
      }
      if (panel === 'music') {
        const isLiveTransportConnected =
          tiktokStatus.state === 'connected_direct' || tiktokStatus.state === 'connected_euler';
        const hasSrStatusOverride =
          Boolean(srState.currentTrack) ||
          srState.playbackStatus === 'searching' ||
          srState.playbackStatus === 'preparing' ||
          srState.playbackStatus === 'buffering' ||
          (!audioEngineState.currentTrackId &&
            (srState.playbackStatus === 'waiting_for_source' || srState.playbackStatus === 'error'));
        const effectiveHudPlaybackStatus = hasSrStatusOverride
          ? srState.playbackStatus
          : audioEngineState.currentTrackId
          ? audioEngineState.error
            ? 'error'
            : audioEngineState.isLoading
            ? 'preparing'
            : audioEngineState.isPlaying
            ? 'playing'
            : 'paused'
          : undefined;
        const effectiveHudError = hasSrStatusOverride
          ? srState.lastError
          : audioEngineState.currentTrackId
          ? audioEngineState.error
          : srState.lastError;
        return buildMusicModel({
          nowPlaying: effectiveNowPlayingSong
            ? {
                title: effectiveNowPlayingSong.title,
                artist: effectiveNowPlayingSong.artist,
                requester:
                  srState.currentTrack?.requester || effectiveNowPlayingSong.requesterName,
                provider: srState.currentTrack?.platform || effectiveNowPlayingSong.platform,
                licenseType: srState.currentTrack?.licenseType,
              }
            : null,
          isPlaying: effectiveIsPlayingMusic,
          muted: musicMuted || srState.muted,
          volume: Math.round(musicVolumeUnit * 100),
          queue: combinedUnifiedQueue
            .filter(
              (item) =>
                item.status === 'approved' || item.status === 'pending' || item.status === 'playing'
            )
            .filter((item) => item.id !== effectiveNowPlayingSong?.id)
            .slice(0, 6)
            .map((item) => ({ id: item.id, title: item.title, artist: item.artist })),
          requestSourceConnected:
            isLiveTransportConnected ||
            hudEventSourceStatus(hudEvents, tiktokStatus.state, modeASessionMode).tone === 'ok',
          playbackStatus: effectiveHudPlaybackStatus,
          errorMessage: effectiveHudError,
        });
      }
      if (isModeBOperatingMode(settings.operatingMode)) {
        const activeRoute = modeBStatus.activeAudioRoute ?? settings.modeBAudioSource ?? 'mix';
        const effectiveMicMuted = modeBStatus.micMuted ?? deckMicMuted;
        const effectiveMicGain = modeBStatus.micGain ?? settings.micGain ?? 100;
        const sessionActive = isModeBSessionActive(modeBStatus);
        if (activeRoute === 'microphone' || activeRoute === 'mix') {
          const isMix = activeRoute === 'mix';
          return buildMixerModel({
            available: false,
            metering: false,
            muted: effectiveMicMuted,
            level: 0,
            operatingMode: settings.operatingMode,
            activeAudioRoute: activeRoute,
            audioFallbackActive: modeBStatus.audioFallbackActive,
            micGain: effectiveMicGain,
            micControlSupported: modeBStatus.micControlSupported,
            reason: !sessionActive
              ? 'Encoder Mode B standby. Nilai mute & gain akan diterapkan saat sesi dimulai.'
              : effectiveMicMuted
              ? isMix
                ? 'Mikrofon di-mute pada rute Campuran; audio internal perangkat tetap aktif.'
                : 'Mikrofon encoder RTMP Mode B sedang di-mute.'
              : isMix
                ? `Rute Campuran aktif: audio internal tetap penuh, mic gain ${effectiveMicGain}%.`
                : `Mikrofon aktif pada encoder RTMP Mode B (gain ${effectiveMicGain}%).`,
            musicVolume: Math.round(musicVolumeUnit * 100),
            sfxVolume: Math.round(soundboardVolumeUnit * 100),
            ttsVolume: Math.round(ttsVolumeUnit * 100),
          });
        }
        return buildMixerModel({
          available: false,
          metering: false,
          muted: false,
          level: 0,
          operatingMode: settings.operatingMode,
          activeAudioRoute: activeRoute,
          audioFallbackActive: modeBStatus.audioFallbackActive,
          micGain: effectiveMicGain,
          micControlSupported: false,
          reason: 'Siaran Mode B merekam audio internal perangkat (mikrofon nonaktif).',
          musicVolume: Math.round(musicVolumeUnit * 100),
          sfxVolume: Math.round(soundboardVolumeUnit * 100),
          ttsVolume: Math.round(ttsVolumeUnit * 100),
        });
      }
      return buildMixerModel({
        available: false,
        metering: false,
        muted: false,
        level: 0,
        operatingMode: settings.operatingMode,
        musicVolume: Math.round(musicVolumeUnit * 100),
        sfxVolume: Math.round(soundboardVolumeUnit * 100),
        ttsVolume: Math.round(ttsVolumeUnit * 100),
      });
    },
    [
      hudChatPaused,
      hudPausedSnapshot,
      hudEvents,
      hudChatTab,
      hudUnread,
      tiktokStatus.state,
      tiktokStatus.connectionMethod,
      tiktokStatus.roomStatus,
      tiktokStatus.username,
      tiktokStatus.viewerCount,
      tiktokStatus.totalLikeCount,
      tiktokStatus.message,
      modeASessionMode,
      soundboardItems,
      hudPlayingSoundId,
      soundboardVolumeUnit,
      ttsVolumeUnit,
      effectiveNowPlayingSong,
      effectiveIsPlayingMusic,
      musicMuted,
      srState.muted,
      musicVolumeUnit,
      combinedUnifiedQueue,
      srState.playbackStatus,
      srState.lastError,
      srState.currentTrack,
      audioEngineState.currentTrackId,
      audioEngineState.error,
      audioEngineState.isLoading,
      audioEngineState.isPlaying,
      settings.operatingMode,
      settings.modeBAudioSource,
      settings.micGain,
      settings.tiktokUsername,
      settings.hudPanelChat,
      settings.hudPanelSoundboard,
      settings.hudPanelMusic,
      settings.hudPanelMixer,
      modeBStatus,
      deckMicMuted,
    ]
  );

  // Kirim snapshot SEMUA panel, bukan hanya panel aktif. Native menyimpan tiap panel sehingga
  // panel mana pun tetap dapat digambar ketika WebView ditangguhkan Android di background.
  const sendHudSnapshot = useCallback(() => {
    if (!isNativeAndroidPlatform) return;
    const panels = {
      overview: buildHudModelFor('overview'),
      chat: buildHudModelFor('chat'),
      soundboard: buildHudModelFor('soundboard'),
      music: buildHudModelFor('music'),
      mixer: buildHudModelFor('mixer'),
    };
    const serializedPanels = JSON.stringify(panels);
    if (serializedPanels === hudLastModelRef.current) return;
    hudLastModelRef.current = serializedPanels;
    const snapshot = buildHudSnapshot(panels);
    void pushHudState(snapshot);
  }, [buildHudModelFor, isNativeAndroidPlatform]);

  useEffect(() => {
    if (!isNativeAndroidPlatform) return;
    const timer = window.setTimeout(sendHudSnapshot, 180);
    return () => window.clearTimeout(timer);
  }, [sendHudSnapshot, hudResyncNonce, isNativeAndroidPlatform]);

  // Kirim snapshot tepat sebelum WebView dijeda agar cache native lengkap saat background.
  useEffect(() => {
    if (!isNativeAndroidPlatform) return;
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') sendHudSnapshot();
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => document.removeEventListener('visibilitychange', onVisibilityChange);
  }, [sendHudSnapshot, isNativeAndroidPlatform]);

  useEffect(() => {
    return () => {
      if (hudSoundTimerRef.current !== null) window.clearTimeout(hudSoundTimerRef.current);
    };
  }, []);

  const isFullscreenStudioWorkspace =
    !loading && activeNav === 'studio' && legacySubview === null && isStudioFullscreen;

  // Sembunyikan StatusBar atas Android saat workspace editing Studio aktif, pulihkan saat keluar
  useEffect(() => {
    if (!(Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android')) return;
    if (isFullscreenStudioWorkspace) {
      void StatusBar.hide().catch(() => {});
    } else {
      void StatusBar.show().catch(() => {});
    }
  }, [isFullscreenStudioWorkspace]);

  // Pastikan StatusBar dipulihkan jika root App unmount
  useEffect(() => {
    return () => {
      if (Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android') {
        void StatusBar.show().catch(() => {});
      }
    };
  }, []);

  if (loading) {
    return (
      <div className="min-h-screen bg-[var(--app-bg)] flex flex-col items-center justify-center space-y-4 px-6">
        <div className="w-14 h-14 rounded-2xl bg-[var(--app-surface)] border border-[var(--app-accent-border)] flex items-center justify-center shadow-[var(--app-shadow)]">
          <Radio className="w-6 h-6 text-[var(--app-accent-text)]" />
        </div>
        <div className="text-center space-y-1">
          <div className="font-display text-sm font-extrabold text-[var(--app-text)] tracking-wider">
            SYNTXRR STREAM
          </div>
          <div className="text-xs text-[var(--app-text-muted)]">
            Memuat lingkungan Mobile Streaming Studio...
          </div>
        </div>
      </div>
    );
  }

  const modeAHonestStatus = buildModeAHonestStatus({
    account: tiktokAccount,
    connector: tiktokStatus,
    companionRunning,
    sessionMode: modeASessionMode,
  });

  const modeBHeaderLabel = (() => {
    switch (modeBStatus.status) {
      case 'live':
        return `Mode B LIVE${modeBStatus.bitrateKbps > 0 ? ` • ${modeBStatus.bitrateKbps} kbps` : ''}`;
      case 'host_wait':
        return 'Mode B LIVE • Layar Tunggu';
      case 'starting':
      case 'connecting':
        return 'Mode B Menyambungkan…';
      case 'reshare_waiting':
        return 'Mode B LIVE • Menunggu Layar';
      case 'resharing':
        return 'Mode B Menyambungkan Layar…';
      case 'stopping':
        return 'Mode B Menghentikan…';
      case 'capture_lost':
        return 'Mode B Capture Terputus';
      case 'error':
        return 'Mode B Error';
      case 'disconnected':
        return 'Mode B Terputus';
      case 'stopped':
      case 'idle':
      default:
        return 'Mode B Standby';
    }
  })();

  const modeBHeaderTone: 'ok' | 'warn' | 'error' | 'off' =
    modeBStatus.status === 'live' && modeBStatus.isStreaming
      ? 'ok'
      : modeBStatus.status === 'host_wait' ||
          modeBStatus.status === 'reshare_waiting' ||
          modeBStatus.status === 'starting' ||
          modeBStatus.status === 'connecting' ||
          modeBStatus.status === 'resharing' ||
          modeBStatus.status === 'stopping'
        ? 'warn'
        : modeBStatus.status === 'error' || modeBStatus.status === 'capture_lost'
          ? 'error'
          : 'off';

  const headerStatusLabel = isModeAOperatingMode(settings.operatingMode)
    ? companionRunning || modeASessionMode !== 'inactive'
      ? `${modeAHonestStatus.modeASession.label} • ${modeAHonestStatus.eventTransport.label}`
      : modeAHonestStatus.accountLinked.tone === 'ok'
      ? `Akun: ${modeAHonestStatus.accountLinked.label} • Sesi Nonaktif`
      : 'Sesi Mode A Nonaktif'
    : modeBHeaderLabel;

  const headerStatusTone: 'ok' | 'warn' | 'error' | 'off' = isModeAOperatingMode(
    settings.operatingMode
  )
    ? modeAHonestStatus.eventTransport.tone === 'ok'
      ? 'ok'
      : modeAHonestStatus.eventTransport.tone === 'error'
      ? 'error'
      : companionRunning || modeASessionMode !== 'inactive'
      ? 'warn'
      : 'off'
    : modeBHeaderTone;

  return (
    <I18nProvider language={settings.language || 'id-ID'}>
      <div
        className={`bg-[var(--app-bg)] text-[var(--app-text)] flex flex-col font-sans overflow-x-clip ${
          isFullscreenStudioWorkspace ? 'h-[100dvh] overflow-hidden' : 'min-h-screen'
        }`}
      >
      {/* Top Header Bar (hidden during fullscreen Studio editing workspace) */}
      {!isFullscreenStudioWorkspace && (
        <Header
          activeNav={activeNav}
          activePreset={activePreset}
          honestStatusLabel={headerStatusLabel}
          honestStatusTone={headerStatusTone}
          onNavigate={handleNavigate}
        />
      )}

      {/* First-Launch Android Permission Setup Modal */}
      {isPermissionOnboardingOpen && (() => {
        const isEnglishUi = settings.language === 'en-US';
        const cameraNeeded = isCameraPermissionNeededForConfig({
          operatingMode: settings.operatingMode,
          elements: studioElements,
          activePreset,
        });
        const snap = permissionSnapshot;
        const renderStatusLabel = (kind: PermissionStatusKind | 'per_session_prompt') => {
          if (kind === 'per_session_prompt') {
            return {
              text: isEnglishUi ? 'Per-Session Prompt' : 'Diminta Tiap Mulai Mode B',
              color: 'var(--app-text-secondary)',
              bg: 'var(--app-surface-muted)',
              border: 'var(--app-border)',
            };
          }
          if (kind === 'granted') {
            return {
              text: isEnglishUi ? 'Granted' : 'Granted / Diizinkan',
              color: 'var(--app-ok)',
              bg: 'var(--app-ok-soft)',
              border: 'color-mix(in srgb, var(--app-ok) 40%, transparent)',
            };
          }
          if (kind === 'requires_android_settings') {
            return {
              text: isEnglishUi ? 'Requires Android Settings' : 'Requires Android Settings',
              color: 'var(--app-warn)',
              bg: 'var(--app-warn-soft)',
              border: 'color-mix(in srgb, var(--app-warn) 45%, transparent)',
            };
          }
          if (kind === 'web_only') {
            return {
              text: isEnglishUi ? 'Android APK Only' : 'Khusus APK Android',
              color: 'var(--app-text-muted)',
              bg: 'var(--app-surface-muted)',
              border: 'var(--app-border)',
            };
          }
          return {
            text: isEnglishUi ? 'Not Granted' : 'Not Granted / Belum Diizinkan',
            color: 'var(--app-warn)',
            bg: 'var(--app-warn-soft)',
            border: 'color-mix(in srgb, var(--app-warn) 45%, transparent)',
          };
        };

        const permissionRows: Array<{
          id: string;
          title: string;
          reason: string;
          status: PermissionStatusKind | 'per_session_prompt';
        }> = [
          {
            id: 'overlay',
            title: isEnglishUi
              ? 'Display Over Other Apps (Overlay)'
              : 'Tampilkan di Atas Aplikasi Lain (Overlay)',
            reason: isEnglishUi
              ? 'Required by Mode A & Mode B so Floating HUD controls remain accessible over TikTok LIVE or games.'
              : 'Diperlukan Mode A & Mode B agar Floating HUD tetap tampil di atas TikTok LIVE atau game.',
            status: snap?.overlay ?? (isNativeAndroidPlatform ? 'requires_android_settings' : 'web_only'),
          },
          {
            id: 'microphone',
            title: isEnglishUi ? 'Microphone (Audio Capture)' : 'Mikrofon (Perekaman Audio)',
            reason: isEnglishUi
              ? 'Required in Mode B to capture broadcast audio (Mixed, Internal Audio, or Microphone).'
              : 'Diperlukan di Mode B untuk menangkap audio siaran (Campuran, Audio Internal, atau Mikrofon).',
            status: snap?.microphone ?? (isNativeAndroidPlatform ? 'not_granted' : 'web_only'),
          },
          {
            id: 'notifications',
            title: isEnglishUi ? 'Notifications (Android 13+)' : 'Notifikasi (Android 13+)',
            reason: isEnglishUi
              ? 'Shows active foreground streaming status and alerts if capture or connection is interrupted.'
              : 'Menampilkan status siaran latar depan dan peringatan jika capture atau koneksi terputus.',
            status: snap?.notifications ?? (isNativeAndroidPlatform ? 'not_granted' : 'web_only'),
          },
          {
            id: 'camera',
            title: isEnglishUi ? 'Camera (Conditional)' : 'Kamera (Opsional / Sesuai Scene)',
            reason: cameraNeeded
              ? isEnglishUi
                ? 'Active Studio scene uses a visible Camera element in Mode B.'
                : 'Scene Studio aktif memakai elemen Kamera pada Mode B.'
              : isEnglishUi
              ? 'Only requested if your Studio scene includes a visible Camera element in Mode B.'
              : 'Hanya diminta jika scene Studio Anda memakai elemen Kamera di Mode B.',
            status: snap?.camera ?? (isNativeAndroidPlatform ? 'not_granted' : 'web_only'),
          },
          {
            id: 'screen_capture',
            title: isEnglishUi ? 'Screen Capture (MediaProjection)' : 'Tangkapan Layar (MediaProjection)',
            reason: isEnglishUi
              ? 'Android requires a fresh system consent prompt each time Mode B broadcast starts.'
              : 'Sistem Android selalu meminta persetujuan tiap kali Anda memulai siaran Mode B.',
            status: 'per_session_prompt',
          },
        ];

        const allCoreGranted =
          snap?.overlay === 'granted' &&
          snap?.microphone === 'granted' &&
          snap?.notifications === 'granted' &&
          (!cameraNeeded || snap?.camera === 'granted');

        const handleRunOnboardingSetup = async () => {
          setOnboardingNotes([]);
          setOnboardingBusyStep('checking');
          try {
            const res = await runSequentialPermissionSetup(permissionAdapterRef.current, {
              cameraNeededInScene: cameraNeeded,
              onProgress: (step, latestSnap) => {
                setOnboardingBusyStep(step);
                setPermissionSnapshot(latestSnap);
              },
            });
            setPermissionSnapshot(res.snapshot);
            setOnboardingNotes(res.missingSummary);
            if (
              !res.openedOverlaySettings &&
              res.snapshot.overlay === 'granted' &&
              res.snapshot.microphone === 'granted' &&
              res.snapshot.notifications === 'granted' &&
              (!cameraNeeded || res.snapshot.camera === 'granted')
            ) {
              markPermissionOnboardingCompleted({ skipped: false });
              showInAppNotice({
                tone: 'success',
                title: isEnglishUi ? 'Permissions Ready' : 'Izin Siap',
                message: isEnglishUi
                  ? 'All core Android permissions are verified and ready.'
                  : 'Seluruh izin inti Android sudah aktif dan siap digunakan.',
              });
            }
          } finally {
            setOnboardingBusyStep(null);
          }
        };

        const handleFinishOrSkipOnboarding = (skipped: boolean) => {
          markPermissionOnboardingCompleted({ skipped });
          setIsPermissionOnboardingOpen(false);
          if (skipped && !allCoreGranted) {
            showInAppNotice({
              tone: 'info',
              title: isEnglishUi ? 'Permission Setup Skipped' : 'Penyiapan Izin Dilewati',
              message: isEnglishUi
                ? 'Required permissions will be requested automatically when you tap Start LIVE.'
                : 'Izin yang belum aktif akan diminta otomatis saat Anda menekan Mulai LIVE.',
            });
          }
        };

        return (
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="first-launch-perm-title"
            className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4 overflow-y-auto"
          >
            <div className="bg-[var(--app-surface)] border border-[var(--app-border-strong)] rounded-2xl max-w-lg w-full p-5 sm:p-6 shadow-[var(--app-shadow)] space-y-4 my-auto">
              <div className="space-y-1">
                <h2
                  id="first-launch-perm-title"
                  className="font-display text-base sm:text-lg font-bold text-[var(--app-text)]"
                >
                  {isEnglishUi ? 'Prepare Android Permissions' : 'Siapkan Izin Perangkat SYNTXRR'}
                </h2>
                <p className="text-xs text-[var(--app-text-secondary)] leading-relaxed">
                  {isEnglishUi
                    ? 'Grant permissions now so Floating HUD and LIVE streaming start smoothly without interruption.'
                    : 'Aktifkan izin yang diperlukan sekarang agar Floating HUD dan sesi LIVE berjalan lancar saat Anda menekan Mulai LIVE.'}
                </p>
              </div>

              <div className="space-y-2">
                {permissionRows.map((row) => {
                  const badge = renderStatusLabel(row.status);
                  return (
                    <div
                      key={row.id}
                      className="p-3 rounded-xl bg-[var(--app-surface-muted)] border border-[var(--app-border)] space-y-1"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-bold text-[var(--app-text)] min-w-0">
                          {row.title}
                        </span>
                        <span
                          className="px-2 py-0.5 rounded-md border text-[10px] font-mono-num font-bold shrink-0"
                          style={{
                            color: badge.color,
                            backgroundColor: badge.bg,
                            borderColor: badge.border,
                          }}
                        >
                          {badge.text}
                        </span>
                      </div>
                      <p className="text-[11px] text-[var(--app-text-muted)] leading-relaxed">
                        {row.reason}
                      </p>
                    </div>
                  );
                })}
              </div>

              {onboardingNotes.length > 0 && (
                <div
                  role="status"
                  className="p-3 rounded-xl border text-[11px] space-y-1 leading-relaxed"
                  style={{
                    backgroundColor: 'var(--app-warn-soft)',
                    borderColor: 'color-mix(in srgb, var(--app-warn) 45%, transparent)',
                    color: 'var(--app-text-secondary)',
                  }}
                >
                  {onboardingNotes.map((note, idx) => (
                    <div key={idx}>• {note}</div>
                  ))}
                </div>
              )}

              <div className="flex flex-col sm:flex-row gap-2.5 pt-1">
                <button
                  type="button"
                  disabled={onboardingBusyStep !== null}
                  onClick={() => void handleRunOnboardingSetup()}
                  className="btn-press flex-1 min-h-[44px] py-2.5 px-4 rounded-xl bg-[var(--app-accent)] hover:bg-[var(--app-accent-hover)] text-[var(--app-accent-ink)] text-xs font-bold disabled:opacity-50"
                >
                  {onboardingBusyStep !== null
                    ? isEnglishUi
                      ? 'Checking Permissions…'
                      : 'Menyiapkan Izin…'
                    : isEnglishUi
                    ? 'Prepare Permissions'
                    : 'Siapkan Izin'}
                </button>
                <button
                  type="button"
                  disabled={onboardingBusyStep !== null}
                  onClick={() => handleFinishOrSkipOnboarding(!allCoreGranted)}
                  className="btn-press flex-1 min-h-[44px] py-2.5 px-4 rounded-xl bg-[var(--app-surface-elevated)] hover:bg-[var(--app-surface-hover)] border border-[var(--app-border-strong)] text-[var(--app-text)] text-xs font-semibold disabled:opacity-50"
                >
                  {allCoreGranted
                    ? isEnglishUi
                      ? 'Done'
                      : 'Selesai'
                    : isEnglishUi
                    ? 'Skip for Now'
                    : 'Lewati untuk Sekarang'}
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      {/* In-app Confirmation Modal (Mode Switch, Confirm End Live & Reset Defaults) */}
      {pendingConfirmModal && (
        <div
          role="dialog"
          aria-modal="true"
          className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4"
        >
          <div className="bg-[var(--app-surface)] border border-[var(--app-border-strong)] rounded-2xl max-w-md w-full p-5 sm:p-6 shadow-[var(--app-shadow)] space-y-4">
            <h3 className="text-base font-bold text-[var(--app-text)] font-display">
              {pendingConfirmModal.title}
            </h3>
            <p className="text-xs sm:text-sm text-[var(--app-text-secondary)] leading-relaxed">
              {pendingConfirmModal.message}
            </p>
            <div className="flex flex-col sm:flex-row gap-2.5 pt-1">
              <button
                type="button"
                onClick={() => setPendingConfirmModal(null)}
                className="flex-1 min-h-[44px] py-2.5 px-4 rounded-xl bg-[var(--app-surface-elevated)] hover:bg-[var(--app-surface-hover)] border border-[var(--app-border)] text-[var(--app-text)] text-xs font-semibold transition-colors"
              >
                Batal
              </button>
              <button
                type="button"
                onClick={() => {
                  const action = pendingConfirmModal.onConfirm;
                  setPendingConfirmModal(null);
                  void action();
                }}
                className={`flex-1 min-h-[44px] py-2.5 px-4 rounded-xl text-xs font-bold transition-colors ${
                  pendingConfirmModal.tone === 'danger'
                    ? 'bg-rose-600 hover:bg-rose-500 text-white'
                    : 'bg-[var(--app-accent)] hover:bg-[var(--app-accent-hover)] text-[var(--app-accent-ink)]'
                }`}
              >
                {pendingConfirmModal.confirmLabel}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Floating Alert Banner Overlay */}
      <AlertBannerOverlay
        currentAlert={activeFloatingAlert}
        onDismiss={handleDismissAlert}
      />

      {/* Mode A / Mode B Launcher Preview Modal */}
      <ModeLauncherModal
        isOpen={isModeModalOpen}
        onClose={() => setIsModeModalOpen(false)}
        currentMode={settings.operatingMode}
        settings={settings}
        onSelectMode={handleSelectMode}
      />

      {/* Main Content Area */}
      <main
        className={
          isFullscreenStudioWorkspace
            ? 'flex-1 w-full h-full min-h-0 flex flex-col overflow-hidden pt-safe pb-safe pl-[env(safe-area-inset-left,0px)] pr-[env(safe-area-inset-right,0px)]'
            : 'flex-1 max-w-6xl w-full mx-auto px-2.5 pt-3.5 pb-20 sm:px-6 sm:pt-5 lg:px-8 xl:pb-8'
        }
      >
        {modeBNoticeBanner && (
          <div
            role="status"
            className={`${
              isFullscreenStudioWorkspace ? 'mx-2 mt-1.5 mb-1 p-2' : 'mb-3 p-2.5 sm:p-3'
            } rounded-xl border text-xs flex items-center justify-between gap-3 anim-pop-in shrink-0`}
            style={{
              backgroundColor: 'var(--app-warn-soft)',
              borderColor: 'color-mix(in srgb, var(--app-warn) 45%, transparent)',
              color: 'var(--app-text)',
            }}
          >
            <span className="leading-relaxed">{modeBNoticeBanner}</span>
            <button
              type="button"
              onClick={() => setModeBNoticeBanner(null)}
              className="btn-press min-h-[40px] min-w-[40px] px-3 rounded-lg bg-[var(--app-surface)] border border-[var(--app-border)] text-xs font-semibold text-[var(--app-text)] hover:bg-[var(--app-surface-hover)] shrink-0"
            >
              Tutup
            </button>
          </div>
        )}

        <div
          key={`${activeNav}:${legacySubview || 'root'}`}
          className={`anim-view-enter ${isFullscreenStudioWorkspace ? 'flex-1 min-h-0 flex flex-col' : ''}`}
        >
          {activeNav === 'dashboard' && (
            <DashboardView
              settings={settings}
              activePreset={activePreset}
              integrations={integrations}
              tiktokAccount={tiktokAccount}
              tiktokStatus={tiktokStatus}
              companionRunning={companionRunning}
              modeASessionMode={modeASessionMode}
              modeBStatus={modeBStatus}
              isModeBActionPending={isModeBActionPending || isStartGatePending}
              modeBNotificationWarning={modeBNotificationWarning}
              isHudVisible={isHudVisible}
              isStartGatePending={isStartGatePending}
              permissionGateNotice={permissionGateNotice}
              permissionSnapshot={permissionSnapshot}
              onRefreshPermissionSnapshot={refreshPermissionSnapshotNow}
              onOpenPermissionSetup={() => {
                void refreshPermissionSnapshotNow();
                setOnboardingNotes([]);
                setIsPermissionOnboardingOpen(true);
              }}
              onStartModeBStream={handleStartModeBStream}
              onStopModeBStream={handleStopModeBStream}
              onRequestModeBReshare={handleRequestModeBReshare}
              onToggleModeBHostWait={handleToggleModeBHostWait}
              onUpdateSettings={handleUpdateSettings}
              onStartModeAWithConnection={handleStartModeAWithConnection}
              onStartModeAWithoutConnection={handleStartModeAWithoutConnection}
              onStopModeASession={handleStopModeASession}
              onOpenTikTokConnection={handleOpenTikTokConnection}
              onSelectMode={handleSelectMode}
              onNavigate={handleNavigate}
            />
          )}

          {activeNav === 'studio' && legacySubview === 'sources' && (
            <SourcesLibraryView
              existingElements={studioElements}
              onAddElementToStudio={handleAddSingleElementToStudio}
              onNavigateToStudio={() => handleNavigate('studio')}
            />
          )}

          {activeNav === 'studio' && legacySubview === 'presets' && (
            <PresetManagerView
              presets={presets}
              activePresetId={activePresetId}
              isModeBMutationLocked={isModeBMutationLocked}
              onSelectPreset={handleSelectPreset}
              onCreatePreset={handleCreatePreset}
              onCanImportPreset={guardModeBStructuralPresetAction}
              onDuplicatePreset={handleDuplicatePreset}
              onDeletePreset={handleDeletePreset}
              onRenamePreset={handleRenamePreset}
              onToggleFavorite={handleToggleFavoritePreset}
              onNavigateToStudio={() => handleNavigate('studio')}
            />
          )}

          {activeNav === 'studio' && legacySubview === 'marketplace' && (
            <MarketplaceView
              items={marketplaceItems}
              onInstallElements={handleInstallMarketplaceElements}
              onNavigateToStudio={() => handleNavigate('studio')}
            />
          )}

          {activeNav === 'studio' && legacySubview === null && (
            <StudioView
              elements={studioElements}
              canvasOrientation={settings.canvasOrientation}
              onChangeOrientation={handleOrientationChange}
              onUpdateElements={handleUpdateStudioElements}
              onSaveActivePreset={handleSaveActivePreset}
              onSaveAsPreset={handleSaveCanvasAsPreset}
              saveState={studioSaveState}
              presets={presets}
              activePresetId={activePresetId}
              activePreset={activePreset}
              onUpdateActivePreset={handleUpdateActivePresetMetadata}
              onSelectPreset={handleSelectPreset}
              onCreatePreset={handleCreatePreset}
              onDuplicatePreset={handleDuplicatePreset}
              onDeletePreset={handleDeletePreset}
              onToggleFavoritePreset={handleToggleFavoritePreset}
              onRenamePreset={handleRenamePreset}
              marketplaceItems={marketplaceItems}
              onInstallMarketplaceElements={handleInstallMarketplaceElements}
              isModeBSelected={isModeBSelected}
              modeBStatus={modeBStatus}
              isModeBMutationLocked={isModeBMutationLocked}
              isModeBActionPending={isModeBActionPending}
              onApplyLiveSceneToModeB={handleApplyLiveSceneToModeB}
              onUpdatePresetModeBSettings={handleUpdatePresetModeBSettings}
              onFullscreenWorkspaceChange={setIsStudioFullscreen}
            />
          )}

          {activeNav === 'live_center' && legacySubview === 'music' && (
            <MusicCenterView
              // Stage 1 Backwards Compatible Props
              songRequests={songRequests}
              nowPlayingSong={effectiveNowPlayingSong}
              isPlaying={effectiveIsPlayingMusic}
              onTogglePlay={handleTogglePlayMusic}
              onNextTrack={handleNextTrack}
              onPrevTrack={handlePrevTrack}
              onAddSongRequest={handleAddSongRequest}
              onDeleteRequest={handleDeleteSongRequest}
              onLoadPresetPack={handleLoadPresetPack}
              onSetNowPlaying={handleSetNowPlaying}
              // Stage 2 Upgraded Props
              unifiedQueue={combinedUnifiedQueue}
              onUpdateUnifiedQueue={handleUpdateUnifiedQueue}
              localTracksMeta={localTracksMeta}
              localFilesMap={localFilesMap}
              onAddLocalFiles={handleAddLocalFiles}
              onRemoveLocalTrack={handleRemoveLocalTrack}
              onResolveLocalFile={resolveLocalAudioFile}
              settings={settings}
              onNavigateToSettings={() => handleNavigate('settings')}
              onUpdateSpotifyToken={handleUpdateSpotifyToken}
              songRequestState={srState}
              onRequeueHistoryItem={(historyId) =>
                songRequestEngine.requeueFromHistory(historyId, 'Streamer')
              }
              musicMuted={musicMuted || srState.muted}
              onToggleMusicMute={handleHudToggleMusicMute}
              musicVolumePercent={unitVolumeToPercent(settings.audioVolume, 0.85)}
              onMusicVolumeChange={handleHudMusicVolume}
            />
          )}

          {activeNav === 'live_center' && legacySubview === null && (
            <LiveCenterView
              ttsConfig={ttsConfig}
              onUpdateTTSConfig={handleUpdateTTSConfig}
              soundboardItems={soundboardItems}
              soundboardVolume={soundboardVolumeUnit}
              onSoundboardItemsChange={async (items) => {
                await StorageService.saveSoundboard(items);
                setSoundboardItems(items);
              }}
            />
          )}

          {activeNav === 'integrations' && (
            <IntegrationsView
              integrations={integrations}
              onUpdateIntegrations={handleUpdateIntegrations}
              settings={settings}
              onUpdateSettings={handleUpdateSettings}
              tiktokStatus={tiktokStatus}
              tiktokAccount={tiktokAccount}
              companionRunning={companionRunning}
              modeASessionMode={modeASessionMode}
              openTikTokSettingsNonce={openTikTokSettingsNonce}
              onSaveTikTokTargetUsername={handleSaveTikTokTargetUsername}
              onLoginTikTok={handleLoginTikTok}
              onUnlinkTikTok={handleUnlinkTikTok}
              onUpdateTikTokConnectionPrefs={handleUpdateTikTokConnectionPrefs}
              onConnectTikTok={handleConnectTikTok}
              onDisconnectTikTok={handleDisconnectTikTok}
            />
          )}

          {activeNav === 'settings' && (
            <SettingsView
              settings={settings}
              onUpdateSettings={handleUpdateSettings}
              onExportData={handleExportData}
              onImportData={handleImportData}
              onResetDefaults={handleResetDefaults}
            />
          )}

          {activeNav === 'remote_deck' && (
            <StreamDeckView
              settings={settings}
              activePreset={activePreset}
              presets={presets}
              operatingMode={settings.operatingMode}
              onSelectPreset={handleSelectPreset}
              onSelectMode={handleSelectMode}
              onToggleLive={handleDeckToggleLive}
              onToggleMicMute={handleDeckToggleMicMute}
              onToggleAudioMute={handleHudToggleMusicMute}
              onToggleOverlayHud={handleDeckToggleOverlayHud}
              onTriggerEmergencyBlank={handleDeckEmergencyBlank}
              onTriggerEvent={handleSimulateEventFromDeck}
              onPlaySound={handlePlaySoundFromDeck}
              onToggleMusic={handleTogglePlayMusic}
              onSkipMusic={handleNextTrack}
              onPrevMusic={handlePrevTrack}
              isStreaming={isLiveForDeck}
              streamDurationSec={streamDurationSec}
              liveBitrateKbps={modeBStatus.bitrateKbps || undefined}
              viewerCount={tiktokStatus.viewerCount}
              micMuted={deckMicMuted}
              overlayActive={isNativeAndroidPlatform ? isHudVisible : isHudPanelOpen}
              musicMuted={musicMuted || srState.muted}
              musicNowPlaying={
                effectiveNowPlayingSong
                  ? `${effectiveNowPlayingSong.title} — ${effectiveNowPlayingSong.artist}`
                  : undefined
              }
              musicIsPlaying={effectiveIsPlayingMusic}
            />
          )}
        </div>
      </main>

      {/* Mobile Bottom Navigation Bar (hidden during fullscreen Studio editing workspace) */}
      {!isFullscreenStudioWorkspace && (
        <BottomNav
          activeNav={activeNav}
          onNavigate={handleNavigate}
        />
      )}

      {/* Fallback web: overlay native hanya ada di Android. Di Android toolbar/panel
          digambar langsung oleh FloatingHudManager di atas aplikasi lain. */}
      {!isNativeAndroidPlatform && (
      <FloatingHudPanel
        open={isHudPanelOpen}
        onClose={() => setIsHudPanelOpen(false)}
        bubbleSide={(settings.hudPosition ?? 'right') as 'left' | 'right'}
        includeOverview={settings.hudPanelOverview !== false}
        enabledPanels={hudPanels}
        alerts={alertHistory}
        sounds={soundboardItems}
        onPlaySound={handlePlaySoundFromDeck}
        nowPlaying={effectiveNowPlayingSong}
        isPlayingMusic={effectiveIsPlayingMusic}
        onTogglePlayMusic={handleTogglePlayMusic}
        onPrevTrack={() => {
          void handlePrevTrack();
        }}
        onNextTrack={() => {
          void handleNextTrack();
        }}
        musicMuted={musicMuted || srState.muted}
        onToggleMusicMute={handleHudToggleMusicMute}
        musicVolumePercent={unitVolumeToPercent(settings.audioVolume, 0.85)}
        onMusicVolumeChange={handleHudMusicVolume}
        songRequestState={srState}
        queueCount={combinedUnifiedQueue.filter((s) => s.status === 'approved' || s.status === 'pending').length}
        masterVolume={unitVolumeToPercent(settings.audioVolume, 0.85)}
        soundboardVolume={unitVolumeToPercent(settings.soundboardVolume, 0.85)}
        ttsVolume={unitVolumeToPercent(ttsConfig.volume, 0.9)}
        onTtsVolumeChange={handleHudTtsVolume}
        micGain={Math.max(0, Math.min(200, Math.round(settings.micGain ?? 100)))}
        micMuted={modeBStatus.micMuted ?? deckMicMuted}
        onToggleMicMute={() => {
          void handleDeckToggleMicMute();
        }}
        onMixerChange={handleHudMixerChange}
        operatingMode={settings.operatingMode}
        modeASessionMode={modeASessionMode}
        tiktokStatus={tiktokStatus}
        tiktokUsername={settings.tiktokUsername || tiktokStatus.username}
        modeBStatus={modeBStatus}
        modeBAudioSource={modeBStatus.activeAudioRoute ?? settings.modeBAudioSource ?? 'mix'}
        unreadCount={hudUnread}
        isNativeAndroid={isNativeAndroidPlatform}
        companionRunning={companionRunning}
        onToggleCompanion={() => {
          void handleToggleCompanion();
        }}
        onOpenSettingsPage={() => {
          setIsHudPanelOpen(false);
          handleNavigate('settings');
        }}
      />
      )}
      </div>
      <InAppNoticeBanner />
    </I18nProvider>
  );
}
