// Regression & flagship UX verification suite for Floating HUD Redesign.
// Run via: bun run src/services/__tests__/floatingHudFlagship.test.ts

import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  buildChatModel,
  buildHudSnapshot,
  buildMixerModel,
  buildMusicModel,
  buildOverviewModel,
  buildSoundboardModel,
} from '../hudController';
import { resolveFloatingHudOptionsFromSettings } from '../permissionLifecycle';
import { DEFAULT_SETTINGS } from '../storage';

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
    throw new Error(
      `Assertion failed (${message}): expected=${JSON.stringify(expected)} actual=${JSON.stringify(actual)}`
    );
  }
}

const root = process.cwd();
const javaDir = resolve(root, 'android/app/src/main/java/com/syntxrr/streamtools');
const resDir = resolve(root, 'android/app/src/main/res');

// 1. buildOverviewModel — Mode A honest transport vs roomStatus LIVE
{
  const connectedNotLive = buildOverviewModel({
    operatingMode: 'MODE_A_TIKTOK_COMPANION',
    modeASessionMode: 'with_live_connector',
    connectionState: 'connected_direct',
    roomStatus: 'not_live',
    tiktokUsername: '@creator_a',
    viewerCount: 0,
    totalLikeCount: 0,
    events: [],
    unreadCount: 0,
  });
  assertEqual(connectedNotLive.panel, 'overview', 'Mode A overview panel id');
  assertEqual(connectedNotLive.status.tone, 'warn', 'Connected connector but not live must warn, not green');
  assert(!connectedNotLive.status.text.includes('Sedang LIVE'), 'Connected but not live must not claim Sedang LIVE');
  assert(
    !(connectedNotLive.buttons ?? []).some((b) => b.action.includes('stop')),
    'Overview must never expose destructive stop-LIVE button'
  );

  const liveModel = buildOverviewModel({
    operatingMode: 'MODE_A_TIKTOK_COMPANION',
    modeASessionMode: 'with_live_connector',
    connectionState: 'connected_direct',
    roomStatus: 'live',
    tiktokUsername: 'creator_a',
    viewerCount: 1245,
    totalLikeCount: 9800,
    events: [
      { id: '1', type: 'chat', username: 'viewer1', detail: 'halo', timestamp: 1700000000000 },
      { id: '2', type: 'gift', username: 'viewer2', detail: 'Rose x1', timestamp: 1700000005000 },
    ],
    unreadCount: 3,
    nowPlaying: { title: 'Starlight', artist: 'Muse', requester: 'viewer2' },
    musicIsPlaying: true,
    enabledPanels: ['chat', 'soundboard', 'music', 'mixer'],
  });
  assertEqual(liveModel.status.text, 'Sedang LIVE', 'Mode A roomStatus=live status label');
  assertEqual(liveModel.status.tone, 'ok', 'Mode A roomStatus=live tone');
  assertEqual(liveModel.subtitle, 'Mode A · @creator_a', 'Mode A subtitle');
  assertEqual(liveModel.metrics?.[0]?.label, 'Penonton', 'Viewer metric label');
  assert(liveModel.metrics?.[0]?.value !== '—', 'Live viewer count populated');
  assert((liveModel.buttons ?? []).some((b) => b.action === 'hud.openPanel' && b.id === 'chat'), 'Quick jump to Chat');
  assert((liveModel.buttons ?? []).some((b) => b.action === 'music.toggle'), 'Overview music toggle when track exists');

  const localCompanion = buildOverviewModel({
    operatingMode: 'MODE_A_TIKTOK_COMPANION',
    modeASessionMode: 'without_live_connection',
    connectionState: 'disconnected',
  });
  assertEqual(localCompanion.status.text, 'Companion Lokal', 'Without connection status');
  assertEqual(localCompanion.status.tone, 'off', 'Without connection tone');
}

// 2. buildOverviewModel — Mode B RTMP metrics, error/reshare, mic action gating
{
  const modeBLive = buildOverviewModel({
    operatingMode: 'MODE_B_STREAMING_ENCODER',
    modeBStatus: 'live',
    modeBBitrateKbps: 4200,
    modeBOutputWidth: 1080,
    modeBOutputHeight: 1920,
    modeBOutputFps: 60,
    modeBActiveRoute: 'mix',
    modeBMicMuted: false,
    modeBMicGain: 135,
  });
  assertEqual(modeBLive.status.text, 'RTMP LIVE', 'Mode B live status');
  assertEqual(modeBLive.status.tone, 'ok', 'Mode B live tone');
  assertEqual(modeBLive.metrics?.[1]?.value, '4200 kbps', 'Mode B bitrate metric');
  assertEqual(modeBLive.metrics?.[2]?.value, '1080x1920 · 60fps', 'Mode B resolution + fps metric');
  assertEqual(modeBLive.micControlSupported, true, 'Mode B mix supports mic');
  assert((modeBLive.buttons ?? []).some((b) => b.action === 'mic.mute'), 'Mode B mix shows quick mic mute');

  const modeBInternal = buildOverviewModel({
    operatingMode: 'MODE_B_STREAMING_ENCODER',
    modeBStatus: 'live',
    modeBBitrateKbps: 3500,
    modeBActiveRoute: 'internal',
  });
  assertEqual(modeBInternal.micControlSupported, false, 'Mode B internal hides mic control');
  assert(!(modeBInternal.buttons ?? []).some((b) => b.action === 'mic.mute'), 'Mode B internal has no mic.mute button');

  const modeBCaptureLost = buildOverviewModel({
    operatingMode: 'MODE_B_STREAMING_ENCODER',
    modeBStatus: 'capture_lost',
    modeBMessage: 'Screen capture berhenti.',
    modeBActiveRoute: 'mix',
  });
  assertEqual(modeBCaptureLost.status.tone, 'off', 'Capture lost tone');
  assertEqual(modeBCaptureLost.alert?.text, 'Screen capture berhenti.', 'Capture lost alert banner');
}

// 3. buildChatModel — pause, unreadCount, tabCounts, jump latest
{
  const chat = buildChatModel(
    [
      { id: 'c1', type: 'chat', username: 'u1', detail: 'hi', timestamp: 1000 },
      { id: 'c2', type: 'chat', username: 'u2', detail: 'yo', timestamp: 2000 },
      { id: 'g1', type: 'gift', username: 'u3', detail: 'Rose', timestamp: 3000 },
    ],
    'chat',
    true,
    4,
    'connected_direct',
    'with_live_connector'
  );
  assertEqual(chat.paused, true, 'Chat paused flag');
  assertEqual(chat.unreadCount, 4, 'Chat unread count');
  assertEqual(chat.tabCounts?.chat, 2, 'Chat tab count');
  assertEqual(chat.tabCounts?.gift, 1, 'Gift tab count');
  assertEqual(chat.buttons?.[0]?.action, 'chat.pause', 'Pause button action');
  assertEqual(chat.buttons?.[1]?.action, 'chat.latest', 'Jump latest button action');
  assert(chat.status.text.includes('Dijeda'), 'Paused status reflects paused state');
}

// 4. buildSoundboardModel — favorites/quick-slots prioritized without dropping others up to 12 in 3 cols
{
  const sounds = Array.from({ length: 14 }, (_, idx) => ({
    id: `s${idx}`,
    name: `Pad ${idx}`,
    isFavorite: idx === 11 || idx === 12,
    isQuickSlot: idx === 10,
  }));
  const sb = buildSoundboardModel(sounds, 's11', 0.7, 0.85);
  assertEqual(sb.grid?.columns, 3, 'Soundboard 3-column grid');
  assertEqual(sb.grid?.items.length, 12, 'Soundboard caps at 12 visible pads');
  assertEqual(sb.grid?.items[0]?.id, 's10', 'Quick slot prioritized before ordinary sounds');
  assertEqual(sb.grid?.items[1]?.id, 's11', 'Favorite prioritized first');
  assertEqual(sb.grid?.items[1]?.active, true, 'Playing sound highlighted active');
  assertEqual(sb.sliders?.length, 2, 'Soundboard SFX + TTS sliders');
}

// 5. buildMusicModel — hero + error banner + stable 4 transport buttons + queue
{
  const music = buildMusicModel({
    nowPlaying: {
      title: 'Nightcall',
      artist: 'Kavinsky',
      requester: 'budi',
      provider: 'Jamendo',
    },
    isPlaying: true,
    muted: false,
    volume: 75,
    queue: [{ id: 'q1', title: 'Next Song', artist: 'Artist B' }],
    requestSourceConnected: true,
    playbackStatus: 'error',
    errorMessage: 'Stream terputus sebentar',
  });
  assertEqual(music.buttons?.map((b) => b.id).join(','), 'play,next,mute,prev', 'Music transport contract');
  assertEqual(music.alert?.text, 'Stream terputus sebentar', 'Music alert banner');
  assert(Boolean(music.subtitle?.includes('@budi')), 'Music subtitle mentions requester');
}

// 6. buildMixerModel — Mode A vs Mode B mix/microphone/internal, NO fake RMS meter
{
  const modeAMixer = buildMixerModel({
    available: true,
    metering: true,
    muted: false,
    level: 44,
    musicVolume: 70,
    sfxVolume: 65,
    ttsVolume: 80,
    operatingMode: 'MODE_A_TIKTOK_COMPANION',
  });
  assertEqual(modeAMixer.sliders?.length, 3, 'Mode A has 3 audio sliders');
  assertEqual(modeAMixer.meter?.available, true, 'Mode A real mic monitor meter available');
  assertEqual(modeAMixer.meter?.value, 44, 'Mode A real RMS meter preserved');

  const modeBMixMixer = buildMixerModel({
    available: false,
    metering: false,
    muted: false,
    level: 0,
    musicVolume: 80,
    sfxVolume: 75,
    ttsVolume: 90,
    operatingMode: 'MODE_B_STREAMING_ENCODER',
    activeAudioRoute: 'mix',
    micGain: 165,
    micControlSupported: true,
  });
  assertEqual(modeBMixMixer.sliders?.length, 4, 'Mode B mix adds micGain slider');
  assertEqual(modeBMixMixer.sliders?.[3]?.action, 'mixer.micGain', '4th slider is mixer.micGain');
  assertEqual(modeBMixMixer.sliders?.[3]?.max, 200, 'micGain slider max 200%');
  assertEqual(modeBMixMixer.sliders?.[3]?.value, 165, 'micGain slider preserves 165%');
  assertEqual(modeBMixMixer.meter?.available, false, 'Mode B never fabricates RMS meter');
  assertEqual(modeBMixMixer.meter?.value, 0, 'Mode B meter stays 0');
  assertEqual(modeBMixMixer.buttons?.[0]?.action, 'mic.mute', 'Mode B mix shows Mute Mic button');

  const modeBInternalMixer = buildMixerModel({
    available: false,
    metering: false,
    muted: false,
    level: 0,
    operatingMode: 'MODE_B_STREAMING_ENCODER',
    activeAudioRoute: 'internal',
    micGain: 150,
  });
  assertEqual(modeBInternalMixer.sliders?.length, 3, 'Mode B internal hides micGain slider');
  assertEqual(modeBInternalMixer.buttons?.length, 0, 'Mode B internal hides Mute Mic button');
  assertEqual(modeBInternalMixer.micControlSupported, false, 'Mode B internal reports micControlSupported=false');
}

// 7. HUD snapshot & permissionLifecycle options
{
  const opts = resolveFloatingHudOptionsFromSettings({
    ...DEFAULT_SETTINGS,
    hudPanelOverview: true,
    hudPanelChat: true,
    hudPanelSoundboard: false,
    hudPanelMusic: true,
    hudPanelMixer: true,
  });
  assertEqual(opts.includeOverview, true, 'includeOverview forwarded from settings');
  assertEqual(opts.enabledPanels?.join(','), 'chat,music,mixer', 'enabledPanels contract preserved');

  const snap = buildHudSnapshot({
    overview: buildOverviewModel({ operatingMode: 'MODE_A_TIKTOK_COMPANION' }),
  });
  assert(Boolean(snap.panels.overview), 'HudSnapshot accepts overview panel');
}

// 8. Android Drawables, Layout, Java, and Web source verification
{
  const expectedDrawables = [
    'ic_hud_overview.xml',
    'ic_hud_chat.xml',
    'ic_hud_soundboard.xml',
    'ic_hud_music.xml',
    'ic_hud_mixer.xml',
    'ic_hud_play.xml',
    'ic_hud_pause.xml',
    'ic_hud_next.xml',
    'ic_hud_prev.xml',
    'ic_hud_mute.xml',
    'ic_hud_unmute.xml',
    'ic_hud_mic.xml',
    'ic_hud_mic_off.xml',
    'ic_hud_apps.xml',
  ];
  for (const name of expectedDrawables) {
    assert(existsSync(resolve(resDir, 'drawable', name)), `Drawable ${name} exists`);
  }

  const hudXml = readFileSync(resolve(resDir, 'layout/floating_companion_hud.xml'), 'utf8');
  assert(hudXml.includes('floating_hud_bubble'), 'Layout has floating_hud_bubble');
  assert(hudXml.includes('floating_hud_state_dot'), 'Layout has floating_hud_state_dot');
  assert(hudXml.includes('floating_hud_unread_badge'), 'Layout has floating_hud_unread_badge');

  const hudMgrJava = readFileSync(resolve(javaDir, 'FloatingHudManager.java'), 'utf8');
  assert(hudMgrJava.includes('"overview"'), 'FloatingHudManager includes overview panel');
  assert(hudMgrJava.includes('updateBubbleVisualStateLocked'), 'FloatingHudManager updates bubble state ring/dot/badge');
  assert(hudMgrJava.includes('toggleNativeChatPause'), 'FloatingHudManager supports native chat pause');
  assert(hudMgrJava.includes('jumpNativeChatToLatest'), 'FloatingHudManager supports jump to latest');
  assert(hudMgrJava.includes('updateChatPanelInPlaceLocked'), 'FloatingHudManager updates chat in place');
  assert(hudMgrJava.includes('canonicalizeOverviewModelForModeBLocked'), 'FloatingHudManager syncs Mode B overview');
  assert(hudMgrJava.includes('canonicalizeMixerModelForModeBLocked'), 'FloatingHudManager syncs Mode B mixer');
  assert(
    /private\s+void\s+processIncomingPanelModelLocked\([^)]*\)\s+throws\s+JSONException\s*\{/.test(hudMgrJava),
    'processIncomingPanelModelLocked declares throws JSONException for pushPanelModel error boundary'
  );
  assert(
    hudMgrJava.includes('} catch (JSONException e) {') &&
      hudMgrJava.includes('Model HUD tidak valid: '),
    'pushPanelModel catches JSONException from processIncomingPanelModelLocked and returns false'
  );
  assert(hudMgrJava.includes('displayCutout'), 'FloatingHudManager handles display cutout safe areas');
  assert(hudMgrJava.includes('boolean prevAlignLeft = mAlignLeft;'), 'FloatingHudManager preserves prevAlignLeft');
  assert(hudMgrJava.includes('mIsTrackingSlider'), 'FloatingHudManager preserves mIsTrackingSlider');
  assert(!hudMgrJava.includes('"__native__"'), 'FloatingHudManager avoids legacy __native__ sentinel');

  const pluginJava = readFileSync(resolve(javaDir, 'FloatingCompanionPlugin.java'), 'utf8');
  assert(pluginJava.includes('syncModeBStatusToHud'), 'FloatingCompanionPlugin exposes syncModeBStatusToHud');
  assert(pluginJava.includes('"mixer.micGain".equals(action)'), 'FloatingCompanionPlugin handles mixer.micGain');
  assert(pluginJava.includes('"chat.pause".equals(action)'), 'FloatingCompanionPlugin handles chat.pause');
  assert(pluginJava.includes('"hud.openPanel".equals(action)'), 'FloatingCompanionPlugin handles hud.openPanel');
  assert(pluginJava.includes('setSoundboardError'), 'FloatingCompanionPlugin surfaces soundboard playback errors');
  assert(!pluginJava.includes('micGain / 2.0f'), 'FloatingCompanionPlugin no longer fabricates micGain / 2.0f RMS meter');

  const modeBServiceJava = readFileSync(resolve(javaDir, 'ModeBStreamService.java'), 'utf8');
  assert(
    modeBServiceJava.includes('FloatingCompanionPlugin.syncModeBStatusToHud(snapshot)'),
    'ModeBStreamService pushes snapshots to FloatingCompanionPlugin'
  );

  const appTsx = readFileSync(resolve(root, 'src/App.tsx'), 'utf8');
  assert(appTsx.includes("case 'hud.openPanel':"), 'App.tsx handles hud.openPanel');
  assert(appTsx.includes("case 'mixer.micGain':"), 'App.tsx handles mixer.micGain');
  assert(appTsx.includes("overview: buildHudModelFor('overview')"), 'App.tsx pushes overview snapshot');
  assert(!appTsx.includes('effectiveMicGain / 2'), 'App.tsx no longer fabricates micGain / 2 RMS meter');

  const settingsTsx = readFileSync(resolve(root, 'src/components/SettingsView.tsx'), 'utf8');
  assert(settingsTsx.includes("'hudPanelOverview'"), 'SettingsView exposes hudPanelOverview toggle');
  assert(settingsTsx.includes('includeOverview'), 'SettingsView forwards includeOverview to updateFloatingHud');

  const panelTsx = readFileSync(resolve(root, 'src/components/FloatingHudPanel.tsx'), 'utf8');
  assert(panelTsx.includes("case 'overview':"), 'FloatingHudPanel renders LIVE Overview');
  assert(panelTsx.includes('onToggleMusicMute'), 'FloatingHudPanel preserves onToggleMusicMute');
  assert(panelTsx.includes('Volume Musik HUD'), 'FloatingHudPanel preserves Volume Musik HUD label');
  assert(panelTsx.includes("effectiveRoute !== 'internal'"), 'FloatingHudPanel gates micGain when Mode B route is internal');
}

console.log(`floatingHudFlagship.test.ts passed (${assertions} assertions).`);
