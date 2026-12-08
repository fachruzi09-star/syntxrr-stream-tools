package com.syntxrr.streamtools;

import androidx.annotation.NonNull;
import androidx.annotation.Nullable;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.math.BigInteger;
import java.nio.charset.StandardCharsets;
import java.security.AlgorithmParameters;
import java.security.KeyFactory;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.MessageDigest;
import java.security.PrivateKey;
import java.security.PublicKey;
import java.security.SecureRandom;
import java.security.interfaces.ECPublicKey;
import java.security.spec.ECGenParameterSpec;
import java.security.spec.ECParameterSpec;
import java.security.spec.ECPoint;
import java.security.spec.ECPublicKeySpec;
import java.util.Arrays;

import javax.crypto.Cipher;
import javax.crypto.KeyAgreement;
import javax.crypto.Mac;
import javax.crypto.spec.IvParameterSpec;
import javax.crypto.spec.SecretKeySpec;

/**
 * Cryptographic primitives for SYNTXRR-LAN-E2EE-v1:
 * - NIST P-256 (secp256r1) ECDH key agreement with explicit on-curve validation
 * - RFC 5869 HKDF-SHA256
 * - AES-256-CTR + HMAC-SHA256 (Encrypt-then-MAC) with 128-bit counter IV and AAD binding
 * - Pure-Java RFC 4648 Base64url encoding/decoding (Android + JVM unit-test portable)
 */
public final class StreamDeckLanCrypto {

    public static final String PROTOCOL_VERSION = "SYNTXRR-LAN-E2EE-v1";
    public static final long REPLAY_WINDOW_MS = 30_000L;

    // NIST P-256 (secp256r1) domain constants for point validation
    private static final BigInteger P256_P = new BigInteger(
            "ffffffff00000001000000000000000000000000ffffffffffffffffffffffff", 16);
    private static final BigInteger P256_A = P256_P.subtract(BigInteger.valueOf(3));
    private static final BigInteger P256_B = new BigInteger(
            "5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604b", 16);

    private static final char[] B64URL_ALPHABET =
            "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_".toCharArray();
    private static final int[] B64URL_DECODE = new int[128];

    static {
        Arrays.fill(B64URL_DECODE, -1);
        for (int i = 0; i < B64URL_ALPHABET.length; i++) {
            B64URL_DECODE[B64URL_ALPHABET[i]] = i;
        }
        B64URL_DECODE['+'] = 62;
        B64URL_DECODE['/'] = 63;
    }

    private StreamDeckLanCrypto() {
    }

    public static final class DerivedAeadKeys {
        @NonNull
        public final byte[] encKey; // 32 bytes
        @NonNull
        public final byte[] macKey; // 32 bytes

        public DerivedAeadKeys(@NonNull byte[] encKey, @NonNull byte[] macKey) {
            this.encKey = encKey;
            this.macKey = macKey;
        }
    }

    @NonNull
    public static KeyPair generateP256KeyPair(@NonNull SecureRandom random) throws Exception {
        KeyPairGenerator kpg = KeyPairGenerator.getInstance("EC");
        kpg.initialize(new ECGenParameterSpec("secp256r1"), random);
        return kpg.generateKeyPair();
    }

    @NonNull
    public static byte[] encodeP256PublicKey(@NonNull PublicKey publicKey) {
        if (!(publicKey instanceof ECPublicKey)) {
            throw new IllegalArgumentException("Expected ECPublicKey");
        }
        ECPoint point = ((ECPublicKey) publicKey).getW();
        byte[] x = toFixed32Bytes(point.getAffineX());
        byte[] y = toFixed32Bytes(point.getAffineY());
        byte[] out = new byte[65];
        out[0] = 0x04;
        System.arraycopy(x, 0, out, 1, 32);
        System.arraycopy(y, 0, out, 33, 32);
        return out;
    }

    @NonNull
    public static PublicKey decodeP256PublicKey(@NonNull byte[] uncompressed65) throws Exception {
        if (uncompressed65.length != 65 || uncompressed65[0] != 0x04) {
            throw new IllegalArgumentException("Invalid P-256 uncompressed public key length/prefix");
        }
        BigInteger x = new BigInteger(1, Arrays.copyOfRange(uncompressed65, 1, 33));
        BigInteger y = new BigInteger(1, Arrays.copyOfRange(uncompressed65, 33, 65));
        if (x.signum() <= 0 || x.compareTo(P256_P) >= 0 || y.signum() <= 0 || y.compareTo(P256_P) >= 0) {
            throw new IllegalArgumentException("P-256 point coordinates out of range");
        }
        BigInteger lhs = y.multiply(y).mod(P256_P);
        BigInteger rhs = x.pow(3).add(P256_A.multiply(x)).add(P256_B).mod(P256_P);
        if (!lhs.equals(rhs)) {
            throw new IllegalArgumentException("Point is not on NIST P-256 curve");
        }

        AlgorithmParameters params = AlgorithmParameters.getInstance("EC");
        params.init(new ECGenParameterSpec("secp256r1"));
        ECParameterSpec ecSpec = params.getParameterSpec(ECParameterSpec.class);
        KeyFactory kf = KeyFactory.getInstance("EC");
        return kf.generatePublic(new ECPublicKeySpec(new ECPoint(x, y), ecSpec));
    }

    @NonNull
    public static byte[] computeEcdhSharedSecret(
            @NonNull PrivateKey privateKey,
            @NonNull PublicKey peerPublicKey
    ) throws Exception {
        KeyAgreement ka = KeyAgreement.getInstance("ECDH");
        ka.init(privateKey);
        ka.doPhase(peerPublicKey, true);
        byte[] raw = ka.generateSecret();
        return toFixed32Bytes(new BigInteger(1, raw));
    }

    @NonNull
    public static String computeHostFingerprint(@NonNull byte[] hostPub65) throws Exception {
        if (hostPub65.length != 65 || hostPub65[0] != 0x04) {
            throw new IllegalArgumentException("Invalid host public key");
        }
        return base64UrlEncode(sha256(hostPub65));
    }

    @NonNull
    public static byte[] buildPairingSalt(
            @NonNull String sessionId,
            @NonNull byte[] challengeNonce,
            @NonNull byte[] clientPub65,
            @NonNull byte[] hostPub65
    ) throws Exception {
        byte[] prefix = ("SYNTXRR-PAIR-v1|" + sessionId + "|").getBytes(StandardCharsets.UTF_8);
        return sha256(concat(prefix, challengeNonce, clientPub65, hostPub65));
    }

    @NonNull
    public static DerivedAeadKeys derivePairingKeys(
            @NonNull byte[] sharedSecret,
            @NonNull String credential,
            @NonNull byte[] pairSalt
    ) throws Exception {
        byte[] credDigest = sha256(credential.trim().getBytes(StandardCharsets.UTF_8));
        byte[] ikm = concat(sharedSecret, credDigest);
        byte[] expanded = hkdfSha256(
                pairSalt,
                ikm,
                "SYNTXRR-PAIR-KEYS-v1".getBytes(StandardCharsets.UTF_8),
                64
        );
        return new DerivedAeadKeys(
                Arrays.copyOfRange(expanded, 0, 32),
                Arrays.copyOfRange(expanded, 32, 64)
        );
    }

    @NonNull
    public static DerivedAeadKeys deriveSessionKeys(
            @NonNull byte[] sharedSecret,
            @NonNull String sid,
            @NonNull String sessionToken
    ) throws Exception {
        byte[] salt = sha256((sid + "|" + sessionToken).getBytes(StandardCharsets.UTF_8));
        byte[] expanded = hkdfSha256(
                salt,
                sharedSecret,
                "SYNTXRR-SESS-KEYS-v1".getBytes(StandardCharsets.UTF_8),
                64
        );
        return new DerivedAeadKeys(
                Arrays.copyOfRange(expanded, 0, 32),
                Arrays.copyOfRange(expanded, 32, 64)
        );
    }

    @NonNull
    public static JSONObject sealAeadJson(
            @NonNull DerivedAeadKeys keys,
            @NonNull String sid,
            long seq,
            long ts,
            @NonNull String aad,
            @NonNull JSONObject payload,
            @NonNull SecureRandom random
    ) throws Exception {
        byte[] iv = new byte[16];
        random.nextBytes(iv);
        byte[] plaintext = payload.toString().getBytes(StandardCharsets.UTF_8);
        byte[] ct = aes256CtrCrypt(keys.encKey, iv, plaintext);
        byte[] tag = computeAeadMac(keys.macKey, iv, aad.getBytes(StandardCharsets.UTF_8), ct);

        JSONObject env = new JSONObject();
        env.put("v", 1);
        env.put("sid", sid);
        env.put("seq", seq);
        env.put("ts", ts);
        env.put("iv", base64UrlEncode(iv));
        env.put("ct", base64UrlEncode(ct));
        env.put("tag", base64UrlEncode(tag));
        return env;
    }

    @NonNull
    public static JSONObject openAeadJson(
            @NonNull DerivedAeadKeys keys,
            @NonNull JSONObject envelope,
            @NonNull String aad
    ) throws Exception {
        if (envelope.optInt("v", 0) != 1) {
            throw new SecurityException("Unsupported encrypted envelope version");
        }
        String ivStr = envelope.optString("iv", "");
        String ctStr = envelope.optString("ct", "");
        String tagStr = envelope.optString("tag", "");
        if (ivStr.isEmpty() || ctStr.isEmpty() || tagStr.isEmpty()) {
            throw new SecurityException("Missing envelope cryptographic fields");
        }

        byte[] iv = base64UrlDecode(ivStr);
        byte[] ct = base64UrlDecode(ctStr);
        byte[] tag = base64UrlDecode(tagStr);
        if (iv.length != 16 || tag.length != 32) {
            throw new SecurityException("Invalid envelope IV or MAC tag length");
        }

        byte[] expectedTag = computeAeadMac(
                keys.macKey,
                iv,
                aad.getBytes(StandardCharsets.UTF_8),
                ct
        );
        if (!MessageDigest.isEqual(tag, expectedTag)) {
            throw new SecurityException("HMAC authentication failed");
        }

        byte[] plaintext = aes256CtrCrypt(keys.encKey, iv, ct);
        try {
            return new JSONObject(new String(plaintext, StandardCharsets.UTF_8));
        } catch (JSONException e) {
            throw new SecurityException("Decrypted payload is not valid JSON", e);
        }
    }

    @NonNull
    public static byte[] computeAeadMac(
            @NonNull byte[] macKey,
            @NonNull byte[] iv,
            @NonNull byte[] aadBytes,
            @NonNull byte[] ct
    ) throws Exception {
        byte[] prefix = "CTR-HMAC-V1|".getBytes(StandardCharsets.UTF_8);
        byte[] aadLen = new byte[]{
                (byte) ((aadBytes.length >>> 24) & 0xff),
                (byte) ((aadBytes.length >>> 16) & 0xff),
                (byte) ((aadBytes.length >>> 8) & 0xff),
                (byte) (aadBytes.length & 0xff)
        };
        return hmacSha256(macKey, concat(prefix, iv, aadLen, aadBytes, ct));
    }

    @NonNull
    public static byte[] aes256CtrCrypt(
            @NonNull byte[] encKey32,
            @NonNull byte[] iv16,
            @NonNull byte[] input
    ) throws Exception {
        if (encKey32.length != 32 || iv16.length != 16) {
            throw new IllegalArgumentException("AES-256-CTR requires 32-byte key and 16-byte IV");
        }
        if (input.length == 0) return new byte[0];
        Cipher cipher = Cipher.getInstance("AES/CTR/NoPadding");
        cipher.init(Cipher.ENCRYPT_MODE, new SecretKeySpec(encKey32, "AES"), new IvParameterSpec(iv16));
        return cipher.doFinal(input);
    }

    @NonNull
    public static byte[] sha256(@NonNull byte[] data) throws Exception {
        MessageDigest md = MessageDigest.getInstance("SHA-256");
        return md.digest(data);
    }

    @NonNull
    public static byte[] hmacSha256(@NonNull byte[] key, @NonNull byte[] data) throws Exception {
        Mac mac = Mac.getInstance("HmacSHA256");
        mac.init(new SecretKeySpec(key, "HmacSHA256"));
        return mac.doFinal(data);
    }

    @NonNull
    public static byte[] hkdfSha256(
            @Nullable byte[] salt,
            @NonNull byte[] ikm,
            @NonNull byte[] info,
            int length
    ) throws Exception {
        byte[] actualSalt = (salt != null && salt.length > 0) ? salt : new byte[32];
        byte[] prk = hmacSha256(actualSalt, ikm);
        ByteArrayOutputStream okm = new ByteArrayOutputStream();
        byte[] prev = new byte[0];
        int counter = 1;
        while (okm.size() < length) {
            byte[] block = hmacSha256(prk, concat(prev, info, new byte[]{(byte) counter}));
            okm.write(block);
            prev = block;
            counter++;
        }
        return Arrays.copyOf(okm.toByteArray(), length);
    }

    @NonNull
    public static String base64UrlEncode(@NonNull byte[] input) {
        if (input.length == 0) return "";
        StringBuilder sb = new StringBuilder((input.length * 4 + 2) / 3);
        int i = 0;
        while (i < input.length) {
            int b0 = input[i++] & 0xff;
            boolean hasB1 = i < input.length;
            int b1 = hasB1 ? (input[i++] & 0xff) : 0;
            boolean hasB2 = i < input.length;
            int b2 = hasB2 ? (input[i++] & 0xff) : 0;

            sb.append(B64URL_ALPHABET[b0 >>> 2]);
            sb.append(B64URL_ALPHABET[((b0 & 0x03) << 4) | (b1 >>> 4)]);
            if (hasB1) {
                sb.append(B64URL_ALPHABET[((b1 & 0x0f) << 2) | (b2 >>> 6)]);
            }
            if (hasB2) {
                sb.append(B64URL_ALPHABET[b2 & 0x3f]);
            }
        }
        return sb.toString();
    }

    @NonNull
    public static byte[] base64UrlDecode(@NonNull String input) {
        String clean = input.trim();
        while (clean.endsWith("=")) {
            clean = clean.substring(0, clean.length() - 1);
        }
        if (clean.isEmpty()) return new byte[0];
        ByteArrayOutputStream out = new ByteArrayOutputStream((clean.length() * 3) / 4);
        int buf = 0;
        int bits = 0;
        for (int i = 0; i < clean.length(); i++) {
            char c = clean.charAt(i);
            if (c >= 128 || B64URL_DECODE[c] < 0) {
                throw new IllegalArgumentException("Invalid Base64url character");
            }
            buf = (buf << 6) | B64URL_DECODE[c];
            bits += 6;
            if (bits >= 8) {
                bits -= 8;
                out.write((buf >>> bits) & 0xff);
            }
        }
        return out.toByteArray();
    }

    @NonNull
    public static byte[] concat(@NonNull byte[]... parts) {
        int total = 0;
        for (byte[] p : parts) total += p.length;
        byte[] out = new byte[total];
        int offset = 0;
        for (byte[] p : parts) {
            System.arraycopy(p, 0, out, offset, p.length);
            offset += p.length;
        }
        return out;
    }

    @NonNull
    private static byte[] toFixed32Bytes(@NonNull BigInteger value) {
        byte[] raw = value.toByteArray();
        byte[] out = new byte[32];
        if (raw.length == 32) {
            return raw;
        }
        if (raw.length > 32) {
            System.arraycopy(raw, raw.length - 32, out, 0, 32);
        } else {
            System.arraycopy(raw, 0, out, 32 - raw.length, raw.length);
        }
        return out;
    }
}
