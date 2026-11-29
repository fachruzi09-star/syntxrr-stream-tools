package com.syntxrr.streamtools;

import android.content.Context;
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
 * Kontrak stempel pada payload event:
 *  - nativeDeliveryMode      : "live" | "native_executed" | "replay"
 *  - nativeSideEffectApplied : true bila native sudah menjalankan side effect event ini
 *  - nativeRuntimeGeneration : generation runtime saat event diklasifikasikan
 *
 * Keputusan ownership sendiri TIDAK diambil di sini; seluruh logika lifecycle, dedup,
 * stale-session dan replay isolation berada di NativeLiveRuntime (pure Java, teruji).
 */
final class NativeLiveSideEffectBridge {

    private static final String TAG = "SyntxrrLiveRuntime";

    static final String FIELD_DELIVERY_MODE = "nativeDeliveryMode";
    static final String FIELD_SIDE_EFFECT_APPLIED = "nativeSideEffectApplied";
    static final String FIELD_RUNTIME_GENERATION = "nativeRuntimeGeneration";

    static final String MODE_LIVE = "live";
    static final String MODE_NATIVE_EXECUTED = "native_executed";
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

    NativeLiveRuntime getRuntime() {
        return mRuntime;
    }

    /** Menyuntikkan executor native. Null aman: side effect dilewati, stempel tetap dipasang. */
    void attachExecutors(@Nullable NativeTtsManager tts, @Nullable NativeSoundPoolManager soundPool) {
        mTts = tts;
        mSoundPool = soundPool;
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
        // Catch-up TIDAK ditutup otomatis: backlog background harus selesai dipulihkan
        // (replay snapshot) sebelum event LIVE baru kembali dijalankan JS.
        mRuntime.setInteractive(interactive);
    }

    /** Dipanggil setelah WebView selesai memulihkan tampilan/histori backlog. */
    void finishCatchUp() {
        mRuntime.finishCatchUp();
    }

    long beginSession(long sessionId) {
        return mRuntime.beginSession(sessionId);
    }

    long getSessionGeneration() {
        return mRuntime.getSessionGeneration();
    }

    boolean isCatchUpPending() {
        return mRuntime.isCatchUpPending();
    }

    /**
     * Mengklasifikasikan event LIVE yang baru diterima dan memasang stempel ownership.
     * Bila WebView tidak interaktif, side effect dijalankan native TEPAT SEKALI di sini.
     *
     * @return salinan event dengan stempel (objek sumber tidak diubah).
     */
    @NonNull
    JSONObject stampLiveEvent(@NonNull JSONObject sequencedEvent) {
        long sessionId = sequencedEvent.optLong("nativeSessionId", 0L);
        long sequence = sequencedEvent.optLong("nativeSequence", 0L);

        NativeLiveRuntime.Decision decision = mRuntime.classifyLive(sessionId, sequence);
        boolean sideEffectApplied = false;

        if (decision.mode == NativeLiveRuntime.DeliveryMode.NATIVE_EXECUTED) {
            sideEffectApplied = executeNativeSideEffects(sequencedEvent);
        }

        return stamped(sequencedEvent, decision, sideEffectApplied);
    }

    /**
     * Menstempel event replay/histori. Replay tidak pernah memicu side effect.
     */
    @NonNull
    JSONObject stampReplayEvent(@NonNull JSONObject event) {
        long sessionId = event.optLong("nativeSessionId", 0L);
        long sequence = event.optLong("nativeSequence", 0L);
        NativeLiveRuntime.Decision decision = mRuntime.classifyReplay(sessionId, sequence);
        return stamped(event, decision, false);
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
        } catch (Exception err) {
            Log.w(TAG, "Gagal memasang stempel ownership: " + err.getMessage());
        }
        return copy;
    }

    private static String deliveryModeOf(@NonNull NativeLiveRuntime.DeliveryMode mode) {
        switch (mode) {
            case NATIVE_EXECUTED:
                return MODE_NATIVE_EXECUTED;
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
     * @return true bila setidaknya satu side effect berhasil dijalankan.
     */
    private boolean executeNativeSideEffects(@NonNull JSONObject event) {
        Rules rules = getRules();
        if (!rules.enabled) {
            return false;
        }

        String method = event.optString("method", "");
        boolean applied = false;

        if ("WebcastChatMessage".equals(method) && rules.readChat) {
            String nickname = firstNonEmpty(
                    event.optString("nickname", ""),
                    event.optString("username", ""),
                    "Penonton"
            );
            String content = firstNonEmpty(
                    event.optString("content", ""),
                    event.optString("comment", "")
            );
            if (content.length() > 0) {
                String text = rules.chatTemplate
                        .replace("{nickname}", nickname)
                        .replace("{content}", content);
                applied = speak(text, event) || applied;
            }
        } else if ("WebcastGiftMessage".equals(method) && rules.readGift) {
            String nickname = firstNonEmpty(
                    event.optString("nickname", ""),
                    event.optString("username", ""),
                    "Penonton"
            );
            String giftName = firstNonEmpty(event.optString("giftName", ""), "gift");
            int repeatCount = Math.max(1, event.optInt("repeatCount", 1));
            String text = rules.giftTemplate
                    .replace("{nickname}", nickname)
                    .replace("{giftName}", giftName)
                    .replace("{repeatCount}", String.valueOf(repeatCount));
            applied = speak(text, event) || applied;

            if (rules.giftSoundId.length() > 0 && mSoundPool != null) {
                try {
                    applied = mSoundPool.playSynthSound(rules.giftSoundId, 1.0f) || applied;
                } catch (Exception err) {
                    mNativeSideEffectFailureCount++;
                    Log.w(TAG, "SFX gift native gagal: " + err.getMessage());
                }
            }
        }

        if (applied) {
            mNativeSideEffectCount++;
        }
        return applied;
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
            mNativeSideEffectFailureCount++;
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
                + ",\"rulesEnabled\":" + getRules().enabled
                + "}";
    }
}
