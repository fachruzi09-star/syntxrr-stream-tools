package com.syntxrr.streamtools;

/**
 * NativeSideEffectPolicyTest (revisi 26)
 *
 * Pengujian deterministik kebijakan side effect native PER EFEK tanpa Android SDK:
 *   javac -d /tmp/policy app/src/main/java/com/syntxrr/streamtools/NativeSideEffectPolicy.java \
 *         app/src/test/java/com/syntxrr/streamtools/NativeSideEffectPolicyTest.java
 *   java -cp /tmp/policy com.syntxrr.streamtools.NativeSideEffectPolicyTest
 *
 * Fokus: keberhasilan satu efek tidak menutupi kegagalan efek lain; efek yang dimatikan
 * pengguna atau tidak dikonfigurasi bukan kegagalan; executor yang tidak ada menjadi
 * UNSUPPORTED (bukan "sudah dijalankan"); nama wire status tetap stabil.
 */
public final class NativeSideEffectPolicyTest {

    private static int sAssertions = 0;

    public static void main(String[] args) {
        runTtsAndSfxExecutable();
        runTtsExecutableSfxNotConfigured();
        runTtsUnavailableSfxExecutable();
        runBothUnavailable();
        runSoundPoolUnavailable();
        runChatTtsOnly();
        runDisabledRulesAreNotFailures();
        runIgnoredEventTypesAreNotFailures();
        runWireNames();
        runLegacyActionCompatibility();
        System.out.println("ALL_NATIVE_SIDE_EFFECT_POLICY_TESTS_PASSED assertions=" + sAssertions);
    }

    private static NativeSideEffectPolicy.Input gift() {
        return new NativeSideEffectPolicy.Input()
                .method("WebcastGiftMessage")
                .hasContent(true);
    }

    /** TTS dan SFX tersedia: keduanya dijalankan native. */
    private static void runTtsAndSfxExecutable() {
        NativeSideEffectPolicy.Plan plan = NativeSideEffectPolicy.plan(
                gift().ttsAvailable(true).sfxConfigured(true).soundPoolAvailable(true)
        );
        check(plan.handled, "both: event handled");
        check(!plan.suppressed, "both: not suppressed");
        check(plan.ttsIntent == NativeSideEffectPolicy.EffectIntent.RUN, "both: tts runs");
        check(plan.sfxIntent == NativeSideEffectPolicy.EffectIntent.RUN, "both: sfx runs");
        check(plan.wantsTts() && plan.wantsSfx(), "both: both effects wanted");
        check(plan.hasRunnableEffect(), "both: has runnable effect");
        check(plan.legacyAction == NativeSideEffectPolicy.Action.SPEAK_AND_SFX, "both: legacy action");
    }

    /** TTS tersedia, SFX tidak dikonfigurasi: SFX bukan kegagalan. */
    private static void runTtsExecutableSfxNotConfigured() {
        NativeSideEffectPolicy.Plan plan = NativeSideEffectPolicy.plan(
                gift().ttsAvailable(true).sfxConfigured(false).soundPoolAvailable(true)
        );
        check(plan.ttsIntent == NativeSideEffectPolicy.EffectIntent.RUN, "sfx-not-configured: tts runs");
        check(plan.sfxIntent == NativeSideEffectPolicy.EffectIntent.NOT_CONFIGURED,
                "sfx-not-configured: sfx not a failure");
        check(!plan.wantsSfx(), "sfx-not-configured: sfx not run");
        check(plan.legacyAction == NativeSideEffectPolicy.Action.SPEAK_ONLY, "sfx-not-configured: legacy action");
    }

    /** TTS tidak tersedia (gagal/executor hilang), SFX tersedia: SFX tetap dijalankan. */
    private static void runTtsUnavailableSfxExecutable() {
        NativeSideEffectPolicy.Plan plan = NativeSideEffectPolicy.plan(
                gift().ttsAvailable(false).sfxConfigured(true).soundPoolAvailable(true)
        );
        check(plan.ttsIntent == NativeSideEffectPolicy.EffectIntent.UNSUPPORTED, "tts-unavailable: tts unsupported");
        check(plan.sfxIntent == NativeSideEffectPolicy.EffectIntent.RUN, "tts-unavailable: sfx still runs");
        check(plan.hasRunnableEffect(), "tts-unavailable: event not discarded");
        check(plan.legacyAction == NativeSideEffectPolicy.Action.SFX_ONLY, "tts-unavailable: legacy action");
    }

    /** Kedua efek tidak tersedia: event tidak dianggap sukses, JS boleh mengambil alih. */
    private static void runBothUnavailable() {
        NativeSideEffectPolicy.Plan plan = NativeSideEffectPolicy.plan(
                gift().ttsAvailable(false).sfxConfigured(true).soundPoolAvailable(false)
        );
        check(!plan.hasRunnableEffect(), "both-unavailable: nothing runnable");
        check(plan.ttsIntent == NativeSideEffectPolicy.EffectIntent.UNSUPPORTED, "both-unavailable: tts unsupported");
        check(plan.sfxIntent == NativeSideEffectPolicy.EffectIntent.UNSUPPORTED, "both-unavailable: sfx unsupported");
        check(plan.legacyAction == NativeSideEffectPolicy.Action.NO_EXECUTOR, "both-unavailable: legacy action");
        check(!plan.suppressed, "both-unavailable: failure is not suppression");
    }

    /** SFX dikonfigurasi tetapi SoundPool tidak tersedia: UNSUPPORTED, bukan NOT_CONFIGURED. */
    private static void runSoundPoolUnavailable() {
        NativeSideEffectPolicy.Plan plan = NativeSideEffectPolicy.plan(
                gift().ttsAvailable(true).sfxConfigured(true).soundPoolAvailable(false)
        );
        check(plan.sfxIntent == NativeSideEffectPolicy.EffectIntent.UNSUPPORTED, "soundpool-missing: sfx unsupported");
        check(plan.ttsIntent == NativeSideEffectPolicy.EffectIntent.RUN, "soundpool-missing: tts unaffected");
        check(plan.legacyAction == NativeSideEffectPolicy.Action.SPEAK_ONLY, "soundpool-missing: legacy action");
    }

    /** Chat: hanya TTS, SFX tidak pernah dikonfigurasi untuk chat. */
    private static void runChatTtsOnly() {
        NativeSideEffectPolicy.Plan plan = NativeSideEffectPolicy.plan(
                new NativeSideEffectPolicy.Input().method("WebcastChatMessage").hasContent(true).ttsAvailable(true)
        );
        check(plan.ttsIntent == NativeSideEffectPolicy.EffectIntent.RUN, "chat: tts runs");
        check(plan.sfxIntent == NativeSideEffectPolicy.EffectIntent.NOT_CONFIGURED, "chat: sfx not configured");
        check(plan.legacyAction == NativeSideEffectPolicy.Action.SPEAK_ONLY, "chat: legacy action");
    }

    /** Aturan dimatikan pengguna: SUPPRESSED_DISABLED, bukan kegagalan playback. */
    private static void runDisabledRulesAreNotFailures() {
        NativeSideEffectPolicy.Plan plan = NativeSideEffectPolicy.plan(
                gift().rulesEnabled(false).ttsAvailable(true).sfxConfigured(true).soundPoolAvailable(true)
        );
        check(!plan.handled, "disabled: not handled");
        check(plan.suppressed, "disabled: suppressed");
        check(!plan.hasRunnableEffect(), "disabled: nothing runs");
        check(plan.legacyAction == NativeSideEffectPolicy.Action.SUPPRESSED_DISABLED, "disabled: legacy action");
    }

    /** Tipe event tanpa executor native atau konten kosong: SUPPRESSED_IGNORED. */
    private static void runIgnoredEventTypesAreNotFailures() {
        NativeSideEffectPolicy.Plan unknown = NativeSideEffectPolicy.plan(
                new NativeSideEffectPolicy.Input().method("WebcastLikeMessage").hasContent(true)
        );
        check(unknown.suppressed, "ignored-type: suppressed");
        check(unknown.legacyAction == NativeSideEffectPolicy.Action.SUPPRESSED_IGNORED, "ignored-type: legacy action");

        NativeSideEffectPolicy.Plan emptyChat = NativeSideEffectPolicy.plan(
                new NativeSideEffectPolicy.Input().method("WebcastChatMessage").hasContent(false).ttsAvailable(true)
        );
        check(emptyChat.suppressed, "empty-chat: suppressed");
        check(emptyChat.legacyAction == NativeSideEffectPolicy.Action.SUPPRESSED_IGNORED, "empty-chat: legacy action");

        NativeSideEffectPolicy.Plan giftDisabled = NativeSideEffectPolicy.plan(gift().readGift(false));
        check(giftDisabled.suppressed, "gift-disabled: suppressed");
    }

    /** Nama wire status harus stabil karena dikonsumsi TypeScript. */
    private static void runWireNames() {
        check("executed".equals(NativeSideEffectPolicy.EffectStatus.EXECUTED.wireName()), "wire: executed");
        check("failed".equals(NativeSideEffectPolicy.EffectStatus.FAILED.wireName()), "wire: failed");
        check("not_configured".equals(NativeSideEffectPolicy.EffectStatus.NOT_CONFIGURED.wireName()),
                "wire: not_configured");
        check("unsupported".equals(NativeSideEffectPolicy.EffectStatus.UNSUPPORTED.wireName()), "wire: unsupported");
        check("unknown".equals(NativeSideEffectPolicy.EffectStatus.UNKNOWN.wireName()), "wire: unknown");
    }

    /** evaluate() lama harus tetap konsisten dengan plan() per efek. */
    private static void runLegacyActionCompatibility() {
        NativeSideEffectPolicy.Input input = gift().ttsAvailable(true).sfxConfigured(true).soundPoolAvailable(true);
        check(NativeSideEffectPolicy.evaluate(input) == NativeSideEffectPolicy.plan(input).legacyAction,
                "legacy: evaluate mirrors plan");
        check(NativeSideEffectPolicy.evaluate(null) == NativeSideEffectPolicy.Action.SUPPRESSED_IGNORED,
                "legacy: null input suppressed");
    }

    private static void check(boolean condition, String message) {
        sAssertions++;
        if (!condition) {
            throw new AssertionError("FAILED: " + message);
        }
    }
}
