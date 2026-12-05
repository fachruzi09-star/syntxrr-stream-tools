package com.syntxrr.streamtools;

import androidx.annotation.NonNull;
import androidx.annotation.Nullable;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * TikTokRoomResolver
 *
 * Melakukan resolusi username TikTok -> LIVE room ID melalui endpoint publik
 * "https://www.tiktok.com/api-live/user/room/" dengan cadangan halaman publik
 * "https://www.tiktok.com/@<username>/live". Direct WebSocket memakai cookie perangkat
 * anonim yang diambil secara opportunistic; jalur utama masuk room melalui im_enter_room
 * tanpa bergantung pada endpoint /webcast/im/fetch yang ditandatangani runtime browser.
 *
 * Memisahkan secara jujur:
 * - input tidak valid
 * - akun tidak ditemukan
 * - akun tidak sedang LIVE
 * - room tidak dapat dibaca (mis. tantangan HTML/captcha, HTTP 403/429, status tak dikenal)
 * - gangguan jaringan
 *
 * Tidak pernah mengambil cookie sesi dari aplikasi TikTok lain dan tidak pernah mencetak
 * cookie ke log.
 */
public final class TikTokRoomResolver {

    public static final String ROOM_LOOKUP_ENDPOINT = "https://www.tiktok.com/api-live/user/room/";
    public static final String LIVE_PAGE_BASE_URL = "https://www.tiktok.com/@";
    public static final String TTWID_CHECK_ENDPOINT = "https://www.tiktok.com/ttwid/check/";
    public static final String WEBCAST_IM_FETCH_ENDPOINT = "https://webcast.tiktok.com/webcast/im/fetch/";
    public static final String MOBILE_USER_AGENT =
            "Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 "
                    + "(KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36";

    private static final String CLIENT_BROWSER_NAME = "Mozilla";
    private static final String CLIENT_BROWSER_PLATFORM = "Linux aarch64";
    static final String CLIENT_BROWSER_VERSION =
            "5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 "
                    + "(KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36";
    private static final String CLIENT_DEVICE_PLATFORM = "web_mobile";
    private static final String CLIENT_OS = "android";
    private static final String CLIENT_REFERER = "https://www.tiktok.com/";

    private static final int CONNECT_TIMEOUT_MS = 10_000;
    private static final int READ_TIMEOUT_MS = 12_000;
    private static final int MAX_REDIRECTS = 4;
    private static final int MAX_BODY_BYTES = 2 * 1024 * 1024;
    private static final int MAX_HTML_BYTES = 3 * 1024 * 1024;
    private static final SecureRandom SECURE_RANDOM = new SecureRandom();
    private static final Pattern USERNAME_PATTERN = Pattern.compile("^[A-Za-z0-9._]{1,64}$");
    private static final Pattern DEVICE_ID_PATTERN = Pattern.compile("^[1-9][0-9]{18}$");
    private static final Pattern SIGI_STATE_PATTERN = Pattern.compile(
            "<script[^>]*id=[\"']SIGI_STATE[\"'][^>]*>(.*?)</script>",
            Pattern.DOTALL | Pattern.CASE_INSENSITIVE
    );
    private static final Pattern UNIVERSAL_DATA_PATTERN = Pattern.compile(
            "<script[^>]*id=[\"']__UNIVERSAL_DATA_FOR_REHYDRATION__[\"'][^>]*>(.*?)</script>",
            Pattern.DOTALL | Pattern.CASE_INSENSITIVE
    );
    private static final Pattern ROOM_ID_PATTERN = Pattern.compile("\"roomId\"\\s*:\\s*\"?(\\d+)\"?");
    private static final Pattern OWNER_ID_PATTERN = Pattern.compile("\"(?:ownerUserId|owner_user_id|anchorId)\"\\s*:\\s*\"?(\\d+)\"?");

    public enum Status {
        INVALID_INPUT,
        RESOLVED_LIVE,
        NOT_LIVE,
        ACCOUNT_NOT_FOUND,
        ROOM_UNREADABLE,
        NETWORK_ERROR
    }

    public static final class CookieWarmUpDiagnostics {
        @Nullable
        public final Integer homepageHttpStatus;
        public final boolean homepageHasSetCookie;
        public final int homepageCookieCount;
        public final boolean homepageHasTtwid;
        public final boolean livePageAttempted;
        @Nullable
        public final Integer livePageHttpStatus;
        @Nullable
        public final Boolean livePageHasSetCookie;
        @Nullable
        public final Integer livePageCookieCount;
        @Nullable
        public final Boolean livePageHasTtwid;
        @NonNull
        public final String result;

        public CookieWarmUpDiagnostics(
                @Nullable Integer homepageHttpStatus,
                boolean homepageHasSetCookie,
                int homepageCookieCount,
                boolean homepageHasTtwid,
                boolean livePageAttempted,
                @Nullable Integer livePageHttpStatus,
                @Nullable Boolean livePageHasSetCookie,
                @Nullable Integer livePageCookieCount,
                @Nullable Boolean livePageHasTtwid,
                @NonNull String result
        ) {
            this.homepageHttpStatus = homepageHttpStatus;
            this.homepageHasSetCookie = homepageHasSetCookie;
            this.homepageCookieCount = Math.max(0, homepageCookieCount);
            this.homepageHasTtwid = homepageHasTtwid;
            this.livePageAttempted = livePageAttempted;
            this.livePageHttpStatus = livePageHttpStatus;
            this.livePageHasSetCookie = livePageHasSetCookie;
            this.livePageCookieCount = livePageCookieCount != null
                    ? Math.max(0, livePageCookieCount)
                    : null;
            this.livePageHasTtwid = livePageHasTtwid;
            this.result = result;
        }
    }

    public static final class Result {
        @NonNull
        public final Status status;
        @NonNull
        public final String normalizedUsername;
        @NonNull
        public final String roomId;
        @NonNull
        public final String roomTitle;
        @Nullable
        public final Integer liveRoomStatus;
        public final int httpStatus;
        @NonNull
        public final String message;
        @NonNull
        public final Map<String, String> sessionCookies;
        @Nullable
        public final CookieWarmUpDiagnostics cookieWarmUpDiagnostics;
        @NonNull
        public final String deviceId;
        @NonNull
        public final String ownerUserId;

        public Result(
                @NonNull Status status,
                @NonNull String normalizedUsername,
                @NonNull String roomId,
                @NonNull String roomTitle,
                @Nullable Integer liveRoomStatus,
                int httpStatus,
                @NonNull String message,
                @Nullable Map<String, String> sessionCookies
        ) {
            this(
                    status,
                    normalizedUsername,
                    roomId,
                    roomTitle,
                    liveRoomStatus,
                    httpStatus,
                    message,
                    sessionCookies,
                    null,
                    "",
                    ""
            );
        }

        public Result(
                @NonNull Status status,
                @NonNull String normalizedUsername,
                @NonNull String roomId,
                @NonNull String roomTitle,
                @Nullable Integer liveRoomStatus,
                int httpStatus,
                @NonNull String message,
                @Nullable Map<String, String> sessionCookies,
                @Nullable CookieWarmUpDiagnostics cookieWarmUpDiagnostics
        ) {
            this(
                    status,
                    normalizedUsername,
                    roomId,
                    roomTitle,
                    liveRoomStatus,
                    httpStatus,
                    message,
                    sessionCookies,
                    cookieWarmUpDiagnostics,
                    "",
                    ""
            );
        }

        public Result(
                @NonNull Status status,
                @NonNull String normalizedUsername,
                @NonNull String roomId,
                @NonNull String roomTitle,
                @Nullable Integer liveRoomStatus,
                int httpStatus,
                @NonNull String message,
                @Nullable Map<String, String> sessionCookies,
                @Nullable CookieWarmUpDiagnostics cookieWarmUpDiagnostics,
                @Nullable String deviceId
        ) {
            this(
                    status,
                    normalizedUsername,
                    roomId,
                    roomTitle,
                    liveRoomStatus,
                    httpStatus,
                    message,
                    sessionCookies,
                    cookieWarmUpDiagnostics,
                    deviceId,
                    ""
            );
        }

        public Result(
                @NonNull Status status,
                @NonNull String normalizedUsername,
                @NonNull String roomId,
                @NonNull String roomTitle,
                @Nullable Integer liveRoomStatus,
                int httpStatus,
                @NonNull String message,
                @Nullable Map<String, String> sessionCookies,
                @Nullable CookieWarmUpDiagnostics cookieWarmUpDiagnostics,
                @Nullable String deviceId,
                @Nullable String ownerUserId
        ) {
            this.status = status;
            this.normalizedUsername = normalizedUsername;
            this.roomId = roomId;
            this.roomTitle = roomTitle;
            this.liveRoomStatus = liveRoomStatus;
            this.httpStatus = httpStatus;
            this.message = message;
            this.sessionCookies = sessionCookies != null
                    ? Collections.unmodifiableMap(new LinkedHashMap<>(sessionCookies))
                    : Collections.emptyMap();
            this.cookieWarmUpDiagnostics = cookieWarmUpDiagnostics;
            this.deviceId = deviceId != null ? deviceId.trim() : "";
            this.ownerUserId = ownerUserId != null ? ownerUserId.trim() : "";
        }
    }

    public static final class InitialFetchResult {
        public final boolean ok;
        public final int httpStatus;
        @NonNull
        public final String message;
        @Nullable
        public final TikTokWebcastDecoder.DecodedResponse decoded;
        @NonNull
        public final Map<String, String> mergedCookies;
        public final long rttMs;

        public InitialFetchResult(
                boolean ok,
                int httpStatus,
                @NonNull String message,
                @Nullable TikTokWebcastDecoder.DecodedResponse decoded,
                @Nullable Map<String, String> mergedCookies,
                long rttMs
        ) {
            this.ok = ok;
            this.httpStatus = httpStatus;
            this.message = message;
            this.decoded = decoded;
            this.mergedCookies = mergedCookies != null
                    ? Collections.unmodifiableMap(new LinkedHashMap<>(mergedCookies))
                    : Collections.emptyMap();
            this.rttMs = rttMs;
        }
    }

    interface LiveHtmlFallback {
        @Nullable
        Result resolve(@NonNull String normalizedUsername, @NonNull Map<String, String> cookies);
    }

    interface CookieWarmUpRequester {
        @NonNull
        HttpTextResponse executeGet(
                @NonNull String url,
                @NonNull String acceptHeader,
                @NonNull Map<String, String> cookies,
                int maxBytes
        ) throws IOException;
    }

    interface TtwidPostRequester {
        @NonNull
        HttpTextResponse executePostJson(
                @NonNull String url,
                @NonNull String jsonPayload,
                @NonNull Map<String, String> cookies,
                int maxBytes
        ) throws IOException;
    }

    private TikTokRoomResolver() {}

    /**
     * Normalisasi username dengan atau tanpa awalan "@".
     * Mengembalikan string kosong jika format tidak valid.
     */
    @NonNull
    public static String normalizeUsername(@Nullable String rawUsername) {
        if (rawUsername == null) return "";
        String cleaned = rawUsername.trim();
        while (cleaned.startsWith("@")) {
            cleaned = cleaned.substring(1).trim();
        }
        if (cleaned.isEmpty() || !USERNAME_PATTERN.matcher(cleaned).matches()) {
            return "";
        }
        return cleaned;
    }

    /**
     * Menghasilkan device_id numerik acak (19 digit desimal) per percobaan sesi
     * menggunakan SecureRandom tanpa nilai tetap.
     */
    @NonNull
    public static String generateRandomDeviceId() {
        StringBuilder sb = new StringBuilder(19);
        sb.append((char) ('1' + SECURE_RANDOM.nextInt(9)));
        for (int i = 1; i < 19; i++) {
            sb.append((char) ('0' + SECURE_RANDOM.nextInt(10)));
        }
        return sb.toString();
    }

    /**
     * Membangun map parameter web client TikTok yang konsisten dengan MOBILE_USER_AGENT
     * untuk digunakan oleh request API room lookup maupun halaman LIVE HTML fallback.
     */
    @NonNull
    public static Map<String, String> buildWebClientParameters(
            @Nullable String deviceId,
            @Nullable String normalizedUsernameForApi
    ) {
        String effectiveDeviceId = (deviceId != null && DEVICE_ID_PATTERN.matcher(deviceId.trim()).matches())
                ? deviceId.trim()
                : generateRandomDeviceId();

        Map<String, String> params = new LinkedHashMap<>();
        params.put("aid", "1988");
        params.put("app_language", "en");
        params.put("app_name", "tiktok_web");
        params.put("browser_language", "en-US");
        params.put("browser_name", CLIENT_BROWSER_NAME);
        params.put("browser_online", "true");
        params.put("browser_platform", CLIENT_BROWSER_PLATFORM);
        params.put("browser_version", CLIENT_BROWSER_VERSION);
        params.put("cookie_enabled", "true");
        params.put("device_id", effectiveDeviceId);
        params.put("device_platform", CLIENT_DEVICE_PLATFORM);
        params.put("focus_state", "true");
        params.put("from_page", "user");
        params.put("history_len", "2");
        params.put("is_fullscreen", "false");
        params.put("is_page_visible", "true");
        params.put("os", CLIENT_OS);
        params.put("priority_region", "US");
        params.put("referer", CLIENT_REFERER);
        params.put("region", "US");
        params.put("root_referer", CLIENT_REFERER);
        params.put("screen_height", "800");
        params.put("screen_width", "360");
        if (normalizedUsernameForApi != null && !normalizedUsernameForApi.isEmpty()) {
            params.put("sourceType", "54");
        }
        params.put("tz_name", "UTC");
        if (normalizedUsernameForApi != null && !normalizedUsernameForApi.isEmpty()) {
            params.put("uniqueId", normalizedUsernameForApi);
        }
        params.put("webcast_language", "en");
        return Collections.unmodifiableMap(params);
    }

    @NonNull
    public static String buildRoomLookupUrl(@NonNull String rawUsername) {
        return buildRoomLookupUrl(rawUsername, null);
    }

    @NonNull
    public static String buildRoomLookupUrl(@NonNull String rawUsername, @Nullable String deviceId) {
        String normalized = normalizeUsername(rawUsername);
        if (normalized.isEmpty()) {
            throw new IllegalArgumentException("Username TikTok tidak valid atau kosong.");
        }
        Map<String, String> params = buildWebClientParameters(deviceId, normalized);
        return ROOM_LOOKUP_ENDPOINT + "?" + encodeQueryParameters(params);
    }

    @NonNull
    public static String buildLivePageUrl(@NonNull String rawUsername) {
        return buildLivePageUrl(rawUsername, null);
    }

    @NonNull
    public static String buildLivePageUrl(@NonNull String rawUsername, @Nullable String deviceId) {
        String normalized = normalizeUsername(rawUsername);
        if (normalized.isEmpty()) {
            throw new IllegalArgumentException("Username TikTok tidak valid atau kosong.");
        }
        String encodedUser = urlEncodeRfc3986(normalized);
        Map<String, String> params = buildWebClientParameters(deviceId, null);
        return LIVE_PAGE_BASE_URL + encodedUser + "/live?" + encodeQueryParameters(params);
    }

    @NonNull
    private static String encodeQueryParameters(@NonNull Map<String, String> params) {
        StringBuilder sb = new StringBuilder();
        for (Map.Entry<String, String> entry : params.entrySet()) {
            if (entry.getKey() == null || entry.getValue() == null) continue;
            if (sb.length() > 0) sb.append('&');
            sb.append(urlEncodeRfc3986(entry.getKey()))
                    .append('=')
                    .append(urlEncodeRfc3986(entry.getValue()));
        }
        return sb.toString();
    }

    @NonNull
    private static String urlEncodeRfc3986(@NonNull String value) {
        try {
            return URLEncoder.encode(value, StandardCharsets.UTF_8.name()).replace("+", "%20");
        } catch (Exception e) {
            return value;
        }
    }

    /**
     * Parsing atribut Set-Cookie dari respons HTTP ke map name -> value (per-sesi di memori saja).
     */
    @NonNull
    public static Map<String, String> parseSetCookieHeaders(@Nullable Map<String, List<String>> headers) {
        Map<String, String> cookies = new LinkedHashMap<>();
        parseSetCookieHeadersInto(headers, cookies);
        return cookies;
    }

    @NonNull
    static Map<String, String> parseSetCookieHeadersInto(
            @Nullable Map<String, List<String>> headers,
            @NonNull Map<String, String> targetJar
    ) {
        Map<String, String> delta = new LinkedHashMap<>();
        if (headers == null || headers.isEmpty()) {
            return delta;
        }
        for (Map.Entry<String, List<String>> entry : headers.entrySet()) {
            String key = entry.getKey();
            if (key == null || !"set-cookie".equalsIgnoreCase(key)) continue;
            List<String> values = entry.getValue();
            if (values == null) continue;
            for (String rawCookie : values) {
                parseSingleSetCookie(rawCookie, delta);
                parseSingleSetCookie(rawCookie, targetJar);
            }
        }
        return delta;
    }

    public static void parseSingleSetCookie(@Nullable String headerValue, @NonNull Map<String, String> out) {
        if (headerValue == null || headerValue.isEmpty()) return;
        String[] segments = headerValue.split(";");
        String pair = segments[0];
        int eqIdx = pair.indexOf('=');
        if (eqIdx <= 0) return;
        String name = pair.substring(0, eqIdx).trim();
        String value = pair.substring(eqIdx + 1).trim();
        if (name.isEmpty()) return;

        boolean expired = false;
        for (int i = 1; i < segments.length; i++) {
            String attr = segments[i].trim().toLowerCase(Locale.US);
            if ("max-age=0".equals(attr) || attr.startsWith("max-age=-")) {
                expired = true;
                break;
            }
        }
        if (expired || value.isEmpty() || "deleted".equalsIgnoreCase(value)) {
            out.remove(name);
            return;
        }
        out.put(name, value);
    }

    @NonNull
    public static String formatCookieHeader(@Nullable Map<String, String> cookies) {
        if (cookies == null || cookies.isEmpty()) return "";
        StringBuilder sb = new StringBuilder();
        for (Map.Entry<String, String> entry : cookies.entrySet()) {
            if (entry.getKey() == null || entry.getValue() == null) continue;
            if (sb.length() > 0) sb.append("; ");
            sb.append(entry.getKey()).append('=').append(entry.getValue());
        }
        return sb.toString();
    }

    private static void applyBrowserHeaders(
            @NonNull HttpURLConnection conn,
            @NonNull String acceptHeader,
            @Nullable Map<String, String> cookies
    ) {
        conn.setRequestProperty("Accept", acceptHeader);
        conn.setRequestProperty("Accept-Language", "en-US,en;q=0.9,id;q=0.8");
        conn.setRequestProperty("User-Agent", MOBILE_USER_AGENT);
        conn.setRequestProperty("Origin", "https://www.tiktok.com");
        conn.setRequestProperty("Referer", CLIENT_REFERER);
        String cookieHeader = formatCookieHeader(cookies);
        if (!cookieHeader.isEmpty()) {
            conn.setRequestProperty("Cookie", cookieHeader);
        }
    }

    static final class HttpTextResponse {
        final int httpStatus;
        @NonNull
        final String body;
        final boolean hadSetCookieHeader;
        final int receivedCookieCount;

        HttpTextResponse(int httpStatus, @NonNull String body) {
            this(httpStatus, body, false, 0);
        }

        HttpTextResponse(
                int httpStatus,
                @NonNull String body,
                boolean hadSetCookieHeader,
                int receivedCookieCount
        ) {
            this.httpStatus = httpStatus;
            this.body = body;
            this.hadSetCookieHeader = hadSetCookieHeader;
            this.receivedCookieCount = Math.max(0, receivedCookieCount);
        }
    }

    static final class CookieWarmUpOutcome {
        @NonNull
        final Map<String, String> cookies;
        @NonNull
        final CookieWarmUpDiagnostics diagnostics;

        CookieWarmUpOutcome(
                @NonNull Map<String, String> cookies,
                @NonNull CookieWarmUpDiagnostics diagnostics
        ) {
            this.cookies = cookies;
            this.diagnostics = diagnostics;
        }
    }

    private static boolean hasSetCookieHeader(@Nullable Map<String, List<String>> headers) {
        if (headers == null || headers.isEmpty()) return false;
        for (Map.Entry<String, List<String>> entry : headers.entrySet()) {
            String key = entry.getKey();
            if (key == null || !"set-cookie".equalsIgnoreCase(key)) continue;
            List<String> values = entry.getValue();
            if (values == null) continue;
            for (String v : values) {
                if (v != null && !v.trim().isEmpty()) {
                    return true;
                }
            }
        }
        return false;
    }

    @NonNull
    private static HttpTextResponse executeGetWithCookieCapture(
            @NonNull String initialUrl,
            @NonNull String acceptHeader,
            @NonNull Map<String, String> cookies,
            int maxBytes
    ) throws IOException {
        String currentUrl = initialUrl;
        boolean sawSetCookieHeader = false;
        Map<String, String> stageReceivedCookies = new LinkedHashMap<>();

        for (int redirect = 0; redirect <= MAX_REDIRECTS; redirect++) {
            HttpURLConnection conn = null;
            try {
                URL url = new URL(currentUrl);
                if (!"https".equalsIgnoreCase(url.getProtocol())) {
                    throw new IOException("Protokol HTTP tidak didukung; hanya HTTPS yang diizinkan.");
                }
                conn = (HttpURLConnection) url.openConnection();
                conn.setRequestMethod("GET");
                conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
                conn.setReadTimeout(READ_TIMEOUT_MS);
                conn.setInstanceFollowRedirects(false);
                applyBrowserHeaders(conn, acceptHeader, cookies);

                int httpCode = conn.getResponseCode();
                Map<String, List<String>> headerFields = conn.getHeaderFields();
                if (hasSetCookieHeader(headerFields)) {
                    sawSetCookieHeader = true;
                }
                Map<String, String> parsed = parseSetCookieHeadersInto(headerFields, cookies);
                if (!parsed.isEmpty()) {
                    stageReceivedCookies.putAll(parsed);
                }

                if (isRedirectStatus(httpCode) && redirect < MAX_REDIRECTS) {
                    String location = conn.getHeaderField("Location");
                    drainStreamQuietly(httpCode >= 400 ? conn.getErrorStream() : conn.getInputStream());
                    if (location == null || location.trim().isEmpty()) {
                        return new HttpTextResponse(
                                httpCode,
                                "",
                                sawSetCookieHeader || !stageReceivedCookies.isEmpty(),
                                stageReceivedCookies.size()
                        );
                    }
                    URL nextUrl = new URL(url, location.trim());
                    if (!"https".equalsIgnoreCase(nextUrl.getProtocol())) {
                        return new HttpTextResponse(
                                httpCode,
                                "",
                                sawSetCookieHeader || !stageReceivedCookies.isEmpty(),
                                stageReceivedCookies.size()
                        );
                    }
                    currentUrl = nextUrl.toString();
                    continue;
                }

                InputStream stream = httpCode >= 400 ? conn.getErrorStream() : conn.getInputStream();
                String body = stream != null ? readBoundedUtf8(stream, maxBytes) : "";
                return new HttpTextResponse(
                        httpCode,
                        body,
                        sawSetCookieHeader || !stageReceivedCookies.isEmpty(),
                        stageReceivedCookies.size()
                );
            } finally {
                if (conn != null) {
                    conn.disconnect();
                }
            }
        }
        throw new IOException("Terlalu banyak pengalihan HTTP.");
    }

    private static boolean isRedirectStatus(int httpCode) {
        return httpCode == 301 || httpCode == 302 || httpCode == 303 || httpCode == 307 || httpCode == 308;
    }

    private static void drainStreamQuietly(@Nullable InputStream stream) {
        if (stream == null) return;
        try {
            readBoundedUtf8(stream, 16 * 1024);
            stream.close();
        } catch (Exception ignored) {
            // Ignore drain failure on redirect responses.
        }
    }

    /**
     * TikTok issues an anonymous device cookie (commonly ttwid) from the public homepage
     * or public LIVE page. The cookie is used only in memory for this connection attempt;
     * no TikTok-app session cookies are read, logged, or persisted.
     */
    @NonNull
    static CookieWarmUpOutcome fetchAnonymousDeviceCookiesWithDiagnostics(
            @NonNull String normalizedUsername,
            @NonNull String deviceId,
            @NonNull CookieWarmUpRequester requester
    ) {
        final String htmlAccept = "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8";
        final int warmUpMaxBytes = 64 * 1024;
        Map<String, String> cookies = new LinkedHashMap<>();

        Integer homepageHttpStatus = 0;
        boolean homepageHasSetCookie = false;
        int homepageCookieCount = 0;
        try {
            HttpTextResponse homepageResp = requester.executeGet(
                    "https://www.tiktok.com/",
                    htmlAccept,
                    cookies,
                    warmUpMaxBytes
            );
            homepageHttpStatus = homepageResp.httpStatus;
            homepageHasSetCookie = homepageResp.hadSetCookieHeader || homepageResp.receivedCookieCount > 0;
            homepageCookieCount = homepageResp.receivedCookieCount;
        } catch (Exception ignored) {
            // Cookie warm-up is opportunistic; room resolution still proceeds without it.
        }
        boolean homepageHasTtwid = hasTtwidCookie(cookies);

        boolean livePageAttempted = false;
        Integer livePageHttpStatus = null;
        Boolean livePageHasSetCookie = null;
        Integer livePageCookieCount = null;
        Boolean livePageHasTtwid = null;

        if (!homepageHasTtwid && !normalizedUsername.isEmpty()) {
            livePageAttempted = true;
            livePageHttpStatus = 0;
            livePageHasSetCookie = false;
            livePageCookieCount = 0;
            try {
                String livePageUrl = buildLivePageUrl(normalizedUsername, deviceId);
                HttpTextResponse livePageResp = requester.executeGet(
                        livePageUrl,
                        htmlAccept,
                        cookies,
                        warmUpMaxBytes
                );
                livePageHttpStatus = livePageResp.httpStatus;
                livePageHasSetCookie = livePageResp.hadSetCookieHeader || livePageResp.receivedCookieCount > 0;
                livePageCookieCount = livePageResp.receivedCookieCount;
            } catch (Exception ignored) {
                // Single LIVE page warm-up is opportunistic; room resolution still proceeds without it.
            }
            livePageHasTtwid = hasTtwidCookie(cookies);
        }

        String finalResult = determineCookieWarmUpResult(
                homepageHttpStatus,
                homepageHasTtwid,
                livePageAttempted,
                livePageHttpStatus,
                livePageHasTtwid
        );
        CookieWarmUpDiagnostics diagnostics = new CookieWarmUpDiagnostics(
                homepageHttpStatus,
                homepageHasSetCookie,
                homepageCookieCount,
                homepageHasTtwid,
                livePageAttempted,
                livePageHttpStatus,
                livePageHasSetCookie,
                livePageCookieCount,
                livePageHasTtwid,
                finalResult
        );
        return new CookieWarmUpOutcome(cookies, diagnostics);
    }

    @NonNull
    static String determineCookieWarmUpResult(
            @Nullable Integer homepageHttpStatus,
            boolean homepageHasTtwid,
            boolean livePageAttempted,
            @Nullable Integer livePageHttpStatus,
            @Nullable Boolean livePageHasTtwid
    ) {
        if (homepageHasTtwid) {
            return "TTWID_FOUND_ON_HOMEPAGE";
        }
        boolean homepageSucceeded = homepageHttpStatus != null
                && homepageHttpStatus >= 200
                && homepageHttpStatus < 300;
        if (!livePageAttempted) {
            return homepageSucceeded ? "LIVE_PAGE_NOT_ATTEMPTED" : "WARMUP_FAILED";
        }
        if (Boolean.TRUE.equals(livePageHasTtwid)) {
            return "TTWID_FOUND_ON_LIVE_PAGE";
        }
        boolean livePageSucceeded = livePageHttpStatus != null
                && livePageHttpStatus >= 200
                && livePageHttpStatus < 300;
        if (!livePageSucceeded) {
            return "WARMUP_FAILED";
        }
        return "TTWID_NOT_FOUND";
    }

    private static boolean hasTtwidCookie(@Nullable Map<String, String> cookies) {
        if (cookies == null || cookies.isEmpty()) return false;
        for (Map.Entry<String, String> entry : cookies.entrySet()) {
            if (entry.getKey() != null && "ttwid".equalsIgnoreCase(entry.getKey().trim())) {
                String value = entry.getValue();
                return value != null && !value.trim().isEmpty();
            }
        }
        return false;
    }

    /**
     * Upaya oportunistik tambahan untuk memperoleh cookie anonim ttwid dari endpoint
     * publik https://www.tiktok.com/ttwid/check/ apabila warm-up halaman HTML belum
     * mengembalikan ttwid. Cookie hanya disimpan di memori sesi ini.
     */
    public static boolean tryFetchTtwidFromCheckEndpoint(
            @NonNull Map<String, String> cookies,
            @Nullable String deviceId
    ) {
        return tryFetchTtwidFromCheckEndpoint(cookies, deviceId, TikTokRoomResolver::executePostJsonWithCookieCapture);
    }

    static boolean tryFetchTtwidFromCheckEndpoint(
            @NonNull Map<String, String> cookies,
            @Nullable String deviceId,
            @NonNull TtwidPostRequester requester
    ) {
        if (hasTtwidCookie(cookies)) {
            return true;
        }
        try {
            JSONObject payload = new JSONObject();
            payload.put("region", "US");
            payload.put("aid", 1988);
            payload.put("service", "tiktok");
            payload.put("cb_url_prefix", "https://www.tiktok.com");
            payload.put("unionDomain", true);
            payload.put("need_sign_in_status", true);
            if (deviceId != null && DEVICE_ID_PATTERN.matcher(deviceId.trim()).matches()) {
                payload.put("did", deviceId.trim());
            }
            requester.executePostJson(TTWID_CHECK_ENDPOINT, payload.toString(), cookies, 16 * 1024);
        } catch (Exception ignored) {
            // Opportunistic check; failure does not crash session.
        }
        return hasTtwidCookie(cookies);
    }

    @NonNull
    private static HttpTextResponse executePostJsonWithCookieCapture(
            @NonNull String targetUrl,
            @NonNull String jsonPayload,
            @NonNull Map<String, String> cookies,
            int maxBytes
    ) throws IOException {
        HttpURLConnection conn = null;
        try {
            URL url = new URL(targetUrl);
            if (!"https".equalsIgnoreCase(url.getProtocol())) {
                throw new IOException("Protokol HTTP tidak didukung; hanya HTTPS yang diizinkan.");
            }
            conn = (HttpURLConnection) url.openConnection();
            conn.setRequestMethod("POST");
            conn.setDoOutput(true);
            conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
            conn.setReadTimeout(READ_TIMEOUT_MS);
            conn.setInstanceFollowRedirects(false);
            applyBrowserHeaders(conn, "application/json, text/plain, */*", cookies);
            conn.setRequestProperty("Content-Type", "application/json");
            byte[] bodyBytes = jsonPayload.getBytes(StandardCharsets.UTF_8);
            conn.setFixedLengthStreamingMode(bodyBytes.length);
            try (java.io.OutputStream os = conn.getOutputStream()) {
                os.write(bodyBytes);
                os.flush();
            }

            int httpCode = conn.getResponseCode();
            Map<String, List<String>> headerFields = conn.getHeaderFields();
            boolean sawSetCookie = hasSetCookieHeader(headerFields);
            Map<String, String> parsed = parseSetCookieHeadersInto(headerFields, cookies);
            InputStream stream = httpCode >= 400 ? conn.getErrorStream() : conn.getInputStream();
            String body = stream != null ? readBoundedUtf8(stream, maxBytes) : "";
            return new HttpTextResponse(
                    httpCode,
                    body,
                    sawSetCookie || !parsed.isEmpty(),
                    parsed.size()
            );
        } finally {
            if (conn != null) {
                conn.disconnect();
            }
        }
    }

    @NonNull
    private static Result withWarmUpDiagnosticsAndDeviceId(
            @NonNull Result result,
            @NonNull CookieWarmUpDiagnostics diagnostics,
            @NonNull String deviceId
    ) {
        return new Result(
                result.status,
                result.normalizedUsername,
                result.roomId,
                result.roomTitle,
                result.liveRoomStatus,
                result.httpStatus,
                result.message,
                result.sessionCookies,
                diagnostics,
                deviceId
        );
    }

    @NonNull
    public static Result resolve(@Nullable String rawUsername) {
        String normalized = normalizeUsername(rawUsername);
        if (normalized.isEmpty()) {
            return new Result(
                    Status.INVALID_INPUT,
                    "",
                    "",
                    "",
                    null,
                    0,
                    "Username TikTok tidak valid atau kosong.",
                    null
            );
        }

        String sessionDeviceId = generateRandomDeviceId();
        CookieWarmUpOutcome warmUp = fetchAnonymousDeviceCookiesWithDiagnostics(
                normalized,
                sessionDeviceId,
                TikTokRoomResolver::executeGetWithCookieCapture
        );
        Map<String, String> cookies = new LinkedHashMap<>(warmUp.cookies);
        LiveHtmlFallback htmlFallbackRunner = (user, cookieJar) ->
                resolveViaLiveHtmlPage(user, cookieJar, sessionDeviceId);

        return withWarmUpDiagnosticsAndDeviceId(
                resolveRoomLookupWithCookies(normalized, sessionDeviceId, cookies, htmlFallbackRunner),
                warmUp.diagnostics,
                sessionDeviceId
        );
    }

    @NonNull
    private static Result resolveRoomLookupWithCookies(
            @NonNull String normalized,
            @NonNull String sessionDeviceId,
            @NonNull Map<String, String> cookies,
            @NonNull LiveHtmlFallback htmlFallbackRunner
    ) {
        try {
            String urlStr = buildRoomLookupUrl(normalized, sessionDeviceId);
            HttpTextResponse response = executeGetWithCookieCapture(
                    urlStr,
                    "application/json, text/plain, */*",
                    cookies,
                    MAX_BODY_BYTES
            );
            int httpCode = response.httpStatus;
            String body = response.body;

            if (httpCode == 404) {
                // Do not classify from the API route alone: TikTok edge routes can be
                // unavailable independently of the public profile/LIVE page.
                Result htmlFallback = htmlFallbackRunner.resolve(normalized, cookies);
                if (htmlFallback != null) return htmlFallback;
                return new Result(
                        Status.ROOM_UNREADABLE,
                        normalized,
                        "",
                        "",
                        null,
                        httpCode,
                        "Endpoint lookup TikTok mengembalikan HTTP 404 dan halaman LIVE publik belum dapat diverifikasi.",
                        cookies
                );
            }

            if (httpCode == 401 || httpCode == 403 || httpCode == 429) {
                Result htmlFallback = htmlFallbackRunner.resolve(normalized, cookies);
                if (htmlFallback != null) {
                    return htmlFallback;
                }
                String reason = httpCode == 429
                        ? "Permintaan lookup room dibatasi sementara oleh TikTok (HTTP 429)."
                        : "TikTok menolak lookup room langsung (HTTP " + httpCode + ").";
                return new Result(
                        Status.ROOM_UNREADABLE,
                        normalized,
                        "",
                        "",
                        null,
                        httpCode,
                        reason,
                        cookies
                );
            }

            if (httpCode < 200 || httpCode >= 300) {
                return new Result(
                        Status.NETWORK_ERROR,
                        normalized,
                        "",
                        "",
                        null,
                        httpCode,
                        "Gagal menghubungi API room TikTok (HTTP " + httpCode + ").",
                        cookies
                );
            }

            String trimmed = body.trim();
            if (trimmed.isEmpty() || !trimmed.startsWith("{")) {
                Result htmlFallback = htmlFallbackRunner.resolve(normalized, cookies);
                if (htmlFallback != null) {
                    return htmlFallback;
                }
                return new Result(
                        Status.ROOM_UNREADABLE,
                        normalized,
                        "",
                        "",
                        null,
                        httpCode,
                        "Respons lookup room TikTok bukan JSON valid (kemungkinan tantangan verifikasi).",
                        cookies
                );
            }

            return evaluateApiJsonResponse(normalized, trimmed, httpCode, cookies, htmlFallbackRunner);
        } catch (IOException e) {
            return new Result(
                    Status.NETWORK_ERROR,
                    normalized,
                    "",
                    "",
                    null,
                    0,
                    "Gangguan jaringan saat resolve room TikTok: " + safeErrorMessage(e),
                    cookies
            );
        } catch (Exception e) {
            return new Result(
                    Status.ROOM_UNREADABLE,
                    normalized,
                    "",
                    "",
                    null,
                    0,
                    "Gagal membaca respons room TikTok: " + safeErrorMessage(e),
                    cookies
            );
        }
    }

    @Nullable
    static Integer extractApiStatusCode(@NonNull JSONObject root) {
        if (root.has("statusCode") && !root.isNull("statusCode")) {
            return root.optInt("statusCode");
        }
        if (root.has("status_code") && !root.isNull("status_code")) {
            return root.optInt("status_code");
        }
        return null;
    }

    @NonNull
    static Result evaluateApiJsonResponse(
            @NonNull String normalized,
            @NonNull String jsonBody,
            int httpCode,
            @NonNull Map<String, String> cookies,
            @NonNull LiveHtmlFallback htmlFallbackRunner
    ) {
        try {
            JSONObject root = new JSONObject(jsonBody);
            Integer apiStatus = extractApiStatusCode(root);
            JSONObject data = root.optJSONObject("data");
            JSONObject user = data != null ? data.optJSONObject("user") : null;
            JSONObject liveRoom = data != null ? data.optJSONObject("liveRoom") : null;

            // HTTP 200 tidak berarti sukses jika body API membawa statusCode non-nol.
            if (apiStatus != null && apiStatus != 0) {
                String msgLower = root.optString("message", "").toLowerCase(Locale.US);
                if (apiStatus == 10202 || msgLower.contains("not found") || msgLower.contains("doesn't exist")) {
                    return new Result(
                            Status.ACCOUNT_NOT_FOUND,
                            normalized,
                            "",
                            "",
                            null,
                            httpCode,
                            "Akun @" + normalized + " tidak ditemukan.",
                            cookies
                    );
                }
                Result htmlFallback = htmlFallbackRunner.resolve(normalized, cookies);
                if (htmlFallback != null && htmlFallback.status != Status.ROOM_UNREADABLE) {
                    return htmlFallback;
                }
                return new Result(
                        Status.ROOM_UNREADABLE,
                        normalized,
                        "",
                        "",
                        null,
                        httpCode,
                        "API room TikTok mengembalikan statusCode=" + apiStatus
                                + " untuk @" + normalized + "; halaman LIVE publik belum dapat memastikan room aktif.",
                        cookies
                );
            }

            if (data == null || (user == null && liveRoom == null)) {
                String msgLower = root.optString("message", "").toLowerCase(Locale.US);
                if (msgLower.contains("not found") || msgLower.contains("doesn't exist")) {
                    return new Result(
                            Status.ACCOUNT_NOT_FOUND,
                            normalized,
                            "",
                            "",
                            null,
                            httpCode,
                            "Akun @" + normalized + " tidak ditemukan.",
                            cookies
                    );
                }
                Result htmlFallback = htmlFallbackRunner.resolve(normalized, cookies);
                if (htmlFallback != null && htmlFallback.status != Status.ROOM_UNREADABLE) {
                    return htmlFallback;
                }
                return new Result(
                        Status.ROOM_UNREADABLE,
                        normalized,
                        "",
                        "",
                        null,
                        httpCode,
                        "Data room untuk @" + normalized + " tidak dapat dibaca (statusCode="
                                + (apiStatus != null ? apiStatus : 0) + ").",
                        cookies
                );
            }

            String roomId = firstNonEmptyRoomId(
                    liveRoom != null ? liveRoom.optString("roomId", "") : "",
                    user != null ? user.optString("roomId", "") : "",
                    data.optString("roomId", ""),
                    data.optString("room_id", "")
            );

            Integer liveRoomStatus = (liveRoom != null && liveRoom.has("status") && !liveRoom.isNull("status"))
                    ? liveRoom.optInt("status")
                    : null;
            String roomTitle = liveRoom != null ? liveRoom.optString("title", "") : "";

            if (roomId.isEmpty() || "0".equals(roomId)) {
                // api-live can return a valid user object while its liveRoom payload is stale or
                // incomplete. Check the public LIVE page before deciding the room state.
                Result htmlFallback = htmlFallbackRunner.resolve(normalized, cookies);
                if (htmlFallback != null && htmlFallback.status == Status.RESOLVED_LIVE) {
                    return htmlFallback;
                }
                if (liveRoomStatus != null && liveRoomStatus == 4) {
                    return new Result(
                            Status.NOT_LIVE,
                            normalized,
                            "",
                            roomTitle,
                            liveRoomStatus,
                            httpCode,
                            "@" + normalized + " saat ini tidak sedang LIVE (status=4; halaman publik tidak menunjukkan room aktif).",
                            cookies
                    );
                }
                return new Result(
                        Status.ROOM_UNREADABLE,
                        normalized,
                        "",
                        roomTitle,
                        liveRoomStatus,
                        httpCode,
                        "TikTok mengembalikan profil tanpa roomId yang dapat diverifikasi; status OFFLINE belum dapat dipastikan.",
                        cookies
                );
            }

            if (liveRoomStatus != null && liveRoomStatus == 4) {
                Result htmlFallback = htmlFallbackRunner.resolve(normalized, cookies);
                if (htmlFallback != null && htmlFallback.status == Status.RESOLVED_LIVE) {
                    return htmlFallback;
                }
                return new Result(
                        Status.NOT_LIVE,
                        normalized,
                        roomId,
                        roomTitle,
                        liveRoomStatus,
                        httpCode,
                        "@" + normalized + " saat ini tidak sedang LIVE (status=4 dan halaman LIVE publik tidak menunjukkan room aktif).",
                        cookies
                );
            }

            // Status yang tidak dikenal tidak boleh disamakan dengan OFFLINE. Coba bukti
            // independen dari halaman LIVE publik; jika tetap tidak jelas, laporkan unreadable.
            if (liveRoomStatus != null && liveRoomStatus != 2) {
                Result htmlFallback = htmlFallbackRunner.resolve(normalized, cookies);
                if (htmlFallback != null && htmlFallback.status == Status.RESOLVED_LIVE) {
                    return htmlFallback;
                }
                return new Result(
                        Status.ROOM_UNREADABLE,
                        normalized,
                        roomId,
                        roomTitle,
                        liveRoomStatus,
                        httpCode,
                        "Status room TikTok tidak terverifikasi (status=" + liveRoomStatus + "); halaman LIVE publik tidak mengonfirmasi room aktif.",
                        cookies
                );
            }

            String ownerUserId = extractOwnerUserId(user, liveRoom, data);

            return new Result(
                    Status.RESOLVED_LIVE,
                    normalized,
                    roomId,
                    roomTitle,
                    liveRoomStatus,
                    httpCode,
                    "Room LIVE ditemukan untuk @" + normalized + " (room_id=" + roomId + ").",
                    cookies,
                    null,
                    "",
                    ownerUserId
            );
        } catch (Exception e) {
            Result htmlFallback = htmlFallbackRunner.resolve(normalized, cookies);
            if (htmlFallback != null && htmlFallback.status != Status.ROOM_UNREADABLE) {
                return htmlFallback;
            }
            return new Result(
                    Status.ROOM_UNREADABLE,
                    normalized,
                    "",
                    "",
                    null,
                    httpCode,
                    "Gagal mem-parsing respons JSON room TikTok.",
                    cookies
            );
        }
    }

    /**
     * Cadangan resolusi halaman publik https://www.tiktok.com/@<username>/live apabila
     * endpoint JSON api-live/user/room/ dibatasi (401/403/429), mengembalikan statusCode error,
     * atau mengembalikan respons non-JSON.
     */
    @Nullable
    private static Result resolveViaLiveHtmlPage(
            @NonNull String normalized,
            @NonNull Map<String, String> cookies,
            @NonNull String sessionDeviceId
    ) {
        try {
            String urlStr = buildLivePageUrl(normalized, sessionDeviceId);
            HttpTextResponse response = executeGetWithCookieCapture(
                    urlStr,
                    "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
                    cookies,
                    MAX_HTML_BYTES
            );
            int httpCode = response.httpStatus;
            if (httpCode == 404) {
                return new Result(
                        Status.ACCOUNT_NOT_FOUND,
                        normalized,
                        "",
                        "",
                        null,
                        httpCode,
                        "Akun @" + normalized + " tidak ditemukan di TikTok (HTTP 404).",
                        cookies
                );
            }
            if (httpCode < 200 || httpCode >= 300 || response.body.isEmpty()) {
                return null;
            }

            return parseLiveHtmlResponse(normalized, response.body, httpCode, cookies);
        } catch (Exception ignored) {
            return null;
        }
    }

    @Nullable
    static Result parseLiveHtmlResponse(
            @NonNull String normalized,
            @NonNull String html,
            int httpCode,
            @NonNull Map<String, String> cookies
    ) {
        if (html.isEmpty()) {
            return null;
        }

        // 1. Coba parse SIGI_STATE JSON
        Matcher sigiMatcher = SIGI_STATE_PATTERN.matcher(html);
        if (sigiMatcher.find()) {
            String jsonRaw = sigiMatcher.group(1);
            if (jsonRaw != null && !jsonRaw.trim().isEmpty()) {
                Result parsed = parseSigiOrUniversalJson(normalized, jsonRaw.trim(), httpCode, cookies);
                if (parsed != null && parsed.status != Status.ROOM_UNREADABLE) {
                    return parsed;
                }
            }
        }

        // 2. Coba parse __UNIVERSAL_DATA_FOR_REHYDRATION__ JSON
        Matcher univMatcher = UNIVERSAL_DATA_PATTERN.matcher(html);
        if (univMatcher.find()) {
            String jsonRaw = univMatcher.group(1);
            if (jsonRaw != null && !jsonRaw.trim().isEmpty()) {
                Result parsed = parseSigiOrUniversalJson(normalized, jsonRaw.trim(), httpCode, cookies);
                if (parsed != null && parsed.status != Status.ROOM_UNREADABLE) {
                    return parsed;
                }
            }
        }

        // 3. Cari roomId di dalam blok liveRoomUserInfo / liveRoom
        int liveAnchor = html.indexOf("liveRoomUserInfo");
        if (liveAnchor < 0) liveAnchor = html.indexOf("liveRoom");
        if (liveAnchor >= 0) {
            int end = Math.min(html.length(), liveAnchor + 4096);
            String slice = html.substring(liveAnchor, end);
            Matcher rm = ROOM_ID_PATTERN.matcher(slice);
            if (rm.find()) {
                String foundRoomId = firstNonEmptyRoomId(rm.group(1));
                if (!foundRoomId.isEmpty()) {
                    String foundOwnerId = "";
                    Matcher om = OWNER_ID_PATTERN.matcher(slice);
                    if (om.find()) {
                        foundOwnerId = firstNonEmptyRoomId(om.group(1));
                    }
                    return new Result(
                            Status.RESOLVED_LIVE,
                            normalized,
                            foundRoomId,
                            "",
                            null,
                            httpCode,
                            "Room LIVE ditemukan via halaman publik @" + normalized + " (room_id=" + foundRoomId + ").",
                            cookies,
                            null,
                            "",
                            foundOwnerId
                    );
                }
            }
        }

        return null;
    }

    @Nullable
    static Result parseSigiOrUniversalJson(
            @NonNull String normalized,
            @NonNull String jsonStr,
            int httpCode,
            @NonNull Map<String, String> cookies
    ) {
        try {
            JSONObject root = new JSONObject(jsonStr);
            JSONObject liveRoomObj = null;
            JSONObject userObj = null;

            JSONObject liveRoomSection = root.optJSONObject("LiveRoom");
            if (liveRoomSection != null) {
                JSONObject info = liveRoomSection.optJSONObject("liveRoomUserInfo");
                if (info != null) {
                    JSONObject candidateUser = info.optJSONObject("user");
                    JSONObject candidateLiveRoom = info.optJSONObject("liveRoom");
                    if (candidateUser != null) userObj = candidateUser;
                    if (candidateLiveRoom != null) liveRoomObj = candidateLiveRoom;
                }
            }

            if (liveRoomObj == null) {
                JSONObject defaultScope = root.optJSONObject("__DEFAULT_SCOPE__");
                if (defaultScope != null) {
                    JSONObject liveDetail = defaultScope.optJSONObject("webapp.live-detail");
                    if (liveDetail != null) {
                        JSONObject roomInfo = liveDetail.optJSONObject("roomInfo");
                        if (roomInfo != null) {
                            liveRoomObj = roomInfo;
                            JSONObject anchor = roomInfo.optJSONObject("anchor");
                            if (anchor != null) {
                                userObj = anchor;
                            }
                        } else {
                            JSONObject candidateLiveRoom = liveDetail.optJSONObject("liveRoom");
                            if (candidateLiveRoom != null) {
                                liveRoomObj = candidateLiveRoom;
                            }
                        }
                    }
                    if (firstNonEmptyRoomId(
                            liveRoomObj != null ? liveRoomObj.optString("roomId", "") : "",
                            liveRoomObj != null ? liveRoomObj.optString("id", "") : "",
                            userObj != null ? userObj.optString("roomId", "") : ""
                    ).isEmpty()) {
                        JSONObject userDetail = defaultScope.optJSONObject("webapp.user-detail");
                        JSONObject userInfo = userDetail != null ? userDetail.optJSONObject("userInfo") : null;
                        if (userInfo != null) {
                            JSONObject candidateUser = userInfo.optJSONObject("user");
                            JSONObject candidateLiveRoom = userInfo.optJSONObject("liveRoom");
                            if (candidateUser != null) {
                                userObj = candidateUser;
                            }
                            if (candidateLiveRoom != null) {
                                liveRoomObj = candidateLiveRoom;
                            }
                        }
                    }
                }
            }

            if (liveRoomObj == null && userObj == null) {
                return null;
            }

            String roomId = firstNonEmptyRoomId(
                    liveRoomObj != null ? liveRoomObj.optString("roomId", "") : "",
                    liveRoomObj != null ? liveRoomObj.optString("id", "") : "",
                    userObj != null ? userObj.optString("roomId", "") : ""
            );
            Integer liveStatus = (liveRoomObj != null && liveRoomObj.has("status") && !liveRoomObj.isNull("status"))
                    ? liveRoomObj.optInt("status")
                    : null;
            String title = liveRoomObj != null ? liveRoomObj.optString("title", "") : "";

            if (roomId.isEmpty()) {
                // A user profile without a roomId is not proof that the streamer is offline.
                // Keep the result unreadable so the independent connector fallback can verify it.
                return new Result(
                        Status.ROOM_UNREADABLE,
                        normalized,
                        "",
                        title,
                        liveStatus,
                        httpCode,
                        "Halaman LIVE TikTok tidak memberikan roomId yang dapat diverifikasi.",
                        cookies
                );
            }
            if (liveStatus != null && liveStatus == 4) {
                return new Result(
                        Status.NOT_LIVE,
                        normalized,
                        roomId,
                        title,
                        liveStatus,
                        httpCode,
                        "@" + normalized + " saat ini tidak sedang LIVE (status=4).",
                        cookies
                );
            }
            if (liveStatus != null && liveStatus != 2) {
                return new Result(
                        Status.ROOM_UNREADABLE,
                        normalized,
                        roomId,
                        title,
                        liveStatus,
                        httpCode,
                        "Status room TikTok tidak terverifikasi (status=" + liveStatus + ").",
                        cookies
                );
            }

            String ownerUserId = extractOwnerUserId(userObj, liveRoomObj, null);

            return new Result(
                    Status.RESOLVED_LIVE,
                    normalized,
                    roomId,
                    title,
                    liveStatus,
                    httpCode,
                    "Room LIVE ditemukan untuk @" + normalized + " (room_id=" + roomId + ").",
                    cookies,
                    null,
                    "",
                    ownerUserId
            );
        } catch (Exception ignored) {
            return null;
        }
    }

    @NonNull
    public static String buildInitialWebcastFetchUrl(
            @NonNull String roomId,
            @Nullable String deviceId,
            @Nullable String cursor,
            @Nullable String internalExt,
            long lastRttMs
    ) {
        String cleanRoomId = roomId.trim();
        if (cleanRoomId.isEmpty()) {
            throw new IllegalArgumentException("room_id kosong saat membentuk URL webcast/im/fetch.");
        }
        String effectiveDeviceId = (deviceId != null && DEVICE_ID_PATTERN.matcher(deviceId.trim()).matches())
                ? deviceId.trim()
                : "";
        String safeCursor = cursor != null ? cursor.trim() : "";
        String safeInternalExt = internalExt != null ? internalExt.trim() : "";
        long safeLastRtt = Math.max(0L, lastRttMs);

        StringBuilder urlSb = new StringBuilder(WEBCAST_IM_FETCH_ENDPOINT);
        urlSb.append("?aid=1988");
        urlSb.append("&app_language=en");
        urlSb.append("&app_name=tiktok_web");
        urlSb.append("&browser_language=en-US");
        urlSb.append("&browser_name=").append(urlEncodeRfc3986(CLIENT_BROWSER_NAME));
        urlSb.append("&browser_platform=").append(urlEncodeRfc3986(CLIENT_BROWSER_PLATFORM));
        urlSb.append("&browser_version=").append(urlEncodeRfc3986(CLIENT_BROWSER_VERSION));
        urlSb.append("&cookie_enabled=true");
        urlSb.append("&cursor=").append(urlEncodeRfc3986(safeCursor));
        if (!effectiveDeviceId.isEmpty()) {
            urlSb.append("&device_id=").append(effectiveDeviceId);
            urlSb.append("&did=").append(effectiveDeviceId);
        }
        urlSb.append("&device_platform=").append(CLIENT_DEVICE_PLATFORM);
        urlSb.append("&did_rule=3");
        urlSb.append("&fetch_rule=1");
        urlSb.append("&identity=audience");
        urlSb.append("&internal_ext=").append(urlEncodeRfc3986(safeInternalExt));
        urlSb.append("&last_rtt=").append(safeLastRtt);
        urlSb.append("&live_id=12");
        urlSb.append("&os=").append(CLIENT_OS);
        urlSb.append("&resp_content_type=protobuf");
        urlSb.append("&room_id=").append(urlEncodeRfc3986(cleanRoomId));
        urlSb.append("&screen_height=800");
        urlSb.append("&screen_width=360");
        urlSb.append("&tz_name=UTC");
        urlSb.append("&version_code=180800");
        return urlSb.toString();
    }

    /**
     * Melakukan panggilan awal https://webcast.tiktok.com/webcast/im/fetch/ untuk memperoleh
     * cursor, internalExt, routeParams (imprp/wrss), pushServer, heartbeatDurationMs, dan
     * cookie sesi (seperti ttwid) sebelum membuka koneksi Direct WebSocket.
     */
    @NonNull
    public static InitialFetchResult fetchInitialWebcastResponse(
            @NonNull String roomId,
            @Nullable Map<String, String> existingCookies
    ) {
        return fetchInitialWebcastResponse(roomId, null, existingCookies, null, null, 0L);
    }

    @NonNull
    public static InitialFetchResult fetchInitialWebcastResponse(
            @NonNull String roomId,
            @Nullable String deviceId,
            @Nullable Map<String, String> existingCookies
    ) {
        return fetchInitialWebcastResponse(roomId, deviceId, existingCookies, null, null, 0L);
    }

    @NonNull
    public static InitialFetchResult fetchInitialWebcastResponse(
            @NonNull String roomId,
            @Nullable String deviceId,
            @Nullable Map<String, String> existingCookies,
            @Nullable String cursor,
            @Nullable String internalExt,
            long lastRttMs
    ) {
        String cleanRoomId = roomId.trim();
        Map<String, String> mergedCookies = existingCookies != null
                ? new LinkedHashMap<>(existingCookies)
                : new LinkedHashMap<>();
        if (cleanRoomId.isEmpty()) {
            return new InitialFetchResult(
                    false,
                    0,
                    "room_id kosong saat memanggil webcast/im/fetch.",
                    null,
                    mergedCookies,
                    0L
            );
        }

        HttpURLConnection conn = null;
        long startMs = System.currentTimeMillis();
        try {
            String fetchUrl = buildInitialWebcastFetchUrl(
                    cleanRoomId, deviceId, cursor, internalExt, lastRttMs
            );
            URL url = new URL(fetchUrl);
            conn = (HttpURLConnection) url.openConnection();
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
            conn.setReadTimeout(READ_TIMEOUT_MS);
            conn.setInstanceFollowRedirects(true);
            applyBrowserHeaders(
                    conn,
                    "application/x-protobuf, application/octet-stream, */*",
                    mergedCookies
            );

            int httpCode = conn.getResponseCode();
            long rttMs = Math.max(1L, System.currentTimeMillis() - startMs);
            parseSetCookieHeadersInto(conn.getHeaderFields(), mergedCookies);

            InputStream stream = httpCode >= 400 ? conn.getErrorStream() : conn.getInputStream();
            byte[] body = stream != null ? readBoundedBytes(stream, MAX_BODY_BYTES) : new byte[0];

            if (httpCode < 200 || httpCode >= 300) {
                return new InitialFetchResult(
                        false,
                        httpCode,
                        "TikTok webcast/im/fetch ditolak server (HTTP " + httpCode + ").",
                        null,
                        mergedCookies,
                        rttMs
                );
            }

            if (body.length == 0) {
                return new InitialFetchResult(
                        false,
                        httpCode,
                        "TikTok webcast/im/fetch mengembalikan respons kosong.",
                        null,
                        mergedCookies,
                        rttMs
                );
            }

            TikTokWebcastDecoder.DecodedResponse decoded = TikTokWebcastDecoder.decodeEulerFetchBody(body);
            boolean hasHandshakeParams = !decoded.cursor.isEmpty()
                    || !decoded.internalExt.isEmpty()
                    || !decoded.pushServer.isEmpty()
                    || !decoded.events.isEmpty();

            if (!hasHandshakeParams) {
                return new InitialFetchResult(
                        false,
                        httpCode,
                        "Respons webcast/im/fetch tidak memuat cursor maupun parameter pushServer.",
                        decoded,
                        mergedCookies,
                        rttMs
                );
            }

            return new InitialFetchResult(
                    true,
                    httpCode,
                    "Bootstrap webcast/im/fetch berhasil.",
                    decoded,
                    mergedCookies,
                    rttMs
            );
        } catch (IOException e) {
            return new InitialFetchResult(
                    false,
                    0,
                    "Gangguan jaringan pada webcast/im/fetch: " + safeErrorMessage(e),
                    null,
                    mergedCookies,
                    Math.max(1L, System.currentTimeMillis() - startMs)
            );
        } catch (Exception e) {
            return new InitialFetchResult(
                    false,
                    0,
                    "Gagal memproses respons webcast/im/fetch: " + safeErrorMessage(e),
                    null,
                    mergedCookies,
                    Math.max(1L, System.currentTimeMillis() - startMs)
            );
        } finally {
            if (conn != null) {
                conn.disconnect();
            }
        }
    }

    @NonNull
    private static String extractOwnerUserId(
            @Nullable JSONObject userObj,
            @Nullable JSONObject liveRoomObj,
            @Nullable JSONObject dataObj
    ) {
        JSONObject nestedOwner = liveRoomObj != null ? liveRoomObj.optJSONObject("owner") : null;
        JSONObject nestedAnchor = liveRoomObj != null ? liveRoomObj.optJSONObject("anchor") : null;
        return firstNonEmptyRoomId(
                userObj != null ? userObj.optString("idStr", "") : "",
                userObj != null ? userObj.optString("id", "") : "",
                userObj != null ? userObj.optString("userId", "") : "",
                userObj != null ? userObj.optString("uid", "") : "",
                liveRoomObj != null ? liveRoomObj.optString("ownerUserId", "") : "",
                liveRoomObj != null ? liveRoomObj.optString("owner_user_id", "") : "",
                liveRoomObj != null ? liveRoomObj.optString("anchorId", "") : "",
                nestedOwner != null ? nestedOwner.optString("idStr", "") : "",
                nestedOwner != null ? nestedOwner.optString("id", "") : "",
                nestedOwner != null ? nestedOwner.optString("userId", "") : "",
                nestedAnchor != null ? nestedAnchor.optString("idStr", "") : "",
                nestedAnchor != null ? nestedAnchor.optString("id", "") : "",
                dataObj != null ? dataObj.optString("ownerUserId", "") : "",
                dataObj != null ? dataObj.optString("owner_user_id", "") : ""
        );
    }

    @NonNull
    private static String firstNonEmptyRoomId(String... candidates) {
        if (candidates == null) return "";
        for (String c : candidates) {
            if (c == null) continue;
            String t = c.trim();
            if (t.isEmpty() || "null".equalsIgnoreCase(t) || "0".equals(t)) continue;
            return t;
        }
        return "";
    }

    @NonNull
    private static byte[] readBoundedBytes(@NonNull InputStream in, int maxBytes) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buf = new byte[4096];
        int total = 0;
        int read;
        while ((read = in.read(buf)) != -1) {
            int allowed = Math.min(read, maxBytes - total);
            if (allowed > 0) {
                out.write(buf, 0, allowed);
                total += allowed;
            }
            if (total >= maxBytes) break;
        }
        return out.toByteArray();
    }

    @NonNull
    private static String readBoundedUtf8(@NonNull InputStream in, int maxBytes) throws IOException {
        return new String(readBoundedBytes(in, maxBytes), StandardCharsets.UTF_8);
    }

    @NonNull
    private static String safeErrorMessage(@NonNull Throwable t) {
        String msg = t.getMessage();
        return (msg != null && !msg.trim().isEmpty()) ? msg.trim() : t.getClass().getSimpleName();
    }
}
