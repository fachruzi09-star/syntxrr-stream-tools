package com.syntxrr.streamtools;

/**
 * NativeLiveRuntimeSelfTest
 *
 * Pengujian deterministik untuk ownership event LIVE tanpa emulator dan tanpa Android SDK.
 * Dijalankan dengan:
 *   javac -d /tmp/nlr app/src/main/java/com/syntxrr/streamtools/NativeLiveRuntime.java \
 *         app/src/test/java/com/syntxrr/streamtools/NativeLiveRuntimeSelfTest.java
 *   java -cp /tmp/nlr com.syntxrr.streamtools.NativeLiveRuntimeSelfTest
 *
 * Cakupan: lifecycle transition, event ownership, idempotensi transisi, replay isolation,
 * stale session protection, dan batas ledger.
 */
public final class NativeLiveRuntimeSelfTest {

    private static int sAssertions = 0;

    public static void main(String[] args) {
        runForegroundLiveOwnership();
        runBackgroundNativeOwnership();
        runTransitionIdempotence();
        runCatchUpBacklogIsDisplayOnly();
        runReplayNeverRunsSideEffects();
        runStaleSessionProtection();
        runLedgerIsBounded();
        runSameSessionPauseResumePreservesOwnership();
        runRepeatedTransitionsKeepOwnership();
        runGenuineNewSessionStartsFresh();
        runRendererRecreationPreservesLedger();
        runDelayedCatchUpKeepsNativeEpisode();
        runExecutionFailureTransfersOwnershipOnce();
        runJsFallbackRedeliversWhenDispatchFails();
        runJsFallbackStopsAfterConfirmedDelivery();
        runSessionChangeDuringPendingExecutionIsDisplayOnly();
        runCommandDispatchTelemetryTests();
        runJsAckContractTests();
        JsAckRetentionSelfTest.run();
        System.out.println("ALL_NATIVE_LIVE_RUNTIME_TESTS_PASSED assertions=" + sAssertions);
    }

    /**
     * Sesi berganti di tengah eksekusi: klaim PENDING_NATIVE milik sesi lama hilang.
     * Laporan eksekusi yang datang terlambat tidak boleh berubah menjadi NATIVE_EXECUTED
     * (efek tidak terbukti berjalan) dan tidak boleh membuka side effect JS.
     */
    private static void runSessionChangeDuringPendingExecutionIsDisplayOnly() {
        NativeLiveRuntime runtime = new NativeLiveRuntime();
        runtime.beginSession(7L);
        runtime.setInteractive(false);

        NativeLiveRuntime.Decision claimed = runtime.classifyLive(7L, 60L);
        check(claimed.awaitingNativeExecution, "superseded: background event awaits native execution");

        runtime.beginSession(8L); // sesi LIVE baru dimulai saat eksekusi masih berjalan
        NativeLiveRuntime.Decision resolved = runtime.resolveExecution(
                claimed,
                NativeLiveRuntime.ExecutionOutcome.EXECUTED,
                "late-report"
        );
        check(resolved.mode == NativeLiveRuntime.DeliveryMode.REPLAY_ONLY,
                "superseded: late report must not claim NATIVE_EXECUTED");
        check(!resolved.sideEffectsAllowedInJs,
                "superseded: stale event must not run JS side effects");
        check(resolved.isDisplayOnly(), "superseded: stale event is display-only");
        check(resolved.reason != null && resolved.reason.endsWith("/superseded"),
                "superseded: reason marks the superseded claim");

        NativeLiveRuntime.Decision liveInNewSession = runtime.classifyLive(8L, 61L);
        check(liveInNewSession.awaitingNativeExecution || !liveInNewSession.sideEffectsAllowedInJs,
                "superseded: new session keeps its own ownership");
    }

    /** Foreground: JS memiliki side effect. */
    private static void runForegroundLiveOwnership() {
        NativeLiveRuntime runtime = new NativeLiveRuntime();
        runtime.beginSession(7L);
        runtime.setInteractive(true);

        NativeLiveRuntime.Decision decision = runtime.classifyLive(7L, 1L);
        check(decision.mode == NativeLiveRuntime.DeliveryMode.LIVE_JS, "foreground live mode LIVE_JS");
        check(decision.sideEffectsAllowedInJs, "foreground live allows JS side effects");
        check(!decision.isDisplayOnly(), "foreground live is not display-only");
        check("live-foreground".equals(decision.reason), "foreground live reason");
    }

    /** Background: native memiliki side effect, JS hanya menampilkan. */
    private static void runBackgroundNativeOwnership() {
        NativeLiveRuntime runtime = new NativeLiveRuntime();
        runtime.beginSession(7L);
        runtime.setInteractive(true);
        runtime.setInteractive(false);

        NativeLiveRuntime.Decision decision = runtime.classifyLive(7L, 2L);
        check(decision.mode == NativeLiveRuntime.DeliveryMode.NATIVE_EXECUTED, "background mode NATIVE_EXECUTED");
        check(!decision.sideEffectsAllowedInJs, "background forbids JS side effects");
        check(decision.isDisplayOnly(), "background event is display-only for JS");
        check(runtime.isClaimed(7L, 2L), "background event claimed exactly once");
    }

    /** Tidak ada duplikasi side effect saat foreground <-> background transition. */
    private static void runTransitionIdempotence() {
        NativeLiveRuntime runtime = new NativeLiveRuntime();
        runtime.beginSession(7L);
        runtime.setInteractive(true);

        check(runtime.classifyLive(7L, 10L).sideEffectsAllowedInJs, "transition: first live allowed");

        runtime.setInteractive(false);
        check(runtime.classifyLive(7L, 11L).isDisplayOnly(), "transition: background event display-only");

        runtime.setInteractive(true);
        NativeLiveRuntime.Decision duplicate = runtime.classifyLive(7L, 11L);
        check(!duplicate.sideEffectsAllowedInJs, "transition: duplicate after resume must not re-run");
        check("duplicate".equals(duplicate.reason), "transition: duplicate reason reported");

        NativeLiveRuntime.Decision duplicateOfLive = runtime.classifyLive(7L, 10L);
        check(!duplicateOfLive.sideEffectsAllowedInJs, "transition: earlier live event stays claimed");
    }

    /** Backlog background setelah resume hanya untuk tampilan sampai catch-up selesai. */
    private static void runCatchUpBacklogIsDisplayOnly() {
        NativeLiveRuntime runtime = new NativeLiveRuntime();
        runtime.beginSession(7L);
        runtime.setInteractive(true);
        runtime.setInteractive(false);

        // Backlog terekam saat background (native yang mengeksekusi).
        runtime.classifyLive(7L, 20L);
        runtime.classifyLive(7L, 21L);

        runtime.setInteractive(true);
        check(runtime.isCatchUpPending(), "catch-up pending after returning to foreground");

        // Revisi 26: event LIVE baru tetap diproses walau catch-up masih pending.
        NativeLiveRuntime.Decision liveDuringCatchUp = runtime.classifyLive(7L, 22L);
        check(liveDuringCatchUp.sideEffectsAllowedInJs, "LIVE during catch-up runs side effects");
        check("live-during-catch-up".equals(liveDuringCatchUp.reason), "LIVE during catch-up reason");

        // Backlog yang sudah diklaim native tetap display-only.
        check(!runtime.classifyLive(7L, 20L).sideEffectsAllowedInJs, "backlog claim stays display-only");
        check(!runtime.classifyLive(7L, 21L).sideEffectsAllowedInJs, "backlog claim stays display-only");

        check(runtime.finishCatchUpIfBacklogDrained(22L), "catch-up closes on real delivered cursor");
        check(!runtime.isCatchUpPending(), "catch-up cleared after drain");

        NativeLiveRuntime.Decision fresh = runtime.classifyLive(7L, 23L);
        check(fresh.sideEffectsAllowedInJs, "fresh live event after catch-up owned by JS");
        check("live-foreground".equals(fresh.reason), "fresh live reason after catch-up");
    }

    /** Replay tidak pernah memicu side effect dan tidak mengklaim event. */
    private static void runReplayNeverRunsSideEffects() {
        NativeLiveRuntime runtime = new NativeLiveRuntime();
        runtime.beginSession(7L);
        runtime.setInteractive(true);

        NativeLiveRuntime.Decision replay = runtime.classifyReplay(7L, 5L);
        check(replay.mode == NativeLiveRuntime.DeliveryMode.REPLAY_ONLY, "replay mode REPLAY_ONLY");
        check(!replay.sideEffectsAllowedInJs, "replay forbids side effects");
        check(!runtime.isClaimed(7L, 5L), "replay does not claim ownership");

        NativeLiveRuntime.Decision liveAfterReplay = runtime.classifyLive(7L, 5L);
        check(liveAfterReplay.sideEffectsAllowedInJs, "replayed sequence can still be live once");
    }

    /** Event dari sesi native lama tidak boleh memicu aksi apa pun. */
    private static void runStaleSessionProtection() {
        NativeLiveRuntime runtime = new NativeLiveRuntime();
        runtime.beginSession(9L);
        runtime.setInteractive(true);

        NativeLiveRuntime.Decision stale = runtime.classifyLive(8L, 3L);
        check(!stale.sideEffectsAllowedInJs, "stale session event display-only");
        check("stale-session".equals(stale.reason), "stale session reason");
        check(runtime.getSessionId() == 9L, "current session id unchanged by stale event");

        long generationBefore = runtime.getSessionGeneration();
        runtime.classifyLive(11L, 1L);
        check(runtime.getSessionGeneration() > generationBefore, "newer session bumps generation");
        check(runtime.getSessionId() == 11L, "newer session adopted");
    }

    /** Ledger idempotensi harus bounded agar tidak tumbuh tanpa batas. */
    private static void runLedgerIsBounded() {
        NativeLiveRuntime runtime = new NativeLiveRuntime();
        runtime.beginSession(7L);
        runtime.setInteractive(true);

        for (long sequence = 1L; sequence <= NativeLiveRuntime.LEDGER_CAPACITY + 100L; sequence++) {
            runtime.classifyLive(7L, sequence);
        }
        check(runtime.statsJson().contains("\"ledgerSize\":" + NativeLiveRuntime.LEDGER_CAPACITY),
                "ledger bounded at capacity");
        check(!runtime.isClaimed(7L, 1L), "oldest claim evicted");
        check(runtime.isClaimed(7L, NativeLiveRuntime.LEDGER_CAPACITY + 100L), "newest claim retained");
    }

    /**
     * Sesi LIVE yang sama harus mempertahankan generation + ledger saat pause/resume.
     * Resume memakai adoptSession, bukan beginSession.
     */
    private static void runSameSessionPauseResumePreservesOwnership() {
        NativeLiveRuntime runtime = new NativeLiveRuntime();
        runtime.beginSession(7L);
        runtime.setInteractive(true);

        check(runtime.classifyLive(7L, 1L).sideEffectsAllowedInJs, "pause/resume: initial live owned by JS");
        long generation = runtime.getSessionGeneration();

        runtime.setInteractive(false);
        check(runtime.classifyLive(7L, 2L).isDisplayOnly(), "pause/resume: background event display-only");

        runtime.setInteractive(true);
        runtime.adoptSession(7L);
        check(runtime.getSessionGeneration() == generation, "pause/resume: generation preserved");
        check(runtime.isClaimed(7L, 1L), "pause/resume: earlier claim preserved");
        check(runtime.isClaimed(7L, 2L), "pause/resume: background claim preserved");

        NativeLiveRuntime.Decision duplicate = runtime.classifyLive(7L, 1L);
        check(!duplicate.sideEffectsAllowedInJs, "pause/resume: no replay of old event");
        check("duplicate".equals(duplicate.reason), "pause/resume: duplicate reported");

        check(runtime.isCatchUpPending(), "pause/resume: catch-up pending until confirmed");
        runtime.finishCatchUp();
        check(runtime.classifyLive(7L, 3L).sideEffectsAllowedInJs, "pause/resume: new live event owned by JS");
    }

    /** Transisi foreground/background berulang tidak menduplikasi atau menghilangkan event. */
    private static void runRepeatedTransitionsKeepOwnership() {
        NativeLiveRuntime runtime = new NativeLiveRuntime();
        runtime.beginSession(7L);
        runtime.setInteractive(true);
        long generation = runtime.getSessionGeneration();

        for (int cycle = 0; cycle < 4; cycle++) {
            long sequence = 100L + cycle;
            runtime.setInteractive(false);
            runtime.adoptSession(7L);
            check(runtime.classifyLive(7L, sequence).isDisplayOnly(),
                    "repeated: background event native-owned in cycle " + cycle);

            runtime.setInteractive(true);
            runtime.adoptSession(7L);
            NativeLiveRuntime.Decision duplicate = runtime.classifyLive(7L, sequence);
            check(!duplicate.sideEffectsAllowedInJs, "repeated: duplicate blocked in cycle " + cycle);
            runtime.finishCatchUp();
        }

        check(runtime.getSessionGeneration() == generation, "repeated: generation stable across transitions");
        for (int cycle = 0; cycle < 4; cycle++) {
            check(runtime.isClaimed(7L, 100L + cycle), "repeated: claim retained in cycle " + cycle);
        }
        check(runtime.classifyLive(7L, 200L).sideEffectsAllowedInJs, "repeated: fresh event still processed");
    }

    /** Sesi TikTok LIVE yang benar-benar baru memulai sesi runtime baru. */
    private static void runGenuineNewSessionStartsFresh() {
        NativeLiveRuntime runtime = new NativeLiveRuntime();
        runtime.beginSession(7L);
        runtime.setInteractive(true);
        runtime.classifyLive(7L, 1L);
        long generationBefore = runtime.getSessionGeneration();

        runtime.beginSession(9L);
        check(runtime.getSessionGeneration() > generationBefore, "new session bumps generation");
        check(runtime.getSessionId() == 9L, "new session adopted");
        check(!runtime.isClaimed(7L, 1L), "new session clears previous ledger");
        check(runtime.classifyLive(9L, 1L).sideEffectsAllowedInJs, "new session first event owned by JS");
    }

    /** Renderer/Activity recreation tidak boleh mengubah ownership atau memutar ulang event. */
    private static void runRendererRecreationPreservesLedger() {
        NativeLiveRuntime runtime = new NativeLiveRuntime();
        runtime.beginSession(7L);
        runtime.setInteractive(true);
        runtime.classifyLive(7L, 1L);
        long generation = runtime.getSessionGeneration();

        runtime.setInteractive(false);
        for (int recreation = 0; recreation < 3; recreation++) {
            runtime.adoptSession(7L);
        }
        runtime.setInteractive(true);
        runtime.adoptSession(7L);

        check(runtime.getSessionGeneration() == generation, "renderer recreation keeps generation");
        check(runtime.isClaimed(7L, 1L), "renderer recreation keeps claim");
        check(!runtime.classifyLive(7L, 1L).sideEffectsAllowedInJs, "renderer recreation no replay");
    }

    /** Catch-up tertunda tetap mempertahankan episode background sampai backlog pulih. */
    private static void runDelayedCatchUpKeepsNativeEpisode() {
        NativeLiveRuntime runtime = new NativeLiveRuntime();
        runtime.beginSession(7L);
        runtime.setInteractive(true);
        runtime.setInteractive(false);
        runtime.classifyLive(7L, 30L);
        runtime.classifyLive(7L, 31L);
        runtime.setInteractive(true);
        runtime.adoptSession(7L);

        check(runtime.isCatchUpPending(), "delayed catch-up: pending after resume");
        check(!runtime.finishCatchUpIfBacklogDrained(40L), "delayed catch-up: not closed while backlog remains");
        check(runtime.isCatchUpPending(), "delayed catch-up: still pending after failed attempt");

        // Revisi 26: event LIVE baru tetap diproses walau catch-up pending.
        NativeLiveRuntime.Decision liveDuring = runtime.classifyLive(7L, 32L);
        check(liveDuring.sideEffectsAllowedInJs, "delayed catch-up: new LIVE still processed");
        check(!runtime.classifyLive(7L, 30L).sideEffectsAllowedInJs, "delayed catch-up: background claim retained");

        check(runtime.finishCatchUpIfBacklogDrained(32L), "delayed catch-up: closed once backlog delivered");
        check(!runtime.isCatchUpPending(), "delayed catch-up: cleared after drain");
        check(runtime.classifyLive(7L, 33L).sideEffectsAllowedInJs, "delayed catch-up: fresh event owned by JS");
    }

    /**
     * Kegagalan eksekusi native mengembalikan ownership ke JS tepat sekali:
     * tidak ada efek hilang dan tidak ada efek ganda.
     */
    private static void runExecutionFailureTransfersOwnershipOnce() {
        NativeLiveRuntime runtime = new NativeLiveRuntime();
        runtime.beginSession(7L);
        runtime.setInteractive(false);

        NativeLiveRuntime.Decision claimed = runtime.classifyLive(7L, 50L);
        check(claimed.awaitingNativeExecution, "failure: background event awaits native execution");

        NativeLiveRuntime.Decision fallback = runtime.resolveExecution(
                claimed,
                NativeLiveRuntime.ExecutionOutcome.NO_EXECUTOR,
                "executor-unavailable"
        );
        check(fallback.mode == NativeLiveRuntime.DeliveryMode.NATIVE_FALLBACK_JS,
                "failure: no executor hands ownership to JS");
        check(fallback.sideEffectsAllowedInJs, "failure: JS must run the effect");

        // Sebelum JS mengonfirmasi penerimaan, event yang sama masih boleh dikirim ulang:
        // emit ke WebView bisa gagal dan event tidak boleh hilang.
        NativeLiveRuntime.Decision retryBeforeConfirm = runtime.classifyLive(7L, 50L);
        check(retryBeforeConfirm.sideEffectsAllowedInJs,
                "failure: unconfirmed fallback is redelivered instead of dropped");
        check("js-owed-retry".equals(retryBeforeConfirm.reason), "failure: redelivery reason reported");

        check(runtime.confirmJsDelivery(7L, 50L), "failure: JS confirms receipt of fallback");
        NativeLiveRuntime.Decision retryAfterConfirm = runtime.classifyLive(7L, 50L);
        check(!retryAfterConfirm.sideEffectsAllowedInJs, "failure: retried event must not run twice");
        check("duplicate".equals(retryAfterConfirm.reason), "failure: retry reported as duplicate");

        NativeLiveRuntime.Decision failedClaim = runtime.classifyLive(7L, 51L);
        NativeLiveRuntime.Decision failed = runtime.resolveExecution(
                failedClaim,
                NativeLiveRuntime.ExecutionOutcome.FAILED,
                "executor-error"
        );
        check(failed.mode == NativeLiveRuntime.DeliveryMode.NATIVE_FALLBACK_JS, "failure: executor error falls back");
        check(failed.sideEffectsAllowedInJs, "failure: executor error allows JS once");

        NativeLiveRuntime.Decision executedClaim = runtime.classifyLive(7L, 52L);
        NativeLiveRuntime.Decision executed = runtime.resolveExecution(
                executedClaim,
                NativeLiveRuntime.ExecutionOutcome.EXECUTED,
                "native-applied"
        );
        check(executed.mode == NativeLiveRuntime.DeliveryMode.NATIVE_EXECUTED, "success: native executed mode");
        check(!executed.sideEffectsAllowedInJs, "success: JS must not repeat native effect");

        NativeLiveRuntime.Decision suppressedClaim = runtime.classifyLive(7L, 53L);
        NativeLiveRuntime.Decision suppressed = runtime.resolveExecution(
                suppressedClaim,
                NativeLiveRuntime.ExecutionOutcome.SUPPRESSED,
                "rules-disabled"
        );
        check(suppressed.mode == NativeLiveRuntime.DeliveryMode.NATIVE_SUPPRESSED,
                "disabled: intentionally suppressed, not failed");
        check(!suppressed.sideEffectsAllowedInJs, "disabled: JS does not override user setting");
    }

    /**
     * REGRESI: kegagalan pengiriman fallback ke WebView tidak boleh menghilangkan event.
     *
     * Skenario nyata: native tidak punya executor saat aplikasi di background, sehingga
     * event diserahkan ke JS (native_fallback_js). Emit ke WebView kemudian gagal (bridge
     * null / renderer mati). Sebelum perbaikan, ledger menganggap event sudah dimiliki JS
     * dan pengiriman ulang menjadi display-only -> TTS/SFX hilang permanen.
     */
    private static void runJsFallbackRedeliversWhenDispatchFails() {
        NativeLiveRuntime runtime = new NativeLiveRuntime();
        runtime.beginSession(7L);
        runtime.setInteractive(false);

        NativeLiveRuntime.Decision claimed = runtime.classifyLive(7L, 70L);
        check(claimed.awaitingNativeExecution, "js-owed: background event awaits native execution");
        NativeLiveRuntime.Decision fallback = runtime.resolveExecution(
                claimed,
                NativeLiveRuntime.ExecutionOutcome.NO_EXECUTOR,
                "executor-unavailable"
        );
        check(fallback.mode == NativeLiveRuntime.DeliveryMode.NATIVE_FALLBACK_JS,
                "js-owed: missing executor hands ownership to JS");
        check(runtime.isJsOwed(7L, 70L), "js-owed: event marked owed before delivery is confirmed");

        check(runtime.recordJsDeliveryFailure(7L, 70L), "js-owed: dispatch failure recorded");
        check(runtime.isJsOwed(7L, 70L), "js-owed: failed dispatch keeps the JS obligation open");
        check(runtime.getJsFallbackDeliveryFailedCount() == 1L,
                "js-owed: failed dispatch counter incremented");
        check(!runtime.isJsOwned(7L, 70L),
                "js-owed: failed dispatch is not treated as received by JS");

        NativeLiveRuntime.Decision retry = runtime.classifyLive(7L, 70L);
        check(retry.mode == NativeLiveRuntime.DeliveryMode.NATIVE_FALLBACK_JS,
                "js-owed: undelivered fallback is redelivered, not dropped");
        check(retry.sideEffectsAllowedInJs, "js-owed: redelivery still lets JS run TTS/SFX");
        check("js-owed-retry".equals(retry.reason), "js-owed: redelivery reason reported");
        check(runtime.getJsFallbackRetryCount() == 1L, "js-owed: redelivery counter incremented");

        // FAILED (executor melempar) mengikuti kontrak yang sama.
        NativeLiveRuntime.Decision failedClaim = runtime.classifyLive(7L, 71L);
        runtime.resolveExecution(
                failedClaim,
                NativeLiveRuntime.ExecutionOutcome.FAILED,
                "executor-error"
        );
        runtime.recordJsDeliveryFailure(7L, 71L);
        NativeLiveRuntime.Decision failedRetry = runtime.classifyLive(7L, 71L);
        check(failedRetry.sideEffectsAllowedInJs,
                "js-owed: executor error fallback also survives failed dispatch");

        check(runtime.statsJson().contains("\"jsFallbackDeliveryFailed\":2"),
                "js-owed: statsJson reports failed fallback dispatches");
        check(runtime.statsJson().contains("\"jsFallbackRetry\":2"),
                "js-owed: statsJson reports fallback redeliveries");
    }

    /**
     * REGRESI: setelah JS benar-benar menerima event fallback, pengiriman ulang TIDAK
     * boleh menjalankan TTS/SFX lagi (tidak ada efek ganda setelah konfirmasi).
     */
    private static void runJsFallbackStopsAfterConfirmedDelivery() {
        NativeLiveRuntime runtime = new NativeLiveRuntime();
        runtime.beginSession(7L);
        runtime.setInteractive(false);

        NativeLiveRuntime.Decision claimed = runtime.classifyLive(7L, 80L);
        NativeLiveRuntime.Decision fallback = runtime.resolveExecution(
                claimed,
                NativeLiveRuntime.ExecutionOutcome.NO_EXECUTOR,
                "executor-unavailable"
        );
        check(fallback.sideEffectsAllowedInJs, "js-owned: fallback allows JS effects before delivery");

        check(runtime.confirmJsDelivery(7L, 80L), "js-owned: delivery confirmation accepted");
        check(!runtime.isJsOwed(7L, 80L), "js-owned: obligation cleared after confirmation");
        check(runtime.isJsOwned(7L, 80L),
                "js-owned: ledger records confirmed receipt");
        check(runtime.getJsFallbackDeliveredCount() == 1L,
                "js-owned: delivered counter incremented");

        NativeLiveRuntime.Decision retry = runtime.classifyLive(7L, 80L);
        check(retry.mode == NativeLiveRuntime.DeliveryMode.REPLAY_ONLY,
                "js-owned: confirmed fallback is display-only on redelivery");
        check(!retry.sideEffectsAllowedInJs,
                "js-owned: confirmed fallback never repeats TTS/SFX");
        check("duplicate".equals(retry.reason), "js-owned: redelivery reported as duplicate");
        check(!runtime.confirmJsDelivery(7L, 80L), "js-owned: confirmation is not counted twice");
        check(runtime.getJsFallbackRetryCount() == 0L,
                "js-owned: confirmed fallback is never counted as a redelivery");

        // Event yang tidak pernah menjadi fallback tidak boleh bisa "dikonfirmasi".
        runtime.setInteractive(true);
        NativeLiveRuntime.Decision live = runtime.classifyLive(7L, 81L);
        check(live.sideEffectsAllowedInJs, "js-owned: foreground live event owned by JS");
        check(!runtime.confirmJsDelivery(7L, 81L),
                "js-owned: non-fallback event cannot be confirmed as fallback delivery");
        check(!runtime.recordJsDeliveryFailure(7L, 81L),
                "js-owned: non-fallback event cannot record fallback failure");

        check(runtime.statsJson().contains("\"jsFallbackDelivered\":1"),
                "js-owned: statsJson reports confirmed fallback deliveries");
    }

    /**
     * Diagnostik dispatch command native ke JS harus jujur memisahkan:
     * - dispatched_to_js_batch (JS WebView menerima batch)
     * - buffered_native_webview_inactive (Activity/WebView hancur)
     * - js_dispatch_failed (bridge null / emit gagal / evicted)
     * dan selalu menjaga cmdProcessedByNative == 0.
     */
    private static void runCommandDispatchTelemetryTests() {
        NativeLiveRuntime runtime = new NativeLiveRuntime();
        runtime.beginSession(15L);

        // Tahap 1-2 harus terpisah dari tahap dispatch: penerimaan & antrean native bukan
        // bukti perintah sampai ke JS, apalagi diproses SongRequestEngine.
        runtime.recordCommandReceivedNative(15L, 4L);
        check(runtime.getCmdReceivedNativeCount() == 1L, "cmd trace: received native counter incremented");
        check("received_native".equals(runtime.getLastCmdDispatchStage()),
                "cmd trace: stage records received_native");
        check(runtime.getCmdDispatchedToJsCount() == 0L,
                "cmd trace: receipt alone never counts as dispatch to JS");

        runtime.recordCommandQueuedInNativeBatch(15L, 4L);
        check(runtime.getCmdQueuedInNativeBatchCount() == 1L,
                "cmd trace: queued in native batch counter incremented");
        check("queued_native_batch".equals(runtime.getLastCmdDispatchStage()),
                "cmd trace: stage records queued_native_batch");
        check(runtime.getCmdDispatchedToJsCount() == 0L,
                "cmd trace: queued batch never counts as dispatch to JS");

        runtime.recordCommandDispatchedToJs(15L, 1L, "js-batch-emitted");
        check(runtime.getCmdDispatchedToJsCount() == 1L, "cmd dispatch: dispatched counter incremented");
        check("dispatched_to_js_batch".equals(runtime.getLastCmdDispatchStage()),
                "cmd dispatch: stage records dispatched_to_js_batch");

        runtime.recordCommandBufferedNativeOnly(15L, 2L, "webview-plugin-detached");
        check(runtime.getCmdBufferedNativeOnlyCount() == 1L, "cmd dispatch: buffered-only counter incremented");
        check("buffered_native_webview_inactive".equals(runtime.getLastCmdDispatchStage()),
                "cmd dispatch: detached WebView marks buffered_native_webview_inactive");

        runtime.recordCommandDispatchFailed(15L, 3L, "js-batch-emit-failed");
        check(runtime.getCmdDispatchFailedCount() == 1L, "cmd dispatch: failed counter incremented");
        check("js_dispatch_failed".equals(runtime.getLastCmdDispatchStage()),
                "cmd dispatch: emit failure marks js_dispatch_failed");

        String json = runtime.statsJson();
        check(json.contains("\"cmdProcessedByNative\":0"),
                "cmd dispatch: native never claims SongRequest command execution");
        check(json.contains("\"cmdDispatchedToJs\":1")
                        && json.contains("\"cmdBufferedNativeOnly\":1")
                        && json.contains("\"cmdDispatchFailed\":1")
                        && json.contains("\"cmdReceivedNative\":1")
                        && json.contains("\"cmdQueuedInNativeBatch\":1"),
                "cmd dispatch: statsJson reports exact dispatch counters");

        runtime.beginSession(16L);
        check(runtime.getCmdDispatchedToJsCount() == 0L
                        && runtime.getCmdBufferedNativeOnlyCount() == 0L
                        && runtime.getCmdDispatchFailedCount() == 0L
                        && runtime.getCmdReceivedNativeCount() == 0L
                        && runtime.getCmdQueuedInNativeBatchCount() == 0L
                        && "none".equals(runtime.getLastCmdDispatchStage()),
                "cmd dispatch: new session resets command dispatch telemetry");
    }

    /**
     * Kontrak ACK eksplisit: emit ke WebView BUKAN konfirmasi. Utang efek hanya ditutup
     * oleh ACK yang cocok session+sequence, duplikat ACK idempoten, ACK yang tidak datang
     * kedaluwarsa, dan pergantian sesi tidak boleh memakai ACK sesi lama.
     */
    private static void runJsAckContractTests() {
        // 1) Listener tidak tersedia / emit gagal: event TETAP berutang dan bisa dikirim ulang.
        NativeLiveRuntime runtime = new NativeLiveRuntime();
        runtime.beginSession(7L);
        runtime.setInteractive(false);
        NativeLiveRuntime.Decision claimed = runtime.classifyLive(7L, 90L);
        runtime.resolveExecution(claimed, NativeLiveRuntime.ExecutionOutcome.NO_EXECUTOR, "executor-unavailable");
        check(runtime.isJsOwed(7L, 90L), "ack: fallback starts as JS_OWED");
        check(runtime.recordJsDeliveryFailure(7L, 90L),
                "ack: listener unavailable is recorded as delivery failure");
        check(runtime.isJsOwed(7L, 90L) && !runtime.isJsOwned(7L, 90L),
                "ack: failed dispatch never marks the event finished");
        NativeLiveRuntime.Decision retryAfterFailure = runtime.classifyLive(7L, 90L);
        check(retryAfterFailure.sideEffectsAllowedInJs,
                "ack: failed dispatch stays eligible for a safe JS retry");
        check(runtime.getJsFallbackDeliveryFailedCount() == 1L,
                "ack: delivery failure counter incremented");

        // 2) ACK terlambat: pengiriman sukses belum menutup utang; waktu belum habis.
        check(runtime.markJsAckPending(7L, 90L, 1_000L), "ack: dispatch marks pending ACK");
        check(runtime.isJsAckPending(7L, 90L), "ack: pending ACK observable");
        check(runtime.isJsOwed(7L, 90L) && !runtime.isJsOwned(7L, 90L),
                "ack: successful emit is not treated as confirmation");
        check(runtime.expireJsAckTimeouts(2_000L, NativeLiveRuntime.JS_ACK_TIMEOUT_MS).isEmpty(),
                "ack: pending ACK within the timeout is not expired");
        check(runtime.getJsAckPendingCount() == 1L, "ack: pending ACK retained before timeout");

        // 3) ACK berhasil: hanya ACK eksplisit yang mengubah JS_OWED -> JS_OWNED.
        check(runtime.confirmJsAck(7L, 90L), "ack: explicit ACK confirms delivery");
        check(runtime.isJsOwned(7L, 90L) && !runtime.isJsOwed(7L, 90L),
                "ack: ACK clears the JS obligation");
        check(runtime.getJsAckReceivedCount() == 1L, "ack: ACK counter incremented");
        check(runtime.getJsAckPendingCount() == 0L, "ack: ACK clears pending state");
        NativeLiveRuntime.Decision redelivery = runtime.classifyLive(7L, 90L);
        check(redelivery.mode == NativeLiveRuntime.DeliveryMode.REPLAY_ONLY,
                "ack: confirmed event is display-only on redelivery");
        check(!redelivery.sideEffectsAllowedInJs,
                "ack: confirmed event never repeats TTS/SFX");

        // 4) ACK duplikat idempoten: tidak mengubah state dan tidak memicu efek ulang.
        check(!runtime.confirmJsAck(7L, 90L), "ack: duplicate ACK is not counted twice");
        check(runtime.getJsAckDuplicateCount() == 1L, "ack: duplicate ACK counted as duplicate");
        check(runtime.getJsAckReceivedCount() == 1L, "ack: received counter unchanged by duplicate");
        check(runtime.isJsOwned(7L, 90L), "ack: duplicate ACK keeps JS_OWNED");
        NativeLiveRuntime.Decision afterDuplicate = runtime.classifyLive(7L, 90L);
        check(!afterDuplicate.sideEffectsAllowedInJs,
                "ack: duplicate ACK cannot trigger a second effect");

        // 5) Callback gagal setelah dispatch: pending ACK dicabut, event tetap berutang.
        runtime.setInteractive(false);
        NativeLiveRuntime.Decision claimedCallback = runtime.classifyLive(7L, 91L);
        runtime.resolveExecution(claimedCallback, NativeLiveRuntime.ExecutionOutcome.NO_EXECUTOR, "executor-unavailable");
        check(runtime.markJsAckPending(7L, 91L, 5_000L), "ack: callback failure starts from pending ACK");
        check(runtime.recordJsDeliveryFailure(7L, 91L),
                "ack: callback failure is recorded as delivery failure");
        check(!runtime.isJsAckPending(7L, 91L),
                "ack: callback failure clears pending ACK so retry is immediate");
        check(runtime.isJsOwed(7L, 91L) && !runtime.isJsOwned(7L, 91L),
                "ack: callback failure never marks the event finished");
        check(runtime.confirmJsAck(7L, 91L), "ack: late ACK after failure still confirms the event");
        check(runtime.getJsAckReceivedCount() == 2L, "ack: late ACK counted exactly once");

        // 6) Retry: ACK tidak datang -> kedaluwarsa, tetap JS_OWED, layak dikirim ulang.
        runtime.setInteractive(false);
        NativeLiveRuntime.Decision claimedRetry = runtime.classifyLive(7L, 92L);
        runtime.resolveExecution(claimedRetry, NativeLiveRuntime.ExecutionOutcome.NO_EXECUTOR, "executor-unavailable");
        check(runtime.markJsAckPending(7L, 92L, 10_000L), "ack: retry scenario marks pending ACK");
        java.util.List<String> expired = runtime.expireJsAckTimeouts(
                10_000L + NativeLiveRuntime.JS_ACK_TIMEOUT_MS,
                NativeLiveRuntime.JS_ACK_TIMEOUT_MS
        );
        check(expired.size() == 1 && "7:92".equals(expired.get(0)),
                "ack: missing ACK expires with matching session:sequence key");
        check(runtime.getJsAckTimeoutCount() == 1L, "ack: timeout counter incremented");
        check(runtime.isJsOwed(7L, 92L) && !runtime.isJsOwned(7L, 92L),
                "ack: timed-out ACK never marks the event finished");
        check(runtime.recordJsDeliveryFailure(7L, 92L), "ack: retry records a fresh delivery failure");
        long retriesBeforeRedelivery = runtime.getJsFallbackRetryCount();
        NativeLiveRuntime.Decision retryRedelivery = runtime.classifyLive(7L, 92L);
        check(retryRedelivery.sideEffectsAllowedInJs,
                "ack: timed-out event is redelivered for a bounded retry");
        check(runtime.getJsFallbackRetryCount() == retriesBeforeRedelivery + 1L,
                "ack: redelivery counted as retry");

        // 7) Pergantian sesi: ACK sesi lama tidak boleh menutup utang sesi baru.
        runtime.setInteractive(false);
        NativeLiveRuntime.Decision claimedOld = runtime.classifyLive(7L, 93L);
        runtime.resolveExecution(claimedOld, NativeLiveRuntime.ExecutionOutcome.NO_EXECUTOR, "executor-unavailable");
        check(runtime.markJsAckPending(7L, 93L, 20_000L), "ack: old session marks pending ACK");
        runtime.beginSession(8L);
        check(runtime.getJsAckPendingCount() == 0L, "ack: session change clears pending ACK");
        check(!runtime.confirmJsAck(7L, 93L), "ack: ACK from replaced session is rejected");
        check(runtime.getJsAckStaleCount() == 1L, "ack: stale ACK counter incremented");
        runtime.setInteractive(false);
        NativeLiveRuntime.Decision claimedNew = runtime.classifyLive(8L, 1L);
        runtime.resolveExecution(claimedNew, NativeLiveRuntime.ExecutionOutcome.NO_EXECUTOR, "executor-unavailable");
        check(runtime.markJsAckPending(8L, 1L, 21_000L), "ack: new session marks its own pending ACK");
        check(!runtime.confirmJsAck(7L, 1L), "ack: stale session cannot confirm a new session sequence");
        check(runtime.confirmJsAck(8L, 1L), "ack: new session ACK confirms its own event");
        check(runtime.getJsAckPendingCount() == 0L, "ack: new session pending ACK cleared");

        // ACK untuk event yang bukan fallback JS tidak boleh mengubah ownership native.
        check(!runtime.confirmJsAck(8L, 999L), "ack: unknown sequence ACK is ignored");
        check(runtime.getJsAckReceivedCount() == 1L,
                "ack: ignored ACK does not increment received counter");
        // beginSession(8) mereset telemetri ACK; hanya ACK sesi baru yang dihitung.
        check(runtime.getJsAckDuplicateCount() == 0L && runtime.getJsAckTimeoutCount() == 0L,
                "ack: new session resets ACK telemetry");
        check(runtime.getJsAckStaleCount() == 2L, "ack: stale ACK counter survives session change");
        String stats = runtime.statsJson();
        check(stats.contains("\"jsAckReceived\":1")
                        && stats.contains("\"jsAckDuplicate\":0")
                        && stats.contains("\"jsAckTimeout\":0")
                        && stats.contains("\"jsAckStale\":2")
                        && stats.contains("\"jsAckPending\":0"),
                "ack: statsJson reports honest ACK telemetry");
    }

    private static void check(boolean condition, String message) {
        sAssertions++;
        if (!condition) {
            throw new AssertionError("FAILED: " + message);
        }
    }
}
