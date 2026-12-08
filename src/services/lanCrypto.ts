// SYNTXRR-LAN-E2EE-v1: Zero-dependency Authenticated-Encryption & ECDH P-256 protocol
// Compatible with Android Java (javax.crypto / java.security) AND browsers on HTTP LAN origins
// where window.crypto.subtle is unavailable (!window.isSecureContext).

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export const LAN_E2EE_PROTOCOL = 'SYNTXRR-LAN-E2EE-v1';
export const LAN_REPLAY_WINDOW_MS = 30_000;

// NIST P-256 (secp256r1) domain parameters (FIPS 186-4)
const P256_P = 0xffffffff00000001000000000000000000000000ffffffffffffffffffffffffn;
const P256_A = P256_P - 3n;
const P256_B = 0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn;
const P256_N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
const P256_GX = 0x6b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296n;
const P256_GY = 0x4fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5n;

export interface EncryptedLanEnvelope {
  v: 1;
  sid: string;
  seq: number;
  ts: number;
  iv: string;
  ct: string;
  tag: string;
}

export interface LanHandshakeStatus {
  protocol?: string;
  hostDeviceName?: string;
  sessionId?: string;
  requiresAuth?: boolean;
  port?: number;
  hostPublicKey?: string;
  hostFingerprint?: string;
  challengeNonce?: string;
}

export interface P256KeyPair {
  privateKey: Uint8Array; // 32 bytes
  publicKey: Uint8Array; // 65 bytes (0x04 || X || Y)
}

export interface DerivedAeadKeys {
  encKey: Uint8Array; // 32 bytes AES-256-CTR
  macKey: Uint8Array; // 32 bytes HMAC-SHA256
}

export function getSecureRandomBytes(length: number): Uint8Array {
  const out = new Uint8Array(length);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(out);
    return out;
  }
  throw new Error('crypto.getRandomValues tidak tersedia untuk operasi kriptografi LAN.');
}

export function base64UrlEncode(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  const b64 = typeof btoa === 'function' ? btoa(binary) : Buffer.from(bytes).toString('base64');
  return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function base64UrlDecode(str: string): Uint8Array {
  const normalized = str.replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (normalized.length % 4)) % 4;
  const padded = normalized + '='.repeat(padLen);
  if (typeof atob === 'function') {
    const bin = atob(padded);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) {
      out[i] = bin.charCodeAt(i);
    }
    return out;
  }
  return new Uint8Array(Buffer.from(padded, 'base64'));
}

export function concatBytes(...parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

export function constantTimeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

function uint32Be(value: number): Uint8Array {
  const out = new Uint8Array(4);
  out[0] = (value >>> 24) & 0xff;
  out[1] = (value >>> 16) & 0xff;
  out[2] = (value >>> 8) & 0xff;
  out[3] = value & 0xff;
  return out;
}

// ============================================================
// SHA-256 & HMAC-SHA256 & HKDF-SHA256 (FIPS 180-4 / RFC 2104 / RFC 5869)
// ============================================================
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

export function sha256(data: Uint8Array): Uint8Array {
  const bitLen = data.length * 8;
  const paddedLen = Math.ceil((data.length + 9) / 64) * 64;
  const buf = new Uint8Array(paddedLen);
  buf.set(data, 0);
  buf[data.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3);
      const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i += 1) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, h0, false);
  outView.setUint32(4, h1, false);
  outView.setUint32(8, h2, false);
  outView.setUint32(12, h3, false);
  outView.setUint32(16, h4, false);
  outView.setUint32(20, h5, false);
  outView.setUint32(24, h6, false);
  outView.setUint32(28, h7, false);
  return out;
}

export function hmacSha256(key: Uint8Array, data: Uint8Array): Uint8Array {
  const blockKey = new Uint8Array(64);
  if (key.length > 64) {
    blockKey.set(sha256(key), 0);
  } else {
    blockKey.set(key, 0);
  }

  const ipad = new Uint8Array(64 + data.length);
  const opad = new Uint8Array(64 + 32);
  for (let i = 0; i < 64; i += 1) {
    ipad[i] = blockKey[i] ^ 0x36;
    opad[i] = blockKey[i] ^ 0x5c;
  }
  ipad.set(data, 64);
  opad.set(sha256(ipad), 64);
  return sha256(opad);
}

export function hkdfSha256(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, length: number): Uint8Array {
  const actualSalt = salt.length > 0 ? salt : new Uint8Array(32);
  const prk = hmacSha256(actualSalt, ikm);
  const blocks: Uint8Array[] = [];
  let prev: Uint8Array = new Uint8Array(0);
  let total = 0;
  let counter = 1;
  while (total < length) {
    const input = concatBytes(prev, info, new Uint8Array([counter]));
    prev = hmacSha256(prk, input);
    blocks.push(prev);
    total += prev.length;
    counter += 1;
  }
  return concatBytes(...blocks).slice(0, length);
}

// ============================================================
// AES-256-CTR (FIPS 197 + NIST SP 800-38A)
// ============================================================
const AES_SBOX = new Uint8Array([
  0x63, 0x7c, 0x77, 0x7b, 0xf2, 0x6b, 0x6f, 0xc5, 0x30, 0x01, 0x67, 0x2b, 0xfe, 0xd7, 0xab, 0x76,
  0xca, 0x82, 0xc9, 0x7d, 0xfa, 0x59, 0x47, 0xf0, 0xad, 0xd4, 0xa2, 0xaf, 0x9c, 0xa4, 0x72, 0xc0,
  0xb7, 0xfd, 0x93, 0x26, 0x36, 0x3f, 0xf7, 0xcc, 0x34, 0xa5, 0xe5, 0xf1, 0x71, 0xd8, 0x31, 0x15,
  0x04, 0xc7, 0x23, 0xc3, 0x18, 0x96, 0x05, 0x9a, 0x07, 0x12, 0x80, 0xe2, 0xeb, 0x27, 0xb2, 0x75,
  0x09, 0x83, 0x2c, 0x1a, 0x1b, 0x6e, 0x5a, 0xa0, 0x52, 0x3b, 0xd6, 0xb3, 0x29, 0xe3, 0x2f, 0x84,
  0x53, 0xd1, 0x00, 0xed, 0x20, 0xfc, 0xb1, 0x5b, 0x6a, 0xcb, 0xbe, 0x39, 0x4a, 0x4c, 0x58, 0xcf,
  0xd0, 0xef, 0xaa, 0xfb, 0x43, 0x4d, 0x33, 0x85, 0x45, 0xf9, 0x02, 0x7f, 0x50, 0x3c, 0x9f, 0xa8,
  0x51, 0xa3, 0x40, 0x8f, 0x92, 0x9d, 0x38, 0xf5, 0xbc, 0xb6, 0xda, 0x21, 0x10, 0xff, 0xf3, 0xd2,
  0xcd, 0x0c, 0x13, 0xec, 0x5f, 0x97, 0x44, 0x17, 0xc4, 0xa7, 0x7e, 0x3d, 0x64, 0x5d, 0x19, 0x73,
  0x60, 0x81, 0x4f, 0xdc, 0x22, 0x2a, 0x90, 0x88, 0x46, 0xee, 0xb8, 0x14, 0xde, 0x5e, 0x0b, 0xdb,
  0xe0, 0x32, 0x3a, 0x0a, 0x49, 0x06, 0x24, 0x5c, 0xc2, 0xd3, 0xac, 0x62, 0x91, 0x95, 0xe4, 0x79,
  0xe7, 0xc8, 0x37, 0x6d, 0x8d, 0xd5, 0x4e, 0xa9, 0x6c, 0x56, 0xf4, 0xea, 0x65, 0x7a, 0xae, 0x08,
  0xba, 0x78, 0x25, 0x2e, 0x1c, 0xa6, 0xb4, 0xc6, 0xe8, 0xdd, 0x74, 0x1f, 0x4b, 0xbd, 0x8b, 0x8a,
  0x70, 0x3e, 0xb5, 0x66, 0x48, 0x03, 0xf6, 0x0e, 0x61, 0x35, 0x57, 0xb9, 0x86, 0xc1, 0x1d, 0x9e,
  0xe1, 0xf8, 0x98, 0x11, 0x69, 0xd9, 0x8e, 0x94, 0x9b, 0x1e, 0x87, 0xe9, 0xce, 0x55, 0x28, 0xdf,
  0x8c, 0xa1, 0x89, 0x0d, 0xbf, 0xe6, 0x42, 0x68, 0x41, 0x99, 0x2d, 0x0f, 0xb0, 0x54, 0xbb, 0x16,
]);

const AES_RCON = new Uint8Array([0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40, 0x80, 0x1b, 0x36]);

function xtime(x: number): number {
  return ((x << 1) ^ ((x & 0x80) ? 0x1b : 0)) & 0xff;
}

function aes256ExpandKey(key: Uint8Array): Uint8Array {
  if (key.length !== 32) {
    throw new Error('AES-256 membutuhkan kunci tepat 32 byte.');
  }
  const roundKeys = new Uint8Array(240); // 15 round keys * 16 bytes
  roundKeys.set(key, 0);
  let bytesGenerated = 32;
  let rconIdx = 0;

  while (bytesGenerated < 240) {
    let t0 = roundKeys[bytesGenerated - 4];
    let t1 = roundKeys[bytesGenerated - 3];
    let t2 = roundKeys[bytesGenerated - 2];
    let t3 = roundKeys[bytesGenerated - 1];

    if (bytesGenerated % 32 === 0) {
      const rotated0 = AES_SBOX[t1] ^ AES_RCON[rconIdx++];
      const rotated1 = AES_SBOX[t2];
      const rotated2 = AES_SBOX[t3];
      const rotated3 = AES_SBOX[t0];
      t0 = rotated0;
      t1 = rotated1;
      t2 = rotated2;
      t3 = rotated3;
    } else if (bytesGenerated % 32 === 16) {
      t0 = AES_SBOX[t0];
      t1 = AES_SBOX[t1];
      t2 = AES_SBOX[t2];
      t3 = AES_SBOX[t3];
    }

    roundKeys[bytesGenerated] = roundKeys[bytesGenerated - 32] ^ t0;
    roundKeys[bytesGenerated + 1] = roundKeys[bytesGenerated - 31] ^ t1;
    roundKeys[bytesGenerated + 2] = roundKeys[bytesGenerated - 30] ^ t2;
    roundKeys[bytesGenerated + 3] = roundKeys[bytesGenerated - 29] ^ t3;
    bytesGenerated += 4;
  }
  return roundKeys;
}

function aes256EncryptBlock(roundKeys: Uint8Array, block: Uint8Array): Uint8Array {
  const s = new Uint8Array(block);
  for (let i = 0; i < 16; i += 1) s[i] ^= roundKeys[i];

  for (let round = 1; round <= 14; round += 1) {
    for (let i = 0; i < 16; i += 1) s[i] = AES_SBOX[s[i]];

    // ShiftRows (column-major state)
    let tmp = s[1]; s[1] = s[5]; s[5] = s[9]; s[9] = s[13]; s[13] = tmp;
    tmp = s[2]; s[2] = s[10]; s[10] = tmp;
    tmp = s[6]; s[6] = s[14]; s[14] = tmp;
    tmp = s[15]; s[15] = s[11]; s[11] = s[7]; s[7] = s[3]; s[3] = tmp;

    if (round < 14) {
      for (let col = 0; col < 4; col += 1) {
        const idx = col * 4;
        const a0 = s[idx];
        const a1 = s[idx + 1];
        const a2 = s[idx + 2];
        const a3 = s[idx + 3];
        const t = a0 ^ a1 ^ a2 ^ a3;
        s[idx] ^= t ^ xtime(a0 ^ a1);
        s[idx + 1] ^= t ^ xtime(a1 ^ a2);
        s[idx + 2] ^= t ^ xtime(a2 ^ a3);
        s[idx + 3] ^= t ^ xtime(a3 ^ a0);
      }
    }

    const rkOff = round * 16;
    for (let i = 0; i < 16; i += 1) s[i] ^= roundKeys[rkOff + i];
  }
  return s;
}

export function aes256CtrCrypt(key: Uint8Array, iv: Uint8Array, input: Uint8Array): Uint8Array {
  if (iv.length !== 16) {
    throw new Error('AES-256-CTR membutuhkan IV tepat 16 byte.');
  }
  const roundKeys = aes256ExpandKey(key);
  const counter = new Uint8Array(iv);
  const output = new Uint8Array(input.length);

  for (let offset = 0; offset < input.length; offset += 16) {
    const keystream = aes256EncryptBlock(roundKeys, counter);
    const chunkLen = Math.min(16, input.length - offset);
    for (let i = 0; i < chunkLen; i += 1) {
      output[offset + i] = input[offset + i] ^ keystream[i];
    }
    // Increment 128-bit big-endian counter (matches Java SunJCE & Conscrypt)
    for (let j = 15; j >= 0; j -= 1) {
      counter[j] = (counter[j] + 1) & 0xff;
      if (counter[j] !== 0) break;
    }
  }
  return output;
}

// ============================================================
// NIST P-256 (secp256r1) ECDH via ES2020 BigInt
// ============================================================
interface EcPoint {
  x: bigint;
  y: bigint;
  inf?: boolean;
}

function modP(a: bigint): bigint {
  const r = a % P256_P;
  return r >= 0n ? r : r + P256_P;
}

function modInvP(a: bigint): bigint {
  let t = 0n;
  let newT = 1n;
  let r = P256_P;
  let newR = modP(a);
  while (newR !== 0n) {
    const q = r / newR;
    [t, newT] = [newT, t - q * newT];
    [r, newR] = [newR, r - q * newR];
  }
  if (r > 1n) throw new Error('Elemen P-256 tidak dapat diinvers.');
  return t < 0n ? t + P256_P : t;
}

function bytesToBigInt(bytes: Uint8Array): bigint {
  let hex = '0x';
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return bytes.length === 0 ? 0n : BigInt(hex);
}

function bigIntTo32Bytes(n: bigint): Uint8Array {
  const hex = n.toString(16).padStart(64, '0');
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i += 1) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function isOnP256Curve(x: bigint, y: bigint): boolean {
  if (x <= 0n || x >= P256_P || y <= 0n || y >= P256_P) return false;
  const lhs = modP(y * y);
  const rhs = modP(x * x * x + P256_A * x + P256_B);
  return lhs === rhs;
}

function ecDouble(p: EcPoint): EcPoint {
  if (p.inf || p.y === 0n) return { x: 0n, y: 0n, inf: true };
  const s = modP((3n * p.x * p.x + P256_A) * modInvP(2n * p.y));
  const rx = modP(s * s - 2n * p.x);
  const ry = modP(s * (p.x - rx) - p.y);
  return { x: rx, y: ry };
}

function ecAdd(p: EcPoint, q: EcPoint): EcPoint {
  if (p.inf) return q;
  if (q.inf) return p;
  if (p.x === q.x) {
    if (p.y === q.y) return ecDouble(p);
    return { x: 0n, y: 0n, inf: true };
  }
  const s = modP((q.y - p.y) * modInvP(q.x - p.x));
  const rx = modP(s * s - p.x - q.x);
  const ry = modP(s * (p.x - rx) - p.y);
  return { x: rx, y: ry };
}

function ecMul(scalar: bigint, base: EcPoint): EcPoint {
  let r0: EcPoint = { x: 0n, y: 0n, inf: true };
  let r1: EcPoint = base;
  for (let bit = 255; bit >= 0; bit -= 1) {
    if (((scalar >> BigInt(bit)) & 1n) === 0n) {
      r1 = ecAdd(r0, r1);
      r0 = ecDouble(r0);
    } else {
      r0 = ecAdd(r0, r1);
      r1 = ecDouble(r1);
    }
  }
  return r0;
}

export function p256GenerateKeyPair(): P256KeyPair {
  let d = 0n;
  let privBytes: Uint8Array = new Uint8Array(32);
  while (d <= 0n || d >= P256_N) {
    privBytes = getSecureRandomBytes(32);
    d = bytesToBigInt(privBytes);
  }
  const pub = ecMul(d, { x: P256_GX, y: P256_GY });
  if (pub.inf || !isOnP256Curve(pub.x, pub.y)) {
    throw new Error('Gagal membuat pasangan kunci ECDH P-256 yang valid.');
  }
  const pubBytes = new Uint8Array(65);
  pubBytes[0] = 0x04;
  pubBytes.set(bigIntTo32Bytes(pub.x), 1);
  pubBytes.set(bigIntTo32Bytes(pub.y), 33);
  return { privateKey: privBytes, publicKey: pubBytes };
}

export function p256ValidatePublicKey(pubBytes: Uint8Array): { x: bigint; y: bigint } {
  if (pubBytes.length !== 65 || pubBytes[0] !== 0x04) {
    throw new Error('Kunci publik ECDH P-256 tidak valid (harus 65-byte uncompressed).');
  }
  const x = bytesToBigInt(pubBytes.slice(1, 33));
  const y = bytesToBigInt(pubBytes.slice(33, 65));
  if (!isOnP256Curve(x, y)) {
    throw new Error('Titik kunci publik ECDH tidak berada pada kurva NIST P-256.');
  }
  return { x, y };
}

export function p256ComputeSharedSecret(privateKey: Uint8Array, peerPublicKey: Uint8Array): Uint8Array {
  if (privateKey.length !== 32) {
    throw new Error('Private key P-256 harus tepat 32 byte.');
  }
  const d = bytesToBigInt(privateKey);
  if (d <= 0n || d >= P256_N) {
    throw new Error('Private key P-256 di luar rentang kurva.');
  }
  const peer = p256ValidatePublicKey(peerPublicKey);
  const shared = ecMul(d, { x: peer.x, y: peer.y });
  if (shared.inf) {
    throw new Error('Shared secret ECDH menghasilkan titik tak hingga.');
  }
  return bigIntTo32Bytes(shared.x);
}

// ============================================================
// Protocol Helpers: Fingerprint, Pairing & Session Keys, AEAD Envelopes
// ============================================================
export function computeHostFingerprint(hostPublicKey: Uint8Array): string {
  p256ValidatePublicKey(hostPublicKey);
  return base64UrlEncode(sha256(hostPublicKey));
}

export function buildPairingSalt(
  sessionId: string,
  challengeNonce: Uint8Array,
  clientPublicKey: Uint8Array,
  hostPublicKey: Uint8Array,
): Uint8Array {
  return sha256(
    concatBytes(
      textEncoder.encode(`SYNTXRR-PAIR-v1|${sessionId}|`),
      challengeNonce,
      clientPublicKey,
      hostPublicKey,
    ),
  );
}

export function derivePairingKeys(
  ecdhSharedSecret: Uint8Array,
  credential: string,
  pairSalt: Uint8Array,
): DerivedAeadKeys {
  const credDigest = sha256(textEncoder.encode(credential.trim()));
  const ikm = concatBytes(ecdhSharedSecret, credDigest);
  const expanded = hkdfSha256(pairSalt, ikm, textEncoder.encode('SYNTXRR-PAIR-KEYS-v1'), 64);
  return {
    encKey: expanded.slice(0, 32),
    macKey: expanded.slice(32, 64),
  };
}

export function deriveSessionKeys(
  ecdhSharedSecret: Uint8Array,
  sid: string,
  sessionToken: string,
): DerivedAeadKeys {
  const salt = sha256(textEncoder.encode(`${sid}|${sessionToken}`));
  const expanded = hkdfSha256(salt, ecdhSharedSecret, textEncoder.encode('SYNTXRR-SESS-KEYS-v1'), 64);
  return {
    encKey: expanded.slice(0, 32),
    macKey: expanded.slice(32, 64),
  };
}

function computeAeadMac(
  macKey: Uint8Array,
  iv: Uint8Array,
  aadBytes: Uint8Array,
  ciphertext: Uint8Array,
): Uint8Array {
  const macInput = concatBytes(
    textEncoder.encode('CTR-HMAC-V1|'),
    iv,
    uint32Be(aadBytes.length),
    aadBytes,
    ciphertext,
  );
  return hmacSha256(macKey, macInput);
}

export function sealAeadJson(
  keys: DerivedAeadKeys,
  sid: string,
  seq: number,
  ts: number,
  aad: string,
  payload: unknown,
): EncryptedLanEnvelope {
  const iv = getSecureRandomBytes(16);
  const plaintext = textEncoder.encode(JSON.stringify(payload));
  const ct = aes256CtrCrypt(keys.encKey, iv, plaintext);
  const tag = computeAeadMac(keys.macKey, iv, textEncoder.encode(aad), ct);
  return {
    v: 1,
    sid,
    seq,
    ts,
    iv: base64UrlEncode(iv),
    ct: base64UrlEncode(ct),
    tag: base64UrlEncode(tag),
  };
}

export function openAeadJson<T = Record<string, any>>(
  keys: DerivedAeadKeys,
  envelope: EncryptedLanEnvelope,
  aad: string,
): T {
  if (!envelope || envelope.v !== 1 || !envelope.iv || !envelope.ct || !envelope.tag) {
    throw new Error('Format amplop terenkripsi LAN tidak valid.');
  }
  const iv = base64UrlDecode(envelope.iv);
  const ct = base64UrlDecode(envelope.ct);
  const tag = base64UrlDecode(envelope.tag);
  if (iv.length !== 16 || tag.length !== 32) {
    throw new Error('Panjang IV atau MAC tag terenkripsi LAN tidak valid.');
  }

  const expectedTag = computeAeadMac(keys.macKey, iv, textEncoder.encode(aad), ct);
  if (!constantTimeEqualBytes(tag, expectedTag)) {
    throw new Error('Verifikasi integritas HMAC pesan LAN gagal (kunci tidak cocok atau pesan dimodifikasi).');
  }

  const plaintext = aes256CtrCrypt(keys.encKey, iv, ct);
  return JSON.parse(textDecoder.decode(plaintext)) as T;
}

/**
 * Tracks strictly increasing sequence numbers, timestamp window, and seen IVs
 * to prevent replay attacks in either client or server direction.
 */
export class LanReplayGuard {
  private lastSeq = 0;
  private readonly seenIvs = new Set<string>();
  private readonly ivOrder: string[] = [];
  private readonly maxIvCache = 256;

  public validateInbound(
    seq: number,
    ts: number,
    iv: string,
    nowMs: number = Date.now(),
    maxSkewMs: number = LAN_REPLAY_WINDOW_MS,
  ): void {
    if (!Number.isInteger(seq) || seq <= this.lastSeq) {
      throw new Error(`Urutan paket LAN tidak valid atau terduplikasi (replay seq=${seq}).`);
    }
    if (!Number.isFinite(ts) || Math.abs(nowMs - ts) > maxSkewMs) {
      throw new Error('Timestamp paket LAN kedaluwarsa di luar jendela replay 30 detik.');
    }
    if (!iv || this.seenIvs.has(iv)) {
      throw new Error('Nonce IV paket LAN sudah pernah digunakan (replay terdeteksi).');
    }

    this.lastSeq = seq;
    this.seenIvs.add(iv);
    this.ivOrder.push(iv);
    if (this.ivOrder.length > this.maxIvCache) {
      const oldest = this.ivOrder.shift();
      if (oldest) this.seenIvs.delete(oldest);
    }
  }
}
