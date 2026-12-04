package com.syntxrr.streamtools;

import org.json.JSONObject;

import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Retensi payload event fallback JS yang sudah dikirim (atau dicoba kirim) tetapi belum
 * menerima ACK eksplisit dari WebView.
 *
 * Kontrak penting:
 * - TIDAK ada penghapusan diam-diam. Bila kapasitas aktif penuh, payload dipindahkan ke
 *   backlog (bukan dibuang) dan dipromosikan kembali saat ruang tersedia.
 * - Payload hanya hilang lewat {@link #remove(String)} (ACK diterima / retry berhasil
 *   dijadwalkan) atau {@link #clear()} saat sesi LIVE benar-benar berakhir.
 * - {@link #requeueInto(List, int, List)} menghormati kapasitas antrean retry: event yang
 *   tidak tertampung TETAP di retensi agar bisa dijadwalkan ulang setelah ada ruang.
 *
 * Kelas ini bebas dependensi Android supaya bisa diuji tanpa emulator.
 */
final class JsAckRetention {

    /**
     * Kapasitas aktif default. Harus >= kapasitas antrean batch native
     * (EVENT_BATCH_PENDING_CAPACITY = 256) supaya event yang masih owed tidak langsung
     * meluap ke backlog pada beban normal.
     */
    static final int DEFAULT_CAPACITY = 512;

    private final int mCapacity;
    private final LinkedHashMap<String, JSONObject> mActive = new LinkedHashMap<>();
    private final LinkedHashMap<String, JSONObject> mBacklog = new LinkedHashMap<>();
    private long mOverflowCount = 0L;

    JsAckRetention() {
        this(DEFAULT_CAPACITY);
    }

    JsAckRetention(int capacity) {
        mCapacity = Math.max(1, capacity);
    }

    /**
     * Menyimpan atau menyegarkan payload untuk key. Tidak pernah membuang payload lama.
     *
     * @return true bila payload masuk ke backlog karena kapasitas aktif penuh.
     */
    boolean retain(String key, JSONObject payload) {
        if (key == null || key.isEmpty() || payload == null) {
            return false;
        }
        if (mActive.containsKey(key)) {
            mActive.put(key, payload);
            return false;
        }
        if (mBacklog.containsKey(key)) {
            mBacklog.put(key, payload);
            return true;
        }
        if (mActive.size() < mCapacity) {
            mActive.put(key, payload);
            return false;
        }
        mBacklog.put(key, payload);
        mOverflowCount++;
        return true;
    }

    JSONObject peek(String key) {
        if (key == null) {
            return null;
        }
        JSONObject active = mActive.get(key);
        return active != null ? active : mBacklog.get(key);
    }

    boolean contains(String key) {
        return key != null && (mActive.containsKey(key) || mBacklog.containsKey(key));
    }

    /** Hapus payload hanya setelah ACK diterima atau retry berhasil dijadwalkan. */
    JSONObject remove(String key) {
        if (key == null) {
            return null;
        }
        JSONObject active = mActive.remove(key);
        if (active != null) {
            promoteBacklog();
            return active;
        }
        return mBacklog.remove(key);
    }

    /** Key yang masih tertahan, aktif lebih dulu lalu backlog. */
    List<String> keys() {
        List<String> all = new ArrayList<>(mActive.size() + mBacklog.size());
        all.addAll(mActive.keySet());
        all.addAll(mBacklog.keySet());
        return all;
    }

    /**
     * Kembalikan payload ke antrean retry sebanyak ruang yang tersedia.
     *
     * @param retryQueue    antrean tujuan (mis. antrean batch native)
     * @param retryCapacity kapasitas maksimum antrean tujuan
     * @param keys          key kandidat, urut prioritas
     * @return jumlah payload yang benar-benar dijadwalkan ulang
     */
    int requeueInto(List<JSONObject> retryQueue, int retryCapacity, List<String> keys) {
        if (retryQueue == null || keys == null || keys.isEmpty()) {
            return 0;
        }
        int requeued = 0;
        for (String key : keys) {
            if (retryQueue.size() >= Math.max(0, retryCapacity)) {
                // Backpressure: TIDAK membuang payload; sisanya tetap di retensi.
                break;
            }
            JSONObject payload = peek(key);
            if (payload == null) {
                continue;
            }
            retryQueue.add(payload);
            remove(key);
            requeued++;
        }
        return requeued;
    }

    void clear() {
        mActive.clear();
        mBacklog.clear();
        mOverflowCount = 0L;
    }

    int activeCount() {
        return mActive.size();
    }

    int backlogCount() {
        return mBacklog.size();
    }

    int totalCount() {
        return mActive.size() + mBacklog.size();
    }

    long overflowCount() {
        return mOverflowCount;
    }

    private void promoteBacklog() {
        while (mActive.size() < mCapacity && !mBacklog.isEmpty()) {
            Map.Entry<String, JSONObject> head = mBacklog.entrySet().iterator().next();
            mBacklog.remove(head.getKey());
            mActive.put(head.getKey(), head.getValue());
        }
    }
}
