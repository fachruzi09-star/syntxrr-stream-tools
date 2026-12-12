package com.syntxrr.streamtools;

import android.Manifest;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import android.util.Log;

import androidx.annotation.NonNull;
import androidx.annotation.Nullable;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.content.ContextCompat;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

import android.util.Base64;

import androidx.core.content.FileProvider;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.lang.ref.WeakReference;
import java.nio.charset.StandardCharsets;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Iterator;
import java.util.List;

/**
 * FloatingCompanionPlugin
 * Capacitor bridge exposing native Android permissions and CompanionService
 * lifecycle controls to the SYNTXRR STREAM web application.
 *
 * Phase 4.4 / P0-2: the Floating HUD is native-first (it must render above the TikTok app).
 * Native TikTok LIVE states and events update FloatingHudManager directly without waiting
 * for a WebView round-trip, while JS listeners continue receiving events for TTS, SFX,
 * Song Request, and in-app UI. Listener & HUD lifecycle follow CompanionService so
 * Activity pause/recreation never drops live events.
 */
@CapacitorPlugin(
    name = "FloatingCompanion",
    permissions = {
        @Permission(
            alias = "notifications",
            strings = { Manifest.permission.POST_NOTIFICATIONS }
        ),
        @Permission(
            alias = "microphone",
            strings = { Manifest.permission.RECORD_AUDIO }
        )
    }
)
public class FloatingCompanionPlugin extends Plugin {

    private static final long[] MIXER_PROMO_RETRY_DELAYS_MS = { 120L, 250L, 500L };

    private static final long EVENT_BATCH_FLUSH_INTERVAL_MS = 90L;
    private static final int EVENT_BATCH_EARLY_FLUSH_SIZE = 64;
    private static final int EVENT_BATCH_PENDING_CAPACITY = 256;
    /** Jeda sebelum fallback JS yang gagal terkirim dicoba ulang (hindari loop panas). */
    private static final long EVENT_BATCH_JS_RETRY_DELAY_MS = 1500L;
    /** Batas percobaan kirim ulang satu event fallback JS. */
    private static final int MAX_JS_DELIVERY_RETRIES = 3;
    /** Field internal (tidak dibaca JS) untuk menghitung percobaan kirim ulang. */
    private static final String FIELD_JS_DELIVERY_RETRY = "nativeJsDeliveryRetry";
    /** Jeda pemeriksaan ACK yang belum datang (harus lebih kecil dari batas retry). */
    private static final long JS_ACK_SWEEP_INTERVAL_MS = 1200L;
    /** Kapasitas event fallback yang ditahan sampai ACK/retry selesai. */
    /** Kapasitas aktif retensi ACK; harus >= kapasitas antrean batch. */
    private static final int JS_ACK_RETENTION_CAPACITY = 512;

    private static final Object sSharedLock = new Object();
    private static final NativeTikTokEventBuffer sEventBuffer = new NativeTikTokEventBuffer();
    @Nullable
    private static volatile FloatingHudManager sSharedHudManager;
    @Nullable
    private static volatile WeakReference<FloatingCompanionPlugin> sActivePluginRef;
    private static volatile boolean sTikTokListenerAttached = false;

    private static final String RUNTIME_TAG = "SyntxrrLiveRuntime";

    /**
     * Jaring pengaman: bila WebView tidak pernah mengonfirmasi catch-up (mis. renderer
     * macet), event LIVE baru tetap kembali dimiliki JS setelah jendela ini.
     */
    private static final long CATCH_UP_GRACE_MS = 4000L;

    private final android.os.Handler mCatchUpHandler =
            new android.os.Handler(android.os.Looper.getMainLooper());

    /**
     * Batas percobaan timer catch-up. Timer TIDAK pernah memindahkan ownership: ia hanya
     * menutup penanda pemulihan, dan itu pun hanya bila backlog sudah selesai
     * diklasifikasikan. Bila backlog masih berjalan, timer berhenti tanpa mengubah status.
     */
    private static final int CATCH_UP_MAX_ATTEMPTS = 30;

    private int mCatchUpAttempts = 0;

    private final Runnable mCatchUpFinish = new Runnable() {
        @Override
        public void run() {
            NativeLiveSideEffectBridge runtime = obtainLiveRuntime();
            long latestBuffered = sEventBuffer.getLatestSequence();
            if (runtime.finishCatchUpIfBacklogDrained(latestBuffered)) {
                Log.i(RUNTIME_TAG, "catch-up backlog drained; recovery window closed");
                return;
            }
            if (mCatchUpAttempts >= CATCH_UP_MAX_ATTEMPTS) {
                Log.w(RUNTIME_TAG,
                        "catch-up backlog still incomplete; ownership left unchanged");
                return;
            }
            mCatchUpAttempts++;
            mCatchUpHandler.postDelayed(this, CATCH_UP_GRACE_MS);
        }
    };

    /**
     * Pemilik tunggal klasifikasi event LIVE (live vs replay vs sudah dieksekusi native).
     * WebView tidak lagi menjadi penentu apakah sebuah side effect boleh berjalan.
     */
    /**
     * Runtime dimiliki proses (bukan instance plugin) agar rekreasi Activity/renderer
     * tidak menaikkan generation dan tidak membersihkan ledger dedup. Sesi baru hanya
     * dimulai secara eksplisit oleh koneksi LIVE baru.
     */
    @Nullable
    private static volatile NativeLiveSideEffectBridge sSharedLiveRuntime;
    @Nullable
    private static volatile NativeTtsManager sSharedBackgroundTts;
    @Nullable
    private static volatile NativeSoundPoolManager sSharedSoundPoolManager;
    @Nullable
    private static volatile Context sSharedAppContext;

    @NonNull
    private static NativeLiveSideEffectBridge obtainLiveRuntime() {
        NativeLiveSideEffectBridge runtime = sSharedLiveRuntime;
        if (runtime != null) {
            return runtime;
        }
        synchronized (FloatingCompanionPlugin.class) {
            if (sSharedLiveRuntime == null) {
                sSharedLiveRuntime = new NativeLiveSideEffectBridge();
            }
            return sSharedLiveRuntime;
        }
    }

    /**
     * Dipanggil dari main thread: memasang executor native (TTS + SoundPool) ke runtime.
     * Executor bersifat process-scoped sehingga tetap aktif ketika MainActivity dihancurkan
     * selama CompanionService masih berjalan.
     */
    @NonNull
    private static NativeLiveSideEffectBridge ensureLiveRuntime(@NonNull Context context) {
        Context appContext = context.getApplicationContext();
        sSharedAppContext = appContext;
        NativeLiveSideEffectBridge runtime = obtainLiveRuntime();
        NativeTtsManager tts;
        NativeSoundPoolManager soundPool = getSharedSoundPoolManager(appContext);
        synchronized (sSharedLock) {
            if (sSharedBackgroundTts == null) {
                try {
                    sSharedBackgroundTts = new NativeTtsManager(appContext);
                } catch (Exception err) {
                    Log.w(RUNTIME_TAG, "TTS native background tidak tersedia: " + err.getMessage());
                }
            }
            tts = sSharedBackgroundTts;
        }
        runtime.attachExecutors(tts, soundPool);
        return runtime;
    }

    @NonNull
    private NativeLiveSideEffectBridge ensureLiveRuntime() {
        return ensureLiveRuntime(getContext().getApplicationContext());
    }

    /**
     * Menjalankan perintah musik HUD langsung pada pemutar native (MediaPlayer),
     * sehingga kontrol tetap bekerja ketika WebView tidak merespons. Status panel
     * HUD hanya diperbarui dari snapshot nyata, bukan tebakan optimistis.
     */
    private boolean applyNativeMusicCommand(@Nullable FloatingHudManager hud, @NonNull String action, int value) {
        NativeMusicPlayer player;
        try {
            player = NativeMusicPlayer.getInstance(getContext().getApplicationContext());
        } catch (Exception err) {
            Log.w(RUNTIME_TAG, "NativeMusicPlayer tidak tersedia: " + err.getMessage());
            return false;
        }
        NativeMusicPlayer.MusicSnapshot before = player.getStatus();
        boolean applied = false;
        switch (action) {
            case "music.toggle":
                if (before != null && before.isPlaying) {
                    applied = player.pause();
                } else if (before != null && before.trackId != null && before.trackId.length() > 0) {
                    applied = player.resume();
                }
                break;
            case "music.mute":
                player.toggleMute();
                applied = true;
                break;
            case "music.volume": {
                float volume = Math.max(0, Math.min(100, value)) / 100f;
                player.setVolume(volume);
                applied = true;
                break;
            }
            default:
                break;
        }
        try {
            NativeSongRequestManager.getInstance(getContext().getApplicationContext())
                    .setAudioVolumeUnit(player.getVolume(), player.isMuted());
        } catch (Exception ignored) {
        }
        if (hud != null) {
            hud.syncMusicAudioControls(player.isMuted(), Math.round(player.getVolume() * 100f));
            hud.applyNativeMusicSnapshot(player.getStatus());
        }
        return applied;
    }

    private static final TikTokLiveConnector.Listener sSharedTikTokListener =
            new TikTokLiveConnector.Listener() {
                @Override
                public void onStateChanged(@NonNull JSONObject stateJson) {
                    FloatingHudManager hud = getSharedHudManagerIfCreated();
                    if (hud != null) {
                        hud.updateNativeTikTokState(stateJson);
                    }
                    FloatingCompanionPlugin plugin = getActivePlugin();
                    if (plugin != null) {
                        plugin.emitToJs("tiktokLiveState", toJsObject(stateJson));
                    }
                }

                @Override
                public void onEventDecoded(@NonNull JSONObject eventJson) {
                    // 1. Rekam event ke bounded replay buffer native sebelum notifikasi JS.
                    JSONObject sequencedEvent = sEventBuffer.record(eventJson);
                    try {
                        sequencedEvent.put("nativeReceivedAtMs", System.currentTimeMillis());
                    } catch (JSONException ignored) {
                    }

                    // 2. Pertahankan alur Native Floating HUD menggunakan payload asli.
                    FloatingHudManager hud = getSharedHudManagerIfCreated();
                    if (hud != null) {
                        hud.pushNativeTikTokEvent(eventJson);
                    }

                    // 3. Klasifikasikan ownership SEKALI di native bahkan ketika MainActivity
                    //    sedang dihancurkan, agar TTS/SFX background berjalan dan replay JS
                    //    tidak mengulang side effect ketika WebView kembali aktif.
                    NativeLiveSideEffectBridge liveBridge = obtainLiveRuntime();
                    JSONObject ownedEvent = liveBridge.stampLiveEvent(sequencedEvent);
                    FloatingCompanionPlugin plugin = getActivePlugin();
                    boolean jsInteractive = liveBridge.isInteractive() && plugin != null;
                    boolean isCommand = isChatCommandEvent(sequencedEvent);
                    long cmdSessionId = sequencedEvent.optLong("nativeSessionId", sEventBuffer.getCurrentSessionId());
                    long cmdSequence = sequencedEvent.optLong("nativeSequence", 0L);

                    Context appCtx = sSharedAppContext;
                    if (appCtx == null && plugin != null) {
                        appCtx = plugin.getContext().getApplicationContext();
                        sSharedAppContext = appCtx;
                    }
                    if (!jsInteractive && isCommand && appCtx != null) {
                        NativeSongRequestManager.CommandDecision srDecision =
                                NativeSongRequestManager.getInstance(appCtx).handleChatEventInBackground(
                                        sequencedEvent,
                                        TikTokLiveConnector.getInstance(appCtx),
                                        hud
                                );
                        if (srDecision.handled) {
                            try {
                                ownedEvent.put("nativeSongRequestHandled", true);
                                ownedEvent.put("nativeSongRequestStage", srDecision.stage);
                                ownedEvent.put("nativeSongRequestReason", srDecision.reason);
                            } catch (JSONException ignored) {
                            }
                            liveBridge.getRuntime().recordCommandProcessedByNative(
                                    cmdSessionId,
                                    cmdSequence,
                                    srDecision.stage,
                                    srDecision.reason
                            );
                        }
                    }

                    if (plugin == null) {
                        if (isCommand && !ownedEvent.optBoolean("nativeSongRequestHandled", false)) {
                            liveBridge.getRuntime().recordCommandBufferedNativeOnly(
                                    cmdSessionId,
                                    cmdSequence,
                                    "webview-plugin-detached"
                            );
                        }
                        return;
                    }
                    plugin.enqueueTikTokEventForBatch(ownedEvent);
                }
            };

    private static boolean isChatCommandEvent(@Nullable JSONObject eventJson) {
        if (eventJson == null) {
            return false;
        }
        if (!"WebcastChatMessage".equals(eventJson.optString("method", ""))) {
            return false;
        }
        String[] candidates = {
                eventJson.optString("content", ""),
                eventJson.optString("comment", ""),
                eventJson.optString("message", ""),
                eventJson.optString("detail", "")
        };
        for (String text : candidates) {
            if (text != null) {
                String trimmed = text.trim();
                if (!trimmed.isEmpty()) {
                    return trimmed.startsWith("!");
                }
            }
        }
        return false;
    }

    @Nullable
    private static FloatingCompanionPlugin getActivePlugin() {
        WeakReference<FloatingCompanionPlugin> ref = sActivePluginRef;
        return ref != null ? ref.get() : null;
    }

    public static boolean isJsRuntimeInteractive() {
        NativeLiveSideEffectBridge runtime = sSharedLiveRuntime;
        return runtime != null && runtime.isInteractive() && getActivePlugin() != null;
    }

    @Nullable
    private static FloatingHudManager getSharedHudManagerIfCreated() {
        return sSharedHudManager;
    }

    public static void syncModeBStatusToHud(@Nullable ModeBStreamStatusSnapshot snapshot) {
        FloatingHudManager hud = getSharedHudManagerIfCreated();
        if (hud != null && snapshot != null) {
            hud.updateNativeModeBState(snapshot);
        }
    }

    /**
     * Dipanggil ketika CompanionService benar-benar dihentikan (termasuk saat Activity
     * sudah dihancurkan): lepas listener native, hentikan konektor jika masih aktif, dan
     * bersihkan buffer 60 item Floating HUD serta replay buffer proses.
     */
    public static void onNativeCompanionStopped(@NonNull Context appContext) {
        Context safeContext = appContext.getApplicationContext();
        TikTokLiveConnector connector = TikTokLiveConnector.getInstance(safeContext);
        connector.setListener(null);
        if (connector.isSessionActive()) {
            connector.disconnect("Companion Service dihentikan.");
        }

        FloatingCompanionPlugin activePlugin = getActivePlugin();
        if (activePlugin != null) {
            activePlugin.clearPendingTikTokEventBatch();
        }
        // Service benar-benar berhenti = sesi final: retensi ACK boleh dilepas.
        clearJsAckRetentionForSessionEnd();
        try {
            NativeSongRequestManager.getInstance(safeContext).clearSession();
        } catch (Exception ignored) {
        }
        sEventBuffer.beginSession();
        // Koneksi benar-benar berakhir: ini titik eksplisit untuk memulai sesi runtime baru.
        NativeLiveSideEffectBridge sharedRuntime = sSharedLiveRuntime;
        if (sharedRuntime != null) {
            sharedRuntime.beginSession(sEventBuffer.getCurrentSessionId());
        }

        final FloatingHudManager hud;
        final boolean shouldDestroyHud;
        final NativeTtsManager ttsToShutdown;
        final NativeSoundPoolManager soundPoolToRelease;
        synchronized (sSharedLock) {
            sTikTokListenerAttached = false;
            hud = sSharedHudManager;
            shouldDestroyHud = hud != null && getActivePlugin() == null;
            if (shouldDestroyHud) {
                sSharedHudManager = null;
            }
            if (getActivePlugin() == null) {
                ttsToShutdown = sSharedBackgroundTts;
                sSharedBackgroundTts = null;
                soundPoolToRelease = sSharedSoundPoolManager;
                sSharedSoundPoolManager = null;
            } else {
                ttsToShutdown = null;
                soundPoolToRelease = null;
                if (sSharedBackgroundTts != null) {
                    sSharedBackgroundTts.stop();
                }
            }
        }
        if (sharedRuntime != null && (ttsToShutdown != null || soundPoolToRelease != null)) {
            sharedRuntime.detachExecutors();
        }
        if (ttsToShutdown != null) {
            ttsToShutdown.shutdown();
        }
        if (soundPoolToRelease != null) {
            soundPoolToRelease.release();
        }
        if (hud != null) {
            hud.clearNativeTikTokSession(true);
            if (shouldDestroyHud) {
                hud.destroy();
            }
        }
    }

    private final Object mMicLock = new Object();
    private final CompanionService.OnCompanionLifecycleListener mServiceLifecycleListener =
            new CompanionService.OnCompanionLifecycleListener() {
                @Override
                public void onCompanionStopped() {
                    handleCompanionServiceStopped();
                }
            };

    @Override
    public void load() {
        super.load();
        synchronized (sSharedLock) {
            sActivePluginRef = new WeakReference<>(this);
        }
        CompanionService.setLifecycleListener(mServiceLifecycleListener);
        ensureLiveRuntime();
        getHudManager();
        attachTikTokConnectorListener();
    }

    @PluginMethod
    public void checkOverlayPermission(PluginCall call) {
        Context context = getContext();
        boolean hasOverlay = true;

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            hasOverlay = Settings.canDrawOverlays(context);
        }

        JSObject ret = new JSObject();
        ret.put("granted", hasOverlay);
        call.resolve(ret);
    }

    @PluginMethod
    public void requestOverlayPermission(PluginCall call) {
        Context context = getContext();

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            if (Settings.canDrawOverlays(context)) {
                JSObject ret = new JSObject();
                ret.put("granted", true);
                ret.put("openedSettings", false);
                call.resolve(ret);
                return;
            }

            try {
                Intent intent = new Intent(
                    Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
                    Uri.parse("package:" + context.getPackageName())
                );
                intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                context.startActivity(intent);

                JSObject ret = new JSObject();
                ret.put("granted", false);
                ret.put("openedSettings", true);
                call.resolve(ret);
            } catch (Exception e) {
                call.reject("Gagal membuka halaman pengaturan overlay: " + e.getMessage());
            }
        } else {
            JSObject ret = new JSObject();
            ret.put("granted", true);
            ret.put("openedSettings", false);
            call.resolve(ret);
        }
    }

    @PluginMethod
    public void checkNotificationPermission(PluginCall call) {
        Context context = getContext();
        boolean granted = true;

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) { // API 33+
            granted = ContextCompat.checkSelfPermission(
                context,
                Manifest.permission.POST_NOTIFICATIONS
            ) == PackageManager.PERMISSION_GRANTED;
        } else {
            granted = NotificationManagerCompat.from(context).areNotificationsEnabled();
        }

        JSObject ret = new JSObject();
        ret.put("granted", granted);
        call.resolve(ret);
    }

    @PluginMethod
    public void requestNotificationPermission(PluginCall call) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            if (getPermissionState("notifications") == PermissionState.GRANTED) {
                JSObject ret = new JSObject();
                ret.put("granted", true);
                call.resolve(ret);
            } else {
                requestPermissionForAlias("notifications", call, "notificationPermCallback");
            }
        } else {
            boolean granted = NotificationManagerCompat.from(getContext()).areNotificationsEnabled();
            JSObject ret = new JSObject();
            ret.put("granted", granted);
            call.resolve(ret);
        }
    }

    @PermissionCallback
    private void notificationPermCallback(PluginCall call) {
        boolean granted = getPermissionState("notifications") == PermissionState.GRANTED;
        JSObject ret = new JSObject();
        ret.put("granted", granted);
        call.resolve(ret);
    }

    private boolean hasRecordAudioPermission() {
        return ContextCompat.checkSelfPermission(
            getContext(),
            Manifest.permission.RECORD_AUDIO
        ) == PackageManager.PERMISSION_GRANTED;
    }

    @PluginMethod
    public void checkMicPermission(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("granted", hasRecordAudioPermission());
        call.resolve(ret);
    }

    @PluginMethod
    public void requestMicPermission(PluginCall call) {
        if (hasRecordAudioPermission()) {
            FloatingHudManager hud = getSharedHudManagerIfCreated();
            if (hud != null && hud.isHudVisible() && "mixer".equals(hud.getActivePanel())) {
                syncHudMixerMicStatus();
            }
            JSObject ret = new JSObject();
            ret.put("granted", true);
            call.resolve(ret);
            return;
        }
        if (getActivity() == null) {
            call.reject("Permintaan izin mikrofon hanya dapat dilakukan saat aplikasi berada di foreground.");
            return;
        }
        requestPermissionForAlias("microphone", call, "micPermCallback");
    }

    @PermissionCallback
    private void micPermCallback(PluginCall call) {
        boolean granted = getPermissionState("microphone") == PermissionState.GRANTED
                || hasRecordAudioPermission();
        if (granted) {
            FloatingHudManager hud = getSharedHudManagerIfCreated();
            if (hud != null && hud.isHudVisible() && "mixer".equals(hud.getActivePanel())) {
                syncHudMixerMicStatus();
            }
        }
        JSObject ret = new JSObject();
        ret.put("granted", granted);
        call.resolve(ret);
    }

    private boolean refreshCompanionMicrophoneTypeIfForeground() {
        return false;
    }

    /**
     * Menjalankan CompanionService sebagai foreground service. Ini yang mencegah proses
     * dibekukan Android (cached app freezer) saat pengguna berada di aplikasi TikTok,
     * sehingga perintah HUD tetap sampai ke JavaScript.
     */
    private void startCompanionService(Context context, Intent intent) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            ContextCompat.startForegroundService(context, intent);
        } else {
            context.startService(intent);
        }
    }

    /**
     * Mengirim event ke JavaScript secara aman. Saat WebView dibekukan atau sedang
     * dibuat ulang, notifikasi bisa gagal; kegagalan dicatat dan tidak boleh membuat
     * overlay crash atau mengubah status palsu.
     */
    private void emitToJs(@NonNull String event, @NonNull JSObject data) {
        tryEmitToJs(event, data);
    }

    /**
     * Mengirim event ke JS dan melaporkan apakah pengiriman benar-benar mungkin.
     *
     * PENTING (Capacitor Android yang dipakai proyek): `Plugin.notifyListeners()` bertipe
     * void. Bila tidak ada listener, ia hanya mencatat "No listeners found" lalu return
     * tanpa melempar exception (lihat Plugin.java: eventListeners kosong -> return). Jadi
     * emit tanpa exception BUKAN bukti JS menerima atau memproses event. Karena itu
     * keberadaan listener diperiksa eksplisit lewat {@link Plugin#hasListeners(String)}.
     *
     * @return true hanya bila listener terdaftar dan notifikasi tidak melempar.
     */
    private boolean tryEmitToJs(@NonNull String event, @NonNull JSObject data) {
        try {
            if (!hasListeners(event)) {
                android.util.Log.w("FloatingCompanion",
                        "Tidak ada listener JS terdaftar untuk event " + event
                                + "; event tidak dianggap terkirim.");
                return false;
            }
            notifyListeners(event, data);
            return true;
        } catch (Exception e) {
            android.util.Log.w("FloatingCompanion",
                    "Gagal mengirim event " + event + ": " + e.getMessage());
            return false;
        }
    }

    @PluginMethod
    public void startCompanion(PluginCall call) {
        Context context = getContext();

        // 1. Baca opsi requireOverlay (default false untuk fleksibilitas)
        boolean requireOverlay = call.getBoolean("requireOverlay", false);

        // 2. Evaluasi status izin overlay secara aktual
        boolean overlayGranted = true;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            overlayGranted = Settings.canDrawOverlays(context);
        }

        // 3. Jika pemanggil mewajibkan overlay dan belum ada izin, tolak secara tegas
        if (requireOverlay && !overlayGranted) {
            call.reject("Izin Tampilkan di Atas Aplikasi Lain (Overlay) wajib diaktifkan untuk mode ini.");
            return;
        }

        // 4. Start Companion Service (foreground agar proses tidak dibekukan)
        try {
            Intent intent = new Intent(context, CompanionService.class);
            intent.setAction(CompanionService.ACTION_START);
            startCompanionService(context, intent);

            JSObject ret = new JSObject();
            ret.put("success", true);
            ret.put("isRunning", true);
            ret.put("overlayActive", false); // UI overlay belum dirender di Phase 4.2
            ret.put("overlayPermissionGranted", overlayGranted);
            ret.put("message", overlayGranted
                ? "Companion Service aktif dengan izin overlay tersedia."
                : "Companion Service aktif tanpa izin overlay (background controller mode).");
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("Gagal menjalankan Companion Service: " + e.getMessage());
        }
    }

    @PluginMethod
    public void stopCompanion(PluginCall call) {
        Context context = getContext();
        stopMonitorOnCompanionShutdown("Companion Service dihentikan.");
        onNativeCompanionStopped(context.getApplicationContext());

        try {
            Intent intent = new Intent(context, CompanionService.class);
            intent.setAction(CompanionService.ACTION_STOP);
            context.startService(intent);

            JSObject ret = new JSObject();
            ret.put("success", true);
            ret.put("isRunning", false);
            ret.put("overlayActive", false);
            ret.put("message", "Companion Service dihentikan.");
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("Gagal menghentikan Companion Service: " + e.getMessage());
        }
    }

    @PluginMethod
    public void isCompanionRunning(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("isRunning", CompanionService.isRunning());
        call.resolve(ret);
    }

    // =========================================================================
    // NATIVE FLOATING HUD INTEGRATION
    // =========================================================================

    @Nullable
    private NativeMicMonitor mMicMonitor;
    private boolean mMicMuted = false;
    private int mMixerPromoRetryIndex = 0;
    private final android.os.Handler mMainHandler =
            new android.os.Handler(android.os.Looper.getMainLooper());
    private final Runnable mDeferredMixerStartTask = new Runnable() {
        @Override
        public void run() {
            FloatingHudManager hud = getSharedHudManagerIfCreated();
            if (hud == null || !hud.isHudVisible() || !"mixer".equals(hud.getActivePanel())) {
                cancelMixerPromoRetry();
                return;
            }
            boolean muted;
            synchronized (mMicLock) {
                muted = mMicMuted;
            }
            if (muted || !hasRecordAudioPermission()) {
                cancelMixerPromoRetry();
                startNativeMicMonitorIfEligible();
                return;
            }
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R
                    || (CompanionService.isRunning() && CompanionService.hasMicrophoneForegroundType())) {
                cancelMixerPromoRetry();
                startNativeMicMonitorIfEligible();
                return;
            }

            final long nextDelayMs;
            synchronized (mMicLock) {
                mMixerPromoRetryIndex++;
                if (mMixerPromoRetryIndex < MIXER_PROMO_RETRY_DELAYS_MS.length) {
                    nextDelayMs = MIXER_PROMO_RETRY_DELAYS_MS[mMixerPromoRetryIndex];
                } else {
                    mMixerPromoRetryIndex = 0;
                    nextDelayMs = -1L;
                }
            }
            if (nextDelayMs >= 0L) {
                mMainHandler.postDelayed(this, nextDelayMs);
            } else {
                startNativeMicMonitorIfEligible();
            }
        }
    };

    private void scheduleMixerMicStartCheck() {
        synchronized (mMicLock) {
            mMixerPromoRetryIndex = 0;
        }
        mMainHandler.removeCallbacks(mDeferredMixerStartTask);
        mMainHandler.postDelayed(mDeferredMixerStartTask, MIXER_PROMO_RETRY_DELAYS_MS[0]);
    }

    private void cancelMixerPromoRetry() {
        synchronized (mMicLock) {
            mMixerPromoRetryIndex = 0;
        }
        mMainHandler.removeCallbacks(mDeferredMixerStartTask);
    }

    @NonNull
    public static NativeSoundPoolManager getSharedSoundPoolManager(@NonNull Context context) {
        Context appContext = context.getApplicationContext();
        synchronized (sSharedLock) {
            if (sSharedSoundPoolManager == null) {
                sSharedSoundPoolManager = new NativeSoundPoolManager(appContext);
                final android.os.Handler mainHandler =
                        new android.os.Handler(android.os.Looper.getMainLooper());
                sSharedSoundPoolManager.setPlaybackListener(new NativeSoundPoolManager.OnSoundPlaybackListener() {
                    @Override
                    public void onSoundStarted(final String soundId) {
                        mainHandler.post(() -> {
                            FloatingHudManager hud = getSharedHudManagerIfCreated();
                            if (hud != null) {
                                hud.setSoundboardPlayingState(soundId, true);
                            }
                        });
                    }

                    @Override
                    public void onSoundCompleted(final String soundId) {
                        mainHandler.post(() -> {
                            FloatingHudManager hud = getSharedHudManagerIfCreated();
                            if (hud != null) {
                                hud.setSoundboardPlayingState(soundId, false);
                            }
                        });
                    }
                });
            }
            return sSharedSoundPoolManager;
        }
    }

    private NativeSoundPoolManager getSoundPoolManager() {
        return getSharedSoundPoolManager(getContext().getApplicationContext());
    }

    private FloatingHudManager getHudManager() {
        final Context appContext = getContext().getApplicationContext();
        final FloatingHudManager hud;
        synchronized (sSharedLock) {
            if (sSharedHudManager == null) {
                sSharedHudManager = new FloatingHudManager(appContext);
            }
            hud = sSharedHudManager;
        }

        // Pastikan callback pada shared HUD selalu menunjuk plugin aktif via WeakReference
        // sehingga Activity recreation tidak membocorkan instance lama maupun memutus aksi.
        hud.setOnHudClickListener(new FloatingHudManager.OnHudClickListener() {
            @Override
            public void onHudClick() {
                FloatingCompanionPlugin plugin = getActivePlugin();
                if (plugin != null) {
                    JSObject data = new JSObject();
                    data.put("timestamp", System.currentTimeMillis());
                    plugin.emitToJs("floatingHudClick", data);
                }
            }
        });

        hud.setOnHudActionListener(new FloatingHudManager.OnHudActionListener() {
            @Override
            public void onHudCommand(@NonNull String action, @Nullable String id, int value) {
                FloatingCompanionPlugin plugin = getActivePlugin();
                FloatingHudManager currentHud = getSharedHudManagerIfCreated();
                NativeLiveSideEffectBridge liveBridge = obtainLiveRuntime();
                boolean jsInteractive = liveBridge.isInteractive() && plugin != null;
                boolean handledByNative = false;

                if ("soundboard.play".equals(action)) {
                    String soundId = (id != null && !id.isEmpty()) ? id : "horn";
                    handledByNative = getSharedSoundPoolManager(appContext).playLoadedOrSynth(soundId, 1.0f);
                    if (!handledByNative && currentHud != null) {
                        currentHud.setSoundboardError("Efek suara tidak ditemukan atau belum siap diputar.");
                    }
                } else if ("music.toggle".equals(action)) {
                    if (!jsInteractive) {
                        handledByNative = applyNativeMusicCommand(currentHud, "music.toggle", value);
                    }
                } else if ("music.next".equals(action)) {
                    if (!jsInteractive) {
                        NativeSongRequestManager srMgr = NativeSongRequestManager.getInstance(appContext);
                        if (srMgr.hasActiveOrQueuedTracks()) {
                            handledByNative = srMgr.skipNextFromHostControl();
                        }
                        if (!handledByNative && currentHud != null) {
                            currentHud.advanceMusicQueue();
                            handledByNative = true;
                        }
                    }
                } else if ("music.prev".equals(action)) {
                    if (!jsInteractive) {
                        NativeSongRequestManager srMgr = NativeSongRequestManager.getInstance(appContext);
                        if (srMgr.hasPreviousTrack()) {
                            handledByNative = srMgr.playPreviousFromHostControl();
                        }
                    }
                } else if ("music.mute".equals(action)) {
                    if (!jsInteractive) {
                        handledByNative = applyNativeMusicCommand(currentHud, "music.mute", value);
                    }
                } else if ("music.volume".equals(action) || "mixer.music".equals(action)) {
                    applyNativeMusicCommand(currentHud, "music.volume", value);
                    handledByNative = true;
                } else if ("mixer.sfx".equals(action) || "soundboard.volume".equals(action)) {
                    float sfxUnit = Math.max(0, Math.min(100, value)) / 100.0f;
                    getSharedSoundPoolManager(appContext).setMasterVolume(sfxUnit);
                    liveBridge.setSfxVolume(sfxUnit);
                    if (currentHud != null) {
                        currentHud.setSfxVolume(value);
                    }
                    handledByNative = true;
                } else if ("mixer.tts".equals(action) || "tts.volume".equals(action)) {
                    float ttsUnit = Math.max(0, Math.min(100, value)) / 100.0f;
                    NativeTtsManager bgTts = sSharedBackgroundTts;
                    if (bgTts != null) {
                        bgTts.setVolume(ttsUnit);
                    }
                    liveBridge.setTtsVolume(ttsUnit);
                    if (currentHud != null) {
                        currentHud.setTtsVolume(value);
                    }
                    handledByNative = true;
                } else if ("mixer.micGain".equals(action)) {
                    int clampedGain = Math.max(0, Math.min(200, value));
                    ModeBStreamStatusSnapshot modeBSnap = ModeBStreamService.getStatusSnapshot();
                    if (isModeBSessionActiveSnapshot(modeBSnap)
                            && ("microphone".equals(modeBSnap.activeAudioRoute)
                            || "mix".equals(modeBSnap.activeAudioRoute)
                            || modeBSnap.micControlSupported)) {
                        ModeBStreamService.SetMicConfigResult micRes =
                                ModeBStreamService.setRuntimeMicConfig(modeBSnap.micMuted, clampedGain);
                        handledByNative = micRes.appliedToLiveEncoder;
                        value = micRes.micGain;
                        if (currentHud != null) {
                            currentHud.setModeBMicGainSlider(micRes.micGain);
                            currentHud.updateNativeModeBState(ModeBStreamService.getStatusSnapshot());
                        }
                        if (plugin != null) {
                            plugin.syncHudMixerMicStatus();
                        } else if (currentHud != null) {
                            syncDetachedMixerMicStatus(appContext, currentHud);
                        }
                    } else {
                        if (currentHud != null) {
                            currentHud.setModeBMicGainSlider(clampedGain);
                        }
                    }
                } else if ("chat.tab".equals(action)) {
                    if (currentHud == null || !currentHud.selectChatTab(id)) {
                        return;
                    }
                } else if ("chat.pause".equals(action) || "chat.latest".equals(action) || "hud.openPanel".equals(action)) {
                    handledByNative = true;
                } else if ("mic.mute".equals(action)) {
                    ModeBStreamStatusSnapshot modeBSnap = ModeBStreamService.getStatusSnapshot();
                    if (isModeBSessionActiveSnapshot(modeBSnap)) {
                        if ("microphone".equals(modeBSnap.activeAudioRoute)
                                || "mix".equals(modeBSnap.activeAudioRoute)
                                || modeBSnap.micControlSupported) {
                            ModeBStreamService.SetMicConfigResult micRes =
                                    ModeBStreamService.setRuntimeMicConfig(!modeBSnap.micMuted, modeBSnap.micGain);
                            handledByNative = micRes.appliedToLiveEncoder;
                            value = micRes.micMuted ? 1 : 0;
                        }
                        if (currentHud != null) {
                            currentHud.updateNativeModeBState(ModeBStreamService.getStatusSnapshot());
                        }
                        if (plugin != null) {
                            plugin.syncHudMixerMicStatus();
                        } else if (currentHud != null) {
                            syncDetachedMixerMicStatus(appContext, currentHud);
                        }
                    } else if (plugin != null) {
                        plugin.handleHudMicMuteCommand();
                    }
                }

                if (plugin != null) {
                    JSObject data = new JSObject();
                    data.put("action", action);
                    if (id != null) {
                        data.put("id", id);
                    }
                    data.put("value", value);
                    data.put("handledByNative", handledByNative);
                    plugin.emitToJs("hudCommand", data);
                }
            }

            @Override
            public void onHudPanelChanged(@Nullable String panel) {
                FloatingCompanionPlugin plugin = getActivePlugin();
                FloatingHudManager currentHud = getSharedHudManagerIfCreated();
                if (plugin != null) {
                    plugin.cancelMixerPromoRetry();
                    if (!"mixer".equals(panel)) {
                        plugin.stopNativeMicMonitor();
                    } else {
                        plugin.startNativeMicMonitorIfEligible();
                    }

                    JSObject data = new JSObject();
                    if (panel != null) {
                        data.put("panel", panel);
                    }
                    plugin.emitToJs("hudPanelChanged", data);
                } else if ("mixer".equals(panel) && currentHud != null) {
                    syncDetachedMixerMicStatus(appContext, currentHud);
                }
            }
        });

        return hud;
    }

    private static boolean isModeBSessionActiveSnapshot(@Nullable ModeBStreamStatusSnapshot snapshot) {
        if (snapshot == null) {
            return false;
        }
        if (snapshot.streaming) {
            return true;
        }
        String st = snapshot.status;
        return "starting".equals(st)
                || "connecting".equals(st)
                || "live".equals(st)
                || "host_wait".equals(st)
                || "resharing".equals(st)
                || "reshare_waiting".equals(st);
    }

    private static void applyModeBMixerMicStatus(
            @NonNull FloatingHudManager hud,
            @NonNull ModeBStreamStatusSnapshot modeBSnap) {
        if ("internal".equals(modeBSnap.activeAudioRoute)) {
            hud.updateMixerMicState(
                    false,
                    false,
                    0,
                    "Internal Saja",
                    "ok",
                    "Siaran Mode B merekam audio internal perangkat (kontrol mikrofon nonaktif)."
            );
        } else if ("microphone".equals(modeBSnap.activeAudioRoute)) {
            hud.updateMixerMicState(
                    false,
                    modeBSnap.micMuted,
                    0,
                    modeBSnap.micMuted ? "Mode B: Mic Mute" : "Mode B: Mic " + modeBSnap.micGain + "%",
                    modeBSnap.micMuted ? "warn" : "ok",
                    modeBSnap.micMuted
                            ? "Mikrofon encoder RTMP Mode B sedang di-mute."
                            : "Mikrofon aktif pada encoder RTMP Mode B (gain " + modeBSnap.micGain + "%)."
            );
        } else {
            hud.updateMixerMicState(
                    false,
                    modeBSnap.micMuted,
                    0,
                    modeBSnap.micMuted ? "Mix: Mic Mute" : "Mix: Mic " + modeBSnap.micGain + "%",
                    modeBSnap.micMuted ? "warn" : "ok",
                    modeBSnap.micMuted
                            ? "Mikrofon di-mute pada rute Campuran; audio internal perangkat tetap aktif."
                            : "Rute Campuran aktif: audio internal tetap penuh, mic gain " + modeBSnap.micGain + "%."
            );
        }
    }

    private static void syncDetachedMixerMicStatus(@NonNull Context appContext, @NonNull FloatingHudManager hud) {
        if (!hud.isHudVisible() || !"mixer".equals(hud.getActivePanel())) {
            return;
        }
        ModeBStreamStatusSnapshot modeBSnap = ModeBStreamService.getStatusSnapshot();
        if (isModeBSessionActiveSnapshot(modeBSnap)) {
            applyModeBMixerMicStatus(hud, modeBSnap);
            return;
        }
        NativeMicMonitor probe = new NativeMicMonitor(appContext);
        boolean externalCapture = probe.isExternalAudioCaptureActive(-1);
        hud.updateMixerMicState(
                false,
                false,
                0,
                externalCapture ? "Dipakai TikTok LIVE" : "Mode non-intervensi",
                "ok",
                "Mikrofon tetap dikelola TikTok LIVE agar audio siaran tidak terputus."
        );
    }

    private void handleHudMicMuteCommand() {
        final boolean nextMuted;
        synchronized (mMicLock) {
            mMicMuted = !mMicMuted;
            nextMuted = mMicMuted;
            mMixerPromoRetryIndex = 0;
        }
        cancelMixerPromoRetry();
        if (nextMuted) {
            stopNativeMicMonitor();
            syncHudMixerMicStatus();
        } else {
            startNativeMicMonitorIfEligible();
        }
    }

    private void syncHudMixerMicStatus() {
        FloatingHudManager hud = getSharedHudManagerIfCreated();
        if (hud == null || !hud.isHudVisible() || !"mixer".equals(hud.getActivePanel())) {
            return;
        }
        ModeBStreamStatusSnapshot modeBSnap = ModeBStreamService.getStatusSnapshot();
        if (isModeBSessionActiveSnapshot(modeBSnap)) {
            applyModeBMixerMicStatus(hud, modeBSnap);
            return;
        }
        final boolean muted;
        synchronized (mMicLock) {
            muted = mMicMuted;
        }
        if (muted) {
            hud.updateMixerMicState(
                    false,
                    true,
                    0,
                    "Monitor dimute",
                    "warn",
                    "Monitor lokal SYNTXRR dimute. Mikrofon TikTok LIVE dan Mode B tidak terpengaruh."
            );
            return;
        }

        boolean externalCapture = getMicMonitor().isExternalAudioCaptureActive(-1);
        if (externalCapture) {
            hud.updateMixerMicState(
                    false,
                    false,
                    0,
                    "Dipakai TikTok LIVE",
                    "ok",
                    "Mikrofon tetap dikelola TikTok LIVE agar audio siaran tidak terputus."
            );
            return;
        }

        if (!hasRecordAudioPermission()) {
            hud.updateMixerMicState(
                    false,
                    false,
                    0,
                    "Izin diperlukan",
                    "off",
                    "Berikan izin mikrofon (RECORD_AUDIO) di aplikasi SYNTXRR."
            );
            return;
        }

        if (!obtainLiveRuntime().isInteractive()) {
            boolean companionActive = CompanionService.isRunning();
            hud.updateMixerMicState(
                    false,
                    false,
                    0,
                    companionActive ? "Mode non-intervensi" : "Monitor dijeda",
                    companionActive ? "ok" : "off",
                    companionActive
                            ? "Aplikasi di latar belakang — mikrofon dibebaskan agar TikTok LIVE tetap aman."
                            : "Monitor mic aktif saat aplikasi berada di layar utama."
            );
            return;
        }

        hud.updateMixerMicState(
                false,
                false,
                0,
                "Monitor dijeda",
                "off",
                "Monitor mic siap dijalankan saat mikrofon tidak dipakai aplikasi lain."
        );
    }

    private NativeMicMonitor getMicMonitor() {
        synchronized (mMicLock) {
            if (mMicMonitor == null) {
                Context appContext = getContext().getApplicationContext();
                CompanionService.setLifecycleListener(mServiceLifecycleListener);
                mMicMonitor = new NativeMicMonitor(appContext);
                mMicMonitor.setListener(new NativeMicMonitor.OnMicLevelListener() {
                    @Override
                    public void onMicStateChanged(
                            @NonNull NativeMicMonitor.Status status,
                            int level,
                            @Nullable String reason) {
                        handleNativeMicStateChanged(status, level, reason);
                    }
                });
            }
            return mMicMonitor;
        }
    }

    private void startNativeMicMonitorIfEligible() {
        cancelMixerPromoRetry();
        FloatingHudManager hud = getSharedHudManagerIfCreated();
        if (hud == null || !hud.isHudVisible() || !"mixer".equals(hud.getActivePanel())) {
            stopNativeMicMonitor();
            return;
        }
        final boolean muted;
        synchronized (mMicLock) {
            muted = mMicMuted;
        }
        ModeBStreamStatusSnapshot modeBSnap = ModeBStreamService.getStatusSnapshot();
        boolean modeBActive = isModeBSessionActiveSnapshot(modeBSnap);
        boolean foregroundInteractive = obtainLiveRuntime().isInteractive();
        NativeMicMonitor monitor = getMicMonitor();
        boolean externalCapture = monitor.isExternalAudioCaptureActive(-1);

        // Hanya meter AudioRecord saat aplikasi foreground, tidak muted, tidak ada Mode B /
        // capture eksternal (mis. TikTok LIVE). Saat app ke background atau app lain merekam,
        // NativeMicMonitor berhenti agar mikrofon TikTok LIVE & Mode B tidak pernah terganggu.
        if (muted || modeBActive || externalCapture || !hasRecordAudioPermission() || !foregroundInteractive) {
            stopNativeMicMonitor();
            syncHudMixerMicStatus();
            return;
        }

        if (!monitor.start()) {
            syncHudMixerMicStatus();
        }
    }

    private void stopNativeMicMonitor() {
        final NativeMicMonitor monitor;
        synchronized (mMicLock) {
            monitor = mMicMonitor;
        }
        if (monitor != null) {
            monitor.stop();
        }
    }

    private void stopMonitorOnCompanionShutdown(@Nullable String reason) {
        synchronized (mMicLock) {
            mMicMuted = false;
            mMixerPromoRetryIndex = 0;
        }
        mMainHandler.removeCallbacks(mDeferredMixerStartTask);
        stopNativeMicMonitor();
        FloatingHudManager hud = getSharedHudManagerIfCreated();
        if (hud != null && hud.isHudVisible() && "mixer".equals(hud.getActivePanel())) {
            hud.updateMixerMicState(
                    false,
                    false,
                    0,
                    "Monitor dijeda",
                    "off",
                    reason
            );
        }
    }

    private void handleCompanionServiceStopped() {
        mMainHandler.post(() -> {
            if (!CompanionService.isRunning()) {
                stopMonitorOnCompanionShutdown("Companion Service dihentikan.");
            }
        });
    }

    private void handleNativeMicStateChanged(
            @NonNull NativeMicMonitor.Status status,
            int level,
            @Nullable String reason) {
        FloatingHudManager hud = getSharedHudManagerIfCreated();
        if (hud == null || !hud.isHudVisible() || !"mixer".equals(hud.getActivePanel())) {
            return;
        }
        final boolean muted;
        final NativeMicMonitor monitor;
        synchronized (mMicLock) {
            muted = mMicMuted;
            monitor = mMicMonitor;
        }
        if (monitor == null) {
            return;
        }
        if (muted) {
            if (status == NativeMicMonitor.Status.STOPPED) {
                hud.updateMixerMicState(
                        false,
                        true,
                        0,
                        "Monitor dijeda",
                        "warn",
                        "Monitor mic SYNTXRR dimute (tidak memengaruhi aplikasi lain)."
                );
            }
            return;
        }
        if (status != NativeMicMonitor.Status.STOPPED
                && status != NativeMicMonitor.Status.UNAVAILABLE
                && !monitor.isRunning()) {
            return;
        }

        switch (status) {
            case ACTIVE:
                hud.updateMixerMicState(true, false, level, "Aktif", "ok", null);
                break;
            case NO_SIGNAL:
                hud.updateMixerMicState(
                        true,
                        false,
                        0,
                        "Tidak ada sinyal",
                        "warn",
                        reason != null ? reason : "Belum ada sinyal suara masuk."
                );
                break;
            case SILENCED:
                hud.updateMixerMicState(
                        false,
                        false,
                        0,
                        "Mikrofon di-silence oleh Android",
                        "warn",
                        reason != null ? reason : "Capture mikrofon dibisukan oleh sistem Android."
                );
                break;
            case UNAVAILABLE:
                hud.updateMixerMicState(
                        false,
                        false,
                        0,
                        hasRecordAudioPermission() ? "Tidak tersedia" : "Izin diperlukan",
                        "off",
                        reason != null ? reason : "Mikrofon tidak tersedia."
                );
                break;
            case STOPPED:
            default:
                hud.updateMixerMicState(false, false, 0, "Monitor dijeda", "off", reason);
                break;
        }
    }

    private void runOnUi(Runnable task) {
        if (getActivity() != null) {
            getActivity().runOnUiThread(task);
        } else {
            mMainHandler.post(task);
        }
    }

    @Nullable
    private static List<String> readEnabledPanelsOption(@NonNull PluginCall call) {
        JSObject data = call.getData();
        if (data == null || !data.has("enabledPanels") || data.isNull("enabledPanels")) {
            return null;
        }
        JSArray arr = call.getArray("enabledPanels");
        if (arr == null) {
            return null;
        }
        List<String> list = new ArrayList<>();
        for (int i = 0; i < arr.length(); i++) {
            String item = arr.optString(i, "").trim();
            if (!item.isEmpty()) {
                list.add(item);
            }
        }
        return list;
    }

    @PluginMethod
    public void showFloatingHud(PluginCall call) {
        Context context = getContext();

        // 0. Baca geometri bubble dari pengaturan (default 56dp, 100%, sisi kanan)
        Integer sizeDpOpt = call.getInt("sizeDp", 56);
        Integer opacityOpt = call.getInt("opacity", 100);
        String positionOpt = call.getString("position", "right");
        Boolean includeOverviewOpt = call.getBoolean("includeOverview", true);
        final int sizeDp = sizeDpOpt != null ? sizeDpOpt : 56;
        final int opacity = opacityOpt != null ? opacityOpt : 100;
        final boolean alignLeft = "left".equalsIgnoreCase(positionOpt);
        final boolean includeOverview = includeOverviewOpt == null || includeOverviewOpt;
        final List<String> enabledPanels = readEnabledPanelsOption(call);

        // 1. Verifikasi izin overlay terlebih dahulu
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M && !Settings.canDrawOverlays(context)) {
            call.reject("Izin Tampilkan di Atas Aplikasi Lain (Overlay) belum aktif.");
            return;
        }

        // 2. Operasi WindowManager harus dijalankan pada UI Thread
        if (getActivity() == null) {
            call.reject("Activity tidak tersedia untuk menampilkan Floating HUD.");
            return;
        }

        // Pastikan CompanionService berjalan sebagai foreground service agar proses tidak
        // dibekukan sistem (Android cached app freezer) saat pengguna membuka TikTok LIVE.
        if (!CompanionService.isRunning()) {
            try {
                Intent serviceIntent = new Intent(context, CompanionService.class);
                serviceIntent.setAction(CompanionService.ACTION_START);
                startCompanionService(context, serviceIntent);
            } catch (Exception e) {
                android.util.Log.w("FloatingCompanion", "Gagal auto-start CompanionService saat showHud: " + e.getMessage());
            }
        }

        getActivity().runOnUiThread(new Runnable() {
            @Override
            public void run() {
                try {
                    FloatingHudManager hudMgr = getHudManager();
                    hudMgr.setIncludeOverview(includeOverview);
                    if (enabledPanels != null) {
                        hudMgr.setEnabledPanels(enabledPanels);
                    }
                    hudMgr.updateNativeTikTokState(getTikTokConnector().getStateSnapshot());
                    hudMgr.updateNativeModeBState(ModeBStreamService.getStatusSnapshot());
                    boolean shown = hudMgr.showHud(sizeDp, opacity, alignLeft);
                    JSObject ret = new JSObject();
                    ret.put("success", shown);
                    ret.put("isVisible", shown);
                    ret.put("message", shown
                        ? "Floating HUD berhasil ditampilkan."
                        : "Gagal menampilkan Floating HUD.");
                    call.resolve(ret);
                } catch (Exception e) {
                    call.reject("Gagal menampilkan Floating HUD: " + e.getMessage());
                }
            }
        });
    }

    /**
     * Terapkan ukuran/opacity/sisi pada bubble yang sedang tampil, tanpa hide/show.
     * Dipanggil dari Settings setiap kali slider atau pilihan sisi berubah.
     */
    @PluginMethod
    public void updateFloatingHud(PluginCall call) {
        Integer sizeDpOpt = call.getInt("sizeDp", 56);
        Integer opacityOpt = call.getInt("opacity", 100);
        String positionOpt = call.getString("position", "right");
        Boolean includeOverviewOpt = call.getBoolean("includeOverview", true);
        final int sizeDp = sizeDpOpt != null ? sizeDpOpt : 56;
        final int opacity = opacityOpt != null ? opacityOpt : 100;
        final boolean alignLeft = "left".equalsIgnoreCase(positionOpt);
        final boolean includeOverview = includeOverviewOpt == null || includeOverviewOpt;
        final List<String> enabledPanels = readEnabledPanelsOption(call);

        FloatingHudManager existingHud = getSharedHudManagerIfCreated();
        if (existingHud != null) {
            runOnUi(() -> {
                existingHud.setIncludeOverview(includeOverview);
                if (enabledPanels != null) {
                    existingHud.setEnabledPanels(enabledPanels);
                }
            });
        }
        // Belum tampil: tidak perlu membuat overlay baru, nilai akan dipakai saat showHud.
        if (existingHud == null || !existingHud.isHudVisible()) {
            JSObject ret = new JSObject();
            ret.put("success", true);
            ret.put("isVisible", false);
            ret.put("updated", false);
            ret.put("message", "Floating HUD belum tampil; nilai akan dipakai saat ditampilkan.");
            call.resolve(ret);
            return;
        }

        runOnUi(new Runnable() {
            @Override
            public void run() {
                try {
                    FloatingHudManager hudMgr = getHudManager();
                    hudMgr.setIncludeOverview(includeOverview);
                    if (enabledPanels != null) {
                        hudMgr.setEnabledPanels(enabledPanels);
                    }
                    boolean updated = hudMgr.updateHudAppearance(sizeDp, opacity, alignLeft);
                    JSObject ret = new JSObject();
                    ret.put("success", true);
                    ret.put("isVisible", true);
                    ret.put("updated", updated);
                    ret.put("message", updated
                        ? "Tampilan Floating HUD diperbarui."
                        : "Gagal memperbarui tampilan Floating HUD.");
                    call.resolve(ret);
                } catch (Exception e) {
                    call.reject("Gagal memperbarui Floating HUD: " + e.getMessage());
                }
            }
        });
    }

    @PluginMethod
    public void hideFloatingHud(PluginCall call) {
        runOnUi(new Runnable() {
            @Override
            public void run() {
                try {
                    cancelMixerPromoRetry();
                    stopNativeMicMonitor();
                    boolean hidden = getHudManager().hideHud();
                    JSObject ret = new JSObject();
                    ret.put("success", hidden);
                    ret.put("isVisible", false);
                    ret.put("message", "Floating HUD disembunyikan.");
                    call.resolve(ret);
                } catch (Exception e) {
                    call.reject("Gagal menyembunyikan Floating HUD: " + e.getMessage());
                }
            }
        });
    }

    @PluginMethod
    public void isFloatingHudVisible(PluginCall call) {
        FloatingHudManager hud = getSharedHudManagerIfCreated();
        boolean visible = hud != null && hud.isHudVisible();
        JSObject ret = new JSObject();
        ret.put("isVisible", visible);
        call.resolve(ret);
    }

    /**
     * Kirim model panel HUD (JSON) dari WebView ke overlay native.
     * Model berisi judul, status, tab, slider, meter, dan baris daftar.
     */
    @PluginMethod
    public void pushHudState(PluginCall call) {
        String model = call.getString("model");
        if (model == null || model.isEmpty()) {
            call.reject("Model HUD kosong.");
            return;
        }

        final String payload = model;
        runOnUi(new Runnable() {
            @Override
            public void run() {
                try {
                    boolean accepted = getHudManager().pushPanelModel(payload);
                    JSObject ret = new JSObject();
                    ret.put("accepted", accepted);
                    call.resolve(ret);
                } catch (Exception e) {
                    call.reject("Gagal mengirim model HUD: " + e.getMessage());
                }
            }
        });
    }

    /** Tutup toolbar/panel tanpa menyembunyikan bubble. */
    @PluginMethod
    public void collapseHudContent(PluginCall call) {
        runOnUi(new Runnable() {
            @Override
            public void run() {
                try {
                    getHudManager().collapseContent();
                    JSObject ret = new JSObject();
                    ret.put("success", true);
                    call.resolve(ret);
                } catch (Exception e) {
                    call.reject("Gagal menutup panel HUD: " + e.getMessage());
                }
            }
        });
    }

    /** Status HUD saat ini, dipakai aplikasi untuk menampilkan kondisi sebenarnya. */
    @PluginMethod
    public void getHudState(PluginCall call) {
        JSObject ret = new JSObject();
        FloatingHudManager hud = getSharedHudManagerIfCreated();
        boolean visible = hud != null && hud.isHudVisible();
        ret.put("isVisible", visible);
        if (hud != null) {
            String panel = hud.getActivePanel();
            if (panel != null) {
                ret.put("activePanel", panel);
            }
        }
        call.resolve(ret);
    }

    @Override
    protected void handleOnResume() {
        super.handleOnResume();
        // WebView kembali interaktif: hentikan antrean TTS background yang tertinggal agar
        // chat lama tidak dibacakan saat user kembali ke aplikasi.
        NativeTtsManager bgTts = sSharedBackgroundTts;
        if (bgTts != null) {
            bgTts.stop();
        }
        // Resume TIDAK memulai sesi baru. Generation dan ledger dedup dipertahankan agar
        // event yang sama tidak diulang dan event LIVE baru tidak hilang. Episode background
        // yang nyata tetap tercatat sampai catch-up dikonfirmasi selesai.
        NativeLiveSideEffectBridge runtime = ensureLiveRuntime();
        runtime.adoptSession(sEventBuffer.getCurrentSessionId());
        runtime.setInteractive(true);
        mCatchUpAttempts = 0;
        mCatchUpHandler.removeCallbacks(mCatchUpFinish);
        mCatchUpHandler.postDelayed(mCatchUpFinish, CATCH_UP_GRACE_MS);
        TikTokLiveConnector connector = getTikTokConnector();
        boolean liveActive = connector.isSessionActive();
        if (!liveActive) {
            CompanionService.updateStatusDetail("Aplikasi aktif \u00b7 Status HUD disegarkan");
        }
        FloatingHudManager hud = getSharedHudManagerIfCreated();
        if (hud != null) {
            hud.updateNativeTikTokState(connector.getStateSnapshot());
            hud.updateNativeModeBState(ModeBStreamService.getStatusSnapshot());
            hud.renderLastKnownModel(!liveActive);
            if (hud.isHudVisible() && "mixer".equals(hud.getActivePanel())) {
                startNativeMicMonitorIfEligible();
            }
        }
        JSObject data = new JSObject();
        data.put("timestamp", System.currentTimeMillis());
        data.put("isVisible", hud != null && hud.isHudVisible());
        if (hud != null) {
            String panel = hud.getActivePanel();
            if (panel != null) {
                data.put("panel", panel);
            }
        }
        emitToJs("hudResync", data);
    }

    @Override
    protected void handleOnPause() {
        super.handleOnPause();
        // WebView bisa dibekukan kapan saja setelah ini: native mengambil alih side effect.
        mCatchUpHandler.removeCallbacks(mCatchUpFinish);
        obtainLiveRuntime().setInteractive(false);
        stopNativeMicMonitor();
        TikTokLiveConnector connector = getTikTokConnector();
        boolean liveActive = connector.isSessionActive();
        // Jangan ubah status ke "Status terakhir" hanya karena onPause jika koneksi
        // TikTok LIVE native sedang aktif; event tetap mengalir via CompanionService.
        if (!liveActive) {
            CompanionService.updateStatusDetail(
                    "Aplikasi di latar belakang \u00b7 Status terakhir dipertahankan");
        }
        FloatingHudManager hud = getSharedHudManagerIfCreated();
        if (hud != null) {
            hud.updateNativeModeBState(ModeBStreamService.getStatusSnapshot());
            if (hud.isHudVisible() && "mixer".equals(hud.getActivePanel())) {
                syncHudMixerMicStatus();
            }
            hud.renderLastKnownModel(!liveActive);
            hud.applyNativeMusicSnapshot(
                    NativeMusicPlayer.getInstance(getContext().getApplicationContext()).getStatus());
        }
    }

    // =========================================================================
    // TIKTOK LIVE CONNECTOR BRIDGE (MODE A)
    // =========================================================================

    @Nullable
    private volatile TikTokLiveConnector mTikTokConnector;
    private final Object mBatchLock = new Object();
    private final NativeTikTokEventBatchEpochGate mBatchEpochGate = new NativeTikTokEventBatchEpochGate();
    private final ArrayDeque<JSONObject> mPendingEventQueue = new ArrayDeque<>(EVENT_BATCH_PENDING_CAPACITY);
    private int mDroppedPendingCount = 0;
    private int mCoalescedViewerCount = 0;
    private boolean mBatchFlushScheduled = false;
    private boolean mBatchImmediateFlushScheduled = false;
    private long mBatchSessionEpoch = mBatchEpochGate.getCurrentEpoch();
    private final Runnable mFlushTikTokBatchRunnable = new Runnable() {
        @Override
        public void run() {
            flushTikTokEventBatch();
        }
    };

    /**
     * Event fallback yang sudah dikirim (atau dicoba kirim) ke WebView dan masih menunggu
     * ACK eksplisit dari JS.
     *
     * Static agar payload TIDAK hilang ketika WebView/plugin dibuat ulang selama sesi LIVE
     * native masih berlangsung. Hanya sesi yang benar-benar berakhir (disconnect / service
     * dihentikan / sesi baru) yang membersihkannya lewat clearJsAckRetentionForSessionEnd().
     * Tidak ada eviction diam-diam: kapasitas penuh -> backlog yang tetap dipertahankan.
     */
    private static final JsAckRetention sJsAckRetention = new JsAckRetention(JS_ACK_RETENTION_CAPACITY);
    private static final Object sJsAckRetentionLock = new Object();
    private boolean mJsAckSweepScheduled = false;
    private final Runnable mJsAckSweepRunnable = new Runnable() {
        @Override
        public void run() {
            synchronized (mBatchLock) {
                mJsAckSweepScheduled = false;
            }
            sweepJsAckRetention();
        }
    };

    private void enqueueTikTokEventForBatch(@NonNull JSONObject sequencedEvent) {
        final boolean shouldScheduleDelayed;
        final boolean shouldPostImmediate;
        final boolean isCommandEvent = isChatCommandEvent(sequencedEvent)
                && !sequencedEvent.optBoolean("nativeSongRequestHandled", false);
        final long commandSessionId =
                sequencedEvent.optLong("nativeSessionId", sEventBuffer.getCurrentSessionId());
        final long commandSequence = sequencedEvent.optLong("nativeSequence", 0L);
        if (isCommandEvent) {
            // Tahap 1: perintah benar-benar diterima runtime native. Bukan bukti JS memprosesnya.
            obtainLiveRuntime().getRuntime()
                    .recordCommandReceivedNative(commandSessionId, commandSequence);
        }
        synchronized (mBatchLock) {
            if (mPendingEventQueue.size() >= EVENT_BATCH_PENDING_CAPACITY) {
                applyPendingBackpressureLocked(sequencedEvent);
            }
            mPendingEventQueue.addLast(sequencedEvent);
            boolean reachedThreshold = mPendingEventQueue.size() >= EVENT_BATCH_EARLY_FLUSH_SIZE;
            if (!mBatchFlushScheduled) {
                mBatchFlushScheduled = true;
                mBatchImmediateFlushScheduled = reachedThreshold;
                shouldPostImmediate = reachedThreshold;
                shouldScheduleDelayed = !reachedThreshold;
            } else if (reachedThreshold && !mBatchImmediateFlushScheduled) {
                mBatchImmediateFlushScheduled = true;
                shouldPostImmediate = true;
                shouldScheduleDelayed = false;
            } else {
                shouldPostImmediate = false;
                shouldScheduleDelayed = false;
            }
        }
        if (isCommandEvent) {
            // Tahap 2: perintah kini berada di antrean batch native (bisa dieviksi sebelum flush).
            obtainLiveRuntime().getRuntime()
                    .recordCommandQueuedInNativeBatch(commandSessionId, commandSequence);
        }
        if (shouldPostImmediate) {
            mMainHandler.removeCallbacks(mFlushTikTokBatchRunnable);
            mMainHandler.post(mFlushTikTokBatchRunnable);
        } else if (shouldScheduleDelayed) {
            mMainHandler.postDelayed(mFlushTikTokBatchRunnable, EVENT_BATCH_FLUSH_INTERVAL_MS);
        }
    }

    private void applyPendingBackpressureLocked(@NonNull JSONObject incomingEvent) {
        String incomingMethod = incomingEvent.optString("method", "");
        boolean incomingIsViewerSeq = "WebcastRoomUserSeqMessage".equals(incomingMethod);
        int viewerSeqCount = 0;
        if (!incomingIsViewerSeq) {
            for (JSONObject pending : mPendingEventQueue) {
                if ("WebcastRoomUserSeqMessage".equals(pending.optString("method", ""))) {
                    viewerSeqCount++;
                    if (viewerSeqCount >= 2) {
                        break;
                    }
                }
            }
        }

        // 1. Koalesensikan snapshot WebcastRoomUserSeqMessage lama jika ada snapshot lebih baru.
        if (incomingIsViewerSeq || viewerSeqCount >= 2) {
            Iterator<JSONObject> it = mPendingEventQueue.iterator();
            while (it.hasNext()) {
                JSONObject candidate = it.next();
                if ("WebcastRoomUserSeqMessage".equals(candidate.optString("method", ""))) {
                    it.remove();
                    mCoalescedViewerCount++;
                    return;
                }
            }
        }

        // 2. Jika masih penuh, keluarkan event non-chat/non-gift tertua lebih dulu.
        Iterator<JSONObject> it = mPendingEventQueue.iterator();
        while (it.hasNext()) {
            JSONObject candidate = it.next();
            String method = candidate.optString("method", "");
            if (!"WebcastChatMessage".equals(method) && !"WebcastGiftMessage".equals(method)) {
                it.remove();
                mDroppedPendingCount++;
                return;
            }
        }

        // 3. Fallback terakhir jika seluruh antrean berisi chat/gift: evict event tertua.
        JSONObject evicted = mPendingEventQueue.pollFirst();
        if (evicted != null) {
            mDroppedPendingCount++;
            if (isChatCommandEvent(evicted) && !evicted.optBoolean("nativeSongRequestHandled", false)) {
                obtainLiveRuntime().getRuntime().recordCommandDispatchFailed(
                        evicted.optLong("nativeSessionId", sEventBuffer.getCurrentSessionId()),
                        evicted.optLong("nativeSequence", 0L),
                        "batch-queue-evicted"
                );
            }
        }
    }

    private void flushTikTokEventBatch() {
        final List<JSONObject> drained;
        final int dropped;
        final int coalesced;
        final long batchEpoch;
        synchronized (mBatchLock) {
            mBatchFlushScheduled = false;
            mBatchImmediateFlushScheduled = false;
            if (mPendingEventQueue.isEmpty()) {
                return;
            }
            drained = new ArrayList<>(mPendingEventQueue.size());
            while (!mPendingEventQueue.isEmpty()) {
                drained.add(mPendingEventQueue.pollFirst());
            }
            dropped = mDroppedPendingCount;
            coalesced = mCoalescedViewerCount;
            mDroppedPendingCount = 0;
            mCoalescedViewerCount = 0;
            batchEpoch = mBatchSessionEpoch;
        }

        long firstSeq = drained.get(0).optLong("nativeSequence", 0L);
        long lastSeq = drained.get(drained.size() - 1).optLong("nativeSequence", firstSeq);
        long sessionId = drained.get(0).optLong("nativeSessionId", sEventBuffer.getCurrentSessionId());

        if (mBatchEpochGate.getCurrentEpoch() != batchEpoch) {
            recordDrainedCommandDispatchOutcome(drained, sessionId, false, false, false, true);
            return;
        }

        JSONArray eventsArray = new JSONArray();
        for (JSONObject evt : drained) {
            eventsArray.put(evt);
        }

        JSONObject rawBatch = new JSONObject();
        try {
            rawBatch.put("sessionId", sessionId);
            rawBatch.put("events", eventsArray);
            rawBatch.put("firstSequence", firstSeq);
            rawBatch.put("lastSequence", lastSeq);
            rawBatch.put("droppedPendingCount", dropped);
            rawBatch.put("coalescedViewerCount", coalesced);
        } catch (JSONException ignored) {
        }

        final boolean[] emitted = { false };
        final boolean[] hadBridge = { false };
        boolean executed = mBatchEpochGate.runIfCurrent(batchEpoch, new Runnable() {
            @Override
            public void run() {
                if (getBridge() != null) {
                    hadBridge[0] = true;
                    emitted[0] = tryEmitToJs("tiktokLiveEventBatch", toJsObject(rawBatch));
                }
            }
        });
        recordDrainedCommandDispatchOutcome(drained, sessionId, executed, hadBridge[0], emitted[0], false);
        boolean requeuedForRetry = false;
        if (executed && !emitted[0]) {
            synchronized (mBatchLock) {
                if (mBatchSessionEpoch == batchEpoch) {
                    mDroppedPendingCount += dropped;
                    mCoalescedViewerCount += coalesced;
                    // Event fallback JS yang belum diterima WebView WAJIB dikembalikan ke
                    // antrean: tanpa ini emit yang gagal menghapus TTS/SFX secara permanen.
                    requeuedForRetry = requeueUndeliveredFallbackLocked(drained);
                }
            }
        }
        if (requeuedForRetry) {
            synchronized (mBatchLock) {
                if (!mBatchFlushScheduled) {
                    mBatchFlushScheduled = true;
                    mMainHandler.postDelayed(mFlushTikTokBatchRunnable, EVENT_BATCH_JS_RETRY_DELAY_MS);
                }
            }
        }
    }

    /**
     * Mengembalikan event fallback JS yang emit-nya GAGAL ke antrean batch agar tidak
     * hilang. Hanya event yang masih berutang efek di ledger (JS belum menerima) yang
     * diulang, dan percobaannya dibatasi agar WebView yang benar-benar mati tidak
     * memicu loop pengiriman tanpa akhir.
     *
     * Dipanggil hanya saat memegang mBatchLock.
     *
     * @return true bila minimal satu event dikembalikan ke antrean.
     */
    private boolean requeueUndeliveredFallbackLocked(@NonNull List<JSONObject> drained) {
        NativeLiveRuntime runtime = obtainLiveRuntime().getRuntime();
        long fallbackSession = sEventBuffer.getCurrentSessionId();
        boolean requeued = false;
        for (JSONObject evt : drained) {
            long sessionId = evt.optLong("nativeSessionId", fallbackSession);
            long sequence = evt.optLong("nativeSequence", 0L);
            if (!runtime.isJsOwed(sessionId, sequence)) {
                continue;
            }
            int attempts = evt.optInt(FIELD_JS_DELIVERY_RETRY, 0);
            if (attempts >= MAX_JS_DELIVERY_RETRIES) {
                continue;
            }
            try {
                evt.put(FIELD_JS_DELIVERY_RETRY, attempts + 1);
            } catch (JSONException ignored) {
            }
            if (mPendingEventQueue.size() >= EVENT_BATCH_PENDING_CAPACITY) {
                // Antrean penuh: retry TIDAK boleh mendorong keluar event baru yang lebih penting.
                break;
            }
            mPendingEventQueue.addLast(evt);
            requeued = true;
        }
        return requeued;
    }

    private void recordDrainedCommandDispatchOutcome(
            @NonNull List<JSONObject> drained,
            long fallbackSessionId,
            boolean executed,
            boolean hadBridge,
            boolean emitted,
            boolean supersededBeforeGate
    ) {
        NativeLiveSideEffectBridge bridge = obtainLiveRuntime();
        NativeLiveRuntime runtime = bridge.getRuntime();
        String fallbackFailureReason = (supersededBeforeGate || !executed)
                ? "batch-epoch-superseded"
                : (hadBridge ? "js-batch-emit-failed" : "webview-bridge-null");
        for (JSONObject evt : drained) {
            // Utang efek fallback JS hanya lunas bila batch benar-benar sampai ke WebView.
            // Bila emit gagal/dibatalkan, event TETAP berstatus JS_OWED di ledger sehingga
            // pengiriman berikutnya men-dispatch ulang (tidak hilang) dan tetap tidak
            // menjalankan efek dua kali setelah WebView mengonfirmasi penerimaan.
            if (emitted) {
                // Emit hanya membuktikan listener terdaftar dan notifikasi tidak melempar.
                // Status TETAP JS_OWED sampai ACK eksplisit dari JS; event ditahan agar
                // bisa diretry bila ACK tidak pernah datang.
                if (bridge.markDispatchedAwaitingJsAck(evt, System.currentTimeMillis())) {
                    retainJsAckEvent(evt);
                }
            } else {
                bridge.markJsDeliveryFailed(evt, fallbackFailureReason);
                retainJsAckEvent(evt);
            }
            if (!isChatCommandEvent(evt) || evt.optBoolean("nativeSongRequestHandled", false)) {
                continue;
            }
            long cmdSessionId = evt.optLong("nativeSessionId", fallbackSessionId);
            long cmdSeq = evt.optLong("nativeSequence", 0L);
            if (supersededBeforeGate || !executed) {
                runtime.recordCommandBufferedNativeOnly(cmdSessionId, cmdSeq, "batch-epoch-superseded");
            } else if (emitted) {
                runtime.recordCommandDispatchedToJs(cmdSessionId, cmdSeq, "js-batch-emitted");
            } else {
                runtime.recordCommandDispatchFailed(
                        cmdSessionId,
                        cmdSeq,
                        hadBridge ? "js-batch-emit-failed" : "webview-bridge-null"
                );
            }
        }
    }

    private static String jsAckKey(long sessionId, long sequence) {
        return sessionId + ":" + sequence;
    }

    /** Menahan event fallback sampai ACK diterima atau retry selesai (tidak pernah dibuang). */
    private void retainJsAckEvent(@NonNull JSONObject evt) {
        long sequence = evt.optLong("nativeSequence", 0L);
        if (sequence <= 0L) {
            return;
        }
        long sessionId = evt.optLong("nativeSessionId", sEventBuffer.getCurrentSessionId());
        // Event yang sudah JS_OWNED tidak perlu ditahan; hanya utang JS yang diretensi.
        if (!obtainLiveRuntime().getRuntime().isJsOwed(sessionId, sequence)) {
            return;
        }
        boolean overflowed;
        synchronized (sJsAckRetentionLock) {
            overflowed = sJsAckRetention.retain(jsAckKey(sessionId, sequence), evt);
        }
        if (overflowed) {
            android.util.Log.w("FloatingCompanion",
                    "Retensi ACK penuh; event " + jsAckKey(sessionId, sequence)
                            + " dipindah ke backlog (tidak dibuang).");
        }
        synchronized (mBatchLock) {
            scheduleJsAckSweepLocked();
        }
    }

    /** Menghentikan retensi hanya saat sesi LIVE benar-benar final. */
    private static void clearJsAckRetentionForSessionEnd() {
        synchronized (sJsAckRetentionLock) {
            sJsAckRetention.clear();
        }
    }

    /**
     * Kembalikan satu event fallback ke antrean batch retry bila ada ruang.
     * Mengembalikan false = antrean penuh; payload TETAP di retensi (backpressure).
     *
     * Dipanggil hanya saat memegang mBatchLock.
     */
    private boolean requeueFallbackForRetryLocked(@NonNull JSONObject evt) {
        NativeLiveRuntime runtime = obtainLiveRuntime().getRuntime();
        long sessionId = evt.optLong("nativeSessionId", sEventBuffer.getCurrentSessionId());
        long sequence = evt.optLong("nativeSequence", 0L);
        if (!runtime.isJsOwed(sessionId, sequence)) {
            return true;
        }
        int attempts = evt.optInt(FIELD_JS_DELIVERY_RETRY, 0);
        if (attempts >= MAX_JS_DELIVERY_RETRIES) {
            return true;
        }
        if (mPendingEventQueue.size() >= EVENT_BATCH_PENDING_CAPACITY) {
            return false;
        }
        try {
            evt.put(FIELD_JS_DELIVERY_RETRY, attempts + 1);
        } catch (JSONException ignored) {
        }
        mPendingEventQueue.addLast(evt);
        return true;
    }

    private void scheduleJsAckSweepLocked() {
        if (mJsAckSweepScheduled) {
            return;
        }
        mJsAckSweepScheduled = true;
        mMainHandler.postDelayed(mJsAckSweepRunnable, JS_ACK_SWEEP_INTERVAL_MS);
    }

    private static boolean jsRetryExhausted(@NonNull JSONObject evt) {
        return evt.optInt(FIELD_JS_DELIVERY_RETRY, 0) >= MAX_JS_DELIVERY_RETRIES;
    }

    /**
     * Pemeriksaan berkala: ACK yang tidak datang dalam batas waktu, atau event yang gagal
     * dikirim (listener belum ada / emit melempar / WebView terputus), dikembalikan ke
     * antrean batch dengan percobaan terbatas. Event yang ACK-nya masih dalam batas waktu
     * TIDAK diretry, sehingga TTS/SFX tidak berjalan dua kali.
     */
    private void sweepJsAckRetention() {
        NativeLiveSideEffectBridge bridge = obtainLiveRuntime();
        long now = System.currentTimeMillis();
        List<String> candidates = new ArrayList<>(bridge.expireJsAckTimeouts(now));
        synchronized (sJsAckRetentionLock) {
            for (String key : sJsAckRetention.keys()) {
                JSONObject evt = sJsAckRetention.peek(key);
                if (evt == null) {
                    continue;
                }
                // Event yang masih menunggu ACK dalam batas waktu tidak boleh diretry
                // (mencegah TTS/SFX ganda). Event yang dispatch-nya gagal/terputus diretry.
                boolean stillAwaitingAck = bridge.isJsAckPending(
                        evt.optLong("nativeSessionId", 0L),
                        evt.optLong("nativeSequence", 0L)
                );
                if (!stillAwaitingAck && !candidates.contains(key)) {
                    candidates.add(key);
                }
            }
        }

        synchronized (mBatchLock) {
            boolean requeuedAny = false;
            for (String key : candidates) {
                JSONObject evt;
                synchronized (sJsAckRetentionLock) {
                    evt = sJsAckRetention.peek(key);
                }
                if (evt == null) {
                    continue;
                }
                bridge.markJsDeliveryFailed(evt, "js-ack-timeout");
                if (jsRetryExhausted(evt)) {
                    // Keputusan eksplisit: batas retry tercapai; log agar tidak diam-diam.
                    android.util.Log.w("FloatingCompanion",
                            "Batas retry ACK tercapai untuk event " + key + "; dilepas dari retensi.");
                    synchronized (sJsAckRetentionLock) {
                        sJsAckRetention.remove(key);
                    }
                    continue;
                }
                if (requeueFallbackForRetryLocked(evt)) {
                    synchronized (sJsAckRetentionLock) {
                        sJsAckRetention.remove(key);
                    }
                    requeuedAny = true;
                }
                // Antrean retry penuh: payload TETAP di retensi, sweep berikutnya mencoba lagi.
            }
            if (requeuedAny && !mBatchFlushScheduled) {
                mBatchFlushScheduled = true;
                mMainHandler.postDelayed(mFlushTikTokBatchRunnable, EVENT_BATCH_FLUSH_INTERVAL_MS);
            }
            boolean hasRetained;
            synchronized (sJsAckRetentionLock) {
                hasRetained = sJsAckRetention.totalCount() > 0;
            }
            if (hasRetained) {
                scheduleJsAckSweepLocked();
            }
        }
    }

    private void clearPendingTikTokEventBatch() {
        List<JSONObject> clearedCommands = new ArrayList<>();
        synchronized (mBatchLock) {
            mBatchSessionEpoch = mBatchEpochGate.advanceEpoch();
            for (JSONObject pending : mPendingEventQueue) {
                if (isChatCommandEvent(pending) && !pending.optBoolean("nativeSongRequestHandled", false)) {
                    clearedCommands.add(pending);
                }
            }
            mPendingEventQueue.clear();
            mDroppedPendingCount = 0;
            mCoalescedViewerCount = 0;
            mBatchFlushScheduled = false;
            mBatchImmediateFlushScheduled = false;
            mJsAckSweepScheduled = false;
        }
        // Retensi ACK SENGAJA tidak dibersihkan di sini: pembersihan antrean batch bisa
        // terjadi karena WebView/plugin dibuat ulang saat sesi LIVE masih berjalan. Payload
        // owed dibersihkan hanya lewat clearJsAckRetentionForSessionEnd().
        mMainHandler.removeCallbacks(mJsAckSweepRunnable);
        if (!clearedCommands.isEmpty()) {
            NativeLiveRuntime runtime = obtainLiveRuntime().getRuntime();
            long fallbackSession = sEventBuffer.getCurrentSessionId();
            for (JSONObject evt : clearedCommands) {
                runtime.recordCommandDispatchFailed(
                        evt.optLong("nativeSessionId", fallbackSession),
                        evt.optLong("nativeSequence", 0L),
                        "batch-queue-cleared"
                );
            }
        }
        mMainHandler.removeCallbacks(mFlushTikTokBatchRunnable);
    }

    /**
     * ACK eksplisit dari JavaScript bahwa batch sudah diterima DAN sudah masuk jalur
     * pemrosesan TikTokLiveConnector.
     *
     * Native hanya mengubah JS_OWED -> JS_OWNED untuk ACK yang cocok session+sequence.
     * ACK duplikat idempoten: tidak menjalankan TTS/SFX lagi. ACK sesi lama diabaikan.
     */
    @PluginMethod
    public void ackTikTokEventBatch(PluginCall call) {
        long sessionId = readLongOption(call, "sessionId", 0L);
        JSArray sequences = call.getArray("sequences");
        boolean accepted = sessionId > 0L && sequences != null;
        int confirmed = 0;
        int duplicates = 0;
        int ignored = 0;
        if (accepted) {
            NativeLiveSideEffectBridge bridge = obtainLiveRuntime();
            int length = Math.min(sequences.length(), 256);
            synchronized (mBatchLock) {
                for (int index = 0; index < length; index += 1) {
                    long sequence = sequences.optLong(index, 0L);
                    if (sequence <= 0L) {
                        ignored++;
                        continue;
                    }
                    String key = jsAckKey(sessionId, sequence);
                    if (bridge.confirmJsAck(sessionId, sequence)) {
                        confirmed++;
                        synchronized (sJsAckRetentionLock) {
                            sJsAckRetention.remove(key);
                        }
                    } else if (bridge.isJsOwned(sessionId, sequence)) {
                        // ACK duplikat: idempoten, tidak memicu efek ulang.
                        duplicates++;
                        synchronized (sJsAckRetentionLock) {
                            sJsAckRetention.remove(key);
                        }
                    } else {
                        ignored++;
                    }
                }
            }
        }
        JSObject ret = new JSObject();
        ret.put("accepted", accepted);
        ret.put("confirmed", confirmed);
        ret.put("duplicates", duplicates);
        ret.put("ignored", ignored);
        call.resolve(ret);
    }

    private static long readLongOption(@NonNull PluginCall call, @NonNull String key, long defaultValue) {
        JSObject data = call.getData();
        if (data == null || !data.has(key) || data.isNull(key)) {
            return defaultValue;
        }
        Object raw = data.opt(key);
        if (raw instanceof Number) {
            return ((Number) raw).longValue();
        }
        try {
            return Long.parseLong(String.valueOf(raw));
        } catch (Exception ignored) {
            return defaultValue;
        }
    }

    private synchronized TikTokLiveConnector getTikTokConnector() {
        if (mTikTokConnector == null) {
            mTikTokConnector = TikTokLiveConnector.getInstance(getContext().getApplicationContext());
        }
        return mTikTokConnector;
    }

    private void attachTikTokConnectorListener() {
        FloatingHudManager hud = getHudManager();
        TikTokLiveConnector connector = getTikTokConnector();
        final boolean shouldAttach;
        synchronized (sSharedLock) {
            shouldAttach = !sTikTokListenerAttached;
            sTikTokListenerAttached = true;
        }
        if (shouldAttach) {
            connector.setListener(sSharedTikTokListener);
        } else {
            hud.updateNativeTikTokState(connector.getStateSnapshot());
        }
        // Pemulihan setelah WebView/plugin dibuat ulang: event owed yang masih di retensi
        // static dijadwalkan ulang begitu listener native kembali terpasang.
        synchronized (mBatchLock) {
            boolean hasRetained;
            synchronized (sJsAckRetentionLock) {
                hasRetained = sJsAckRetention.totalCount() > 0;
            }
            if (hasRetained) {
                scheduleJsAckSweepLocked();
            }
        }
    }

    @NonNull
    private static JSObject toJsObject(@NonNull JSONObject source) {
        try {
            return JSObject.fromJSONObject(source);
        } catch (JSONException e) {
            return new JSObject();
        }
    }

    @PluginMethod
    public void connectTikTokLive(PluginCall call) {
        String username = call.getString("username", "");
        String eulerApiKey = call.getString("eulerApiKey", "");
        String eulerJwtKey = call.getString("eulerJwtKey", "");
        boolean allowEulerFallback = Boolean.TRUE.equals(call.getBoolean("allowEulerFallback", true));
        String connectionMethod = call.getString("connectionMethod", "direct");

        // Pastikan CompanionService berjalan sebagai foreground service agar koneksi LIVE
        // tidak dibekukan sistem Android 12+ ketika streamer berpindah ke aplikasi TikTok.
        Context context = getContext();
        if (!CompanionService.isRunning()) {
            try {
                Intent serviceIntent = new Intent(context, CompanionService.class);
                serviceIntent.setAction(CompanionService.ACTION_START);
                startCompanionService(context, serviceIntent);
            } catch (Exception e) {
                android.util.Log.w("FloatingCompanion",
                        "Gagal menjalankan CompanionService untuk koneksi TikTok: " + e.getMessage());
            }
        }

        ensureLiveRuntime();
        TikTokLiveConnector connector = getTikTokConnector();
        boolean keepingSameSession = connector.willKeepSameActiveSession(
                username, eulerApiKey, eulerJwtKey, allowEulerFallback, connectionMethod);
        if (!keepingSameSession) {
            NativeTtsManager bgTts = sSharedBackgroundTts;
            if (bgTts != null) {
                bgTts.stop();
            }
            NativeSongRequestManager.getInstance(getContext().getApplicationContext()).clearSession();
            clearPendingTikTokEventBatch();
            clearJsAckRetentionForSessionEnd();
            sEventBuffer.beginSession();
            // Koneksi LIVE baru: sesi runtime dimulai eksplisit SEBELUM connector.connect()
            // agar event pertama sesi baru tidak memakai generation lama atau terhapus.
            obtainLiveRuntime().beginSession(sEventBuffer.getCurrentSessionId());
            FloatingHudManager hud = getSharedHudManagerIfCreated();
            if (hud != null) {
                hud.clearNativeTikTokSession(false);
            }
        }

        attachTikTokConnectorListener();
        connector.connect(username, eulerApiKey, eulerJwtKey, allowEulerFallback, connectionMethod);

        JSObject ret = new JSObject();
        ret.put("accepted", true);
        ret.put("status", toJsObject(connector.getStateSnapshot()));
        call.resolve(ret);
    }

    @PluginMethod
    public void disconnectTikTokLive(PluginCall call) {
        NativeTtsManager bgTts = sSharedBackgroundTts;
        if (bgTts != null) {
            bgTts.stop();
        }
        NativeSongRequestManager.getInstance(getContext().getApplicationContext()).clearSession();
        TikTokLiveConnector connector = getTikTokConnector();
        connector.disconnect("Diputuskan oleh pengguna.");
        connector.setListener(null);
        synchronized (sSharedLock) {
            sTikTokListenerAttached = false;
        }
        clearPendingTikTokEventBatch();
        clearJsAckRetentionForSessionEnd();
        sEventBuffer.beginSession();
        // Disconnect menutup sesi runtime: generation naik dan ledger dedup dibersihkan.
        obtainLiveRuntime().beginSession(sEventBuffer.getCurrentSessionId());
        FloatingHudManager hud = getSharedHudManagerIfCreated();
        if (hud != null) {
            hud.clearNativeTikTokSession(true);
        }

        JSObject ret = new JSObject();
        ret.put("success", true);
        ret.put("status", toJsObject(connector.getStateSnapshot()));
        call.resolve(ret);
    }

    @PluginMethod
    public void getTikTokLiveStatus(PluginCall call) {
        TikTokLiveConnector connector = getTikTokConnector();
        call.resolve(toJsObject(connector.getStateSnapshot()));
    }

    @PluginMethod
    public void getTikTokLiveEventsSince(PluginCall call) {
        long sessionId = readLongOption(call, "sessionId", 0L);
        long afterSequence = readLongOption(call, "afterSequence", 0L);
        Integer limitOpt = call.getInt("limit", NativeTikTokEventBuffer.MAX_CAPACITY);
        int limit = limitOpt != null ? limitOpt : NativeTikTokEventBuffer.MAX_CAPACITY;
        NativeTikTokEventBuffer.Snapshot snapshot =
                sEventBuffer.getEventsSince(sessionId, afterSequence, limit);
        call.resolve(toJsObject(snapshot.toJsonObject()));
    }

    // =========================================================================
    // BACKGROUND RUNTIME OWNERSHIP
    // =========================================================================

    /**
     * Mengatur side effect native yang harus tetap berjalan ketika WebView beku.
     */
    @PluginMethod
    public void configureBackgroundRuntime(PluginCall call) {
        NativeLiveSideEffectBridge runtime = ensureLiveRuntime();
        JSONObject rules = call.getObject("rules");
        if (rules != null) {
            runtime.setRules(rules);
            NativeLiveSideEffectBridge.Rules applied = runtime.getRules();
            NativeTtsManager bgTts = sSharedBackgroundTts;
            if (bgTts != null) {
                bgTts.setVolume(applied.volume);
            }
            if (rules.has("sfxVolume")) {
                getSharedSoundPoolManager(getContext().getApplicationContext())
                        .setMasterVolume(applied.sfxVolume);
            }
        }
        // Konfigurasi ulang BUKAN sesi baru: generation dan ledger dedup dipertahankan.
        runtime.adoptSession(sEventBuffer.getCurrentSessionId());
        JSObject ret = new JSObject();
        ret.put("applied", true);
        ret.put("sessionGeneration", runtime.getSessionGeneration());
        call.resolve(ret);
    }

    /**
     * Diagnostik ownership runtime: generation, mode, dan jumlah side effect native.
     */
    /**
     * Konfirmasi dari JS bahwa tampilan/histori backlog sudah dipulihkan. Setelah ini
     * event LIVE baru kembali dijalankan JS; backlog tidak pernah diulang.
     */
    @PluginMethod
    public void finishBackgroundCatchUp(PluginCall call) {
        NativeLiveSideEffectBridge runtime = obtainLiveRuntime();
        // Konfirmasi JS hanya menutup catch-up bila seluruh backlog benar-benar sudah
        // diserahkan (live atau replay). Konfirmasi basi tidak boleh menutup backlog yang
        // masih tertahan, dan timer tidak dipakai sebagai bukti backlog selesai.
        long latestBuffered = sEventBuffer.getLatestSequence();
        // Cursor yang dilaporkan JS diutamakan bila lebih maju: konfirmasi hanya sah untuk
        // backlog yang benar-benar sudah diserahkan ke tampilan.
        Integer reported = call.getInt("latestBufferedSequence");
        if (reported != null && reported > 0 && reported > latestBuffered) {
            latestBuffered = reported;
        }
        boolean closed = runtime.finishCatchUpIfBacklogDrained(latestBuffered);
        if (closed) {
            mCatchUpHandler.removeCallbacks(mCatchUpFinish);
        }
        JSObject ret = new JSObject();
        ret.put("closed", closed);
        ret.put("catchUpPending", runtime.isCatchUpPending());
        ret.put("deliveredThrough", runtime.getDeliveredThrough());
        ret.put("latestBufferedSequence", latestBuffered);
        ret.put("generation", runtime.getSessionGeneration());
        call.resolve(ret);
    }

    @PluginMethod
    public void getBackgroundRuntimeStats(PluginCall call) {
        NativeLiveSideEffectBridge runtime = obtainLiveRuntime();
        JSObject ret = new JSObject();
        ret.put("interactive", runtime.isInteractive());
        ret.put("sessionGeneration", runtime.getSessionGeneration());
        ret.put("stats", toJsObject(runtimeStatsObject(runtime)));
        call.resolve(ret);
    }

    @PluginMethod
    public void syncSongRequestState(PluginCall call) {
        Context appCtx = getContext().getApplicationContext();
        NativeSongRequestManager manager = NativeSongRequestManager.getInstance(appCtx);
        manager.attachHudManager(getSharedHudManagerIfCreated());
        JSObject data = call.getData();
        if (data != null) {
            manager.syncFromJs(data);
        }
        JSObject ret = new JSObject();
        ret.put("synced", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void getNativeSongRequestState(PluginCall call) {
        Context appCtx = getContext().getApplicationContext();
        NativeSongRequestManager manager = NativeSongRequestManager.getInstance(appCtx);
        call.resolve(toJsObject(manager.exportAndResetDirtyState()));
    }

    @PluginMethod
    public void stageLocalSongRequestAudio(PluginCall call) {
        Context appCtx = getContext().getApplicationContext();
        NativeSongRequestManager manager = NativeSongRequestManager.getInstance(appCtx);
        String assetKey = call.getString("assetKey", "");
        String dataBase64 = call.getString("dataBase64", "");
        String mimeType = call.getString("mimeType", "audio/mpeg");
        String fileName = call.getString("fileName", "");
        NativeSongRequestManager.LocalStagingResult res =
                manager.stageLocalAudioFromBase64(assetKey, dataBase64, mimeType, fileName);
        JSObject ret = new JSObject();
        ret.put("staged", res.staged);
        ret.put("assetKey", res.assetKey);
        ret.put("nativeUri", res.nativeUri);
        ret.put("sizeBytes", res.sizeBytes);
        ret.put("mimeType", res.mimeType);
        ret.put("error", res.error);
        call.resolve(ret);
    }

    @PluginMethod
    public void getStagedLocalSongRequestAudioKeys(PluginCall call) {
        Context appCtx = getContext().getApplicationContext();
        NativeSongRequestManager manager = NativeSongRequestManager.getInstance(appCtx);
        List<String> keys = manager.getStagedLocalAudioKeys();
        JSArray arr = new JSArray();
        for (String key : keys) {
            arr.put(key);
        }
        JSObject ret = new JSObject();
        ret.put("keys", arr);
        call.resolve(ret);
    }

    @PluginMethod
    public void syncHudCustomSounds(PluginCall call) {
        Context appCtx = getContext().getApplicationContext();
        NativeSoundPoolManager pool = getSharedSoundPoolManager(appCtx);
        File dir = new File(appCtx.getCacheDir(), "hud_sounds");
        if (!dir.exists()) {
            //noinspection ResultOfMethodCallIgnored
            dir.mkdirs();
        }
        int loadedCount = 0;
        JSArray removeIds = call.getArray("removeIds");
        if (removeIds != null) {
            for (int i = 0; i < removeIds.length(); i++) {
                String rmId = removeIds.optString(i, "").trim();
                if (!rmId.isEmpty()) {
                    pool.unregisterSound(rmId);
                }
            }
        }
        JSArray sounds = call.getArray("sounds");
        if (sounds != null) {
            for (int i = 0; i < sounds.length() && i < 32; i++) {
                JSONObject item = sounds.optJSONObject(i);
                if (item == null) continue;
                String id = item.optString("id", "").trim();
                String b64 = item.optString("dataBase64", "").trim();
                String mime = item.optString("mimeType", "audio/mpeg").trim();
                if (id.isEmpty() || b64.isEmpty()) continue;
                try {
                    byte[] bytes = Base64.decode(b64, Base64.DEFAULT);
                    if (bytes == null || bytes.length == 0 || bytes.length > 5 * 1024 * 1024) {
                        continue;
                    }
                    String safeId = id.replaceAll("[^a-zA-Z0-9._-]", "_");
                    String ext = mime.contains("wav") ? "wav"
                            : mime.contains("ogg") ? "ogg"
                            : mime.contains("m4a") || mime.contains("mp4") ? "m4a" : "mp3";
                    File outFile = new File(dir, safeId + "." + ext);
                    try (FileOutputStream fos = new FileOutputStream(outFile)) {
                        fos.write(bytes);
                        fos.flush();
                    }
                    if (pool.loadSoundFile(id, outFile.getAbsolutePath())) {
                        loadedCount++;
                    }
                } catch (Exception err) {
                    Log.w(RUNTIME_TAG, "Gagal sync suara HUD " + id + ": " + err.getMessage());
                }
            }
        }
        JSObject ret = new JSObject();
        ret.put("loaded", loadedCount);
        call.resolve(ret);
    }

    @PluginMethod
    public void exportJsonFile(PluginCall call) {
        String rawFilename = call.getString("filename", "syntxrr-export.json");
        String content = call.getString("content", "");
        if (content == null || content.isEmpty()) {
            call.reject("Konten file JSON kosong.");
            return;
        }
        String sanitized = (rawFilename == null ? "syntxrr-export.json" : rawFilename)
                .replaceAll("[^a-zA-Z0-9._-]", "_");
        if (!sanitized.toLowerCase(java.util.Locale.ROOT).endsWith(".json")) {
            sanitized = sanitized + ".json";
        }
        try {
            Context ctx = getContext();
            File exportDir = new File(ctx.getCacheDir(), "exports");
            if (!exportDir.exists() && !exportDir.mkdirs()) {
                call.reject("Gagal membuat direktori cache ekspor.");
                return;
            }
            File outFile = new File(exportDir, sanitized);
            try (FileOutputStream fos = new FileOutputStream(outFile)) {
                fos.write(content.getBytes(StandardCharsets.UTF_8));
                fos.flush();
            }
            Uri uri = FileProvider.getUriForFile(
                    ctx,
                    ctx.getPackageName() + ".fileprovider",
                    outFile
            );
            Intent sendIntent = new Intent(Intent.ACTION_SEND);
            sendIntent.setType("application/json");
            sendIntent.putExtra(Intent.EXTRA_STREAM, uri);
            sendIntent.putExtra(Intent.EXTRA_SUBJECT, sanitized);
            sendIntent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);

            Intent chooser = Intent.createChooser(sendIntent, "Bagikan / Simpan File JSON");
            chooser.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            ctx.startActivity(chooser);

            JSObject ret = new JSObject();
            ret.put("success", true);
            ret.put("filename", sanitized);
            call.resolve(ret);
        } catch (Exception err) {
            call.reject("Gagal mengekspor file JSON melalui Android share sheet: " + err.getMessage());
        }
    }

    @PluginMethod
    public void getLastNativeCrash(PluginCall call) {
        try {
            String breadcrumb = NativeCrashBreadcrumb.readLastCrash(getContext().getApplicationContext());
            JSObject ret = new JSObject();
            ret.put("hasCrash", breadcrumb != null && !breadcrumb.isEmpty());
            ret.put("report", breadcrumb == null ? "" : breadcrumb);
            call.resolve(ret);
        } catch (Exception err) {
            call.reject("Gagal membaca log crash native: " + err.getMessage());
        }
    }

    @PluginMethod
    public void clearLastNativeCrash(PluginCall call) {
        try {
            boolean cleared = NativeCrashBreadcrumb.clearLastCrash(getContext().getApplicationContext());
            call.resolve(new JSObject().put("success", cleared));
        } catch (Exception err) {
            call.reject("Gagal membersihkan log crash native: " + err.getMessage());
        }
    }

    /**
     * runtimeStatsJson() mengembalikan String agar runtime bebas dependensi JSON;
     * plugin mengubahnya menjadi objek sebelum dikirim ke JS.
     */
    @NonNull
    private static JSONObject runtimeStatsObject(@NonNull NativeLiveSideEffectBridge runtime) {
        try {
            return new JSONObject(runtime.runtimeStatsJson());
        } catch (JSONException err) {
            return new JSONObject();
        }
    }

    @Override
    protected void handleOnDestroy() {
        clearPendingTikTokEventBatch();
        CompanionService.clearLifecycleListener(mServiceLifecycleListener);
        synchronized (sSharedLock) {
            if (sActivePluginRef != null && sActivePluginRef.get() == this) {
                sActivePluginRef = null;
            }
        }

        TikTokLiveConnector connector = mTikTokConnector;
        boolean keepServiceAlive = CompanionService.isRunning()
                || (connector != null && connector.isSessionActive());

        if (!keepServiceAlive) {
            if (connector != null) {
                connector.setListener(null);
                connector.disconnect("Plugin dihancurkan tanpa CompanionService.");
            }
            sEventBuffer.beginSession();
            NativeLiveSideEffectBridge runtime = obtainLiveRuntime();
            runtime.beginSession(sEventBuffer.getCurrentSessionId());
            runtime.detachExecutors();
            NativeSongRequestManager.getInstance(getContext().getApplicationContext()).clearSession();

            final FloatingHudManager hudToDestroy;
            final NativeTtsManager ttsToShutdown;
            final NativeSoundPoolManager soundPoolToRelease;
            synchronized (sSharedLock) {
                sTikTokListenerAttached = false;
                hudToDestroy = sSharedHudManager;
                sSharedHudManager = null;
                ttsToShutdown = sSharedBackgroundTts;
                sSharedBackgroundTts = null;
                soundPoolToRelease = sSharedSoundPoolManager;
                sSharedSoundPoolManager = null;
            }
            if (ttsToShutdown != null) {
                ttsToShutdown.shutdown();
            }
            if (soundPoolToRelease != null) {
                soundPoolToRelease.release();
            }
            if (hudToDestroy != null) {
                hudToDestroy.destroy();
            }
        }

        mMainHandler.removeCallbacksAndMessages(null);
        final NativeMicMonitor monitor;
        synchronized (mMicLock) {
            mMicMuted = false;
            mMixerPromoRetryIndex = 0;
            monitor = mMicMonitor;
            mMicMonitor = null;
        }
        if (monitor != null) {
            monitor.release();
        }
        super.handleOnDestroy();
    }
}
