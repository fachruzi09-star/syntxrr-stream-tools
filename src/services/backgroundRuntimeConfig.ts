/**
 * backgroundRuntimeConfig.ts
 *
 * Pemetaan murni dari pengaturan aplikasi (TTSConfig) ke payload aturan native
 * yang dipakai NativeLiveSideEffectBridge ketika WebView tidak interaktif.
 *
 * Prinsip:
 *  - Tidak ada default yang menimpa pengaturan pengguna: nilai yang tersedia
 *    selalu dipakai, default hanya untuk nilai yang memang tidak ada.
 *  - `readDonations` tidak dipetakan karena runtime native belum memiliki
 *    executor donasi; memetakannya akan memalsukan dukungan.
 */

import type { TTSConfig } from '../types';

/** Kontrak payload `rules` untuk configureBackgroundRuntime (dibaca Rules.fromJson). */
export interface BackgroundRuntimeRules {
  enabled: boolean;
  readChat: boolean;
  readGift: boolean;
  chatTemplate: string;
  giftTemplate: string;
  rate: number;
  pitch: number;
  language: string;
  queue: boolean;
  giftSoundId: string;
}

export interface BackgroundRuntimeConfigInput {
  tts?: Partial<TTSConfig> | null;
  /** ID SFX gift yang dikonfigurasi pengguna; kosong berarti SFX native nonaktif. */
  giftSoundId?: string | null;
  chatTemplate?: string | null;
  giftTemplate?: string | null;
  queue?: boolean;
}

export const DEFAULT_BACKGROUND_CHAT_TEMPLATE = '{nickname}: {content}';
export const DEFAULT_BACKGROUND_GIFT_TEMPLATE = '{nickname} mengirim {giftName} x{repeatCount}';

function nonEmpty(value: string | null | undefined): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, value));
}

/**
 * Membangun aturan native dari pengaturan nyata. Fungsi murni agar dapat diuji
 * tanpa Android: hasilnya harus mencerminkan pilihan pengguna apa adanya.
 */
export function buildBackgroundRuntimeRules(
  input: BackgroundRuntimeConfigInput = {}
): BackgroundRuntimeRules {
  const tts = input.tts ?? {};

  return {
    enabled: tts.enabled !== false,
    readChat: tts.readComments !== false,
    readGift: tts.readGifts !== false,
    chatTemplate: nonEmpty(input.chatTemplate) ?? DEFAULT_BACKGROUND_CHAT_TEMPLATE,
    giftTemplate: nonEmpty(input.giftTemplate) ?? DEFAULT_BACKGROUND_GIFT_TEMPLATE,
    // NativeTtsManager menerima rate/pitch float; di luar rentang ini engine
    // mengabaikan atau memotong nilai, jadi dibatasi di sini.
    rate: clampNumber(tts.rate, 0.5, 2, 1),
    pitch: clampNumber(tts.pitch, 0.5, 2, 1),
    language: nonEmpty(tts.language) ?? 'id-ID',
    queue: input.queue !== false,
    giftSoundId: nonEmpty(input.giftSoundId) ?? '',
  };
}
