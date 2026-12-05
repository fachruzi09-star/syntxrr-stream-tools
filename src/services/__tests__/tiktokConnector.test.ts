// Unit test terarah untuk TikTokEventNormalizer, BoundedEventDeduplicator, dan TikTokLiveConnector
// Dijalankan via: bun run src/services/__tests__/tiktokConnector.test.ts

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { StreamEvent, StreamEventMetadataUpdate } from '../../types';
import { streamEventBus } from '../eventBus';
import { ttsService } from '../ttsService';
import { soundboardEngine } from '../soundboardEngine';
import type {
  NativeTikTokRawEventPayload,
  NativeTikTokReplaySnapshot,
  NativeTikTokStatePayload,
} from '../nativeCompanionBridge';
import {
  BoundedEventDeduplicator,
  TikTokEventNormalizer,
} from '../tiktokEventNormalizer';
import {
  TikTokLiveConnector,
  buildModeAHonestStatus,
  isValidTikTokTargetUsername,
  normalizeTikTokTargetUsername,
  resolveTikTokTargetUsername,
  sanitizeDiagnosticErrorMessage,
  sanitizeDiagnosticRedirectLocation,
  type TikTokTransportAdapter,
} from '../tiktokLiveConnector';
import {
  DEFAULT_SETTINGS,
  DEFAULT_TIKTOK_ACCOUNT_STATE,
  mergeBackupSettings,
  omitCredentials,
  sanitizeTikTokAccountState,
} from '../storage';
import {
  applyVerifiedProfileToAccountState,
  clearPendingPkce,
  getTikTokAuthConfiguration,
  handleTikTokAuthCallbackUrl,
  maskApiKeyPreview,
  savePendingPkce,
  startTikTokOAuthLogin,
} from '../tiktokAuthService';
import { buildChatModel, hudEventSourceStatus } from '../hudController';

function assert(condition: unknown, message: string): void {
  if (!condition) {
    throw new Error(`Assertion failed: ${message}`);
  }
}

function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (actual !== expected) {
    throw new Error(`Assertion failed (${message}): expected=${String(expected)} actual=${String(actual)}`);
  }
}

function runNormalizerTests(): void {
  const normalizer = new TikTokEventNormalizer(5);

  // 1. WebcastChatMessage
  const chatRes = normalizer.normalize(
    {
      method: 'WebcastChatMessage',
      msgId: '1001',
      createTime: 1731571200,
      userId: 'u_1',
      username: 'budi_live',
      content: '!play Neon Horizon',
    },
    1731571200000
  );
  assert(chatRes.event !== null, 'Chat event should be normalized');
  assertEqual(chatRes.event?.type, 'chat', 'Chat type');
  assertEqual(chatRes.event?.username, 'budi_live', 'Chat username');
  assertEqual(chatRes.event?.detail, '!play Neon Horizon', 'Chat detail');
  assertEqual(chatRes.event?.isSimulation, false, 'Real event must set isSimulation=false');

  // 2. WebcastEmoteChatMessage
  const emoteRes = normalizer.normalize({
    method: 'WebcastEmoteChatMessage',
    msgId: '1002',
    nickname: 'EmoteUser',
    content: '[Emote:123]',
  });
  assertEqual(emoteRes.event?.type, 'chat', 'Emote chat mapped to chat');
  assertEqual(emoteRes.event?.username, 'EmoteUser', 'Fallback to nickname');

  // 3. WebcastGiftMessage + combo progression + repeatEnd + exact/metadata duplicate guard
  const gift1 = normalizer.normalize({
    method: 'WebcastGiftMessage',
    msgId: '2001',
    username: 'sultan',
    giftId: '5655',
    giftName: 'Rose',
    repeatCount: 1,
    repeatEnd: 0,
    diamondCount: 1,
    giftImage: 'https://example.com/rose.png',
  });
  assertEqual(gift1.event?.type, 'gift', 'Gift type');
  assertEqual(gift1.event?.amount, 1, 'Gift coins calculation x1');
  assertEqual(gift1.event?.giftName, 'Rose', 'Gift name preserved');
  assertEqual(gift1.event?.giftImage, 'https://example.com/rose.png', 'Gift image preserved');
  assertEqual(gift1.event?.repeatEnd, false, 'repeatEnd=0 indicates combo still active');

  // Same msgId with incremented repeatCount (combo streak) MUST NOT be dropped
  const giftCombo = normalizer.normalize({
    method: 'WebcastGiftMessage',
    msgId: '2001',
    username: 'sultan',
    giftId: '5655',
    giftName: 'Rose',
    repeatCount: 5,
    repeatEnd: 1,
    diamondCount: 1,
  });
  assert(giftCombo.event !== null, 'Incremented gift repeatCount must pass');
  assertEqual(giftCombo.event?.amount, 5, 'Gift coins calculation x5');
  assertEqual(giftCombo.event?.repeatEnd, true, 'repeatEnd!=0 indicates combo completed');

  // Exact replay of (msgId, giftId, repeatCount=5) MUST be dropped
  const giftDup = normalizer.normalize({
    method: 'WebcastGiftMessage',
    msgId: '2001',
    username: 'sultan',
    giftId: '5655',
    giftName: 'Rose',
    repeatCount: 5,
    repeatEnd: 1,
    diamondCount: 1,
  });
  assertEqual(giftDup.event, null, 'Exact gift duplicate must be dropped');
  assertEqual(giftDup.ignoredReason, 'duplicate', 'Exact gift duplicate reason');

  // Metadata-only change (repeatEnd flipped without combo progression) MUST NOT double-trigger gift
  const giftMetadataOnlyReplay = normalizer.normalize({
    method: 'WebcastGiftMessage',
    msgId: '2001',
    username: 'sultan',
    giftId: '5655',
    giftName: 'Rose',
    repeatCount: 5,
    repeatEnd: 0,
    diamondCount: 1,
  });
  assertEqual(giftMetadataOnlyReplay.event, null, 'Metadata-only gift replay must not double-trigger');
  assertEqual(giftMetadataOnlyReplay.ignoredReason, 'duplicate', 'Metadata-only replay rejected as duplicate');

  // 4. WebcastLikeMessage
  const likeRes = normalizer.normalize({
    method: 'WebcastLikeMessage',
    msgId: '3001',
    username: 'tapper',
    likeCount: 15,
    totalLikeCount: 1250,
  });
  assertEqual(likeRes.event?.type, 'like', 'Like type');
  assertEqual(likeRes.event?.likeCount, 15, 'Like delta');
  assertEqual(likeRes.totalLikeCount, 1250, 'Total like count');

  // 5. WebcastSocialMessage (follow vs share vs unknown; shareType must not override action)
  const followRes = normalizer.normalize({
    method: 'WebcastSocialMessage',
    msgId: '4001',
    username: 'new_fan',
    action: 1,
    shareType: 3,
  } as unknown as NativeTikTokRawEventPayload);
  assertEqual(followRes.event?.type, 'follow', 'Social action=1 mapped to follow even when shareType=3');

  const shareRes = normalizer.normalize({
    method: 'WebcastSocialMessage',
    msgId: '4002',
    username: 'sharer',
    action: 3,
    shareType: 1,
  } as unknown as NativeTikTokRawEventPayload);
  assertEqual(shareRes.event?.type, 'share', 'Social action=3 mapped to share');

  const shareTypeOnlySocial = normalizer.normalize({
    method: 'WebcastSocialMessage',
    msgId: '4004',
    username: 'anon_share_type',
    action: 0,
    shareType: 3,
  } as unknown as NativeTikTokRawEventPayload);
  assertEqual(shareTypeOnlySocial.event, null, 'shareType=3 without action=3/displayKey must not emit share');

  const unknownSocial = normalizer.normalize({
    method: 'WebcastSocialMessage',
    msgId: '4003',
    username: 'anon',
    action: 99,
  });
  assertEqual(unknownSocial.event, null, 'Unknown social action ignored safely');

  // 6. WebcastMemberMessage (only JOINED=1 produces join; SUBSCRIBED=3 and unknown ignored)
  const joinRes = normalizer.normalize({
    method: 'WebcastMemberMessage',
    msgId: '5001',
    username: 'viewer_join',
    action: 1,
    memberCount: 42,
  });
  assertEqual(joinRes.event?.type, 'join', 'Member action=1 (JOINED) mapped to join');
  assertEqual(joinRes.viewerCount, 42, 'Member viewerCount');

  const subscribedMember = normalizer.normalize({
    method: 'WebcastMemberMessage',
    msgId: '5002',
    username: 'new_subscriber',
    action: 3,
    memberCount: 43,
  });
  assertEqual(subscribedMember.event, null, 'Member action=3 (SUBSCRIBED) must not produce fake join');
  assertEqual(subscribedMember.ignoredReason, 'member_subscribed', 'SUBSCRIBED ignored reason');

  const unknownMemberAction = normalizer.normalize({
    method: 'WebcastMemberMessage',
    msgId: '5003',
    username: 'unknown_member',
    action: 99,
    memberCount: 44,
  });
  assertEqual(unknownMemberAction.event, null, 'Unknown member action ignored safely');
  assertEqual(unknownMemberAction.ignoredReason, 'unknown_member_action', 'Unknown member action reason');

  const omittedMemberAction = normalizer.normalize({
    method: 'WebcastMemberMessage',
    msgId: '5004',
    username: 'omitted_action_member',
    memberCount: 45,
  });
  assertEqual(omittedMemberAction.event, null, 'Member message without JOINED action ignored safely');

  // 7. WebcastRoomUserSeqMessage (viewers)
  const viewerRes = normalizer.normalize({
    method: 'WebcastRoomUserSeqMessage',
    msgId: '6001',
    viewerCount: 318,
  });
  assertEqual(viewerRes.event?.type, 'viewer', 'RoomUserSeq mapped to viewer');
  assertEqual(viewerRes.viewerCount, 318, 'Viewer count updated');

  // 8. WebcastControlMessage (LIVE ended)
  const controlEnd = normalizer.normalize({
    method: 'WebcastControlMessage',
    msgId: '7001',
    controlAction: 3,
  });
  assertEqual(controlEnd.event, null, 'Control message does not emit fake chat/alert event');
  assertEqual(controlEnd.roomEnded, true, 'Control action=3 flags roomEnded');

  // 9. Incomplete / unknown payloads ignored safely
  const emptyChat = normalizer.normalize({
    method: 'WebcastChatMessage',
    msgId: '8001',
    username: 'nobody',
    content: '   ',
  });
  assertEqual(emptyChat.event, null, 'Empty chat must be ignored');

  const unknownMethod = normalizer.normalize({
    method: 'WebcastUnknownFutureMessage',
    msgId: '9001',
  });
  assertEqual(unknownMethod.event, null, 'Unknown method must be ignored safely');

  // 10. Normalizer reset clears dedup window so prior msgId can be accepted cleanly in new session
  const freshChat = normalizer.normalize({
    method: 'WebcastChatMessage',
    msgId: '1009',
    username: 'budi_live',
    content: '!play Neon Horizon',
  });
  assert(freshChat.event !== null, 'Fresh chat accepted before reset');
  const chatDupBeforeReset = normalizer.normalize({
    method: 'WebcastChatMessage',
    msgId: '1009',
    username: 'budi_live',
    content: '!play Neon Horizon',
  });
  assertEqual(chatDupBeforeReset.ignoredReason, 'duplicate', 'Existing chat msgId deduplicated before reset');
  normalizer.reset();
  assertEqual(normalizer.getDedupWindowSize(), 0, 'Reset clears dedup window');
  const chatAfterReset = normalizer.normalize({
    method: 'WebcastChatMessage',
    msgId: '1009',
    username: 'budi_live',
    content: '!play Neon Horizon',
  });
  assert(chatAfterReset.event !== null, 'Chat accepted cleanly after normalizer.reset()');
}

function runBoundedDedupTests(): void {
  const dedup = new BoundedEventDeduplicator(3);
  assertEqual(dedup.markAndCheckDuplicate('a'), false, 'first a');
  assertEqual(dedup.markAndCheckDuplicate('b'), false, 'first b');
  assertEqual(dedup.markAndCheckDuplicate('c'), false, 'first c');
  assertEqual(dedup.markAndCheckDuplicate('b'), true, 'duplicate b');
  assertEqual(dedup.markAndCheckDuplicate('d'), false, 'first d evicts a');
  assertEqual(dedup.size(), 3, 'window size stays bounded at 3');
  assertEqual(dedup.has('a'), false, 'oldest key a evicted');
  assertEqual(dedup.has('d'), true, 'newest key d kept');
}

async function runConnectorStateAndBusTests(): Promise<void> {
  const hooks: {
    stateCb: ((p: NativeTikTokStatePayload) => void) | null;
    eventCb: ((p: NativeTikTokRawEventPayload) => void) | null;
  } = {
    stateCb: null,
    eventCb: null,
  };
  let connectCallCount = 0;
  let disconnectCallCount = 0;
  const emittedEvents: StreamEvent[] = [];

  const mockAdapter: TikTokTransportAdapter = {
    isSupported: () => true,
    connect: async (opts) => {
      connectCallCount += 1;
      return {
        accepted: true,
        status: {
          state: 'resolving_room',
          transport: 'none',
          username: opts.username,
          roomId: '',
          viewerCount: 0,
          totalLikeCount: 0,
          message: `Resolving @${opts.username}`,
        },
      };
    },
    disconnect: async () => {
      disconnectCallCount += 1;
      return {
        success: true,
        status: {
          state: 'disconnected',
          transport: 'none',
          username: 'streamer_test',
          roomId: '',
          viewerCount: 0,
          totalLikeCount: 0,
          message: 'Disconnected',
        },
      };
    },
    getStatus: async () => null,
    onState: async (cb) => {
      hooks.stateCb = cb;
      return { remove: async () => { hooks.stateCb = null; } };
    },
    onEvent: async (cb) => {
      hooks.eventCb = cb;
      return { remove: async () => { hooks.eventCb = null; } };
    },
  };

  const connector = new TikTokLiveConnector(mockAdapter, (evt) => {
    emittedEvents.push(evt);
  });

  const observedStates: string[] = [];
  const unsub = connector.subscribe((s) => observedStates.push(s.state));

  // Invalid username rejected without touching transport
  const badRes = await connector.connect({ username: '   ' });
  assertEqual(badRes.state, 'error', 'Empty username sets error');
  assertEqual(connectCallCount, 0, 'Empty username does not call adapter.connect');

  // Valid username connects cleanly
  const startRes = await connector.connect({ username: '@streamer_test' });
  assertEqual(startRes.state, 'resolving_room', 'Starts in resolving_room');
  assertEqual(connectCallCount, 1, 'adapter.connect called once');

  // Duplicate connect for same active username must not create duplicate transport session
  await connector.connect({ username: 'streamer_test' });
  assertEqual(connectCallCount, 1, 'Duplicate connect prevented');

  // Simulate direct rejection -> Euler fallback -> connected_euler
  hooks.stateCb?.({
    state: 'connecting_direct',
    transport: 'direct_ws',
    username: 'streamer_test',
    roomId: '777123',
    viewerCount: 0,
    totalLikeCount: 0,
    message: 'Connecting direct WS',
  });
  hooks.stateCb?.({
    state: 'connecting_euler',
    transport: 'euler',
    username: 'streamer_test',
    roomId: '777123',
    viewerCount: 0,
    totalLikeCount: 0,
    message: 'Direct rejected, trying EulerStream',
  });
  hooks.stateCb?.({
    state: 'connected_euler',
    transport: 'euler',
    username: 'streamer_test',
    roomId: '777123',
    viewerCount: 15,
    totalLikeCount: 0,
    message: 'Connected via EulerStream',
  });
  assertEqual(connector.isConnected(), true, 'Connector reports connected on connected_euler');

  // Emit raw events (including duplicate msgId + LIVE end control message)
  hooks.eventCb?.({
    method: 'WebcastChatMessage',
    msgId: '991',
    username: 'penonton1',
    content: '!play Horizon',
  });
  hooks.eventCb?.({
    method: 'WebcastChatMessage',
    msgId: '991',
    username: 'penonton1',
    content: '!play Horizon',
  });
  assertEqual(emittedEvents.length, 1, 'Duplicate chat frame deduplicated before eventBus');
  assertEqual(emittedEvents[0].detail, '!play Horizon', 'Normalized chat forwarded to bus');

  // LIVE ended control message transitions cleanly to waiting_for_live
  hooks.eventCb?.({
    method: 'WebcastControlMessage',
    msgId: '992',
    controlAction: 3,
  });
  assertEqual(connector.getStatus().state, 'waiting_for_live', 'LIVE end sets waiting_for_live');
  assertEqual(connector.isConnected(), false, 'Connector no longer connected after LIVE ends');

  await connector.disconnect();
  assertEqual(disconnectCallCount, 1, 'Disconnect invokes adapter.disconnect');
  assertEqual(connector.getStatus().state, 'disconnected', 'State resets to disconnected');
  assert(observedStates.includes('connected_euler'), 'Observed connected_euler state');

  unsub();
  await connector.destroy();

  // Browser-unsupported mode must report truthful error, never fake connected
  const webOnlyConnector = new TikTokLiveConnector({
    ...mockAdapter,
    isSupported: () => false,
  });
  const webRes = await webOnlyConnector.connect({ username: 'streamer_test' });
  assertEqual(webRes.state, 'error', 'Unsupported browser runtime must report error');
  assertEqual(webRes.errorCode, 'ANDROID_NATIVE_REQUIRED', 'Truthful native required code');

  // connectionMethod='euler' passthrough check
  let lastMethod: string | undefined;
  const methodConnector = new TikTokLiveConnector({
    ...mockAdapter,
    connect: async (opts) => {
      lastMethod = opts.connectionMethod;
      return {
        accepted: true,
        status: {
          state: 'connecting_euler',
          transport: 'euler',
          connectionMethod: opts.connectionMethod,
          roomStatus: 'live',
          username: opts.username,
          roomId: '888999',
          viewerCount: 10,
          totalLikeCount: 5,
          message: 'Menghubungkan via EulerStream...',
        },
      };
    },
  });
  const eulerRes = await methodConnector.connect({
    username: 'linked_user',
    connectionMethod: 'euler',
    eulerApiKey: 'secret-key-sample',
  });
  assertEqual(lastMethod, 'euler', 'connectionMethod=euler forwarded to adapter');
  assertEqual(eulerRes.connectionMethod, 'euler', 'status preserves connectionMethod=euler');
  assertEqual(eulerRes.roomStatus, 'live', 'status preserves roomStatus=live');
  await methodConnector.destroy();

  // Euler JWT passthrough, mutual exclusivity, missing-key rejection, Direct zero-key, & credential change detection
  const recordedConnectCalls: Array<{
    username: string;
    connectionMethod?: string;
    eulerApiKey?: string;
    eulerJwtKey?: string;
    allowEulerFallback?: boolean;
  }> = [];
  const jwtConnector = new TikTokLiveConnector({
    ...mockAdapter,
    connect: async (opts) => {
      recordedConnectCalls.push({ ...opts });
      return {
        accepted: true,
        status: {
          state: opts.connectionMethod === 'euler' ? 'connecting_euler' : 'resolving_room',
          transport: opts.connectionMethod === 'euler' ? 'euler' : 'none',
          connectionMethod: opts.connectionMethod,
          roomStatus: 'unknown',
          username: opts.username,
          roomId: '',
          viewerCount: 0,
          totalLikeCount: 0,
          message: `Connecting @${opts.username}`,
        },
      };
    },
  });

  // 1. Direct mode requires neither API key nor JWT
  const directZeroKey = await jwtConnector.connect({
    username: 'direct_creator',
    connectionMethod: 'direct',
    allowEulerFallback: true,
  });
  assertEqual(directZeroKey.state, 'resolving_room', 'Direct mode connects without API key or JWT');
  assertEqual(recordedConnectCalls.length, 1, 'Direct zero-key reaches adapter');
  assertEqual(recordedConnectCalls[0].eulerApiKey, undefined, 'Direct zero-key sends no API key');
  assertEqual(recordedConnectCalls[0].eulerJwtKey, undefined, 'Direct zero-key sends no JWT');

  // 2. Updating credentials (adding JWT) during an active session must reconfigure instead of being blocked by dedup
  const withFallbackJwt = await jwtConnector.connect({
    username: 'direct_creator',
    connectionMethod: 'direct',
    allowEulerFallback: true,
    eulerJwtKey: '  jwt.secret.token.1234  ',
  });
  assertEqual(withFallbackJwt.state, 'resolving_room', 'Credential update triggers new connect');
  assertEqual(recordedConnectCalls.length, 2, 'Credential update bypasses duplicate suppression');
  assertEqual(recordedConnectCalls[1].eulerJwtKey, 'jwt.secret.token.1234', 'Trimmed JWT passed to adapter');
  assertEqual(recordedConnectCalls[1].eulerApiKey, undefined, 'API key omitted when JWT is active');

  // 3. Clearing credentials or toggling fallback during active session must also reconfigure
  await jwtConnector.connect({
    username: 'direct_creator',
    connectionMethod: 'direct',
    allowEulerFallback: false,
  });
  assertEqual(recordedConnectCalls.length, 3, 'Fallback/credential clear triggers reconfigure');
  assertEqual(recordedConnectCalls[2].allowEulerFallback, false, 'allowEulerFallback=false forwarded');
  assertEqual(recordedConnectCalls[2].eulerJwtKey, undefined, 'Cleared JWT no longer forwarded');

  // 4. Simultaneous API Key + JWT must be rejected honestly without touching adapter or leaking secrets
  const conflictingRes = await jwtConnector.connect({
    username: 'direct_creator',
    connectionMethod: 'euler',
    eulerApiKey: 'secret-api-value',
    eulerJwtKey: 'secret-jwt-value',
  });
  assertEqual(conflictingRes.state, 'error', 'Conflicting credentials enter error state');
  assertEqual(conflictingRes.errorCode, 'EULER_CONFLICTING_CREDENTIALS', 'Reports EULER_CONFLICTING_CREDENTIALS');
  assert(!conflictingRes.message.includes('secret-api-value'), 'Conflict error never exposes API key');
  assert(!conflictingRes.message.includes('secret-jwt-value'), 'Conflict error never exposes JWT');
  assertEqual(recordedConnectCalls.length, 3, 'Conflicting credentials never sent to adapter');

  // 5. Explicit Euler method without API Key or JWT fails honestly
  const missingEulerCredsRes = await jwtConnector.connect({
    username: 'direct_creator',
    connectionMethod: 'euler',
  });
  assertEqual(missingEulerCredsRes.state, 'error', 'Euler without credentials enters error state');
  assertEqual(missingEulerCredsRes.errorCode, 'EULER_API_KEY_REQUIRED', 'Reports EULER_API_KEY_REQUIRED');
  assertEqual(recordedConnectCalls.length, 3, 'Missing Euler credential never sent to adapter');

  // 6. Explicit Euler method with JWT connects cleanly
  const validEulerJwtRes = await jwtConnector.connect({
    username: 'euler_jwt_user',
    connectionMethod: 'euler',
    eulerJwtKey: 'eyJhbGciOiJIUzI1NiJ9.payload.sig',
  });
  assertEqual(validEulerJwtRes.state, 'connecting_euler', 'Euler with JWT transitions to connecting_euler');
  assertEqual(recordedConnectCalls.length, 4, 'Valid Euler JWT invokes adapter');
  assertEqual(recordedConnectCalls[3].eulerJwtKey, 'eyJhbGciOiJIUzI1NiJ9.payload.sig', 'Euler JWT forwarded');
  assertEqual(recordedConnectCalls[3].eulerApiKey, undefined, 'No API key sent with Euler JWT');

  await jwtConnector.disconnect();
  await jwtConnector.destroy();
}

function runStorageAndBackupSecurityTests(): void {
  const sanitized = sanitizeTikTokAccountState({
    isLinked: true,
    openId: 'oid_123',
    username: '@kreator_live',
    displayName: 'Kreator Live',
    connectionMethod: 'euler',
    fallbackEnabled: false,
    accountLinkStatus: 'linked',
    lastSuccessfulAuthorization: 1731571200000,
    grantedScopes: ['user.info.basic', 'user.info.profile'],
  });
  assertEqual(sanitized.isLinked, true, 'sanitize preserves linked');
  assertEqual(sanitized.username, 'kreator_live', 'sanitize strips leading @ from username');
  assertEqual(sanitized.connectionMethod, 'euler', 'sanitize keeps valid connectionMethod');
  assertEqual(sanitized.fallbackEnabled, false, 'sanitize keeps fallbackEnabled=false');

  // Linking without openId cannot pretend to be linked
  const fakeLinked = sanitizeTikTokAccountState({
    isLinked: true,
    accountLinkStatus: 'linked',
  });
  assertEqual(fakeLinked.isLinked, false, 'account without openId must not remain linked');
  assertEqual(fakeLinked.accountLinkStatus, 'unlinked', 'missing openId resets status to unlinked');

  // Credential exclusion from backup export/import (both API Key and JWT Key)
  const withSecret = {
    ...DEFAULT_SETTINGS,
    eulerStreamApiKey: 'euler_live_secret_9999',
    eulerStreamJwtKey: 'eyJhbGciOiJIUzI1NiJ9.secret.jwt8888',
    tiktokConnectionMethod: 'euler' as const,
  };
  const exported = omitCredentials(withSecret);
  assertEqual('eulerStreamApiKey' in exported, false, 'eulerStreamApiKey omitted from backup export');
  assertEqual('eulerStreamJwtKey' in exported, false, 'eulerStreamJwtKey omitted from backup export');
  const merged = mergeBackupSettings(
    { eulerStreamApiKey: 'attacker_key', eulerStreamJwtKey: 'attacker_jwt', theme: 'midnight_oled' },
    withSecret
  );
  assertEqual(merged.eulerStreamApiKey, 'euler_live_secret_9999', 'import never overwrites local euler key');
  assertEqual(merged.eulerStreamJwtKey, 'eyJhbGciOiJIUzI1NiJ9.secret.jwt8888', 'import never overwrites local euler jwt');
  assertEqual(maskApiKeyPreview('euler_live_secret_9999'), '••••9999', 'API key masked cleanly');
  assertEqual(maskApiKeyPreview('eyJhbGciOiJIUzI1NiJ9.secret.8888'), '••••8888', 'JWT masked cleanly');
}

async function runOAuthPkceAndScopeTests(): Promise<void> {
  // 1. Missing config must fail honestly without starting fake OAuth
  const unconfigured = getTikTokAuthConfiguration();
  assertEqual(unconfigured.isWebOAuthReady, false, 'Unconfigured workspace reports web OAuth not ready');
  assert(unconfigured.missingRequirements.length > 0, 'Lists missing OAuth prerequisites');
  const startFail = await startTikTokOAuthLogin(unconfigured);
  assertEqual(startFail.started, false, 'Cannot start OAuth without clientKey/redirectUri/backend');

  // 2. Callback state mismatch rejected
  savePendingPkce({
    state: 'expected_state_123',
    codeVerifier: 'verifier_abc',
    redirectUri: 'https://syntxrr.example.com/callback',
    requestedScopes: ['user.info.basic', 'user.info.profile'],
    createdAt: 1000,
  });
  const mismatch = await handleTikTokAuthCallbackUrl(
    'https://syntxrr.example.com/callback?code=auth123&state=wrong_state',
    { nowMs: 2000 }
  );
  assertEqual(mismatch.success, false, 'Mismatched OAuth state rejected');
  if (!mismatch.success) {
    assertEqual(mismatch.errorCode, 'STATE_MISMATCH', 'Reports STATE_MISMATCH');
  }

  // 3. Expired PKCE rejected
  savePendingPkce({
    state: 'state_ttl',
    codeVerifier: 'verifier_ttl',
    redirectUri: 'https://syntxrr.example.com/callback',
    requestedScopes: ['user.info.basic'],
    createdAt: 1000,
  });
  const expired = await handleTikTokAuthCallbackUrl(
    'https://syntxrr.example.com/callback?code=auth123&state=state_ttl',
    { nowMs: 1000 + 11 * 60 * 1000 }
  );
  assertEqual(expired.success, false, 'Expired PKCE session rejected');
  if (!expired.success) {
    assertEqual(expired.errorCode, 'EXPIRED_AUTH', 'Reports EXPIRED_AUTH');
  }

  // 4. Verified exchange with user.info.basic only MUST NOT fabricate/keep username
  savePendingPkce({
    state: 'state_basic',
    codeVerifier: 'verifier_basic',
    redirectUri: 'https://syntxrr.example.com/callback',
    requestedScopes: ['user.info.basic'],
    createdAt: 1000,
  });
  const basicResult = await handleTikTokAuthCallbackUrl(
    'https://syntxrr.example.com/callback?code=ok_code&state=state_basic',
    {
      nowMs: 2500,
      exchangeFn: async () => ({
        open_id: 'tt_open_basic',
        display_name: 'Streamer Basic',
        username: 'should_not_trust_without_profile_scope',
        scope: 'user.info.basic',
      }),
    }
  );
  assertEqual(basicResult.success, true, 'Basic scope login succeeds');
  if (basicResult.success) {
    assertEqual(basicResult.profile.openId, 'tt_open_basic', 'openId saved');
    assertEqual(basicResult.profile.username, undefined, 'username omitted without user.info.profile');
    assertEqual(basicResult.profile.displayName, 'Streamer Basic', 'displayName saved');
  }

  // 5. Verified exchange with user.info.profile populates username + updates account state
  savePendingPkce({
    state: 'state_profile',
    codeVerifier: 'verifier_profile',
    redirectUri: 'https://syntxrr.example.com/callback',
    requestedScopes: ['user.info.basic', 'user.info.profile'],
    createdAt: 1000,
  });
  const profileResult = await handleTikTokAuthCallbackUrl(
    'https://syntxrr.example.com/callback?code=ok_profile&state=state_profile',
    {
      nowMs: 3000,
      exchangeFn: async () => ({
        open_id: 'tt_open_profile',
        display_name: 'Streamer Pro',
        username: '@streamer_pro',
        scope: 'user.info.basic,user.info.profile',
      }),
    }
  );
  assertEqual(profileResult.success, true, 'Profile scope login succeeds');
  if (profileResult.success) {
    const linked = applyVerifiedProfileToAccountState(DEFAULT_TIKTOK_ACCOUNT_STATE, profileResult.profile);
    assertEqual(linked.isLinked, true, 'Account marked linked');
    assertEqual(linked.username, 'streamer_pro', 'Username populated when user.info.profile granted');
    assertEqual(linked.accountLinkStatus, 'linked', 'accountLinkStatus linked');
    assertEqual(linked.lastSuccessfulAuthorization, 3000, 'lastSuccessfulAuthorization recorded');
  }

  clearPendingPkce();
}

function runHonestStatusAndHudTests(): void {
  // Kondisi D: started without LIVE connection
  const noLiveSummary = buildModeAHonestStatus({
    account: {
      isLinked: true,
      openId: 'oid_1',
      username: 'kreator_a',
      connectionMethod: 'direct',
      fallbackEnabled: true,
      accountLinkStatus: 'linked',
    },
    connector: {
      state: 'disconnected',
      transport: 'none',
      connectionMethod: 'direct',
      roomStatus: 'unknown',
      username: '',
      roomId: '',
      viewerCount: 0,
      totalLikeCount: 0,
      message: 'Belum terhubung',
      updatedAt: 0,
    },
    companionRunning: true,
    sessionMode: 'without_live_connection',
  });
  assertEqual(noLiveSummary.accountLinked.label, 'Terhubung', 'Account remains linked');
  assertEqual(noLiveSummary.modeASession.label, 'Aktif (tanpa koneksi LIVE)', 'Session shows without LIVE connection');
  assertEqual(noLiveSummary.eventTransport.label, 'Disconnected', 'Event transport remains Disconnected');

  const hudNoLive = hudEventSourceStatus([], 'disconnected', 'without_live_connection');
  assertEqual(hudNoLive.text, 'Tanpa koneksi LIVE', 'HUD header shows without LIVE connection');
  const chatNoLive = buildChatModel([], 'chat', false, 0, 'disconnected', 'without_live_connection');
  assert(
    (chatNoLive.emptyText || '').includes('tanpa koneksi LIVE'),
    'HUD chat empty state informs LIVE events unavailable'
  );

  // Waiting for LIVE state separation
  const waitingSummary = buildModeAHonestStatus({
    account: {
      isLinked: true,
      openId: 'oid_1',
      username: 'kreator_a',
      connectionMethod: 'direct',
      fallbackEnabled: true,
      accountLinkStatus: 'linked',
    },
    connector: {
      state: 'waiting_for_live',
      transport: 'none',
      connectionMethod: 'direct',
      roomStatus: 'not_live',
      username: 'kreator_a',
      roomId: '',
      viewerCount: 0,
      totalLikeCount: 0,
      message: 'Menunggu @kreator_a memulai LIVE...',
      updatedAt: 0,
    },
    companionRunning: true,
    sessionMode: 'with_live_connector',
  });
  assertEqual(waitingSummary.roomStatus.label, 'Belum LIVE', 'Room status separates Belum LIVE');
  assertEqual(waitingSummary.eventTransport.label, 'Menunggu LIVE', 'Transport separates Menunggu LIVE');
}

function runTargetUsernameResolutionTests(): void {
  assertEqual(normalizeTikTokTargetUsername('  @@contoh_user  '), 'contoh_user', 'Normalizes leading @ and spaces');
  assertEqual(isValidTikTokTargetUsername('@contoh'), true, 'Validates @contoh');
  assertEqual(isValidTikTokTargetUsername('   '), false, 'Rejects empty username');
  assertEqual(isValidTikTokTargetUsername('@bad user!'), false, 'Rejects invalid characters');

  // Shared target username works even when OAuth is unconfigured/unlinked
  const resolvedPublic = resolveTikTokTargetUsername(
    { tiktokUsername: '  @contoh  ' },
    { isLinked: false, username: undefined }
  );
  assertEqual(resolvedPublic, 'contoh', 'Public target resolves without OAuth');

  // Manual target takes precedence over OAuth profile username
  const resolvedManualPriority = resolveTikTokTargetUsername(
    { tiktokUsername: 'target_live' },
    { isLinked: true, username: 'oauth_owner' }
  );
  assertEqual(resolvedManualPriority, 'target_live', 'Manual target takes priority over OAuth username');

  // Falls back to linked OAuth username if manual target is empty
  const resolvedFallback = resolveTikTokTargetUsername(
    { tiktokUsername: '' },
    { isLinked: true, username: '@oauth_owner' }
  );
  assertEqual(resolvedFallback, 'oauth_owner', 'Falls back to linked OAuth username when manual target empty');
}

async function runConnectionDiagnosticsTests(): Promise<void> {
  const hooks: {
    stateCb: ((p: NativeTikTokStatePayload) => void) | null;
    eventCb: ((p: NativeTikTokRawEventPayload) => void) | null;
  } = {
    stateCb: null,
    eventCb: null,
  };

  let nextConnectPayload: NativeTikTokStatePayload | null = null;

  const diagAdapter: TikTokTransportAdapter = {
    isSupported: () => true,
    connect: async (opts) => ({
      accepted: true,
      status: nextConnectPayload ?? {
        state: 'resolving_room',
        transport: 'none',
        connectionMethod: opts.connectionMethod,
        username: opts.username,
        roomId: '',
        viewerCount: 0,
        totalLikeCount: 0,
        message: `Resolving @${opts.username}`,
      },
    }),
    disconnect: async () => ({
      success: true,
      status: {
        state: 'disconnected',
        transport: 'none',
        username: 'diag_streamer',
        roomId: '',
        viewerCount: 0,
        totalLikeCount: 0,
        message: 'Disconnected',
        diagnosticStage: 'disconnected',
      },
    }),
    getStatus: async () => null,
    onState: async (cb) => {
      hooks.stateCb = cb;
      return { remove: async () => { hooks.stateCb = null; } };
    },
    onEvent: async (cb) => {
      hooks.eventCb = cb;
      return { remove: async () => { hooks.eventCb = null; } };
    },
  };

  const connector = new TikTokLiveConnector(diagAdapter);
  await connector.ensureListenersAttached();

  // 1. Legacy payload without diagnostics remains compatible
  await connector.connect({ username: 'legacy_user' });
  assertEqual(connector.getStatus().diagnostics, undefined, 'Legacy payload keeps diagnostics undefined');

  hooks.stateCb?.({
    state: 'connected_direct',
    transport: 'direct_ws',
    username: 'legacy_user',
    roomId: '10001',
    viewerCount: 12,
    totalLikeCount: 40,
    message: 'Connected legacy',
  });
  assertEqual(connector.getStatus().state, 'connected_direct', 'Legacy connected_direct works without diagnostics');
  assertEqual(connector.getStatus().diagnostics, undefined, 'Legacy connected payload still has no diagnostics');

  // 2. HTTP 101 websocket_open MUST NOT declare connected_direct
  hooks.stateCb?.({
    state: 'connecting_direct',
    transport: 'direct_ws',
    username: 'diag_streamer',
    roomId: '777888',
    viewerCount: 0,
    totalLikeCount: 0,
    message: 'WebSocket terbuka; meminta masuk ke room...',
    diagnosticStage: 'websocket_open',
    roomLookupHttpStatus: 200,
    hasTtwidCookie: true,
    websocketHttpStatus: 101,
    roomEntryFrameSent: false,
    roomEntryConfirmed: false,
    lastPayloadType: '',
    lastFrameReceivedAt: null,
    decodedEventCount: 0,
    lastDecodedEventMethod: '',
    lastEventReceivedAt: null,
    lastTransportError: '',
  });
  const wsOpenStatus = connector.getStatus();
  assertEqual(wsOpenStatus.state, 'connecting_direct', 'HTTP 101 must remain connecting_direct');
  assertEqual(connector.isConnected(), false, 'HTTP 101 must not mark connector connected');
  assertEqual(wsOpenStatus.diagnostics?.diagnosticStage, 'websocket_open', 'Stage is websocket_open');
  assertEqual(wsOpenStatus.diagnostics?.roomLookupHttpStatus, 200, 'Room lookup HTTP 200 preserved');
  assertEqual(wsOpenStatus.diagnostics?.websocketHttpStatus, 101, 'WebSocket HTTP 101 preserved');
  assertEqual(typeof wsOpenStatus.diagnostics?.hasTtwidCookie, 'boolean', 'hasTtwidCookie is strictly boolean');
  assertEqual(wsOpenStatus.diagnostics?.hasTtwidCookie, true, 'hasTtwidCookie true forwarded');
  assertEqual(wsOpenStatus.diagnostics?.roomEntryConfirmed, false, 'Room entry not yet confirmed on HTTP 101');

  // 3. Real Webcast event received BEFORE explicit im_enter_room_resp ACK is distinguished honestly
  hooks.stateCb?.({
    state: 'connected_direct',
    transport: 'direct_ws',
    username: 'diag_streamer',
    roomId: '777888',
    viewerCount: 33,
    totalLikeCount: 10,
    message: 'Terhubung langsung ke TikTok LIVE @diag_streamer',
    diagnosticStage: 'receiving_events',
    roomLookupHttpStatus: 200,
    hasTtwidCookie: true,
    websocketHttpStatus: 101,
    roomEntryFrameSent: true,
    roomEntryConfirmed: false,
    eventReceivedBeforeRoomAck: true,
    lastPayloadType: 'msg',
    lastFrameReceivedAt: 1731571201000,
    decodedEventCount: 1,
    lastDecodedEventMethod: 'WebcastChatMessage',
    lastEventReceivedAt: 1731571201010,
    lastTransportError: '',
  });
  const earlyEventStatus = connector.getStatus();
  assertEqual(earlyEventStatus.diagnostics?.roomEntryFrameSent, true, 'Room entry sent flag forwarded');
  assertEqual(
    earlyEventStatus.diagnostics?.roomEntryConfirmed,
    false,
    'Room ACK must remain false when only Webcast event arrived'
  );
  assertEqual(
    earlyEventStatus.diagnostics?.eventReceivedBeforeRoomAck,
    true,
    'Event before ACK recorded separately'
  );
  assertEqual(earlyEventStatus.diagnostics?.decodedEventCount, 1, 'Decoded event count forwarded');
  assertEqual(
    earlyEventStatus.diagnostics?.lastDecodedEventMethod,
    'WebcastChatMessage',
    'Last decoded method forwarded'
  );

  // 4. Explicit im_enter_room_resp confirms roomEntryConfirmed=true
  hooks.stateCb?.({
    state: 'connected_direct',
    transport: 'direct_ws',
    username: 'diag_streamer',
    roomId: '777888',
    viewerCount: 33,
    totalLikeCount: 10,
    message: 'Terhubung langsung ke TikTok LIVE @diag_streamer',
    diagnosticStage: 'connected',
    roomLookupHttpStatus: 200,
    hasTtwidCookie: true,
    websocketHttpStatus: 101,
    roomEntryFrameSent: true,
    roomEntryConfirmed: true,
    eventReceivedBeforeRoomAck: false,
    lastPayloadType: 'im_enter_room_resp',
    lastFrameReceivedAt: 1731571202000,
    decodedEventCount: 1,
    lastDecodedEventMethod: 'WebcastChatMessage',
    lastEventReceivedAt: 1731571201010,
    lastTransportError: '',
  });
  assertEqual(
    connector.getStatus().diagnostics?.roomEntryConfirmed,
    true,
    'Explicit im_enter_room_resp sets roomEntryConfirmed=true'
  );
  assertEqual(
    connector.getStatus().diagnostics?.lastPayloadType,
    'im_enter_room_resp',
    'lastPayloadType records im_enter_room_resp'
  );

  // 5. Credential, cookie, and raw chat payload sanitization in diagnostics
  hooks.stateCb?.({
    state: 'reconnecting',
    transport: 'direct_ws',
    username: 'diag_streamer',
    roomId: '777888',
    viewerCount: 0,
    totalLikeCount: 0,
    message: 'Reconnecting',
    diagnosticStage: 'reconnecting',
    roomLookupHttpStatus: 200,
    hasTtwidCookie: 'ttwid=super_secret_cookie_value' as unknown as boolean,
    websocketHttpStatus: 403,
    roomEntryFrameSent: true,
    roomEntryConfirmed: false,
    lastPayloadType: 'WebcastChat raw payload {secret}',
    decodedEventCount: 2,
    lastDecodedEventMethod: 'halo halo chat text should not pass',
    lastTransportError:
      'Gagal ke https://ws.eulerstream.com?apiKey=my_euler_key&jwtKey=my_jwt_val&ttwid=cookie123 Cookie: ttwid=abc eyJhbGciOiJIUzI1NiJ9.cGF5bG9hZA.c2ln',
  });
  const sanitizedDiag = connector.getStatus().diagnostics;
  assertEqual(typeof sanitizedDiag?.hasTtwidCookie, 'boolean', 'Untyped cookie string coerced safely to boolean');
  assertEqual(sanitizedDiag?.hasTtwidCookie, false, 'Non-boolean cookie string never treated as true');
  assertEqual(sanitizedDiag?.lastPayloadType, null, 'Non-identifier payload type rejected');
  assertEqual(sanitizedDiag?.lastDecodedEventMethod, null, 'Raw chat text in method field rejected');
  const errStr = sanitizedDiag?.lastTransportError ?? '';
  assert(!errStr.includes('my_euler_key'), 'Euler API key redacted from lastTransportError');
  assert(!errStr.includes('my_jwt_val'), 'Euler JWT redacted from lastTransportError');
  assert(!errStr.includes('cookie123'), 'Cookie value redacted from lastTransportError');
  assert(!errStr.includes('eyJhbGciOiJIUzI1NiJ9'), 'JWT token redacted from lastTransportError');
  assertEqual(
    sanitizeDiagnosticErrorMessage('Error with token=abc123&sessionid=xyz999'),
    'Error with token=[REDACTED]&sessionid=[REDACTED]',
    'Sanitizer masks query credentials'
  );

  // 6. Starting a new session resets old session diagnostics (ACK, event counts, errors never carried over)
  nextConnectPayload = {
    state: 'resolving_room',
    transport: 'none',
    connectionMethod: 'direct',
    username: 'fresh_creator',
    roomId: '',
    viewerCount: 0,
    totalLikeCount: 0,
    message: 'Mencari room LIVE @fresh_creator...',
    diagnosticStage: 'resolving_room',
    roomLookupHttpStatus: null,
    hasTtwidCookie: false,
    websocketHttpStatus: null,
    roomEntryFrameSent: false,
    roomEntryConfirmed: false,
    eventReceivedBeforeRoomAck: false,
    lastPayloadType: '',
    lastFrameReceivedAt: null,
    decodedEventCount: 0,
    lastDecodedEventMethod: '',
    lastEventReceivedAt: null,
    lastTransportError: '',
  };
  const freshSession = await connector.connect({ username: 'fresh_creator' });
  assertEqual(freshSession.diagnostics?.diagnosticStage, 'resolving_room', 'New session starts at resolving_room');
  assertEqual(freshSession.diagnostics?.roomLookupHttpStatus, null, 'New session clears old HTTP status');
  assertEqual(freshSession.diagnostics?.hasTtwidCookie, false, 'New session clears old cookie state');
  assertEqual(freshSession.diagnostics?.websocketHttpStatus, null, 'New session clears old WS HTTP status');
  assertEqual(freshSession.diagnostics?.roomEntryFrameSent, false, 'New session clears old roomEntryFrameSent');
  assertEqual(freshSession.diagnostics?.roomEntryConfirmed, false, 'New session clears old roomEntryConfirmed');
  assertEqual(freshSession.diagnostics?.decodedEventCount, 0, 'New session resets decodedEventCount');
  assertEqual(freshSession.diagnostics?.lastTransportError, null, 'New session clears old transport error');

  // 7. New session reset holds even when adapter returns accepted:true without status
  hooks.stateCb?.({
    state: 'connected_direct',
    transport: 'direct_ws',
    username: 'fresh_creator',
    roomId: '999000',
    viewerCount: 5,
    totalLikeCount: 10,
    message: 'Connected',
    diagnosticStage: 'connected',
    roomLookupHttpStatus: 200,
    hasTtwidCookie: true,
    websocketHttpStatus: 101,
    roomEntryFrameSent: true,
    roomEntryConfirmed: true,
    decodedEventCount: 7,
    lastDecodedEventMethod: 'WebcastChatMessage',
  });
  assertEqual(connector.getStatus().diagnostics?.roomEntryConfirmed, true, 'Prior session has roomEntryConfirmed=true');
  const noStatusHooks: {
    stateCb: ((payload: NativeTikTokStatePayload) => void) | null;
  } = { stateCb: null };
  const noStatusAdapterConnector = new TikTokLiveConnector({
    ...diagAdapter,
    onState: async (cb) => {
      noStatusHooks.stateCb = cb;
      return {
        remove: async () => {
          noStatusHooks.stateCb = null;
        },
      };
    },
    onEvent: async () => ({ remove: async () => {} }),
    connect: async () => ({ accepted: true }),
  });
  // Seed prior session diagnostics on the connector
  await noStatusAdapterConnector.ensureListenersAttached();
  noStatusHooks.stateCb?.({
    state: 'connected_direct',
    transport: 'direct_ws',
    username: 'old_creator',
    roomId: '111',
    viewerCount: 1,
    totalLikeCount: 1,
    message: 'Connected old',
    diagnosticStage: 'connected',
    roomEntryConfirmed: true,
    decodedEventCount: 9,
  });
  assertEqual(
    noStatusAdapterConnector.getStatus().diagnostics?.roomEntryConfirmed,
    true,
    'Old session had roomEntryConfirmed=true'
  );
  const newNoStatusRes = await noStatusAdapterConnector.connect({ username: 'new_creator' });
  assertEqual(
    newNoStatusRes.diagnostics,
    undefined,
    'Starting new session wipes prior diagnostics before native emits fresh snapshot'
  );
  await noStatusAdapterConnector.destroy();

  // 8. WebSocket handshake diagnostics extraction & sanitization (HTTP 200 / 302 / 403)
  hooks.stateCb?.({
    state: 'reconnecting',
    transport: 'direct_ws',
    username: 'diag_streamer',
    roomId: '777888',
    viewerCount: 0,
    totalLikeCount: 0,
    message: 'Reconnecting',
    diagnosticStage: 'reconnecting',
    roomLookupHttpStatus: 200,
    hasTtwidCookie: false,
    websocketHttpStatus: 200,
    websocketAttemptHost: 'webcast-ws.tiktok.com',
    websocketContentType: 'text/html; charset=utf-8',
    websocketRedirectLocation: 'https://www.tiktok.com/verify/page?ttwid=secret_cookie&token=abc#frag',
    websocketServerHeader: 'AkamaiGHost Bearer secret_tok',
    websocketUpgradeHeader: '',
    websocketConnectionHeader: 'keep-alive',
    websocketHasAcceptHeader: false,
    websocketBodyBytes: 2048,
    websocketBodyKind: 'html',
    websocketResponseClass: 'edge_html',
    websocketRejectionReason:
      'Handshake WebSocket ditolak server (HTTP 200; respons HTML edge/HTTP biasa). token=abc',
    roomEntryFrameSent: false,
    roomEntryConfirmed: false,
    decodedEventCount: 0,
  });
  const hsDiag = connector.getStatus().diagnostics;
  assertEqual(hsDiag?.websocketAttemptHost, 'webcast-ws.tiktok.com', 'Attempt host forwarded');
  assertEqual(hsDiag?.websocketHttpStatus, 200, 'WS HTTP 200 forwarded');
  assertEqual(hsDiag?.websocketContentType, 'text/html; charset=utf-8', 'Content-Type forwarded');
  assertEqual(
    hsDiag?.websocketRedirectLocation,
    'www.tiktok.com/verify/page',
    'Redirect Location stripped to host + path without query or fragment'
  );
  assert(
    Boolean(hsDiag?.websocketServerHeader?.includes('AkamaiGHost')) &&
      !(hsDiag?.websocketServerHeader ?? '').includes('secret_tok'),
    'Server header preserved safely and bearer redacted'
  );
  assertEqual(hsDiag?.websocketUpgradeHeader, null, 'Empty upgrade header normalized to null');
  assertEqual(hsDiag?.websocketConnectionHeader, 'keep-alive', 'Connection header forwarded');
  assertEqual(hsDiag?.websocketHasAcceptHeader, false, 'websocketHasAcceptHeader false forwarded');
  assertEqual(hsDiag?.websocketBodyBytes, 2048, 'websocketBodyBytes forwarded');
  assertEqual(hsDiag?.websocketBodyKind, 'html', 'websocketBodyKind forwarded');
  assertEqual(hsDiag?.websocketResponseClass, 'edge_html', 'websocketResponseClass forwarded');
  assert(
    !(hsDiag?.websocketRejectionReason ?? '').includes('=abc'),
    'Token query param redacted from websocketRejectionReason'
  );
  assertEqual(
    sanitizeDiagnosticRedirectLocation('https://user:pass@www.tiktok.com/login?next=1#top'),
    'www.tiktok.com/login',
    'Redirect sanitizer drops userinfo, query, and fragment'
  );

  // 8b. Anonymous cookie warm-up diagnostics extraction & allowlist checks
  hooks.stateCb?.({
    state: 'connecting_direct',
    transport: 'direct_ws',
    username: 'diag_streamer',
    roomId: '777888',
    viewerCount: 0,
    totalLikeCount: 0,
    message: 'Connecting direct',
    diagnosticStage: 'room_resolved',
    roomLookupHttpStatus: 200,
    hasTtwidCookie: true,
    cookieWarmUpHomepageHttpStatus: 200,
    cookieWarmUpHomepageHasSetCookie: true,
    cookieWarmUpHomepageCookieCount: 2,
    cookieWarmUpHomepageHasTtwid: true,
    cookieWarmUpLivePageAttempted: false,
    cookieWarmUpLivePageHttpStatus: null,
    cookieWarmUpLivePageHasSetCookie: null,
    cookieWarmUpLivePageCookieCount: null,
    cookieWarmUpLivePageHasTtwid: null,
    cookieWarmUpResult: 'TTWID_FOUND_ON_HOMEPAGE',
    roomEntryFrameSent: false,
    roomEntryConfirmed: false,
    decodedEventCount: 0,
  });
  const homepageWarmUpDiag = connector.getStatus().diagnostics;
  assertEqual(homepageWarmUpDiag?.cookieWarmUpHomepageHttpStatus, 200, 'Homepage HTTP 200 forwarded');
  assertEqual(homepageWarmUpDiag?.cookieWarmUpHomepageHasSetCookie, true, 'Homepage Set-Cookie boolean forwarded');
  assertEqual(homepageWarmUpDiag?.cookieWarmUpHomepageCookieCount, 2, 'Homepage cookie count forwarded');
  assertEqual(homepageWarmUpDiag?.cookieWarmUpHomepageHasTtwid, true, 'Homepage ttwid boolean forwarded');
  assertEqual(homepageWarmUpDiag?.cookieWarmUpLivePageAttempted, false, 'LIVE page not attempted forwarded');
  assertEqual(homepageWarmUpDiag?.cookieWarmUpLivePageHttpStatus, null, 'LIVE page HTTP stays null when skipped');
  assertEqual(homepageWarmUpDiag?.cookieWarmUpResult, 'TTWID_FOUND_ON_HOMEPAGE', 'Homepage warm-up result forwarded');

  hooks.stateCb?.({
    state: 'reconnecting',
    transport: 'direct_ws',
    username: 'diag_streamer',
    roomId: '777888',
    viewerCount: 0,
    totalLikeCount: 0,
    message: 'Reconnecting',
    diagnosticStage: 'reconnecting',
    roomLookupHttpStatus: 200,
    hasTtwidCookie: false,
    cookieWarmUpHomepageHttpStatus: 200,
    cookieWarmUpHomepageHasSetCookie: true,
    cookieWarmUpHomepageCookieCount: 1,
    cookieWarmUpHomepageHasTtwid: false,
    cookieWarmUpLivePageAttempted: true,
    cookieWarmUpLivePageHttpStatus: 200,
    cookieWarmUpLivePageHasSetCookie: false,
    cookieWarmUpLivePageCookieCount: 0,
    cookieWarmUpLivePageHasTtwid: false,
    cookieWarmUpResult: 'TTWID_NOT_FOUND',
  });
  const liveWarmUpDiag = connector.getStatus().diagnostics;
  assertEqual(liveWarmUpDiag?.cookieWarmUpLivePageAttempted, true, 'LIVE page attempted forwarded');
  assertEqual(liveWarmUpDiag?.cookieWarmUpLivePageHttpStatus, 200, 'LIVE page HTTP forwarded');
  assertEqual(liveWarmUpDiag?.cookieWarmUpLivePageHasSetCookie, false, 'LIVE page Set-Cookie forwarded');
  assertEqual(liveWarmUpDiag?.cookieWarmUpLivePageCookieCount, 0, 'LIVE page cookie count forwarded');
  assertEqual(liveWarmUpDiag?.cookieWarmUpLivePageHasTtwid, false, 'LIVE page ttwid forwarded');
  assertEqual(liveWarmUpDiag?.cookieWarmUpResult, 'TTWID_NOT_FOUND', 'TTWID_NOT_FOUND forwarded');

  hooks.stateCb?.({
    state: 'reconnecting',
    transport: 'direct_ws',
    username: 'diag_streamer',
    roomId: '777888',
    viewerCount: 0,
    totalLikeCount: 0,
    message: 'Reconnecting',
    diagnosticStage: 'reconnecting',
    cookieWarmUpResult: 'ttwid=secret_cookie_should_never_pass' as any,
  });
  assertEqual(
    connector.getStatus().diagnostics?.cookieWarmUpResult,
    null,
    'Unexpected non-allowlisted cookieWarmUpResult must be rejected as null'
  );

  // 9. Native Java & IntegrationsView static diagnostic contract checks
  const javaSrc = readFileSync(
    resolve(process.cwd(), 'android/app/src/main/java/com/syntxrr/streamtools/TikTokLiveConnector.java'),
    'utf8'
  );
  const resolverSrc = readFileSync(
    resolve(process.cwd(), 'android/app/src/main/java/com/syntxrr/streamtools/TikTokRoomResolver.java'),
    'utf8'
  );
  const requiredJavaKeys = [
    '"diagnosticStage"',
    '"roomLookupHttpStatus"',
    '"hasTtwidCookie"',
    '"cookieWarmUpHomepageHttpStatus"',
    '"cookieWarmUpHomepageHasSetCookie"',
    '"cookieWarmUpHomepageCookieCount"',
    '"cookieWarmUpHomepageHasTtwid"',
    '"cookieWarmUpLivePageAttempted"',
    '"cookieWarmUpLivePageHttpStatus"',
    '"cookieWarmUpLivePageHasSetCookie"',
    '"cookieWarmUpLivePageCookieCount"',
    '"cookieWarmUpLivePageHasTtwid"',
    '"cookieWarmUpResult"',
    '"websocketHttpStatus"',
    '"websocketAttemptHost"',
    '"websocketContentType"',
    '"websocketRedirectLocation"',
    '"websocketServerHeader"',
    '"websocketUpgradeHeader"',
    '"websocketConnectionHeader"',
    '"websocketHasAcceptHeader"',
    '"websocketBodyBytes"',
    '"websocketBodyKind"',
    '"websocketResponseClass"',
    '"websocketRejectionReason"',
    '"roomEntryFrameSent"',
    '"roomEntryConfirmed"',
    '"lastPayloadType"',
    '"lastFrameReceivedAt"',
    '"decodedEventCount"',
    '"lastDecodedEventMethod"',
    '"lastEventReceivedAt"',
    '"lastTransportError"',
  ];
  for (const key of requiredJavaKeys) {
    assert(javaSrc.includes(key), `TikTokLiveConnector.java must emit ${key}`);
  }
  const requiredWarmUpResults = [
    '"TTWID_FOUND_ON_HOMEPAGE"',
    '"TTWID_FOUND_ON_LIVE_PAGE"',
    '"TTWID_NOT_FOUND"',
    '"LIVE_PAGE_NOT_ATTEMPTED"',
    '"WARMUP_FAILED"',
  ];
  for (const resCode of requiredWarmUpResults) {
    assert(resolverSrc.includes(resCode), `TikTokRoomResolver.java must support ${resCode}`);
  }
  const requiredStages = [
    '"idle"',
    '"resolving_room"',
    '"room_resolved"',
    '"websocket_connecting"',
    '"websocket_open"',
    '"room_entry_sent"',
    '"waiting_room_ack"',
    '"connected"',
    '"receiving_events"',
    '"reconnecting"',
    '"waiting_for_live"',
    '"error"',
    '"disconnected"',
  ];
  for (const stage of requiredStages) {
    assert(javaSrc.includes(stage), `TikTokLiveConnector.java must support stage ${stage}`);
  }

  const integrationsSrc = readFileSync(
    resolve(process.cwd(), 'src/components/IntegrationsView.tsx'),
    'utf8'
  );
  assert(
    integrationsSrc.includes('Detail Diagnostik Koneksi'),
    'IntegrationsView must include Detail Diagnostik Koneksi toggle'
  );
  assert(
    integrationsSrc.includes('Diagnostik Handshake WebSocket'),
    'IntegrationsView must include Diagnostik Handshake WebSocket section'
  );
  assert(
    integrationsSrc.includes('Diagnostik Cookie Warm-up'),
    'IntegrationsView must include Diagnostik Cookie Warm-up section'
  );
  const requiredCookieWarmUpLabels = [
    'Homepage HTTP',
    'Homepage Set-Cookie',
    'Homepage Cookie Count',
    'Homepage ttwid',
    'LIVE Page HTTP',
    'LIVE Page Set-Cookie',
    'LIVE Page Cookie Count',
    'LIVE Page ttwid',
    'Cookie Warm-up Result',
    'Not attempted',
  ];
  for (const label of requiredCookieWarmUpLabels) {
    assert(integrationsSrc.includes(label), `IntegrationsView must include ${label}`);
  }
  assert(
    integrationsSrc.includes('Host percobaan'),
    'IntegrationsView must include Host percobaan'
  );
  assert(
    integrationsSrc.includes('Alasan handshake ditolak'),
    'IntegrationsView must include Alasan handshake ditolak'
  );
  assert(
    integrationsSrc.includes('Belum tersedia'),
    'IntegrationsView must display Belum tersedia when diagnostic data is unavailable'
  );

  // 10. Deterministic Direct rejection transitions cleanly to error, preserves roomStatus & diagnostics, and allows fresh retry
  assert(
    javaSrc.includes('DIRECT_TTWID_REQUIRED') &&
      javaSrc.includes('DIRECT_WS_HANDSHAKE_REJECTED') &&
      javaSrc.includes('MAX_DETERMINISTIC_DIRECT_RETRIES') &&
      javaSrc.includes('isDeterministicDirectHandshakeRejection') &&
      javaSrc.includes('TikTokRoomResolver.tryFetchTtwidFromCheckEndpoint') &&
      javaSrc.includes('TikTokRoomResolver.fetchInitialWebcastResponse'),
    'TikTokLiveConnector.java must implement im/fetch + ttwid/check bootstrap and bounded deterministic rejection handling'
  );
  assert(
    !javaSrc.includes('Do not abandon a valid LIVE target after a temporary outage'),
    'TikTokLiveConnector.java must not contain infinite mReconnectAttempt=0 loop'
  );

  let nativeConnectCalls = 0;
  const deterministicHooks: {
    stateCb: ((payload: NativeTikTokStatePayload) => void) | null;
  } = { stateCb: null };
  const deterministicConnector = new TikTokLiveConnector({
    isSupported: () => true,
    onState: async (cb) => {
      deterministicHooks.stateCb = cb;
      return {
        remove: async () => {
          deterministicHooks.stateCb = null;
        },
      };
    },
    onEvent: async () => ({ remove: async () => {} }),
    getStatus: async () => null,
    disconnect: async () => ({ success: true }),
    connect: async () => {
      nativeConnectCalls++;
      return {
        accepted: true,
        status: {
          state: 'resolving_room',
          transport: 'none',
          connectionMethod: 'direct',
          roomStatus: 'unknown',
          username: '.jejeangela',
          roomId: '',
          viewerCount: 0,
          totalLikeCount: 0,
          message: 'Mencari room LIVE @.jejeangela...',
        },
      };
    },
  });

  await deterministicConnector.connect({ username: '@.jejeangela', connectionMethod: 'direct' });
  assertEqual(nativeConnectCalls, 1, 'First connect reaches native adapter');

  deterministicHooks.stateCb?.({
    state: 'error',
    transport: 'none',
    connectionMethod: 'direct',
    roomStatus: 'live',
    username: '.jejeangela',
    roomId: '7712777833754118933',
    viewerCount: 0,
    totalLikeCount: 0,
    message: 'Handshake WebSocket ditolak server (HTTP 200). TikTok tidak menerbitkan cookie ttwid anonim.',
    errorCode: 'DIRECT_TTWID_REQUIRED',
    diagnosticStage: 'error',
    roomLookupHttpStatus: 200,
    hasTtwidCookie: false,
    cookieWarmUpHomepageHttpStatus: 200,
    cookieWarmUpHomepageHasSetCookie: true,
    cookieWarmUpHomepageCookieCount: 1,
    cookieWarmUpHomepageHasTtwid: false,
    cookieWarmUpLivePageAttempted: true,
    cookieWarmUpLivePageHttpStatus: 200,
    cookieWarmUpLivePageHasSetCookie: true,
    cookieWarmUpLivePageCookieCount: 1,
    cookieWarmUpLivePageHasTtwid: false,
    cookieWarmUpResult: 'TTWID_NOT_FOUND',
    websocketHttpStatus: 200,
    websocketAttemptHost: 'webcast-ws.us.tiktok.com',
    websocketBodyBytes: 0,
    websocketBodyKind: 'empty',
    websocketResponseClass: 'upgrade_missing',
    roomEntryFrameSent: false,
    roomEntryConfirmed: false,
    decodedEventCount: 0,
  });

  const failedStatus = deterministicConnector.getStatus();
  assertEqual(failedStatus.state, 'error', 'Deterministic rejection lands in error state');
  assertEqual(failedStatus.errorCode, 'DIRECT_TTWID_REQUIRED', 'Preserves DIRECT_TTWID_REQUIRED errorCode');
  assertEqual(failedStatus.roomStatus, 'live', 'Preserves resolved LIVE roomStatus on transport error');
  assertEqual(failedStatus.roomId, '7712777833754118933', 'Preserves resolved roomId on transport error');
  assertEqual(failedStatus.diagnostics?.websocketResponseClass, 'upgrade_missing', 'Preserves WS diagnostics');
  assertEqual(deterministicConnector.isActiveSession(), false, 'Error state is not treated as active session');

  await deterministicConnector.connect({ username: '@.jejeangela', connectionMethod: 'direct' });
  assertEqual(nativeConnectCalls, 2, 'Manual retry after deterministic error starts fresh native connect');
  await deterministicConnector.destroy();

  await connector.disconnect();
  await connector.destroy();
}

async function runGiftComboTerminalUpdateTests(): Promise<void> {
  // Normalizer unit checks for combo progression, terminal update, identical terminal replay, and non-combo gift
  const normalizer = new TikTokEventNormalizer(20);

  // Test 1 & 2 (normalizer level): repeatCount=5, repeatEnd=0 -> diterima, lalu repeatCount=5, repeatEnd=1 -> terminal metadata update
  const activeCombo = normalizer.normalize({
    method: 'WebcastGiftMessage',
    msgId: 'combo_500',
    username: 'sultan_a',
    giftId: '5655',
    giftName: 'Rose',
    repeatCount: 5,
    repeatEnd: 0,
    diamondCount: 1,
  });
  assert(activeCombo.event !== null, 'Test 1: repeatCount=5, repeatEnd=0 accepted');
  assertEqual(activeCombo.event?.repeatCount, 5, 'Test 1: repeatCount is 5');
  assertEqual(activeCombo.event?.repeatEnd, false, 'Test 1: repeatEnd is false while combo active');
  assertEqual(activeCombo.giftComboUpdate, undefined, 'Test 1: initial frame has no giftComboUpdate');

  const terminalUpdate = normalizer.normalize({
    method: 'WebcastGiftMessage',
    msgId: 'combo_500',
    username: 'sultan_a',
    giftId: '5655',
    giftName: 'Rose',
    repeatCount: 5,
    repeatEnd: 1,
    diamondCount: 1,
  });
  assertEqual(terminalUpdate.event, null, 'Test 2: repeatCount=5, repeatEnd=1 does not emit second gift event');
  assert(terminalUpdate.giftComboUpdate !== undefined, 'Test 2: emits giftComboUpdate metadata');
  assertEqual(terminalUpdate.giftComboUpdate?.id, activeCombo.event?.id, 'Test 2: targets same event id');
  assertEqual(terminalUpdate.giftComboUpdate?.repeatCount, 5, 'Test 2: preserves repeatCount=5');
  assertEqual(terminalUpdate.giftComboUpdate?.repeatEnd, true, 'Test 2: marks combo finished (repeatEnd=true)');

  // Test 7: Replay identik terminal (repeatCount=5, repeatEnd=1 kedua kali) ditolak
  const terminalReplay = normalizer.normalize({
    method: 'WebcastGiftMessage',
    msgId: 'combo_500',
    username: 'sultan_a',
    giftId: '5655',
    giftName: 'Rose',
    repeatCount: 5,
    repeatEnd: 1,
    diamondCount: 1,
  });
  assertEqual(terminalReplay.event, null, 'Test 7: identical terminal replay emits no event');
  assertEqual(terminalReplay.giftComboUpdate, undefined, 'Test 7: identical terminal replay emits no metadata update');
  assertEqual(terminalReplay.ignoredReason, 'duplicate', 'Test 7: identical terminal replay rejected as duplicate');

  // Test 8: Combo progression repeatCount naik (1 -> 3 -> 5) dengan repeatEnd 0 -> 0 -> 1 tetap akurat
  const step1 = normalizer.normalize({
    method: 'WebcastGiftMessage',
    msgId: 'combo_prog',
    username: 'sultan_b',
    giftId: '5879',
    giftName: 'Doughnut',
    repeatCount: 1,
    repeatEnd: 0,
    diamondCount: 30,
  });
  const step3 = normalizer.normalize({
    method: 'WebcastGiftMessage',
    msgId: 'combo_prog',
    username: 'sultan_b',
    giftId: '5879',
    giftName: 'Doughnut',
    repeatCount: 3,
    repeatEnd: 0,
    diamondCount: 30,
  });
  const step5 = normalizer.normalize({
    method: 'WebcastGiftMessage',
    msgId: 'combo_prog',
    username: 'sultan_b',
    giftId: '5879',
    giftName: 'Doughnut',
    repeatCount: 5,
    repeatEnd: 1,
    diamondCount: 30,
  });
  assertEqual(step1.event?.repeatCount, 1, 'Test 8: step 1 repeatCount=1');
  assertEqual(step1.event?.repeatEnd, false, 'Test 8: step 1 active');
  assertEqual(step3.event?.repeatCount, 3, 'Test 8: step 3 repeatCount=3');
  assertEqual(step3.event?.repeatEnd, false, 'Test 8: step 3 active');
  assertEqual(step5.event?.repeatCount, 5, 'Test 8: step 5 repeatCount=5');
  assertEqual(step5.event?.repeatEnd, true, 'Test 8: step 5 terminal');
  assertEqual(step5.event?.amount, 150, 'Test 8: step 5 coin amount = 30 * 5');

  // Test 9: Non-combo gift (tunggal dengan repeatEnd=1 dan tanpa repeatEnd) tetap berjalan normal
  const singleWithEnd = normalizer.normalize({
    method: 'WebcastGiftMessage',
    msgId: 'single_1',
    username: 'fan_1',
    giftId: '6001',
    giftName: 'TikTok',
    repeatCount: 1,
    repeatEnd: 1,
    diamondCount: 1,
  });
  assert(singleWithEnd.event !== null, 'Test 9a: single gift with repeatEnd=1 accepted');
  assertEqual(singleWithEnd.event?.repeatCount, 1, 'Test 9a: single gift repeatCount=1');
  assertEqual(singleWithEnd.event?.repeatEnd, true, 'Test 9a: single gift repeatEnd=true');

  const singleWithoutEnd = normalizer.normalize({
    method: 'WebcastGiftMessage',
    msgId: 'single_2',
    username: 'fan_2',
    giftId: '6002',
    giftName: 'GG',
    repeatCount: 1,
    diamondCount: 1,
  });
  assert(singleWithoutEnd.event !== null, 'Test 9b: single gift without repeatEnd accepted');
  assertEqual(singleWithoutEnd.event?.repeatEnd, undefined, 'Test 9b: repeatEnd stays undefined when omitted');

  // End-to-end integration test through TikTokLiveConnector -> real streamEventBus -> TTS, Soundboard, Floating Alert, Studio/Consumers
  const origTtsConfig = ttsService.getConfig();
  const origSpeak = ttsService.speak;
  const origPlaySfx = soundboardEngine.playSynthesizedSFX;

  const ttsCalls: string[] = [];
  const sfxCalls: string[] = [];
  const floatingAlertsReceived: StreamEvent[] = [];
  const studioEffectTriggers: StreamEvent[] = [];
  const consumerUpdates: Array<{ update: StreamEventMetadataUpdate; updatedEvent?: StreamEvent }> = [];

  streamEventBus.clearHistory();
  ttsService.updateConfig({ enabled: true, readGifts: true });
  (ttsService as unknown as { speak: (text: string, force?: boolean) => boolean }).speak = (text: string) => {
    ttsCalls.push(text);
    return true;
  };
  (
    soundboardEngine as unknown as {
      playSynthesizedSFX: (type: 'cheer' | 'horn' | 'level_up' | 'game_over' | 'tada' | 'bell') => Promise<{ ok: true }>;
    }
  ).playSynthesizedSFX = async (type) => {
    sfxCalls.push(type);
    return { ok: true };
  };

  const unsubAlert = streamEventBus.subscribe((ev) => {
    floatingAlertsReceived.push(ev);
    studioEffectTriggers.push(ev);
  });
  const unsubUpdates = streamEventBus.subscribeUpdates((update, updatedEvent) => {
    consumerUpdates.push({ update, updatedEvent });
  });

  let eventCallback: ((payload: NativeTikTokRawEventPayload) => void) | null = null;
  const busConnector = new TikTokLiveConnector({
    isSupported: () => true,
    connect: async () => ({ accepted: true }),
    disconnect: async () => ({ success: true }),
    getStatus: async () => null,
    onState: async () => ({ remove: async () => {} }),
    onEvent: async (cb) => {
      eventCallback = cb;
      return {
        remove: async () => {
          eventCallback = null;
        },
      };
    },
  });

  try {
    await busConnector.ensureListenersAttached();
    assert(eventCallback !== null, 'Connector attached onEvent listener');

    // Frame 1: repeatCount=5, repeatEnd=0
    eventCallback!({
      method: 'WebcastGiftMessage',
      msgId: 'e2e_combo_900',
      username: 'donatur_e2e',
      giftId: '7777',
      giftName: 'Galaxy',
      repeatCount: 5,
      repeatEnd: 0,
      diamondCount: 1000,
    });

    assertEqual(streamEventBus.getHistory().length, 1, 'E2E Test 1: 1 gift event added to bus history');
    assertEqual(streamEventBus.getHistory()[0]?.repeatEnd, false, 'E2E Test 1: initial history item has repeatEnd=false');
    assertEqual(ttsCalls.length, 1, 'E2E Test 4: TTS gift triggered once initially');
    assertEqual(sfxCalls.length, 1, 'E2E Test 5: Soundboard gift triggered once initially');
    assertEqual(sfxCalls[0], 'level_up', 'E2E Test 5: Soundboard played level_up');
    assertEqual(floatingAlertsReceived.length, 1, 'E2E Test 6: Floating alert triggered once initially');
    assertEqual(studioEffectTriggers.length, 1, 'E2E Test 6: Studio effect listener triggered once initially');
    assertEqual(consumerUpdates.length, 0, 'E2E Test 3: no metadata update yet');

    // Frame 2: msgId sama, giftId sama, repeatCount sama (5), repeatEnd=1
    eventCallback!({
      method: 'WebcastGiftMessage',
      msgId: 'e2e_combo_900',
      username: 'donatur_e2e',
      giftId: '7777',
      giftName: 'Galaxy',
      repeatCount: 5,
      repeatEnd: 1,
      diamondCount: 1000,
    });

    assertEqual(streamEventBus.getHistory().length, 1, 'E2E Test 2: history still has 1 gift (no duplicate gift event)');
    assertEqual(streamEventBus.getHistory()[0]?.repeatEnd, true, 'E2E Test 3: bus history updated in-place to repeatEnd=true');
    assertEqual(consumerUpdates.length, 1, 'E2E Test 3: terminal update delivered to consumer subscriber');
    assertEqual(consumerUpdates[0]?.update.repeatEnd, true, 'E2E Test 3: consumer update has repeatEnd=true');
    assertEqual(consumerUpdates[0]?.updatedEvent?.repeatEnd, true, 'E2E Test 3: consumer updatedEvent reflects repeatEnd=true');
    assertEqual(ttsCalls.length, 1, 'E2E Test 4: TTS gift still ran ONLY ONCE after terminal update');
    assertEqual(sfxCalls.length, 1, 'E2E Test 5: Soundboard gift still ran ONLY ONCE after terminal update');
    assertEqual(floatingAlertsReceived.length, 1, 'E2E Test 6: Floating alert still ran ONLY ONCE after terminal update');
    assertEqual(studioEffectTriggers.length, 1, 'E2E Test 6: Studio effect listener still ran ONLY ONCE after terminal update');

    // Frame 3: identical terminal replay (repeatCount=5, repeatEnd=1) MUST NOT emit update or side effect
    eventCallback!({
      method: 'WebcastGiftMessage',
      msgId: 'e2e_combo_900',
      username: 'donatur_e2e',
      giftId: '7777',
      giftName: 'Galaxy',
      repeatCount: 5,
      repeatEnd: 1,
      diamondCount: 1000,
    });

    assertEqual(streamEventBus.getHistory().length, 1, 'E2E Test 7: history count stays 1 on terminal replay');
    assertEqual(consumerUpdates.length, 1, 'E2E Test 7: terminal replay does not emit duplicate metadata update');
    assertEqual(ttsCalls.length, 1, 'E2E Test 7: TTS count stays 1 on terminal replay');
    assertEqual(sfxCalls.length, 1, 'E2E Test 7: Soundboard count stays 1 on terminal replay');
    assertEqual(floatingAlertsReceived.length, 1, 'E2E Test 7: Floating alert count stays 1 on terminal replay');
  } finally {
    unsubAlert();
    unsubUpdates();
    await busConnector.destroy();
    (ttsService as unknown as { speak: typeof origSpeak }).speak = origSpeak;
    (soundboardEngine as unknown as { playSynthesizedSFX: typeof origPlaySfx }).playSynthesizedSFX = origPlaySfx;
    ttsService.updateConfig(origTtsConfig);
    streamEventBus.clearHistory();
  }
}

async function runBatch3bReplayAndIsolationTests(): Promise<void> {
  function createDeferred<T>(): {
    promise: Promise<T>;
    resolve: (value: T) => void;
    reject: (err: unknown) => void;
  } {
    let resolve!: (value: T) => void;
    let reject!: (err: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  // 1. Legacy adapter without replay API still processes ordinary events
  {
    const emitted: StreamEvent[] = [];
    let eventCb: ((p: NativeTikTokRawEventPayload) => void) | null = null;
    const legacyConnector = new TikTokLiveConnector(
      {
        isSupported: () => true,
        connect: async () => ({ accepted: true }),
        disconnect: async () => ({ success: true }),
        getStatus: async () => null,
        onState: async () => ({ remove: async () => {} }),
        onEvent: async (cb) => {
          eventCb = cb;
          return { remove: async () => { eventCb = null; } };
        },
      },
      (evt) => emitted.push(evt)
    );
    await legacyConnector.ensureListenersAttached();
    eventCb!({ method: 'WebcastChatMessage', msgId: 'legacy_1', username: 'user_a', content: 'halo legacy' });
    assertEqual(emitted.length, 1, 'Case 1: legacy event processed without replay API');
    assertEqual(emitted[0].detail, 'halo legacy', 'Case 1: legacy event content preserved');
    await legacyConnector.destroy();
  }

  // 2 & 3. Sequenced events process once and in order; duplicate and out-of-order lower sequence events are ignored
  {
    const liveEvents: StreamEvent[] = [];
    const replayedEvents: StreamEvent[] = [];
    let eventCb: ((p: NativeTikTokRawEventPayload) => void) | null = null;
    const replayCalls: Array<{ sessionId?: number; afterSequence?: number; limit?: number }> = [];

    const seqConnector = new TikTokLiveConnector(
      {
        isSupported: () => true,
        connect: async () => ({ accepted: true }),
        disconnect: async () => ({ success: true }),
        getStatus: async () => null,
        getEventsSince: async (opts) => {
          replayCalls.push(opts ?? {});
          return {
            sessionId: 1,
            events: [],
            oldestSequence: 0,
            latestSequence: 0,
            overflow: false,
            droppedCount: 0,
            hasMore: false,
            sessionChanged: false,
          };
        },
        onState: async () => ({ remove: async () => {} }),
        onEvent: async (cb) => {
          eventCb = cb;
          return { remove: async () => { eventCb = null; } };
        },
      },
      (evt) => liveEvents.push(evt),
      () => {},
      (evt) => replayedEvents.push(evt)
    );
    await seqConnector.ensureListenersAttached();
    assertEqual(replayCalls.length, 1, 'Case 2: initial replay called once on attach');

    eventCb!({ method: 'WebcastChatMessage', msgId: 's1', username: 'u1', content: 'satu', nativeSessionId: 1, nativeSequence: 1 });
    eventCb!({ method: 'WebcastChatMessage', msgId: 's2', username: 'u2', content: 'dua', nativeSessionId: 1, nativeSequence: 2 });
    // Duplicate seq 2 & stale lower seq 1 (different msgId to verify sequence guard specifically)
    eventCb!({ method: 'WebcastChatMessage', msgId: 's2_dup', username: 'u2', content: 'dua_dup', nativeSessionId: 1, nativeSequence: 2 });
    eventCb!({ method: 'WebcastChatMessage', msgId: 's1_late', username: 'u1', content: 'satu_late', nativeSessionId: 1, nativeSequence: 1 });

    assertEqual(liveEvents.length, 2, 'Case 2/3: exactly 2 unique sequenced events processed');
    assertEqual(liveEvents[0].detail, 'satu', 'Case 2: seq 1 first');
    assertEqual(liveEvents[1].detail, 'dua', 'Case 2: seq 2 second');
    assertEqual(replayedEvents.length, 0, 'Case 2: no gap replay triggered for contiguous sequence');
    assertEqual(seqConnector.getReplayDiagnostics().lastProcessedSequence, 2, 'Case 3: cursor stays at 2');
    assertEqual(seqConnector.getReplayDiagnostics().duplicateSequenceCount, 2, 'Case 3: 2 duplicate/older sequences counted');
    await seqConnector.destroy();
  }

  // 4 & 5. Missing sequence gap triggers replay before newer event; pagination with hasMore=true recovers multiple pages in order
  {
    const orderedLog: string[] = [];
    let eventCb: ((p: NativeTikTokRawEventPayload) => void) | null = null;
    const calls: Array<{ sessionId?: number; afterSequence?: number; limit?: number }> = [];

    const gapConnector = new TikTokLiveConnector(
      {
        isSupported: () => true,
        connect: async () => ({ accepted: true }),
        disconnect: async () => ({ success: true }),
        getStatus: async () => null,
        getEventsSince: async (opts) => {
          calls.push(opts ?? {});
          if (opts?.sessionId === 0) {
            return {
              sessionId: 10,
              events: [],
              oldestSequence: 0,
              latestSequence: 0,
              overflow: false,
              droppedCount: 0,
              hasMore: false,
              sessionChanged: true,
            };
          }
          if (opts?.sessionId === 10 && opts.afterSequence === 1) {
            return {
              sessionId: 10,
              events: [
                { method: 'WebcastChatMessage', msgId: 'g2', username: 'u2', content: 'miss2', nativeSessionId: 10, nativeSequence: 2 },
                { method: 'WebcastChatMessage', msgId: 'g3', username: 'u3', content: 'miss3', nativeSessionId: 10, nativeSequence: 3 },
              ],
              oldestSequence: 1,
              latestSequence: 5,
              overflow: false,
              droppedCount: 0,
              hasMore: true,
              sessionChanged: false,
            };
          }
          if (opts?.sessionId === 10 && opts.afterSequence === 3) {
            return {
              sessionId: 10,
              events: [
                { method: 'WebcastChatMessage', msgId: 'g4', username: 'u4', content: 'miss4', nativeSessionId: 10, nativeSequence: 4 },
                { method: 'WebcastChatMessage', msgId: 'g5', username: 'u5', content: 'miss5', nativeSessionId: 10, nativeSequence: 5 },
                // Buffer already includes incoming seq 6; replay must stop strictly before 6 so 6 processes live!
                { method: 'WebcastChatMessage', msgId: 'g6', username: 'u6', content: 'live6', nativeSessionId: 10, nativeSequence: 6 },
              ],
              oldestSequence: 1,
              latestSequence: 6,
              overflow: false,
              droppedCount: 0,
              hasMore: false,
              sessionChanged: false,
            };
          }
          return null;
        },
        onState: async () => ({ remove: async () => {} }),
        onEvent: async (cb) => {
          eventCb = cb;
          return { remove: async () => { eventCb = null; } };
        },
      },
      (evt) => orderedLog.push(`live:${evt.detail}`),
      () => {},
      (evt) => orderedLog.push(`replay:${evt.detail}`)
    );

    await gapConnector.ensureListenersAttached();
    eventCb!({ method: 'WebcastChatMessage', msgId: 'g1', username: 'u1', content: 'live1', nativeSessionId: 10, nativeSequence: 1 });
    // Jump from 1 -> 6 triggering multi-page gap recovery for 2..5
    eventCb!({ method: 'WebcastChatMessage', msgId: 'g6', username: 'u6', content: 'live6', nativeSessionId: 10, nativeSequence: 6 });
    await gapConnector.waitForReplayIdle();

    assertEqual(orderedLog.length, 6, 'Case 4/5: all 6 events delivered in order');
    assertEqual(
      orderedLog.join(','),
      'live:live1,replay:miss2,replay:miss3,replay:miss4,replay:miss5,live:live6',
      'Case 4/5: paginated replay recovers 2..5 before live 6'
    );
    assertEqual(calls.length, 3, 'Case 5: initial attach + 2 paginated gap recovery calls');
    assertEqual(gapConnector.getReplayDiagnostics().detectedGapCount, 1, 'Case 4: gap recorded');
    assertEqual(gapConnector.getReplayDiagnostics().replayedEventCount, 4, 'Case 5: 4 replayed events counted');
    await gapConnector.destroy();
  }

  // 6. Replay snapshot sessionChanged / new session resets cursor safely (while Direct<->Euler reconnect does not)
  {
    const log: string[] = [];
    const hooks: {
      stateCb: ((s: NativeTikTokStatePayload) => void) | null;
      eventCb: ((p: NativeTikTokRawEventPayload) => void) | null;
    } = { stateCb: null, eventCb: null };

    const sessionConnector = new TikTokLiveConnector(
      {
        isSupported: () => true,
        connect: async () => ({ accepted: true }),
        disconnect: async () => ({ success: true }),
        getStatus: async () => null,
        getEventsSince: async (opts) => {
          if (opts?.sessionId === 0) {
            return {
              sessionId: 1,
              events: [],
              oldestSequence: 0,
              latestSequence: 0,
              overflow: false,
              droppedCount: 0,
              hasMore: false,
              sessionChanged: true,
            };
          }
          // Simulate native moved to session 2 while session 1 gap recovery ran
          return {
            sessionId: 2,
            events: [
              { method: 'WebcastChatMessage', msgId: 's2_1', username: 'new_u', content: 'sesi2_awal', nativeSessionId: 2, nativeSequence: 3 },
            ],
            oldestSequence: 3,
            latestSequence: 3,
            overflow: false,
            droppedCount: 0,
            hasMore: false,
            sessionChanged: true,
          };
        },
        onState: async (cb) => {
          hooks.stateCb = cb;
          return { remove: async () => { hooks.stateCb = null; } };
        },
        onEvent: async (cb) => {
          hooks.eventCb = cb;
          return { remove: async () => { hooks.eventCb = null; } };
        },
      },
      (evt) => log.push(`live:${evt.detail}`),
      () => {},
      (evt) => log.push(`replay:${evt.detail}`)
    );

    await sessionConnector.ensureListenersAttached();
    hooks.eventCb!({ method: 'WebcastChatMessage', msgId: 's1_1', username: 'u1', content: 'sesi1_1', nativeSessionId: 1, nativeSequence: 1 });

    // Transport switch (reconnecting -> connected_euler) must NOT reset sequence cursor
    hooks.stateCb!({
      state: 'reconnecting',
      transport: 'direct_ws',
      username: 'host',
      roomId: '1',
      viewerCount: 1,
      totalLikeCount: 0,
      message: 'Reconnecting',
    });
    hooks.stateCb!({
      state: 'connected_euler',
      transport: 'euler',
      username: 'host',
      roomId: '1',
      viewerCount: 2,
      totalLikeCount: 0,
      message: 'Euler fallback',
    });
    assertEqual(sessionConnector.getReplayDiagnostics().lastProcessedSequence, 1, 'Case 6: reconnect preserves sequence cursor');
    hooks.eventCb!({ method: 'WebcastChatMessage', msgId: 's1_2', username: 'u1', content: 'sesi1_2', nativeSessionId: 1, nativeSequence: 2 });
    assertEqual(sessionConnector.getReplayDiagnostics().lastProcessedSequence, 2, 'Case 6: sequence continues cleanly after Euler fallback');

    // Trigger gap in session 1 where replay responds with sessionChanged=true for session 2
    hooks.eventCb!({ method: 'WebcastChatMessage', msgId: 's1_5', username: 'u1', content: 'sesi1_stale', nativeSessionId: 1, nativeSequence: 5 });
    await sessionConnector.waitForReplayIdle();

    assertEqual(sessionConnector.getReplayDiagnostics().nativeSessionId, 2, 'Case 6: sessionId switched to 2');
    assertEqual(sessionConnector.getReplayDiagnostics().lastProcessedSequence, 3, 'Case 6: cursor reset and advanced to session 2 replayed seq 3');
    assert(!log.includes('live:sesi1_stale'), 'Case 6: stale session 1 pending event discarded on sessionChanged');
    assert(log.includes('replay:sesi2_awal'), 'Case 6: session 2 event replayed after sessionChanged');
    await sessionConnector.destroy();
  }

  // 7. Unrecoverable gap does not silently advance sequence cursor; subsequent sync recovers once missing events appear
  {
    const liveLog: string[] = [];
    const replayLog: string[] = [];
    let eventCb: ((p: NativeTikTokRawEventPayload) => void) | null = null;
    let shouldFailReplay = true;

    const unrecConnector = new TikTokLiveConnector(
      {
        isSupported: () => true,
        connect: async () => ({ accepted: true }),
        disconnect: async () => ({ success: true }),
        getStatus: async () => null,
        getEventsSince: async (opts) => {
          if (opts?.sessionId === 0) {
            return {
              sessionId: 1,
              events: [],
              oldestSequence: 0,
              latestSequence: 0,
              overflow: false,
              droppedCount: 0,
              hasMore: false,
              sessionChanged: true,
            };
          }
          if (shouldFailReplay) {
            return null;
          }
          return {
            sessionId: 1,
            events: [
              { method: 'WebcastChatMessage', msgId: 'u2', username: 'a', content: 'msg2', nativeSessionId: 1, nativeSequence: 2 },
              { method: 'WebcastChatMessage', msgId: 'u3', username: 'a', content: 'msg3', nativeSessionId: 1, nativeSequence: 3 },
            ],
            oldestSequence: 1,
            latestSequence: 4,
            overflow: false,
            droppedCount: 0,
            hasMore: false,
            sessionChanged: false,
          };
        },
        onState: async () => ({ remove: async () => {} }),
        onEvent: async (cb) => {
          eventCb = cb;
          return { remove: async () => { eventCb = null; } };
        },
      },
      (evt) => liveLog.push(evt.detail),
      () => {},
      (evt) => replayLog.push(evt.detail)
    );

    await unrecConnector.ensureListenersAttached();
    eventCb!({ method: 'WebcastChatMessage', msgId: 'u1', username: 'a', content: 'msg1', nativeSessionId: 1, nativeSequence: 1 });
    eventCb!({ method: 'WebcastChatMessage', msgId: 'u4', username: 'a', content: 'msg4', nativeSessionId: 1, nativeSequence: 4 });
    await unrecConnector.waitForReplayIdle();

    assertEqual(unrecConnector.getReplayDiagnostics().lastProcessedSequence, 1, 'Case 7: cursor must not skip forward on unrecoverable gap');
    assertEqual(unrecConnector.getReplayDiagnostics().unrecoveredGapCount, 1, 'Case 7: unrecoveredGapCount incremented');
    assertEqual(unrecConnector.getReplayDiagnostics().pendingSequencedCount, 1, 'Case 7: seq 4 held in pending queue');
    assertEqual(liveLog.join(','), 'msg1', 'Case 7: seq 4 not processed ahead of missing gap');

    // Explicit sync retry recovers missing 2,3 and then drains held seq 4
    shouldFailReplay = false;
    await unrecConnector.syncFromNative();
    assertEqual(unrecConnector.getReplayDiagnostics().lastProcessedSequence, 4, 'Case 7: sync retry completes cursor through seq 4');
    assertEqual(replayLog.join(','), 'msg2,msg3', 'Case 7: missing 2..3 replayed');
    assertEqual(liveLog.join(','), 'msg1,msg4', 'Case 7: pending seq 4 processed live after recovery');
    await unrecConnector.destroy();
  }

  // 8 & 9. Initial attachment replay restores retained events AND live events during initial replay run after replay
  {
    const timeline: string[] = [];
    const hooks: { eventCb: ((p: NativeTikTokRawEventPayload) => void) | null } = { eventCb: null };
    const initialDeferred = createDeferred<NativeTikTokReplaySnapshot | null>();
    let getEventsCalled = false;

    const initConnector = new TikTokLiveConnector(
      {
        isSupported: () => true,
        connect: async () => ({ accepted: true }),
        disconnect: async () => ({ success: true }),
        getStatus: async () => null,
        getEventsSince: async (opts) => {
          getEventsCalled = true;
          assertEqual(opts?.sessionId, 0, 'Case 8: initial replay passes sessionId=0');
          assertEqual(opts?.afterSequence, 0, 'Case 8: initial replay passes afterSequence=0');
          return initialDeferred.promise;
        },
        onState: async () => ({ remove: async () => {} }),
        onEvent: async (cb) => {
          hooks.eventCb = cb;
          return { remove: async () => { hooks.eventCb = null; } };
        },
      },
      (evt) => timeline.push(`live:${evt.detail}`),
      () => {},
      (evt) => timeline.push(`replay:${evt.detail}`)
    );

    const attachPromise = initConnector.ensureListenersAttached();
    // Wait until onEvent and getEventsSince have been called
    while (!hooks.eventCb || !getEventsCalled) {
      await Promise.resolve();
    }

    // Live event arrives while initial replay is STILL in flight
    hooks.eventCb({ method: 'WebcastChatMessage', msgId: 'init_3', username: 'u3', content: 'live_during_init', nativeSessionId: 7, nativeSequence: 3 });
    assertEqual(timeline.length, 0, 'Case 9: live event queued behind active initial replay');

    initialDeferred.resolve({
      sessionId: 7,
      events: [
        { method: 'WebcastChatMessage', msgId: 'init_1', username: 'u1', content: 'hist_1', nativeSessionId: 7, nativeSequence: 1 },
        { method: 'WebcastChatMessage', msgId: 'init_2', username: 'u2', content: 'hist_2', nativeSessionId: 7, nativeSequence: 2 },
      ],
      oldestSequence: 1,
      latestSequence: 2,
      overflow: false,
      droppedCount: 0,
      hasMore: false,
      sessionChanged: true,
    });

    await attachPromise;
    assertEqual(
      timeline.join(','),
      'replay:hist_1,replay:hist_2,live:live_during_init',
      'Case 8/9: initial replay completes before live event arriving mid-replay'
    );
    await initConnector.destroy();
  }

  // 10 & 15. In-flight replay from previous session is ignored on connect/new session, and explicit disconnect invalidates queued replay
  {
    const liveOut: string[] = [];
    const replayOut: string[] = [];
    let eventCb: ((p: NativeTikTokRawEventPayload) => void) | null = null;
    let deferredGap = createDeferred<NativeTikTokReplaySnapshot | null>();
    let phase: 'init' | 'gap1' | 'gap2' = 'init';

    const raceConnector = new TikTokLiveConnector(
      {
        isSupported: () => true,
        connect: async (opts) => ({
          accepted: true,
          status: {
            state: 'resolving_room',
            transport: 'none',
            username: opts.username,
            roomId: '',
            viewerCount: 0,
            totalLikeCount: 0,
            message: 'Connecting',
          },
        }),
        disconnect: async () => ({ success: true }),
        getStatus: async () => null,
        getEventsSince: async () => {
          if (phase === 'init') {
            return {
              sessionId: 1,
              events: [],
              oldestSequence: 0,
              latestSequence: 0,
              overflow: false,
              droppedCount: 0,
              hasMore: false,
              sessionChanged: true,
            };
          }
          return deferredGap.promise;
        },
        onState: async () => ({ remove: async () => {} }),
        onEvent: async (cb) => {
          eventCb = cb;
          return { remove: async () => { eventCb = null; } };
        },
      },
      (evt) => liveOut.push(evt.detail),
      () => {},
      (evt) => replayOut.push(evt.detail)
    );

    await raceConnector.ensureListenersAttached();
    phase = 'gap1';

    eventCb!({ method: 'WebcastChatMessage', msgId: 'r1', username: 'a', content: 's1_e1', nativeSessionId: 1, nativeSequence: 1 });
    // Gap triggers deferredGap
    eventCb!({ method: 'WebcastChatMessage', msgId: 'r3', username: 'a', content: 's1_e3', nativeSessionId: 1, nativeSequence: 3 });

    // Switch to an explicit new session while session 1 replay is in-flight
    await raceConnector.connect({ username: 'new_streamer' });

    // Resolving old session 1 replay MUST be ignored
    deferredGap.resolve({
      sessionId: 1,
      events: [
        { method: 'WebcastChatMessage', msgId: 'r2', username: 'a', content: 's1_stale_replay', nativeSessionId: 1, nativeSequence: 2 },
      ],
      oldestSequence: 1,
      latestSequence: 3,
      overflow: false,
      droppedCount: 0,
      hasMore: false,
      sessionChanged: false,
    });
    await raceConnector.waitForReplayIdle();
    assertEqual(replayOut.length, 0, 'Case 10: stale in-flight replay from prior session ignored after connect()');
    assert(!liveOut.includes('s1_e3'), 'Case 10: stale pending seq 3 from prior session discarded');

    // Now test Case 15: explicit disconnect invalidates queued replay work
    phase = 'gap2';
    deferredGap = createDeferred<NativeTikTokReplaySnapshot | null>();
    eventCb!({ method: 'WebcastChatMessage', msgId: 'r2_1', username: 'b', content: 's2_e1', nativeSessionId: 2, nativeSequence: 1 });
    eventCb!({ method: 'WebcastChatMessage', msgId: 'r2_3', username: 'b', content: 's2_e3', nativeSessionId: 2, nativeSequence: 3 });

    await raceConnector.disconnect();
    deferredGap.resolve({
      sessionId: 2,
      events: [
        { method: 'WebcastChatMessage', msgId: 'r2_2', username: 'b', content: 's2_after_disconnect', nativeSessionId: 2, nativeSequence: 2 },
      ],
      oldestSequence: 1,
      latestSequence: 3,
      overflow: false,
      droppedCount: 0,
      hasMore: false,
      sessionChanged: false,
    });
    await raceConnector.waitForReplayIdle();
    assertEqual(replayOut.length, 0, 'Case 15: explicit disconnect invalidates in-flight replay');
    assert(!liveOut.includes('s2_e3'), 'Case 15: explicit disconnect clears pending queue');
    await raceConnector.destroy();
  }

  // 11, 12, 13, 14, 16. Real streamEventBus isolation: replay vs live TTS/SFX/FloatingAlert/Studio/LiveCenter
  {
    const origTtsConfig = ttsService.getConfig();
    const origSpeak = ttsService.speak;
    const origPlaySfx = soundboardEngine.playSynthesizedSFX;

    const ttsCalls: string[] = [];
    const sfxCalls: string[] = [];
    const normalSubscriberEvents: StreamEvent[] = [];
    const replaySubscriberEvents: StreamEvent[] = [];
    const metadataUpdates: Array<{ update: StreamEventMetadataUpdate; updatedEvent?: StreamEvent }> = [];

    streamEventBus.clearHistory();
    ttsService.updateConfig({ enabled: true, readGifts: true, readComments: true });
    (ttsService as unknown as { speak: (text: string, force?: boolean) => boolean }).speak = (text: string) => {
      ttsCalls.push(text);
      return true;
    };
    (
      soundboardEngine as unknown as {
        playSynthesizedSFX: (type: 'cheer' | 'horn' | 'level_up' | 'game_over' | 'tada' | 'bell') => Promise<{ ok: true }>;
      }
    ).playSynthesizedSFX = async (type) => {
      sfxCalls.push(type);
      return { ok: true };
    };

    const unsubNormal = streamEventBus.subscribe((ev) => normalSubscriberEvents.push(ev));
    const unsubReplay = streamEventBus.subscribeReplay((ev) => replaySubscriberEvents.push(ev));
    const unsubUpdates = streamEventBus.subscribeUpdates((update, updatedEvent) =>
      metadataUpdates.push({ update, updatedEvent })
    );

    let eventCb: ((p: NativeTikTokRawEventPayload) => void) | null = null;
    const isolationConnector = new TikTokLiveConnector({
      isSupported: () => true,
      connect: async () => ({ accepted: true }),
      disconnect: async () => ({ success: true }),
      getStatus: async () => null,
      getEventsSince: async (opts) => {
        if (opts?.sessionId === 0) {
          return {
            sessionId: 50,
            events: [
              // Case 11 & 13: Replayed gift (repeatEnd=0) followed by terminal update (repeatEnd=1)
              {
                method: 'WebcastGiftMessage',
                msgId: 'rg_1',
                username: 'sultan_replay',
                giftId: '5655',
                giftName: 'Rose',
                repeatCount: 5,
                repeatEnd: 0,
                diamondCount: 1,
                nativeSessionId: 50,
                nativeSequence: 1,
              },
              {
                method: 'WebcastGiftMessage',
                msgId: 'rg_1',
                username: 'sultan_replay',
                giftId: '5655',
                giftName: 'Rose',
                repeatCount: 5,
                repeatEnd: 1,
                diamondCount: 1,
                nativeSessionId: 50,
                nativeSequence: 2,
              },
              // Case 12: Replayed chat
              {
                method: 'WebcastChatMessage',
                msgId: 'rc_1',
                username: 'viewer_replay',
                content: '!play Neon Sky',
                nativeSessionId: 50,
                nativeSequence: 3,
              },
            ],
            oldestSequence: 1,
            latestSequence: 3,
            overflow: false,
            droppedCount: 0,
            hasMore: false,
            sessionChanged: true,
          };
        }
        return null;
      },
      onState: async () => ({ remove: async () => {} }),
      onEvent: async (cb) => {
        eventCb = cb;
        return { remove: async () => { eventCb = null; } };
      },
    });

    try {
      await isolationConnector.ensureListenersAttached();

      // Case 11, 12, 13 assertions after initial replay
      assertEqual(streamEventBus.getHistory().length, 2, 'Case 11/12/13: 2 unique items in history (gift + chat)');
      assertEqual(normalSubscriberEvents.length, 0, 'Case 11/12: normal eventBus subscribers NOT notified on replay');
      assertEqual(ttsCalls.length, 0, 'Case 11/12/13: TTS NOT triggered by replay');
      assertEqual(sfxCalls.length, 0, 'Case 11/12/13: soundboard SFX NOT triggered by replay');
      assertEqual(replaySubscriberEvents.length, 2, 'Case 12: replay subscribers notified for restored items');
      assertEqual(metadataUpdates.length, 1, 'Case 13: replayed terminal gift metadata update delivered');
      const replayedGiftInHistory = streamEventBus.getHistory().find((e) => e.id === 'tt_gift_rg_1_x5');
      assert(replayedGiftInHistory !== undefined, 'Case 11: replayed gift exists in history');
      assertEqual(replayedGiftInHistory?.repeatEnd, true, 'Case 13: replayed gift history item updated to repeatEnd=true');

      // Case 14: Repeated replay of same event ID does not duplicate history or re-notify replay listeners
      streamEventBus.replay(replaySubscriberEvents[1]);
      assertEqual(streamEventBus.getHistory().length, 2, 'Case 14: repeated replay ID does not duplicate history');
      assertEqual(replaySubscriberEvents.length, 2, 'Case 14: repeated replay ID does not re-emit to replay listeners');

      // Case 16: Live events after replay trigger normal eventBus side effects exactly once
      eventCb!({
        method: 'WebcastGiftMessage',
        msgId: 'lg_4',
        username: 'sultan_live',
        giftId: '5655',
        giftName: 'Rose',
        repeatCount: 1,
        repeatEnd: 1,
        diamondCount: 1,
        nativeSessionId: 50,
        nativeSequence: 4,
      });
      assertEqual(normalSubscriberEvents.length, 1, 'Case 16: live gift after replay notifies normal subscribers once');
      assertEqual(ttsCalls.length, 1, 'Case 16: live gift triggers TTS once');
      assertEqual(sfxCalls.length, 1, 'Case 16: live gift triggers SFX once');
      assertEqual(streamEventBus.getHistory().length, 3, 'Case 16: history now contains 3 items');

      // Case 17: Live IPC delivery delayed >12s according to nativeReceivedAtMs becomes displayOnly (no TTS/SFX)
      // while preserving commandsAllowed=true so background Song Request commands are not dropped.
      eventCb!({
        method: 'WebcastChatMessage',
        msgId: 'stale_chat_5',
        username: 'delayed_viewer',
        content: '!play Neon Background Delayed',
        nativeSessionId: 50,
        nativeSequence: 5,
        nativeDeliveryMode: 'live',
        nativeSideEffectApplied: false,
        nativeReceivedAtMs: Date.now() - 20_000,
      });
      assertEqual(normalSubscriberEvents.length, 2, 'Case 17: delayed chat still reaches bus for UI display');
      assertEqual(normalSubscriberEvents[1]?.displayOnly, true, 'Case 17: delayed chat marked displayOnly');
      assertEqual(normalSubscriberEvents[1]?.ttsAllowed, false, 'Case 17: delayed chat blocks TTS');
      assertEqual(normalSubscriberEvents[1]?.sfxAllowed, false, 'Case 17: delayed chat blocks SFX');
      assertEqual(normalSubscriberEvents[1]?.commandsAllowed, true, 'Case 17: delayed chat preserves commandsAllowed=true');
      assertEqual(ttsCalls.length, 1, 'Case 17: stale IPC delivery does NOT trigger TTS');
      assertEqual(sfxCalls.length, 1, 'Case 17: stale IPC delivery does NOT trigger SFX');
      assertEqual(streamEventBus.getHistory().length, 4, 'Case 17: delayed chat added once to history');
      const cmdTraces = isolationConnector.getCommandDiagnostics();
      assert(
        cmdTraces.some(
          (t) =>
            t.nativeSequence === 5 &&
            t.staleIpcBacklog === true &&
            t.commandsAllowed === true &&
            t.ttsAllowed === false &&
            t.outcome === 'dispatched_to_bus' &&
            t.lastSuccessfulStage === 'dispatched_to_bus' &&
            t.dispatchedToBusOnly === true
        ),
        'Case 17: getCommandDiagnostics() records staleIpcBacklog + commandsAllowed=true + bus dispatch stage trace'
      );
      const staleTrace = cmdTraces.find((t) => t.nativeSequence === 5) as
        | Record<string, unknown>
        | undefined;
      assert(Boolean(staleTrace), 'Case 17b: trace found for privacy check');
      for (const forbidden of ['msgId', 'username', 'eventId']) {
        assert(
          !(forbidden in (staleTrace || {})),
          `Case 17b: trace must not store ${forbidden}`
        );
      }
    } finally {
      unsubNormal();
      unsubReplay();
      unsubUpdates();
      await isolationConnector.destroy();
      (ttsService as unknown as { speak: typeof origSpeak }).speak = origSpeak;
      (soundboardEngine as unknown as { playSynthesizedSFX: typeof origPlaySfx }).playSynthesizedSFX = origPlaySfx;
      ttsService.updateConfig(origTtsConfig);
      streamEventBus.clearHistory();
    }
  }

  // Verify LiveCenterView integrates subscribeReplay cleanly with ID deduplication and 50-item cap
  const liveCenterSrc = readFileSync(resolve(process.cwd(), 'src/components/LiveCenterView.tsx'), 'utf8');
  assert(
    liveCenterSrc.includes('streamEventBus.subscribeReplay') &&
      liveCenterSrc.includes('prev.some((item) => item.id === replayedEvent.id)'),
    'LiveCenterView must subscribe to streamEventBus.subscribeReplay with ID deduplication'
  );
}

async function main(): Promise<void> {
  runNormalizerTests();
  runBoundedDedupTests();
  await runConnectorStateAndBusTests();
  runStorageAndBackupSecurityTests();
  await runOAuthPkceAndScopeTests();
  runHonestStatusAndHudTests();
  runTargetUsernameResolutionTests();
  await runConnectionDiagnosticsTests();
  await runGiftComboTerminalUpdateTests();
  await runBatch3bReplayAndIsolationTests();
  console.log('ALL_TIKTOK_CONNECTOR_TESTS_PASSED');
}

await main().catch((err) => {
  console.error(err);
  process.exit(1);
});
