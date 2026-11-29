package com.syntxrr.streamtools;

/**
 * NativeSideEffectPolicyTest
 *
 * Pengujian deterministik kebijakan side effect native tanpa Android SDK:
 *   javac -d /tmp/policy app/src/main/java/com/syntxrr/streamtools/NativeSideEffectPolicy.java \
 *         app/src/test/java/com/syntxrr/streamtools/NativeSideEffectPolicyTest.java
 *   java -cp /tmp/policy com.syntxrr.streamtools.NativeSideEffectPolicyTest
 *
 * Fokus: disabled/ignored bukan kegagalan; executor tidak tersedia bukan
 * "sudah dijalankan"; SFX tanpa TTS tetap boleh berjalan.
 */
public final class NativeSideEffectPolicyTest {

    private static int sAssertions = 0;

    public static void main(String[] args) {
        runDisabledRulesAreSuppressedNotFailed();
        runChatRequiresTtsExecutor();
        runGiftPrefersSpeakAndSfx();
        runGiftSfxWithoutTts();
        runIgnoredEventTypesAreSuppressed();
        runNullInputIsIgnored();
        System.out.println("ALL_NATIVE_SIDE_EFFECT_POLICY_TESTS_PASSED assertions=" + sAssertions);
    }

    /** Aturan pengguna mematikan efek: dibisukan sengaja, bukan kegagalan playback. */
    private static void runDisabledRulesAreSuppressedNotFailed() {
        NativeSideEffectPolicy.Action action = NativeSideEffectPolicy.evaluate(
                new NativeSideEffectPolicy.Input()
                        .method("WebcastChatMessage")
                        .rulesEnabled(false)
                        .readChat(true)
                        .hasContent(true)
                        .ttsAvailable(true)
        );
        check(action == NativeSideEffectPolicy.Action.SUPPRESSED_DISABLED,
                "disabled rules suppress without failure");
    }

    /** Chat tanpa TTS siap: JS harus mengambil alih, bukan dianggap sudah dijalankan. */
    private static void runChatRequiresTtsExecutor() {
        NativeSideEffectPolicy.Action noTts = NativeSideEffectPolicy.evaluate(
                new NativeSideEffectPolicy.Input()
                        .method("WebcastChatMessage")
                        .hasContent(true)
                        .ttsAvailable(false)
        );
        check(noTts == NativeSideEffectPolicy.Action.NO_EXECUTOR, "chat without tts needs JS fallback");

        NativeSideEffectPolicy.Action withTts = NativeSideEffectPolicy.evaluate(
                new NativeSideEffectPolicy.Input()
                        .method("WebcastChatMessage")
                        .hasContent(true)
                        .ttsAvailable(true)
        );
        check(withTts == NativeSideEffectPolicy.Action.SPEAK_ONLY, "chat with tts speaks natively");

        NativeSideEffectPolicy.Action emptyContent = NativeSideEffectPolicy.evaluate(
                new NativeSideEffectPolicy.Input()
                        .method("WebcastChatMessage")
                        .hasContent(false)
                        .ttsAvailable(true)
        );
        check(emptyContent == NativeSideEffectPolicy.Action.SUPPRESSED_IGNORED,
                "empty chat content is intentionally ignored");
    }

    /** Gift dengan TTS + SFX terkonfigurasi menjalankan keduanya. */
    private static void runGiftPrefersSpeakAndSfx() {
        NativeSideEffectPolicy.Action action = NativeSideEffectPolicy.evaluate(
                new NativeSideEffectPolicy.Input()
                        .method("WebcastGiftMessage")
                        .hasContent(true)
                        .ttsAvailable(true)
                        .sfxConfigured(true)
                        .soundPoolAvailable(true)
        );
        check(action == NativeSideEffectPolicy.Action.SPEAK_AND_SFX, "gift runs tts and sfx");
    }

    /** TTS tidak tersedia tetapi SFX siap: SFX tetap dijalankan native. */
    private static void runGiftSfxWithoutTts() {
        NativeSideEffectPolicy.Action action = NativeSideEffectPolicy.evaluate(
                new NativeSideEffectPolicy.Input()
                        .method("WebcastGiftMessage")
                        .hasContent(true)
                        .ttsAvailable(false)
                        .sfxConfigured(true)
                        .soundPoolAvailable(true)
        );
        check(action == NativeSideEffectPolicy.Action.SFX_ONLY, "gift sfx works without tts");

        NativeSideEffectPolicy.Action sfxUnconfigured = NativeSideEffectPolicy.evaluate(
                new NativeSideEffectPolicy.Input()
                        .method("WebcastGiftMessage")
                        .hasContent(true)
                        .ttsAvailable(false)
                        .sfxConfigured(false)
                        .soundPoolAvailable(true)
        );
        check(sfxUnconfigured == NativeSideEffectPolicy.Action.NO_EXECUTOR,
                "gift without any executor needs JS fallback");
    }

    /** Tipe event tanpa executor native tidak dianggap gagal. */
    private static void runIgnoredEventTypesAreSuppressed() {
        NativeSideEffectPolicy.Action action = NativeSideEffectPolicy.evaluate(
                new NativeSideEffectPolicy.Input()
                        .method("WebcastLikeMessage")
                        .hasContent(false)
                        .ttsAvailable(true)
        );
        check(action == NativeSideEffectPolicy.Action.SUPPRESSED_IGNORED, "like event ignored natively");

        NativeSideEffectPolicy.Action readGiftOff = NativeSideEffectPolicy.evaluate(
                new NativeSideEffectPolicy.Input()
                        .method("WebcastGiftMessage")
                        .readGift(false)
                        .hasContent(true)
                        .ttsAvailable(true)
        );
        check(readGiftOff == NativeSideEffectPolicy.Action.SUPPRESSED_IGNORED,
                "gift reading disabled by user is ignored, not failed");
    }

    private static void runNullInputIsIgnored() {
        check(NativeSideEffectPolicy.evaluate(null) == NativeSideEffectPolicy.Action.SUPPRESSED_IGNORED,
                "null input ignored safely");
    }

    private static void check(boolean condition, String message) {
        sAssertions++;
        if (!condition) {
            throw new AssertionError("FAILED: " + message);
        }
    }
}
