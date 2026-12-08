package com.syntxrr.streamtools;

import android.content.Context;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;

import androidx.annotation.NonNull;
import androidx.annotation.Nullable;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.regex.Matcher;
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
 *  - Antrean terkelola, pemutaran langsung lewat {@link NativeMusicPlayer}, auto-advance
 *    saat trek selesai, dan sinkronisasi panel Music ke {@link FloatingHudManager} serta
 *    rekonsiliasi state ke JS ketika WebView kembali interaktif.
 */
public class NativeSongRequestManager {

    private static final String TAG = "NativeSongReqMgr";
    private static final int HTTP_TIMEOUT_MS = 8000;
    private static final long MIN_DURATION_SEC = 45L;
    private static final long MIN_DURATION_MS = MIN_DURATION_SEC * 1000L;
    private static final int MAX_SEEN_COMMANDS = 512;
    private static final int MAX_HISTORY_ENTRIES = 40;
    private static final String AUDIUS_APP_NAME = "SYNTXRR_STREAM";

    private static final Pattern CC_URL_ZERO = Pattern.compile("^/publicdomain/zero/1\\.0/?$", Pattern.CASE_INSENSITIVE);
    private static final Pattern CC_URL_BY = Pattern.compile("^/licenses/by/(1\\.0|2\\.0|2\\.1|2\\.5|3\\.0|4\\.0)/?$", Pattern.CASE_INSENSITIVE);
    private static final Pattern CC_URL_BY_SA = Pattern.compile("^/licenses/by-sa/(1\\.0|2\\.0|2\\.1|2\\.5|3\\.0|4\\.0)/?$", Pattern.CASE_INSENSITIVE);
    private static final Pattern CC_URL_PDM = Pattern.compile("^/publicdomain/mark/1\\.0/?$", Pattern.CASE_INSENSITIVE);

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
            return obj;
        }

        @Nullable
        static NativeQueueItem fromJson(@Nullable JSONObject obj) {
            if (obj == null) return null;
            String id = obj.optString("id", "").trim();
            String title = obj.optString("title", "").trim();
            String url = obj.optString("url", "").trim();
            if (id.isEmpty() || title.isEmpty() || url.isEmpty()) return null;
            // Hanya URL http/https langsung yang dapat diputar di background tanpa Blob IndexedDB JS
            if (!url.startsWith("http://") && !url.startsWith("https://")) return null;
            long dur = Math.max(0L, obj.optLong("durationSec", 0L));
            if (dur > 0 && dur < MIN_DURATION_SEC) return null;
            return new NativeQueueItem(
                    id,
                    title,
                    obj.optString("artist", "Unknown Artist").trim(),
                    obj.optString("provider", "open_cc"),
                    obj.optString("providerTrackId", id),
                    obj.optString("sourceType", "open_cc"),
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

    private final Context mAppContext;
    private final Handler mMainHandler = new Handler(Looper.getMainLooper());
    private final ExecutorService mExecutor = Executors.newSingleThreadExecutor();
    private final Object mLock = new Object();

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
                    boolean jsInteractive = FloatingCompanionPlugin.isJsRuntimeInteractive();
                    if (!jsInteractive && "completed".equals(status)) {
                        handleTrackFinishedOrErrored(trackId, true, null, hud);
                    } else if (!jsInteractive && "error".equals(status)) {
                        handleTrackFinishedOrErrored(trackId, false, errorMessage, hud);
                    } else if (hud != null) {
                        hud.applyNativeMusicSnapshot(NativeMusicPlayer.getInstance(mAppContext).getStatus());
                    }
                }

                @Override
                public void onTransportCommand(String command) {
                    if ("next".equals(command) && !FloatingCompanionPlugin.isJsRuntimeInteractive()) {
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
        try {
            NativeMusicPlayer.getInstance(mAppContext).setBackgroundEventListener(mBgPlayerListener);
        } catch (Exception err) {
            Log.w(TAG, "Gagal pasang listener background music: " + err.getMessage());
        }
    }

    public void attachHudManager(@Nullable FloatingHudManager hud) {
        synchronized (mLock) {
            mHudManager = hud;
        }
    }

    public void syncFromJs(@Nullable JSONObject payload) {
        if (payload == null) return;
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
            if (payload.has("muted")) {
                mAudioMuted = payload.optBoolean("muted", mAudioMuted);
            }
            if (payload.has("volumeUnit")) {
                double v = payload.optDouble("volumeUnit", mVolumeUnit);
                if (!Double.isNaN(v) && !Double.isInfinite(v)) {
                    mVolumeUnit = (float) Math.max(0.0, Math.min(1.0, v));
                }
            }
            if (payload.has("operatingMode")) {
                mOperatingMode = payload.optString("operatingMode", mOperatingMode);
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

            // Hanya timpa queue/currentTrack dari JS jika native belum memodifikasi state selama background
            if (!mNativeStateDirtySinceSync) {
                if (payload.has("queue")) {
                    JSONArray qArr = payload.optJSONArray("queue");
                    mQueue.clear();
                    if (qArr != null) {
                        for (int i = 0; i < qArr.length() && mQueue.size() < mMaxQueueSize; i++) {
                            NativeQueueItem item = NativeQueueItem.fromJson(qArr.optJSONObject(i));
                            if (item != null) mQueue.add(item);
                        }
                    }
                }
                if (payload.has("currentTrack")) {
                    JSONObject curObj = payload.optJSONObject("currentTrack");
                    mCurrentTrack = NativeQueueItem.fromJson(curObj);
                }
            }
        }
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
                if (!FloatingCompanionPlugin.isJsRuntimeInteractive()) {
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
                NativeMusicPlayer.MusicSnapshot snap = NativeMusicPlayer.getInstance(mAppContext).getStatus();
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

        if (lower.equals("!next") || lower.equals("!skip")) {
            return handleHostSkipCommand(senderUser, senderUserId, connector, hud);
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

        final boolean exemptFromCooldown = isVerifiedHost(senderUserId, connector);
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
        mExecutor.submit(() -> resolveAndEnqueue(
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
            @NonNull TikTokLiveConnector connector,
            @Nullable FloatingHudManager hud
    ) {
        if (!isVerifiedHost(senderUserId, connector)) {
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

    private boolean isVerifiedHost(@NonNull String senderUserId, @NonNull TikTokLiveConnector connector) {
        if (senderUserId.isEmpty()) return false;
        if (!connector.isLiveConnected()) return false;
        String roomOwnerUserId = connector.getRoomOwnerUserId().trim();
        String roomId = connector.getRoomId().trim();
        if (roomOwnerUserId.isEmpty() || roomId.isEmpty()) return false;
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
            List<NativeQueueItem> candidates = searchPlayableCandidates(query, requester, requesterUserId, 5);
            if (candidates.isEmpty()) {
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
                NativeMusicPlayer.MusicSnapshot snap = NativeMusicPlayer.getInstance(mAppContext).getStatus();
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
            Log.w(TAG, "resolveAndEnqueue gagal: " + err.getMessage());
            String msg = "Gagal mencari lagu di background.";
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
        mMainHandler.post(() -> {
            NativeMusicPlayer player = NativeMusicPlayer.getInstance(mAppContext);
            boolean started = player.playUri(
                    item.id,
                    item.title,
                    item.artist,
                    item.url,
                    vol,
                    MIN_DURATION_MS
            );
            FloatingHudManager currentHud = hud != null ? hud : mHudManager;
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
        mMainHandler.post(() -> {
            NativeMusicPlayer.getInstance(mAppContext).stop();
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
        if (!backend.isEmpty() && out.size() < maxCandidates) {
            addUniqueCandidate(out, searchBackend(backend, query, requester, requesterUserId), maxCandidates);
        }
        if (!jamendoId.isEmpty() && jamendoCleared && out.size() < maxCandidates) {
            addUniqueCandidate(out, searchJamendo(jamendoId, query, requester, requesterUserId), maxCandidates);
        }
        if (allowAudius && out.size() < maxCandidates) {
            addUniqueCandidate(out, searchAudius(query, requester, requesterUserId), maxCandidates);
        }
        if (allowWikimedia && out.size() < maxCandidates) {
            addUniqueCandidate(out, searchWikimedia(query, requester, requesterUserId), maxCandidates);
        }
        if (allowArchive && out.size() < maxCandidates) {
            addUniqueCandidate(out, searchInternetArchive(query, requester, requesterUserId), maxCandidates);
        }
        return out;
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
    ) {
        try {
            String cleanBase = baseUrl.replaceAll("/+$", "");
            String reqUrl = cleanBase + "/api/music/search?q=" + encode(query) + "&limit=5";
            JSONObject json = httpGetJsonObject(reqUrl);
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
                        "sr_be_" + System.currentTimeMillis(),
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
        } catch (Exception ignored) {
        }
        return null;
    }

    @Nullable
    private NativeQueueItem searchJamendo(
            @NonNull String clientId,
            @NonNull String query,
            @NonNull String requester,
            @NonNull String requesterUserId
    ) {
        try {
            String url = "https://api.jamendo.com/v3.0/tracks/?client_id=" + encode(clientId)
                    + "&format=json&limit=5&search=" + encode(query)
                    + "&include=licenses&audioformat=mp32";
            JSONObject json = httpGetJsonObject(url);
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
                        "sr_jam_" + System.currentTimeMillis(),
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
        } catch (Exception ignored) {
        }
        return null;
    }

    @Nullable
    private NativeQueueItem searchAudius(
            @NonNull String query,
            @NonNull String requester,
            @NonNull String requesterUserId
    ) {
        List<String> hosts = resolveAudiusHosts();
        for (String origin : hosts) {
            try {
                String url = origin + "/v1/tracks/search?query=" + encode(query)
                        + "&app_name=" + AUDIUS_APP_NAME;
                JSONObject json = httpGetJsonObject(url);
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
                                "sr_aud_" + System.currentTimeMillis(),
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
            } catch (Exception ignored) {
            }
        }
        return null;
    }

    @NonNull
    private List<String> resolveAudiusHosts() {
        long now = System.currentTimeMillis();
        synchronized (mLock) {
            if (!mAudiusCachedHosts.isEmpty() && (now - mAudiusHostsFetchedAtMs) < 300_000L) {
                return new ArrayList<>(mAudiusCachedHosts);
            }
        }
        List<String> resolved = new ArrayList<>();
        try {
            JSONObject obj = httpGetJsonObject("https://api.audius.co");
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
        } catch (Exception ignored) {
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
    ) {
        try {
            String url = "https://commons.wikimedia.org/w/api.php?action=query&generator=search"
                    + "&gsrnamespace=6&gsrsearch=" + encode("filetype:audio " + query)
                    + "&gsrlimit=6&prop=imageinfo&iiprop=url|mime|duration|extmetadata&format=json";
            JSONObject json = httpGetJsonObject(url);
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
                            "sr_wiki_" + System.currentTimeMillis(),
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
            if (bestMatch != null) return bestMatch;
        } catch (Exception ignored) {
        }
        return null;
    }

    @Nullable
    private NativeQueueItem searchInternetArchive(
            @NonNull String query,
            @NonNull String requester,
            @NonNull String requesterUserId
    ) {
        try {
            String qExpr = "mediatype:(audio) AND (" + query + ") AND (licenseurl:(*licenses/by/* OR *publicdomain/zero* OR *licenses/by-sa*))";
            String url = "https://archive.org/advancedsearch.php?q=" + encode(qExpr)
                    + "&fl[]=identifier,title,creator,licenseurl&rows=4&page=1&output=json";
            JSONObject json = httpGetJsonObject(url);
            JSONObject resp = json != null ? json.optJSONObject("response") : null;
            JSONArray docs = resp != null ? resp.optJSONArray("docs") : null;
            if (docs == null) return null;
            NativeQueueItem bestMatch = null;
            int bestScore = -1;
            for (int i = 0; i < docs.length(); i++) {
                JSONObject doc = docs.optJSONObject(i);
                if (doc == null) continue;
                String identifier = doc.optString("identifier", "").trim();
                if (identifier.isEmpty()) continue;
                JSONObject meta = httpGetJsonObject("https://archive.org/metadata/" + encode(identifier));
                if (meta == null) continue;
                JSONObject metaBlock = meta.optJSONObject("metadata");
                String licenseUrl = metaBlock != null ? metaBlock.optString("licenseurl", doc.optString("licenseurl", "")).trim() : "";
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
                                "sr_ia_" + System.currentTimeMillis(),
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
            if (bestMatch != null) return bestMatch;
        } catch (Exception ignored) {
        }
        return null;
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
                row.put("id", "native_sr_notice_" + System.currentTimeMillis());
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
        mMainHandler.post(() -> {
            hudRef.pushPanelModel(modelRef);
            hudRef.applyNativeMusicSnapshot(NativeMusicPlayer.getInstance(mAppContext).getStatus());
        });
    }

    @NonNull
    private String buildHudMusicModelJson(@NonNull String statusText, @NonNull String tone) {
        try {
            NativeMusicPlayer.MusicSnapshot snap = NativeMusicPlayer.getInstance(mAppContext).getStatus();
            boolean isPlaying = snap != null && snap.isPlaying;
            boolean isMuted = NativeMusicPlayer.getInstance(mAppContext).isMuted();
            int volPct = Math.round(NativeMusicPlayer.getInstance(mAppContext).getVolume() * 100f);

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

    @Nullable
    private static JSONObject httpGetJsonObject(@NonNull String urlString) {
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
            if (code < 200 || code >= 300) return null;
            StringBuilder sb = new StringBuilder();
            try (BufferedReader br = new BufferedReader(
                    new InputStreamReader(conn.getInputStream(), StandardCharsets.UTF_8))) {
                String line;
                while ((line = br.readLine()) != null) {
                    sb.append(line);
                }
            }
            return new JSONObject(sb.toString());
        } catch (Exception ignored) {
            return null;
        } finally {
            if (conn != null) {
                conn.disconnect();
            }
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
