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
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.Enumeration;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Iterator;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;

/**
 * Embedded authenticated HTTP/1.1 LAN server & raw LAN TCP client for Stream Deck.
 *
 * Host mode runs only inside Android APK and binds to 0.0.0.0 on a real TCP port so:
 * 1) A second phone or browser on the same Wi-Fi/hotspot can open http://<hostIp>:<port>/
 * 2) Another SYNTXRR Android APK in Remote mode can connect over LAN sockets.
 *
 * No demo credentials or hardcoded tokens are generated, and no secrets are embedded in GET /.
 */
public final class StreamDeckLanServer {

    public static final int DEFAULT_PORT = 38420;
    public static final long REMOTE_SESSION_TIMEOUT_MS = 15_000L;
    private static final int MAX_REQUEST_HEADER_BYTES = 16 * 1024;
    private static final int MAX_REQUEST_BODY_BYTES = 64 * 1024;
    private static final int MAX_FAILED_AUTH_ATTEMPTS = 5;
    private static final long AUTH_LOCKOUT_MS = 30_000L;
    private static final long AUTH_WINDOW_MS = 60_000L;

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

    private static final class RemoteSession {
        final String deviceId;
        final String deviceName;
        final String sessionToken;
        final String remoteAddress;
        final long connectedAt;
        volatile long lastPing;

        RemoteSession(
                String deviceId,
                String deviceName,
                String sessionToken,
                String remoteAddress,
                long now
        ) {
            this.deviceId = deviceId;
            this.deviceName = deviceName;
            this.sessionToken = sessionToken;
            this.remoteAddress = remoteAddress;
            this.connectedAt = now;
            this.lastPing = now;
        }

        JSONObject toJson() {
            JSONObject obj = new JSONObject();
            try {
                obj.put("deviceId", deviceId);
                obj.put("deviceName", deviceName);
                obj.put("connectedAt", connectedAt);
                obj.put("lastPing", lastPing);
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

    private final SecureRandom secureRandom = new SecureRandom();
    private final ConcurrentHashMap<String, RemoteSession> sessionsByDeviceId = new ConcurrentHashMap<>();
    private final ConcurrentHashMap<String, AuthFailureState> failedAuthByIp = new ConcurrentHashMap<>();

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
        boolean hadSessions = !sessionsByDeviceId.isEmpty();
        sessionsByDeviceId.clear();
        failedAuthByIp.clear();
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
            if (boundPort > 0) {
                info.put("url", "http://" + hostIp + ":" + boundPort);
            }
        } catch (JSONException ignored) {
        }
        return info;
    }

    @NonNull
    public JSONArray getConnectedDevicesJson() {
        long now = System.currentTimeMillis();
        JSONArray arr = new JSONArray();
        for (RemoteSession s : sessionsByDeviceId.values()) {
            if (now - s.lastPing <= REMOTE_SESSION_TIMEOUT_MS) {
                arr.put(s.toJson());
            }
        }
        return arr;
    }

    public boolean revokeDevice(@Nullable String deviceId) {
        if (deviceId == null || deviceId.trim().isEmpty()) return false;
        RemoteSession removed = sessionsByDeviceId.remove(deviceId.trim());
        if (removed != null) {
            notifyDevicesChanged();
            return true;
        }
        return false;
    }

    private void pruneExpiredSessions() {
        if (!running) return;
        long now = System.currentTimeMillis();
        boolean changed = false;
        Iterator<Map.Entry<String, RemoteSession>> it = sessionsByDeviceId.entrySet().iterator();
        while (it.hasNext()) {
            Map.Entry<String, RemoteSession> entry = it.next();
            if (now - entry.getValue().lastPing > REMOTE_SESSION_TIMEOUT_MS) {
                it.remove();
                changed = true;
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
                JSONObject status = new JSONObject();
                status.put("hostDeviceName", hostDeviceName);
                status.put("sessionId", sessionId);
                status.put("requiresAuth", true);
                status.put("port", boundPort);
                writeResponse(out, 200, "application/json; charset=utf-8",
                        status.toString(), allowedCorsOrigin);
                return;
            }

            if ("POST".equalsIgnoreCase(req.method) && "/api/deck/pair".equals(cleanPath)) {
                handlePairRequest(req, clientIp, out, allowedCorsOrigin);
                return;
            }

            RemoteSession session = authenticateRequest(req);
            if (session == null) {
                writeResponse(out, 401, "application/json; charset=utf-8",
                        errorJson("Sesi tidak sah atau sudah kedaluwarsa. Lakukan pairing ulang."),
                        allowedCorsOrigin);
                return;
            }

            if ("GET".equalsIgnoreCase(req.method) && "/api/deck/telemetry".equals(cleanPath)) {
                JSONObject resp = new JSONObject();
                resp.put("success", true);
                resp.put("serverTime", System.currentTimeMillis());
                resp.put("telemetry", new JSONObject(telemetryJsonString));
                resp.put("pages", new JSONArray(pagesJsonString));
                resp.put("buttons", new JSONArray(buttonsJsonString));
                writeResponse(out, 200, "application/json; charset=utf-8",
                        resp.toString(), allowedCorsOrigin);
                return;
            }

            if ("POST".equalsIgnoreCase(req.method) && "/api/deck/command".equals(cleanPath)) {
                handleCommandRequest(req, session, out, allowedCorsOrigin);
                return;
            }

            if ("POST".equalsIgnoreCase(req.method) && "/api/deck/disconnect".equals(cleanPath)) {
                if (!"__master__".equals(session.deviceId)) {
                    sessionsByDeviceId.remove(session.deviceId);
                    notifyDevicesChanged();
                }
                JSONObject resp = new JSONObject();
                resp.put("success", true);
                writeResponse(out, 200, "application/json; charset=utf-8",
                        resp.toString(), allowedCorsOrigin);
                return;
            }

            writeResponse(out, 404, "application/json; charset=utf-8",
                    errorJson("Endpoint tidak ditemukan."), allowedCorsOrigin);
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

        String suppliedPin = body.optString("pin", "").trim();
        String suppliedToken = body.optString("token", "").trim();

        boolean pinMatch = !suppliedPin.isEmpty() && constantTimeEquals(suppliedPin, pairingPin);
        boolean tokenMatch = !suppliedToken.isEmpty() && constantTimeEquals(suppliedToken, pairingToken);
        if (!pinMatch && !tokenMatch) {
            recordFailedAuthAttempt(clientIp, now);
            writeResponse(out, 401, "application/json; charset=utf-8",
                    errorJson("PIN atau Token Pairing salah."), allowedCorsOrigin);
            return;
        }

        failedAuthByIp.remove(clientIp);

        String requestedDeviceId = sanitizeShortText(body.optString("deviceId", ""), 64);
        String deviceId = requestedDeviceId.isEmpty() ? "remote_" + randomHex(6) : requestedDeviceId;
        String requestedDeviceName = sanitizeShortText(body.optString("deviceName", ""), 48);
        String deviceName = requestedDeviceName.isEmpty() ? "Remote LAN (" + clientIp + ")" : requestedDeviceName;

        String sessionToken = "sd_" + randomHex(16);
        RemoteSession session = new RemoteSession(deviceId, deviceName, sessionToken, clientIp, now);
        sessionsByDeviceId.put(deviceId, session);
        notifyDevicesChanged();

        JSONObject resp = new JSONObject();
        resp.put("success", true);
        resp.put("deviceId", deviceId);
        resp.put("deviceName", deviceName);
        resp.put("sessionToken", sessionToken);
        resp.put("sessionId", sessionId);
        resp.put("hostDeviceName", hostDeviceName);
        resp.put("telemetry", new JSONObject(telemetryJsonString));
        resp.put("pages", new JSONArray(pagesJsonString));
        resp.put("buttons", new JSONArray(buttonsJsonString));
        writeResponse(out, 200, "application/json; charset=utf-8", resp.toString(), allowedCorsOrigin);
    }

    private void handleCommandRequest(
            @NonNull ParsedHttpRequest req,
            @NonNull RemoteSession session,
            @NonNull OutputStream out,
            @Nullable String allowedCorsOrigin
    ) throws IOException, JSONException {
        JSONObject packet;
        try {
            packet = new JSONObject(req.body);
        } catch (JSONException e) {
            writeResponse(out, 400, "application/json; charset=utf-8",
                    errorJson("Payload perintah JSON tidak valid."), allowedCorsOrigin);
            return;
        }

        String command = packet.optString("command", "").trim();
        String messageId = packet.optString("messageId", "").trim();
        if (messageId.isEmpty()) {
            messageId = "msg_" + System.currentTimeMillis() + "_" + randomHex(3);
            packet.put("messageId", messageId);
        }

        if (!HOST_COMMAND_ALLOWLIST.contains(command)) {
            JSONObject rejected = new JSONObject();
            rejected.put("messageId", messageId);
            rejected.put("status", "REJECTED");
            rejected.put("timestamp", System.currentTimeMillis());
            rejected.put("error", "Perintah '" + command + "' tidak diizinkan melalui remote LAN.");
            rejected.put("hostTelemetry", new JSONObject(telemetryJsonString));
            writeResponse(out, 403, "application/json; charset=utf-8",
                    rejected.toString(), allowedCorsOrigin);
            return;
        }

        if (!"__master__".equals(session.deviceId)) {
            packet.put("senderDeviceId", session.deviceId);
        }
        packet.put("sessionId", sessionId);

        Listener currentListener = this.listener;
        if (currentListener == null) {
            JSONObject failed = new JSONObject();
            failed.put("messageId", messageId);
            failed.put("status", "FAILED");
            failed.put("timestamp", System.currentTimeMillis());
            failed.put("error", "Host Stream Deck tidak aktif.");
            writeResponse(out, 503, "application/json; charset=utf-8",
                    failed.toString(), allowedCorsOrigin);
            return;
        }

        try {
            JSONObject ack = currentListener.onCommand(packet);
            if (!ack.has("hostTelemetry")) {
                ack.put("hostTelemetry", new JSONObject(telemetryJsonString));
            }
            writeResponse(out, 200, "application/json; charset=utf-8", ack.toString(), allowedCorsOrigin);
        } catch (Exception e) {
            JSONObject failed = new JSONObject();
            failed.put("messageId", messageId);
            failed.put("status", "FAILED");
            failed.put("timestamp", System.currentTimeMillis());
            failed.put("error", e.getMessage() != null ? e.getMessage() : "Gagal menjalankan perintah di host.");
            failed.put("hostTelemetry", new JSONObject(telemetryJsonString));
            writeResponse(out, 200, "application/json; charset=utf-8", failed.toString(), allowedCorsOrigin);
        }
    }

    @Nullable
    private RemoteSession authenticateRequest(@NonNull ParsedHttpRequest req) {
        String token = extractBearerToken(req.headers);
        if (token.isEmpty()) return null;

        long now = System.currentTimeMillis();
        for (RemoteSession session : sessionsByDeviceId.values()) {
            if (constantTimeEquals(token, session.sessionToken)) {
                if (now - session.lastPing > REMOTE_SESSION_TIMEOUT_MS) {
                    sessionsByDeviceId.remove(session.deviceId);
                    notifyDevicesChanged();
                    return null;
                }
                session.lastPing = now;
                return session;
            }
        }

        if (constantTimeEquals(token, pairingToken)) {
            return new RemoteSession("__master__", "Master Token Client", pairingToken, "token", now);
        }
        return null;
    }

    @NonNull
    private static String extractBearerToken(@NonNull Map<String, String> headers) {
        String auth = headers.get("authorization");
        if (auth != null && auth.toLowerCase(Locale.US).startsWith("bearer ")) {
            return auth.substring(7).trim();
        }
        String xToken = headers.get("x-deck-token");
        return xToken != null ? xToken.trim() : "";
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
     * Raw TCP HTTP/1.1 client for APK-to-APK LAN communication without triggering
     * Android HttpURLConnection cleartext NetworkSecurityPolicy restrictions.
     */
    @NonNull
    public static HttpClientResponse sendRawLanHttpRequest(
            @NonNull String host,
            int port,
            @NonNull String method,
            @NonNull String path,
            @Nullable String bearerToken,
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

            if (bearerToken != null && !bearerToken.trim().isEmpty()) {
                reqBuilder.append("Authorization: Bearer ").append(bearerToken.trim()).append("\r\n");
            }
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
            sb.append("Access-Control-Allow-Headers: Content-Type, Authorization, X-Deck-Token\r\n");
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
            sb.append("Access-Control-Allow-Headers: Content-Type, Authorization, X-Deck-Token\r\n");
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

    @NonNull
    private String buildRemoteWebHtml() {
        return "<!doctype html><html lang='id'><head><meta charset='UTF-8'/>" +
                "<meta name='viewport' content='width=device-width,initial-scale=1,maximum-scale=1'/>" +
                "<title>SYNTXRR Remote Stream Deck</title><style>" +
                "*{box-sizing:border-box}body{margin:0;background:#0a0e16;color:#f3f4f6;font-family:system-ui,-apple-system,sans-serif;padding:14px}" +
                ".wrap{max-width:640px;margin:0 auto;display:flex;flex-direction:column;gap:12px}" +
                ".card{background:#121824;border:1px solid #263147;border-radius:14px;padding:14px}" +
                "h1{margin:0 0 4px;font-size:17px}.sub{font-size:12px;color:#94a3b8}" +
                ".row{display:flex;gap:8px;flex-wrap:wrap;align-items:center;justify-content:space-between}" +
                "input{width:100%;min-height:44px;border-radius:10px;border:1px solid #334155;background:#0b111d;color:#f8fafc;padding:0 12px;font-size:14px;margin-top:8px}" +
                "button{min-height:44px;border-radius:12px;border:1px solid #334155;background:#1e293b;color:#f8fafc;font-weight:700;font-size:13px;padding:10px 14px;cursor:pointer}" +
                "button.primary{background:#f2c230;color:#111827;border-color:#f2c230}" +
                "button.danger{background:#7f1d1d;color:#fecaca;border-color:#b91c1c}" +
                ".grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}" +
                ".key{min-height:84px;text-align:left;display:flex;flex-direction:column;justify-content:space-between;background:#1a2233}" +
                ".key.on{border-color:#f2c230;box-shadow:0 0 0 1px #f2c230}" +
                ".tabs{display:flex;gap:6px;overflow-x:auto}.tab{min-height:38px;padding:6px 12px;white-space:nowrap}" +
                ".tab.active{background:#f2c230;color:#111827;border-color:#f2c230}" +
                ".pill{font-size:11px;padding:4px 8px;border-radius:8px;background:#0f172a;border:1px solid #263147;font-family:monospace}" +
                ".err{color:#fca5a5;font-size:12px;margin-top:8px}.ok{color:#86efac;font-size:12px}" +
                "</style></head><body><div class='wrap'>" +
                "<div class='card'><div class='row'><div><h1>SYNTXRR Remote Deck</h1>" +
                "<div class='sub' id='hostLabel'>Host LAN</div></div>" +
                "<span class='pill' id='connBadge'>BELUM PAIRING</span></div></div>" +
                "<div class='card' id='authCard'><div class='sub'>Masukkan 6-digit PIN atau Token Pairing dari layar Host Android.</div>" +
                "<input id='pinInput' placeholder='PIN 6-digit atau tok_...' autocomplete='off'/>" +
                "<input id='nameInput' placeholder='Nama perangkat (mis. HP Remote)' value='Browser Remote'/>" +
                "<div style='margin-top:10px' class='row'><button class='primary' id='pairBtn'>Hubungkan LAN</button></div>" +
                "<div class='err' id='authErr'></div></div>" +
                "<div id='deckArea' style='display:none' class='wrap'>" +
                "<div class='card row'><div class='sub' id='telemText'>Standby</div>" +
                "<button class='danger' id='discBtn'>Putus</button></div>" +
                "<div class='tabs' id='tabs'></div>" +
                "<div class='grid' id='keys'></div>" +
                "<div class='card sub' id='ackLog'>Siap mengirim perintah ke Host.</div>" +
                "</div></div><script>" +
                "var S={token:'',deviceId:'',pages:[],buttons:[],pageId:'',telem:{},timer:null};" +
                "function el(id){return document.getElementById(id)}" +
                "function renderDeck(){var t=el('telemText');" +
                "t.textContent=(S.telem.isStreaming?'LIVE':'Standby')+' · '+(S.telem.fps||0)+'fps · '+(S.telem.activePresetName||'-');" +
                "var tb=el('tabs');tb.innerHTML='';S.pages.forEach(function(p){var b=document.createElement('button');b.className='tab'+(S.pageId===p.id?' active':'');b.textContent=p.name;b.onclick=function(){S.pageId=p.id;renderDeck()};tb.appendChild(b)});" +
                "var kg=el('keys');kg.innerHTML='';S.buttons.filter(function(b){return b.pageId===S.pageId}).forEach(function(btn){" +
                "var k=document.createElement('button');k.className='key';" +
                "var sp1=document.createElement('span');sp1.className='pill';sp1.textContent='#'+(btn.order||'');" +
                "var sp2=document.createElement('span');sp2.textContent=btn.label||'';" +
                "k.appendChild(sp1);k.appendChild(sp2);" +
                "k.onclick=function(){sendCmd(btn)};kg.appendChild(k)});}" +
                "function setAuthUI(on){el('authCard').style.display=on?'none':'block';el('deckArea').style.display=on?'flex':'none';el('connBadge').textContent=on?'TERHUBUNG LAN':'BELUM PAIRING'}" +
                "function poll(){if(!S.token)return;fetch('/api/deck/telemetry',{headers:{'Authorization':'Bearer '+S.token}}).then(function(r){" +
                "if(r.status===401||r.status===403){throw new Error('AUTH_REVOKED')}return r.json()}).then(function(d){" +
                "if(d.telemetry)S.telem=d.telemetry;if(d.pages&&d.pages.length){S.pages=d.pages;if(!S.pageId)S.pageId=d.pages[0].id}if(d.buttons)S.buttons=d.buttons;renderDeck()" +
                "}).catch(function(e){if(e.message==='AUTH_REVOKED'){clearInterval(S.timer);S.token='';setAuthUI(false);el('authErr').textContent='Sesi diputus oleh Host.'}else{el('connBadge').textContent='MENCOBA ULANG...'}})}" +
                "function sendCmd(btn){el('ackLog').textContent='Mengirim: '+btn.label+'...';" +
                "fetch('/api/deck/command',{method:'POST',headers:{'Content-Type':'application/json','Authorization':'Bearer '+S.token}," +
                "body:JSON.stringify({messageId:'web_'+Date.now(),command:btn.command,payload:btn.payload||{},senderDeviceId:S.deviceId})}).then(function(r){return r.json()}).then(function(ack){" +
                "if(ack.hostTelemetry)S.telem=ack.hostTelemetry;renderDeck();" +
                "el('ackLog').textContent=ack.status==='SUCCESS'?'ACK: '+btn.label:(ack.error||'Gagal: '+ack.status)" +
                "}).catch(function(){el('ackLog').textContent='Timeout / gagal menjangkau Host LAN.'})}" +
                "el('pairBtn').onclick=function(){var v=el('pinInput').value.trim();var dn=el('nameInput').value.trim()||'Browser Remote';el('authErr').textContent='';" +
                "var body={deviceName:dn};if(/^tok_/i.test(v))body.token=v;else body.pin=v;" +
                "fetch('/api/deck/pair',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}).then(function(r){return r.json().then(function(d){return{ok:r.ok,d:d}})}).then(function(res){" +
                "if(!res.ok||!res.d.success){el('authErr').textContent=res.d.error||'Pairing ditolak';return}" +
                "S.token=res.d.sessionToken;S.deviceId=res.d.deviceId;S.telem=res.d.telemetry||{};S.pages=res.d.pages||[];S.buttons=res.d.buttons||[];" +
                "S.pageId=S.pages[0]?S.pages[0].id:'';el('hostLabel').textContent=res.d.hostDeviceName||'Host LAN';setAuthUI(true);renderDeck();" +
                "if(S.timer)clearInterval(S.timer);S.timer=setInterval(poll,1500);" +
                "}).catch(function(){el('authErr').textContent='Gagal terhubung ke Host LAN.'})};" +
                "el('discBtn').onclick=function(){clearInterval(S.timer);fetch('/api/deck/disconnect',{method:'POST',headers:{'Authorization':'Bearer '+S.token}}).finally(function(){S.token='';setAuthUI(false)})};" +
                "</script></body></html>";
    }
}
