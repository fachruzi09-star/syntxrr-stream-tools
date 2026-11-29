# SYNTXRR STREAM — Capability Matrix Runtime Background (Revisi 25)

Matriks ini disusun dari kode yang benar-benar ada di repositori, bukan dari asumsi.
Kolom "WebView beku" berarti WebView tidak interaktif/ter-suspend, sementara proses
aplikasi dan `CompanionService` masih hidup.

| Elemen | Pemilik saat ini | Berjalan saat WebView beku | Implementasi sumber | Status |
| --- | --- | --- | --- | --- |
| TTS (baca chat/gift) | Native | Ya, bila `enabled` + `readChat`/`readGift` aktif | `NativeLiveSideEffectBridge.executeNativeSideEffects()` → `NativeTtsManager.speak()`; keputusan di `NativeSideEffectPolicy` | Terimplementasi |
| SFX gift (soundboard native) | Native | Ya, hanya bila `giftSoundId` dikonfigurasi | `NativeSoundPoolManager.playSynthSound()` | Parsial — aplikasi belum menyimpan `giftSoundId`, sehingga native melaporkan `SUPPRESSED_IGNORED` (bukan gagal, bukan klaim palsu) |
| Soundboard panel Studio (Web Audio) | WebView | Tidak | `src/services/soundboardEngine.ts` (AudioContext) | Tidak didukung di background (tidak dipalsukan) |
| Pemutaran musik | Native | Ya, untuk lagu yang sudah mulai diputar | `NativeMusicPlayer` (MediaPlayer + MediaSession, `FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK`) | Terimplementasi |
| Antrean & perintah Song Request | WebView | Tidak (antrean, pencarian, penjadwalan di JS) | `src/services/songRequest*.ts` | Parsial — playback berlanjut native, pemilihan lagu berikutnya butuh WebView |
| Kontrol Floating HUD | Native | Ya | `FloatingHudManager` + listener di `FloatingCompanionPlugin` (`soundboard.play`, `music.toggle`, `music.mute`, `music.volume`, `mixer.sfx`, `mic.mute`, `chat.tab`) | Terimplementasi — `music.next` sengaja hanya menampilkan status menunggu karena antrean dimiliki JS, jadi HUD tidak menampilkan status playback palsu |
| Aksi Studio yang dipicu event | WebView | Tidak | Consumer event di `src/services/*` (eventBus, studio renderer) | Tidak didukung di background (replay display-only) |
| Elemen Studio visual-only | WebView | Tidak | Renderer React/Canvas di `src/` | Tidak didukung di background |

## Catatan kepemilikan event

- Native hanya menjalankan efek yang benar-benar berhasil; stempel `native_executed`
  dipasang setelah eksekusi sukses.
- Kegagalan atau executor tidak tersedia menghasilkan `native_fallback_js`, sehingga JS
  menjalankan efek tepat satu kali (klaim dicatat sebelum eksekusi).
- Aturan pengguna yang mematikan efek menghasilkan `native_suppressed`: JS tidak
  menjalankan efek yang dimatikan, dan ini bukan dihitung sebagai kegagalan playback.
- Replay selalu display-only dan tidak mengklaim kepemilikan event.

## Prasyarat runtime

- `CompanionService` (foreground service) harus aktif agar proses native tetap hidup.
- Konfigurasi aturan dikirim lewat `configureBackgroundRuntime()` dari
  `applyBackgroundRuntimeSettings()` setiap `ttsService.updateConfig()` berubah.
