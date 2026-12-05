package com.syntxrr.streamtools;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * NativeLiveRuntime
 *
 * OWNER TUNGGAL keputusan "siapa yang menjalankan side effect" untuk setiap event LIVE.
 *
 * Prinsip desain (revisi 25):
 *  - Ownership ditentukan oleh SUMBER event, bukan oleh jendela waktu:
 *      * event yang baru diterima dari transport = LIVE,
 *      * event yang dikirim ulang dari buffer = REPLAY (display-only),
 *      * event yang sudah diklaim sebelumnya = duplikat (display-only).
 *    Jendela catch-up 4 detik TIDAK pernah memindahkan ownership; ia hanya menandai
 *    bahwa pemulihan tampilan belum dikonfirmasi.
 *  - Sesi runtime hanya dimulai ulang secara EKSPLISIT saat koneksi LIVE baru dimulai
 *    atau saat transport melaporkan session id yang lebih baru. Resume Activity tidak
 *    pernah menaikkan generation dan tidak pernah membersihkan ledger dedup.
 *  - Keputusan klaim terjadi TEPAT SEKALI per (sessionId, sequence). Eksekusi native
 *    dilaporkan kembali lewat {@link #resolveExecution} sehingga status akhir tidak
 *    pernah mengklaim "native_executed" bila tidak ada efek yang benar-benar berjalan.
 *  - Fallback JS dibagi dua status yang berbeda secara sengaja:
 *      * JS_OWED  : JS berutang efek, tetapi pengiriman ke WebView BELUM terbukti.
 *                   Event yang sama masih boleh dikirim ulang (tidak boleh hilang)
 *                   karena JS terbukti belum menerimanya.
 *      * JS_OWNED : JS sudah mengirim ACK eksplisit yang cocok session+sequence
 *                   ({@link #confirmJsAck}). Hanya ACK ini yang boleh menutup utang.
 *                   Pengiriman ulang menjadi display-only sehingga TTS/SFX tidak
 *                   pernah dijalankan dua kali.
 *    Tanpa pemisahan ini, kegagalan emit ke WebView menghapus event secara diam-diam.
 *  - Replay selalu display-only dan tidak pernah mengklaim side effect.
 *
 * Kelas ini bebas dependensi Android (hanya java.util) agar lifecycle, ownership,
 * replay isolation dan kegagalan eksekusi dapat diuji deterministik tanpa emulator.
 */
final class NativeLiveRuntime {

    /** Mode pengiriman event ke konsumen JS. */
    enum DeliveryMode {
        /** Event baru saat WebView interaktif: JS boleh menjalankan side effect. */
        LIVE_JS,
        /** Native sudah menjalankan side effect: JS hanya menampilkan. */
        NATIVE_EXECUTED,
        /** Native sengaja tidak menjalankan side effect (aturan pengguna / tipe diabaikan). */
        NATIVE_SUPPRESSED,
        /** Native gagal / executor tidak tersedia: JS memegang kewajiban menjalankannya. */
        NATIVE_FALLBACK_JS,
        /** Histori/replay: hanya untuk tampilan dan histori, tidak boleh memicu side effect. */
        REPLAY_ONLY
    }

    /** Hasil nyata eksekusi side effect native. */
    enum ExecutionOutcome {
        /** Minimal satu efek benar-benar dijalankan. */
        EXECUTED,
        /** Sengaja tidak dijalankan karena aturan pengguna atau tipe event diabaikan. */
        SUPPRESSED,
        /** Tidak ada executor (TTS/SoundPool belum siap). */
        NO_EXECUTOR,
        /** Executor tersedia tetapi melempar error. */
        FAILED
    }

    /** Status ledger per event. */
    private enum ClaimState {
        PENDING_NATIVE,
        NATIVE_EXECUTED,
        NATIVE_SUPPRESSED,
        /**
         * JS memegang kewajiban side effect (native gagal/tidak tersedia) tetapi
         * pengiriman ke WebView belum dikonfirmasi. Event masih boleh dikirim ulang.
         */
        JS_OWED,
        /** JS sudah mengonfirmasi penerimaan event ini: efek tidak boleh diulang. */
        JS_OWNED
    }

    /** Kapasitas ledger idempotensi (bounded, in-memory). */
    static final int LEDGER_CAPACITY = 1024;

    /** Kapasitas antrean ACK yang menunggu konfirmasi JS (bounded). */
    static final int JS_ACK_PENDING_CAPACITY = 512;

    /**
     * Batas waktu ACK eksplisit dari JS. Event yang sudah dikirim ke WebView tetapi belum
     * di-ACK sampai batas ini tetap JS_OWED dan layak dikirim ulang (retry terbatas).
     */
    static final long JS_ACK_TIMEOUT_MS = 3000L;

    /** Hasil klasifikasi satu event. */
    static final class Decision {
        final DeliveryMode mode;
        final long sessionGeneration;
        final long sequence;
        final boolean sideEffectsAllowedInJs;
        final String reason;
        /**
         * True bila event menunggu laporan eksekusi native. Selama true, keputusan
         * belum final dan {@link #resolveExecution} wajib dipanggil.
         */
        final boolean awaitingNativeExecution;
        /**
         * Sesi yang mengklaim event ini. Dipakai {@link #resolveExecution} agar laporan
         * eksekusi selalu mengenai klaim milik sesi yang sama, bukan sesi yang kebetulan
         * sedang aktif ketika laporan datang.
         */
        long sessionId;

        Decision(
                DeliveryMode mode,
                long sessionGeneration,
                long sequence,
                boolean sideEffectsAllowedInJs,
                String reason
        ) {
            this(mode, sessionGeneration, sequence, sideEffectsAllowedInJs, reason, false);
        }

        Decision(
                DeliveryMode mode,
                long sessionGeneration,
                long sequence,
                boolean sideEffectsAllowedInJs,
                String reason,
                boolean awaitingNativeExecution
        ) {
            this.mode = mode;
            this.sessionGeneration = sessionGeneration;
            this.sequence = sequence;
            this.sideEffectsAllowedInJs = sideEffectsAllowedInJs;
            this.reason = reason;
            this.awaitingNativeExecution = awaitingNativeExecution;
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
                    + ", awaitingNativeExecution=" + awaitingNativeExecution
                    + ", reason='" + reason + "'}";
        }
    }

    private final Object mLock = new Object();
    /** Ledger idempotensi: kunci "sessionId:sequence" -> status kepemilikan. */
    private final LinkedHashMap<String, ClaimState> mClaimed =
            new LinkedHashMap<String, ClaimState>(64, 0.75f, false) {
                @Override
                protected boolean removeEldestEntry(Map.Entry<String, ClaimState> eldest) {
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
     * True setelah transisi background -> foreground sampai JS mengonfirmasi bahwa
     * tampilan/histori backlog sudah dipulihkan. Ini penanda diagnostik dan gerbang
     * pemulihan, BUKAN pemindah ownership: event baru tetap LIVE.
     */
    private boolean mCatchUpPending = false;
    /** Sequence tertinggi yang pernah diklasifikasikan pada sesi berjalan. */
    private long mLastClassifiedSequence = 0L;
    /**
     * Sequence tertinggi yang sudah DISERAHKAN ke konsumen tampilan (live maupun replay).
     * Berbeda dari mLastClassifiedSequence: replay tidak pernah menaikkan klasifikasi,
     * sehingga pemulihan berbasis replay tidak akan pernah dianggap selesai bila hanya
     * memakai klasifikasi. Dipakai sebagai bukti backlog benar-benar terkirim.
     */
    private long mDeliveredThrough = 0L;

    private long mNativeExecutedCount = 0L;
    private long mReplayOnlyCount = 0L;
    private long mLiveJsCount = 0L;
    private long mSuppressedCount = 0L;
    /**
     * Event JS_OWED yang sudah dikirim ke WebView dan sedang menunggu ACK eksplisit.
     * key "sessionId:sequence" -> waktu dispatch (ms). Bounded agar tidak tumbuh liar.
     */
    private final LinkedHashMap<String, Long> mJsAckPending =
            new LinkedHashMap<String, Long>(64, 0.75f, false) {
                @Override
                protected boolean removeEldestEntry(Map.Entry<String, Long> eldest) {
                    return size() > JS_ACK_PENDING_CAPACITY;
                }
            };

    private long mJsFallbackCount = 0L;
    private long mJsFallbackDeliveredCount = 0L;
    private long mJsAckReceivedCount = 0L;
    private long mJsAckDuplicateCount = 0L;
    private long mJsAckTimeoutCount = 0L;
    private long mJsAckStaleCount = 0L;
    private long mJsAckIgnoredCount = 0L;
    private long mJsFallbackDeliveryFailedCount = 0L;
    private long mJsFallbackRetryCount = 0L;
    private long mStaleCount = 0L;
    private long mDuplicateCount = 0L;
    private long mCmdReceivedNativeCount = 0L;
    private long mCmdQueuedInNativeBatchCount = 0L;
    private long mCmdDispatchedToJsCount = 0L;
    private long mCmdBufferedNativeOnlyCount = 0L;
    private long mCmdDispatchFailedCount = 0L;
    private long mCmdProcessedByNativeCount = 0L;
    private long mLastCmdDispatchSessionId = 0L;
    private long mLastCmdDispatchSequence = 0L;
    private String mLastCmdDispatchStage = "none";
    private String mLastCmdDispatchReason = "";

    NativeLiveRuntime() {
    }

    /** Memulai sesi runtime baru: menaikkan generation dan membersihkan ledger. */
    long beginSession() {
        return beginSession(0L);
    }

    /**
     * Memulai sesi runtime baru untuk session id buffer tertentu.
     * HANYA dipanggil saat koneksi LIVE baru benar-benar dimulai (connect/disconnect),
     * atau saat transport melaporkan session id yang lebih baru.
     */
    long beginSession(long sessionId) {
        synchronized (mLock) {
            mSessionGeneration++;
            if (sessionId > 0L) {
                mSessionId = sessionId;
            }
            mClaimed.clear();
            mJsAckPending.clear();
            mCatchUpPending = false;
            mBackgroundEpisode = false;
            mLastClassifiedSequence = 0L;
            mDeliveredThrough = 0L;
            mNativeExecutedCount = 0L;
            mReplayOnlyCount = 0L;
            mLiveJsCount = 0L;
            mSuppressedCount = 0L;
            mJsFallbackCount = 0L;
            mJsFallbackDeliveredCount = 0L;
            mJsFallbackDeliveryFailedCount = 0L;
            mJsFallbackRetryCount = 0L;
            mJsAckReceivedCount = 0L;
            mJsAckDuplicateCount = 0L;
            mJsAckTimeoutCount = 0L;
            mJsAckStaleCount = 0L;
            mJsAckIgnoredCount = 0L;
            mStaleCount = 0L;
            mDuplicateCount = 0L;
            mCmdReceivedNativeCount = 0L;
            mCmdQueuedInNativeBatchCount = 0L;
            mCmdDispatchedToJsCount = 0L;
            mCmdBufferedNativeOnlyCount = 0L;
            mCmdDispatchFailedCount = 0L;
            mCmdProcessedByNativeCount = 0L;
            mLastCmdDispatchSessionId = 0L;
            mLastCmdDispatchSequence = 0L;
            mLastCmdDispatchStage = "none";
            mLastCmdDispatchReason = "";
            return mSessionGeneration;
        }
    }

    /**
     * Mengadopsi session id buffer tanpa memulai sesi baru.
     * Dipakai saat konfigurasi disegarkan atau runtime dipasang ulang: generation dan
     * ledger dedup dipertahankan sehingga tidak ada event yang diulang.
     */
    void adoptSession(long sessionId) {
        synchronized (mLock) {
            if (sessionId > 0L && (mSessionId == 0L || sessionId > mSessionId)) {
                mSessionId = sessionId;
            }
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

    long getLastClassifiedSequence() {
        synchronized (mLock) {
            return mLastClassifiedSequence;
        }
    }

    /** Sequence tertinggi yang sudah diserahkan ke konsumen tampilan. */
    long getDeliveredThrough() {
        synchronized (mLock) {
            return mDeliveredThrough;
        }
    }

    /**
     * Menandai apakah WebView sedang interaktif (Activity resumed).
     * Transisi background -> foreground menyalakan penanda catch-up, tetapi TIDAK
     * mengubah ownership event mana pun.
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
     * Menandai backlog catch-up sudah selesai diklasifikasikan (konfirmasi JS).
     */
    void finishCatchUp() {
        synchronized (mLock) {
            mCatchUpPending = false;
        }
    }

    /**
     * Menutup catch-up HANYA bila seluruh backlog sudah benar-benar diserahkan ke
     * konsumen tampilan (live atau replay). Dipakai jaring pengaman timer: timer tidak
     * boleh memindahkan ownership selagi backlog masih dipulihkan.
     *
     * Syarat memakai mDeliveredThrough, bukan mLastClassifiedSequence: replay tidak
     * menaikkan klasifikasi, sehingga pemulihan lewat replay akan selalu terlihat
     * "belum selesai" bila hanya klasifikasi yang diperiksa.
     *
     * @param latestBufferedSequence sequence terakhir di buffer native.
     * @return true bila catch-up ditutup.
     */
    boolean finishCatchUpIfBacklogDrained(long latestBufferedSequence) {
        synchronized (mLock) {
            if (!mCatchUpPending) {
                return false;
            }
            if (latestBufferedSequence <= 0L) {
                return false;
            }
            if (latestBufferedSequence > mDeliveredThrough) {
                // Masih ada event yang belum diserahkan ke konsumen: jangan tutup.
                return false;
            }
            mCatchUpPending = false;
            return true;
        }
    }

    /**
     * Klasifikasi event LIVE yang baru diterima dari transport.
     * Keputusan diambil tepat sekali per (sessionId, sequence).
     *
     * Ownership ditentukan oleh sumber (penerimaan baru), bukan oleh jendela catch-up:
     * event baru saat WebView interaktif selalu LIVE_JS walaupun backlog belum selesai,
     * sehingga tidak ada event LIVE yang hilang setelah resume.
     */
    Decision classifyLive(long sessionId, long sequence) {
        synchronized (mLock) {
            if (sequence <= 0L) {
                return new Decision(
                        DeliveryMode.REPLAY_ONLY,
                        mSessionGeneration,
                        sequence,
                        false,
                        "invalid-sequence"
                );
            }
            // Sesi native (bukan generation) yang menentukan kesegaran event.
            if (mSessionId == 0L) {
                mSessionId = sessionId;
            } else if (sessionId < mSessionId) {
                mStaleCount++;
                return new Decision(
                        DeliveryMode.REPLAY_ONLY,
                        mSessionGeneration,
                        sequence,
                        false,
                        "stale-session"
                );
            } else if (sessionId > mSessionId) {
                // Sesi LIVE baru: ledger lama dan ACK yang masih menunggu tidak relevan.
                // ACK dari sesi lama tidak boleh menutup utang sesi baru (lihat confirmJsAck).
                mSessionGeneration++;
                mSessionId = sessionId;
                mClaimed.clear();
                mJsAckPending.clear();
                mCatchUpPending = false;
                mLastClassifiedSequence = 0L;
            }

            if (sequence > mLastClassifiedSequence) {
                mLastClassifiedSequence = sequence;
            }
            // Event ini sedang diserahkan ke konsumen: catat progres pengiriman nyata.
            if (sequence > mDeliveredThrough) {
                mDeliveredThrough = sequence;
            }

            String key = key(sessionId, sequence);
            ClaimState state = mClaimed.get(key);
            if (state != null) {
                if (state == ClaimState.JS_OWED) {
                    // JS masih berutang efek DAN belum mengonfirmasi penerimaan (mis. emit
                    // ke WebView gagal karena bridge null / renderer mati). Event tidak
                    // boleh hilang: kirim ulang sebagai fallback dengan izin efek. Setelah
                    // JS benar-benar menerima, confirmJsDelivery menaikkan status ke
                    // JS_OWNED sehingga pengiriman berikutnya display-only.
                    mJsFallbackRetryCount++;
                    return new Decision(
                            DeliveryMode.NATIVE_FALLBACK_JS,
                            mSessionGeneration,
                            sequence,
                            true,
                            "js-owed-retry"
                    );
                }
                mDuplicateCount++;
                // JS_OWNED / NATIVE_* / PENDING_NATIVE: event sudah dimiliki pihak lain.
                // Pengiriman ulang dari transport saat resume tidak boleh menjalankan
                // TTS/SFX dua kali, jadi perilakunya sama dengan duplikat lain: display-only.
                return new Decision(
                        DeliveryMode.REPLAY_ONLY,
                        mSessionGeneration,
                        sequence,
                        false,
                        "duplicate"
                );
            }

            if (!mInteractive) {
                // Native mengklaim event ini; status final menunggu laporan eksekusi.
                mClaimed.put(key, ClaimState.PENDING_NATIVE);
                Decision pendingDecision = new Decision(
                        DeliveryMode.NATIVE_EXECUTED,
                        mSessionGeneration,
                        sequence,
                        false,
                        "webview-not-interactive",
                        true
                );
                pendingDecision.sessionId = sessionId;
                return pendingDecision;
            }

            mClaimed.put(key, ClaimState.JS_OWNED);
            mLiveJsCount++;
            // Paritas dengan liveEventOwnership.ts: event LIVE yang datang saat backlog
            // catch-up belum selesai tetap dijalankan JS, tetapi alasannya dilaporkan
            // berbeda agar diagnostik bisa membedakannya dari event foreground normal.
            // Ownership tidak berubah: sideEffectsAllowedInJs tetap true di kedua kasus.
            return new Decision(
                    DeliveryMode.LIVE_JS,
                    mSessionGeneration,
                    sequence,
                    true,
                    mCatchUpPending ? "live-during-catch-up" : "live-foreground"
            );
        }
    }

    /**
     * Menyelesaikan keputusan yang menunggu eksekusi native.
     *
     * Kebijakan kegagalan (tidak dapat menghasilkan duplikasi):
     *  - EXECUTED   -> NATIVE_EXECUTED; ownership native final, JS tidak pernah menjalankan.
     *  - SUPPRESSED -> NATIVE_SUPPRESSED; sengaja dibisukan aturan pengguna, bukan kegagalan.
     *  - NO_EXECUTOR/FAILED -> NATIVE_FALLBACK_JS; ownership pindah ke JS HANYA karena
     *    nol efek yang berhasil dijalankan, sehingga tidak ada efek yang bisa terduplikasi.
     *    Setelah JS menjalankannya, ledger JS mencegah pengulangan.
     */
    Decision resolveExecution(
            Decision pending,
            ExecutionOutcome outcome,
            String detailReason
    ) {
        synchronized (mLock) {
            if (pending == null || !pending.awaitingNativeExecution) {
                return pending;
            }
            String key = key(pending.sessionId, pending.sequence);
            if (mClaimed.get(key) != ClaimState.PENDING_NATIVE) {
                // Klaim sesi ini sudah tidak ada: sesi diganti/diputus di tengah eksekusi,
                // atau keputusan sudah diselesaikan pihak lain. Jangan pernah melaporkan
                // NATIVE_EXECUTED untuk efek yang tidak terbukti berjalan; event milik
                // sesi lama hanya boleh memperbarui tampilan.
                mReplayOnlyCount++;
                return new Decision(
                        DeliveryMode.REPLAY_ONLY,
                        pending.sessionGeneration,
                        pending.sequence,
                        false,
                        pending.reason + "/superseded"
                );
            }
            String reason = (detailReason == null || detailReason.length() == 0)
                    ? pending.reason
                    : pending.reason + "/" + detailReason;
            switch (outcome) {
                case EXECUTED:
                    mClaimed.put(key, ClaimState.NATIVE_EXECUTED);
                    mNativeExecutedCount++;
                    return new Decision(
                            DeliveryMode.NATIVE_EXECUTED,
                            pending.sessionGeneration,
                            pending.sequence,
                            false,
                            reason
                    );
                case SUPPRESSED:
                    mClaimed.put(key, ClaimState.NATIVE_SUPPRESSED);
                    mSuppressedCount++;
                    return new Decision(
                            DeliveryMode.NATIVE_SUPPRESSED,
                            pending.sessionGeneration,
                            pending.sequence,
                            false,
                            reason
                    );
                case NO_EXECUTOR:
                case FAILED:
                default:
                    mClaimed.put(key, ClaimState.JS_OWED);
                    mJsFallbackCount++;
                    return new Decision(
                            DeliveryMode.NATIVE_FALLBACK_JS,
                            pending.sessionGeneration,
                            pending.sequence,
                            true,
                            reason
                    );
            }
        }
    }

    /**
     * Klasifikasi event replay/histori. SELALU display-only dan tidak pernah
     * mengklaim side effect, sehingga replay tidak dapat memicu TTS/SFX/aksi Studio.
     */
    Decision classifyReplay(long sessionId, long sequence) {
        synchronized (mLock) {
            mReplayOnlyCount++;
            // Replay tetap dihitung sebagai backlog yang sudah dipulihkan untuk tampilan.
            if (sequence > mDeliveredThrough) {
                mDeliveredThrough = sequence;
            }
            return new Decision(
                    DeliveryMode.REPLAY_ONLY,
                    mSessionGeneration,
                    sequence,
                    false,
                    (mSessionId != 0L && sessionId < mSessionId)
                            ? "replay-stale-session"
                            : "replay-display-only"
            );
        }
    }

    /** True jika event ini sudah memiliki owner side effect (dalam status apa pun). */
    boolean isClaimed(long sessionId, long sequence) {
        synchronized (mLock) {
            return mClaimed.containsKey(key(sessionId, sequence));
        }
    }

    /**
     * True bila JS masih berutang side effect DAN pengiriman ke JS belum dikonfirmasi.
     * Selama true, event yang sama masih boleh dikirim ulang.
     */
    boolean isJsOwed(long sessionId, long sequence) {
        synchronized (mLock) {
            return mClaimed.get(key(sessionId, sequence)) == ClaimState.JS_OWED;
        }
    }

    /** True bila JS sudah mengonfirmasi penerimaan event (status JS_OWNED). */
    boolean isJsOwned(long sessionId, long sequence) {
        synchronized (mLock) {
            return mClaimed.get(key(sessionId, sequence)) == ClaimState.JS_OWNED;
        }
    }

    /**
     * Catat bahwa event fallback sudah DISERAHKAN ke WebView (listener JS ada dan emit
     * tidak melempar) dan kini menunggu ACK eksplisit dari JavaScript.
     *
     * Status tetap JS_OWED: pengiriman bukan bukti pemrosesan. Hanya {@link #confirmJsAck}
     * yang boleh menutup utang.
     *
     * @return true bila event memang berutang ke JS.
     */
    boolean markJsAckPending(long sessionId, long sequence, long dispatchedAtMs) {
        synchronized (mLock) {
            String key = key(sessionId, sequence);
            if (mClaimed.get(key) != ClaimState.JS_OWED) {
                return false;
            }
            mJsAckPending.put(key, dispatchedAtMs);
            return true;
        }
    }

    /** True bila event fallback sudah dikirim dan masih menunggu ACK JS. */
    boolean isJsAckPending(long sessionId, long sequence) {
        synchronized (mLock) {
            return mJsAckPending.containsKey(key(sessionId, sequence));
        }
    }

    /**
     * ACK eksplisit dari JavaScript bahwa batch sudah diterima dan masuk jalur pemrosesan
     * TikTok connector. Hanya ACK yang cocok session+sequence dan masih JS_OWED yang
     * mengubah status menjadi JS_OWNED.
     *
     * Idempoten: ACK duplikat untuk event yang sudah JS_OWNED tidak mengubah apa pun dan
     * tidak pernah memicu efek ulang. ACK dari sesi lama diabaikan.
     *
     * @return true bila ACK ini benar-benar menutup utang (pertama kali).
     */
    boolean confirmJsAck(long sessionId, long sequence) {
        synchronized (mLock) {
            if (sequence <= 0L) {
                mJsAckIgnoredCount++;
                return false;
            }
            if (mSessionId != 0L && sessionId < mSessionId) {
                mJsAckStaleCount++;
                return false;
            }
            if (sessionId > 0L && sessionId > mSessionId) {
                // ACK untuk sesi yang belum diadopsi runtime: jangan mengubah ledger sesi lama.
                mJsAckStaleCount++;
                return false;
            }
            String key = key(sessionId, sequence);
            ClaimState state = mClaimed.get(key);
            if (state == ClaimState.JS_OWNED) {
                mJsAckDuplicateCount++;
                mJsAckPending.remove(key);
                return false;
            }
            if (state != ClaimState.JS_OWED) {
                // ACK untuk event yang bukan fallback JS (native-owned/replay/tidak dikenal).
                mJsAckIgnoredCount++;
                return false;
            }
            mClaimed.put(key, ClaimState.JS_OWNED);
            mJsAckPending.remove(key);
            mJsFallbackDeliveredCount++;
            mJsAckReceivedCount++;
            return true;
        }
    }

    /** Alias lama: kini hanya jalur ACK eksplisit yang boleh menutup utang JS. */
    boolean confirmJsDelivery(long sessionId, long sequence) {
        return confirmJsAck(sessionId, sequence);
    }

    /**
     * Kedaluwarsakan ACK yang tidak pernah datang. Event TETAP JS_OWED (tidak ditandai
     * selesai) dan menjadi layak dikirim ulang.
     *
     * @return daftar key "sessionId:sequence" yang kedaluwarsa, urut waktu dispatch.
     */
    List<String> expireJsAckTimeouts(long nowMs, long timeoutMs) {
        synchronized (mLock) {
            List<String> expired = new ArrayList<>();
            if (mJsAckPending.isEmpty()) {
                return expired;
            }
            long safeTimeout = Math.max(1L, timeoutMs);
            java.util.Iterator<Map.Entry<String, Long>> iterator = mJsAckPending.entrySet().iterator();
            while (iterator.hasNext()) {
                Map.Entry<String, Long> entry = iterator.next();
                long dispatchedAt = entry.getValue() == null ? 0L : entry.getValue();
                if (nowMs - dispatchedAt >= safeTimeout) {
                    expired.add(entry.getKey());
                    iterator.remove();
                }
            }
            mJsAckTimeoutCount += expired.size();
            return expired;
        }
    }

    /**
     * Catat bahwa pengiriman fallback ke JS GAGAL (bridge null, emit melempar, batch
     * dibatalkan). Kewajiban TETAP di JS (JS_OWED) sehingga event tidak hilang dan
     * masih boleh dikirim ulang.
     *
     * @return true bila event memang sedang berutang ke JS.
     */
    boolean recordJsDeliveryFailure(long sessionId, long sequence) {
        synchronized (mLock) {
            String key = key(sessionId, sequence);
            if (mClaimed.get(key) != ClaimState.JS_OWED) {
                return false;
            }
            // Pengiriman gagal: hapus penanda menunggu ACK sehingga event segera layak dikirim ulang.
            mJsAckPending.remove(key);
            mJsFallbackDeliveryFailedCount++;
            return true;
        }
    }

    long getJsFallbackDeliveredCount() {
        synchronized (mLock) {
            return mJsFallbackDeliveredCount;
        }
    }

    long getJsFallbackDeliveryFailedCount() {
        synchronized (mLock) {
            return mJsFallbackDeliveryFailedCount;
        }
    }

    long getJsFallbackRetryCount() {
        synchronized (mLock) {
            return mJsFallbackRetryCount;
        }
    }

    long getJsAckReceivedCount() {
        synchronized (mLock) {
            return mJsAckReceivedCount;
        }
    }

    long getJsAckDuplicateCount() {
        synchronized (mLock) {
            return mJsAckDuplicateCount;
        }
    }

    long getJsAckTimeoutCount() {
        synchronized (mLock) {
            return mJsAckTimeoutCount;
        }
    }

    long getJsAckStaleCount() {
        synchronized (mLock) {
            return mJsAckStaleCount;
        }
    }

    long getJsAckPendingCount() {
        synchronized (mLock) {
            return mJsAckPending.size();
        }
    }

    /**
     * Tahap 1: catat bahwa event chat berawalan '!' benar-benar diterima runtime native.
     * Hanya membuktikan penerimaan; TIDAK membuktikan perintah sampai ke JS atau diproses.
     */
    void recordCommandReceivedNative(long sessionId, long sequence) {
        synchronized (mLock) {
            mCmdReceivedNativeCount++;
            mLastCmdDispatchSessionId = sessionId;
            mLastCmdDispatchSequence = sequence;
            mLastCmdDispatchStage = "received_native";
            mLastCmdDispatchReason = "";
        }
    }

    /**
     * Tahap 2: catat bahwa perintah sudah masuk antrean batch native menuju WebView.
     * Antrean bisa dieviksi/dibuang sebelum terkirim, jadi tahap ini bukan bukti dispatch.
     */
    void recordCommandQueuedInNativeBatch(long sessionId, long sequence) {
        synchronized (mLock) {
            mCmdQueuedInNativeBatchCount++;
            mLastCmdDispatchSessionId = sessionId;
            mLastCmdDispatchSequence = sequence;
            mLastCmdDispatchStage = "queued_native_batch";
            mLastCmdDispatchReason = "";
        }
    }

    /**
     * Catat bahwa batch berisi perintah chat '!' berhasil dikirim ke bridge WebView JS.
     * Ini hanya membuktikan dispatch ke JS (bukan bukti SongRequestEngine selesai mengeksekusi).
     */
    void recordCommandDispatchedToJs(long sessionId, long sequence, String reason) {
        synchronized (mLock) {
            mCmdDispatchedToJsCount++;
            mLastCmdDispatchSessionId = sessionId;
            mLastCmdDispatchSequence = sequence;
            mLastCmdDispatchStage = "dispatched_to_js_batch";
            mLastCmdDispatchReason = sanitizeJsonText(reason);
        }
    }

    /**
     * Catat bahwa perintah chat '!' hanya tersimpan di replay buffer native karena
     * Activity/WebView tidak aktif atau epoch berubah; JS belum memprosesnya.
     */
    void recordCommandBufferedNativeOnly(long sessionId, long sequence, String reason) {
        synchronized (mLock) {
            mCmdBufferedNativeOnlyCount++;
            mLastCmdDispatchSessionId = sessionId;
            mLastCmdDispatchSequence = sequence;
            mLastCmdDispatchStage = "buffered_native_webview_inactive";
            mLastCmdDispatchReason = sanitizeJsonText(reason);
        }
    }

    /**
     * Catat bahwa pengiriman perintah chat '!' ke bridge WebView JS gagal atau tereviksi
     * sebelum JS menerimanya.
     */
    void recordCommandDispatchFailed(long sessionId, long sequence, String reason) {
        synchronized (mLock) {
            mCmdDispatchFailedCount++;
            mLastCmdDispatchSessionId = sessionId;
            mLastCmdDispatchSequence = sequence;
            mLastCmdDispatchStage = "js_dispatch_failed";
            mLastCmdDispatchReason = sanitizeJsonText(reason);
        }
    }

    /**
     * Catat bahwa perintah chat '!' langsung diproses oleh engine native (mis. saat
     * WebView tidak aktif/background) tanpa menunggu round-trip JS.
     */
    void recordCommandProcessedByNative(long sessionId, long sequence, String stage, String reason) {
        synchronized (mLock) {
            mCmdProcessedByNativeCount++;
            mLastCmdDispatchSessionId = sessionId;
            mLastCmdDispatchSequence = sequence;
            mLastCmdDispatchStage = (stage == null || stage.isEmpty())
                    ? "processed_by_native_song_request"
                    : sanitizeJsonText(stage);
            mLastCmdDispatchReason = sanitizeJsonText(reason);
        }
    }

    long getCmdReceivedNativeCount() {
        synchronized (mLock) {
            return mCmdReceivedNativeCount;
        }
    }

    long getCmdQueuedInNativeBatchCount() {
        synchronized (mLock) {
            return mCmdQueuedInNativeBatchCount;
        }
    }

    long getCmdDispatchedToJsCount() {
        synchronized (mLock) {
            return mCmdDispatchedToJsCount;
        }
    }

    long getCmdBufferedNativeOnlyCount() {
        synchronized (mLock) {
            return mCmdBufferedNativeOnlyCount;
        }
    }

    long getCmdDispatchFailedCount() {
        synchronized (mLock) {
            return mCmdDispatchFailedCount;
        }
    }

    long getCmdProcessedByNativeCount() {
        synchronized (mLock) {
            return mCmdProcessedByNativeCount;
        }
    }

    String getLastCmdDispatchStage() {
        synchronized (mLock) {
            return mLastCmdDispatchStage;
        }
    }

    String getLastCmdDispatchReason() {
        synchronized (mLock) {
            return mLastCmdDispatchReason;
        }
    }

    /** Statistik diagnostik (bukan status playback palsu, murni penghitung internal). */
    String statsJson() {
        synchronized (mLock) {
            return "{\"generation\":" + mSessionGeneration
                    + ",\"sessionId\":" + mSessionId
                    + ",\"interactive\":" + mInteractive
                    + ",\"catchUpPending\":" + mCatchUpPending
                    + ",\"lastClassifiedSequence\":" + mLastClassifiedSequence
                    + ",\"deliveredThrough\":" + mDeliveredThrough
                    + ",\"nativeExecuted\":" + mNativeExecutedCount
                    + ",\"suppressed\":" + mSuppressedCount
                    + ",\"jsFallback\":" + mJsFallbackCount
                    + ",\"jsFallbackDelivered\":" + mJsFallbackDeliveredCount
                    + ",\"jsFallbackDeliveryFailed\":" + mJsFallbackDeliveryFailedCount
                    + ",\"jsFallbackRetry\":" + mJsFallbackRetryCount
                    + ",\"jsAckReceived\":" + mJsAckReceivedCount
                    + ",\"jsAckDuplicate\":" + mJsAckDuplicateCount
                    + ",\"jsAckTimeout\":" + mJsAckTimeoutCount
                    + ",\"jsAckStale\":" + mJsAckStaleCount
                    + ",\"jsAckIgnored\":" + mJsAckIgnoredCount
                    + ",\"jsAckPending\":" + mJsAckPending.size()
                    + ",\"replayOnly\":" + mReplayOnlyCount
                    + ",\"liveJs\":" + mLiveJsCount
                    + ",\"duplicate\":" + mDuplicateCount
                    + ",\"stale\":" + mStaleCount
                    + ",\"cmdDispatchedToJs\":" + mCmdDispatchedToJsCount
                    + ",\"cmdBufferedNativeOnly\":" + mCmdBufferedNativeOnlyCount
                    + ",\"cmdDispatchFailed\":" + mCmdDispatchFailedCount
                    + ",\"cmdReceivedNative\":" + mCmdReceivedNativeCount
                    + ",\"cmdQueuedInNativeBatch\":" + mCmdQueuedInNativeBatchCount
                    + ",\"cmdProcessedByNative\":" + mCmdProcessedByNativeCount
                    + ",\"lastCmdDispatchSessionId\":" + mLastCmdDispatchSessionId
                    + ",\"lastCmdDispatchSequence\":" + mLastCmdDispatchSequence
                    + ",\"lastCmdDispatchStage\":\"" + mLastCmdDispatchStage + "\""
                    + ",\"lastCmdDispatchReason\":\"" + mLastCmdDispatchReason + "\""
                    + ",\"ledgerSize\":" + mClaimed.size() + "}";
        }
    }

    private static String sanitizeJsonText(String value) {
        if (value == null) {
            return "";
        }
        return value.replace("\\", "").replace("\"", "'").replace("\n", " ").replace("\r", " ").trim();
    }

    private static String key(long sessionId, long sequence) {
        return sessionId + ":" + sequence;
    }
}
