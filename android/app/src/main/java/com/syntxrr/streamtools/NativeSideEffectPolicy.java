package com.syntxrr.streamtools;

import java.util.Locale;

/**
 * NativeSideEffectPolicy (revisi 26)
 *
 * Logika murni (tanpa dependensi Android) yang memutuskan APA yang harus dijalankan
 * native untuk satu event LIVE, dipisahkan PER EFEK (TTS dan SFX).
 *
 * Mengapa per efek: satu event gift dapat memiliki TTS dan SFX sekaligus. Keberhasilan
 * salah satunya tidak boleh menutupi kegagalan yang lain, dan kegagalan satu efek tidak
 * boleh membuat seluruh event dijalankan ulang oleh JS (itu menggandakan efek yang sudah
 * berhasil). Karena itu rencana eksekusi dan status hasilnya selalu per efek.
 *
 * Status yang dilaporkan ke konsumen:
 *  - EXECUTED       : efek benar-benar dijalankan native.
 *  - FAILED         : executor tersedia tetapi gagal/melempar error.
 *  - NOT_CONFIGURED : efek memang tidak dikonfigurasi/dimatikan pengguna -> bukan kegagalan.
 *  - UNSUPPORTED    : executor tidak tersedia pada perangkat/runtime ini.
 *  - UNKNOWN        : status tidak diketahui (payload lama/tidak dilaporkan) -> tidak boleh
 *                     memicu fallback yang berisiko menggandakan efek.
 */
final class NativeSideEffectPolicy {

    private NativeSideEffectPolicy() {
    }

    /** Aksi agregat tingkat event; dipertahankan untuk kompatibilitas pemanggil lama. */
    enum Action {
        SPEAK_AND_SFX,
        SPEAK_ONLY,
        SFX_ONLY,
        SUPPRESSED_DISABLED,
        SUPPRESSED_IGNORED,
        NO_EXECUTOR
    }

    /** Status satu efek. Wire name: lowercase, mis. "not_configured". */
    enum EffectStatus {
        EXECUTED,
        FAILED,
        NOT_CONFIGURED,
        UNSUPPORTED,
        UNKNOWN;

        String wireName() {
            return name().toLowerCase(Locale.ROOT);
        }
    }

    /** Niat runtime untuk satu efek pada event ini. */
    enum EffectIntent {
        RUN,
        NOT_CONFIGURED,
        UNSUPPORTED
    }

    /** Rencana eksekusi per efek untuk satu event. */
    static final class Plan {
        final boolean handled;
        final boolean suppressed;
        final EffectIntent ttsIntent;
        final EffectIntent sfxIntent;
        final Action legacyAction;

        Plan(
                boolean handled,
                boolean suppressed,
                EffectIntent ttsIntent,
                EffectIntent sfxIntent,
                Action legacyAction
        ) {
            this.handled = handled;
            this.suppressed = suppressed;
            this.ttsIntent = ttsIntent;
            this.sfxIntent = sfxIntent;
            this.legacyAction = legacyAction;
        }

        boolean wantsTts() {
            return ttsIntent == EffectIntent.RUN;
        }

        boolean wantsSfx() {
            return sfxIntent == EffectIntent.RUN;
        }

        /** True bila minimal satu efek dapat dijalankan native. */
        boolean hasRunnableEffect() {
            return wantsTts() || wantsSfx();
        }
    }

    /** Input kebijakan: fakta tentang event dan kesiapan executor. */
    static final class Input {
        String method = "";
        boolean rulesEnabled = true;
        boolean readChat = true;
        boolean readGift = true;
        boolean hasContent = false;
        boolean ttsAvailable = false;
        boolean sfxConfigured = false;
        boolean soundPoolAvailable = false;

        Input method(String value) {
            this.method = value == null ? "" : value;
            return this;
        }

        Input rulesEnabled(boolean value) {
            this.rulesEnabled = value;
            return this;
        }

        Input readChat(boolean value) {
            this.readChat = value;
            return this;
        }

        Input readGift(boolean value) {
            this.readGift = value;
            return this;
        }

        Input hasContent(boolean value) {
            this.hasContent = value;
            return this;
        }

        Input ttsAvailable(boolean value) {
            this.ttsAvailable = value;
            return this;
        }

        Input sfxConfigured(boolean value) {
            this.sfxConfigured = value;
            return this;
        }

        Input soundPoolAvailable(boolean value) {
            this.soundPoolAvailable = value;
            return this;
        }
    }

    /**
     * Menyusun rencana per efek. Efek yang dimatikan pengguna atau tidak dikonfigurasi
     * menghasilkan NOT_CONFIGURED (bukan FAILED), dan executor yang tidak ada menghasilkan
     * UNSUPPORTED (bukan "sudah dijalankan").
     */
    static Plan plan(Input input) {
        if (input == null) {
            return suppressed(Action.SUPPRESSED_IGNORED);
        }
        if (!input.rulesEnabled) {
            return suppressed(Action.SUPPRESSED_DISABLED);
        }

        if ("WebcastChatMessage".equals(input.method)) {
            if (!input.readChat || !input.hasContent) {
                return suppressed(Action.SUPPRESSED_IGNORED);
            }
            EffectIntent tts = input.ttsAvailable ? EffectIntent.RUN : EffectIntent.UNSUPPORTED;
            return new Plan(
                    true,
                    false,
                    tts,
                    EffectIntent.NOT_CONFIGURED,
                    tts == EffectIntent.RUN ? Action.SPEAK_ONLY : Action.NO_EXECUTOR
            );
        }

        if ("WebcastGiftMessage".equals(input.method)) {
            if (!input.readGift) {
                return suppressed(Action.SUPPRESSED_IGNORED);
            }
            EffectIntent tts = input.ttsAvailable ? EffectIntent.RUN : EffectIntent.UNSUPPORTED;
            EffectIntent sfx;
            if (!input.sfxConfigured) {
                sfx = EffectIntent.NOT_CONFIGURED;
            } else if (!input.soundPoolAvailable) {
                sfx = EffectIntent.UNSUPPORTED;
            } else {
                sfx = EffectIntent.RUN;
            }

            Action legacy;
            if (tts == EffectIntent.RUN && sfx == EffectIntent.RUN) {
                legacy = Action.SPEAK_AND_SFX;
            } else if (tts == EffectIntent.RUN) {
                legacy = Action.SPEAK_ONLY;
            } else if (sfx == EffectIntent.RUN) {
                legacy = Action.SFX_ONLY;
            } else {
                legacy = Action.NO_EXECUTOR;
            }
            return new Plan(true, false, tts, sfx, legacy);
        }

        // Tipe event tanpa executor native tidak dianggap gagal.
        return suppressed(Action.SUPPRESSED_IGNORED);
    }

    /** Kompatibilitas: aksi agregat dari rencana per efek. */
    static Action evaluate(Input input) {
        return plan(input).legacyAction;
    }

    private static Plan suppressed(Action action) {
        return new Plan(
                false,
                true,
                EffectIntent.NOT_CONFIGURED,
                EffectIntent.NOT_CONFIGURED,
                action
        );
    }
}
