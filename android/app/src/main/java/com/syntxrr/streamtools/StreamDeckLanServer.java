package com.syntxrr.streamtools;

import androidx.annotation.NonNull;
import androidx.annotation.Nullable;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.NetworkInterface;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.security.KeyPair;
import java.security.MessageDigest;
import java.security.PublicKey;
import java.security.SecureRandom;
import java.util.ArrayDeque;
import java.util.Arrays;
import java.util.Collections;
import java.util.Enumeration;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Iterator;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;

/**
 * Embedded authenticated & encrypted (SYNTXRR-LAN-E2EE-v1) HTTP/1.1 LAN server
 * and native APK TCP client for Stream Deck.
 *
 * Security model:
 * - Ephemeral ECDH P-256 (secp256r1) + single-use challenge nonce handshake.
 * - Channel-bound HKDF-SHA256 pairing keys derive from (ECDH shared secret || credential hash),
 *   so 6-digit PINs and pairing tokens never travel over the wire.
 * - All post-handshake telemetry, commands, ACKs, and disconnects use AES-256-CTR + HMAC-SHA256
 *   with strict monotonic sequence numbers, 30s timestamp skew window, unique IVs, and messageId replay protection.
 * - Cleartext bearer-token or unencrypted pairing/command/telemetry endpoints are explicitly rejected.
 *
 * Honest transport limitation for browser-hosted web UI:
 * - Browser opening http://<hostIp>:<port>/ cannot use TLS without CA-trusted LAN certificates,
 *   so while all API payloads are E2EE encrypted, the initial HTML document is served over HTTP.
 *   Native APK-to-APK remote clients verify host key fingerprints out-of-band directly over raw TCP.
 */
public final class StreamDeckLanServer {

    public static final int DEFAULT_PORT = 38420;
    public static final long REMOTE_SESSION_TIMEOUT_MS = 15_000L;
    public static final long DEFAULT_MAX_SESSION_LIFETIME_MS = 4 * 60 * 60 * 1000L;
    private static final long CHALLENGE_TTL_MS = 60_000L;
    private static final int MAX_ACTIVE_CHALLENGES = 128;
    private static final int MAX_REQUEST_HEADER_BYTES = 16 * 1024;
    private static final int MAX_REQUEST_BODY_BYTES = 64 * 1024;
    private static final int MAX_FAILED_AUTH_ATTEMPTS = 5;
    private static final long AUTH_LOCKOUT_MS = 30_000L;
    private static final long AUTH_WINDOW_MS = 60_000L;
    private static final int MAX_REPLAY_CACHE = 256;

    public static final Set<String> HOST_COMMAND_ALLOWLIST = Collections.unmodifiableSet(
            new HashSet<>(Arrays.asList(
                    "toggle_live",
                    "mute_mic",
                    "mute_audio",
                    "toggle_overlay",
                    "emergency_blank",
                    "switch_scene",
                    "music_play_pause",
                    "music_skip",
                    "music_prev",
                    "play_soundboard",
                    "trigger_event",
                    "switch_mode"
            ))
    );

    public interface Listener {
        @NonNull
        JSONObject onCommand(@NonNull JSONObject packet) throws Exception;

        void onRemoteDevicesChanged(@NonNull JSONArray devices);
    }

    public static final class HttpClientResponse {
        public final int statusCode;
        @NonNull
        public final String body;

        public HttpClientResponse(int statusCode, @NonNull String body) {
            this.statusCode = statusCode;
            this.body = body;
        }
    }

    /**
     * Stateful native encrypted LAN client used by Android APK remote mode.
     * Compatible byte-for-byte with StreamDeckLanServer host endpoints.
     */
    public static final class LanClientSession {
        @NonNull
        private final String hostIp;
        private final int port;
        @NonNull
        private final String sid;
        @NonNull
        private final String sessionToken;
        @NonNull
        private final String hostFingerprint;
        @NonNull
        private final String hostDeviceName;
        @NonNull
        private final String deviceId;
        private final long expiresAtMs;
        @NonNull
        private final StreamDeckLanCrypto.DerivedAeadKeys sessionKeys;
        private final SecureRandom random = new SecureRandom();
        private final ArrayDeque<String> seenServerIvOrder = new ArrayDeque<>();
        private final Set<String> seenServerIvs = new HashSet<>();

        private long outboundSeq = 0L;
        private long highestServerSeq = 0L;

        private LanClientSession(
                @NonNull String hostIp,
                int port,
                @NonNull String sid,
                @NonNull String sessionToken,
                @NonNull String hostFingerprint,
                @NonNull String hostDeviceName,
                @NonNull String deviceId,
                long expiresAtMs,
                @NonNull StreamDeckLanCrypto.DerivedAeadKeys sessionKeys
        ) {
            this.hostIp = hostIp;
            this.port = port;
            this.sid = sid;
            this.sessionToken = sessionToken;
            this.hostFingerprint = hostFingerprint;
            this.hostDeviceName = hostDeviceName;
            this.deviceId = deviceId;
            this.expiresAtMs = expiresAtMs;
            this.sessionKeys = sessionKeys;
        }

        @NonNull
        public String getHostIp() {
            return hostIp;
        }

        public int getPort() {
            return port;
        }

        @NonNull
        public String getSid() {
            return sid;
        }

        @NonNull
        public String getHostFingerprint() {
            return hostFingerprint;
        }

        @NonNull
        public String getHostDeviceName() {
            return hostDeviceName;
        }

        @NonNull
        public String getDeviceId() {
            return deviceId;
        }

        public long getExpiresAtMs() {
            return expiresAtMs;
        }

        @NonNull
        public synchronized JSONObject pollTelemetry() throws Exception {
            JSONObject inner = new JSONObject();
            return sendEncryptedRpc("/api/deck/telemetry", inner);
        }

        @NonNull
        public synchronized JSONObject sendCommand(@NonNull JSONObject packet) throws Exception {
            JSONObject inner = new JSONObject(packet.toString());
            return sendEncryptedRpc("/api/deck/command", inner);
        }

        public synchronized void disconnect() {
            try {
                sendEncryptedRpc("/api/deck/disconnect", new JSONObject());
            } catch (Exception ignored) {
            }
        }

        @NonNull
        private JSONObject sendEncryptedRpc(
                @NonNull String path,
                @NonNull JSONObject innerPayload
        ) throws Exception {
            long seq = ++outboundSeq;
            long ts = System.currentTimeMillis();
            innerPayload.put("token", sessionToken);
            innerPayload.put("seq", seq);
            innerPayload.put("ts", ts);

            String reqAad = "REQ|" + path + "|" + sid + "|" + seq + "|" + ts;
            JSONObject envelope = StreamDeckLanCrypto.sealAeadJson(
                    sessionKeys, sid, seq, ts, reqAad, innerPayload, random
            );

            HttpClientResponse resp = sendRawLanHttpRequest(
                    hostIp, port, "POST", path, null, envelope.toString()
            );

            JSONObject respJson = parseJsonSafely(resp.body);
            if (respJson != null && respJson.optInt("v", 0) == 1 && respJson.has("ct") && respJson.has("tag")) {
                long respSeq = respJson.optLong("seq", -1L);
                long respTs = respJson.optLong("ts", -1L);
                String respIv = respJson.optString("iv", "");
                validateInboundMeta(respSeq, respTs, respIv);
                String respAad = "RESP|" + path + "|" + sid + "|" + respSeq + "|" + respTs;
                JSONObject decrypted = StreamDeckLanCrypto.openAeadJson(sessionKeys, respJson, respAad);
                decrypted.put("httpStatus", resp.statusCode);
                return decrypted;
            }

            if (resp.statusCode >= 400) {
                JSONObject errOut = respJson != null ? respJson : new JSONObject();
                errOut.put("httpStatus", resp.statusCode);
                if (!errOut.has("success")) errOut.put("success", false);
                return errOut;
            }
            throw new SecurityException("Respon Host LAN tidak terenkripsi.");
        }

        private void validateInboundMeta(long seq, long ts, @NonNull String iv) {
            long now = System.currentTimeMillis();
            if (seq <= highestServerSeq) {
                throw new SecurityException("Deteksi replay respon LAN (seq=" + seq + ")");
            }
            if (Math.abs(now - ts) > StreamDeckLanCrypto.REPLAY_WINDOW_MS) {
                throw new SecurityException("Timestamp respon LAN di luar batas jendela replay");
            }
            if (iv.isEmpty() || seenServerIvs.contains(iv)) {
                throw new SecurityException("IV respon LAN terduplikasi (replay)");
            }
            highestServerSeq = seq;
            seenServerIvs.add(iv);
            seenServerIvOrder.addLast(iv);
            if (seenServerIvOrder.size() > MAX_REPLAY_CACHE) {
                String oldest = seenServerIvOrder.pollFirst();
                if (oldest != null) seenServerIvs.remove(oldest);
            }
        }
    }

    public static final class PairingOutcome {
        public final int httpStatus;
        public final boolean success;
        @Nullable
        public final LanClientSession session;
        @NonNull
        public final JSONObject payload;

        PairingOutcome(
                int httpStatus,
                boolean success,
                @Nullable LanClientSession session,
                @NonNull JSONObject payload
        ) {
            this.httpStatus = httpStatus;
            this.success = success;
            this.session = session;
            this.payload = payload;
        }
    }

    /**
     * Connects to a StreamDeckLanServer using ECDH P-256 + HKDF-SHA256 + AES-256-CTR + HMAC-SHA256.
     */
    @NonNull
    public static PairingOutcome pairEncryptedClient(
            @NonNull String hostIp,
            int port,
            @NonNull String credential,
            @Nullable String expectedFingerprint,
            @Nullable String deviceId,
            @Nullable String deviceName
    ) throws Exception {
        if (credential.trim().isEmpty()) {
            throw new IllegalArgumentException("PIN atau Token Pairing wajib diisi.");
        }
        HttpClientResponse statusResp = sendRawLanHttpRequest(
                hostIp, port, "GET", "/api/deck/status", null, null
        );
        if (statusResp.statusCode != 200) {
            throw new IOException("Handshake status Host LAN gagal (HTTP " + statusResp.statusCode + ")");
        }
        JSONObject status = new JSONObject(statusResp.body);
        String hostPubB64 = status.optString("hostPublicKey", "");
        String hostFp = status.optString("hostFingerprint", "");
        String challengeB64 = status.optString("challengeNonce", "");
        String hostSessionId = status.optString("sessionId", "");
        if (hostPubB64.isEmpty() || hostFp.isEmpty() || challengeB64.isEmpty()) {
            throw new SecurityException("Handshake Host LAN tidak menyertakan kunci ECDH P-256 atau challengeNonce.");
        }

        byte[] hostPub65 = StreamDeckLanCrypto.base64UrlDecode(hostPubB64);
        String computedFp = StreamDeckLanCrypto.computeHostFingerprint(hostPub65);
        if (!MessageDigest.isEqual(
                computedFp.getBytes(StandardCharsets.UTF_8),
                hostFp.getBytes(StandardCharsets.UTF_8)
        )) {
            throw new SecurityException("Fingerprint kunci publik Host LAN tidak valid.");
        }
        if (expectedFingerprint != null && !expectedFingerprint.trim().isEmpty()) {
            if (!MessageDigest.isEqual(
                    computedFp.getBytes(StandardCharsets.UTF_8),
                    expectedFingerprint.trim().getBytes(StandardCharsets.UTF_8)
            )) {
                throw new SecurityException("Fingerprint Host LAN tidak cocok dengan QR/Pairing target (potensi MitM).");
            }
        }

        PublicKey hostPubKey = StreamDeckLanCrypto.decodeP256PublicKey(hostPub65);
        SecureRandom rng = new SecureRandom();
        KeyPair clientKp = StreamDeckLanCrypto.generateP256KeyPair(rng);
        byte[] clientPub65 = StreamDeckLanCrypto.encodeP256PublicKey(clientKp.getPublic());
        String clientPubB64 = StreamDeckLanCrypto.base64UrlEncode(clientPub65);
        byte[] sharedSecret = StreamDeckLanCrypto.computeEcdhSharedSecret(clientKp.getPrivate(), hostPubKey);

        byte[] challengeBytes = StreamDeckLanCrypto.base64UrlDecode(challengeB64);
        byte[] pairSalt = StreamDeckLanCrypto.buildPairingSalt(
                hostSessionId, challengeBytes, clientPub65, hostPub65
        );
        StreamDeckLanCrypto.DerivedAeadKeys pairKeys =
                StreamDeckLanCrypto.derivePairingKeys(sharedSecret, credential, pairSalt);

        long now = System.currentTimeMillis();
        JSONObject inner = new JSONObject();
        if (deviceId != null && !deviceId.trim().isEmpty()) inner.put("deviceId", deviceId.trim());
        inner.put("deviceName", (deviceName != null && !deviceName.trim().isEmpty()) ? deviceName.trim() : "SYNTXRR Remote APK");
        inner.put("ts", now);

        String reqAad = "POST|/api/deck/pair|" + challengeB64 + "|" + clientPubB64;
        JSONObject outerReq = StreamDeckLanCrypto.sealAeadJson(
                pairKeys, "pair", 1L, now, reqAad, inner, rng
        );
        outerReq.put("challengeNonce", challengeB64);
        outerReq.put("clientPublicKey", clientPubB64);

        HttpClientResponse pairResp = sendRawLanHttpRequest(
                hostIp, port, "POST", "/api/deck/pair", null, outerReq.toString()
        );
        JSONObject rawBody = parseJsonSafely(pairResp.body);
        if (pairResp.statusCode != 200 || rawBody == null || rawBody.optInt("v", 0) != 1) {
            JSONObject errPayload = rawBody != null ? rawBody : new JSONObject();
            errPayload.put("httpStatus", pairResp.statusCode);
            if (!errPayload.has("success")) errPayload.put("success", false);
            return new PairingOutcome(pairResp.statusCode, false, null, errPayload);
        }

        String respAad = "RESP|/api/deck/pair|" + challengeB64 + "|" + clientPubB64;
        JSONObject decrypted = StreamDeckLanCrypto.openAeadJson(pairKeys, rawBody, respAad);
        String sid = decrypted.optString("sid", "");
        String sessionToken = decrypted.optString("sessionToken", "");
        String issuedDevId = decrypted.optString("deviceId", deviceId != null ? deviceId : "");
        String hostDevName = decrypted.optString("hostDeviceName", "SYNTXRR Host");
        long expiresAtMs = decrypted.optLong("sessionExpiresAt", now + DEFAULT_MAX_SESSION_LIFETIME_MS);

        if (sid.isEmpty() || sessionToken.isEmpty()) {
            throw new SecurityException("Respon pairing Host tidak menyertakan token sesi.");
        }

        StreamDeckLanCrypto.DerivedAeadKeys sessKeys =
                StreamDeckLanCrypto.deriveSessionKeys(sharedSecret, sid, sessionToken);
        LanClientSession clientSession = new LanClientSession(
                hostIp.trim(),
                port,
                sid,
                sessionToken,
                computedFp,
                hostDevName,
                issuedDevId,
                expiresAtMs,
                sessKeys
        );
        decrypted.put("httpStatus", pairResp.statusCode);
        decrypted.put("hostFingerprint", computedFp);
        decrypted.put("securityProtocol", StreamDeckLanCrypto.PROTOCOL_VERSION);
        decrypted.put("fingerprintVerified", expectedFingerprint != null && !expectedFingerprint.trim().isEmpty());
        return new PairingOutcome(pairResp.statusCode, true, clientSession, decrypted);
    }

    private static final class RemoteSession {
        final String sid;
        final String deviceId;
        final String deviceName;
        final String sessionToken;
        final String remoteAddress;
        final long connectedAt;
        final long expiresAt;
        final StreamDeckLanCrypto.DerivedAeadKeys sessionKeys;
        final Set<String> seenIvs = new HashSet<>();
        final ArrayDeque<String> ivOrder = new ArrayDeque<>();
        final Set<String> seenMessageIds = new HashSet<>();
        final ArrayDeque<String> messageIdOrder = new ArrayDeque<>();

        long lastInboundSeq = 0L;
        long lastOutboundSeq = 0L;
        volatile long lastPing;

        RemoteSession(
                String sid,
                String deviceId,
                String deviceName,
                String sessionToken,
                String remoteAddress,
                long now,
                long expiresAt,
                StreamDeckLanCrypto.DerivedAeadKeys sessionKeys
        ) {
            this.sid = sid;
            this.deviceId = deviceId;
            this.deviceName = deviceName;
            this.sessionToken = sessionToken;
            this.remoteAddress = remoteAddress;
            this.connectedAt = now;
            this.expiresAt = expiresAt;
            this.lastPing = now;
            this.sessionKeys = sessionKeys;
        }

        boolean trackIvAndSeq(long seq, @NonNull String iv) {
            if (seq <= lastInboundSeq || iv.isEmpty() || seenIvs.contains(iv)) {
                return false;
            }
            lastInboundSeq = seq;
            seenIvs.add(iv);
            ivOrder.addLast(iv);
            if (ivOrder.size() > MAX_REPLAY_CACHE) {
                String oldest = ivOrder.pollFirst();
                if (oldest != null) seenIvs.remove(oldest);
            }
            return true;
        }

        boolean trackMessageId(@NonNull String messageId) {
            if (messageId.isEmpty() || seenMessageIds.contains(messageId)) {
                return false;
            }
            seenMessageIds.add(messageId);
            messageIdOrder.addLast(messageId);
            if (messageIdOrder.size() > MAX_REPLAY_CACHE) {
                String oldest = messageIdOrder.pollFirst();
                if (oldest != null) seenMessageIds.remove(oldest);
            }
            return true;
        }

        JSONObject toJson() {
            JSONObject obj = new JSONObject();
            try {
                obj.put("deviceId", deviceId);
                obj.put("deviceName", deviceName);
                obj.put("connectedAt", connectedAt);
                obj.put("lastPing", lastPing);
                obj.put("expiresAt", expiresAt);
                obj.put("isApproved", true);
                obj.put("remoteAddress", remoteAddress);
            } catch (JSONException ignored) {
            }
            return obj;
        }
    }

    private static final class AuthFailureState {
        int attempts;
        long firstAttemptMs;
        long lockedUntilMs;
    }

    private static final class ParsedHttpRequest {
        final String method;
        final String path;
        final Map<String, String> headers;
        final String body;

        ParsedHttpRequest(
                String method,
                String path,
                Map<String, String> headers,
                String body
        ) {
            this.method = method;
            this.path = path;
            this.headers = headers;
            this.body = body;
        }
    }

    private final long idleTimeoutMs;
    private final long maxSessionLifetimeMs;
    private final SecureRandom secureRandom = new SecureRandom();
    private final ConcurrentHashMap<String, RemoteSession> sessionsBySid = new ConcurrentHashMap<>();
    private final Set<String> revokedSids = Collections.newSetFromMap(new ConcurrentHashMap<>());
    private final ConcurrentHashMap<String, Long> activeChallenges = new ConcurrentHashMap<>();
    private final ConcurrentHashMap<String, AuthFailureState> failedAuthByIp = new ConcurrentHashMap<>();

    @Nullable
    private volatile KeyPair hostEcdhKeyPair;
    @Nullable
    private volatile byte[] hostPublicKeyBytes;
    @NonNull
    private volatile String hostPublicKeyB64 = "";
    @NonNull
    private volatile String hostFingerprint = "";

    @Nullable
    private volatile ServerSocket serverSocket;
    @Nullable
    private volatile ExecutorService workerPool;
    @Nullable
    private volatile ScheduledExecutorService reaperScheduler;
    @Nullable
    private volatile Listener listener;

    private volatile boolean running = false;
    private volatile String hostIp = "127.0.0.1";
    private volatile int boundPort = 0;
    private volatile boolean lanReachable = false;
    private volatile String pairingPin = "";
    private volatile String pairingToken = "";
    private volatile String sessionId = "";
    private volatile String hostDeviceName = "SYNTXRR Android Host";
    private volatile long createdAt = 0L;

    @NonNull
    private volatile String telemetryJsonString = defaultTelemetryJson().toString();
    @NonNull
    private volatile String pagesJsonString = "[]";
    @NonNull
    private volatile String buttonsJsonString = "[]";

    public StreamDeckLanServer() {
        this(REMOTE_SESSION_TIMEOUT_MS, DEFAULT_MAX_SESSION_LIFETIME_MS);
    }

    public StreamDeckLanServer(long idleTimeoutMs, long maxSessionLifetimeMs) {
        this.idleTimeoutMs = Math.max(250L, idleTimeoutMs);
        this.maxSessionLifetimeMs = Math.max(500L, maxSessionLifetimeMs);
    }

    @NonNull
    public synchronized JSONObject start(
            int preferredPort,
            @Nullable String deviceName,
            @Nullable String explicitHostIp,
            @NonNull Listener listener
    ) throws IOException {
        stop();

        this.listener = listener;
        this.hostDeviceName = (deviceName != null && !deviceName.trim().isEmpty())
                ? deviceName.trim()
                : "SYNTXRR Android Host";

        try {
            KeyPair kp = StreamDeckLanCrypto.generateP256KeyPair(secureRandom);
            byte[] pubBytes = StreamDeckLanCrypto.encodeP256PublicKey(kp.getPublic());
            this.hostEcdhKeyPair = kp;
            this.hostPublicKeyBytes = pubBytes;
            this.hostPublicKeyB64 = StreamDeckLanCrypto.base64UrlEncode(pubBytes);
            this.hostFingerprint = StreamDeckLanCrypto.computeHostFingerprint(pubBytes);
        } catch (Exception e) {
            throw new IOException("Gagal menginisialisasi kunci ECDH P-256 Stream Deck: " + e.getMessage(), e);
        }

        ServerSocket socket = openServerSocket(preferredPort);
        this.serverSocket = socket;
        this.boundPort = socket.getLocalPort();

        if (explicitHostIp != null && !explicitHostIp.trim().isEmpty()) {
            this.hostIp = explicitHostIp.trim();
            this.lanReachable = true;
        } else {
            String detected = resolveLocalLanIpv4Address();
            if (detected != null) {
                this.hostIp = detected;
                this.lanReachable = true;
            } else {
                this.hostIp = "127.0.0.1";
                this.lanReachable = false;
            }
        }

        this.pairingPin = String.valueOf(100000 + secureRandom.nextInt(900000));
        this.pairingToken = "tok_" + randomHex(12);
        this.sessionId = "ses_" + randomHex(8);
        this.createdAt = System.currentTimeMillis();
        this.running = true;

        this.workerPool = Executors.newCachedThreadPool();
        this.reaperScheduler = Executors.newSingleThreadScheduledExecutor();
        this.reaperScheduler.scheduleAtFixedRate(
                this::pruneExpiredSessions,
                5L,
                5L,
                TimeUnit.SECONDS
        );

        Thread acceptThread = new Thread(() -> runAcceptLoop(socket), "syntxrr-deck-lan-accept");
        acceptThread.setDaemon(true);
        acceptThread.start();

        return buildPairingInfoJson();
    }

    private ServerSocket openServerSocket(int preferredPort) throws IOException {
        InetAddress wildcard = InetAddress.getByName("0.0.0.0");
        if (preferredPort > 0) {
            try {
                return new ServerSocket(preferredPort, 32, wildcard);
            } catch (IOException ignored) {
                // Fall back to OS-assigned ephemeral port if preferred port is occupied.
            }
        }
        return new ServerSocket(0, 32, wildcard);
    }

    public synchronized void stop() {
        running = false;
        ServerSocket sock = this.serverSocket;
        this.serverSocket = null;
        if (sock != null) {
            try {
                sock.close();
            } catch (IOException ignored) {
            }
        }
        ScheduledExecutorService reaper = this.reaperScheduler;
        this.reaperScheduler = null;
        if (reaper != null) {
            reaper.shutdownNow();
        }
        ExecutorService pool = this.workerPool;
        this.workerPool = null;
        if (pool != null) {
            pool.shutdownNow();
        }
        boolean hadSessions = !sessionsBySid.isEmpty();
        sessionsBySid.clear();
        revokedSids.clear();
        activeChallenges.clear();
        failedAuthByIp.clear();
        hostEcdhKeyPair = null;
        hostPublicKeyBytes = null;
        hostPublicKeyB64 = "";
        hostFingerprint = "";
        boundPort = 0;
        pairingPin = "";
        pairingToken = "";
        if (hadSessions && listener != null) {
            listener.onRemoteDevicesChanged(new JSONArray());
        }
        this.listener = null;
    }

    public boolean isRunning() {
        return running;
    }

    public int getBoundPort() {
        return boundPort;
    }

    @NonNull
    public String getHostIp() {
        return hostIp;
    }

    @NonNull
    public String getHostFingerprint() {
        return hostFingerprint;
    }

    public void updateTelemetry(@Nullable JSONObject telemetry) {
        if (telemetry == null) return;
        telemetryJsonString = telemetry.toString();
    }

    public void setDeckCatalog(@Nullable JSONArray pages, @Nullable JSONArray buttons) {
        if (pages != null) {
            pagesJsonString = pages.toString();
        }
        if (buttons != null) {
            buttonsJsonString = buttons.toString();
        }
    }

    @NonNull
    public JSONObject buildPairingInfoJson() {
        JSONObject info = new JSONObject();
        try {
            info.put("hostIp", hostIp);
            info.put("port", boundPort);
            info.put("pairingPin", pairingPin);
            info.put("pairingToken", pairingToken);
            info.put("sessionId", sessionId);
            info.put("hostDeviceName", hostDeviceName);
            info.put("createdAt", createdAt);
            info.put("lanReachable", lanReachable);
            info.put("transportMode", "native_android_lan");
            info.put("hostFingerprint", hostFingerprint);
            info.put("securityProtocol", StreamDeckLanCrypto.PROTOCOL_VERSION);
            info.put("encryptionActive", !hostFingerprint.isEmpty());
            if (boundPort > 0) {
                String baseUrl = "http://" + hostIp + ":" + boundPort;
                if (!hostFingerprint.isEmpty()) {
                    info.put("url", baseUrl + "/?fp=" + hostFingerprint);
                } else {
                    info.put("url", baseUrl);
                }
            }
        } catch (JSONException ignored) {
        }
        return info;
    }

    @NonNull
    public JSONArray getConnectedDevicesJson() {
        long now = System.currentTimeMillis();
        JSONArray arr = new JSONArray();
        for (RemoteSession s : sessionsBySid.values()) {
            if (!revokedSids.contains(s.sid) && !isSessionExpired(s, now)) {
                arr.put(s.toJson());
            }
        }
        return arr;
    }

    public boolean revokeDevice(@Nullable String deviceId) {
        if (deviceId == null || deviceId.trim().isEmpty()) return false;
        String target = deviceId.trim();
        boolean removedAny = false;
        Iterator<Map.Entry<String, RemoteSession>> it = sessionsBySid.entrySet().iterator();
        while (it.hasNext()) {
            Map.Entry<String, RemoteSession> entry = it.next();
            if (target.equals(entry.getValue().deviceId)) {
                revokedSids.add(entry.getKey());
                it.remove();
                removedAny = true;
            }
        }
        if (removedAny) {
            notifyDevicesChanged();
        }
        return removedAny;
    }

    private boolean isSessionExpired(@NonNull RemoteSession s, long now) {
        return (now - s.lastPing > idleTimeoutMs) || (now > s.expiresAt);
    }

    private void pruneExpiredSessions() {
        if (!running) return;
        long now = System.currentTimeMillis();
        boolean changed = false;
        Iterator<Map.Entry<String, RemoteSession>> it = sessionsBySid.entrySet().iterator();
        while (it.hasNext()) {
            Map.Entry<String, RemoteSession> entry = it.next();
            if (isSessionExpired(entry.getValue(), now)) {
                revokedSids.add(entry.getKey());
                it.remove();
                changed = true;
            }
        }
        Iterator<Map.Entry<String, Long>> chalIt = activeChallenges.entrySet().iterator();
        while (chalIt.hasNext()) {
            if (now - chalIt.next().getValue() > CHALLENGE_TTL_MS) {
                chalIt.remove();
            }
        }
        if (changed) {
            notifyDevicesChanged();
        }
    }

    private void notifyDevicesChanged() {
        Listener currentListener = this.listener;
        if (currentListener != null) {
            currentListener.onRemoteDevicesChanged(getConnectedDevicesJson());
        }
    }

    private void runAcceptLoop(@NonNull ServerSocket socket) {
        while (running && !socket.isClosed()) {
            try {
                Socket client = socket.accept();
                ExecutorService pool = this.workerPool;
                if (pool != null && !pool.isShutdown()) {
                    pool.execute(() -> handleClient(client));
                } else {
                    closeQuietly(client);
                }
            } catch (IOException e) {
                if (!running || socket.isClosed()) {
                    break;
                }
            }
        }
    }

    private void handleClient(@NonNull Socket socket) {
        String clientIp = socket.getInetAddress() != null
                ? socket.getInetAddress().getHostAddress()
                : "unknown";
        try {
            socket.setSoTimeout(10_000);
            BufferedInputStream in = new BufferedInputStream(socket.getInputStream());
            OutputStream out = socket.getOutputStream();

            ParsedHttpRequest req = readHttpRequest(in);
            if (req == null) {
                writeResponse(out, 400, "application/json; charset=utf-8",
                        errorJson("Permintaan HTTP tidak valid."), null);
                return;
            }

            String originHeader = req.headers.get("origin");
            String allowedCorsOrigin = isSafeLanOrigin(originHeader) ? originHeader : null;

            if ("OPTIONS".equalsIgnoreCase(req.method)) {
                writeOptionsResponse(out, allowedCorsOrigin);
                return;
            }

            String cleanPath = stripQuery(req.path);
            if ("GET".equalsIgnoreCase(req.method) && ("/".equals(cleanPath) || "/index.html".equals(cleanPath))) {
                writeResponse(out, 200, "text/html; charset=utf-8", buildRemoteWebHtml(), null);
                return;
            }

            if ("GET".equalsIgnoreCase(req.method) && "/api/deck/status".equals(cleanPath)) {
                String challengeNonce = issueChallengeNonce();
                JSONObject status = new JSONObject();
                status.put("protocol", StreamDeckLanCrypto.PROTOCOL_VERSION);
                status.put("hostDeviceName", hostDeviceName);
                status.put("sessionId", sessionId);
                status.put("requiresAuth", true);
                status.put("port", boundPort);
                status.put("hostPublicKey", hostPublicKeyB64);
                status.put("hostFingerprint", hostFingerprint);
                status.put("challengeNonce", challengeNonce);
                writeResponse(out, 200, "application/json; charset=utf-8",
                        status.toString(), allowedCorsOrigin);
                return;
            }

            if ("POST".equalsIgnoreCase(req.method) && "/api/deck/pair".equals(cleanPath)) {
                handlePairRequest(req, clientIp, out, allowedCorsOrigin);
                return;
            }

            if ("GET".equalsIgnoreCase(req.method) && "/api/deck/telemetry".equals(cleanPath)) {
                writeResponse(out, 426, "application/json; charset=utf-8",
                        errorJson("Permintaan cleartext ditolak. Gunakan POST terenkripsi SYNTXRR-LAN-E2EE-v1."),
                        allowedCorsOrigin);
                return;
            }

            if (!"POST".equalsIgnoreCase(req.method)) {
                writeResponse(out, 404, "application/json; charset=utf-8",
                        errorJson("Endpoint tidak ditemukan."), allowedCorsOrigin);
                return;
            }

            if (!"/api/deck/telemetry".equals(cleanPath)
                    && !"/api/deck/command".equals(cleanPath)
                    && !"/api/deck/disconnect".equals(cleanPath)) {
                writeResponse(out, 404, "application/json; charset=utf-8",
                        errorJson("Endpoint tidak ditemukan."), allowedCorsOrigin);
                return;
            }

            handleEncryptedSessionEndpoint(cleanPath, req, out, allowedCorsOrigin);
        } catch (Exception e) {
            try {
                writeResponse(socket.getOutputStream(), 500, "application/json; charset=utf-8",
                        errorJson("Kesalahan internal server LAN Stream Deck."), null);
            } catch (IOException ignored) {
            }
        } finally {
            closeQuietly(socket);
        }
    }

    @NonNull
    private String issueChallengeNonce() {
        long now = System.currentTimeMillis();
        if (activeChallenges.size() >= MAX_ACTIVE_CHALLENGES) {
            Iterator<Map.Entry<String, Long>> it = activeChallenges.entrySet().iterator();
            int removed = 0;
            while (it.hasNext() && removed < 16) {
                Map.Entry<String, Long> e = it.next();
                if (now - e.getValue() > CHALLENGE_TTL_MS || activeChallenges.size() >= MAX_ACTIVE_CHALLENGES) {
                    it.remove();
                    removed++;
                }
            }
        }
        byte[] nonce = new byte[16];
        secureRandom.nextBytes(nonce);
        String encoded = StreamDeckLanCrypto.base64UrlEncode(nonce);
        activeChallenges.put(encoded, now);
        return encoded;
    }

    private void handlePairRequest(
            @NonNull ParsedHttpRequest req,
            @NonNull String clientIp,
            @NonNull OutputStream out,
            @Nullable String allowedCorsOrigin
    ) throws IOException, JSONException {
        long now = System.currentTimeMillis();
        if (isRateLimited(clientIp, now)) {
            writeResponse(out, 429, "application/json; charset=utf-8",
                    errorJson("Terlalu banyak percobaan PIN salah. Tunggu 30 detik lalu coba lagi."),
                    allowedCorsOrigin);
            return;
        }

        JSONObject body;
        try {
            body = req.body.trim().isEmpty() ? new JSONObject() : new JSONObject(req.body);
        } catch (JSONException e) {
            writeResponse(out, 400, "application/json; charset=utf-8",
                    errorJson("Format JSON pairing tidak valid."), allowedCorsOrigin);
            return;
        }

        // Reject plaintext legacy pairing requests unconditionally
        if (body.optInt("v", 0) != 1
                || !body.has("challengeNonce")
                || !body.has("clientPublicKey")
                || !body.has("iv")
                || !body.has("ct")
                || !body.has("tag")) {
            writeResponse(out, 426, "application/json; charset=utf-8",
                    errorJson("Pairing cleartext ditolak. Gunakan protokol terenkripsi SYNTXRR-LAN-E2EE-v1."),
                    allowedCorsOrigin);
            return;
        }

        String challengeB64 = body.optString("challengeNonce", "").trim();
        String clientPubB64 = body.optString("clientPublicKey", "").trim();
        long envTs = body.optLong("ts", -1L);
        Long challengeIssuedAt = activeChallenges.remove(challengeB64);

        if (challengeIssuedAt == null || now - challengeIssuedAt > CHALLENGE_TTL_MS) {
            writeResponse(out, 401, "application/json; charset=utf-8",
                    errorJson("Challenge handshake sudah digunakan atau kedaluwarsa."),
                    allowedCorsOrigin);
            return;
        }

        if (Math.abs(now - envTs) > StreamDeckLanCrypto.REPLAY_WINDOW_MS) {
            writeResponse(out, 401, "application/json; charset=utf-8",
                    errorJson("Timestamp pairing berada di luar batas keamanan."),
                    allowedCorsOrigin);
            return;
        }

        KeyPair hostKp = this.hostEcdhKeyPair;
        byte[] hostPubBytes = this.hostPublicKeyBytes;
        if (hostKp == null || hostPubBytes == null) {
            writeResponse(out, 503, "application/json; charset=utf-8",
                    errorJson("Kunci sesi Host belum siap."), allowedCorsOrigin);
            return;
        }

        byte[] sharedSecret;
        byte[] clientPubBytes;
        byte[] challengeBytes;
        byte[] pairSalt;
        try {
            challengeBytes = StreamDeckLanCrypto.base64UrlDecode(challengeB64);
            clientPubBytes = StreamDeckLanCrypto.base64UrlDecode(clientPubB64);
            PublicKey clientPubKey = StreamDeckLanCrypto.decodeP256PublicKey(clientPubBytes);
            sharedSecret = StreamDeckLanCrypto.computeEcdhSharedSecret(hostKp.getPrivate(), clientPubKey);
            pairSalt = StreamDeckLanCrypto.buildPairingSalt(
                    sessionId, challengeBytes, clientPubBytes, hostPubBytes
            );
        } catch (Exception e) {
            writeResponse(out, 400, "application/json; charset=utf-8",
                    errorJson("Kunci ECDH klien tidak valid."), allowedCorsOrigin);
            return;
        }

        String reqAad = "POST|/api/deck/pair|" + challengeB64 + "|" + clientPubB64;
        StreamDeckLanCrypto.DerivedAeadKeys matchedPairKeys = null;
        JSONObject inner = null;
        for (String candidate : new String[]{pairingPin, pairingToken}) {
            if (candidate == null || candidate.isEmpty()) continue;
            try {
                StreamDeckLanCrypto.DerivedAeadKeys candidateKeys =
                        StreamDeckLanCrypto.derivePairingKeys(sharedSecret, candidate, pairSalt);
                inner = StreamDeckLanCrypto.openAeadJson(candidateKeys, body, reqAad);
                matchedPairKeys = candidateKeys;
                break;
            } catch (Exception ignored) {
            }
        }

        if (matchedPairKeys == null || inner == null) {
            recordFailedAuthAttempt(clientIp, now);
            writeResponse(out, 401, "application/json; charset=utf-8",
                    errorJson("PIN atau Token Pairing salah."), allowedCorsOrigin);
            return;
        }

        if (inner.optLong("ts", -1L) != envTs) {
            writeResponse(out, 401, "application/json; charset=utf-8",
                    errorJson("Timestamp pairing tidak konsisten."), allowedCorsOrigin);
            return;
        }

        failedAuthByIp.remove(clientIp);

        String requestedDeviceId = sanitizeShortText(inner.optString("deviceId", ""), 64);
        String deviceId = requestedDeviceId.isEmpty() ? "remote_" + randomHex(6) : requestedDeviceId;
        String requestedDeviceName = sanitizeShortText(inner.optString("deviceName", ""), 48);
        String deviceName = requestedDeviceName.isEmpty() ? "Remote LAN (" + clientIp + ")" : requestedDeviceName;

        String sid = "sid_" + randomHex(12);
        String sessionToken = "sd_" + randomHex(16);
        long expiresAt = now + maxSessionLifetimeMs;

        try {
            StreamDeckLanCrypto.DerivedAeadKeys sessionKeys =
                    StreamDeckLanCrypto.deriveSessionKeys(sharedSecret, sid, sessionToken);
            RemoteSession session = new RemoteSession(
                    sid, deviceId, deviceName, sessionToken, clientIp, now, expiresAt, sessionKeys
            );
            sessionsBySid.put(sid, session);
            notifyDevicesChanged();

            JSONObject plainResp = new JSONObject();
            plainResp.put("success", true);
            plainResp.put("deviceId", deviceId);
            plainResp.put("deviceName", deviceName);
            plainResp.put("sid", sid);
            plainResp.put("sessionToken", sessionToken);
            plainResp.put("sessionId", sessionId);
            plainResp.put("sessionExpiresAt", expiresAt);
            plainResp.put("hostDeviceName", hostDeviceName);
            plainResp.put("hostFingerprint", hostFingerprint);
            plainResp.put("securityProtocol", StreamDeckLanCrypto.PROTOCOL_VERSION);
            plainResp.put("telemetry", new JSONObject(telemetryJsonString));
            plainResp.put("pages", new JSONArray(pagesJsonString));
            plainResp.put("buttons", new JSONArray(buttonsJsonString));

            String respAad = "RESP|/api/deck/pair|" + challengeB64 + "|" + clientPubB64;
            JSONObject sealedResp = StreamDeckLanCrypto.sealAeadJson(
                    matchedPairKeys, sid, 1L, System.currentTimeMillis(), respAad, plainResp, secureRandom
            );
            writeResponse(out, 200, "application/json; charset=utf-8",
                    sealedResp.toString(), allowedCorsOrigin);
        } catch (Exception e) {
            sessionsBySid.remove(sid);
            writeResponse(out, 500, "application/json; charset=utf-8",
                    errorJson("Gagal membuat sesi terenkripsi Stream Deck."), allowedCorsOrigin);
        }
    }

    private void handleEncryptedSessionEndpoint(
            @NonNull String cleanPath,
            @NonNull ParsedHttpRequest req,
            @NonNull OutputStream out,
            @Nullable String allowedCorsOrigin
    ) throws IOException, JSONException {
        JSONObject envelope;
        try {
            envelope = new JSONObject(req.body);
        } catch (JSONException e) {
            writeResponse(out, 400, "application/json; charset=utf-8",
                    errorJson("Payload terenkripsi JSON tidak valid."), allowedCorsOrigin);
            return;
        }

        if (envelope.optInt("v", 0) != 1 || !envelope.has("sid") || !envelope.has("ct") || !envelope.has("tag")) {
            writeResponse(out, 401, "application/json; charset=utf-8",
                    errorJson("Sesi tidak terenkripsi atau tidak sah."), allowedCorsOrigin);
            return;
        }

        String sid = envelope.optString("sid", "").trim();
        long seq = envelope.optLong("seq", -1L);
        long ts = envelope.optLong("ts", -1L);
        String iv = envelope.optString("iv", "").trim();

        if (sid.isEmpty() || revokedSids.contains(sid)) {
            writeResponse(out, 401, "application/json; charset=utf-8",
                    errorJson("Sesi remote telah dicabut oleh Host."), allowedCorsOrigin);
            return;
        }

        RemoteSession session = sessionsBySid.get(sid);
        if (session == null) {
            writeResponse(out, 401, "application/json; charset=utf-8",
                    errorJson("Sesi tidak ditemukan atau sudah kedaluwarsa. Lakukan pairing ulang."),
                    allowedCorsOrigin);
            return;
        }

        long now = System.currentTimeMillis();
        JSONObject inner;
        int httpStatus = 200;
        JSONObject plainResp;

        synchronized (session) {
            if (revokedSids.contains(sid) || isSessionExpired(session, now)) {
                revokedSids.add(sid);
                sessionsBySid.remove(sid);
                notifyDevicesChanged();
                writeResponse(out, 401, "application/json; charset=utf-8",
                        errorJson("Sesi remote telah berakhir atau kedaluwarsa. Lakukan pairing ulang."),
                        allowedCorsOrigin);
                return;
            }

            if (Math.abs(now - ts) > StreamDeckLanCrypto.REPLAY_WINDOW_MS) {
                writeResponse(out, 409, "application/json; charset=utf-8",
                        errorJson("Timestamp pesan di luar jendela replay 30 detik."),
                        allowedCorsOrigin);
                return;
            }

            String reqAad = "REQ|" + cleanPath + "|" + sid + "|" + seq + "|" + ts;
            try {
                inner = StreamDeckLanCrypto.openAeadJson(session.sessionKeys, envelope, reqAad);
            } catch (Exception e) {
                writeResponse(out, 401, "application/json; charset=utf-8",
                        errorJson("Verifikasi autentikasi & integritas pesan gagal."),
                        allowedCorsOrigin);
                return;
            }

            String innerToken = inner.optString("token", "");
            if (!constantTimeEquals(innerToken, session.sessionToken)
                    || inner.optLong("seq", -1L) != seq
                    || inner.optLong("ts", -1L) != ts) {
                writeResponse(out, 401, "application/json; charset=utf-8",
                        errorJson("Token sesi atau metadata urutan tidak cocok."),
                        allowedCorsOrigin);
                return;
            }

            if (!session.trackIvAndSeq(seq, iv)) {
                writeResponse(out, 409, "application/json; charset=utf-8",
                        errorJson("Deteksi replay paket LAN (urutan seq atau IV pernah digunakan)."),
                        allowedCorsOrigin);
                return;
            }

            session.lastPing = now;

            if ("/api/deck/telemetry".equals(cleanPath)) {
                plainResp = new JSONObject();
                plainResp.put("success", true);
                plainResp.put("serverTime", now);
                plainResp.put("sessionExpiresAt", session.expiresAt);
                plainResp.put("telemetry", new JSONObject(telemetryJsonString));
                plainResp.put("pages", new JSONArray(pagesJsonString));
                plainResp.put("buttons", new JSONArray(buttonsJsonString));
            } else if ("/api/deck/disconnect".equals(cleanPath)) {
                revokedSids.add(sid);
                sessionsBySid.remove(sid);
                notifyDevicesChanged();
                plainResp = new JSONObject();
                plainResp.put("success", true);
            } else {
                // /api/deck/command
                String command = inner.optString("command", "").trim();
                String messageId = inner.optString("messageId", "").trim();
                if (messageId.isEmpty() || !session.trackMessageId(messageId)) {
                    writeResponse(out, 409, "application/json; charset=utf-8",
                            errorJson("ID perintah kosong atau pernah diproses (replay protection)."),
                            allowedCorsOrigin);
                    return;
                }

                if (!HOST_COMMAND_ALLOWLIST.contains(command)) {
                    httpStatus = 403;
                    plainResp = new JSONObject();
                    plainResp.put("messageId", messageId);
                    plainResp.put("status", "REJECTED");
                    plainResp.put("timestamp", System.currentTimeMillis());
                    plainResp.put("error", "Perintah '" + command + "' tidak diizinkan melalui remote LAN.");
                    plainResp.put("hostTelemetry", new JSONObject(telemetryJsonString));
                } else {
                    inner.put("senderDeviceId", session.deviceId);
                    inner.put("sessionId", sessionId);

                    Listener currentListener = this.listener;
                    if (currentListener == null) {
                        httpStatus = 503;
                        plainResp = new JSONObject();
                        plainResp.put("messageId", messageId);
                        plainResp.put("status", "FAILED");
                        plainResp.put("timestamp", System.currentTimeMillis());
                        plainResp.put("error", "Host Stream Deck tidak aktif.");
                    } else {
                        try {
                            plainResp = currentListener.onCommand(inner);
                            if (!plainResp.has("hostTelemetry")) {
                                plainResp.put("hostTelemetry", new JSONObject(telemetryJsonString));
                            }
                        } catch (Exception e) {
                            plainResp = new JSONObject();
                            plainResp.put("messageId", messageId);
                            plainResp.put("status", "FAILED");
                            plainResp.put("timestamp", System.currentTimeMillis());
                            plainResp.put("error", e.getMessage() != null ? e.getMessage() : "Gagal menjalankan perintah di host.");
                            plainResp.put("hostTelemetry", new JSONObject(telemetryJsonString));
                        }
                    }
                }
            }

            try {
                long respSeq = ++session.lastOutboundSeq;
                long respTs = System.currentTimeMillis();
                String respAad = "RESP|" + cleanPath + "|" + sid + "|" + respSeq + "|" + respTs;
                JSONObject sealed = StreamDeckLanCrypto.sealAeadJson(
                        session.sessionKeys, sid, respSeq, respTs, respAad, plainResp, secureRandom
                );
                writeResponse(out, httpStatus, "application/json; charset=utf-8",
                        sealed.toString(), allowedCorsOrigin);
            } catch (Exception e) {
                writeResponse(out, 500, "application/json; charset=utf-8",
                        errorJson("Gagal mengenkripsi respon LAN Host."), allowedCorsOrigin);
            }
        }
    }

    private boolean isRateLimited(@NonNull String ip, long now) {
        AuthFailureState state = failedAuthByIp.get(ip);
        if (state == null) return false;
        synchronized (state) {
            if (state.lockedUntilMs > now) return true;
            if (now - state.firstAttemptMs > AUTH_WINDOW_MS) {
                state.attempts = 0;
                state.firstAttemptMs = now;
                state.lockedUntilMs = 0;
            }
            return false;
        }
    }

    private void recordFailedAuthAttempt(@NonNull String ip, long now) {
        AuthFailureState state = failedAuthByIp.computeIfAbsent(ip, k -> new AuthFailureState());
        synchronized (state) {
            if (state.firstAttemptMs == 0L || now - state.firstAttemptMs > AUTH_WINDOW_MS) {
                state.attempts = 1;
                state.firstAttemptMs = now;
                state.lockedUntilMs = 0L;
            } else {
                state.attempts += 1;
                if (state.attempts >= MAX_FAILED_AUTH_ATTEMPTS) {
                    state.lockedUntilMs = now + AUTH_LOCKOUT_MS;
                }
            }
        }
    }

    private static boolean constantTimeEquals(@NonNull String a, @NonNull String b) {
        if (a.isEmpty() || b.isEmpty()) return false;
        return MessageDigest.isEqual(
                a.getBytes(StandardCharsets.UTF_8),
                b.getBytes(StandardCharsets.UTF_8)
        );
    }

    @NonNull
    private String randomHex(int byteCount) {
        byte[] bytes = new byte[byteCount];
        secureRandom.nextBytes(bytes);
        StringBuilder sb = new StringBuilder(byteCount * 2);
        for (byte b : bytes) {
            sb.append(String.format(Locale.US, "%02x", b));
        }
        return sb.toString();
    }

    @NonNull
    private static String sanitizeShortText(@Nullable String raw, int maxLen) {
        if (raw == null) return "";
        String cleaned = raw.replaceAll("[\\r\\n\\t]", " ").trim();
        return cleaned.length() > maxLen ? cleaned.substring(0, maxLen) : cleaned;
    }

    @NonNull
    private static String stripQuery(@NonNull String path) {
        int q = path.indexOf('?');
        return q >= 0 ? path.substring(0, q) : path;
    }

    @Nullable
    private static JSONObject parseJsonSafely(@Nullable String text) {
        if (text == null || text.trim().isEmpty()) return null;
        try {
            return new JSONObject(text);
        } catch (JSONException ignored) {
            return null;
        }
    }

    private static boolean isSafeLanOrigin(@Nullable String origin) {
        if (origin == null || origin.trim().isEmpty()) return false;
        String lower = origin.trim().toLowerCase(Locale.US);
        if (!lower.startsWith("http://") && !lower.startsWith("https://")) return false;
        try {
            String hostPart = lower.replaceFirst("^https?://", "");
            int slashIdx = hostPart.indexOf('/');
            if (slashIdx >= 0) hostPart = hostPart.substring(0, slashIdx);
            int colonIdx = hostPart.indexOf(':');
            if (colonIdx >= 0) hostPart = hostPart.substring(0, colonIdx);
            return isAllowedLanAddress(hostPart);
        } catch (Exception e) {
            return false;
        }
    }

    /**
     * Restricts outbound LAN client connections strictly to private/link-local/loopback IPv4
     * or localhost/.local hostnames so arbitrary external hosts cannot be targeted.
     */
    public static boolean isAllowedLanAddress(@Nullable String host) {
        if (host == null) return false;
        String clean = host.trim();
        if (clean.isEmpty() || clean.length() > 253) return false;
        if ("localhost".equalsIgnoreCase(clean)) return true;
        if ("169.254.169.254".equals(clean) || "0.0.0.0".equals(clean)) return false;

        boolean looksNumericIpv4 = clean.matches("^[0-9]{1,3}(\\.[0-9]{1,3}){3}$");
        boolean looksLocalMdns = clean.toLowerCase(Locale.US).endsWith(".local");
        if (!looksNumericIpv4 && !looksLocalMdns) {
            return false;
        }
        try {
            InetAddress addr = InetAddress.getByName(clean);
            if (!(addr instanceof Inet4Address)) {
                return false;
            }
            String resolvedIp = addr.getHostAddress();
            if ("169.254.169.254".equals(resolvedIp) || "0.0.0.0".equals(resolvedIp)) {
                return false;
            }
            return addr.isSiteLocalAddress() ||
                    addr.isLoopbackAddress() ||
                    addr.isLinkLocalAddress();
        } catch (Exception e) {
            return false;
        }
    }

    /**
     * Raw TCP HTTP/1.1 transport helper restricted to private LAN hosts.
     * Used only for public handshake GET /api/deck/status and encrypted SYNTXRR-LAN-E2EE-v1 envelopes
     * (never sends cleartext PINs, session tokens, or unencrypted payloads).
     */
    @NonNull
    public static HttpClientResponse sendRawLanHttpRequest(
            @NonNull String host,
            int port,
            @NonNull String method,
            @NonNull String path,
            @Nullable String ignoredLegacyHeaderToken,
            @Nullable String jsonBody
    ) throws IOException {
        if (!isAllowedLanAddress(host)) {
            throw new IOException("Alamat host harus berupa IP LAN lokal privat atau localhost.");
        }
        if (port <= 0 || port > 65535) {
            throw new IOException("Port host LAN tidak valid.");
        }

        byte[] bodyBytes = jsonBody != null
                ? jsonBody.getBytes(StandardCharsets.UTF_8)
                : new byte[0];

        try (Socket socket = new Socket()) {
            socket.connect(new InetSocketAddress(host.trim(), port), 3000);
            socket.setSoTimeout(4500);

            StringBuilder reqBuilder = new StringBuilder();
            reqBuilder.append(method.toUpperCase(Locale.US))
                    .append(" ")
                    .append(path)
                    .append(" HTTP/1.1\r\n")
                    .append("Host: ").append(host.trim()).append(":").append(port).append("\r\n")
                    .append("Connection: close\r\n");

            if (bodyBytes.length > 0) {
                reqBuilder.append("Content-Type: application/json; charset=utf-8\r\n")
                        .append("Content-Length: ").append(bodyBytes.length).append("\r\n");
            }
            reqBuilder.append("\r\n");

            OutputStream out = socket.getOutputStream();
            out.write(reqBuilder.toString().getBytes(StandardCharsets.US_ASCII));
            if (bodyBytes.length > 0) {
                out.write(bodyBytes);
            }
            out.flush();

            BufferedInputStream in = new BufferedInputStream(socket.getInputStream());
            byte[] headerBytes = readUntilHeaderEnd(in, MAX_REQUEST_HEADER_BYTES);
            String headerText = new String(headerBytes, StandardCharsets.US_ASCII);
            String[] lines = headerText.split("\r\n");
            int statusCode = 500;
            if (lines.length > 0) {
                String[] statusParts = lines[0].split(" ", 3);
                if (statusParts.length >= 2) {
                    statusCode = Integer.parseInt(statusParts[1].trim());
                }
            }

            int contentLength = -1;
            for (int i = 1; i < lines.length; i++) {
                int colon = lines[i].indexOf(':');
                if (colon > 0) {
                    String k = lines[i].substring(0, colon).trim().toLowerCase(Locale.US);
                    String v = lines[i].substring(colon + 1).trim();
                    if ("content-length".equals(k)) {
                        contentLength = Integer.parseInt(v);
                    }
                }
            }

            byte[] respBody;
            if (contentLength >= 0) {
                respBody = readFixedBytes(in, Math.min(contentLength, 512 * 1024));
            } else {
                respBody = readRemainingBytes(in, 512 * 1024);
            }
            return new HttpClientResponse(statusCode, new String(respBody, StandardCharsets.UTF_8));
        }
    }

    @Nullable
    public static String resolveLocalLanIpv4Address() {
        String bestCandidate = null;
        int bestScore = Integer.MIN_VALUE;
        try {
            Enumeration<NetworkInterface> ifaces = NetworkInterface.getNetworkInterfaces();
            if (ifaces == null) return null;
            while (ifaces.hasMoreElements()) {
                NetworkInterface iface = ifaces.nextElement();
                try {
                    if (!iface.isUp() || iface.isLoopback()) continue;
                } catch (Exception ignored) {
                    continue;
                }
                String name = iface.getName() != null ? iface.getName().toLowerCase(Locale.US) : "";
                int ifaceScore = 0;
                if (name.startsWith("wlan") || name.startsWith("wifi")) ifaceScore += 100;
                else if (name.startsWith("ap") || name.startsWith("swlan")) ifaceScore += 90;
                else if (name.startsWith("eth") || name.startsWith("en")) ifaceScore += 80;
                else if (name.startsWith("rmnet") || name.startsWith("ccmni") || name.startsWith("pdp")) ifaceScore -= 100;

                Enumeration<InetAddress> addrs = iface.getInetAddresses();
                while (addrs.hasMoreElements()) {
                    InetAddress addr = addrs.nextElement();
                    if (addr instanceof Inet4Address && !addr.isLoopbackAddress() && addr.isSiteLocalAddress()) {
                        if (ifaceScore > bestScore) {
                            bestScore = ifaceScore;
                            bestCandidate = addr.getHostAddress();
                        }
                    }
                }
            }
        } catch (Exception ignored) {
        }
        return bestCandidate;
    }

    @Nullable
    private static ParsedHttpRequest readHttpRequest(@NonNull InputStream in) throws IOException {
        byte[] headerBytes = readUntilHeaderEnd(in, MAX_REQUEST_HEADER_BYTES);
        if (headerBytes.length == 0) return null;

        String headerText = new String(headerBytes, StandardCharsets.US_ASCII);
        String[] lines = headerText.split("\r\n");
        if (lines.length == 0) return null;

        String[] requestLine = lines[0].split(" ");
        if (requestLine.length < 2) return null;
        String method = requestLine[0].trim();
        String path = requestLine[1].trim();

        Map<String, String> headers = new HashMap<>();
        int contentLength = 0;
        for (int i = 1; i < lines.length; i++) {
            int colon = lines[i].indexOf(':');
            if (colon <= 0) continue;
            String key = lines[i].substring(0, colon).trim().toLowerCase(Locale.US);
            String val = lines[i].substring(colon + 1).trim();
            headers.put(key, val);
            if ("content-length".equals(key)) {
                try {
                    contentLength = Math.max(0, Integer.parseInt(val));
                } catch (NumberFormatException ignored) {
                    return null;
                }
            }
        }

        if (contentLength > MAX_REQUEST_BODY_BYTES) {
            return null;
        }
        String body = contentLength > 0
                ? new String(readFixedBytes(in, contentLength), StandardCharsets.UTF_8)
                : "";
        return new ParsedHttpRequest(method, path, headers, body);
    }

    @NonNull
    private static byte[] readUntilHeaderEnd(@NonNull InputStream in, int maxBytes) throws IOException {
        ByteArrayOutputStream buf = new ByteArrayOutputStream();
        int matchState = 0;
        int b;
        while (buf.size() < maxBytes && (b = in.read()) != -1) {
            buf.write(b);
            if (matchState == 0 && b == '\r') matchState = 1;
            else if (matchState == 1 && b == '\n') matchState = 2;
            else if (matchState == 2 && b == '\r') matchState = 3;
            else if (matchState == 3 && b == '\n') break;
            else matchState = (b == '\r') ? 1 : 0;
        }
        return buf.toByteArray();
    }

    @NonNull
    private static byte[] readFixedBytes(@NonNull InputStream in, int length) throws IOException {
        byte[] data = new byte[length];
        int offset = 0;
        while (offset < length) {
            int read = in.read(data, offset, length - offset);
            if (read == -1) break;
            offset += read;
        }
        return offset == length ? data : Arrays.copyOf(data, offset);
    }

    @NonNull
    private static byte[] readRemainingBytes(@NonNull InputStream in, int maxBytes) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] chunk = new byte[4096];
        int read;
        while (out.size() < maxBytes && (read = in.read(chunk)) != -1) {
            int toWrite = Math.min(read, maxBytes - out.size());
            out.write(chunk, 0, toWrite);
        }
        return out.toByteArray();
    }

    private static void writeOptionsResponse(
            @NonNull OutputStream out,
            @Nullable String allowedOrigin
    ) throws IOException {
        StringBuilder sb = new StringBuilder();
        sb.append("HTTP/1.1 204 No Content\r\n");
        if (allowedOrigin != null) {
            sb.append("Access-Control-Allow-Origin: ").append(allowedOrigin).append("\r\n");
            sb.append("Access-Control-Allow-Methods: GET, POST, OPTIONS\r\n");
            sb.append("Access-Control-Allow-Headers: Content-Type\r\n");
        }
        sb.append("Connection: close\r\n\r\n");
        out.write(sb.toString().getBytes(StandardCharsets.US_ASCII));
        out.flush();
    }

    private static void writeResponse(
            @NonNull OutputStream out,
            int statusCode,
            @NonNull String contentType,
            @NonNull String body,
            @Nullable String allowedOrigin
    ) throws IOException {
        byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
        String reason = statusCode == 200 ? "OK"
                : statusCode == 400 ? "Bad Request"
                : statusCode == 401 ? "Unauthorized"
                : statusCode == 403 ? "Forbidden"
                : statusCode == 404 ? "Not Found"
                : statusCode == 409 ? "Conflict"
                : statusCode == 426 ? "Upgrade Required"
                : statusCode == 429 ? "Too Many Requests"
                : statusCode == 503 ? "Service Unavailable"
                : "Internal Server Error";

        StringBuilder sb = new StringBuilder();
        sb.append("HTTP/1.1 ").append(statusCode).append(" ").append(reason).append("\r\n");
        sb.append("Content-Type: ").append(contentType).append("\r\n");
        sb.append("Content-Length: ").append(bytes.length).append("\r\n");
        sb.append("Cache-Control: no-store\r\n");
        if (allowedOrigin != null) {
            sb.append("Access-Control-Allow-Origin: ").append(allowedOrigin).append("\r\n");
            sb.append("Access-Control-Allow-Headers: Content-Type\r\n");
        }
        sb.append("Connection: close\r\n\r\n");

        out.write(sb.toString().getBytes(StandardCharsets.US_ASCII));
        out.write(bytes);
        out.flush();
    }

    @NonNull
    private static String errorJson(@NonNull String message) {
        JSONObject obj = new JSONObject();
        try {
            obj.put("success", false);
            obj.put("error", message);
        } catch (JSONException ignored) {
        }
        return obj.toString();
    }

    @NonNull
    private static JSONObject defaultTelemetryJson() {
        JSONObject t = new JSONObject();
        try {
            t.put("isStreaming", false);
            t.put("streamDurationSec", 0);
            t.put("fps", 0);
            t.put("bitrateKbps", 0);
            t.put("activePresetName", "Belum dipilih");
            t.put("micMuted", false);
            t.put("audioMuted", false);
            t.put("musicIsPlaying", false);
            t.put("viewerCount", 0);
        } catch (JSONException ignored) {
        }
        return t;
    }

    private static void closeQuietly(@Nullable Socket socket) {
        if (socket != null) {
            try {
                socket.close();
            } catch (IOException ignored) {
            }
        }
    }

    /**
     * Browser remote UI implementing the exact same SYNTXRR-LAN-E2EE-v1 protocol
     * (P-256 ECDH + HKDF-SHA256 + AES-256-CTR + HMAC-SHA256) in pure offline JS
     * without requiring window.crypto.subtle on HTTP LAN origins, while honestly displaying
     * HTTP bootstrap vs encrypted API status.
     */
    @NonNull
    private String buildRemoteWebHtml() {
        return "<!doctype html><html lang='id'><head><meta charset='UTF-8'/>" +
                "<meta name='viewport' content='width=device-width,initial-scale=1,maximum-scale=1'/>" +
                "<title>SYNTXRR Remote Stream Deck</title><style>" +
                "*{box-sizing:border-box}body{margin:0;background:#0a0e16;color:#f3f4f6;font-family:system-ui,-apple-system,sans-serif;padding:14px}" +
                ".wrap{max-width:640px;margin:0 auto;display:flex;flex-direction:column;gap:12px}" +
                ".card{background:#121824;border:1px solid #263147;border-radius:14px;padding:14px}" +
                "h1{margin:0 0 4px;font-size:17px}.sub{font-size:12px;color:#94a3b8;line-height:1.4}" +
                ".row{display:flex;gap:8px;flex-wrap:wrap;align-items:center;justify-content:space-between}" +
                "input{width:100%;min-height:44px;border-radius:10px;border:1px solid #334155;background:#0b111d;color:#f8fafc;padding:0 12px;font-size:14px;margin-top:8px}" +
                "button{min-height:44px;border-radius:12px;border:1px solid #334155;background:#1e293b;color:#f8fafc;font-weight:700;font-size:13px;padding:10px 14px;cursor:pointer}" +
                "button.primary{background:#f2c230;color:#111827;border-color:#f2c230}" +
                "button.danger{background:#7f1d1d;color:#fecaca;border-color:#b91c1c}" +
                ".grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}" +
                ".key{min-height:84px;text-align:left;display:flex;flex-direction:column;justify-content:space-between;background:#1a2233}" +
                ".tabs{display:flex;gap:6px;overflow-x:auto}.tab{min-height:38px;padding:6px 12px;white-space:nowrap}" +
                ".tab.active{background:#f2c230;color:#111827;border-color:#f2c230}" +
                ".pill{font-size:11px;padding:4px 8px;border-radius:8px;background:#0f172a;border:1px solid #263147;font-family:monospace}" +
                ".warn{background:#2d1f07;border:1px solid #854d0e;color:#fde68a;font-size:11px;padding:8px 10px;border-radius:10px;margin-top:8px}" +
                ".err{color:#fca5a5;font-size:12px;margin-top:8px}" +
                "</style></head><body><div class='wrap'>" +
                "<div class='card'><div class='row'><div><h1>SYNTXRR Remote Deck</h1>" +
                "<div class='sub' id='hostLabel'>Host LAN · Memuat handshake...</div></div>" +
                "<span class='pill' id='connBadge'>BELUM PAIRING</span></div>" +
                "<div class='warn' id='secNotice'>Payload API dienkripsi E2EE (P-256 + AES-256-CTR + HMAC), namun halaman bootstrap ini dibuka via HTTP LAN. Cocokkan Fingerprint Host atau gunakan APK Remote untuk pin kunci penuh.</div></div>" +
                "<div class='card' id='authCard'><div class='sub'>Masukkan 6-digit PIN atau Token Pairing dari layar Host Android (tidak dikirim dalam teks polos).</div>" +
                "<div class='sub' id='fpLabel' style='margin-top:6px;font-family:monospace'>Fingerprint: memeriksa...</div>" +
                "<input id='pinInput' placeholder='PIN 6-digit atau tok_...' autocomplete='off'/>" +
                "<input id='nameInput' placeholder='Nama perangkat (mis. HP Remote)' value='Browser Remote'/>" +
                "<div style='margin-top:10px' class='row'><button class='primary' id='pairBtn'>Hubungkan LAN Terenkripsi</button></div>" +
                "<div class='err' id='authErr'></div></div>" +
                "<div id='deckArea' style='display:none' class='wrap'>" +
                "<div class='card row'><div class='sub' id='telemText'>Standby</div>" +
                "<button class='danger' id='discBtn'>Putus</button></div>" +
                "<div class='tabs' id='tabs'></div>" +
                "<div class='grid' id='keys'></div>" +
                "<div class='card sub' id='ackLog'>Siap mengirim perintah terenkripsi ke Host.</div>" +
                "</div></div><script>" +
                "var te=new TextEncoder(),td=new TextDecoder();" +
                "function el(id){return document.getElementById(id)}" +
                "function b64e(b){var s='';for(var i=0;i<b.length;i++)s+=String.fromCharCode(b[i]);return btoa(s).replace(/\\+/g,'-').replace(/\\//g,'_').replace(/=+$/,'')}" +
                "function b64d(s){s=s.replace(/-/g,'+').replace(/_/g,'/');while(s.length%4)s+='=';var b=atob(s),u=new Uint8Array(b.length);for(var i=0;i<b.length;i++)u[i]=b.charCodeAt(i);return u}" +
                "function cat(){var n=0;for(var i=0;i<arguments.length;i++)n+=arguments[i].length;var u=new Uint8Array(n),o=0;for(var i=0;i<arguments.length;i++){u.set(arguments[i],o);o+=arguments[i].length}return u}" +
                "function cteq(a,b){if(a.length!==b.length)return false;var d=0;for(var i=0;i<a.length;i++)d|=a[i]^b[i];return d===0}" +
                "var SK=new Uint32Array([0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2]);" +
                "function sha256(d){var bl=d.length*8,pl=Math.ceil((d.length+9)/64)*64,b=new Uint8Array(pl);b.set(d);b[d.length]=0x80;var v=new DataView(b.buffer);v.setUint32(pl-8,Math.floor(bl/0x100000000),false);v.setUint32(pl-4,bl>>>0,false);" +
                "var h0=0x6a09e667,h1=0xbb67ae85,h2=0x3c6ef372,h3=0xa54ff53a,h4=0x510e527f,h5=0x9b05688c,h6=0x1f83d9ab,h7=0x5be0cd19,w=new Uint32Array(64);" +
                "for(var o=0;o<pl;o+=64){for(var i=0;i<16;i++)w[i]=v.getUint32(o+i*4,false);" +
                "for(var i=16;i<64;i++){var s0=((w[i-15]>>>7)|(w[i-15]<<25))^((w[i-15]>>>18)|(w[i-15]<<14))^(w[i-15]>>>3);var s1=((w[i-2]>>>17)|(w[i-2]<<15))^((w[i-2]>>>19)|(w[i-2]<<13))^(w[i-2]>>>10);w[i]=(w[i-16]+s0+w[i-7]+s1)>>>0}" +
                "var a=h0,x=h1,c=h2,q=h3,e=h4,f=h5,g=h6,h=h7;for(var i=0;i<64;i++){var S1=((e>>>6)|(e<<26))^((e>>>11)|(e<<21))^((e>>>25)|(e<<7));var ch=(e&f)^(~e&g);var t1=(h+S1+ch+SK[i]+w[i])>>>0;var S0=((a>>>2)|(a<<30))^((a>>>13)|(a<<19))^((a>>>22)|(a<<10));var mj=(a&x)^(a&c)^(x&c);var t2=(S0+mj)>>>0;h=g;g=f;f=e;e=(q+t1)>>>0;q=c;c=x;x=a;a=(t1+t2)>>>0}" +
                "h0=(h0+a)>>>0;h1=(h1+x)>>>0;h2=(h2+c)>>>0;h3=(h3+q)>>>0;h4=(h4+e)>>>0;h5=(h5+f)>>>0;h6=(h6+g)>>>0;h7=(h7+h)>>>0}" +
                "var u=new Uint8Array(32),uv=new DataView(u.buffer);uv.setUint32(0,h0,false);uv.setUint32(4,h1,false);uv.setUint32(8,h2,false);uv.setUint32(12,h3,false);uv.setUint32(16,h4,false);uv.setUint32(20,h5,false);uv.setUint32(24,h6,false);uv.setUint32(28,h7,false);return u}" +
                "function hmac(k,d){var bk=new Uint8Array(64);if(k.length>64)bk.set(sha256(k));else bk.set(k);var ip=new Uint8Array(64+d.length),op=new Uint8Array(96);for(var i=0;i<64;i++){ip[i]=bk[i]^0x36;op[i]=bk[i]^0x5c}ip.set(d,64);op.set(sha256(ip),64);return sha256(op)}" +
                "function hkdf(s,ikm,info,l){var prk=hmac(s.length?s:new Uint8Array(32),ikm),bl=[],pv=new Uint8Array(0),t=0,c=1;while(t<l){pv=hmac(prk,cat(pv,info,new Uint8Array([c++])));bl.push(pv);t+=pv.length}return cat.apply(null,bl).slice(0,l)}" +
                "var AS=new Uint8Array([0x63,0x7c,0x77,0x7b,0xf2,0x6b,0x6f,0xc5,0x30,0x01,0x67,0x2b,0xfe,0xd7,0xab,0x76,0xca,0x82,0xc9,0x7d,0xfa,0x59,0x47,0xf0,0xad,0xd4,0xa2,0xaf,0x9c,0xa4,0x72,0xc0,0xb7,0xfd,0x93,0x26,0x36,0x3f,0xf7,0xcc,0x34,0xa5,0xe5,0xf1,0x71,0xd8,0x31,0x15,0x04,0xc7,0x23,0xc3,0x18,0x96,0x05,0x9a,0x07,0x12,0x80,0xe2,0xeb,0x27,0xb2,0x75,0x09,0x83,0x2c,0x1a,0x1b,0x6e,0x5a,0xa0,0x52,0x3b,0xd6,0xb3,0x29,0xe3,0x2f,0x84,0x53,0xd1,0x00,0xed,0x20,0xfc,0xb1,0x5b,0x6a,0xcb,0xbe,0x39,0x4a,0x4c,0x58,0xcf,0xd0,0xef,0xaa,0xfb,0x43,0x4d,0x33,0x85,0x45,0xf9,0x02,0x7f,0x50,0x3c,0x9f,0xa8,0x51,0xa3,0x40,0x8f,0x92,0x9d,0x38,0xf5,0xbc,0xb6,0xda,0x21,0x10,0xff,0xf3,0xd2,0xcd,0x0c,0x13,0xec,0x5f,0x97,0x44,0x17,0xc4,0xa7,0x7e,0x3d,0x64,0x5d,0x19,0x73,0x60,0x81,0x4f,0xdc,0x22,0x2a,0x90,0x88,0x46,0xee,0xb8,0x14,0xde,0x5e,0x0b,0xdb,0xe0,0x32,0x3a,0x0a,0x49,0x06,0x24,0x5c,0xc2,0xd3,0xac,0x62,0x91,0x95,0xe4,0x79,0xe7,0xc8,0x37,0x6d,0x8d,0xd5,0x4e,0xa9,0x6c,0x56,0xf4,0xea,0x65,0x7a,0xae,0x08,0xba,0x78,0x25,0x2e,0x1c,0xa6,0xb4,0xc6,0xe8,0xdd,0x74,0x1f,0x4b,0xbd,0x8b,0x8a,0x70,0x3e,0xb5,0x66,0x48,0x03,0xf6,0x0e,0x61,0x35,0x57,0xb9,0x86,0xc1,0x1d,0x9e,0xe1,0xf8,0x98,0x11,0x69,0xd9,0x8e,0x94,0x9b,0x1e,0x87,0xe9,0xce,0x55,0x28,0xdf,0x8c,0xa1,0x89,0x0d,0xbf,0xe6,0x42,0x68,0x41,0x99,0x2d,0x0f,0xb0,0x54,0xbb,0x16]);" +
                "var AR=new Uint8Array([1,2,4,8,16,32,64,128,27,54]);function xt(x){return((x<<1)^(x&128?27:0))&255}" +
                "function ak(k){var r=new Uint8Array(240);r.set(k);var g=32,i=0;while(g<240){var t0=r[g-4],t1=r[g-3],t2=r[g-2],t3=r[g-1];if(g%32===0){var n0=AS[t1]^AR[i++];t1=AS[t2];t2=AS[t3];t3=AS[t0];t0=n0}else if(g%32===16){t0=AS[t0];t1=AS[t1];t2=AS[t2];t3=AS[t3]}r[g]=r[g-32]^t0;r[g+1]=r[g-31]^t1;r[g+2]=r[g-30]^t2;r[g+3]=r[g-29]^t3;g+=4}return r}" +
                "function ab(rk,blk){var s=new Uint8Array(blk);for(var i=0;i<16;i++)s[i]^=rk[i];for(var rd=1;rd<=14;rd++){for(var i=0;i<16;i++)s[i]=AS[s[i]];var t=s[1];s[1]=s[5];s[5]=s[9];s[9]=s[13];s[13]=t;t=s[2];s[2]=s[10];s[10]=t;t=s[6];s[6]=s[14];s[14]=t;t=s[15];s[15]=s[11];s[11]=s[7];s[7]=s[3];s[3]=t;if(rd<14){for(var c=0;c<4;c++){var x=c*4,a0=s[x],a1=s[x+1],a2=s[x+2],a3=s[x+3],sm=a0^a1^a2^a3;s[x]^=sm^xt(a0^a1);s[x+1]^=sm^xt(a1^a2);s[x+2]^=sm^xt(a2^a3);s[x+3]^=sm^xt(a3^a0)}}var o=rd*16;for(var i=0;i<16;i++)s[i]^=rk[o+i]}return s}" +
                "function ctr(k,iv,inp){var rk=ak(k),cn=new Uint8Array(iv),out=new Uint8Array(inp.length);for(var o=0;o<inp.length;o+=16){var ks=ab(rk,cn),ln=Math.min(16,inp.length-o);for(var i=0;i<ln;i++)out[o+i]=inp[o+i]^ks[i];for(var j=15;j>=0;j--){cn[j]=(cn[j]+1)&255;if(cn[j]!==0)break}}return out}" +
                "var PP=0xffffffff00000001000000000000000000000000ffffffffffffffffffffffffn,PA=PP-3n,PB=0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn,PN=0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n,GX=0x6b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296n,GY=0x4fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5n;" +
                "function mp(a){var r=a%PP;return r>=0n?r:r+PP}" +
                "function inv(a){var t=0n,nt=1n,r=PP,nr=mp(a);while(nr!==0n){var q=r/nr,tt=nt;nt=t-q*nt;t=tt;var tr=nr;nr=r-q*nr;r=tr}return t<0n?t+PP:t}" +
                "function b2n(u){var h='0x';for(var i=0;i<u.length;i++)h+=u[i].toString(16).padStart(2,'0');return BigInt(h)}" +
                "function n2b(n){var h=n.toString(16).padStart(64,'0'),u=new Uint8Array(32);for(var i=0;i<32;i++)u[i]=parseInt(h.slice(i*2,i*2+2),16);return u}" +
                "function ecdbl(p){if(p.inf||p.y===0n)return{x:0n,y:0n,inf:true};var s=mp((3n*p.x*p.x+PA)*inv(2n*p.y)),rx=mp(s*s-2n*p.x),ry=mp(s*(p.x-rx)-p.y);return{x:rx,y:ry}}" +
                "function ecadd(p,q){if(p.inf)return q;if(q.inf)return p;if(p.x===q.x){return p.y===q.y?ecdbl(p):{x:0n,y:0n,inf:true}}var s=mp((q.y-p.y)*inv(q.x-p.x)),rx=mp(s*s-p.x-q.x),ry=mp(s*(p.x-rx)-p.y);return{x:rx,y:ry}}" +
                "function ecmul(k,p){var r0={x:0n,y:0n,inf:true},r1=p;for(var i=255;i>=0;i--){if(((k>>BigInt(i))&1n)===0n){r1=ecadd(r0,r1);r0=ecdbl(r0)}else{r0=ecadd(r0,r1);r1=ecdbl(r1)}}return r0}" +
                "function genKp(){var d=0n,pv;while(d<=0n||d>=PN){pv=new Uint8Array(32);crypto.getRandomValues(pv);d=b2n(pv)}var pt=ecmul(d,{x:GX,y:GY}),pb=new Uint8Array(65);pb[0]=4;pb.set(n2b(pt.x),1);pb.set(n2b(pt.y),33);return{priv:pv,pub:pb}}" +
                "function ecdh(priv,peer65){if(peer65.length!==65||peer65[0]!==4)throw new Error('Kunci host tidak valid');var px=b2n(peer65.slice(1,33)),py=b2n(peer65.slice(33,65));if(mp(py*py)!==mp(px*px*px+PA*px+PB))throw new Error('Titik ECDH tidak valid');return n2b(ecmul(b2n(priv),{x:px,y:py}).x)}" +
                "function macAead(mk,iv,aad,ct){var ab=te.encode(aad),al=new Uint8Array([(ab.length>>>24)&255,(ab.length>>>16)&255,(ab.length>>>8)&255,ab.length&255]);return hmac(mk,cat(te.encode('CTR-HMAC-V1|'),iv,al,ab,ct))}" +
                "function seal(ks,sid,seq,ts,aad,obj){var iv=new Uint8Array(16);crypto.getRandomValues(iv);var ct=ctr(ks.enc,iv,te.encode(JSON.stringify(obj)));var tg=macAead(ks.mac,iv,aad,ct);return{v:1,sid:sid,seq:seq,ts:ts,iv:b64e(iv),ct:b64e(ct),tag:b64e(tg)}}" +
                "function open(ks,env,aad){var iv=b64d(env.iv),ct=b64d(env.ct),tg=b64d(env.tag),ex=macAead(ks.mac,iv,aad,ct);if(!cteq(tg,ex))throw new Error('Verifikasi MAC gagal');return JSON.parse(td.decode(ctr(ks.enc,iv,ct)))}" +
                "var S={sid:'',token:'',keys:null,seq:0,sSeq:0,deviceId:'',pages:[],buttons:[],pageId:'',telem:{},timer:null,fp:''};" +
                "var expFp=new URLSearchParams(location.search).get('fp')||'';" +
                "function refreshStatus(){fetch('/api/deck/status').then(function(r){return r.json()}).then(function(st){" +
                "el('hostLabel').textContent=(st.hostDeviceName||'Host LAN')+' · E2EE Ready';S.fp=st.hostFingerprint||'';" +
                "el('fpLabel').textContent='Fingerprint Host: FPR:'+S.fp.slice(0,12)+(expFp?(expFp===S.fp?' (Cocok QR)':' (PERINGATAN: TIDAK COCOK QR!)'):'');}).catch(function(){})}" +
                "refreshStatus();" +
                "function renderDeck(){var t=el('telemText');" +
                "t.textContent=(S.telem.isStreaming?'LIVE':'Standby')+' · '+(S.telem.fps||0)+'fps · '+(S.telem.activePresetName||'-');" +
                "var tb=el('tabs');tb.innerHTML='';S.pages.forEach(function(p){var b=document.createElement('button');b.className='tab'+(S.pageId===p.id?' active':'');b.textContent=p.name;b.onclick=function(){S.pageId=p.id;renderDeck()};tb.appendChild(b)});" +
                "var kg=el('keys');kg.innerHTML='';S.buttons.filter(function(b){return b.pageId===S.pageId}).forEach(function(btn){" +
                "var k=document.createElement('button');k.className='key';" +
                "var sp1=document.createElement('span');sp1.className='pill';sp1.textContent='#'+(btn.order||'');" +
                "var sp2=document.createElement('span');sp2.textContent=btn.label||'';" +
                "k.appendChild(sp1);k.appendChild(sp2);" +
                "k.onclick=function(){sendCmd(btn)};kg.appendChild(k)});}" +
                "function setAuthUI(on){el('authCard').style.display=on?'none':'block';el('deckArea').style.display=on?'flex':'none';el('connBadge').textContent=on?'E2EE LAN AKTIF':'BELUM PAIRING'}" +
                "function rpc(path,inner){S.seq+=1;var ts=Date.now(),p=Object.assign({},inner,{token:S.token,seq:S.seq,ts:ts});" +
                "var env=seal(S.keys,S.sid,S.seq,ts,'REQ|'+path+'|'+S.sid+'|'+S.seq+'|'+ts,p);" +
                "return fetch(path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(env)}).then(function(r){" +
                "return r.json().then(function(d){if(r.status===401)throw new Error('AUTH_REVOKED');" +
                "if(!d||d.v!==1)throw new Error(d&&d.error||'Respon tidak terenkripsi');" +
                "if(d.seq<=S.sSeq)throw new Error('Replay terdeteksi');S.sSeq=d.seq;" +
                "var dec=open(S.keys,d,'RESP|'+path+'|'+S.sid+'|'+d.seq+'|'+d.ts);dec.httpStatus=r.status;return dec})})}" +
                "function poll(){if(!S.token||!S.keys)return;rpc('/api/deck/telemetry',{}).then(function(d){" +
                "if(d.telemetry)S.telem=d.telemetry;if(d.pages&&d.pages.length){S.pages=d.pages;if(!S.pageId)S.pageId=d.pages[0].id}if(d.buttons)S.buttons=d.buttons;el('connBadge').textContent='E2EE LAN AKTIF';renderDeck()" +
                "}).catch(function(e){if(e.message==='AUTH_REVOKED'){clearInterval(S.timer);S.token='';S.keys=null;setAuthUI(false);el('authErr').textContent='Sesi diputus atau kedaluwarsa oleh Host.'}else{el('connBadge').textContent='MENCOBA ULANG...'}})}" +
                "function sendCmd(btn){el('ackLog').textContent='Mengirim (terenkripsi): '+btn.label+'...';" +
                "rpc('/api/deck/command',{messageId:'web_'+Date.now()+'_'+Math.random().toString(36).slice(2,6),command:btn.command,payload:btn.payload||{},senderDeviceId:S.deviceId}).then(function(ack){" +
                "if(ack.hostTelemetry)S.telem=ack.hostTelemetry;renderDeck();" +
                "el('ackLog').textContent=ack.status==='SUCCESS'?'ACK Terenkripsi: '+btn.label:(ack.error||'Ditolak: '+ack.status)" +
                "}).catch(function(e){el('ackLog').textContent=e.message||'Gagal menghubungi Host LAN.'})}" +
                "el('pairBtn').onclick=function(){var v=el('pinInput').value.trim(),dn=el('nameInput').value.trim()||'Browser Remote';el('authErr').textContent='';" +
                "if(!v){el('authErr').textContent='Masukkan PIN atau Token.';return}" +
                "fetch('/api/deck/status').then(function(r){return r.json()}).then(function(st){" +
                "var hp=b64d(st.hostPublicKey),cfp=b64e(sha256(hp));if(cfp!==st.hostFingerprint)throw new Error('Fingerprint Host tidak valid');" +
                "if(expFp&&cfp!==expFp)throw new Error('Fingerprint Host tidak cocok QR (potensi MitM)');" +
                "var kp=genKp(),z=ecdh(kp.priv,hp),cn=b64d(st.challengeNonce),salt=sha256(cat(te.encode('SYNTXRR-PAIR-v1|'+(st.sessionId||'')+'|'),cn,kp.pub,hp));" +
                "var ikm=cat(z,sha256(te.encode(v))),pk=hkdf(salt,ikm,te.encode('SYNTXRR-PAIR-KEYS-v1'),64),pKeys={enc:pk.slice(0,32),mac:pk.slice(32,64)};" +
                "var cpb=b64e(kp.pub),ts=Date.now(),reqAad='POST|/api/deck/pair|'+st.challengeNonce+'|'+cpb;" +
                "var env=seal(pKeys,'pair',1,ts,reqAad,{deviceName:dn,ts:ts});env.challengeNonce=st.challengeNonce;env.clientPublicKey=cpb;" +
                "return fetch('/api/deck/pair',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(env)}).then(function(r){return r.json().then(function(d){return{ok:r.ok,d:d,pKeys:pKeys,z:z,aad:'RESP|/api/deck/pair|'+st.challengeNonce+'|'+cpb}})})" +
                "}).then(function(res){if(!res.ok||!res.d||res.d.v!==1){el('authErr').textContent=(res.d&&res.d.error)||'PIN atau Token salah';return}" +
                "var dec=open(res.pKeys,res.d,res.aad);S.sid=dec.sid;S.token=dec.sessionToken;S.deviceId=dec.deviceId;" +
                "var sk=hkdf(sha256(te.encode(S.sid+'|'+S.token)),res.z,te.encode('SYNTXRR-SESS-KEYS-v1'),64);" +
                "S.keys={enc:sk.slice(0,32),mac:sk.slice(32,64)};S.seq=0;S.sSeq=0;S.telem=dec.telemetry||{};S.pages=dec.pages||[];S.buttons=dec.buttons||[];" +
                "S.pageId=S.pages[0]?S.pages[0].id:'';el('hostLabel').textContent=(dec.hostDeviceName||'Host LAN')+' · FPR:'+S.fp.slice(0,12);" +
                "setAuthUI(true);renderDeck();if(S.timer)clearInterval(S.timer);S.timer=setInterval(poll,1500);" +
                "}).catch(function(e){el('authErr').textContent=e.message||'Gagal pairing terenkripsi ke Host.'})};" +
                "el('discBtn').onclick=function(){clearInterval(S.timer);rpc('/api/deck/disconnect',{}).catch(function(){}).finally(function(){S.token='';S.keys=null;setAuthUI(false)})};" +
                "</script></body></html>";
    }
}
