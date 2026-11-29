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
        @Nullable String language = null;
        boolean queue = true;
        String giftSoundId = "";

        static Rules fromJson(@Nullable JSONObject json) {
            Rules rules = new Rules();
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
    }

    private final NativeLiveRuntime mRuntime = new NativeLiveRuntime();
    private final Object mRulesLock = new Object();
    private Rules mRules = new Rules();

    @Nullable private NativeTtsManager mTts;
    @Nullable private NativeSoundPoolManager mSoundPool;

    private long mNativeSideEffectCount = 0L;
    private long mNativeSideEffectFailureCount = 0L;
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
        Rules next = Rules.fromJson(rulesJson);
        synchronized (mRulesLock) {
            mRules = next;
        }
    }

    Rules getRules() {
        synchronized (mRulesLock) {
            return mRules;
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

        if (decision.awaitingNativeExecution) {
            ExecutorOutcome outcome = executeNativeSideEffects(sequencedEvent);
            decision = mRuntime.resolveExecution(decision, outcome.outcome, outcome.reason);
            sideEffectApplied = outcome.outcome == NativeLiveRuntime.ExecutionOutcome.EXECUTED;
        }

        return stamped(sequencedEvent, decision, sideEffectApplied);
    }

    /** Menstempel event replay/histori. Replay tidak pernah memicu side effect. */
    @NonNull
    JSONObject stampReplayEvent(@NonNull JSONObject event) {
        long sessionId = event.optLong("nativeSessionId", 0L);
        long sequence = event.optLong("nativeSequence", 0L);
        NativeLiveRuntime.Decision decision = mRuntime.classifyReplay(sessionId, sequence);
        return stamped(event, decision, false);
    }

    /** Hasil eksekusi native beserta alasan diagnostik. */
    static final class ExecutorOutcome {
        final NativeLiveRuntime.ExecutionOutcome outcome;
        final String reason;

        ExecutorOutcome(NativeLiveRuntime.ExecutionOutcome outcome, String reason) {
            this.outcome = outcome;
            this.reason = reason;
        }
    }

    private JSONObject stamped(
            @NonNull JSONObject source,
            @NonNull NativeLiveRuntime.Decision decision,
            boolean sideEffectApplied
    ) {
        JSONObject copy;
        try {
            copy = new JSONObject(source.toString());
        } catch (Exception err) {
            copy = new JSONObject();
            copy.put("method", source.optString("method", ""));
        }
        try {
            copy.put(FIELD_DELIVERY_MODE, deliveryModeOf(decision.mode));
            copy.put(FIELD_SIDE_EFFECT_APPLIED, sideEffectApplied);
            copy.put(FIELD_RUNTIME_GENERATION, decision.sessionGeneration);
            copy.put(FIELD_OWNERSHIP_REASON, decision.reason);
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

        NativeSideEffectPolicy.Action action = NativeSideEffectPolicy.evaluate(input);
        switch (action) {
            case SUPPRESSED_DISABLED:
                mNativeSuppressedCount++;
                return new ExecutorOutcome(
                        NativeLiveRuntime.ExecutionOutcome.SUPPRESSED,
                        "rules-disabled"
                );
            case SUPPRESSED_IGNORED:
                mNativeSuppressedCount++;
                return new ExecutorOutcome(
                        NativeLiveRuntime.ExecutionOutcome.SUPPRESSED,
                        "not-handled-natively"
                );
            case NO_EXECUTOR:
                mNativeFallbackCount++;
                return new ExecutorOutcome(
                        NativeLiveRuntime.ExecutionOutcome.NO_EXECUTOR,
                        "executor-unavailable"
                );
            default:
                break;
        }

        boolean applied = false;
        boolean attempted = false;
        boolean failed = false;

        boolean wantSpeak = action == NativeSideEffectPolicy.Action.SPEAK_AND_SFX
                || action == NativeSideEffectPolicy.Action.SPEAK_ONLY;
        boolean wantSfx = action == NativeSideEffectPolicy.Action.SPEAK_AND_SFX
                || action == NativeSideEffectPolicy.Action.SFX_ONLY;

        if (wantSpeak) {
            String text = "WebcastChatMessage".equals(method)
                    ? rules.chatTemplate
                            .replace("{nickname}", nickname)
                            .replace("{content}", chatContent)
                    : giftText;
            if (text.length() > 0) {
                attempted = true;
                if (speak(text, event)) {
                    applied = true;
                } else {
                    failed = true;
                }
            }
        }

        if (wantSfx && mSoundPool != null) {
            attempted = true;
            try {
                if (mSoundPool.playSynthSound(rules.giftSoundId, 1.0f)) {
                    applied = true;
                }
            } catch (Exception err) {
                failed = true;
                Log.w(TAG, "SFX gift native gagal: " + err.getMessage());
            }
        }

        if (applied) {
            mNativeSideEffectCount++;
            return new ExecutorOutcome(
                    NativeLiveRuntime.ExecutionOutcome.EXECUTED,
                    "native-applied"
            );
        }

        if (failed) {
            mNativeSideEffectFailureCount++;
            return new ExecutorOutcome(
                    NativeLiveRuntime.ExecutionOutcome.FAILED,
                    "executor-error"
            );
        }

        // Tidak ada efek yang berhasil diproduksi (misalnya konten kosong).
        mNativeSuppressedCount++;
        return new ExecutorOutcome(
                NativeLiveRuntime.ExecutionOutcome.SUPPRESSED,
                attempted ? "no-effect-produced" : "empty-content"
        );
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
                + ",\"nativeSuppressed\":" + mNativeSuppressedCount
                + ",\"nativeFallback\":" + mNativeFallbackCount
                + ",\"rulesEnabled\":" + getRules().enabled
                + "}";
    }
}
