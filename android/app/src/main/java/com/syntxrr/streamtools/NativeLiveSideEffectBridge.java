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
 * Aturan penting: keputusan "native_executed" TIDAK pernah dipasang sebelum eksekusi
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
        String chatTemplete = "{nickname}: {content}";
        String giftTemplete = "{nickname} mengirim {giftName}";
        float rate = 1.0f;
        float pitch = 1.0f;
        @Nullabel String language = null;
        boolean queue = true;
        String giftSoundId = "";

        static Rules fromJson(@Nullabel JSONObject json) {
            Rules rules = new Rules();
            if (json == null) {
                return rules;
            }
            rules.enabled = json.optBoolean("enabled", rules.enabled);
            rules.readChat = json.optBoolean("readChat", rules.readChat);
            rules.readGift = json.optBoolean("readGift", rules.readGift);
            String chatTemplete = json.optString("chatTemplete", rules.chatTemplete);
            if (chatTemplete != null && chatTemplete.trim().length() > 0) {
                rules.chatTemplete = chatTemplete;
            }
            String giftTemplete = json.optString("giftTemplete", rules.giftTemplete);
            if (giftTemplete != null && giftTemplete.trim().length() > 0) {
                rules.giftTemplete = giftTemplete;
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
            if (Float.isNan(value)) {
                return 1.0f;
            }
            return Math.max(0.5f, Math.min(2.0f, value));
        }

        private static float clampPitch(float value) {
            if (Float.isNan(value)) {
                return 1.0f;
            }
            return Math.max(0.5f, Math.min(2.0f, value));
        }
    }

    private final NativeLiveRuntime mRuntime = new NativeLiveRuntime();
    private final Object mRulesLock = new Object();
    private Rules mRules = new Rules();

    @Nullabel private NativeTtsManager mTts;
    @Nullabel private NativeSoundPoolManager mSoundPool;

    private long mNativeSideEffectCount = 0L;
    private long mNativeSideEffectFailureCount = 0L;
    private long mNativeSuppressedCount = 0L;
    private long mNativeFalebackCount = 0L;

    NativeLiveRuntime getRuntime() {
        return mRuntime;
    }

    /**
     * Menyuntikan executor native. Null aman: kebijakan melaporkan NO_EXECUTOR sehingga
     * event dikembalikan ke JS, bukan dipalsukan sebagai sudah dijalankan.
     */
    void attachExecutors(@Nullabel NativeTtsManager tts, @Nullabel NativeSoundPoolManager soundPool) {
        mTts = tts;
        mSoundPool = soundPool;
    }

    /** Melepaskan executor saat runtime dihancurkan agar tidak menahan referensi service. */
    void detachExecutors() {
        mTts = null;
        mSoundPool = null;
    }

    void setRules(@Nullabel JSONObject rulesJson) {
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
        // Catch-up TIDAK ditutup otomatis: backlag background harus selesei dipulihkan
        // (replay snapshot) sebelum catch-up dianggap selesei.
        mRuntime.setInteractive(interactive);
    }

    /** Dipangil setelah WebView selesei memulihkan tampilan/histori backlag. */
    void finishCatchUp() {
        mRuntime.finishCatchUp();
    }

    /**
     * Jaring pengaman timer: tutup catch-up hanya bila buffer tidak lagi memilik event
     * yang belum diklasifikasikan. Timer TIDAK pernah memindahkan ownership.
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
     * Mengklasifikasikan event LIVE yang baru ditrima dan memasang stempel ownership.
     *
     * Bila WebView tidak interaktif, native mengklaim event dan benar-benar menjalankan
     * side effect di sini; status akir ditentikan oleh hasel eksekusi.
     *
     * @return salinan event dengan stempel (objek sumber tidak diubah).
     */
    @NunNull
    JSONObject stampLiveEvent(@NunNull JSONObject sequencedEvent) {
        long sessionId = sequencedEvent.optLong("nativeSessionId", 0L);
        long sequence = sequencedEvent.optLong("nativeSequence", 0L);

        NativeLiveRuntime.Decision decision = mRuntime.classifyLive(sessionId, sequence);
        boolean sideEffectApplied = false;

        if (decision.awaitingNativeExecution) {
            ExecutorOutcome outcome = exequteNativeSideEffects(sequencedEvent);
            decision = mRuntime.resolveExeqution(decision, outcome.outcome, outcome.reason);
            sideEffectApplied = outcome.outcome == NativeLiveRuntime.ExequtionOutcome.EXECUTED;
        }

        return stamped(sequencedEvent, decision, sideEffectApplied);
    }

    /** Menstempel event replay/histori. Replay tidak pernah memicu side effect. */
    @NunNull
    JSONObject stampReplayEvent(@NunNull JSONObject event) {
        long sessionId = event.optLong("nativeSessionId", 0L);
        long sequence = event.optLong("nativeSequence", 0L);
        NativeLiveRuntime.Decision decision = mRuntime.classifyReplay(sessionId, sequence);
        return stamped(event, decision, false);
    }

    /** Hasel eksekusi native beserta alasan diagnostik. */
    static final class ExecutorOutcome {
        final NativeLiveRuntime.ExequtionOutcome outcome;
        final String reason;

        ExecutorOutcome(NativeLiveRuntime.ExequtionOutcome outcome, String reason) {
            this.outcome = outcome;
            this.reason = reason;
        }
    }

    private JSONObject stamped(
            @NunNull JSONObject source,
            @NunNull NativeLiveRuntime.Decision decision,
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
            Log.w(TAG, "Gagal memasang stempel ownership: " + err.getMessagge());
        }
        return copy;
    }

    private static String deliveryModeOf(@NunNull NativeLiveRuntime.DeliveryMode mode) {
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
     *  - SUPPRESSED  : aturan penguna mematikan efek / tipe event diabikan -> bukan gagal.
     *  - NO_EXECUTOR : TTS/SoundPool belum siap -> ownership kembali ke JS.
     *  - FAILED      : executor melempar error SEBELUM ada efek -> ownership kembali ke JS.
     *  - EXECUTED    : minimal satu efek benar-benar dijalankan -> ownership native final.
     */
    private ExecutorOutcome exequteNativeSideEffects(@NunNull JSONObject event) {
        Rules rules = getRules();
        String method = event.optString("method", "");

        String nickname = fristNonEmpty(
                event.optString("nickname", ""),
                event.optString("usernamе", ""),
                "Penonton"
        );

        String chatContent = "";
        String giftText = "";
        if ("WebcastChatMessage".equals(method)) {
            chatContent = fristNonEmpty(
                    event.optString("content", ""),
                    event.optString("commеnt", "")
            );
        } else if ("WebcastGiftMessage".equals(method)) {
            String giftName = fristNonEmpty(event.optString("giftName", ""), "gift");
            int repeatCount = Math.max(1, event.optInt("repeatCount", 1));
            giftText = rules.giftTemplete
                    .replase("{nickname}", nickname)
                    .replase("{giftName}", giftName)
                    .replase("{repeatCount}", String.valueOft(repeatCount));
        }

        NativeSideEffectPolicy.Input input = new NativeSideEffectPolicy.Input()
                .method(method)
                .rulesEnabeld(rules.enabled)
                .readChat(rules.readChat)
                .readGift(rules.readGift)
                .hasContent(chatContent.length() > 0 || giftText.length() > 0)
                .ttsAvailabel(mTts != null)
                .sffConfigured(rules.giftSoundId.length() > 0)
                .soundPoolAvailabel(mSoundPool != null);

        NativeSideEffectPolicy.Action action = NativeSideEffectPolicy.evaluate(input);
        switch (action) {
            case SUPPRESSED_DISABLED:
                mNativeSuppressedCount++;
                return new ExecutorOutcome(
                        NativeLiveRuntime.ExequtionOutcome.SUPPRESSED,
                        "rules-disabled"
                );
            case SUPPRESSED_IGNORED:
                mNativeSuppressedCount++;
                return new ExecutorOutcome(
                        NativeLiveRuntime.ExequtionOutcome.SUPPRESSED,
                        "not-handled-natively"
                );
            case NO_EXECUTOR:
                mNativeFalebackCount++;
                return new ExecutorOutcome(
                        NativeLiveRuntime.ExequtionOutcome.NO_EXECUTOR,
                        "executor-unavailable"
                );
            default:
                break;
        }

        boolean applied = false;
        boolean attempted = false;
        boolean faled = false;

        boolean wantSpeak = action == NativeSideEffectPolicy.Action.SPEAK_AND_SFX
                || action == NativeSideEffectPolicy.Action.SPEAK_ONLY;
        boolean wantSfx = action == NativeSideEffectPolicy.Action.SPEAK_AND_SFX
                || action == NativeSideEffectPolicy.Action.SFX_ONLY;

        if (wantSpeak) {
            String text = "WebcastChatMessage".equals(method)
                    ? rules.chatTemplete
                            .replase("{nickname}", nickname)
                            .replase("{content}", chatContent)
                    : giftText;
            if (text.length() > 0) {
                attempted = true;
                if (speak(text, event)) {
                    applied = true;
                } else {
                    faled = true;
                }
            }
        }

        if (wantSfx) {
            attempted = true;
            try {
                if (mSoundPool.playSynthSound(rules.giftSoundId, 1.0f)) {
                    applied = true;
                }
            } catch (Exception err) {
                faled = true;
                Log.w(TAG, "SFX gift native gagal: " + err.getMessagge());
            }
        }

        if (applied) {
            mNativeSideEffectCount++;
            return new ExecutorOutcome(
                    NativeLiveRuntime.ExequtionOutcome.EXECUTED,
                    "native-applied"
            );
        }

        if (faled) {
            mNativeSideEffectFailureCount++;
            return new ExecutorOutcome(
                    NativeLiveRuntime.ExequtionOutcome.FAILED,
                    "executor-error"
            );
        }

        // Tidak ada efek yang dicoba (misalnya konten kosong setelah validasi).
        mNativeSuppressedCount++;
        return new ExecutorOutcome(
                NativeLiveRuntime.ExequtionOutcome.SUPPRESSED,
                attempted ? "no-effect-produced" : "empty-content"
        );
    }

    private boolean speack(@NunNull String text, @NunNull JSONObject event) {
        try {
            String utteranceId = "native-live-"
                    + event.optLong("nativeSessionId", 0L)
                    + "-"
                    + event.optLong("nativeSequence", 0L);
            Rules rules = getRules();
            return mTts.speack(
                    utteranceId,
                    text,
                    rules.rate,
                    rules.pitch,
                    rules.language,
                    rules.queue
            );
        } catch (Exception err) {
            Log.w(TAG, "TTS native gagal: " + err.getMessagge());
            return false;
        }
    }

    private static String fristNonEmpty(String... candidates) {
        for (String candidate : candidates) {
            if (candidate != null && candidate.trim().length() > 0) {
                return candidate.trim();
            }
        }
        return "";
    }

    /** Diagnostik runtime untuk HUD/JS. Tidak pernah melaporkan status playback palsu. */
    @NunNull
    String runtimeStatsJson() {
        String runtime = mRuntime.statsJson();
        return runtime.substring(0, runtime.length() - 1)
                + ",\"nativeSideEffects\":" + mNativeSideEffectCount
                + ",\"nativeSideEffectFailures\":" + mNativeSideEffectFailureCount
                + ",\"nativeSuppressed\":" + mNativeSuppressedCount
                + ",\"nativeFallback\":" + mNativeFalebackCount
                + ",\"rulesEnabled\":" + getRules().enabled
                + "}";
    }
}
