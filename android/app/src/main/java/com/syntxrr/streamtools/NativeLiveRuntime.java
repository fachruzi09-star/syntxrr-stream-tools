package com.syntxrr.streamtools;

import java.util.LinkedHashMap;
import java.util.Map;

/**
 * NativeLiveRuntime
 *
 * OWNER TUNGGAL keputusan "siapa yang menjalankan side effect" untuk setiap event LIVE.
 *
 * Latar belakang masalah yang diselesaikan:
 *  1. Seluruh side effect (TTS, SFX, aksi Studio) sebelumnya dieksekusi di JavaScript WebView.
 *     Ketika aplikasi di-minimize, Android membekukan/throttle renderer WebView sehingga
 *     event tetap diterima native tetapi tidak ada consumer yang menjalankannya.
 *  2. Event yang ter-buffer selama WebView beku dikirim ulang sebagai event LIVE saat resume,
 *     sehingga TTS membacakan seluruh chat lama dari awal.
 *
 * Prinsip desain:
 *  - Setiap event punya satu owner side effect, ditentukan saat event DITERIMA (bukan saat
 *    dikirim ke JS). Jika WebView tidak interaktif, native yang memiliki event tersebut.
 *  - Keputusan bersifat idempoten per (sessionId, sequence): satu event tidak pernah memicu
 *    side effect dua kali, termasuk saat transisi background <-> foreground.
 *  - Replay SELALU display-only: tidak pernah mengklaim side effect.
 *  - Session generation mencegah event dari sesi lama memicu aksi apa pun.
 *
 * Kelas ini sengaja bebas dependensi Android (hanya java.util) agar logika lifecycle,
 * ownership dan replay isolation dapat diuji deterministik tanpa emulator.
 */
final class NativeLiveRuntime {

    /** Mode pengiriman event ke konsumen JS. */
    enum DeliveryMode {
        /** Event baru saat WebView interaktif: JS boleh menjalankan side effect. */
        LIVE_JS,
        /** WebView tidak interaktif: side effect sudah dijalankan native, JS hanya menampilkan. */
        NATIVE_EXECUTED,
        /** Histori/replay: hanya untuk tampilan dan histori, tidak boleh memicu side effect. */
        REPLAY_ONLY
    }

    /** Kapasitas ledger idempotensi (bounded, in-memory). */
    static final int LEDGER_CAPACITY = 1024;

    /** Hasil klasifikasi satu event. */
    static final class Decision {
        final DeliveryMode mode;
        final long sessionGeneration;
        final long sequence;
        final boolean sideEffectsAllowedInJs;
        final String reason;

        Decision(
                DeliveryMode mode,
                long sessionGeneration,
                long sequence,
                boolean sideEffectsAllowedInJs,
                String reason
        ) {
            this.mode = mode;
            this.sessionGeneration = sessionGeneration;
            this.sequence = sequence;
            this.sideEffectsAllowedInJs = sideEffectsAllowedInJs;
            this.reason = reason;
        }

        boolean isDisplayOnly() {
            return !sideEffectsAllowedInJs;
        }

        @Override
        public String toString() {
            return "Decision{mode=" + mode
                    + ", generation=" + sessionGeneration
                    + ", sequence=" + sequence
                    + ", sideEffectsAllowedInJs=" + sideEffectsAllowedInJs
                    + ", reason='" + reason + "'}";
        }
    }

    private final Object mLock = new Object();
    /** Ledger idempotensi: kunci "sessionId:sequence" -> true setelah diklaim/diklasifikasi. */
    private final LinkedHashMap<String, Boolean> mClaimed = new LinkedHashMap<String, Boolean>(64, 0.75f, false) {
        @Override
        protected boolean removeEldestEntry(Map.Entry<String, Boolean> eldest) {
            return size() > LEDGER_CAPACITY;
        }
    };

    private long mSessionGeneration = 1L;
    /** Session id milik NativeTikTokEventBuffer yang sedang diikuti (0 = belum diketahui). */
    private long mSessionId = 0L;
    private boolean mInteractive = false;
    /**
     * True bila runtime pernah benar-benar melewati satu episode background.
     * Catch-up hanya relevan setelah episode itu; resume pertama saat startup tidak
     * boleh membuat event LIVE baru dianggap backlog.
     */
    private boolean mBackgroundEpisode = false;
    /**
     * True setelah transisi background -> foreground sampai backlog background selesai
     * diklasifikasikan. Event backlog tidak boleh memicu side effect JS.
     */
    private boolean mCatchUpPending = false;

    private long mNativeExecutedCount = 0L;
    private long mReplayOnlyCount = 0L;
    private long mLiveJsCount = 0L;

    NativeLiveRuntime() {
    }

    /** Memulai sesi runtime baru: menaikkan generation dan membersihkan ledger. */
    long beginSession() {
        return beginSession(0L);
    }

    /** Memulai sesi runtime baru untuk session id buffer tertentu. */
    long beginSession(long sessionId) {
        synchronized (mLock) {
            mSessionGeneration++;
            if (sessionId > 0L) {
                mSessionId = sessionId;
            }
            mClaimed.clear();
            mCatchUpPending = false;
            mBackgroundEpisode = false;
            mNativeExecutedCount = 0L;
            mReplayOnlyCount = 0L;
            mLiveJsCount = 0L;
            return mSessionGeneration;
        }
    }

    long getSessionGeneration() {
        synchronized (mLock) {
            return mSessionGeneration;
        }
    }

    long getSessionId() {
        synchronized (mLock) {
            return mSessionId;
        }
    }

    boolean isInteractive() {
        synchronized (mLock) {
            return mInteractive;
        }
    }

    boolean isCatchUpPending() {
        synchronized (mLock) {
            return mCatchUpPending;
        }
    }

    /**
     * Menandai apakah WebView sedang interaktif (Activity resumed).
     * Transisi background -> foreground menyalakan catch-up: event yang terekam saat
     * background sudah dijalankan native dan hanya boleh ditampilkan oleh JS.
     */
    void setInteractive(boolean interactive) {
        synchronized (mLock) {
            if (mInteractive == interactive) {
                return;
            }
            mInteractive = interactive;
            if (!interactive) {
                // Episode background nyata dimulai: event berikutnya milik native.
                mBackgroundEpisode = true;
            } else if (mBackgroundEpisode) {
                mBackgroundEpisode = false;
                mCatchUpPending = true;
            }
        }
    }

    /**
     * Menandai backlog catch-up sudah selesai diklasifikasikan, sehingga event LIVE
     * berikutnya kembali boleh dijalankan oleh JS.
     */
    void finishCatchUp() {
        synchronized (mLock) {
            mCatchUpPending = false;
        }
    }

    /**
     * Klasifikasi event LIVE yang baru diterima dari transport.
     * Keputusan diambil tepat sekali per (sessionId, sequence).
     */
    Decision classifyLive(long sessionId, long sequence) {
        synchronized (mLock) {
            if (sequence <= 0L) {
                return record(new Decision(
                        DeliveryMode.REPLAY_ONLY,
                        mSessionGeneration,
                        sequence,
                        false,
                        "invalid-sequence"
                ));
            }
            // Sesi native (bukan generation) yang menentukan kesegaran event.
            if (mSessionId == 0L) {
                mSessionId = sessionId;
            } else if (sessionId < mSessionId) {
                return record(new Decision(
                        DeliveryMode.REPLAY_ONLY,
                        mSessionGeneration,
                        sequence,
                        false,
                        "stale-session"
                ));
            } else if (sessionId > mSessionId) {
                // Reconnect: sesi baru dimulai, ledger lama tidak relevan.
                mSessionGeneration++;
                mSessionId = sessionId;
                mClaimed.clear();
            }

            String key = key(sessionId, sequence);
            if (mClaimed.containsKey(key)) {
                return record(new Decision(
                        DeliveryMode.REPLAY_ONLY,
                        mSessionGeneration,
                        sequence,
                        false,
                        "duplicate"
                ));
            }

            if (!mInteractive) {
                // Native memiliki event ini: side effect dijalankan sekarang, sekali.
                mClaimed.put(key, Boolean.TRUE);
                mNativeExecutedCount++;
                return record(new Decision(
                        DeliveryMode.NATIVE_EXECUTED,
                        mSessionGeneration,
                        sequence,
                        false,
                        "webview-not-interactive"
                ));
            }

            if (mCatchUpPending) {
                // Backlog yang terekam saat background: sudah dijalankan native, jangan ulangi.
                mClaimed.put(key, Boolean.TRUE);
                mReplayOnlyCount++;
                return record(new Decision(
                        DeliveryMode.REPLAY_ONLY,
                        mSessionGeneration,
                        sequence,
                        false,
                        "background-backlog"
                ));
            }

            mClaimed.put(key, Boolean.TRUE);
            mLiveJsCount++;
            return record(new Decision(
                    DeliveryMode.LIVE_JS,
                    mSessionGeneration,
                    sequence,
                    true,
                    "live-foreground"
            ));
        }
    }

    /**
     * Klasifikasi event replay/histori. SELALU display-only dan tidak pernah
     * mengklaim side effect, sehingga replay tidak dapat memicu TTS/SFX/aksi Studio.
     */
    Decision classifyReplay(long sessionId, long sequence) {
        synchronized (mLock) {
            mReplayOnlyCount++;
            return record(new Decision(
                    DeliveryMode.REPLAY_ONLY,
                    mSessionGeneration,
                    sequence,
                    false,
                    (mSessionId != 0L && sessionId < mSessionId)
                            ? "replay-stale-session"
                            : "replay-display-only"
            ));
        }
    }

    /** True jika event ini sudah memiliki owner side effect. */
    boolean isClaimed(long sessionId, long sequence) {
        synchronized (mLock) {
            return mClaimed.containsKey(key(sessionId, sequence));
        }
    }

    /** Statistik diagnostik (bukan status playback palsu, murni penghitung internal). */
    String statsJson() {
        synchronized (mLock) {
            return "{\"generation\":" + mSessionGeneration
                    + ",\"sessionId\":" + mSessionId
                    + ",\"interactive\":" + mInteractive
                    + ",\"catchUpPending\":" + mCatchUpPending
                    + ",\"nativeExecuted\":" + mNativeExecutedCount
                    + ",\"replayOnly\":" + mReplayOnlyCount
                    + ",\"liveJs\":" + mLiveJsCount
                    + ",\"ledgerSize\":" + mClaimed.size() + "}";
        }
    }

    private Decision record(Decision decision) {
        return decision;
    }

    private static String key(long sessionId, long sequence) {
        return sessionId + ":" + sequence;
    }
}
