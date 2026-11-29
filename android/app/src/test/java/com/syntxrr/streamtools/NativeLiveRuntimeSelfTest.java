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
        System.out.println("ALL_NATIVE_LIVE_RUNTIME_TESTS_PASSED assertions=" + sAssertions);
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

        NativeLiveRuntime.Decision backlog = runtime.classifyLive(7L, 22L);
        check(!backlog.sideEffectsAllowedInJs, "catch-up backlog must not run side effects");
        check("background-backlog".equals(backlog.reason), "catch-up backlog reason");

        runtime.finishCatchUp();
        check(!runtime.isCatchUpPending(), "catch-up cleared explicitly");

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

    private static void check(boolean condition, String message) {
        sAssertions++;
        if (!condition) {
            throw new AssertionError("FAILED: " + message);
        }
    }
}
