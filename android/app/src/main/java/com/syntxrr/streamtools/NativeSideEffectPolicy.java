package com.syntxrr.streamtools;

/**
 * NativeSideEffectPolicy
 *
 * Logika murni (tanpa dependensi Android) yang memutuskan APA yang harus dijalankan
 * native untuk satu event LIVE, dan apakah ketiadaan eksekusi berarti:
 *  - sengaja dibisukan (aturan pengguna / tipe event diabaikan), atau
 *  - gagal karena executor tidak tersedia.
 *
 * Pemisahan ini penting: kegagalan tidak boleh dipalsukan menjadi "sudah dijalankan
 * native" (side effect hilang), dan pembisuan yang disengaja tidak boleh dianggap
 * kegagalan yang memicu eksekusi ulang di JS.
 */
final class NativeSideEffectPolicy {

    /** Rencana eksekusi untuk satu event. */
    enum Action {
        /** TTS + SFX gift. */
        SPEAK_AND_SFX,
        /** Hanya TTS. */
        SPEAK_ONLY,
        /** Hanya SFX gift. */
        SFX_ONLY,
        /** Aturan pengguna mematikan side effect native. */
        SUPPRESSED_DISABLED,
        /** Tipe event tidak ditangani native atau kontennya kosong. */
        SUPPRESSED_IGNORED,
        /** Tidak ada executor yang siap: JS harus mengambil alih. */
        NO_EXECUTOR
    }

    /** Masukan kebijakan; seluruhnya nilai polos agar mudah diuji. */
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

    private NativeSideEffectPolicy() {
    }

    static Action evaluate(Input input) {
        if (input == null) {
            return Action.SUPPRESSED_IGNORED;
        }
        if (!input.rulesEnabled) {
            // Pengguna mematikan side effect native: bukan kegagalan, bukan alasan retry.
            return Action.SUPPRESSED_DISABLED;
        }

        String method = input.method == null ? "" : input.method;
        if ("WebcastChatMessage".equals(method)) {
            if (!input.readChat || !input.hasContent) {
                return Action.SUPPRESSED_IGNORED;
            }
            return input.ttsAvailable ? Action.SPEAK_ONLY : Action.NO_EXECUTOR;
        }

        if ("WebcastGiftMessage".equals(method)) {
            if (!input.readGift) {
                return Action.SUPPRESSED_IGNORED;
            }
            boolean canSpeak = input.ttsAvailable;
            boolean canPlaySfx = input.sfxConfigured && input.soundPoolAvailable;
            if (canSpeak && canPlaySfx) {
                return Action.SPEAK_AND_SFX;
            }
            if (canSpeak) {
                return Action.SPEAK_ONLY;
            }
            if (canPlaySfx) {
                return Action.SFX_ONLY;
            }
            return Action.NO_EXECUTOR;
        }

        // Tipe event lain (like, follow, member, viewer count) tidak punya executor native.
        return Action.SUPPRESSED_IGNORED;
    }
}
