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
        String cleanExpectedFp = expectedFingerprint != null ? expectedFingerprint.trim() : "";
        if (cleanExpectedFp.isEmpty()) {
            throw new SecurityException("Fingerprint Host LAN wajib dikonfirmasi (pindai QR Host atau masukkan Fingerprint Host sebelum pairing).");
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
        if (!MessageDigest.isEqual(
                computedFp.getBytes(StandardCharsets.UTF_8),
                cleanExpectedFp.getBytes(StandardCharsets.UTF_8)
        )) {
            throw new SecurityException("Fingerprint Host LAN tidak cocok dengan QR/Pairing target (potensi MitM).");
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
        decrypted.put("fingerprintVerified", true);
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

            boolean browserOriginRequest = isBrowserOriginRequest(req);

            if ("OPTIONS".equalsIgnoreCase(req.method)) {
                writeResponse(out, 403, "application/json; charset=utf-8",
                        errorJson("Pairing browser HTTP dinonaktifkan demi keamanan. Gunakan APK SYNTXRR Android Remote dengan verifikasi Fingerprint Host."),
                        null);
                return;
            }

            String cleanPath = stripQuery(req.path);
            if ("GET".equalsIgnoreCase(req.method) && ("/".equals(cleanPath) || "/index.html".equals(cleanPath))) {
                writeResponse(out, 403, "text/html; charset=utf-8", buildRemoteWebHtml(), null);
                return;
            }

            if (browserOriginRequest) {
                writeResponse(out, 403, "application/json; charset=utf-8",
                        errorJson("Pairing LAN dari browser melalui HTTP tidak diizinkan karena kode halaman tidak dapat diautentikasi tanpa TLS. Gunakan APK SYNTXRR Android Remote dan verifikasi Fingerprint Host."),
                        null);
                return;
            }

            if ("GET".equalsIgnoreCase(req.method) && "/api/deck/status".equals(cleanPath)) {
                String challengeNonce = issueChallengeNonce();
                JSONObject status = new JSONObject();
                status.put("protocol", StreamDeckLanCrypto.PROTOCOL_VERSION);
                status.put("hostDeviceName", hostDeviceName);
                status.put("sessionId", sessionId);
                status.put("requiresAuth", true);
                status.put("browserPairingSupported", false);
                status.put("port", boundPort);
                status.put("hostPublicKey", hostPublicKeyB64);
                status.put("hostFingerprint", hostFingerprint);
                status.put("challengeNonce", challengeNonce);
                writeResponse(out, 200, "application/json; charset=utf-8",
                        status.toString(), null);
                return;
            }

            if ("POST".equalsIgnoreCase(req.method) && "/api/deck/pair".equals(cleanPath)) {
                handlePairRequest(req, clientIp, out, null);
                return;
            }

            if ("GET".equalsIgnoreCase(req.method) && "/api/deck/telemetry".equals(cleanPath)) {
                writeResponse(out, 426, "application/json; charset=utf-8",
                        errorJson("Permintaan cleartext ditolak. Gunakan POST terenkripsi SYNTXRR-LAN-E2EE-v1."),
                        null);
                return;
            }

            if (!"POST".equalsIgnoreCase(req.method)) {
                writeResponse(out, 404, "application/json; charset=utf-8",
                        errorJson("Endpoint tidak ditemukan."), null);
                return;
            }

            if (!"/api/deck/telemetry".equals(cleanPath)
                    && !"/api/deck/command".equals(cleanPath)
                    && !"/api/deck/disconnect".equals(cleanPath)) {
                writeResponse(out, 404, "application/json; charset=utf-8",
                        errorJson("Endpoint tidak ditemukan."), null);
                return;
            }

            handleEncryptedSessionEndpoint(cleanPath, req, out, null);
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

    private static boolean isBrowserOriginRequest(@NonNull ParsedHttpRequest req) {
        return req.headers.containsKey("origin")
                || req.headers.containsKey("sec-fetch-site")
                || req.headers.containsKey("sec-fetch-mode")
                || req.headers.containsKey("sec-fetch-dest");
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

    private static void writeResponse(
            @NonNull OutputStream out,
            int statusCode,
            @NonNull String contentType,
            @NonNull String body,
            @Nullable String ignoredCorsOrigin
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
     * Plain HTTP browser delivery cannot guarantee client-code integrity before E2EE starts,
     * because LAN HTTP responses have no TLS certificate/signature verification in standard browsers.
     * Interactive browser pairing is disabled; direct remote users to SYNTXRR Android APK pairing.
     */
    @NonNull
    private String buildRemoteWebHtml() {
        String safeHostName = sanitizeHtml(hostDeviceName);
        String safeFingerprint = sanitizeHtml(hostFingerprint);
        return "<!doctype html><html lang='id'><head><meta charset='UTF-8'/>" +
                "<meta name='viewport' content='width=device-width,initial-scale=1,maximum-scale=1'/>" +
                "<title>SYNTXRR Remote Stream Deck</title><style>" +
                "*{box-sizing:border-box}body{margin:0;background:#0a0e16;color:#f3f4f6;font-family:system-ui,-apple-system,sans-serif;padding:18px}" +
                ".wrap{max-width:560px;margin:0 auto;display:flex;flex-direction:column;gap:12px}" +
                ".card{background:#121824;border:1px solid #263147;border-radius:14px;padding:16px}" +
                "h1{margin:0 0 6px;font-size:17px}.sub{font-size:13px;color:#cbd5e1;line-height:1.5}" +
                ".warn{background:#2d1f07;border:1px solid #a16207;color:#fde68a;font-size:12px;padding:10px 12px;border-radius:10px;line-height:1.5}" +
                ".fp{margin-top:8px;padding:10px;border-radius:10px;background:#0b111d;border:1px solid #334155;font-family:monospace;font-size:12px;word-break:break-all;color:#f8fafc}" +
                "</style></head><body><div class='wrap'>" +
                "<div class='card'><h1>SYNTXRR Remote Stream Deck</h1>" +
                "<div class='warn'>Pairing Remote LAN melalui browser HTTP dinonaktifkan demi keamanan. " +
                "Halaman web melalui HTTP lokal tanpa TLS dapat dimodifikasi di jaringan sebelum sesi E2EE terbentuk.</div>" +
                "<p class='sub'>Untuk mengendalikan Host <strong>" + safeHostName + "</strong> secara aman:</p>" +
                "<p class='sub'>1. Buka aplikasi <strong>SYNTXRR STREAM</strong> di HP Android kedua dan pilih peran Remote.<br/>" +
                "2. Pindai QR Pairing dari Host atau masukkan IP, Port, PIN/Token, dan konfirmasi Fingerprint Host di bawah ini:</p>" +
                "<div class='fp'>" + safeFingerprint + "</div>" +
                "</div></div></body></html>";
    }

    @NonNull
    private static String sanitizeHtml(@Nullable String raw) {
        if (raw == null) return "";
        return raw.replace("&", "&amp;")
                .replace("<", "&lt;")
                .replace(">", "&gt;")
                .replace("\"", "&quot;")
                .replace("'", "&#39;");
    }
}
