// Security regression tests for Stream Deck LAN E2EE (SYNTXRR-LAN-E2EE-v1)
// Cross-verifies pure-TS cryptography against Node.js OpenSSL (node:crypto) and tests
// full pairing, replay protection, tamper detection, fingerprint MitM prevention, and static contracts.

import { createCipheriv, createECDH, createHash, createHmac, hkdfSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  LAN_E2EE_PROTOCOL,
  LanReplayGuard,
  aes256CtrCrypt,
  base64UrlDecode,
  base64UrlEncode,
  buildPairingSalt,
  computeHostFingerprint,
  derivePairingKeys,
  deriveSessionKeys,
  hkdfSha256,
  hmacSha256,
  openAeadJson,
  p256ComputeSharedSecret,
  p256GenerateKeyPair,
  p256ValidatePublicKey,
  sealAeadJson,
  sha256,
  type EncryptedLanEnvelope,
} from '../lanCrypto';
import {
  isBrowserLanRemoteRestricted,
  parseLanHostTarget,
  streamDeckService,
} from '../streamDeckService';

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

function assertThrows(fn: () => unknown, message: string): void {
  assertionCount += 1;
  let threw = false;
  try {
    fn();
  } catch {
    threw = true;
  }
  if (!threw) {
    throw new Error(`Expected function to throw: ${message}`);
  }
}

async function assertRejects(fn: () => Promise<unknown>, message: string): Promise<void> {
  assertionCount += 1;
  let rejected = false;
  try {
    await fn();
  } catch {
    rejected = true;
  }
  if (!rejected) {
    throw new Error(`Expected promise to reject: ${message}`);
  }
}

function testPrimitivesMatchNodeCrypto(): void {
  const sample = new TextEncoder().encode('SYNTXRR-LAN-E2EE-v1 vector test payload 0123456789abcdef');
  const key32 = Uint8Array.from({ length: 32 }, (_, i) => (i * 17 + 5) & 0xff);
  const iv16 = Uint8Array.from({ length: 16 }, (_, i) => (i * 29 + 11) & 0xff);
  const salt = new TextEncoder().encode('pair-salt-vector');
  const info = new TextEncoder().encode('SYNTXRR-PAIR-KEYS-v1');

  // 1. SHA-256
  const tsSha = Buffer.from(sha256(sample)).toString('hex');
  const nodeSha = createHash('sha256').update(sample).digest('hex');
  assertEqual(tsSha, nodeSha, 'Pure-TS sha256 matches OpenSSL SHA-256');

  // 2. HMAC-SHA256
  const tsMac = Buffer.from(hmacSha256(key32, sample)).toString('hex');
  const nodeMac = createHmac('sha256', key32).update(sample).digest('hex');
  assertEqual(tsMac, nodeMac, 'Pure-TS hmacSha256 matches OpenSSL HMAC-SHA256');

  // 3. HKDF-SHA256
  const tsHkdf = Buffer.from(hkdfSha256(salt, key32, info, 64)).toString('hex');
  const nodeHkdf = Buffer.from(hkdfSync('sha256', key32, salt, info, 64)).toString('hex');
  assertEqual(tsHkdf, nodeHkdf, 'Pure-TS hkdfSha256 matches Node hkdfSync');

  // 4. AES-256-CTR across multi-block boundary (>16 bytes)
  const tsCtr = Buffer.from(aes256CtrCrypt(key32, iv16, sample)).toString('hex');
  const cipher = createCipheriv('aes-256-ctr', key32, iv16);
  const nodeCtr = Buffer.concat([cipher.update(sample), cipher.final()]).toString('hex');
  assertEqual(tsCtr, nodeCtr, 'Pure-TS aes256CtrCrypt matches OpenSSL AES-256-CTR');

  // 5. ECDH P-256 interoperability with OpenSSL prime256v1
  const tsKp = p256GenerateKeyPair();
  const nodeEcdh = createECDH('prime256v1');
  nodeEcdh.generateKeys();
  const nodePub = new Uint8Array(nodeEcdh.getPublicKey(undefined, 'uncompressed'));

  const tsShared = p256ComputeSharedSecret(tsKp.privateKey, nodePub);
  const nodeShared = new Uint8Array(nodeEcdh.computeSecret(tsKp.publicKey));
  assertEqual(
    Buffer.from(tsShared).toString('hex'),
    Buffer.from(nodeShared).toString('hex'),
    'Pure-TS ECDH P-256 shared secret matches OpenSSL prime256v1',
  );

  // 6. Reject off-curve / invalid-length P-256 public keys
  const badKey = new Uint8Array(65);
  badKey[0] = 0x04;
  badKey[1] = 1;
  badKey[33] = 1;
  assertThrows(() => p256ValidatePublicKey(badKey), 'Rejects point not on NIST P-256 curve');
  assertThrows(() => p256ValidatePublicKey(new Uint8Array(33)), 'Rejects compressed/wrong-length public key');
}

function testAeadTamperAndReplayGuards(): void {
  const keys = deriveSessionKeys(Uint8Array.from({ length: 32 }, (_, i) => i + 1), 'sid_1', 'sd_tok');
  const aad = 'REQ|/api/deck/command|sid_1|1|1700000000000';
  const env = sealAeadJson(keys, 'sid_1', 1, 1700000000000, aad, { command: 'mute_mic', seq: 1 });

  const opened = openAeadJson<{ command: string }>(keys, env, aad);
  assertEqual(opened.command, 'mute_mic', 'AEAD round-trip recovers command');

  // Tamper ciphertext byte
  const ctBytes = base64UrlDecode(env.ct);
  ctBytes[0] ^= 0xff;
  const tamperedCt: EncryptedLanEnvelope = { ...env, ct: base64UrlEncode(ctBytes) };
  assertThrows(() => openAeadJson(keys, tamperedCt, aad), 'Modified ciphertext rejected by HMAC');

  // Tamper tag byte
  const tagBytes = base64UrlDecode(env.tag);
  tagBytes[0] ^= 0x01;
  const tamperedTag: EncryptedLanEnvelope = { ...env, tag: base64UrlEncode(tagBytes) };
  assertThrows(() => openAeadJson(keys, tamperedTag, aad), 'Modified MAC tag rejected');

  // Wrong AAD (endpoint substitution)
  assertThrows(
    () => openAeadJson(keys, env, 'REQ|/api/deck/disconnect|sid_1|1|1700000000000'),
    'Cross-endpoint AAD substitution rejected',
  );

  // Replay guard checks
  const guard = new LanReplayGuard();
  const now = 1_700_000_000_000;
  guard.validateInbound(1, now, 'iv_1', now);
  guard.validateInbound(2, now + 500, 'iv_2', now + 500);
  assertThrows(() => guard.validateInbound(2, now + 600, 'iv_3', now + 600), 'Duplicate seq rejected');
  assertThrows(() => guard.validateInbound(1, now + 700, 'iv_4', now + 700), 'Rollback seq rejected');
  assertThrows(() => guard.validateInbound(3, now + 800, 'iv_2', now + 800), 'Reused IV rejected');
  assertThrows(
    () => guard.validateInbound(4, now - 45_000, 'iv_5', now),
    'Stale timestamp outside 30s replay window rejected',
  );
}

function testParseLanTarget(): void {
  const fromQr = parseLanHostTarget('http://192.168.1.44:38420/?fp=AbCdEf123456', 38420);
  assertEqual(fromQr.hostIp, '192.168.1.44', 'Extracts host IP from QR URL');
  assertEqual(fromQr.port, 38420, 'Extracts port from QR URL');
  assertEqual(fromQr.expectedFingerprint, 'AbCdEf123456', 'Extracts ?fp= fingerprint from QR URL');

  const explicitOverride = parseLanHostTarget('192.168.1.88:39000', 38420, 'ExplicitFp');
  assertEqual(explicitOverride.hostIp, '192.168.1.88', 'Parses host:port input');
  assertEqual(explicitOverride.port, 39000, 'Parses port from host:port');
  assertEqual(explicitOverride.expectedFingerprint, 'ExplicitFp', 'Preserves explicit fingerprint');
}

async function testEndToEndLanSecurityFlow(): Promise<void> {
  const hostKp = p256GenerateKeyPair();
  const hostPubB64 = base64UrlEncode(hostKp.publicKey);
  const hostFp = computeHostFingerprint(hostKp.publicKey);
  const expectedPin = '819273';
  const hostSessionId = 'ses_sec_test';
  const issuedNonces = new Set<string>();
  const seenMsgIds = new Set<string>();
  let activeSession: {
    sid: string;
    token: string;
    keys: ReturnType<typeof deriveSessionKeys>;
    lastClientSeq: number;
    serverSeq: number;
    revoked: boolean;
  } | null = null;
  let failedAttempts = 0;

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const headers = (init?.headers || {}) as Record<string, string>;
    assert(!('Authorization' in headers) && !('authorization' in headers), 'Client never sends Authorization header');

    if (url.endsWith('/api/deck/status')) {
      const nonce = base64UrlEncode(Uint8Array.from({ length: 16 }, () => Math.floor(Math.random() * 255)));
      issuedNonces.add(nonce);
      return new Response(
        JSON.stringify({
          protocol: LAN_E2EE_PROTOCOL,
          hostDeviceName: 'SYNTXRR Sec Host',
          sessionId: hostSessionId,
          requiresAuth: true,
          port: 38420,
          hostPublicKey: hostPubB64,
          hostFingerprint: hostFp,
          challengeNonce: nonce,
        }),
        { status: 200 },
      );
    }

    const body = init?.body ? JSON.parse(String(init.body)) : {};

    if (url.endsWith('/api/deck/pair')) {
      if (failedAttempts >= 5) {
        return new Response(JSON.stringify({ error: 'Rate limited' }), { status: 429 });
      }
      if (!issuedNonces.delete(body.challengeNonce)) {
        return new Response(JSON.stringify({ error: 'Challenge replay' }), { status: 401 });
      }
      assert(!('pin' in body) && !('token' in body), 'Pairing payload contains no cleartext PIN or token');
      const clientPub = base64UrlDecode(body.clientPublicKey);
      const shared = p256ComputeSharedSecret(hostKp.privateKey, clientPub);
      const salt = buildPairingSalt(hostSessionId, base64UrlDecode(body.challengeNonce), clientPub, hostKp.publicKey);
      const pairKeys = derivePairingKeys(shared, expectedPin, salt);
      try {
        const inner = openAeadJson<Record<string, any>>(
          pairKeys,
          body as EncryptedLanEnvelope,
          `POST|/api/deck/pair|${body.challengeNonce}|${body.clientPublicKey}`,
        );
        failedAttempts = 0;
        const sid = 'sid_sec_01';
        const token = 'sd_sec_tok_01';
        activeSession = {
          sid,
          token,
          keys: deriveSessionKeys(shared, sid, token),
          lastClientSeq: 0,
          serverSeq: 0,
          revoked: false,
        };
        const sealed = sealAeadJson(
          pairKeys,
          sid,
          1,
          Date.now(),
          `RESP|/api/deck/pair|${body.challengeNonce}|${body.clientPublicKey}`,
          {
            success: true,
            sid,
            sessionToken: token,
            deviceId: inner.deviceId || 'rem_sec',
            hostDeviceName: 'SYNTXRR Sec Host',
            hostFingerprint: hostFp,
            securityProtocol: LAN_E2EE_PROTOCOL,
            sessionExpiresAt: Date.now() + 60_000,
            telemetry: {
              isStreaming: true,
              streamDurationSec: 10,
              fps: 60,
              bitrateKbps: 6000,
              cpuPercent: null,
              batteryPercent: null,
              deviceTempC: null,
              activePresetName: 'Default',
              micMuted: false,
              audioMuted: false,
              musicNowPlaying: '',
              musicIsPlaying: false,
              viewerCount: 12,
            },
          },
        );
        return new Response(JSON.stringify(sealed), { status: 200 });
      } catch {
        failedAttempts += 1;
        return new Response(JSON.stringify({ error: 'PIN salah' }), { status: 401 });
      }
    }

    if (url.endsWith('/api/deck/command') || url.endsWith('/api/deck/telemetry') || url.endsWith('/api/deck/disconnect')) {
      const path = new URL(url).pathname;
      if (!activeSession || activeSession.revoked || body.sid !== activeSession.sid) {
        return new Response(JSON.stringify({ error: 'Sesi dicabut' }), { status: 401 });
      }
      if (body.seq <= activeSession.lastClientSeq) {
        return new Response(JSON.stringify({ error: 'Replay seq' }), { status: 409 });
      }
      const reqAad = `REQ|${path}|${body.sid}|${body.seq}|${body.ts}`;
      const inner = openAeadJson<Record<string, any>>(activeSession.keys, body as EncryptedLanEnvelope, reqAad);
      assertEqual(inner.token, activeSession.token, 'Inner decrypted token matches session token');
      activeSession.lastClientSeq = body.seq;

      if (path === '/api/deck/disconnect') {
        activeSession.revoked = true;
      }
      if (path === '/api/deck/command') {
        assert(!seenMsgIds.has(inner.messageId), 'Command messageId unique');
        seenMsgIds.add(inner.messageId);
      }

      const respSeq = ++activeSession.serverSeq;
      const respTs = Date.now();
      const respAad = `RESP|${path}|${body.sid}|${respSeq}|${respTs}`;
      if (path === '/api/deck/command' && inner.command === 'start_live') {
        const rej = sealAeadJson(activeSession.keys, body.sid, respSeq, respTs, respAad, {
          messageId: inner.messageId,
          status: 'REJECTED',
          error: 'Forbidden',
        });
        return new Response(JSON.stringify(rej), { status: 403 });
      }
      const okPayload =
        path === '/api/deck/command'
          ? { messageId: inner.messageId, status: 'SUCCESS', timestamp: Date.now() }
          : { success: true };
      const ok = sealAeadJson(activeSession.keys, body.sid, respSeq, respTs, respAad, okPayload);
      return new Response(JSON.stringify(ok), { status: 200 });
    }

    return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
  }) as unknown as typeof fetch;

  const mockFetch = globalThis.fetch;
  let fetchCallCount = 0;
  const countingFetch: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    fetchCallCount += 1;
    return mockFetch(input, init);
  }) as unknown as typeof fetch;
  globalThis.fetch = countingFetch;

  try {
    // 0a. Missing expectedFingerprint must be rejected locally BEFORE any network request
    await assertRejects(
      () =>
        streamDeckService.connectLanRemote({
          hostIp: '192.168.1.99',
          port: 38420,
          pin: expectedPin,
        }),
      'Rejects pairing when expectedFingerprint is omitted',
    );
    assertEqual(fetchCallCount, 0, 'Missing fingerprint never hits network');

    // 0b. Browser plain-HTTP DOM runtime must be blocked cleanly without network requests
    const prevWindow = (globalThis as any).window;
    const prevDocument = (globalThis as any).document;
    try {
      (globalThis as any).window = {};
      (globalThis as any).document = {};
      assertEqual(isBrowserLanRemoteRestricted(), true, 'Detects restricted browser HTTP context');
      await assertRejects(
        () =>
          streamDeckService.connectLanRemote({
            hostIp: '192.168.1.99',
            port: 38420,
            pin: expectedPin,
            expectedFingerprint: hostFp,
          }),
        'Blocks cross-device plain-HTTP LAN pairing in browser DOM runtime',
      );
      assertEqual(fetchCallCount, 0, 'Blocked browser runtime never hits network');
    } finally {
      if (prevWindow === undefined) delete (globalThis as any).window;
      else (globalThis as any).window = prevWindow;
      if (prevDocument === undefined) delete (globalThis as any).document;
      else (globalThis as any).document = prevDocument;
    }

    // 1. MitM fingerprint mismatch blocked before sending credentials
    await assertRejects(
      () =>
        streamDeckService.connectLanRemote({
          hostIp: '192.168.1.99',
          port: 38420,
          pin: expectedPin,
          expectedFingerprint: 'WRONG_FINGERPRINT_MITM_TEST',
        }),
      'Rejects mismatched host fingerprint before credential authentication',
    );

    // 2. Wrong PIN rejected (401)
    await assertRejects(
      () =>
        streamDeckService.connectLanRemote({
          hostIp: '192.168.1.99',
          port: 38420,
          pin: '000000',
          expectedFingerprint: hostFp,
        }),
      'Rejects wrong PIN during encrypted pairing',
    );

    // 3. Valid pairing with QR URL auto-parsing & fingerprint verification
    const state = await streamDeckService.connectLanRemote({
      hostIp: `http://192.168.1.99:38420/?fp=${hostFp}`,
      pin: expectedPin,
      deviceName: 'Pixel Sec Remote',
    });
    assertEqual(state.connected, true, 'Connected with verified QR URL');
    assertEqual(state.fingerprintVerified, true, 'Fingerprint marked verified');
    assertEqual(state.securityProtocol, LAN_E2EE_PROTOCOL, 'Reports SYNTXRR-LAN-E2EE-v1');

    // 4. Encrypted command ACK & allowlist enforcement
    const okAck = await streamDeckService.sendCommand('toggle_live');
    assertEqual(okAck.status, 'SUCCESS', 'Allowed encrypted command returns SUCCESS');

    const rejAck = await streamDeckService.sendCommand('start_live');
    assertEqual(rejAck.status, 'REJECTED', 'Disallowed encrypted command returns REJECTED');

    // 5. Disconnect notifies host encrypted
    streamDeckService.disconnectRemote(true);
    await new Promise((r) => setTimeout(r, 20));
    assertEqual(Boolean(activeSession && (activeSession as any).revoked), true, 'Encrypted disconnect revoked host session');
  } finally {
    streamDeckService.disconnectRemote(false);
    globalThis.fetch = originalFetch;
  }
}

function testStaticSecurityContracts(): void {
  const root = process.cwd();
  const tsServiceSrc = readFileSync(resolve(root, 'src/services/streamDeckService.ts'), 'utf8');
  const deckViewSrc = readFileSync(resolve(root, 'src/components/StreamDeckView.tsx'), 'utf8');
  const javaServerSrc = readFileSync(
    resolve(root, 'android/app/src/main/java/com/syntxrr/streamtools/StreamDeckLanServer.java'),
    'utf8',
  );
  const javaPluginSrc = readFileSync(
    resolve(root, 'android/app/src/main/java/com/syntxrr/streamtools/StreamDeckPlugin.java'),
    'utf8',
  );

  // Zero Authorization: Bearer over LAN sockets / fetch
  assert(
    !/Authorization\s*[:=]?\s*Bearer/i.test(tsServiceSrc),
    'streamDeckService must not send Authorization: Bearer headers',
  );
  assert(
    !/Authorization:\s*Bearer/i.test(javaServerSrc),
    'StreamDeckLanServer must not accept or send Authorization: Bearer headers',
  );
  assert(
    !/Authorization:\s*Bearer/i.test(javaPluginSrc),
    'StreamDeckPlugin must not send Authorization: Bearer headers',
  );

  // Server rejects cleartext & enforces replay / allowlist
  assert(javaServerSrc.includes('426'), 'StreamDeckLanServer returns HTTP 426 for cleartext endpoints');
  assert(javaServerSrc.includes('REPLAY_WINDOW_MS'), 'StreamDeckLanServer enforces replay window');
  assert(javaServerSrc.includes('HOST_COMMAND_ALLOWLIST'), 'StreamDeckLanServer enforces host command allowlist');

  // Mandatory Host Fingerprint verification & disabled plain-HTTP browser delivery
  assert(
    tsServiceSrc.includes('Fingerprint Host LAN wajib dikonfirmasi') &&
      tsServiceSrc.includes('isBrowserLanRemoteRestricted'),
    'streamDeckService enforces expectedFingerprint and disables plain-HTTP browser pairing',
  );
  assert(
    javaServerSrc.includes('isBrowserOriginRequest') &&
      javaServerSrc.includes('browserPairingSupported') &&
      javaServerSrc.includes('Fingerprint Host LAN wajib dikonfirmasi'),
    'StreamDeckLanServer enforces expectedFingerprint and blocks browser HTTP origins/landing page',
  );
  assert(
    javaPluginSrc.includes('Fingerprint Host LAN wajib dikonfirmasi'),
    'StreamDeckPlugin rejects missing expectedFingerprint in pairRemoteLan',
  );
  assert(
    deckViewSrc.includes('Fingerprint Host') &&
      deckViewSrc.includes('data-testid="host-fingerprint-full"'),
    'StreamDeckView displays full Host Fingerprint in Pairing Station',
  );
  assert(
    deckViewSrc.includes('isBrowserLanRemoteRestricted') &&
      deckViewSrc.includes('HTTP lokal dinonaktifkan'),
    'StreamDeckView blocks plain-HTTP browser cross-device LAN pairing with honest notice',
  );
}

async function run(): Promise<void> {
  testPrimitivesMatchNodeCrypto();
  testAeadTamperAndReplayGuards();
  testParseLanTarget();
  await testEndToEndLanSecurityFlow();
  testStaticSecurityContracts();
  console.log(`PASS streamDeckLanSecurity.test.ts (${assertionCount} assertions)`);
}

await run();
