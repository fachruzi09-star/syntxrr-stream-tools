// Regression test suite covering P0 and P1 audit fixes.
// Run via: bun run src/services/__tests__/auditFixesRegression.test.ts

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { PluginListenerHandle } from '@capacitor/core';
import { streamEventBus } from '../eventBus';
import type {
  NativeTikTokRawEventPayload,
  NativeTikTokReplaySnapshot,
  NativeTikTokStatePayload,
} from '../nativeCompanionBridge';
import {
  SongRequestEngine,
  isPlayableSongRequestItem,
  type NativeAudioBridgeAdapter,
  type SongRequestItem,
} from '../songRequestEngine';
import { TikTokLiveConnector, type TikTokTransportAdapter } from '../tiktokLiveConnector';
import { dispatchSoundboard } from '../soundboardDispatcher';
import { buildMixerModel, buildMusicModel } from '../hudController';
import { resolveFloatingHudOptionsFromSettings } from '../permissionLifecycle';
import { DEFAULT_SETTINGS } from '../storage';
import {
  isDeckCommandSupportedOnHost,
  streamDeckService,
} from '../streamDeckService';

let assertions = 0;

function assert(condition: unknown, message: string): void {
  assertions += 1;
  if (!condition) {
    throw new Error(`Assertion failed: ${message}`);
  }
}

function assertEqual<T>(actual: T, expected: T, message: string): void {
  assertions += 1;
  if (actual !== expected) {
    throw new Error(`Assertion failed (${message}): expected=${String(expected)} actual=${String(actual)}`);
  }
}

function makeNativeBridge(reportPlaying = true): NativeAudioBridgeAdapter & {
  playedUrls: string[];
} {
  let stateCb: ((ev: any) => void) | null = null;
  const playedUrls: string[] = [];
  return {
    playedUrls,
    isNativeAndroid: () => true,
    playMusicTrack: async (opts: any) => {
      playedUrls.push(opts.url);
      if (reportPlaying) {
        setTimeout(() => {
          stateCb?.({
            trackId: opts.trackId,
            status: 'playing',
            durationMs: 190_000,
            positionMs: 0,
          });
        }, 5);
      }
      return { success: true, status: 'preparing', isNative: true };
    },
    pauseMusicTrack: async () => ({
      success: true,
      isPlaying: false,
      status: 'paused',
      positionMs: 0,
      durationMs: 0,
      isNative: true,
    }),
    resumeMusicTrack: async () => ({
      success: true,
      isPlaying: true,
      status: 'playing',
      positionMs: 0,
      durationMs: 0,
      isNative: true,
    }),
    stopMusicTrack: async () => ({ success: true, isNative: true }),
    setMusicVolume: async (volume: number) => ({ success: true, volume, isNative: true }),
    getMusicStatus: async () => ({
      trackId: '',
      title: '',
      artist: '',
      status: 'idle',
      isPlaying: false,
      positionMs: 0,
      durationMs: 0,
      isNative: true,
    }),
    onMusicState: async (cb: (ev: any) => void) => {
      stateCb = cb;
      return { remove: async () => {} } as PluginListenerHandle;
    },
    onMusicTransport: async () => ({ remove: async () => {} }) as PluginListenerHandle,
  };
}

function makeConnectorAdapter() {
  let stateListener: ((data: NativeTikTokStatePayload) => void) | null = null;
  let eventListener: ((data: NativeTikTokRawEventPayload) => void) | null = null;

  const adapter: TikTokTransportAdapter = {
    isSupported: () => true,
    connect: async (opts) => ({
      accepted: true,
      status: {
        state: 'connected_direct',
        transport: 'direct_ws',
        username: opts.username,
        roomId: '74999888777',
        roomOwnerUserId: '777888999',
        viewerCount: 25,
        totalLikeCount: 100,
        message: 'Connected',
      },
    }),
    disconnect: async () => ({ success: true }),
    getStatus: async () => ({
      state: 'connected_direct',
      transport: 'direct_ws',
      username: 'host_streamer',
      roomId: '74999888777',
      roomOwnerUserId: '777888999',
      viewerCount: 25,
      totalLikeCount: 100,
      message: 'Connected',
    }),
    getEventsSince: async (): Promise<NativeTikTokReplaySnapshot | null> => ({
      sessionId: 0,
      events: [],
      oldestSequence: 0,
      latestSequence: 0,
      overflow: false,
      droppedCount: 0,
      hasMore: false,
      sessionChanged: false,
    }),
    onState: async (cb) => {
      stateListener = cb;
      return { remove: async () => {} };
    },
    onEvent: async (cb) => {
      eventListener = cb;
      return { remove: async () => {} };
    },
    acknowledgeEvent: () => true,
  };

  return {
    adapter,
    emitState: (payload: NativeTikTokStatePayload) => stateListener?.(payload),
    emitRawEvent: (payload: NativeTikTokRawEventPayload) => eventListener?.(payload),
  };
}

async function runTests(): Promise<void> {
  // P0-01: Native background Song Request handled stamp suppresses duplicate JS command execution
  {
    const { adapter, emitRawEvent } = makeConnectorAdapter();
    const connector = new TikTokLiveConnector(adapter);
    await connector.connect({ username: 'host_streamer' });

    const busEvents: Array<{ detail: string; commandsAllowed?: boolean; nativeSongRequestHandled?: boolean }> = [];
    const unsub = streamEventBus.subscribe((ev) => {
      busEvents.push({
        detail: ev.detail,
        commandsAllowed: ev.commandsAllowed,
        nativeSongRequestHandled: ev.nativeSongRequestHandled,
      });
    });

    emitRawEvent({
      method: 'WebcastChatMessage',
      msgId: 'p001_msg_1',
      nativeSessionId: 1,
      nativeSequence: 1,
      nativeDeliveryMode: 'live',
      nativeSongRequestHandled: true,
      userId: 'viewer_1',
      username: 'viewer_one',
      content: '!play Ambient Rain',
      createTime: Math.floor(Date.now() / 1000),
    });

    await new Promise((r) => setTimeout(r, 10));
    unsub();
    await connector.disconnect();
    await connector.destroy();

    assertEqual(busEvents.length, 1, 'P0-01 chat event emitted to bus for HUD display');
    assertEqual(busEvents[0].detail, '!play Ambient Rain', 'P0-01 chat detail preserved');
    assertEqual(busEvents[0].nativeSongRequestHandled, true, 'P0-01 stamped nativeSongRequestHandled=true');
    assertEqual(busEvents[0].commandsAllowed, false, 'P0-01 prevents duplicate JS SongRequest command execution');
  }

  // P0-01: reconcileFromNativeBackgroundState maps sourceType='remote_url' and keeps item playable
  {
    const bridge = makeNativeBridge(true);
    const engine = new SongRequestEngine(undefined, { nativeBridge: bridge });
    const ok = engine.reconcileFromNativeBackgroundState({
      dirty: true,
      lastStatus: 'playing',
      currentTrack: {
        id: 'sr_native_1',
        title: 'Driftwood',
        artist: 'CC Studio',
        provider: 'audius',
        providerTrackId: 'trk_1',
        url: 'https://discoveryprovider.audius.co/v1/tracks/trk_1/stream',
        mimeType: 'audio/mpeg',
        durationSec: 185,
        requester: 'viewer_bg',
        licenseType: 'CC BY 4.0',
        attribution: 'CC Studio',
        requestedAt: Date.now(),
      },
      queue: [
        {
          id: 'sr_native_2',
          title: 'Second Wind',
          artist: 'Jamendo Artist',
          provider: 'jamendo',
          providerTrackId: 'jam_2',
          url: 'https://mp3l.jamendo.com/track/2.mp3',
          mimeType: 'audio/mpeg',
          durationSec: 210,
          requester: 'viewer_two',
        },
      ],
      notices: [{ message: '🎵 Memutar "Driftwood" dari antrean latar belakang.' }],
      player: {
        trackId: 'sr_native_1',
        status: 'playing',
        isPlaying: true,
        positionMs: 8000,
        durationMs: 185000,
      },
    });

    const state = engine.getState();
    assertEqual(ok, true, 'reconcileFromNativeBackgroundState returns true for dirty snapshot');
    assert(state.currentTrack !== null, 'reconciled currentTrack exists');
    assertEqual(state.currentTrack?.sourceType, 'remote_url', 'mapped sourceType is remote_url');
    assertEqual(isPlayableSongRequestItem(state.currentTrack), true, 'reconciled currentTrack is playable');
    assertEqual(state.queue.length, 1, 'reconciled queue preserved');
    assertEqual(isPlayableSongRequestItem(state.queue[0]), true, 'reconciled queue entry is playable');
    assertEqual(state.isPlaying, true, 'reconciled isPlaying=true');
    assert(state.recentAnnouncements[0]?.includes('Driftwood'), 'reconciled notice included');
    engine.destroy();
  }

  // P0-02: Connector propagates roomOwnerUserId and SongRequestEngine enforces verified host-only !skip
  {
    const { adapter } = makeConnectorAdapter();
    const connector = new TikTokLiveConnector(adapter);
    await connector.connect({ username: 'host_streamer' });
    const status = connector.getStatus();
    assertEqual(status.roomOwnerUserId, '777888999', 'P0-02 roomOwnerUserId propagated');
    await connector.disconnect();

    const bridge = makeNativeBridge(true);
    const engine = new SongRequestEngine(undefined, { nativeBridge: bridge });
    engine.configureContext({
      operatingMode: 'MODE_A_TIKTOK_COMPANION',
      connectedRoomId: '74999888777',
      verifiedRoomOwner: {
        roomId: '74999888777',
        ownerUserId: '777888999',
        verifiedByTransport: true as const,
      },
    });
    const activeItem: SongRequestItem = {
      id: 'trk_owner_test',
      title: 'Owner Lock Song',
      artist: 'Open Music',
      requester: 'host',
      durationSec: 180,
      durationSource: 'provider_metadata',
      requestedAt: Date.now(),
      sourceType: 'remote_url',
      provider: 'audius',
      playable: true,
      audioUrl: 'https://discoveryprovider.audius.co/v1/tracks/owner/stream',
      mimeType: 'audio/mpeg',
    };
    await engine.playItem(activeItem);
    assert(engine.getState().currentTrack?.id === 'trk_owner_test', 'P0-02 test track active');

    // Non-host !skip must be blocked
    streamEventBus.emit({
      id: 'skip_nonhost_1',
      type: 'chat',
      username: 'host_streamer', // Even spoofing display name!
      userId: '111222333',
      detail: '!skip',
      timestamp: Date.now(),
      nativeDeliveryMode: 'live',
      commandsAllowed: true,
      sideEffectsAllowed: false,
      displayOnly: false,
      isSimulation: false,
    });
    await new Promise((r) => setTimeout(r, 20));
    assertEqual(engine.getState().currentTrack?.id, 'trk_owner_test', 'Non-host !skip rejected');

    // Verified owner !skip succeeds
    streamEventBus.emit({
      id: 'skip_host_1',
      type: 'chat',
      username: 'host_streamer',
      userId: '777888999',
      detail: '!skip',
      timestamp: Date.now(),
      nativeDeliveryMode: 'live',
      commandsAllowed: true,
      sideEffectsAllowed: false,
      displayOnly: false,
      isSimulation: false,
    });
    await new Promise((r) => setTimeout(r, 30));
    assertEqual(engine.getState().currentTrack, null, 'Verified room owner !skip succeeded');
    engine.destroy();
  }

  // P1-01: playPreviousFromHistory plays previous completed track
  {
    const bridge = makeNativeBridge(true);
    const engine = new SongRequestEngine(undefined, { nativeBridge: bridge });
    const prevTs = Date.now() - 60_000;
    engine.hydrateHistory([
      {
        id: 'hist_1',
        sessionId: 'ses_hist_1',
        trackId: 'prev_track_1',
        title: 'Earlier Track',
        artist: 'Earlier Artist',
        provider: 'audius',
        sourceType: 'remote_url',
        durationSec: 180,
        requester: 'viewer_old',
        startedAt: prevTs - 180_000,
        updatedAt: prevTs,
        timestamp: prevTs,
        status: 'completed',
        trackSnapshot: {
          id: 'prev_track_1',
          title: 'Earlier Track',
          artist: 'Earlier Artist',
          requester: 'viewer_old',
          durationSec: 180,
          durationSource: 'provider_metadata',
          requestedAt: prevTs,
          sourceType: 'remote_url',
          provider: 'audius',
          playable: true,
          audioUrl: 'https://discoveryprovider.audius.co/v1/tracks/prev1/stream',
          mimeType: 'audio/mpeg',
        },
      },
    ]);
    const started = await engine.playPreviousFromHistory();
    assertEqual(started, true, 'P1-01 playPreviousFromHistory started');
    assertEqual(engine.getState().currentTrack?.title, 'Earlier Track', 'P1-01 restored previous track title');
    assertEqual(bridge.playedUrls.length, 1, 'P1-01 dispatched audio URL to native bridge');
    engine.destroy();
  }

  // P1-02: Soundboard dispatcher rejects missing ID without synthetic fallback
  {
    const res = await dispatchSoundboard(
      { id: 'nonexistent_sfx', name: 'Missing', category: 'SFX', icon: 'Volume2', durationSec: 1, isQuickSlot: false },
      [],
      0.8
    );
    assertEqual(res.status, 'not_found', 'P1-02 missing soundboard ID returns not_found');
  }

  // P1-03: Mixer emits 3 sliders & permissionLifecycle resolves enabledPanels
  {
    const mixer = buildMixerModel({
      available: true,
      metering: true,
      muted: false,
      level: 50,
      musicVolume: 72,
      sfxVolume: 64,
      ttsVolume: 88,
    });
    assertEqual(mixer.sliders?.length, 3, 'P1-03 Mixer model emits 3 sliders');
    assertEqual(mixer.sliders?.[0]?.action, 'mixer.music', 'P1-03 slider 0 action');
    assertEqual(mixer.sliders?.[0]?.value, 72, 'P1-03 music volume value');
    assertEqual(mixer.sliders?.[1]?.action, 'mixer.sfx', 'P1-03 slider 1 action');
    assertEqual(mixer.sliders?.[1]?.value, 64, 'P1-03 sfx volume value');
    assertEqual(mixer.sliders?.[2]?.action, 'mixer.tts', 'P1-03 slider 2 action');
    assertEqual(mixer.sliders?.[2]?.value, 88, 'P1-03 tts volume value');

    const hudOpts = resolveFloatingHudOptionsFromSettings({
      ...DEFAULT_SETTINGS,
      hudPanelChat: true,
      hudPanelSoundboard: false,
      hudPanelMusic: true,
      hudPanelMixer: false,
    });
    assertEqual(hudOpts.enabledPanels?.join(','), 'chat,music', 'P1-03 enabledPanels respects settings toggles');
  }

  // P1-06: StreamDeck enforces host capability allowlist & removes fake host IP / hardware telemetry
  {
    assertEqual(isDeckCommandSupportedOnHost('start_live'), false, 'P1-06 start_live unsupported on Deck');
    assertEqual(isDeckCommandSupportedOnHost('stop_live'), false, 'P1-06 stop_live unsupported on Deck');
    assertEqual(isDeckCommandSupportedOnHost('toggle_live'), true, 'Deck toggle_live supported on host');
    assertEqual(isDeckCommandSupportedOnHost('emergency_blank'), true, 'Deck emergency_blank supported on host');
    assertEqual(isDeckCommandSupportedOnHost('mute_mic'), true, 'Deck mute_mic supported on host');
    assertEqual(isDeckCommandSupportedOnHost('mute_audio'), true, 'Deck mute_audio supported on host');
    assertEqual(isDeckCommandSupportedOnHost('toggle_overlay'), true, 'Deck toggle_overlay supported on host');
    assertEqual(isDeckCommandSupportedOnHost('music_play_pause'), true, 'P1-06 music_play_pause supported');
    assertEqual(isDeckCommandSupportedOnHost('switch_scene'), true, 'P1-06 switch_scene supported');

    const pairing = streamDeckService.startHost('Test Host');
    assert(!pairing.hostIp.includes('192.168.1.105'), 'P1-06 fake LAN IP removed from startHost');
    assertEqual(pairing.port, 0, 'P1-06 fake port 8080 removed');

    let latestTelemetry: any = null;
    const unsub = streamDeckService.onTelemetry((t) => {
      latestTelemetry = t;
    });
    unsub();
    streamDeckService.stopHost();

    assertEqual(latestTelemetry?.cpuPercent, null, 'P1-06 cpuPercent null by default');
    assertEqual(latestTelemetry?.batteryPercent, null, 'P1-06 batteryPercent null by default');
    assertEqual(latestTelemetry?.deviceTempC, null, 'P1-06 deviceTempC null by default');
    assertEqual(latestTelemetry?.viewerCount, 0, 'P1-06 viewerCount starts at 0');
  }

  // Structural check: IntegrationsView no longer allows non-TikTok fake ACTIVE transitions
  {
    const integrationsSrc = readFileSync(
      resolve(process.cwd(), 'src/components/IntegrationsView.tsx'),
      'utf8'
    );
    assert(
      !integrationsSrc.includes("const nextStatus: FeatureStatus = isCurrentlyConnected ? 'NOT_CONNECTED' : 'ACTIVE'"),
      'P1-06 non-TikTok providers cannot toggle to fake ACTIVE state'
    );
    assert(
      integrationsSrc.includes('isNativeAndroid() ||'),
      'P1-06 TikTok OAuth login button guarded on native Android'
    );
  }

  // Stage C HUD fixes: music prev button, edge alignLeft fix, SeekBar drag guard, Mode B mic ownership, native rule volume sync
  {
    const musicHud = buildMusicModel({
      nowPlaying: { title: 'Demo Track', artist: 'Demo Artist' },
      isPlaying: true,
      muted: false,
      volume: 80,
      queue: [],
      requestSourceConnected: true,
    });
    assertEqual(musicHud.buttons?.length, 4, 'Stage C Music HUD exposes Play, Next, Mute, and Prev');
    assertEqual(musicHud.buttons?.[0]?.id, 'play', 'Stage C Music button 0 id');
    assertEqual(musicHud.buttons?.[1]?.id, 'next', 'Stage C Music button 1 id');
    assertEqual(musicHud.buttons?.[2]?.id, 'mute', 'Stage C Music button 2 id');
    assertEqual(musicHud.buttons?.[3]?.id, 'prev', 'Stage C Music button 3 id');
    assertEqual(musicHud.buttons?.[3]?.action, 'music.prev', 'Stage C Music button 3 action');

    const hudMgrSrc = readFileSync(
      resolve(process.cwd(), 'android/app/src/main/java/com/syntxrr/streamtools/FloatingHudManager.java'),
      'utf8'
    );
    assert(hudMgrSrc.includes('boolean prevAlignLeft = mAlignLeft;'), 'Stage C FloatingHudManager preserves prevAlignLeft before geometry update');
    assert(hudMgrSrc.includes('mIsTrackingSlider'), 'Stage C FloatingHudManager protects SeekBar drag from mid-swipe teardown');
    assert(!hudMgrSrc.includes('"__native__"'), 'Stage C FloatingHudManager removes raw __native__ status leak');

    const pluginSrc = readFileSync(
      resolve(process.cwd(), 'android/app/src/main/java/com/syntxrr/streamtools/FloatingCompanionPlugin.java'),
      'utf8'
    );
    assert(pluginSrc.includes('ModeBStreamService.getStatusSnapshot()'), 'Stage C FloatingCompanionPlugin inspects Mode B audio route for Mixer status');
    assert(pluginSrc.includes('liveBridge.setTtsVolume') && pluginSrc.includes('liveBridge.setSfxVolume'), 'Stage C HUD mixer sliders update native background TTS/SFX rules');
  }

  console.log(`auditFixesRegression: ALL ${assertions} assertions passed.`);
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
