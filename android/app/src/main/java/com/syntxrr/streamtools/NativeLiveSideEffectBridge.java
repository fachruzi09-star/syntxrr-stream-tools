package com.syntxrr.streamtools;

import android.util.Log;

import androidx.annotation.NonNull;
import androidx.annotation.Nullable;

import org.json.JSONObject;

/**
 * NativeLiveSideEffectBridge
 *
 * Menjalankan side effect event LIVE di native ketika WebView tidak interaktif, lalu
 * menstempel setiap event dengan keputusan ownership sehingga konsumen JS tidak pernah
 * menjalankan side effect yang sama untuk kedua kalinya.
 *
 * Kontrak stempel pada payload event (revisi 25):
 *  - nativeDeliveryMode      : "live" | "native_executed" | "native_suppressed"
 *                              | "native_fallback_js" | "replay"
 *  - nativeSideEffectApplied : true HANYA bila minimal satu efek benar-benar dijalankan
 *  - nativeRuntimeGeneration : generation runtime saat event diklasifikasikan
 *  - nativeOwnershipReason   : alasan keputusan (diagnostik, bukan status playback)
 *
 * Aturan penting: stempel "native_executed" TIDAK pernah dipasang sebelum eksekusi
 * benar-benar berhasil. Bila executor tidak tersedia atau melempar error, event
 * dikembalikan sebagai "native_fallback_js" sehingga JS mengambil alih dan side effect
 * tidak hilang diam-diam.
 */
final class NativeLiveSideEffectBridge {

    private static final String TAG = "SyntxrrLiveRuntime";

    static final String FIELD_DELIVERY_MODE = "nativeDeliveryMode";
    static final String FIELD_SIDE_EFFECT_APPLIED = "nativeSideEffectApplied";
    /** Status per efek (revisi 26): "executed"|"failed"|"not_configured"|"unsupported". */
    static final String FIELD_TTS_STATUS = "nativeTtsStatus";
    static final String FIELD_SFX_STATUS = "nativeSfxStatus";
    static final String FIELD_RUNTIME_GENERATION = "nativeRuntimeGeneration";
    static final String FIELD_OWNERSHIP_REASON = "nativeOwnershipReason";

    static final String MODE_LIVE = "live";
    static final String MODE_NATIVE_EXECUTED = "native_executed";
    static final String MODE_NATIVE_SUPPRESSED = "native_suppressed";
    static final String MODE_NATIVE_FALLBACK_JS = "native_fallback_js";
    static final String MODE_REPLAY = "replay";

    /** Aturan side effect native. Dapat ditimpa JS via setRules(). */
    static final class Rules {
        boolean enabled = true;
        boolean readChat = true;
        boolean readGift = true;
        String chatTemplate = "{nickname}: {content}";
        String giftTemplate = "{nickname} mengirim {giftName}";
        float rate = 1.0f;
        float pitch = 1.0f;
        float volume = 0.9f;
        float sfxVolume = 0.85f;
        @Nullable String language = null;
        boolean queue = true;
        String giftSoundId = "";

        static Rules fromJson(@Nullable JSONObject json) {
            return fromJson(json, null);
        }

        static Rules fromJson(@Nullable JSONObject json, @Nullable Rules fallbackRules) {
            Rules rules = new Rules();
            if (fallbackRules != null) {
                rules.sfxVolume = fallbackRules.sfxVolume;
            }
            if (json == null) {
                return rules;
            }
            rules.enabled = json.optBoolean("enabled", rules.enabled);
            rules.readChat = json.optBoolean("readChat", rules.readChat);
            rules.readGift = json.optBoolean("readGift", rules.readGift);
            String chatTemplate = json.optString("chatTemplate", rules.chatTemplate);
            if (chatTemplate != null && chatTemplate.trim().length() > 0) {
                rules.chatTemplate = chatTemplate;
            }
            String giftTemplate = json.optString("giftTemplate", rules.giftTemplate);
            if (giftTemplate != null && giftTemplate.trim().length() > 0) {
                rules.giftTemplate = giftTemplate;
            }
            rules.rate = clampRate((float) json.optDouble("rate", rules.rate));
            rules.pitch = clampPitch((float) json.optDouble("pitch", rules.pitch));
            rules.volume = clampUnitVolume((float) json.optDouble("volume", rules.volume), rules.volume);
            if (json.has("sfxVolume")) {
                rules.sfxVolume = clampUnitVolume((float) json.optDouble("sfxVolume", rules.sfxVolume), rules.sfxVolume);
            }
            String language = json.optString("language", "");
            rules.language = (language == null || language.trim().length() == 0) ? null : language;
            rules.queue = json.optBoolean("queue", rules.queue);
            rules.giftSoundId = json.optString("giftSoundId", rules.giftSoundId);
            return rules;
        }

        private static float clampRate(float value) {
            if (Float.isNaN(value)) {
                return 1.0f;
            }
            return Math.max(0.5f, Math.min(2.0f, value));
        }

        private static float clampPitch(float value) {
            if (Float.isNaN(value)) {
                return 1.0f;
            }
            return Math.max(0.5f, Math.min(2.0f, value));
        }

        private static float clampUnitVolume(float value, float fallback) {
            if (Float.isNaN(value) || Float.isInfinite(value)) {
                return fallback;
            }
            return Math.max(0.0f, Math.min(1.0f, value));
        }
    }

    private final NativeLiveRuntime mRuntime = new NativeLiveRuntime();
    private final Object mRulesLock = new Object();
    private Rules mRules = new Rules();

    @Nullable private NativeTtsManager mTts;
    @Nullable private NativeSoundPoolManager mSoundPool;

    private long mNativeSideEffectCount = 0L;
    private long mNativeSideEffectFailureCount = 0L;
    private long mNativeTtsExecutedCount = 0L;
    private long mNativeSfxExecutedCount = 0L;
    private long mNativeTtsFailedCount = 0L;
    private long mNativeSfxFailedCount = 0L;
    private long mNativeSuppressedCount = 0L;
    private long mNativeFallbackCount = 0L;

    NativeLiveRuntime getRuntime() {
        return mRuntime;
    }

    /**
     * Menyuntikkan executor native. Null aman: kebijakan melaporkan NO_EXECUTOR sehingga
     * event dikembalikan ke JS, bukan dipalsukan sebagai sudah dijalankan.
     */
    void attachExecutors(@Nullable NativeTtsManager tts, @Nullable NativeSoundPoolManager soundPool) {
        mTts = tts;
        mSoundPool = soundPool;
    }

    /** Melepaskan executor saat runtime dihancurkan agar tidak menahan referensi service. */
    void detachExecutors() {
        mTts = null;
        mSoundPool = null;
    }

    void setRules(@Nullable JSONObject rulesJson) {
        synchronized (mRulesLock) {
            mRules = Rules.fromJson(rulesJson, mRules);
        }
    }

    Rules getRules() {
        synchronized (mRulesLock) {
            return mRules;
        }
    }

    void setTtsVolume(float volume) {
        synchronized (mRulesLock) {
            mRules.volume = Rules.clampUnitVolume(volume, mRules.volume);
        }
    }

    void setSfxVolume(float sfxVolume) {
        synchronized (mRulesLock) {
            mRules.sfxVolume = Rules.clampUnitVolume(sfxVolume, mRules.sfxVolume);
        }
    }

    /** True bila WebView sedang interaktif (Activity resumed dan renderer hidup). */
    boolean isInteractive() {
        return mRuntime.isInteractive();
    }

    void setInteractive(boolean interactive) {
        // Catch-up tidak ditutup otomatis di sini: backlog background harus selesai
        // dipulihkan (replay snapshot) sebelum catch-up dianggap selesai.
        mRuntime.setInteractive(interactive);
    }

    /** Dipanggil setelah WebView selesai memulihkan tampilan/histori backlog. */
    void finishCatchUp() {
        mRuntime.finishCatchUp();
    }

    /**
     * Jaring pengaman timer: tutup catch-up hanya bila buffer tidak lagi memiliki event
     * yang belum diklasifikasikan. Timer tidak pernah memindahkan ownership.
     */
    boolean finishCatchUpIfBacklogDrained(long latestBufferedSequence) {
        return mRuntime.finishCatchUpIfBacklogDrained(latestBufferedSequence);
    }

    long beginSession(long sessionId) {
        return mRuntime.beginSession(sessionId);
    }

    void adoptSession(long sessionId) {
        mRuntime.adoptSession(sessionId);
    }

    long getSessionGeneration() {
        return mRuntime.getSessionGeneration();
    }

    /** Sequence tertinggi yang sudah diserahkan ke konsumen tampilan. */
    long getDeliveredThrough() {
        return mRuntime.getDeliveredThrough();
    }

    boolean isCatchUpPending() {
        return mRuntime.isCatchUpPending();
    }

    /**
     * Mengklasifikasikan event LIVE yang baru diterima dan memasang stempel ownership.
     *
     * Bila WebView tidak interaktif, native mengklaim event dan benar-benar menjalankan
     * side effect di sini; status akhir ditentukan oleh hasil eksekusi.
     *
     * @return salinan event dengan stempel (objek sumber tidak diubah).
     */
    @NonNull
    JSONObject stampLiveEvent(@NonNull JSONObject sequencedEvent) {
        long sessionId = sequencedEvent.optLong("nativeSessionId", 0L);
        long sequence = sequencedEvent.optLong("nativeSequence", 0L);

        NativeLiveRuntime.Decision decision = mRuntime.classifyLive(sessionId, sequence);
        boolean sideEffectApplied = false;
        NativeSideEffectPolicy.EffectStatus ttsStatus = null;
        NativeSideEffectPolicy.EffectStatus sfxStatus = null;

        if (decision.awaitingNativeExecution) {
            ExecutorOutcome outcome = null;
            try {
                outcome = executeNativeSideEffects(sequencedEvent);
            } catch (RuntimeException err) {
                // Executor melempar: klaim WAJIB diselesaikan, jika tidak ledger tertahan di
                // PENDING_NATIVE dan efek hilang permanen (pengiriman ulang akan dianggap
                // duplikat). Exception hanya bisa lolos sebelum efek apa pun berjalan karena
                // speak() dan SoundPool sudah dijaga sendiri, sehingga fallback JS aman.
                Log.w(TAG, "Eksekusi side effect native gagal: " + err.getMessage());
            }
            if (outcome == null) {
                decision = mRuntime.resolveExecution(
                        decision,
                        NativeLiveRuntime.ExecutionOutcome.FAILED,
                        "executor-exception"
                );
                ttsStatus = NativeSideEffectPolicy.EffectStatus.FAILED;
                sfxStatus = NativeSideEffectPolicy.EffectStatus.FAILED;
            } else {
                decision = mRuntime.resolveExecution(decision, outcome.outcome, outcome.reason);
                // Efek hanya dianggap dijalankan native bila keputusan akhir memang NATIVE_EXECUTED.
                sideEffectApplied = outcome.outcome == NativeLiveRuntime.ExecutionOutcome.EXECUTED
                        && decision.mode == NativeLiveRuntime.DeliveryMode.NATIVE_EXECUTED;
                ttsStatus = outcome.ttsStatus;
                sfxStatus = outcome.sfxStatus;
            }
        }

        return stamped(sequencedEvent, decision, sideEffectApplied, ttsStatus, sfxStatus);
    }

    /** Menstempel event replay/histori. Replay tidak pernah memicu side effect. */
    @NonNull
    JSONObject stampReplayEvent(@NonNull JSONObject event) {
        long sessionId = event.optLong("nativeSessionId", 0L);
        long sequence = event.optLong("nativeSequence", 0L);
        NativeLiveRuntime.Decision decision = mRuntime.classifyReplay(sessionId, sequence);
        return stamped(event, decision, false, null, null);
    }

    /**
     * Menandai bahwa event fallback sudah DISERAHKAN ke WebView (listener ada dan emit
     * tidak melempar) dan kini menunggu ACK eksplisit dari JavaScript.
     *
     * Penting: ini BUKAN konfirmasi. `notifyListeners()` Capacitor mengembalikan void dan
     * hanya mencatat "No listeners found" di log bila tidak ada listener, sehingga emit
     * yang tidak melempar sama sekali tidak membuktikan JS menerima/memproses event.
     * Utang efek tetap JS_OWED sampai {@link #confirmJsAck} dipanggil dengan session dan
     * sequence yang cocok.
     *
     * @return true bila event memang berutang ke JS dan kini menunggu ACK.
     */
    boolean markDispatchedAwaitingJsAck(@Nullable JSONObject stampedEvent, long dispatchedAtMs) {
        if (!isJsFallbackEvent(stampedEvent)) {
            return false;
        }
        return mRuntime.markJsAckPending(
                stampedEvent.optLong("nativeSessionId", 0L),
                stampedEvent.optLong("nativeSequence", 0L),
                dispatchedAtMs
        );
    }

    /**
     * ACK eksplisit dari JavaScript. Hanya ACK dengan session+sequence yang cocok dan masih
     * JS_OWED yang menutup utang efek. Idempoten untuk ACK duplikat.
     */
    boolean confirmJsAck(long sessionId, long sequence) {
        return mRuntime.confirmJsAck(sessionId, sequence);
    }

    /** True bila ledger sudah menandai event ini milik JS (ACK sudah diterima). */
    boolean isJsOwned(long sessionId, long sequence) {
        return mRuntime.isJsOwned(sessionId, sequence);
    }

    /** True bila event fallback sudah dikirim dan masih menunggu ACK JS. */
    boolean isJsAckPending(long sessionId, long sequence) {
        return mRuntime.isJsAckPending(sessionId, sequence);
    }

    /**
     * Kedaluwarsakan ACK yang tidak datang. Event tetap JS_OWED sehingga tidak pernah
     * ditandai selesai secara palsu dan layak dikirim ulang.
     *
     * @return daftar key "sessionId:sequence" yang kedaluwarsa.
     */
    @NonNull
    java.util.List<String> expireJsAckTimeouts(long nowMs) {
        return mRuntime.expireJsAckTimeouts(nowMs, NativeLiveRuntime.JS_ACK_TIMEOUT_MS);
    }

    /**
     * Menandai bahwa pengiriman event berstempel "native_fallback_js" ke WebView GAGAL
     * (bridge null, emit melempar, batch dibatalkan). Utang efek tetap dipegang JS
     * sehingga event yang sama masih boleh dikirim ulang, bukan dianggap duplikat.
     *
     * @return true bila event memang sedang berutang ke JS.
     */
    boolean markJsDeliveryFailed(@Nullable JSONObject stampedEvent, @Nullable String reason) {
        if (!isJsFallbackEvent(stampedEvent)) {
            return false;
        }
        boolean owed = mRuntime.recordJsDeliveryFailure(
                stampedEvent.optLong("nativeSessionId", 0L),
                stampedEvent.optLong("nativeSequence", 0L)
        );
        if (owed) {
            Log.w(TAG, "Pengiriman fallback JS gagal untuk sequence "
                    + stampedEvent.optLong("nativeSequence", 0L)
                    + ": " + (reason == null ? "unknown" : reason));
        }
        return owed;
    }

    /**
     * Event dianggap fallback JS bila stempelnya native_fallback_js ATAU ledger runtime
     * masih mencatat utang efek untuk event itu. Pemeriksaan ledger dipakai sebagai
     * jaring pengaman: bila stempel gagal dipasang (copy payload error), event yang
     * sebenarnya berutang ke JS tetap dikonfirmasi sehingga TTS/SFX tidak diulang.
     */
    private boolean isJsFallbackEvent(@Nullable JSONObject stampedEvent) {
        if (stampedEvent == null) {
            return false;
        }
        long sessionId = stampedEvent.optLong("nativeSessionId", 0L);
        long sequence = stampedEvent.optLong("nativeSequence", 0L);
        if (sequence <= 0L) {
            return false;
        }
        if (MODE_NATIVE_FALLBACK_JS.equals(stampedEvent.optString(FIELD_DELIVERY_MODE, ""))) {
            return true;
        }
        return mRuntime.isJsOwed(sessionId, sequence);
    }

    /** Hasil eksekusi native beserta alasan diagnostik. */
    static final class ExecutorOutcome {
        final NativeLiveRuntime.ExecutionOutcome outcome;
        final String reason;
        /** Status nyata TTS pada event ini (null bila native tidak mengeksekusi apa pun). */
        final NativeSideEffectPolicy.EffectStatus ttsStatus;
        /** Status nyata SFX pada event ini (null bila native tidak mengeksekusi apa pun). */
        final NativeSideEffectPolicy.EffectStatus sfxStatus;

        ExecutorOutcome(
                NativeLiveRuntime.ExecutionOutcome outcome,
                String reason,
                NativeSideEffectPolicy.EffectStatus ttsStatus,
                NativeSideEffectPolicy.EffectStatus sfxStatus
        ) {
            this.outcome = outcome;
            this.reason = reason;
            this.ttsStatus = ttsStatus;
            this.sfxStatus = sfxStatus;
        }
    }

    private JSONObject stamped(
            @NonNull JSONObject source,
            @NonNull NativeLiveRuntime.Decision decision,
            boolean sideEffectApplied,
            NativeSideEffectPolicy.EffectStatus ttsStatus,
            NativeSideEffectPolicy.EffectStatus sfxStatus
    ) {
        JSONObject copy;
        try {
            copy = new JSONObject(source.toString());
        } catch (Exception err) {
            copy = new JSONObject();
            try {
                copy.put("method", source.optString("method", ""));
            } catch (org.json.JSONException putErr) {
                Log.w(TAG, "Gagal menyalin method event: " + putErr.getMessage());
            }
        }
        try {
            copy.put(FIELD_DELIVERY_MODE, deliveryModeOf(decision.mode));
            copy.put(FIELD_SIDE_EFFECT_APPLIED, sideEffectApplied);
            copy.put(FIELD_RUNTIME_GENERATION, decision.sessionGeneration);
            copy.put(FIELD_OWNERSHIP_REASON, decision.reason);
            // Status per efek hanya ditulis bila native benar-benar mengeksekusi/mencoba.
            // Payload lama tanpa field ini tetap valid: konsumen membacanya sebagai UNKNOWN.
            if (ttsStatus != null) {
                copy.put(FIELD_TTS_STATUS, ttsStatus.wireName());
            }
            if (sfxStatus != null) {
                copy.put(FIELD_SFX_STATUS, sfxStatus.wireName());
            }
        } catch (Exception err) {
            Log.w(TAG, "Gagal memasang stempel ownership: " + err.getMessage());
        }
        return copy;
    }

    private static String deliveryModeOf(@NonNull NativeLiveRuntime.DeliveryMode mode) {
        switch (mode) {
            case NATIVE_EXECUTED:
                return MODE_NATIVE_EXECUTED;
            case NATIVE_SUPPRESSED:
                return MODE_NATIVE_SUPPRESSED;
            case NATIVE_FALLBACK_JS:
                return MODE_NATIVE_FALLBACK_JS;
            case REPLAY_ONLY:
                return MODE_REPLAY;
            case LIVE_JS:
            default:
                return MODE_LIVE;
        }
    }

    /**
     * Menjalankan side effect yang memang harus tetap hidup saat WebView beku:
     * TTS untuk chat/gift dan SFX gift bila dikonfigurasi.
     *
     * Kebijakan kegagalan:
     *  - SUPPRESSED  : aturan pengguna mematikan efek / tipe event diabaikan -> bukan gagal.
     *  - NO_EXECUTOR : TTS/SoundPool belum siap -> ownership kembali ke JS.
     *  - FAILED      : executor melempar error sebelum ada efek -> ownership kembali ke JS.
     *  - EXECUTED    : minimal satu efek benar-benar dijalankan -> ownership native final.
     */
    private ExecutorOutcome executeNativeSideEffects(@NonNull JSONObject event) {
        Rules rules = getRules();
        String method = event.optString("method", "");

        String nickname = firstNonEmpty(
                event.optString("nickname", ""),
                event.optString("username", ""),
                "Penonton"
        );

        String chatContent = "";
        String giftText = "";
        if ("WebcastChatMessage".equals(method)) {
            chatContent = firstNonEmpty(
                    event.optString("content", ""),
                    event.optString("comment", "")
            );
        } else if ("WebcastGiftMessage".equals(method)) {
            String giftName = firstNonEmpty(event.optString("giftName", ""), "gift");
            int repeatCount = Math.max(1, event.optInt("repeatCount", 1));
            giftText = rules.giftTemplate
                    .replace("{nickname}", nickname)
                    .replace("{giftName}", giftName)
                    .replace("{repeatCount}", String.valueOf(repeatCount));
        }

        NativeSideEffectPolicy.Input input = new NativeSideEffectPolicy.Input()
                .method(method)
                .rulesEnabled(rules.enabled)
                .readChat(rules.readChat)
                .readGift(rules.readGift)
                .hasContent(chatContent.length() > 0 || giftText.length() > 0)
                .ttsAvailable(mTts != null)
                .sfxConfigured(rules.giftSoundId.length() > 0)
                .soundPoolAvailable(mSoundPool != null);

        NativeSideEffectPolicy.Plan plan = NativeSideEffectPolicy.plan(input);

        if (plan.suppressed) {
            mNativeSuppressedCount++;
            boolean disabled = plan.legacyAction == NativeSideEffectPolicy.Action.SUPPRESSED_DISABLED;
            return new ExecutorOutcome(
                    NativeLiveRuntime.ExecutionOutcome.SUPPRESSED,
                    disabled ? "rules-disabled" : "not-handled-natively",
                    NativeSideEffectPolicy.EffectStatus.NOT_CONFIGURED,
                    NativeSideEffectPolicy.EffectStatus.NOT_CONFIGURED
            );
        }

        NativeSideEffectPolicy.EffectStatus ttsStatus = statusForIntent(plan.ttsIntent);
        NativeSideEffectPolicy.EffectStatus sfxStatus = statusForIntent(plan.sfxIntent);

        if (plan.wantsTts()) {
            String text = "WebcastChatMessage".equals(method)
                    ? rules.chatTemplate
                            .replace("{nickname}", nickname)
                            .replace("{content}", chatContent)
                    : giftText;
            if (text.length() == 0) {
                ttsStatus = NativeSideEffectPolicy.EffectStatus.NOT_CONFIGURED;
            } else if (speak(text, event)) {
                ttsStatus = NativeSideEffectPolicy.EffectStatus.EXECUTED;
            } else {
                ttsStatus = NativeSideEffectPolicy.EffectStatus.FAILED;
            }
        }

        if (plan.wantsSfx()) {
            try {
                boolean played = mSoundPool.playLoadedOrSynth(rules.giftSoundId, 1.0f);
                sfxStatus = played
                        ? NativeSideEffectPolicy.EffectStatus.EXECUTED
                        : NativeSideEffectPolicy.EffectStatus.FAILED;
            } catch (Exception err) {
                sfxStatus = NativeSideEffectPolicy.EffectStatus.FAILED;
                Log.w(TAG, "SFX gift native gagal: " + err.getMessage());
            }
        }

        boolean ttsExecuted = ttsStatus == NativeSideEffectPolicy.EffectStatus.EXECUTED;
        boolean sfxExecuted = sfxStatus == NativeSideEffectPolicy.EffectStatus.EXECUTED;
        boolean ttsFailed = ttsStatus == NativeSideEffectPolicy.EffectStatus.FAILED;
        boolean sfxFailed = sfxStatus == NativeSideEffectPolicy.EffectStatus.FAILED;

        if (ttsExecuted) {
            mNativeTtsExecutedCount++;
        }
        if (sfxExecuted) {
            mNativeSfxExecutedCount++;
        }

        if (ttsExecuted || sfxExecuted) {
            mNativeSideEffectCount++;
            // Kegagalan satu efek TIDAK membatalkan efek yang sudah berhasil: fallback JS
            // ditentukan status per efek, bukan status agregat event.
            return new ExecutorOutcome(
                    NativeLiveRuntime.ExecutionOutcome.EXECUTED,
                    (ttsFailed || sfxFailed) ? "native-partial" : "native-applied",
                    ttsStatus,
                    sfxStatus
            );
        }

        if (ttsFailed || sfxFailed) {
            mNativeSideEffectFailureCount++;
            if (ttsFailed) {
                mNativeTtsFailedCount++;
            }
            if (sfxFailed) {
                mNativeSfxFailedCount++;
            }
            return new ExecutorOutcome(
                    NativeLiveRuntime.ExecutionOutcome.FAILED,
                    "executor-error",
                    ttsStatus,
                    sfxStatus
            );
        }

        if (ttsStatus == NativeSideEffectPolicy.EffectStatus.UNSUPPORTED
                || sfxStatus == NativeSideEffectPolicy.EffectStatus.UNSUPPORTED) {
            mNativeFallbackCount++;
            return new ExecutorOutcome(
                    NativeLiveRuntime.ExecutionOutcome.NO_EXECUTOR,
                    "executor-unavailable",
                    ttsStatus,
                    sfxStatus
            );
        }

        // Efek tidak dikonfigurasi/dimatikan: bukan kegagalan playback.
        mNativeSuppressedCount++;
        return new ExecutorOutcome(
                NativeLiveRuntime.ExecutionOutcome.SUPPRESSED,
                "not-configured",
                ttsStatus,
                sfxStatus
        );
    }

    /** Niat RUN belum dieksekusi saat status disusun: status awalnya UNKNOWN. */
    private static NativeSideEffectPolicy.EffectStatus statusForIntent(
            NativeSideEffectPolicy.EffectIntent intent
    ) {
        switch (intent) {
            case RUN:
                return NativeSideEffectPolicy.EffectStatus.UNKNOWN;
            case UNSUPPORTED:
                return NativeSideEffectPolicy.EffectStatus.UNSUPPORTED;
            case NOT_CONFIGURED:
            default:
                return NativeSideEffectPolicy.EffectStatus.NOT_CONFIGURED;
        }
    }

    private boolean speak(@NonNull String text, @NonNull JSONObject event) {
        if (mTts == null) {
            return false;
        }
        try {
            String utteranceId = "native-live-"
                    + event.optLong("nativeSessionId", 0L)
                    + "-"
                    + event.optLong("nativeSequence", 0L);
            Rules rules = getRules();
            mTts.setVolume(rules.volume);
            return mTts.speak(
                    utteranceId,
                    text,
                    rules.rate,
                    rules.pitch,
                    rules.language,
                    rules.queue
            );
        } catch (Exception err) {
            Log.w(TAG, "TTS native gagal: " + err.getMessage());
            return false;
        }
    }

    private static String firstNonEmpty(String... candidates) {
        for (String candidate : candidates) {
            if (candidate != null && candidate.trim().length() > 0) {
                return candidate.trim();
            }
        }
        return "";
    }

    /** Diagnostik runtime untuk HUD/JS. Tidak pernah melaporkan status playback palsu. */
    @NonNull
    String runtimeStatsJson() {
        String runtime = mRuntime.statsJson();
        return runtime.substring(0, runtime.length() - 1)
                + ",\"nativeSideEffects\":" + mNativeSideEffectCount
                + ",\"nativeSideEffectFailures\":" + mNativeSideEffectFailureCount
                + ",\"nativeTtsExecuted\":" + mNativeTtsExecutedCount
                + ",\"nativeSfxExecuted\":" + mNativeSfxExecutedCount
                + ",\"nativeTtsFailed\":" + mNativeTtsFailedCount
                + ",\"nativeSfxFailed\":" + mNativeSfxFailedCount
                + ",\"nativeSuppressed\":" + mNativeSuppressedCount
                + ",\"nativeFallback\":" + mNativeFallbackCount
                + ",\"jsAckPending\":" + mRuntime.getJsAckPendingCount()
                + ",\"jsAckReceived\":" + mRuntime.getJsAckReceivedCount()
                + ",\"jsAckDuplicate\":" + mRuntime.getJsAckDuplicateCount()
                + ",\"jsAckTimeout\":" + mRuntime.getJsAckTimeoutCount()
                + ",\"jsAckStale\":" + mRuntime.getJsAckStaleCount()
                + ",\"rulesEnabled\":" + getRules().enabled
                + "}";
    }
}
