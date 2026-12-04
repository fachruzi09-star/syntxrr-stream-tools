package com.syntxrr.streamtools;

import org.json.JSONObject;

import java.util.ArrayList;
import java.util.List;

/**
 * Pengujian deterministik JsAckRetention tanpa Android SDK/emulator.
 *
 * Fokus: tidak ada event JS_OWED yang hilang saat retensi melampaui kapasitas lama (128),
 * saat antrean retry penuh (backpressure), atau saat WebView/plugin dibuat ulang selama
 * sesi LIVE yang sama masih berlangsung.
 */
public final class JsAckRetentionSelfTest {

    private static int sAssertions = 0;

    public static void run() {
        retainedEventsBeyondLegacyCapacityAreNeverLost();
        requeueRespectsQueueCapacity();
        fullRetryQueuePreservesPayload();
        ackRemovesOnlyConfirmedEvent();
        pluginRecreateKeepsOwedEvents();
        finalSessionEndClearsRetention();
        System.out.println("ALL_JS_ACK_RETENTION_TESTS_PASSED assertions=" + sAssertions);
    }

    private static JSONObject event(long sessionId, long sequence) {
        JSONObject evt = new JSONObject();
        try {
            evt.put("nativeSessionId", sessionId);
            evt.put("nativeSequence", sequence);
            evt.put("method", "WebcastChatMessage");
        } catch (Exception e) {
            throw new AssertionError("gagal menyiapkan event uji: " + e.getMessage());
        }
        return evt;
    }

    private static String key(long sessionId, long sequence) {
        return sessionId + ":" + sequence;
    }

    /** Kapasitas aktif 128 (nilai lama) tidak boleh membuang event ke-129 dan seterusnya. */
    private static void retainedEventsBeyondLegacyCapacityAreNeverLost() {
        JsAckRetention retention = new JsAckRetention(128);
        for (int i = 1; i <= 300; i++) {
            retention.retain(key(7L, i), event(7L, i));
        }
        check(retention.totalCount() == 300, "retention: 300 event JS_OWED tetap tersimpan");
        check(retention.activeCount() == 128, "retention: kapasitas aktif dihormati");
        check(retention.backlogCount() == 172, "retention: sisanya masuk backlog, bukan dibuang");
        check(retention.overflowCount() == 172, "retention: overflow terhitung jujur");
        boolean allPresent = true;
        for (int i = 1; i <= 300; i++) {
            if (retention.peek(key(7L, i)) == null) {
                allPresent = false;
                break;
            }
        }
        check(allPresent, "retention: setiap payload masih dapat diambil (tidak ada eviction)");
    }

    /** Antrean retry hanya menampung sesuai kapasitas; sisanya tetap di retensi. */
    private static void requeueRespectsQueueCapacity() {
        JsAckRetention retention = new JsAckRetention(512);
        for (int i = 1; i <= 300; i++) {
            retention.retain(key(8L, i), event(8L, i));
        }
        List<JSONObject> queue = new ArrayList<>();
        int requeued = retention.requeueInto(queue, 256, retention.keys());
        check(requeued == 256, "requeue: hanya sejumlah kapasitas antrean yang dijadwalkan");
        check(queue.size() == 256, "requeue: antrean terisi sesuai kapasitas");
        check(retention.totalCount() == 44, "requeue: sisa event tetap tersimpan di retensi");
        check(retention.peek(key(8L, 1)) == null, "requeue: event yang sudah dijadwalkan keluar dari retensi");
        check(retention.peek(key(8L, 257)) != null, "requeue: event yang belum tertampung masih tersimpan");

        queue.clear();
        int second = retention.requeueInto(queue, 256, retention.keys());
        check(second == 44, "requeue: sweep berikutnya menjadwalkan sisa event setelah ada ruang");
        check(retention.totalCount() == 0, "requeue: semua event akhirnya terjadwal, tidak ada yang hilang");
    }

    /** Antrean retry penuh: payload tidak boleh dibuang, hanya ditunda. */
    private static void fullRetryQueuePreservesPayload() {
        JsAckRetention retention = new JsAckRetention(64);
        retention.retain(key(9L, 1), event(9L, 1));
        List<JSONObject> fullQueue = new ArrayList<>();
        for (int i = 0; i < 4; i++) {
            fullQueue.add(event(9L, 100L + i));
        }
        int requeued = retention.requeueInto(fullQueue, 4, retention.keys());
        check(requeued == 0, "backpressure: tidak ada payload yang dipaksa masuk antrean penuh");
        check(fullQueue.size() == 4, "backpressure: antrean tidak ditumbuhi melebihi kapasitas");
        check(retention.totalCount() == 1, "backpressure: payload tetap tersimpan untuk retry berikutnya");
    }

    /** ACK hanya menghapus event yang benar-benar dikonfirmasi. */
    private static void ackRemovesOnlyConfirmedEvent() {
        JsAckRetention retention = new JsAckRetention(2);
        retention.retain(key(7L, 1), event(7L, 1));
        retention.retain(key(7L, 2), event(7L, 2));
        retention.retain(key(7L, 3), event(7L, 3));
        check(retention.remove(key(7L, 1)) != null, "ack: payload pertama ditemukan");
        check(retention.peek(key(7L, 1)) == null, "ack: event terkonfirmasi dilepas");
        check(retention.totalCount() == 2, "ack: event lain tidak tersentuh");
        check(retention.peek(key(7L, 3)) != null, "ack: event backlog tetap tersimpan");
        check(retention.remove("7:999") == null, "ack: ACK asing tidak menghapus apa pun");
    }

    /**
     * WebView/plugin dibuat ulang: antrean batch hilang, tetapi retensi static tetap
     * memegang event owed sehingga bisa dijadwalkan ulang saat listener kembali.
     */
    private static void pluginRecreateKeepsOwedEvents() {
        JsAckRetention sharedRetention = new JsAckRetention(512);
        List<JSONObject> batchQueue = new ArrayList<>();
        for (int i = 1; i <= 200; i++) {
            sharedRetention.retain(key(11L, i), event(11L, i));
        }
        batchQueue.clear(); // simulasi plugin/WebView recreate
        check(sharedRetention.totalCount() == 200, "recreate: event owed bertahan setelah WebView dibuat ulang");
        int requeued = sharedRetention.requeueInto(batchQueue, 256, sharedRetention.keys());
        check(requeued == 200, "recreate: event owed dapat dipulihkan ke antrean baru");
        check(batchQueue.size() == 200, "recreate: seluruh payload terpulihkan");
    }

    /** Penghentian sesi final boleh melepas retensi. */
    private static void finalSessionEndClearsRetention() {
        JsAckRetention retention = new JsAckRetention(8);
        retention.retain(key(12L, 1), event(12L, 1));
        retention.clear();
        check(retention.totalCount() == 0, "final: retensi dilepas saat sesi benar-benar berakhir");
        check(retention.overflowCount() == 0L, "final: counter overflow direset bersama retensi");
    }

    private static void check(boolean condition, String message) {
        sAssertions++;
        if (!condition) {
            throw new AssertionError("FAILED: " + message);
        }
    }
}
