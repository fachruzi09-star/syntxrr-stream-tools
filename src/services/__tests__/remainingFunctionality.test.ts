// Regression tests for remaining functionality wiring:
// - Alert History helper (appendAlertHistory)
// - Spotify OAuth CSRF state, callback URL parsing & token expiry validation
// - Stream Deck page/button completeness, command support & adjacent preset resolution
// - Floating HUD Music model Prev control
// - Studio Group & Supergroup rename preservation across preset normalization
// - StorageService local audio blob persistence API surface & guards
// - Static OAuth callback HTML handler contract
//
// Run via: bun run src/services/__tests__/remainingFunctionality.test.ts

import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { AlertEvent, StudioElement, StudioPreset } from '../../types';
import { appendAlertHistory } from '../alertHistory';
import {
  SpotifyService,
  isSpotifyTokenActive,
  parseSpotifyOAuthCallbackUrl,
} from '../spotifyService';
import {
  DEFAULT_DECK_BUTTONS,
  DEFAULT_DECK_PAGES,
  isDeckCommandSupportedOnHost,
  resolveAdjacentPresetId,
} from '../streamDeckService';
import { buildMusicModel } from '../hudController';
import { applyPresetGroupStateToElements, normalizeStudioPreset } from '../presetModel';
import { StorageService } from '../storage';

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

function makeAlert(id: string, timestamp: number): AlertEvent {
  return {
    id,
    type: 'gift',
    username: `user_${id}`,
    detail: `Gift ${id}`,
    amount: 10,
    timestamp,
  };
}

function testAlertHistory(): void {
  const a1 = makeAlert('a1', 1000);
  const a2 = makeAlert('a2', 2000);
  const a3 = makeAlert('a3', 3000);

  // Prepends newest first
  let history = appendAlertHistory([], a1, 5);
  history = appendAlertHistory(history, a2, 5);
  history = appendAlertHistory(history, a3, 5);
  assertEqual(history.length, 3, 'alert history should hold 3 items');
  assertEqual(history[0].id, 'a3', 'newest alert should be first');
  assertEqual(history[2].id, 'a1', 'oldest alert should be last');

  // Deduplicates by ID and promotes updated alert to top
  const a1Updated = { ...a1, detail: 'Updated Gift a1', timestamp: 4000 };
  history = appendAlertHistory(history, a1Updated, 5);
  assertEqual(history.length, 3, 'duplicate id should not increase history length');
  assertEqual(history[0].id, 'a1', 're-inserted id should move to top');
  assertEqual(history[0].detail, 'Updated Gift a1', 'updated detail should be kept');

  // Clamps to limit
  const a4 = makeAlert('a4', 5000);
  const clamped = appendAlertHistory(history, a4, 2);
  assertEqual(clamped.length, 2, 'alert history should clamp to specified limit');
  assertEqual(clamped[0].id, 'a4', 'clamped history keeps newest');
  assertEqual(clamped[1].id, 'a1', 'clamped history keeps second newest');

  // Guards invalid alert or invalid limit
  const unchanged = appendAlertHistory(clamped, { ...a1, id: '' }, 2);
  assertEqual(unchanged.length, 2, 'empty id alert should be ignored');
  const minOne = appendAlertHistory(clamped, a3, 0);
  assertEqual(minOne.length, 1, 'limit < 1 should clamp to minimum of 1');
}

function testSpotifyOAuthAndExpiry(): void {
  const authUrl = SpotifyService.getAuthUrl(
    'client_abc_123',
    'https://app.example.com/auth/callback',
    'sp_test_state_xyz',
  );
  const parsedUrl = new URL(authUrl);
  assertEqual(parsedUrl.origin, 'https://accounts.spotify.com', 'Spotify auth origin');
  assertEqual(parsedUrl.pathname, '/authorize', 'Spotify auth pathname');
  assertEqual(parsedUrl.searchParams.get('client_id'), 'client_abc_123', 'client_id preserved');
  assertEqual(parsedUrl.searchParams.get('response_type'), 'token', 'implicit token flow');
  assertEqual(
    parsedUrl.searchParams.get('redirect_uri'),
    'https://app.example.com/auth/callback',
    'redirect_uri encoded cleanly',
  );
  assertEqual(parsedUrl.searchParams.get('state'), 'sp_test_state_xyz', 'CSRF state attached');

  const now = 1_700_000_000_000;
  const validCallback = parseSpotifyOAuthCallbackUrl(
    'https://app.example.com/auth/callback#access_token=BQD_valid_spotify_token_12345&token_type=Bearer&expires_in=3600&state=sp_test_state_xyz',
    'sp_test_state_xyz',
    now,
  );
  assert(validCallback.success === true, 'valid Spotify callback should succeed');
  if (validCallback.success) {
    assertEqual(validCallback.accessToken, 'BQD_valid_spotify_token_12345', 'extracted token');
    assertEqual(validCallback.expiresInSec, 3600, 'extracted expires_in');
    assertEqual(validCallback.expiresAtMs, now + 3_600_000, 'computed expiresAtMs');
    assertEqual(validCallback.state, 'sp_test_state_xyz', 'returned state');
  }

  const mismatch = parseSpotifyOAuthCallbackUrl(
    'https://app.example.com/auth/callback#access_token=BQD_token_123456&state=wrong_state',
    'sp_test_state_xyz',
    now,
  );
  assert(mismatch.success === false && mismatch.errorCode === 'state_mismatch', 'CSRF mismatch rejected');

  const denied = parseSpotifyOAuthCallbackUrl(
    'https://app.example.com/auth/callback?error=access_denied&state=sp_test_state_xyz',
    'sp_test_state_xyz',
    now,
  );
  assert(denied.success === false && denied.errorCode === 'access_denied', 'access_denied classified');

  const missingToken = parseSpotifyOAuthCallbackUrl(
    'https://app.example.com/auth/callback#state=sp_test_state_xyz',
    'sp_test_state_xyz',
    now,
  );
  assert(missingToken.success === false && missingToken.errorCode === 'missing_token', 'missing token rejected');

  const invalidUrl = parseSpotifyOAuthCallbackUrl('not a valid url', 'sp_test_state_xyz', now);
  assert(invalidUrl.success === false && invalidUrl.errorCode === 'invalid_url', 'invalid url rejected');

  // Token expiry checks (15_000 ms safety buffer)
  assertEqual(isSpotifyTokenActive('', undefined, now), false, 'empty token inactive');
  assertEqual(isSpotifyTokenActive('short', undefined, now), false, 'too-short token inactive');
  assertEqual(
    isSpotifyTokenActive('BQD_valid_spotify_token_12345', now + 60_000, now),
    true,
    'token outside 15s expiry buffer should be active',
  );
  assertEqual(
    isSpotifyTokenActive('BQD_valid_spotify_token_12345', now + 10_000, now),
    false,
    'token inside 15s expiry buffer should be treated as expired',
  );
  assertEqual(
    isSpotifyTokenActive('BQD_valid_spotify_token_12345', now - 1000, now),
    false,
    'past expiry should be inactive',
  );
  assertEqual(
    isSpotifyTokenActive('BQD_valid_spotify_token_12345', 0, now),
    true,
    'legacy token with expiry=0 stays active until rejected by API',
  );
}

function testStreamDeckCompleteness(): void {
  const buttonById = new Map(DEFAULT_DECK_BUTTONS.map((b) => [b.id, b]));
  assert(buttonById.has('btn_sc_prev'), 'btn_sc_prev must exist in DEFAULT_DECK_BUTTONS');
  assert(buttonById.has('btn_sc_next'), 'btn_sc_next must exist in DEFAULT_DECK_BUTTONS');

  for (const page of DEFAULT_DECK_PAGES) {
    assert(page.buttonIds.length > 0, `page ${page.id} must have buttons`);
    for (const btnId of page.buttonIds) {
      const btn = buttonById.get(btnId);
      assert(Boolean(btn), `page ${page.id} button ${btnId} must exist in DEFAULT_DECK_BUTTONS`);
      if (btn) {
        assert(
          isDeckCommandSupportedOnHost(btn.command),
          `button ${btn.id} command (${btn.command}) must be supported on host`,
        );
      }
    }
  }

  const presets = [{ id: 'p1' }, { id: 'p2' }, { id: 'p3' }];
  assertEqual(resolveAdjacentPresetId(presets, 'p1', 'next'), 'p2', 'next from p1 -> p2');
  assertEqual(resolveAdjacentPresetId(presets, 'p3', 'next'), 'p1', 'next from last wraps to first');
  assertEqual(resolveAdjacentPresetId(presets, 'p1', 'prev'), 'p3', 'prev from first wraps to last');
  assertEqual(resolveAdjacentPresetId(presets, 'p2', 'prev'), 'p1', 'prev from p2 -> p1');
  assertEqual(resolveAdjacentPresetId(presets, 'missing', 'next'), 'p1', 'unknown active picks first on next');
  assertEqual(resolveAdjacentPresetId(presets, 'missing', 'prev'), 'p3', 'unknown active picks last on prev');
  assertEqual(resolveAdjacentPresetId([], 'p1', 'next'), null, 'empty preset list returns null');
}

function testHudMusicPrevControl(): void {
  const model = buildMusicModel({
    nowPlaying: { title: 'Test Track', artist: 'Tester', provider: 'Local' },
    isPlaying: true,
    muted: false,
    volume: 80,
    queue: [],
    requestSourceConnected: false,
    playbackStatus: 'playing',
  });
  const actions = (model.buttons || []).map((b) => b.action);
  assert(actions.includes('music.toggle'), 'HUD music model includes music.toggle');
  assert(actions.includes('music.next'), 'HUD music model includes music.next');
  assert(actions.includes('music.mute'), 'HUD music model includes music.mute');
  assert(actions.includes('music.prev'), 'HUD music model includes music.prev');
}

function testGroupAndSuperGroupRenamePreservation(): void {
  const elements: StudioElement[] = [
    {
      id: 'el_1',
      name: 'Cam',
      type: 'camera',
      x: 10,
      y: 10,
      width: 30,
      height: 20,
      layer: 1,
      visible: true,
      locked: false,
      opacity: 100,
      rotation: 0,
      properties: {},
    },
    {
      id: 'el_2',
      name: 'Chat',
      type: 'chat_message',
      x: 50,
      y: 20,
      width: 40,
      height: 30,
      layer: 2,
      visible: true,
      locked: false,
      opacity: 100,
      rotation: 0,
      properties: {},
    },
  ];

  const preset: StudioPreset = {
    id: 'preset_test',
    name: 'Test Preset',
    category: 'portrait',
    canvasOrientation: '9:16',
    elements,
    groups: [
      {
        id: 'grp_1',
        name: 'HUD Utama Renamed',
        elementIds: ['el_1', 'el_2'],
        visible: true,
        locked: false,
      },
    ],
    superGroups: [
      {
        id: 'sup_1',
        name: 'Master Scene Renamed',
        groupIds: ['grp_1'],
        visible: true,
        locked: false,
      },
    ],
    createdAt: 1000,
    isFavorite: false,
    description: 'Test preset for rename preservation',
  };

  const normalized = normalizeStudioPreset(preset);
  assertEqual(normalized.groups?.[0]?.name, 'HUD Utama Renamed', 'normalized preset keeps renamed group');
  assertEqual(
    normalized.superGroups?.[0]?.name,
    'Master Scene Renamed',
    'normalized preset keeps renamed supergroup',
  );
  assertEqual(normalized.groups?.[0]?.elementIds.length, 2, 'group keeps child elementIds');
  assertEqual(normalized.superGroups?.[0]?.groupIds.length, 1, 'supergroup keeps child groupIds');

  const resolved = applyPresetGroupStateToElements(normalized);
  assertEqual(resolved.length, 2, 'resolved elements match count');
  assertEqual(resolved[0].visible, true, 'resolved visibility stays true');
}

async function testStorageLocalAudioBlobGuards(): Promise<void> {
  assert(typeof StorageService.saveLocalAudioBlob === 'function', 'saveLocalAudioBlob exported');
  assert(typeof StorageService.getLocalAudioBlob === 'function', 'getLocalAudioBlob exported');
  assert(typeof StorageService.deleteLocalAudioBlob === 'function', 'deleteLocalAudioBlob exported');
  assert(typeof StorageService.deleteAllLocalAudioBlobs === 'function', 'deleteAllLocalAudioBlobs exported');

  // Calling with empty trackId must short-circuit cleanly without needing IndexedDB
  await StorageService.saveLocalAudioBlob('', new Blob(['test']));
  const missing = await StorageService.getLocalAudioBlob('');
  assertEqual(missing, null, 'getLocalAudioBlob with empty id returns null');
  await StorageService.deleteLocalAudioBlob('');
}

function testOAuthCallbackStaticHtmlContract(): void {
  const htmlPath = resolve(process.cwd(), 'public/auth/callback/index.html');
  assert(existsSync(htmlPath), 'public/auth/callback/index.html must exist');
  const html = readFileSync(htmlPath, 'utf8');
  assert(html.includes('SPOTIFY_OAUTH_CALLBACK'), 'callback HTML handles SPOTIFY_OAUTH_CALLBACK');
  assert(html.includes('TIKTOK_OAUTH_CALLBACK'), 'callback HTML handles TIKTOK_OAUTH_CALLBACK');
  assert(html.includes('window.opener.postMessage'), 'callback HTML forwards callback to opener');
}

async function run(): Promise<void> {
  testAlertHistory();
  testSpotifyOAuthAndExpiry();
  testStreamDeckCompleteness();
  testHudMusicPrevControl();
  testGroupAndSuperGroupRenamePreservation();
  await testStorageLocalAudioBlobGuards();
  testOAuthCallbackStaticHtmlContract();
  console.log(`PASS remainingFunctionality.test.ts (${assertionCount} assertions)`);
}

await run();
