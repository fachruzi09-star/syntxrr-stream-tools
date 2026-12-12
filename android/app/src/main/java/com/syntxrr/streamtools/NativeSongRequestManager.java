package com.syntxrr.streamtools;

import android.content.Context;
import android.os.Handler;
import android.os.Looper;
import android.util.Base64;
import android.util.Log;

import androidx.annotation.NonNull;
import androidx.annotation.Nullable;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.SocketTimeoutException;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Comparator;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.Executor;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicLong;
import java.util.regex.Pattern;

/**
 * NativeSongRequestManager
 *
 * Engine pemrosesan Song Request Mode A berbasis Java native saat WebView berada di
 * latar belakang / disuspend oleh Android (misalnya ketika streamer berpindah ke aplikasi
 * TikTok LIVE resmi).
 *
 * Fitur yang didukung penuh di background:
 *  - Parsing & deduplikasi command chat TikTok LIVE: `!play`, `!sr`, `!songrequest`,
 *    `!next`, `!skip`, `!queue`, `!np`
 *  - Penegakan kepemilikan room terverifikasi untuk `!next` / `!skip`
 *    (mencocokkan sender userId terhadap TikTokLiveConnector.getRoomOwnerUserId())
 *  - Pencarian lagu off-thread pada katalog CC terbuka & backend resmi yang terkonfigurasi:
 *      1. Custom Backend JSON (`/api/music/search`) bila backendUrl diisi
 *      2. Jamendo v3 API bila jamendoClientId diisi & commercial cleared
 *      3. Audius Open CC Discovery API (`/v1/tracks/search` dengan validasi lisensi
 *         CC0 / CC BY / CC BY-SA, `is_streamable=true`, `!is_delete`, `!is_stream_gated`,
 *         durasi >= 45 detik)
 *      4. Internet Archive Open CC Audio & Wikimedia Commons CC Audio (durasi >= 45 detik)
 *  - Antrean terkelola, pemutaran lagu jarak jauh maupun audio lokal ter-stage via
 *    {@link NativeMusicPlayer}, auto-advance saat trek selesai, dan sinkronisasi panel
 *    Music ke {@link FloatingHudManager} serta rekonsiliasi state ke JS ketika WebView
 *    kembali interaktif.
 */
public class NativeSongRequestManager {

    private static final String TAG = "NativeSongReqMgr";
    private static final int HTTP_TIMEOUT_MS = 8000;
    private static final long MIN_DURATION_SEC = 45L;
    private static final long MIN_DURATION_MS = MIN_DURATION_SEC * 1000L;
    private static final int MAX_SEEN_COMMANDS = 512;
    private static final int MAX_HISTORY_ENTRIES = 40;
    private static final String AUDIUS_APP_NAME = "SYNTXRR_STREAM";

    static final String NATIVE_LOCAL_URI_PREFIX = "native-local://";
    private static final String STAGED_AUDIO_SUBDIR = "song_request_audio";
    static final int MAX_LOCAL_AUDIO_BYTES = 25 * 1024 * 1024; // 25 MB per track
    static final long MAX_STAGED_STORAGE_BYTES = 150L * 1024L * 1024L; // 150 MB total cache
    private static final long STAGED_PRUNE_GRACE_MS = 30_000L;

    private static final Pattern CC_URL_ZERO = Pattern.compile("^/publicdomain/zero/1\\.0/?$", Pattern.CASE_INSENSITIVE);
    private static final Pattern CC_URL_BY = Pattern.compile("^/licenses/by/(1\\.0|2\\.0|2\\.1|2\\.5|3\\.0|4\\.0)/?$", Pattern.CASE_INSENSITIVE);
    private static final Pattern CC_URL_BY_SA = Pattern.compile("^/licenses/by-sa/(1\\.0|2\\.0|2\\.1|2\\.5|3\\.0|4\\.0)/?$", Pattern.CASE_INSENSITIVE);
    private static final Pattern CC_URL_PDM = Pattern.compile("^/publicdomain/mark/1\\.0/?$", Pattern.CASE_INSENSITIVE);
    private static final Pattern SAFE_LOCAL_ASSET_KEY = Pattern.compile("^[a-zA-Z0-9_-]{1,96}$");
    private static final String[] ALLOWED_LOCAL_EXTENSIONS = {
            "mp3", "m4a", "aac", "ogg", "opus", "wav", "flac", "webm"
    };

    static final class HttpJsonResponse {
        final int statusCode;
        @Nullable
        final JSONObject body;

        HttpJsonResponse(int statusCode, @Nullable JSONObject body) {
            this.statusCode = statusCode;
            this.body = body;
        }
    }

    static final class CatalogProviderException extends Exception {
        final String providerName;
        final int httpStatus;
        final boolean retryableServiceFailure;

        CatalogProviderException(
                @NonNull String providerName,
                int httpStatus,
                boolean retryableServiceFailure,
                @NonNull String message
        ) {
            super(message);
            this.providerName = providerName;
            this.httpStatus = httpStatus;
            this.retryableServiceFailure = retryableServiceFailure;
        }
    }

    interface HttpJsonTransport {
        @NonNull
        HttpJsonResponse getJson(@NonNull String urlString) throws IOException;
    }

    interface MusicPlayerGateway {
        void setBackgroundEventListener(@Nullable NativeMusicPlayer.OnMusicEventListener listener);

        boolean playUri(
                @NonNull String trackId,
                @NonNull String title,
                @NonNull String artist,
                @NonNull String sourceUri,
                float volume,
                long minimumDurationMs
        );

        void stop();

        @Nullable
        NativeMusicPlayer.MusicSnapshot getStatus();

        boolean isMuted();

        float getVolume();
    }

    interface MainThreadPoster {
        void post(@NonNull Runnable action);
    }

    interface LiveRoomContext {
        boolean isLiveConnected();

        @NonNull
        String getRoomOwnerUserId();

        @NonNull
        String getRoomId();
    }

    interface InteractiveStateSupplier {
        boolean isJsInteractive();
    }

    static final class LocalStagingResult {
        final boolean staged;
        @NonNull
        final String assetKey;
        @NonNull
        final String nativeUri;
        final long sizeBytes;
        @NonNull
        final String mimeType;
        @NonNull
        final String error;

        LocalStagingResult(
                boolean staged,
                @NonNull String assetKey,
                @NonNull String nativeUri,
                long sizeBytes,
                @NonNull String mimeType,
                @NonNull String error
        ) {
            this.staged = staged;
            this.assetKey = assetKey;
            this.nativeUri = nativeUri;
            this.sizeBytes = sizeBytes;
            this.mimeType = mimeType;
            this.error = error;
        }
    }

    static final class CatalogSearchResult {
        @NonNull
        final List<NativeQueueItem> items;
        @NonNull
        final List<CatalogProviderException> providerFailures;

        CatalogSearchResult(
                @NonNull List<NativeQueueItem> items,
                @NonNull List<CatalogProviderException> providerFailures
        ) {
            this.items = items;
            this.providerFailures = providerFailures;
        }
    }

    static final class NativeQueueItem {
        final String id;
        final String title;
        final String artist;
        final String provider;
        final String providerTrackId;
        final String sourceType;
        final String url;
        final String mimeType;
        final long durationSec;
        final String requester;
        final String requesterUserId;
        final String licenseType;
        final String attribution;
        final String externalUrl;
        final long requestedAtMs;
        final String localAssetId;
        final String localSessionTrackId;
        final String localAssetKey;

        NativeQueueItem(
                @NonNull String id,
                @NonNull String title,
                @NonNull String artist,
                @NonNull String provider,
                @NonNull String providerTrackId,
                @NonNull String sourceType,
                @NonNull String url,
                @NonNull String mimeType,
                long durationSec,
                @NonNull String requester,
                @NonNull String requesterUserId,
                @NonNull String licenseType,
                @NonNull String attribution,
                @NonNull String externalUrl,
                long requestedAtMs
        ) {
            this(
                    id,
                    title,
                    artist,
                    provider,
                    providerTrackId,
                    sourceType,
                    url,
                    mimeType,
                    durationSec,
                    requester,
                    requesterUserId,
                    licenseType,
                    attribution,
                    externalUrl,
                    requestedAtMs,
                    "",
                    "",
                    ""
            );
        }

        NativeQueueItem(
                @NonNull String id,
                @NonNull String title,
                @NonNull String artist,
                @NonNull String provider,
                @NonNull String providerTrackId,
                @NonNull String sourceType,
                @NonNull String url,
                @NonNull String mimeType,
                long durationSec,
                @NonNull String requester,
                @NonNull String requesterUserId,
                @NonNull String licenseType,
                @NonNull String attribution,
                @NonNull String externalUrl,
                long requestedAtMs,
                @NonNull String localAssetId,
                @NonNull String localSessionTrackId,
                @NonNull String localAssetKey
        ) {
            this.id = id;
            this.title = title;
            this.artist = artist;
            this.provider = provider;
            this.providerTrackId = providerTrackId;
            this.sourceType = sourceType;
            this.url = url;
            this.mimeType = mimeType;
            this.durationSec = durationSec;
            this.requester = requester;
            this.requesterUserId = requesterUserId;
            this.licenseType = licenseType;
            this.attribution = attribution;
            this.externalUrl = externalUrl;
            this.requestedAtMs = requestedAtMs;
            this.localAssetId = localAssetId;
            this.localSessionTrackId = localSessionTrackId;
            this.localAssetKey = localAssetKey;
        }

        boolean isLocalStagedAsset() {
            return !localAssetKey.isEmpty()
                    || "authorized_local_asset".equals(sourceType)
                    || "local_authorized".equals(provider)
                    || url.startsWith(NATIVE_LOCAL_URI_PREFIX);
        }

        @NonNull
        JSONObject toJson() throws JSONException {
            JSONObject obj = new JSONObject();
            obj.put("id", id);
            obj.put("title", title);
            obj.put("artist", artist);
            obj.put("provider", provider);
            obj.put("providerTrackId", providerTrackId);
            obj.put("sourceType", sourceType);
            obj.put("url", url);
            obj.put("mimeType", mimeType);
            obj.put("durationSec", durationSec);
            obj.put("requester", requester);
            obj.put("requesterUserId", requesterUserId);
            obj.put("licenseType", licenseType);
            obj.put("attribution", attribution);
            obj.put("externalUrl", externalUrl);
            obj.put("requestedAt", requestedAtMs);
            if (!localAssetId.isEmpty()) obj.put("localAssetId", localAssetId);
            if (!localSessionTrackId.isEmpty()) obj.put("localSessionTrackId", localSessionTrackId);
            if (!localAssetKey.isEmpty()) obj.put("localAssetKey", localAssetKey);
            return obj;
        }

        @Nullable
        static NativeQueueItem fromJson(@Nullable JSONObject obj) {
            return fromJson(obj, null);
        }

        @Nullable
        static NativeQueueItem fromJson(@Nullable JSONObject obj, @Nullable File stagedAudioDir) {
            if (obj == null) return null;
            String id = obj.optString("id", "").trim();
            String title = obj.optString("title", "").trim();
            String url = obj.optString("url", "").trim();
            if (id.isEmpty() || title.isEmpty() || url.isEmpty()) return null;

            String provider = obj.optString("provider", "open_cc").trim();
            String sourceType = obj.optString("sourceType", "open_cc").trim();
            long dur = Math.max(0L, obj.optLong("durationSec", 0L));

            if (url.startsWith(NATIVE_LOCAL_URI_PREFIX)) {
                String keyFromUrl = extractSafeLocalAssetKey(url);
                if (keyFromUrl.isEmpty()) return null;
                String explicitKey = obj.optString("localAssetKey", "").trim();
                if (!explicitKey.isEmpty() && !explicitKey.equals(keyFromUrl)) return null;
                if (stagedAudioDir != null && resolveExistingStagedAudioFile(stagedAudioDir, keyFromUrl) == null) {
                    return null;
                }
                String localAssetId = obj.optString("localAssetId", "").trim();
                String localSessionTrackId = obj.optString("localSessionTrackId", "").trim();
                if (localAssetId.isEmpty() && keyFromUrl.startsWith("studio_")) {
                    localAssetId = keyFromUrl.substring("studio_".length());
                }
                if (localSessionTrackId.isEmpty() && keyFromUrl.startsWith("session_")) {
                    localSessionTrackId = keyFromUrl.substring("session_".length());
                }
                if (localAssetId.isEmpty() && localSessionTrackId.isEmpty()) {
                    return null;
                }
                return new NativeQueueItem(
                        id,
                        title,
                        obj.optString("artist", "Local Audio").trim(),
                        provider.isEmpty() ? "local_authorized" : provider,
                        obj.optString("providerTrackId", id),
                        "authorized_local_asset",
                        NATIVE_LOCAL_URI_PREFIX + keyFromUrl,
                        obj.optString("mimeType", "audio/mpeg"),
                        dur,
                        obj.optString("requester", "Viewer"),
                        obj.optString("requesterUserId", ""),
                        obj.optString("licenseType", "Local Authorized Asset"),
                        obj.optString("attribution", ""),
                        obj.optString("externalUrl", ""),
                        obj.optLong("requestedAt", System.currentTimeMillis()),
                        localAssetId,
                        localSessionTrackId,
                        keyFromUrl
                );
            }

            // Hanya URL http/https langsung yang dapat diputar sebagai sumber remote
            if (!isDirectPlayableUrl(url)) return null;
            if (dur > 0 && dur < MIN_DURATION_SEC) return null;
            return new NativeQueueItem(
                    id,
                    title,
                    obj.optString("artist", "Unknown Artist").trim(),
                    provider,
                    obj.optString("providerTrackId", id),
                    sourceType,
                    url,
                    obj.optString("mimeType", "audio/mpeg"),
                    dur,
                    obj.optString("requester", "Viewer"),
                    obj.optString("requesterUserId", ""),
                    obj.optString("licenseType", "Creative Commons"),
                    obj.optString("attribution", ""),
                    obj.optString("externalUrl", ""),
                    obj.optLong("requestedAt", System.currentTimeMillis())
            );
        }
    }

    static final class CommandDecision {
        final boolean handled;
        final String stage;
        final String reason;

        CommandDecision(boolean handled, @NonNull String stage, @NonNull String reason) {
            this.handled = handled;
            this.stage = stage;
            this.reason = reason;
        }
    }

    @Nullable
    private final Context mAppContext;
    @NonNull
    private final File mStagedAudioDir;
    @NonNull
    private final MainThreadPoster mMainPoster;
    @NonNull
    private final Executor mExecutor;
    @NonNull
    private final HttpJsonTransport mHttpTransport;
    @NonNull
    private final MusicPlayerGateway mPlayerGateway;
    @NonNull
    private final InteractiveStateSupplier mInteractiveSupplier;
    private final boolean mUseAndroidLog;
    private final Object mLock = new Object();
    private final AtomicLong mTrackIdSeq = new AtomicLong(1L);

    // Policy & catalog config synced from JS
    private boolean mEnabled = true;
    private int mMaxQueueSize = 5;
    private int mCooldownSec = 15;
    private boolean mAllowHostOverride = true;
    private boolean mAudioMuted = false;
    private float mVolumeUnit = 0.85f;
    private String mBackendUrl = "";
    private String mJamendoClientId = "";
    private boolean mJamendoCommercialLicensed = false;
    private boolean mEnableAudiusCatalog = true;
    private boolean mEnableWikimediaCatalog = true;
    private boolean mEnableOpenCcCatalog = true;
    private String mOperatingMode = "A";

    @Nullable
    private NativeQueueItem mCurrentTrack;
    private final List<NativeQueueItem> mQueue = new ArrayList<>();
    private final List<NativeQueueItem> mPreviousTracks = new ArrayList<>();
    private final Map<String, List<NativeQueueItem>> mPendingFallbacksByTrackId = new LinkedHashMap<>();
    private final List<JSONObject> mRecentNotices = new ArrayList<>();
    private final List<String> mAudiusCachedHosts = new ArrayList<>();
    private long mAudiusHostsFetchedAtMs = 0L;
    private boolean mNativeStateDirtySinceSync = false;
    @NonNull
    private String mLastNativeStatus = "Siap memproses command lagu di latar belakang.";

    private final Map<String, Long> mSeenCommands = new LinkedHashMap<String, Long>(64, 0.75f, false) {
        @Override
        protected boolean removeEldestEntry(Map.Entry<String, Long> eldest) {
            return size() > MAX_SEEN_COMMANDS;
        }
    };
    private final Map<String, Long> mUserCooldowns = new LinkedHashMap<>();
    private final Set<String> mInFlightRequestKeys = new LinkedHashSet<>();

    @Nullable
    private FloatingHudManager mHudManager;

    private final NativeMusicPlayer.OnMusicEventListener mBgPlayerListener =
            new NativeMusicPlayer.OnMusicEventListener() {
                @Override
                public void onMusicState(
                        String trackId,
                        String status,
                        boolean isPlaying,
                        long positionMs,
                        long durationMs,
                        @Nullable String errorMessage
                ) {
                    FloatingHudManager hud;
                    synchronized (mLock) {
                        hud = mHudManager;
                    }
                    boolean jsInteractive = mInteractiveSupplier.isJsInteractive();
                    if (!jsInteractive && "completed".equals(status)) {
                        handleTrackFinishedOrErrored(trackId, true, null, hud);
                    } else if (!jsInteractive && "error".equals(status)) {
                        handleTrackFinishedOrErrored(trackId, false, errorMessage, hud);
                    } else if (hud != null) {
                        hud.applyNativeMusicSnapshot(mPlayerGateway.getStatus());
                    }
                }

                @Override
                public void onTransportCommand(String command) {
                    if ("next".equals(command) && !mInteractiveSupplier.isJsInteractive()) {
                        skipNextFromHostControl();
                    }
                }
            };

    @Nullable
    private static volatile NativeSongRequestManager sInstance;

    @NonNull
    public static NativeSongRequestManager getInstance(@NonNull Context context) {
        NativeSongRequestManager current = sInstance;
        if (current == null) {
            synchronized (NativeSongRequestManager.class) {
                current = sInstance;
                if (current == null) {
                    current = new NativeSongRequestManager(context.getApplicationContext());
                    sInstance = current;
                }
            }
        }
        return current;
    }

    private NativeSongRequestManager(@NonNull Context appContext) {
        mAppContext = appContext;
        mStagedAudioDir = new File(appContext.getFilesDir(), STAGED_AUDIO_SUBDIR);
        final Handler mainHandler = new Handler(Looper.getMainLooper());
        mMainPoster = mainHandler::post;
        final ExecutorService executorService = Executors.newSingleThreadExecutor();
        mExecutor = executorService::execute;
        mHttpTransport = new DefaultHttpJsonTransport();
        final NativeMusicPlayer player = NativeMusicPlayer.getInstance(appContext);
        mPlayerGateway = new AndroidMusicPlayerGateway(player);
        mInteractiveSupplier = FloatingCompanionPlugin::isJsRuntimeInteractive;
        mUseAndroidLog = true;
        try {
            mPlayerGateway.setBackgroundEventListener(mBgPlayerListener);
        } catch (Exception err) {
            logWarn("Gagal pasang listener background music: " + err.getMessage());
        }
    }

    /** Konstruktor terisolasi untuk pengujian unit deterministik tanpa dependensi Android. */
    NativeSongRequestManager(
            @NonNull File stagedAudioDir,
            @NonNull HttpJsonTransport httpTransport,
            @NonNull MusicPlayerGateway playerGateway,
            @NonNull MainThreadPoster mainPoster,
            @NonNull Executor executor,
            @NonNull InteractiveStateSupplier interactiveSupplier
    ) {
        mAppContext = null;
        mStagedAudioDir = stagedAudioDir;
        mHttpTransport = httpTransport;
        mPlayerGateway = playerGateway;
        mMainPoster = mainPoster;
        mExecutor = executor;
        mInteractiveSupplier = interactiveSupplier;
        mUseAndroidLog = false;
        mPlayerGateway.setBackgroundEventListener(mBgPlayerListener);
    }

    private void logWarn(@NonNull String msg) {
        if (!mUseAndroidLog) return;
        try {
            Log.w(TAG, msg);
        } catch (Throwable ignored) {
        }
    }

    public void attachHudManager(@Nullable FloatingHudManager hud) {
        synchronized (mLock) {
            mHudManager = hud;
        }
    }

    @NonNull
    LocalStagingResult stageLocalAudioFromBase64(
            @Nullable String rawAssetKey,
            @Nullable String base64Audio,
            @Nullable String mimeType,
            @Nullable String fileName
    ) {
        String key = rawAssetKey != null ? rawAssetKey.trim() : "";
        if (!SAFE_LOCAL_ASSET_KEY.matcher(key).matches()) {
            return new LocalStagingResult(false, key, "", 0L, "", "Kunci aset audio lokal tidak valid.");
        }
        if (base64Audio == null || base64Audio.trim().isEmpty()) {
            return new LocalStagingResult(false, key, "", 0L, "", "Data audio lokal kosong.");
        }
        String trimmedB64 = base64Audio.trim();
        if (trimmedB64.length() > 36_000_000) {
            return new LocalStagingResult(false, key, "", 0L, "", "Ukuran transfer audio lokal melebihi batas aman 25 MB.");
        }
        final byte[] decoded;
        try {
            decoded = Base64.decode(trimmedB64, Base64.DEFAULT);
        } catch (IllegalArgumentException err) {
            return new LocalStagingResult(false, key, "", 0L, "", "Format Base64 audio lokal tidak valid.");
        }
        return stageLocalAudioBytes(key, decoded, mimeType, fileName);
    }

    @NonNull
    LocalStagingResult stageLocalAudioBytes(
            @Nullable String rawAssetKey,
            @Nullable byte[] audioBytes,
            @Nullable String mimeType,
            @Nullable String fileName
    ) {
        String key = rawAssetKey != null ? rawAssetKey.trim() : "";
        if (!SAFE_LOCAL_ASSET_KEY.matcher(key).matches()) {
            return new LocalStagingResult(false, key, "", 0L, "", "Kunci aset audio lokal tidak valid.");
        }
        if (audioBytes == null || audioBytes.length == 0) {
            return new LocalStagingResult(false, key, "", 0L, "", "Data audio lokal kosong.");
        }
        if (audioBytes.length > MAX_LOCAL_AUDIO_BYTES) {
            return new LocalStagingResult(
                    false,
                    key,
                    "",
                    audioBytes.length,
                    "",
                    "Ukuran audio lokal melebihi batas maksimum 25 MB."
            );
        }
        String resolvedExt = resolveAllowedLocalAudioExtension(mimeType, fileName);
        if (resolvedExt == null) {
            return new LocalStagingResult(
                    false,
                    key,
                    "",
                    audioBytes.length,
                    mimeType != null ? mimeType : "",
                    "Tipe MIME/ekstensi file bukan audio yang diizinkan."
            );
        }
        String normalizedMime = normalizeLocalAudioMime(mimeType, resolvedExt);

        synchronized (mLock) {
            if (!mStagedAudioDir.exists() && !mStagedAudioDir.mkdirs()) {
                return new LocalStagingResult(false, key, "", 0L, normalizedMime, "Gagal membuat direktori cache audio internal.");
            }
            if (!ensureStorageBudgetLocked(audioBytes.length, key)) {
                return new LocalStagingResult(
                        false,
                        key,
                        "",
                        audioBytes.length,
                        normalizedMime,
                        "Penyimpanan cache audio lokal native penuh (maks 150 MB)."
                );
            }
            removeExistingVariantsForKeyLocked(key);
            File targetFile = resolveConfinedFile(mStagedAudioDir, key + "." + resolvedExt);
            File tempFile = resolveConfinedFile(mStagedAudioDir, key + ".tmp");
            if (targetFile == null || tempFile == null) {
                return new LocalStagingResult(false, key, "", 0L, normalizedMime, "Path penyimpanan audio lokal tidak valid.");
            }
            try {
                try (FileOutputStream fos = new FileOutputStream(tempFile)) {
                    fos.write(audioBytes);
                    fos.flush();
                }
                if (targetFile.exists() && !targetFile.delete()) {
                    logWarn("Gagal menghapus target file lama: " + targetFile.getName());
                }
                if (!tempFile.renameTo(targetFile)) {
                    try (FileOutputStream fos = new FileOutputStream(targetFile)) {
                        fos.write(audioBytes);
                        fos.flush();
                    }
                    //noinspection ResultOfMethodCallIgnored
                    tempFile.delete();
                }
                return new LocalStagingResult(
                        true,
                        key,
                        NATIVE_LOCAL_URI_PREFIX + key,
                        audioBytes.length,
                        normalizedMime,
                        ""
                );
            } catch (IOException err) {
                //noinspection ResultOfMethodCallIgnored
                tempFile.delete();
                return new LocalStagingResult(
                        false,
                        key,
                        "",
                        0L,
                        normalizedMime,
                        "Gagal menulis audio lokal ke penyimpanan internal."
                );
            }
        }
    }

    @NonNull
    List<String> getStagedLocalAudioKeys() {
        List<String> keys = new ArrayList<>();
        synchronized (mLock) {
            if (!mStagedAudioDir.exists() || !mStagedAudioDir.isDirectory()) {
                return keys;
            }
            File[] files = mStagedAudioDir.listFiles();
            if (files == null) return keys;
            Set<String> seen = new LinkedHashSet<>();
            for (File f : files) {
                if (f == null || !f.isFile() || f.length() <= 0L) continue;
                String name = f.getName();
                int dotIdx = name.lastIndexOf('.');
                if (dotIdx <= 0) continue;
                String key = name.substring(0, dotIdx);
                String ext = name.substring(dotIdx + 1).toLowerCase(Locale.ROOT);
                if (SAFE_LOCAL_ASSET_KEY.matcher(key).matches() && isAllowedLocalExtension(ext)) {
                    if (resolveConfinedFile(mStagedAudioDir, name) != null && seen.add(key)) {
                        keys.add(key);
                    }
                }
            }
        }
        return keys;
    }

    public void syncFromJs(@Nullable JSONObject payload) {
        if (payload == null) return;
        final List<String> stagingWarnings = new ArrayList<>();
        synchronized (mLock) {
            if (payload.has("enabled")) mEnabled = payload.optBoolean("enabled", mEnabled);
            if (payload.has("maxQueueSize")) {
                mMaxQueueSize = Math.max(1, Math.min(20, payload.optInt("maxQueueSize", mMaxQueueSize)));
            }
            if (payload.has("cooldownSec")) {
                mCooldownSec = Math.max(0, Math.min(120, payload.optInt("cooldownSec", mCooldownSec)));
            }
            if (payload.has("allowHostOverride")) {
                mAllowHostOverride = payload.optBoolean("allowHostOverride", mAllowHostOverride);
            }
            if (payload.has("backendUrl")) mBackendUrl = payload.optString("backendUrl", "").trim();
            if (payload.has("jamendoClientId")) mJamendoClientId = payload.optString("jamendoClientId", "").trim();
            if (payload.has("jamendoCommercialLicensed")) {
                mJamendoCommercialLicensed = payload.optBoolean("jamendoCommercialLicensed", false);
            }
            if (payload.has("enableAudiusCatalog")) {
                mEnableAudiusCatalog = payload.optBoolean("enableAudiusCatalog", true);
            }
            if (payload.has("enableWikimediaCatalog")) {
                mEnableWikimediaCatalog = payload.optBoolean("enableWikimediaCatalog", true);
            }
            if (payload.has("enableOpenCcCatalog")) {
                mEnableOpenCcCatalog = payload.optBoolean("enableOpenCcCatalog", true);
            }
            if (payload.has("operatingMode")) {
                mOperatingMode = payload.optString("operatingMode", mOperatingMode);
            }

            // Hanya timpa state musik aktif/antrean/volume dari JS jika native belum memodifikasi state selama background
            if (!mNativeStateDirtySinceSync && mInFlightRequestKeys.isEmpty()) {
                if (payload.has("muted")) {
                    mAudioMuted = payload.optBoolean("muted", mAudioMuted);
                }
                if (payload.has("volumeUnit")) {
                    double v = payload.optDouble("volumeUnit", mVolumeUnit);
                    if (!Double.isNaN(v) && !Double.isInfinite(v)) {
                        mVolumeUnit = (float) Math.max(0.0, Math.min(1.0, v));
                    }
                }
                if (payload.has("queue")) {
                    JSONArray qArr = payload.optJSONArray("queue");
                    mQueue.clear();
                    if (qArr != null) {
                        for (int i = 0; i < qArr.length() && mQueue.size() < mMaxQueueSize; i++) {
                            JSONObject rawEntry = qArr.optJSONObject(i);
                            NativeQueueItem item = NativeQueueItem.fromJson(rawEntry, mStagedAudioDir);
                            if (item != null) {
                                mQueue.add(item);
                            } else if (isLocalEntryMissingStage(rawEntry)) {
                                String title = rawEntry != null ? rawEntry.optString("title", "Audio Lokal") : "Audio Lokal";
                                stagingWarnings.add("Audio lokal \"" + title + "\" gagal disinkronkan ke cache background.");
                            }
                        }
                    }
                }
                if (payload.has("currentTrack")) {
                    JSONObject curObj = payload.optJSONObject("currentTrack");
                    NativeQueueItem curItem = NativeQueueItem.fromJson(curObj, mStagedAudioDir);
                    if (curItem == null && isLocalEntryMissingStage(curObj)) {
                        String title = curObj != null ? curObj.optString("title", "Audio Lokal") : "Audio Lokal";
                        stagingWarnings.add("Lagu lokal aktif \"" + title + "\" belum siap untuk background native.");
                    }
                    mCurrentTrack = curItem;
                }
                if (payload.has("localStagingWarnings")) {
                    JSONArray warnArr = payload.optJSONArray("localStagingWarnings");
                    if (warnArr != null) {
                        for (int i = 0; i < warnArr.length() && i < 5; i++) {
                            String w = warnArr.optString(i, "").trim();
                            if (!w.isEmpty()) {
                                stagingWarnings.add(w);
                            }
                        }
                    }
                }
                if (!stagingWarnings.isEmpty()) {
                    mLastNativeStatus = stagingWarnings.get(0);
                }
                pruneUnreferencedStagedAudioLocked(System.currentTimeMillis() - STAGED_PRUNE_GRACE_MS);
            }
        }
    }

    private boolean isLocalEntryMissingStage(@Nullable JSONObject obj) {
        if (obj == null) return false;
        String url = obj.optString("url", "").trim();
        String sourceType = obj.optString("sourceType", "").trim();
        if (!url.startsWith(NATIVE_LOCAL_URI_PREFIX) && !"authorized_local_asset".equals(sourceType)) {
            return false;
        }
        String key = extractSafeLocalAssetKey(url);
        if (key.isEmpty()) return true;
        return resolveExistingStagedAudioFile(mStagedAudioDir, key) == null;
    }

    public void setAudioVolumeUnit(float volumeUnit, boolean muted) {
        synchronized (mLock) {
            float clamped = Float.isNaN(volumeUnit) || Float.isInfinite(volumeUnit)
                    ? mVolumeUnit
                    : Math.max(0f, Math.min(1f, volumeUnit));
            if (muted != mAudioMuted || Math.abs(clamped - mVolumeUnit) > 0.005f) {
                mAudioMuted = muted;
                if (!muted || clamped > 0f) {
                    mVolumeUnit = clamped;
                }
                if (!mInteractiveSupplier.isJsInteractive()) {
                    mNativeStateDirtySinceSync = true;
                }
            }
        }
    }

    @NonNull
    public JSONObject exportAndResetDirtyState() {
        JSONObject out = new JSONObject();
        synchronized (mLock) {
            try {
                out.put("dirty", mNativeStateDirtySinceSync);
                out.put("lastStatus", mLastNativeStatus);
                out.put("muted", mAudioMuted);
                out.put("volumeUnit", (double) mVolumeUnit);
                out.put("currentTrack", mCurrentTrack != null ? mCurrentTrack.toJson() : JSONObject.NULL);
                JSONArray qArr = new JSONArray();
                for (NativeQueueItem item : mQueue) {
                    qArr.put(item.toJson());
                }
                out.put("queue", qArr);
                JSONArray notices = new JSONArray();
                for (JSONObject n : mRecentNotices) {
                    notices.put(n);
                }
                out.put("notices", notices);
                NativeMusicPlayer.MusicSnapshot snap = mPlayerGateway.getStatus();
                if (snap != null) {
                    JSONObject playerObj = new JSONObject();
                    playerObj.put("trackId", snap.trackId);
                    playerObj.put("title", snap.title);
                    playerObj.put("artist", snap.artist);
                    playerObj.put("status", snap.status);
                    playerObj.put("isPlaying", snap.isPlaying);
                    playerObj.put("positionMs", snap.positionMs);
                    playerObj.put("durationMs", snap.durationMs);
                    out.put("player", playerObj);
                }
            } catch (JSONException ignored) {
            }
            mNativeStateDirtySinceSync = false;
            mRecentNotices.clear();
        }
        return out;
    }

    public boolean hasActiveOrQueuedTracks() {
        synchronized (mLock) {
            return mCurrentTrack != null || !mQueue.isEmpty();
        }
    }

    public boolean hasPreviousTrack() {
        synchronized (mLock) {
            return !mPreviousTracks.isEmpty();
        }
    }

    @Nullable
    NativeQueueItem getCurrentTrackForTesting() {
        synchronized (mLock) {
            return mCurrentTrack;
        }
    }

    @NonNull
    List<NativeQueueItem> getQueueSnapshotForTesting() {
        synchronized (mLock) {
            return new ArrayList<>(mQueue);
        }
    }

    boolean isDirtyForTesting() {
        synchronized (mLock) {
            return mNativeStateDirtySinceSync;
        }
    }

    @NonNull
    String getLastNativeStatusForTesting() {
        synchronized (mLock) {
            return mLastNativeStatus;
        }
    }

    public void clearSession() {
        synchronized (mLock) {
            mQueue.clear();
            mPreviousTracks.clear();
            mPendingFallbacksByTrackId.clear();
            mCurrentTrack = null;
            mSeenCommands.clear();
            mUserCooldowns.clear();
            mInFlightRequestKeys.clear();
            mRecentNotices.clear();
            mNativeStateDirtySinceSync = false;
            mLastNativeStatus = "Sesi Song Request direset.";
            clearAllStagedAudioLocked();
        }
    }

    /**
     * Dipanggil saat event LIVE baru diterima ketika WebView tidak interaktif.
     * Hanya memproses command chat `!play` / `!sr` / `!songrequest` / `!next` / `!skip` / `!queue` / `!np`
     * jika WebView suspended / tidak tersedia.
     */
    @NonNull
    public CommandDecision handleChatEventInBackground(
            @NonNull JSONObject eventJson,
            @NonNull TikTokLiveConnector connector,
            @Nullable FloatingHudManager hud
    ) {
        return handleChatEventInBackground(
                eventJson,
                new LiveRoomContext() {
                    @Override
                    public boolean isLiveConnected() {
                        return connector.isLiveConnected();
                    }

                    @Override
                    @NonNull
                    public String getRoomOwnerUserId() {
                        return connector.getRoomOwnerUserId();
                    }

                    @Override
                    @NonNull
                    public String getRoomId() {
                        return connector.getRoomId();
                    }
                },
                hud
        );
    }

    @NonNull
    CommandDecision handleChatEventInBackground(
            @NonNull JSONObject eventJson,
            @NonNull LiveRoomContext connector,
            @Nullable FloatingHudManager hud
    ) {
        if (!"WebcastChatMessage".equals(eventJson.optString("method", ""))) {
            return new CommandDecision(false, "ignored_non_chat", "");
        }
        String rawText = extractChatText(eventJson);
        if (!rawText.startsWith("!")) {
            return new CommandDecision(false, "ignored_non_command", "");
        }

        final boolean enabled;
        synchronized (mLock) {
            if (hud != null) mHudManager = hud;
            enabled = mEnabled;
        }
        if (!enabled) {
            return new CommandDecision(true, "native_sr_disabled", "Song Request sedang nonaktif.");
        }

        long sessionId = eventJson.optLong("nativeSessionId", 0L);
        long sequence = eventJson.optLong("nativeSequence", 0L);
        String dedupKey = sessionId + ":" + sequence;
        if (sequence > 0L) {
            synchronized (mLock) {
                if (mSeenCommands.containsKey(dedupKey)) {
                    return new CommandDecision(true, "native_sr_duplicate", "Command sudah pernah diproses.");
                }
                mSeenCommands.put(dedupKey, System.currentTimeMillis());
            }
        }

        String trimmed = rawText.trim();
        String lower = trimmed.toLowerCase(Locale.ROOT);
        String senderUser = firstNonEmpty(
                eventJson.optString("nickname", ""),
                eventJson.optString("username", ""),
                "Viewer"
        );
        String senderUserId = eventJson.optString("userId", "").trim();
        String eventRoomId = eventJson.optString("roomId", "").trim();

        if (lower.equals("!next") || lower.equals("!skip")) {
            return handleHostSkipCommand(senderUser, senderUserId, eventRoomId, connector, hud);
        }

        if (lower.equals("!queue") || lower.equals("!antrean") || lower.equals("!np") || lower.equals("!nowplaying")) {
            String summary = buildQueueSummaryText();
            recordNotice(senderUser, summary);
            pushHudMusicUpdate(hud, summary, "ok");
            return new CommandDecision(true, "native_sr_info_command", summary);
        }

        String query = null;
        if (lower.startsWith("!play ")) {
            query = trimmed.substring(6).trim();
        } else if (lower.startsWith("!sr ")) {
            query = trimmed.substring(4).trim();
        } else if (lower.startsWith("!songrequest ")) {
            query = trimmed.substring(13).trim();
        } else if (lower.equals("!play") || lower.equals("!sr") || lower.equals("!songrequest")) {
            String msg = "@" + senderUser + " ketik !play <judul lagu>";
            recordNotice(senderUser, msg);
            pushHudMusicUpdate(hud, msg, "warn");
            return new CommandDecision(true, "native_sr_missing_query", msg);
        } else {
            return new CommandDecision(false, "unsupported_bang_command", trimmed);
        }

        if (query.isEmpty()) {
            return new CommandDecision(true, "native_sr_missing_query", "Query lagu kosong.");
        }

        final boolean exemptFromCooldown = isVerifiedHost(senderUserId, eventRoomId, connector);
        final String cooldownKey = !senderUserId.isEmpty()
                ? senderUserId
                : senderUser.toLowerCase(Locale.ROOT);

        // Cek kapasitas antrean dan cooldown sebelum memanggil jaringan tanpa membakar cooldown jika gagal
        synchronized (mLock) {
            if (mQueue.size() >= mMaxQueueSize) {
                String msg = "Antrean penuh (" + mQueue.size() + "/" + mMaxQueueSize + " lagu).";
                recordNotice(senderUser, msg);
                pushHudMusicUpdate(hud, msg, "warn");
                return new CommandDecision(true, "native_sr_queue_full", msg);
            }
            if (!exemptFromCooldown) {
                if (mInFlightRequestKeys.contains(cooldownKey)) {
                    String msg = "@" + senderUser + " tunggu permintaan sebelumnya selesai.";
                    recordNotice(senderUser, msg);
                    return new CommandDecision(true, "native_sr_cooldown", msg);
                }
                if (mCooldownSec > 0) {
                    Long lastAt = mUserCooldowns.get(cooldownKey);
                    long now = System.currentTimeMillis();
                    if (lastAt != null && (now - lastAt) < mCooldownSec * 1000L) {
                        long remain = Math.max(1L, ((mCooldownSec * 1000L) - (now - lastAt) + 999L) / 1000L);
                        String msg = "@" + senderUser + " tunggu " + remain + "s sebelum request lagi.";
                        recordNotice(senderUser, msg);
                        return new CommandDecision(true, "native_sr_cooldown", msg);
                    }
                }
                if (!cooldownKey.isEmpty()) {
                    mInFlightRequestKeys.add(cooldownKey);
                }
            }
        }

        final String finalQuery = query;
        final String finalRequester = senderUser;
        final String finalRequesterId = senderUserId;
        final FloatingHudManager targetHud = hud;

        pushHudMusicUpdate(targetHud, "Mencari \"" + finalQuery + "\"...", "warn");
        mExecutor.execute(() -> resolveAndEnqueue(
                finalQuery,
                finalRequester,
                finalRequesterId,
                targetHud,
                cooldownKey,
                exemptFromCooldown
        ));
        return new CommandDecision(true, "processed_by_native_song_request", "Diproses di background native: " + finalQuery);
    }

    @NonNull
    private CommandDecision handleHostSkipCommand(
            @NonNull String senderUser,
            @NonNull String senderUserId,
            @NonNull String eventRoomId,
            @NonNull LiveRoomContext connector,
            @Nullable FloatingHudManager hud
    ) {
        if (!isVerifiedHost(senderUserId, eventRoomId, connector)) {
            String msg = "Ditolak: !next/!skip hanya untuk pemilik room TikTok LIVE terverifikasi.";
            recordNotice(senderUser, msg);
            pushHudMusicUpdate(hud, msg, "warn");
            return new CommandDecision(true, "native_sr_skip_denied_non_host", msg);
        }
        String result = advanceToNextTrack(hud, "Host LIVE melewati lagu");
        return new CommandDecision(true, "native_sr_skip_host", result);
    }

    public boolean skipNextFromHostControl() {
        FloatingHudManager hud;
        synchronized (mLock) {
            hud = mHudManager;
        }
        advanceToNextTrack(hud, "Streamer melewati lagu dari HUD");
        return true;
    }

    public boolean playPreviousFromHostControl() {
        FloatingHudManager hud;
        NativeQueueItem prevItem;
        synchronized (mLock) {
            if (mPreviousTracks.isEmpty()) {
                return false;
            }
            hud = mHudManager;
            prevItem = mPreviousTracks.remove(mPreviousTracks.size() - 1);
            if (mCurrentTrack != null && !mCurrentTrack.id.equals(prevItem.id)) {
                mQueue.add(0, mCurrentTrack);
                while (mQueue.size() > mMaxQueueSize) {
                    mQueue.remove(mQueue.size() - 1);
                }
            }
            mCurrentTrack = prevItem;
            mNativeStateDirtySinceSync = true;
        }
        startPlaybackOnMain(prevItem, hud, "Memutar sebelumnya: " + prevItem.title);
        return true;
    }

    private boolean isVerifiedHost(
            @NonNull String senderUserId,
            @NonNull String eventRoomId,
            @NonNull LiveRoomContext connector
    ) {
        if (senderUserId.isEmpty()) return false;
        if (!connector.isLiveConnected()) return false;
        String roomOwnerUserId = connector.getRoomOwnerUserId().trim();
        String roomId = connector.getRoomId().trim();
        if (roomOwnerUserId.isEmpty() || roomId.isEmpty()) return false;
        if (!eventRoomId.isEmpty() && !roomId.equals(eventRoomId)) return false;
        return roomOwnerUserId.equals(senderUserId);
    }

    private void resolveAndEnqueue(
            @NonNull String query,
            @NonNull String requester,
            @NonNull String requesterUserId,
            @Nullable FloatingHudManager hud,
            @NonNull String cooldownKey,
            boolean exemptFromCooldown
    ) {
        try {
            CatalogSearchResult searchResult = searchCatalogCandidates(query, requester, requesterUserId, 5);
            List<NativeQueueItem> candidates = searchResult.items;
            if (candidates.isEmpty()) {
                if (!searchResult.providerFailures.isEmpty()) {
                    String failureSummary = formatSanitizedProviderFailure(searchResult.providerFailures);
                    recordNotice(requester, failureSummary);
                    pushHudMusicUpdate(hud, failureSummary, "error");
                    return;
                }
                String msg = "Lagu \"" + query + "\" tidak ditemukan atau tidak memenuhi syarat CC/durasi >=45s.";
                recordNotice(requester, msg);
                pushHudMusicUpdate(hud, msg, "warn");
                return;
            }

            NativeQueueItem found = candidates.get(0);
            List<NativeQueueItem> fallbacks = candidates.size() > 1
                    ? new ArrayList<>(candidates.subList(1, candidates.size()))
                    : null;

            boolean startImmediately;
            int queuePos;
            synchronized (mLock) {
                if (mQueue.size() >= mMaxQueueSize) {
                    String msg = "Antrean penuh (" + mMaxQueueSize + " lagu).";
                    recordNotice(requester, msg);
                    pushHudMusicUpdate(hud, msg, "warn");
                    return;
                }
                if (fallbacks != null && !fallbacks.isEmpty()) {
                    mPendingFallbacksByTrackId.put(found.id, fallbacks);
                    while (mPendingFallbacksByTrackId.size() > 24) {
                        Iterator<String> it = mPendingFallbacksByTrackId.keySet().iterator();
                        if (it.hasNext()) {
                            it.next();
                            it.remove();
                        } else {
                            break;
                        }
                    }
                }
                NativeMusicPlayer.MusicSnapshot snap = mPlayerGateway.getStatus();
                boolean playerBusy = snap != null && (snap.isPlaying || "preparing".equals(snap.status) || "buffering".equals(snap.status));
                if (mCurrentTrack == null && !playerBusy) {
                    mCurrentTrack = found;
                    startImmediately = true;
                    queuePos = 0;
                } else {
                    mQueue.add(found);
                    startImmediately = false;
                    queuePos = mQueue.size();
                }
                if (!exemptFromCooldown && mCooldownSec > 0 && !cooldownKey.isEmpty()) {
                    mUserCooldowns.put(cooldownKey, System.currentTimeMillis());
                }
                mNativeStateDirtySinceSync = true;
            }

            if (startImmediately) {
                startPlaybackOnMain(found, hud, "Memutar di background: " + found.title);
            } else {
                String msg = "Ditambahkan (#" + queuePos + "): " + found.title + " · @" + requester;
                recordNotice(requester, msg);
                pushHudMusicUpdate(hud, msg, "ok");
            }
        } catch (Exception err) {
            logWarn("resolveAndEnqueue gagal: " + err.getMessage());
            String msg = "Gagal mencari lagu di background karena gangguan layanan katalog.";
            recordNotice(requester, msg);
            pushHudMusicUpdate(hud, msg, "error");
        } finally {
            if (!cooldownKey.isEmpty()) {
                synchronized (mLock) {
                    mInFlightRequestKeys.remove(cooldownKey);
                }
            }
        }
    }

    private void startPlaybackOnMain(
            @NonNull NativeQueueItem item,
            @Nullable FloatingHudManager hud,
            @NonNull String statusMsg
    ) {
        final float vol;
        synchronized (mLock) {
            vol = mAudioMuted ? 0f : mVolumeUnit;
            mLastNativeStatus = statusMsg;
            mNativeStateDirtySinceSync = true;
        }
        mMainPoster.post(() -> {
            FloatingHudManager currentHud = hud != null ? hud : mHudManager;
            final String playbackUri;
            final long minDurationMs;
            if (item.isLocalStagedAsset()) {
                File staged = resolveExistingStagedAudioFile(mStagedAudioDir, item.localAssetKey);
                if (staged == null) {
                    handleTrackFinishedOrErrored(
                            item.id,
                            false,
                            "File audio lokal \"" + item.title + "\" tidak tersedia di penyimpanan internal.",
                            currentHud
                    );
                    return;
                }
                playbackUri = staged.getAbsolutePath();
                minDurationMs = 0L;
            } else {
                playbackUri = item.url;
                minDurationMs = MIN_DURATION_MS;
            }

            boolean started = mPlayerGateway.playUri(
                    item.id,
                    item.title,
                    item.artist,
                    playbackUri,
                    vol,
                    minDurationMs
            );
            if (!started) {
                handleTrackFinishedOrErrored(item.id, false, "Gagal memulai pemutar audio native.", currentHud);
                return;
            }
            pushHudMusicUpdate(currentHud, statusMsg, "ok");
        });
    }

    private void handleTrackFinishedOrErrored(
            @NonNull String trackId,
            boolean completedNormally,
            @Nullable String errorMessage,
            @Nullable FloatingHudManager hud
    ) {
        NativeQueueItem nextItem = null;
        NativeQueueItem fallbackReplacement = null;
        String failedTitle = null;
        synchronized (mLock) {
            if (mCurrentTrack != null && !mCurrentTrack.id.equals(trackId)) {
                return;
            }
            List<NativeQueueItem> remainingFallbacks = mPendingFallbacksByTrackId.remove(trackId);
            if (!completedNormally && remainingFallbacks != null && !remainingFallbacks.isEmpty()) {
                fallbackReplacement = remainingFallbacks.remove(0);
                if (!remainingFallbacks.isEmpty()) {
                    mPendingFallbacksByTrackId.put(fallbackReplacement.id, remainingFallbacks);
                }
                failedTitle = mCurrentTrack != null ? mCurrentTrack.title : fallbackReplacement.title;
                mCurrentTrack = fallbackReplacement;
                mNativeStateDirtySinceSync = true;
            } else {
                if (mCurrentTrack != null) {
                    if (completedNormally) {
                        pushPreviousTrackLocked(mCurrentTrack);
                    }
                }
                if (!mQueue.isEmpty()) {
                    nextItem = mQueue.remove(0);
                    mCurrentTrack = nextItem;
                    mNativeStateDirtySinceSync = true;
                } else {
                    mCurrentTrack = null;
                    mLastNativeStatus = completedNormally
                            ? "Antrean selesai."
                            : (errorMessage != null ? errorMessage : "Pemutaran terhenti.");
                    mNativeStateDirtySinceSync = true;
                }
            }
        }
        if (fallbackReplacement != null) {
            String notice = "Sumber \"" + (failedTitle != null ? failedTitle : fallbackReplacement.title)
                    + "\" gagal; mencoba \"" + fallbackReplacement.title + "\".";
            recordNotice(fallbackReplacement.requester, notice);
            startPlaybackOnMain(fallbackReplacement, hud, "Mencoba cadangan: " + fallbackReplacement.title);
            return;
        }
        if (nextItem != null) {
            startPlaybackOnMain(nextItem, hud, "Memutar berikutnya: " + nextItem.title);
        } else {
            pushHudMusicUpdate(hud, mLastNativeStatus, completedNormally ? "off" : "error");
        }
    }

    @NonNull
    private String advanceToNextTrack(@Nullable FloatingHudManager hud, @NonNull String reasonLabel) {
        NativeQueueItem nextItem;
        synchronized (mLock) {
            if (mCurrentTrack != null) {
                mPendingFallbacksByTrackId.remove(mCurrentTrack.id);
                pushPreviousTrackLocked(mCurrentTrack);
            }
            if (!mQueue.isEmpty()) {
                nextItem = mQueue.remove(0);
                mCurrentTrack = nextItem;
                mNativeStateDirtySinceSync = true;
            } else {
                mCurrentTrack = null;
                nextItem = null;
                mLastNativeStatus = reasonLabel + " · antrean kosong.";
                mNativeStateDirtySinceSync = true;
            }
        }
        if (nextItem != null) {
            startPlaybackOnMain(nextItem, hud, "Memutar: " + nextItem.title);
            return "Lagu berikutnya: " + nextItem.title;
        }
        mMainPoster.post(() -> {
            mPlayerGateway.stop();
            FloatingHudManager targetHud = hud != null ? hud : mHudManager;
            pushHudMusicUpdate(targetHud, reasonLabel + " · antrean kosong.", "off");
        });
        return reasonLabel + " · antrean kosong.";
    }

    private void pushPreviousTrackLocked(@NonNull NativeQueueItem track) {
        if (!mPreviousTracks.isEmpty()) {
            NativeQueueItem last = mPreviousTracks.get(mPreviousTracks.size() - 1);
            if (last.id.equals(track.id)) {
                return;
            }
        }
        mPreviousTracks.add(track);
        while (mPreviousTracks.size() > 10) {
            mPreviousTracks.remove(0);
        }
    }

    // =========================================================================
    // CATALOG SEARCH IMPLEMENTATIONS (SYNC OFF-THREAD)
    // =========================================================================

    @NonNull
    private List<NativeQueueItem> searchPlayableCandidates(
            @NonNull String query,
            @NonNull String requester,
            @NonNull String requesterUserId,
            int maxCandidates
    ) {
        return searchCatalogCandidates(query, requester, requesterUserId, maxCandidates).items;
    }

    @NonNull
    CatalogSearchResult searchCatalogCandidates(
            @NonNull String query,
            @NonNull String requester,
            @NonNull String requesterUserId,
            int maxCandidates
    ) {
        final String backend;
        final String jamendoId;
        final boolean jamendoCleared;
        final boolean allowAudius;
        final boolean allowWikimedia;
        final boolean allowArchive;
        synchronized (mLock) {
            backend = mBackendUrl;
            jamendoId = mJamendoClientId;
            jamendoCleared = mJamendoCommercialLicensed;
            allowAudius = mEnableAudiusCatalog;
            allowWikimedia = mEnableWikimediaCatalog;
            allowArchive = mEnableOpenCcCatalog;
        }

        List<NativeQueueItem> out = new ArrayList<>();
        List<CatalogProviderException> failures = new ArrayList<>();

        if (!backend.isEmpty() && out.size() < maxCandidates) {
            try {
                addUniqueCandidate(out, searchBackend(backend, query, requester, requesterUserId), maxCandidates);
            } catch (CatalogProviderException err) {
                failures.add(err);
            }
        }
        if (!jamendoId.isEmpty() && jamendoCleared && out.size() < maxCandidates) {
            try {
                addUniqueCandidate(out, searchJamendo(jamendoId, query, requester, requesterUserId), maxCandidates);
            } catch (CatalogProviderException err) {
                failures.add(err);
            }
        }
        if (allowAudius && out.size() < maxCandidates) {
            try {
                addUniqueCandidate(out, searchAudius(query, requester, requesterUserId), maxCandidates);
            } catch (CatalogProviderException err) {
                failures.add(err);
            }
        }
        if (allowWikimedia && out.size() < maxCandidates) {
            try {
                addUniqueCandidate(out, searchWikimedia(query, requester, requesterUserId), maxCandidates);
            } catch (CatalogProviderException err) {
                failures.add(err);
            }
        }
        if (allowArchive && out.size() < maxCandidates) {
            try {
                addUniqueCandidate(out, searchInternetArchive(query, requester, requesterUserId), maxCandidates);
            } catch (CatalogProviderException err) {
                failures.add(err);
            }
        }
        return new CatalogSearchResult(out, failures);
    }

    private static void addUniqueCandidate(
            @NonNull List<NativeQueueItem> list,
            @Nullable NativeQueueItem candidate,
            int limit
    ) {
        if (candidate == null || list.size() >= limit) return;
        for (NativeQueueItem existing : list) {
            if (existing.url.equals(candidate.url)) return;
        }
        list.add(candidate);
    }

    @Nullable
    private NativeQueueItem searchBackend(
            @NonNull String baseUrl,
            @NonNull String query,
            @NonNull String requester,
            @NonNull String requesterUserId
    ) throws CatalogProviderException {
        String cleanBase = baseUrl.replaceAll("/+$", "");
        String reqUrl = cleanBase + "/api/music/search?q=" + encode(query) + "&limit=5";
        JSONObject json = fetchCatalogJson("Katalog Resmi", reqUrl, false);
        if (json == null) return null;
        JSONArray items = json.optJSONArray("items");
        if (items == null) return null;
        for (int i = 0; i < items.length(); i++) {
            JSONObject item = items.optJSONObject(i);
            if (item == null) continue;
            boolean playable = item.optBoolean("playable", false);
            boolean commercial = item.optBoolean("commercialCleared", false);
            long dur = item.optLong("durationSec", 0L);
            String audioUrl = item.optString("audioUrl", "").trim();
            if (!playable || !commercial || dur < MIN_DURATION_SEC || !isDirectPlayableUrl(audioUrl)) continue;
            String title = item.optString("title", "").trim();
            if (title.isEmpty()) continue;
            String artist = item.optString("artist", "Unknown Artist").trim();
            String trackId = item.optString("trackId", "be_" + i);
            return new NativeQueueItem(
                    nextTrackId("sr_be_"),
                    title,
                    artist,
                    "backend_catalog",
                    trackId,
                    "backend_catalog",
                    audioUrl,
                    item.optString("mimeType", "audio/mpeg"),
                    dur,
                    requester,
                    requesterUserId,
                    item.optString("licenseName", "Commercial Cleared"),
                    item.optString("attributionText", title + " — " + artist),
                    item.optString("externalUrl", ""),
                    System.currentTimeMillis()
            );
        }
        return null;
    }

    @Nullable
    private NativeQueueItem searchJamendo(
            @NonNull String clientId,
            @NonNull String query,
            @NonNull String requester,
            @NonNull String requesterUserId
    ) throws CatalogProviderException {
        String url = "https://api.jamendo.com/v3.0/tracks/?client_id=" + encode(clientId)
                + "&format=json&limit=5&search=" + encode(query)
                + "&include=licenses&audioformat=mp32";
        JSONObject json = fetchCatalogJson("Jamendo", url, false);
        if (json == null) return null;
        JSONArray results = json.optJSONArray("results");
        if (results == null) return null;
        for (int i = 0; i < results.length(); i++) {
            JSONObject raw = results.optJSONObject(i);
            if (raw == null) continue;
            long dur = raw.optLong("duration", 0L);
            String audioUrl = raw.optString("audio", "").trim();
            String ccUrl = raw.optString("license_ccurl", "").trim();
            if (dur < MIN_DURATION_SEC || !isDirectPlayableUrl(audioUrl)) continue;
            if (!ccUrl.isEmpty() && !isClearedCcUrl(ccUrl)) continue;
            String title = raw.optString("name", "").trim();
            if (title.isEmpty()) continue;
            String artist = raw.optString("artist_name", "Jamendo Artist").trim();
            String rawId = raw.optString("id", String.valueOf(i));
            return new NativeQueueItem(
                    nextTrackId("sr_jam_"),
                    title,
                    artist,
                    "jamendo",
                    rawId,
                    "jamendo",
                    audioUrl,
                    "audio/mpeg",
                    dur,
                    requester,
                    requesterUserId,
                    "Jamendo Commercial CC",
                    title + " — " + artist + " (Jamendo)",
                    raw.optString("shareurl", ""),
                    System.currentTimeMillis()
            );
        }
        return null;
    }

    @Nullable
    private NativeQueueItem searchAudius(
            @NonNull String query,
            @NonNull String requester,
            @NonNull String requesterUserId
    ) throws CatalogProviderException {
        List<String> hosts = resolveAudiusHosts();
        if (hosts.isEmpty()) {
            return null;
        }
        int succeededHosts = 0;
        CatalogProviderException firstHostFailure = null;
        for (String origin : hosts) {
            try {
                String url = origin + "/v1/tracks/search?query=" + encode(query)
                        + "&app_name=" + AUDIUS_APP_NAME;
                JSONObject json = fetchCatalogJson("Audius", url, false);
                succeededHosts++;
                if (json == null) continue;
                JSONArray data = json.optJSONArray("data");
                if (data == null) continue;
                NativeQueueItem bestMatch = null;
                int bestScore = -1;
                for (int i = 0; i < data.length(); i++) {
                    JSONObject raw = data.optJSONObject(i);
                    if (raw == null) continue;
                    if (raw.optBoolean("is_delete", false)) continue;
                    if (!raw.optBoolean("is_streamable", false)) continue;
                    JSONObject access = raw.optJSONObject("access");
                    if (access != null && !access.optBoolean("stream", false)) continue;
                    boolean isGated = raw.optBoolean("is_stream_gated", false);
                    if (isGated && (access == null || !access.optBoolean("stream", false))) continue;
                    long dur = Math.round(raw.optDouble("duration", 0.0));
                    if (dur < MIN_DURATION_SEC) continue;
                    String ccLabel = classifyClearedAudiusLicense(raw);
                    if (ccLabel == null) continue;
                    String id = raw.optString("id", "").trim();
                    String title = raw.optString("title", "").trim();
                    if (id.isEmpty() || title.isEmpty()) continue;
                    JSONObject user = raw.optJSONObject("user");
                    String artist = user != null
                            ? firstNonEmpty(user.optString("name", ""), user.optString("handle", ""), "Audius Artist")
                            : "Audius Artist";
                    int score = scoreQueryRelevance(query, title, artist);
                    if (score <= 0) continue;
                    String streamUrl = origin + "/v1/tracks/" + encode(id) + "/stream?app_name=" + AUDIUS_APP_NAME;
                    String permalink = raw.optString("permalink", "").trim();
                    String extUrl = permalink.startsWith("/") ? "https://audius.co" + permalink : "";
                    if (score > bestScore) {
                        bestScore = score;
                        bestMatch = new NativeQueueItem(
                                nextTrackId("sr_aud_"),
                                title,
                                artist,
                                "audius",
                                id,
                                "audius",
                                streamUrl,
                                "audio/mpeg",
                                dur,
                                requester,
                                requesterUserId,
                                ccLabel + " (Audius)",
                                title + " — " + artist + " (" + ccLabel + " · Audius)",
                                extUrl,
                                System.currentTimeMillis()
                        );
                    }
                }
                if (bestMatch != null) return bestMatch;
            } catch (CatalogProviderException err) {
                if (firstHostFailure == null) {
                    firstHostFailure = err;
                }
            }
        }
        if (succeededHosts == 0 && firstHostFailure != null) {
            throw firstHostFailure;
        }
        return null;
    }

    @NonNull
    private List<String> resolveAudiusHosts() throws CatalogProviderException {
        long now = System.currentTimeMillis();
        synchronized (mLock) {
            if (!mAudiusCachedHosts.isEmpty() && (now - mAudiusHostsFetchedAtMs) < 300_000L) {
                return new ArrayList<>(mAudiusCachedHosts);
            }
        }
        List<String> resolved = new ArrayList<>();
        JSONObject obj = fetchCatalogJson("Audius", "https://api.audius.co", false);
        if (obj != null) {
            JSONArray arr = obj.optJSONArray("data");
            if (arr != null) {
                for (int i = 0; i < arr.length() && resolved.size() < 4; i++) {
                    String host = arr.optString(i, "").trim();
                    if (isValidAudiusOrigin(host) && !resolved.contains(host)) {
                        resolved.add(host);
                    }
                }
            }
        }
        if (!resolved.isEmpty()) {
            synchronized (mLock) {
                mAudiusCachedHosts.clear();
                mAudiusCachedHosts.addAll(resolved);
                mAudiusHostsFetchedAtMs = now;
            }
        }
        return resolved;
    }

    @Nullable
    private NativeQueueItem searchWikimedia(
            @NonNull String query,
            @NonNull String requester,
            @NonNull String requesterUserId
    ) throws CatalogProviderException {
        String url = "https://commons.wikimedia.org/w/api.php?action=query&generator=search"
                + "&gsrnamespace=6&gsrsearch=" + encode("filetype:audio " + query)
                + "&gsrlimit=6&prop=imageinfo&iiprop=url|mime|duration|extmetadata&format=json";
        JSONObject json = fetchCatalogJson("Wikimedia Commons", url, false);
        if (json == null) return null;
        JSONObject queryObj = json.optJSONObject("query");
        JSONObject pages = queryObj != null ? queryObj.optJSONObject("pages") : null;
        if (pages == null) return null;
        NativeQueueItem bestMatch = null;
        int bestScore = -1;
        Iterator<String> keys = pages.keys();
        while (keys.hasNext()) {
            JSONObject page = pages.optJSONObject(keys.next());
            if (page == null) continue;
            JSONArray infoArr = page.optJSONArray("imageinfo");
            JSONObject info = (infoArr != null && infoArr.length() > 0) ? infoArr.optJSONObject(0) : null;
            if (info == null) continue;
            String audioUrl = info.optString("url", "").trim();
            String mime = info.optString("mime", "audio/ogg").trim();
            long dur = Math.round(info.optDouble("duration", 0.0));
            if (!isDirectPlayableUrl(audioUrl) || audioUrl.toLowerCase(Locale.ROOT).endsWith(".mid")
                    || audioUrl.toLowerCase(Locale.ROOT).endsWith(".midi") || dur < MIN_DURATION_SEC) {
                continue;
            }
            JSONObject ext = info.optJSONObject("extmetadata");
            String licenseUrl = ext != null && ext.optJSONObject("LicenseUrl") != null
                    ? ext.optJSONObject("LicenseUrl").optString("value", "").trim()
                    : "";
            if (!isClearedCcUrl(licenseUrl)) continue;
            String rawTitle = page.optString("title", "").replaceFirst("(?i)^File:", "")
                    .replaceFirst("\\.[a-z0-9]{2,5}$", "").replace('_', ' ').trim();
            String objName = ext != null && ext.optJSONObject("ObjectName") != null
                    ? stripHtml(ext.optJSONObject("ObjectName").optString("value", ""))
                    : "";
            String title = !objName.isEmpty() ? objName : rawTitle;
            if (title.isEmpty()) continue;
            String artist = ext != null && ext.optJSONObject("Artist") != null
                    ? stripHtml(ext.optJSONObject("Artist").optString("value", ""))
                    : "Wikimedia Commons";
            if (artist.isEmpty()) artist = "Wikimedia Commons";
            int score = scoreQueryRelevance(query, title, artist);
            if (score <= 0) continue;
            if (score > bestScore) {
                bestScore = score;
                String pageId = page.optString("pageid", String.valueOf(System.currentTimeMillis()));
                bestMatch = new NativeQueueItem(
                        nextTrackId("sr_wiki_"),
                        title,
                        artist,
                        "wikimedia_commons",
                        pageId,
                        "wikimedia_commons",
                        audioUrl,
                        mime.startsWith("audio/") ? mime : "audio/ogg",
                        dur,
                        requester,
                        requesterUserId,
                        "CC Open (Wikimedia Commons)",
                        title + " — " + artist + " (Wikimedia Commons)",
                        "",
                        System.currentTimeMillis()
                );
            }
        }
        return bestMatch;
    }

    @Nullable
    private NativeQueueItem searchInternetArchive(
            @NonNull String query,
            @NonNull String requester,
            @NonNull String requesterUserId
    ) throws CatalogProviderException {
        String qExpr = "mediatype:(audio) AND (" + query + ") AND (licenseurl:(*licenses/by/* OR *publicdomain/zero* OR *licenses/by-sa*))";
        String url = "https://archive.org/advancedsearch.php?q=" + encode(qExpr)
                + "&fl[]=identifier,title,creator,licenseurl&rows=4&page=1&output=json";
        JSONObject json = fetchCatalogJson("Open CC Archive", url, false);
        JSONObject resp = json != null ? json.optJSONObject("response") : null;
        JSONArray docs = resp != null ? resp.optJSONArray("docs") : null;
        if (docs == null || docs.length() == 0) return null;

        NativeQueueItem bestMatch = null;
        int bestScore = -1;
        int fulfilledCount = 0;
        CatalogProviderException firstCandidateFailure = null;

        for (int i = 0; i < docs.length(); i++) {
            JSONObject doc = docs.optJSONObject(i);
            if (doc == null) continue;
            String identifier = doc.optString("identifier", "").trim();
            if (identifier.isEmpty()) continue;

            final JSONObject meta;
            try {
                meta = fetchCatalogJson(
                        "Open CC Archive",
                        "https://archive.org/metadata/" + encode(identifier),
                        true
                );
                fulfilledCount++;
            } catch (CatalogProviderException itemErr) {
                if (firstCandidateFailure == null) {
                    firstCandidateFailure = itemErr;
                }
                continue;
            }

            if (meta == null) {
                // 404/410/403/451 normal item absence
                continue;
            }
            JSONObject metaBlock = meta.optJSONObject("metadata");
            String licenseUrl = metaBlock != null
                    ? metaBlock.optString("licenseurl", doc.optString("licenseurl", "")).trim()
                    : doc.optString("licenseurl", "").trim();
            if (!isClearedCcUrl(licenseUrl)) continue;
            JSONArray files = meta.optJSONArray("files");
            if (files == null) continue;

            for (int j = 0; j < files.length(); j++) {
                JSONObject f = files.optJSONObject(j);
                if (f == null) continue;
                String fileName = f.optString("name", "").trim();
                if (!fileName.toLowerCase(Locale.ROOT).matches(".*\\.(mp3|ogg|m4a|flac|wav|aac|opus)$")) continue;
                long dur = parseArchiveDuration(f.opt("length"));
                if (dur < MIN_DURATION_SEC) continue;
                String streamUrl = "https://archive.org/download/" + encode(identifier) + "/" + encodePath(fileName);
                if (!isDirectPlayableUrl(streamUrl)) continue;
                String title = firstNonEmpty(
                        f.optString("title", ""),
                        metaBlock != null ? metaBlock.optString("title", "") : "",
                        doc.optString("title", identifier)
                );
                String artist = metaBlock != null ? metaBlock.optString("creator", "CC Creator") : "CC Creator";
                int score = scoreQueryRelevance(query, title, artist);
                if (score <= 0) continue;
                if (score > bestScore) {
                    bestScore = score;
                    bestMatch = new NativeQueueItem(
                            nextTrackId("sr_ia_"),
                            title,
                            artist,
                            "internet_archive",
                            identifier,
                            "internet_archive",
                            streamUrl,
                            fileName.toLowerCase(Locale.ROOT).endsWith(".ogg") ? "audio/ogg" : "audio/mpeg",
                            dur,
                            requester,
                            requesterUserId,
                            "CC Open (Internet Archive)",
                            title + " — " + artist + " (Internet Archive)",
                            "https://archive.org/details/" + encode(identifier),
                            System.currentTimeMillis()
                    );
                }
                break;
            }
        }
        if (bestMatch != null) {
            return bestMatch;
        }
        if (fulfilledCount == 0 && firstCandidateFailure != null) {
            throw firstCandidateFailure;
        }
        return null;
    }

    @Nullable
    private JSONObject fetchCatalogJson(
            @NonNull String providerName,
            @NonNull String urlString,
            boolean treatMissingAsAbsence
    ) throws CatalogProviderException {
        final HttpJsonResponse response;
        try {
            response = mHttpTransport.getJson(urlString);
        } catch (SocketTimeoutException timeoutErr) {
            throw new CatalogProviderException(
                    providerName,
                    0,
                    true,
                    "Permintaan katalog " + providerName + " melewati batas waktu."
            );
        } catch (IOException ioErr) {
            throw new CatalogProviderException(
                    providerName,
                    0,
                    true,
                    "Gangguan jaringan saat menghubungi katalog " + providerName + "."
            );
        }

        int code = response.statusCode;
        if (code >= 200 && code < 300) {
            if (response.body == null) {
                throw new CatalogProviderException(
                        providerName,
                        code,
                        true,
                        "Respons JSON katalog " + providerName + " tidak valid."
                );
            }
            return response.body;
        }

        if (treatMissingAsAbsence && (code == 404 || code == 410 || code == 403 || code == 451)) {
            return null;
        }

        boolean retryable = code == 408 || code == 429 || code >= 500;
        throw new CatalogProviderException(
                providerName,
                code,
                retryable,
                "Katalog " + providerName + " membalas HTTP " + code + "."
        );
    }

    @NonNull
    private static String formatSanitizedProviderFailure(@NonNull List<CatalogProviderException> failures) {
        if (failures.isEmpty()) {
            return "Layanan katalog lagu sedang mengalami gangguan.";
        }
        CatalogProviderException primary = failures.get(0);
        String detail = primary.getMessage() != null ? primary.getMessage().trim() : "";
        if (detail.isEmpty()) {
            detail = "Katalog " + primary.providerName + " sedang tidak tersedia.";
        }
        return "Gagal memuat lagu karena layanan katalog bermasalah: " + detail;
    }

    @NonNull
    private String nextTrackId(@NonNull String prefix) {
        return prefix + System.currentTimeMillis() + "_" + mTrackIdSeq.getAndIncrement();
    }

    private static int scoreQueryRelevance(
            @NonNull String query,
            @NonNull String title,
            @NonNull String artist
    ) {
        String normalizedQuery = query.toLowerCase(Locale.ROOT).replaceAll("[^a-z0-9\\s]", " ").trim();
        if (normalizedQuery.isEmpty()) {
            return 1;
        }
        String haystack = (title + " " + artist).toLowerCase(Locale.ROOT);
        if (haystack.contains(normalizedQuery)) {
            return 1000;
        }
        String[] tokens = normalizedQuery.split("\\s+");
        int meaningfulTokens = 0;
        int matchedTokens = 0;
        for (String token : tokens) {
            if (token.length() <= 1) continue;
            meaningfulTokens++;
            if (haystack.contains(token)) {
                matchedTokens++;
            }
        }
        if (meaningfulTokens == 0) {
            return 1;
        }
        if (matchedTokens == 0) {
            return 0;
        }
        return (matchedTokens * 100) / meaningfulTokens;
    }

    // =========================================================================
    // HUD & NOTICE SYNC HELPERS
    // =========================================================================

    private void recordNotice(@NonNull String actor, @NonNull String message) {
        synchronized (mLock) {
            mLastNativeStatus = message;
            mNativeStateDirtySinceSync = true;
            try {
                JSONObject row = new JSONObject();
                row.put("id", "native_sr_notice_" + System.currentTimeMillis() + "_" + mTrackIdSeq.getAndIncrement());
                row.put("actor", actor);
                row.put("message", message);
                row.put("timestamp", System.currentTimeMillis());
                mRecentNotices.add(row);
                while (mRecentNotices.size() > MAX_HISTORY_ENTRIES) {
                    mRecentNotices.remove(0);
                }
            } catch (JSONException ignored) {
            }
        }
    }

    private void pushHudMusicUpdate(
            @Nullable FloatingHudManager hud,
            @NonNull String statusText,
            @NonNull String tone
    ) {
        FloatingHudManager targetHud;
        String payloadJson;
        synchronized (mLock) {
            targetHud = hud != null ? hud : mHudManager;
            if (targetHud == null) return;
            payloadJson = buildHudMusicModelJson(statusText, tone);
        }
        final FloatingHudManager hudRef = targetHud;
        final String modelRef = payloadJson;
        mMainPoster.post(() -> {
            hudRef.pushPanelModel(modelRef);
            hudRef.applyNativeMusicSnapshot(mPlayerGateway.getStatus());
        });
    }

    @NonNull
    private String buildHudMusicModelJson(@NonNull String statusText, @NonNull String tone) {
        try {
            NativeMusicPlayer.MusicSnapshot snap = mPlayerGateway.getStatus();
            boolean isPlaying = snap != null && snap.isPlaying;
            boolean isMuted = mPlayerGateway.isMuted();
            int volPct = Math.round(mPlayerGateway.getVolume() * 100f);

            JSONObject music = new JSONObject();
            music.put("panel", "music");
            music.put("title", "Music");

            JSONObject statusObj = new JSONObject();
            statusObj.put("text", statusText);
            statusObj.put("tone", tone);
            music.put("status", statusObj);

            JSONArray buttons = new JSONArray();
            buttons.put(makeHudBtn("prev", "Prev", "music.prev", false));
            buttons.put(makeHudBtn("play", isPlaying ? "Pause" : "Play", "music.toggle", isPlaying));
            buttons.put(makeHudBtn("next", "Next", "music.next", false));
            buttons.put(makeHudBtn("mute", isMuted ? "Unmute" : "Mute", "music.mute", isMuted));
            music.put("buttons", buttons);

            JSONArray sliders = new JSONArray();
            JSONObject volSlider = new JSONObject();
            volSlider.put("id", "music_vol");
            volSlider.put("label", "Volume musik");
            volSlider.put("action", "music.volume");
            volSlider.put("value", volPct);
            volSlider.put("max", 100);
            sliders.put(volSlider);
            music.put("sliders", sliders);

            JSONArray rows = new JSONArray();
            if (mCurrentTrack != null) {
                JSONObject nowRow = new JSONObject();
                nowRow.put("label", mCurrentTrack.title);
                nowRow.put("sub", mCurrentTrack.artist + " · @" + mCurrentTrack.requester);
                nowRow.put("trailing", isPlaying ? "Diputar" : "Dijeda");
                rows.put(nowRow);
            } else {
                JSONObject emptyRow = new JSONObject();
                emptyRow.put("label", "Tidak ada lagu aktif");
                emptyRow.put("sub", statusText);
                emptyRow.put("trailing", "");
                rows.put(emptyRow);
            }

            if (mQueue.isEmpty()) {
                JSONObject qEmpty = new JSONObject();
                qEmpty.put("label", "Antrean kosong");
                qEmpty.put("sub", "Kirim !play <judul> di chat");
                qEmpty.put("trailing", "");
                rows.put(qEmpty);
            } else {
                for (int i = 0; i < mQueue.size() && i < 10; i++) {
                    NativeQueueItem q = mQueue.get(i);
                    JSONObject row = new JSONObject();
                    row.put("label", "#" + (i + 1) + " " + q.title);
                    row.put("sub", "@" + q.requester);
                    row.put("trailing", q.durationSec > 0 ? (q.durationSec + "s") : "");
                    rows.put(row);
                }
            }
            music.put("rows", rows);
            music.put("emptyText", "Tidak ada lagu di antrean.");

            JSONObject panels = new JSONObject();
            panels.put("music", music);
            JSONObject wrapper = new JSONObject();
            wrapper.put("panels", panels);
            return wrapper.toString();
        } catch (JSONException e) {
            return "{}";
        }
    }

    @NonNull
    private static JSONObject makeHudBtn(
            @NonNull String id,
            @NonNull String label,
            @NonNull String action,
            boolean active
    ) throws JSONException {
        JSONObject btn = new JSONObject();
        btn.put("id", id);
        btn.put("label", label);
        btn.put("action", action);
        btn.put("active", active);
        return btn;
    }

    @NonNull
    private String buildQueueSummaryText() {
        synchronized (mLock) {
            String cur = mCurrentTrack != null ? ("Diputar: " + mCurrentTrack.title) : "Tidak ada lagu diputar";
            return cur + " (" + mQueue.size() + " di antrean)";
        }
    }

    // =========================================================================
    // LOCAL STAGED STORAGE CONFINEMENT & CLEANUP HELPERS
    // =========================================================================

    @NonNull
    static String extractSafeLocalAssetKey(@Nullable String rawUri) {
        if (rawUri == null) return "";
        String trimmed = rawUri.trim();
        if (!trimmed.startsWith(NATIVE_LOCAL_URI_PREFIX)) return "";
        String key = trimmed.substring(NATIVE_LOCAL_URI_PREFIX.length()).trim();
        return SAFE_LOCAL_ASSET_KEY.matcher(key).matches() ? key : "";
    }

    @Nullable
    static File resolveExistingStagedAudioFile(@Nullable File baseDir, @Nullable String assetKey) {
        if (baseDir == null || assetKey == null) return null;
        String key = assetKey.trim();
        if (!SAFE_LOCAL_ASSET_KEY.matcher(key).matches()) return null;
        if (!baseDir.exists() || !baseDir.isDirectory()) return null;
        for (String ext : ALLOWED_LOCAL_EXTENSIONS) {
            File candidate = resolveConfinedFile(baseDir, key + "." + ext);
            if (candidate != null && candidate.exists() && candidate.isFile() && candidate.length() > 0L) {
                return candidate;
            }
        }
        return null;
    }

    @Nullable
    private static File resolveConfinedFile(@NonNull File baseDir, @NonNull String fileName) {
        if (fileName.isEmpty() || fileName.contains("/") || fileName.contains("\\") || fileName.contains("..")) {
            return null;
        }
        try {
            String canonicalBase = baseDir.getCanonicalPath();
            File candidate = new File(baseDir, fileName);
            String canonicalCandidate = candidate.getCanonicalPath();
            if (!canonicalCandidate.startsWith(canonicalBase + File.separator)) {
                return null;
            }
            return candidate;
        } catch (IOException ignored) {
            return null;
        }
    }

    private void removeExistingVariantsForKeyLocked(@NonNull String key) {
        for (String ext : ALLOWED_LOCAL_EXTENSIONS) {
            File candidate = resolveConfinedFile(mStagedAudioDir, key + "." + ext);
            if (candidate != null && candidate.exists() && candidate.isFile()) {
                //noinspection ResultOfMethodCallIgnored
                candidate.delete();
            }
        }
    }

    private boolean ensureStorageBudgetLocked(int incomingBytes, @NonNull String incomingKey) {
        if (!mStagedAudioDir.exists() || !mStagedAudioDir.isDirectory()) {
            return incomingBytes <= MAX_STAGED_STORAGE_BYTES;
        }
        File[] files = mStagedAudioDir.listFiles();
        if (files == null) return true;
        long total = 0L;
        for (File f : files) {
            if (f != null && f.isFile()) {
                String name = f.getName();
                if (name.startsWith(incomingKey + ".")) continue;
                total += f.length();
            }
        }
        if (total + incomingBytes <= MAX_STAGED_STORAGE_BYTES) {
            return true;
        }
        Set<String> referencedKeys = collectReferencedLocalKeysLocked();
        Arrays.sort(files, Comparator.comparingLong(File::lastModified));
        for (File f : files) {
            if (f == null || !f.isFile()) continue;
            String name = f.getName();
            if (name.startsWith(incomingKey + ".")) continue;
            int dot = name.lastIndexOf('.');
            String key = dot > 0 ? name.substring(0, dot) : "";
            if (!referencedKeys.contains(key)) {
                long len = f.length();
                if (f.delete()) {
                    total -= len;
                    if (total + incomingBytes <= MAX_STAGED_STORAGE_BYTES) {
                        return true;
                    }
                }
            }
        }
        return total + incomingBytes <= MAX_STAGED_STORAGE_BYTES;
    }

    @NonNull
    private Set<String> collectReferencedLocalKeysLocked() {
        Set<String> keys = new LinkedHashSet<>();
        if (mCurrentTrack != null && !mCurrentTrack.localAssetKey.isEmpty()) {
            keys.add(mCurrentTrack.localAssetKey);
        }
        for (NativeQueueItem q : mQueue) {
            if (!q.localAssetKey.isEmpty()) {
                keys.add(q.localAssetKey);
            }
        }
        for (NativeQueueItem prev : mPreviousTracks) {
            if (!prev.localAssetKey.isEmpty()) {
                keys.add(prev.localAssetKey);
            }
        }
        return keys;
    }

    private void pruneUnreferencedStagedAudioLocked(long deleteBeforeLastModifiedMs) {
        if (!mStagedAudioDir.exists() || !mStagedAudioDir.isDirectory()) return;
        File[] files = mStagedAudioDir.listFiles();
        if (files == null) return;
        Set<String> referenced = collectReferencedLocalKeysLocked();
        for (File f : files) {
            if (f == null || !f.isFile()) continue;
            String name = f.getName();
            int dot = name.lastIndexOf('.');
            String key = dot > 0 ? name.substring(0, dot) : "";
            if (!referenced.contains(key) && f.lastModified() <= deleteBeforeLastModifiedMs) {
                File confined = resolveConfinedFile(mStagedAudioDir, name);
                if (confined != null) {
                    //noinspection ResultOfMethodCallIgnored
                    confined.delete();
                }
            }
        }
    }

    private void clearAllStagedAudioLocked() {
        if (!mStagedAudioDir.exists() || !mStagedAudioDir.isDirectory()) return;
        File[] files = mStagedAudioDir.listFiles();
        if (files == null) return;
        for (File f : files) {
            if (f == null || !f.isFile()) continue;
            File confined = resolveConfinedFile(mStagedAudioDir, f.getName());
            if (confined != null) {
                //noinspection ResultOfMethodCallIgnored
                confined.delete();
            }
        }
    }

    @Nullable
    private static String resolveAllowedLocalAudioExtension(
            @Nullable String mimeType,
            @Nullable String fileName
    ) {
        String lowerMime = mimeType != null ? mimeType.trim().toLowerCase(Locale.ROOT) : "";
        int semi = lowerMime.indexOf(';');
        if (semi >= 0) {
            lowerMime = lowerMime.substring(0, semi).trim();
        }
        if ("audio/mpeg".equals(lowerMime) || "audio/mp3".equals(lowerMime)) return "mp3";
        if ("audio/mp4".equals(lowerMime) || "audio/m4a".equals(lowerMime) || "audio/x-m4a".equals(lowerMime)) return "m4a";
        if ("audio/aac".equals(lowerMime) || "audio/x-aac".equals(lowerMime)) return "aac";
        if ("audio/ogg".equals(lowerMime) || "application/ogg".equals(lowerMime)) return "ogg";
        if ("audio/opus".equals(lowerMime)) return "opus";
        if ("audio/wav".equals(lowerMime) || "audio/x-wav".equals(lowerMime) || "audio/wave".equals(lowerMime)) return "wav";
        if ("audio/flac".equals(lowerMime) || "audio/x-flac".equals(lowerMime)) return "flac";
        if ("audio/webm".equals(lowerMime)) return "webm";

        if (lowerMime.isEmpty() || "application/octet-stream".equals(lowerMime)) {
            if (fileName != null) {
                String cleanName = fileName.trim().toLowerCase(Locale.ROOT);
                int dot = cleanName.lastIndexOf('.');
                if (dot >= 0 && dot + 1 < cleanName.length()) {
                    String ext = cleanName.substring(dot + 1);
                    if (isAllowedLocalExtension(ext)) {
                        return ext;
                    }
                }
            }
        }
        return null;
    }

    private static boolean isAllowedLocalExtension(@NonNull String ext) {
        for (String allowed : ALLOWED_LOCAL_EXTENSIONS) {
            if (allowed.equals(ext)) return true;
        }
        return false;
    }

    @NonNull
    private static String normalizeLocalAudioMime(@Nullable String rawMime, @NonNull String ext) {
        if (rawMime != null) {
            String clean = rawMime.trim().toLowerCase(Locale.ROOT);
            int semi = clean.indexOf(';');
            if (semi >= 0) clean = clean.substring(0, semi).trim();
            if (clean.startsWith("audio/")) return clean;
        }
        if ("m4a".equals(ext)) return "audio/mp4";
        if ("ogg".equals(ext)) return "audio/ogg";
        if ("opus".equals(ext)) return "audio/opus";
        if ("wav".equals(ext)) return "audio/wav";
        if ("flac".equals(ext)) return "audio/flac";
        if ("aac".equals(ext)) return "audio/aac";
        if ("webm".equals(ext)) return "audio/webm";
        return "audio/mpeg";
    }

    // =========================================================================
    // LICENSE, URL & PARSE HELPERS
    // =========================================================================

    @Nullable
    private static String classifyClearedAudiusLicense(@NonNull JSONObject raw) {
        JSONObject ccObj = raw.optJSONObject("creative_commons");
        String ccStr = raw.optString("creative_commons", "").trim();
        String licStr = raw.optString("license", "").trim();
        if (ccObj != null) {
            if (!ccObj.optBoolean("allow_commercial", true) || !ccObj.optBoolean("allow_derivative", true)) {
                return null;
            }
            ccStr = ccObj.optString("license", "").trim();
        }
        String text = !ccStr.isEmpty() ? ccStr : licStr;
        if (text.isEmpty()) return null;
        if (text.toLowerCase(Locale.ROOT).startsWith("https://")) {
            return isClearedCcUrl(text) ? "Creative Commons" : null;
        }
        String lower = text.toLowerCase(Locale.ROOT);
        if (lower.contains("oml") || lower.contains("open music license")
                || lower.contains("all rights reserved") || lower.contains("pdm")
                || lower.contains("noncommercial") || lower.contains("non-commercial")
                || lower.contains("noderivatives") || lower.contains("no-derivatives")
                || lower.matches(".*(?:^|[\\s_-])(nc|nd)(?:$|[\\s_-]).*")) {
            return null;
        }
        if (lower.matches(".*\\bcc[-\\s]?0\\b.*") || lower.contains("cczero") || lower.equals("public domain")) {
            return "CC0 Public Domain";
        }
        if (lower.matches(".*\\bcc[-\\s]?by[-\\s]?sa\\b.*") || lower.equals("by-sa")) {
            return "CC BY-SA";
        }
        if (lower.matches(".*\\bcc[-\\s]?by\\b.*") || lower.equals("by") || lower.contains("attribution")) {
            return "CC BY";
        }
        return null;
    }

    private static boolean isClearedCcUrl(@Nullable String rawUrl) {
        if (rawUrl == null) return false;
        String trimmed = rawUrl.trim();
        if (trimmed.isEmpty() || trimmed.contains("..") || trimmed.contains("?") || trimmed.contains("#")) {
            return false;
        }
        try {
            URL url = new URL(trimmed);
            if (!"https".equalsIgnoreCase(url.getProtocol())) return false;
            if (!"creativecommons.org".equalsIgnoreCase(url.getHost())) return false;
            String path = url.getPath();
            if (path == null || path.contains("//")) return false;
            if (CC_URL_PDM.matcher(path).matches()) return false;
            return CC_URL_ZERO.matcher(path).matches()
                    || CC_URL_BY.matcher(path).matches()
                    || CC_URL_BY_SA.matcher(path).matches();
        } catch (Exception ignored) {
            return false;
        }
    }

    private static boolean isDirectPlayableUrl(@Nullable String url) {
        if (url == null) return false;
        String lower = url.trim().toLowerCase(Locale.ROOT);
        if (!lower.startsWith("https://") && !lower.startsWith("http://")) return false;
        return !lower.contains("youtube.com") && !lower.contains("youtu.be")
                && !lower.contains("spotify.com") && !lower.contains("soundcloud.com")
                && !lower.contains("tiktok.com");
    }

    private static boolean isValidAudiusOrigin(@Nullable String origin) {
        if (origin == null) return false;
        String trimmed = origin.trim();
        if (!trimmed.startsWith("https://")) return false;
        try {
            URL u = new URL(trimmed);
            String host = u.getHost().toLowerCase(Locale.ROOT);
            return !host.isEmpty() && !"localhost".equals(host)
                    && !host.endsWith(".local") && !host.endsWith(".internal")
                    && !host.matches("^\\d+\\.\\d+\\.\\d+\\.\\d+$");
        } catch (Exception ignored) {
            return false;
        }
    }

    private static final class DefaultHttpJsonTransport implements HttpJsonTransport {
        @Override
        @NonNull
        public HttpJsonResponse getJson(@NonNull String urlString) throws IOException {
            HttpURLConnection conn = null;
            try {
                URL url = new URL(urlString);
                conn = (HttpURLConnection) url.openConnection();
                conn.setRequestMethod("GET");
                conn.setConnectTimeout(HTTP_TIMEOUT_MS);
                conn.setReadTimeout(HTTP_TIMEOUT_MS);
                conn.setRequestProperty("Accept", "application/json");
                conn.setRequestProperty("User-Agent", "SYNTXRR-StreamTools/1.0");
                int code = conn.getResponseCode();
                if (code < 200 || code >= 300) {
                    return new HttpJsonResponse(code, null);
                }
                StringBuilder sb = new StringBuilder();
                try (BufferedReader br = new BufferedReader(
                        new InputStreamReader(conn.getInputStream(), StandardCharsets.UTF_8))) {
                    String line;
                    while ((line = br.readLine()) != null) {
                        sb.append(line);
                    }
                }
                try {
                    return new HttpJsonResponse(code, new JSONObject(sb.toString()));
                } catch (JSONException parseErr) {
                    throw new IOException("Respons JSON katalog tidak valid.", parseErr);
                }
            } finally {
                if (conn != null) {
                    conn.disconnect();
                }
            }
        }
    }

    private static final class AndroidMusicPlayerGateway implements MusicPlayerGateway {
        private final NativeMusicPlayer mPlayer;

        AndroidMusicPlayerGateway(@NonNull NativeMusicPlayer player) {
            this.mPlayer = player;
        }

        @Override
        public void setBackgroundEventListener(@Nullable NativeMusicPlayer.OnMusicEventListener listener) {
            mPlayer.setBackgroundEventListener(listener);
        }

        @Override
        public boolean playUri(
                @NonNull String trackId,
                @NonNull String title,
                @NonNull String artist,
                @NonNull String sourceUri,
                float volume,
                long minimumDurationMs
        ) {
            return mPlayer.playUri(trackId, title, artist, sourceUri, volume, minimumDurationMs);
        }

        @Override
        public void stop() {
            mPlayer.stop();
        }

        @Override
        @Nullable
        public NativeMusicPlayer.MusicSnapshot getStatus() {
            return mPlayer.getStatus();
        }

        @Override
        public boolean isMuted() {
            return mPlayer.isMuted();
        }

        @Override
        public float getVolume() {
            return mPlayer.getVolume();
        }
    }

    @NonNull
    private static String extractChatText(@NonNull JSONObject eventJson) {
        String[] keys = { "content", "comment", "message", "detail" };
        for (String k : keys) {
            String v = eventJson.optString(k, "").trim();
            if (!v.isEmpty()) return v;
        }
        return "";
    }

    @NonNull
    private static String firstNonEmpty(String... values) {
        for (String v : values) {
            if (v != null && !v.trim().isEmpty()) return v.trim();
        }
        return "";
    }

    @NonNull
    private static String encode(@NonNull String s) {
        try {
            return URLEncoder.encode(s, StandardCharsets.UTF_8.name());
        } catch (Exception e) {
            return s;
        }
    }

    @NonNull
    private static String encodePath(@NonNull String path) {
        String[] parts = path.split("/");
        StringBuilder out = new StringBuilder();
        for (int i = 0; i < parts.length; i++) {
            if (i > 0) out.append('/');
            out.append(encode(parts[i]).replace("+", "%20"));
        }
        return out.toString();
    }

    @NonNull
    private static String stripHtml(@NonNull String raw) {
        return raw.replaceAll("<[^>]+>", " ").replaceAll("\\s+", " ").trim();
    }

    private static long parseArchiveDuration(@Nullable Object raw) {
        if (raw == null) return 0L;
        if (raw instanceof Number) {
            return Math.max(0L, Math.round(((Number) raw).doubleValue()));
        }
        String s = String.valueOf(raw).trim();
        if (s.isEmpty()) return 0L;
        if (s.matches("^\\d+(?:\\.\\d+)?$")) {
            try {
                return Math.max(0L, Math.round(Double.parseDouble(s)));
            } catch (Exception ignored) {
                return 0L;
            }
        }
        String[] parts = s.split(":");
        try {
            if (parts.length == 2) {
                return Long.parseLong(parts[0]) * 60L + Math.round(Double.parseDouble(parts[1]));
            }
            if (parts.length == 3) {
                return Long.parseLong(parts[0]) * 3600L
                        + Long.parseLong(parts[1]) * 60L
                        + Math.round(Double.parseDouble(parts[2]));
            }
        } catch (Exception ignored) {
        }
        return 0L;
    }
}
