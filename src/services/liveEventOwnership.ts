// liveEventOwnership — Isolasi ownership & replay untuk event LIVE (sisi TypeScript)
//
// Modul ini adalah cermin dari NativeLiveRuntime.java. Tujuannya satu: memastikan setiap
// event LIVE memiliki TEPAT SATU owner side effect, sehingga:
//  - event yang sudah dijalankan native saat WebView beku tidak diulang oleh JS (TTS
//    membacakan chat lama), dan
//  - event replay/histori tidak pernah memicu side effect (TTS, SFX, aksi Studio).
//
// Revisi 26 mengubah dua hal penting:
//  1. Catch-up TIDAK lagi memblokir event LIVE baru. Catch-up hanya menandai backlog
//     sebagai tampilan/histori; event yang baru tiba dari transport tetap diproses
//     menurut status interaktif dan stempel per efek.
//  2. Keputusan dibuat PER EFEK (TTS dan SFX), bukan per event. Keberhasilan TTS tidak
//     boleh menyembunyikan kegagalan SFX, dan sebaliknya.
//
// Keputusan diambil berdasarkan stempel yang dipasang native pada setiap event
// (nativeDeliveryMode / nativeSideEffectApplied / nativeRuntimeGeneration /
// nativeTtsStatus / nativeSfxStatus) dan, untuk event tanpa stempel (adapter lama atau
// simulasi), berdasarkan status interaktif WebView serta cursor sesi yang dipantau di sini.
//
// Modul ini bebas side effect dan bebas dependensi agar dapat diuji deterministik.

/** Mode pengiriman event yang dipasang native pada payload. */
export type NativeDeliveryMode =
  | 'live'
  | 'native_executed'
  | 'native_suppressed'
  | 'native_fallback_js'
  | 'replay';

/**
 * Status nyata satu efek pada satu event (revisi 26).
 *  - executed       : native benar-benar menjalankan efek ini.
 *  - failed         : native mencoba tetapi gagal (tidak ada efek yang dihasilkan).
 *  - not_configured : efek dimatikan pengguna / tidak dikonfigurasi — bukan kegagalan.
 *  - unsupported    : tidak ada executor native untuk efek ini.
 *  - unknown        : payload tidak menyatakan status (payload lama / native tidak mencoba).
 */
export type NativeEffectStatus =
  | 'executed'
  | 'failed'
  | 'not_configured'
  | 'unsupported'
  | 'unknown';

/** Stempel ownership yang dibaca dari payload event native. */
export interface NativeDeliveryStamp {
  sessionId: number | null;
  sequence: number | null;
  mode: NativeDeliveryMode;
  sideEffectApplied: boolean;
  runtimeGeneration: number | null;
  ttsStatus: NativeEffectStatus;
  sfxStatus: NativeEffectStatus;
}

/** Keputusan untuk satu event, dipisah per efek. */
export interface SideEffectDecision {
  /** True bila JS masih owner untuk minimal satu efek. */
  runSideEffects: boolean;
  /** True bila event hanya boleh mengubah tampilan/histori. */
  displayOnly: boolean;
  /** JS boleh menjalankan TTS untuk event ini. */
  runTts: boolean;
  /** JS boleh menjalankan SFX untuk event ini. */
  runSfx: boolean;
  /** JS boleh menjalankan chat command (Song Request) untuk event LIVE aktif ini, terpisah dari TTS/SFX. */
  runCommands: boolean;
  /** Alias granular untuk konsumen yang memisahkan TTS dan SFX. */
  ttsAllowed: boolean;
  sfxAllowed: boolean;
  ttsReason: string;
  sfxReason: string;
  mode: NativeDeliveryMode;
  reason: string;
  sessionId: number | null;
  sequence: number | null;
}

/** Kapasitas ledger idempotensi (bounded, in-memory), sama dengan sisi native. */
export const OWNERSHIP_LEDGER_CAPACITY = 1024;

type RawStampCarrier = {
  nativeSessionId?: unknown;
  nativeSequence?: unknown;
  nativeDeliveryMode?: unknown;
  nativeSideEffectApplied?: unknown;
  nativeRuntimeGeneration?: unknown;
  nativeTtsStatus?: unknown;
  nativeSfxStatus?: unknown;
};

function toPositiveInteger(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return null;
  }
  const truncated = Math.trunc(value);
  return truncated > 0 ? truncated : null;
}

function toNonNegativeInteger(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return null;
  }
  const truncated = Math.trunc(value);
  return truncated >= 0 ? truncated : null;
}

/**
 * Normalisasi mode pengiriman. Nilai tak dikenal diperlakukan sebagai 'live' agar
 * kompatibilitas adapter lama tetap aman (perilaku sama seperti sebelum perubahan).
 */
export function normalizeDeliveryMode(raw: unknown): NativeDeliveryMode {
  if (raw === 'native_executed') {
    return 'native_executed';
  }
  if (raw === 'native_suppressed') {
    return 'native_suppressed';
  }
  if (raw === 'native_fallback_js') {
    return 'native_fallback_js';
  }
  if (raw === 'replay') {
    return 'replay';
  }
  return 'live';
}

/** Normalisasi status per efek; field yang tidak ada berarti UNKNOWN (payload lama). */
export function normalizeEffectStatus(raw: unknown): NativeEffectStatus {
  if (raw === 'executed') {
    return 'executed';
  }
  if (raw === 'failed') {
    return 'failed';
  }
  if (raw === 'not_configured') {
    return 'not_configured';
  }
  if (raw === 'unsupported') {
    return 'unsupported';
  }
  return 'unknown';
}

/** Membaca stempel ownership dari payload event native. */
export function readNativeDeliveryStamp(raw: RawStampCarrier | null | undefined): NativeDeliveryStamp {
  if (!raw || typeof raw !== 'object') {
    return {
      sessionId: null,
      sequence: null,
      mode: 'live',
      sideEffectApplied: false,
      runtimeGeneration: null,
      ttsStatus: 'unknown',
      sfxStatus: 'unknown',
    };
  }
  return {
    sessionId: toPositiveInteger(raw.nativeSessionId),
    sequence: toNonNegativeInteger(raw.nativeSequence),
    mode: normalizeDeliveryMode(raw.nativeDeliveryMode),
    sideEffectApplied: raw.nativeSideEffectApplied === true,
    runtimeGeneration: toPositiveInteger(raw.nativeRuntimeGeneration),
    ttsStatus: normalizeEffectStatus(raw.nativeTtsStatus),
    sfxStatus: normalizeEffectStatus(raw.nativeSfxStatus),
  };
}

/**
 * Apakah JS masih memegang efek ini.
 *
 * `nativeMayHaveExecuted` menandai mode di mana native SUDAH/ mungkin sudah menjalankan
 * efek (native_executed). Pada mode itu status UNKNOWN tidak boleh memicu fallback karena
 * dapat menggandakan efek yang sudah diputar. Pada mode di mana native dijamin tidak
 * menjalankan efek (live, native_fallback_js) status UNKNOWN berarti "native tidak
 * mencoba", sehingga JS tetap owner.
 *
 * not_configured selalu berarti efek dimatikan/diabaikan secara sengaja: bukan kegagalan,
 * jadi JS tidak boleh menjalankannya.
 */
function effectOwnedByJs(status: NativeEffectStatus, nativeMayHaveExecuted: boolean): boolean {
  if (status === 'executed' || status === 'not_configured') {
    return false;
  }
  if (status === 'unknown') {
    return !nativeMayHaveExecuted;
  }
  // failed | unsupported: native tidak menghasilkan efek apa pun.
  return true;
}

/**
 * Tracker ownership event LIVE untuk sisi JS.
 *
 * Semantik (identik dengan NativeLiveRuntime):
 *  - Sesi native yang lebih lama tidak boleh memicu side effect (stale protection).
 *  - Event duplikat (sessionId+sequence sama) tidak pernah memicu side effect dua kali.
 *  - Saat WebView tidak interaktif, native adalah owner: JS hanya menampilkan.
 *  - Event LIVE baru SELALU diproses walau catch-up masih pending.
 *  - Catch-up hanya ditutup setelah backlog benar-benar diserahkan (live atau replay)
 *    dan dikonfirmasi — bukan oleh timer.
 *  - Replay selalu display-only.
 */
export class LiveEventOwnership {
  private sessionId: number | null = null;
  private generation = 1;
  private interactive = true;
  private catchUpPending = false;
  private readonly claimed = new Set<string>();
  private readonly claimOrder: string[] = [];
  private readonly delivered = new Set<string>();
  private readonly deliveredOrder: string[] = [];
  private deliveredThrough = 0;
  private counters = {
    live: 0,
    nativeExecuted: 0,
    nativeSuppressed: 0,
    jsFallback: 0,
    replayOnly: 0,
    duplicate: 0,
    stale: 0,
    partialFallback: 0,
  };

  /** Memulai sesi baru: cursor sesi diadopsi dan ledger dibersihkan. */
  beginSession(sessionId?: number | null): number {
    this.sessionId = toPositiveInteger(sessionId ?? null);
    this.generation += 1;
    this.claimed.clear();
    this.claimOrder.length = 0;
    this.delivered.clear();
    this.deliveredOrder.length = 0;
    this.deliveredThrough = 0;
    this.catchUpPending = false;
    return this.generation;
  }

  getSessionGeneration(): number {
    return this.generation;
  }

  getCurrentSessionId(): number | null {
    return this.sessionId;
  }

  isInteractive(): boolean {
    return this.interactive;
  }

  isCatchUpPending(): boolean {
    return this.catchUpPending;
  }

  /** Sequence tertinggi yang sudah diserahkan ke konsumen tampilan. */
  getDeliveredThrough(): number {
    return this.deliveredThrough;
  }

  /**
   * Menandai WebView interaktif atau tidak. Transisi ke foreground menyalakan catch-up
   * sehingga backlog yang terekam saat background tidak dijalankan ulang oleh JS.
   */
  setInteractive(interactive: boolean): void {
    if (this.interactive === interactive) {
      return;
    }
    this.interactive = interactive;
    if (interactive) {
      this.catchUpPending = true;
    }
  }

  /** Menandai catch-up backlog selesai; event LIVE berikutnya kembali dimiliki JS. */
  finishCatchUp(): void {
    this.catchUpPending = false;
  }

  /**
   * Menutup catch-up HANYA bila seluruh backlog sudah diserahkan ke konsumen tampilan.
   * Timer/grace bukan bukti backlog selesai, jadi keputusan selalu memakai cursor.
   *
   * @returns true bila catch-up ditutup oleh pemanggilan ini.
   */
  finishCatchUpIfDelivered(latestBufferedSequence: number): boolean {
    if (!this.catchUpPending) {
      return false;
    }
    if (latestBufferedSequence > this.deliveredThrough) {
      return false;
    }
    this.catchUpPending = false;
    return true;
  }

  /**
   * Mencatat bahwa satu event sudah diserahkan ke konsumen tampilan (live maupun replay).
   * Pemanggil WAJIB memanggilnya untuk event yang diproses maupun yang dilewati, sehingga
   * replay yang gagal tidak pernah menahan event LIVE berikutnya.
   */
  noteDelivered(sessionId: number | null, sequence: number | null): void {
    if (sessionId === null || sequence === null) {
      return;
    }
    if (this.sessionId !== null && sessionId < this.sessionId) {
      return;
    }
    if (sequence > this.deliveredThrough) {
      this.deliveredThrough = sequence;
    }
    const key = `${sessionId}:${sequence}`;
    if (this.delivered.has(key)) {
      return;
    }
    this.delivered.add(key);
    this.deliveredOrder.push(key);
    while (this.deliveredOrder.length > OWNERSHIP_LEDGER_CAPACITY) {
      const evicted = this.deliveredOrder.shift();
      if (evicted !== undefined) {
        this.delivered.delete(evicted);
      }
    }
  }

  isClaimed(sessionId: number | null, sequence: number | null): boolean {
    if (sessionId === null || sequence === null) {
      return false;
    }
    return this.claimed.has(`${sessionId}:${sequence}`);
  }

  /** Klasifikasi event LIVE yang baru diterima. */
  classifyLive(stamp: NativeDeliveryStamp): SideEffectDecision {
    const { sessionId, sequence } = stamp;

    if (sessionId === null || sequence === null) {
      // Payload lama tanpa stempel: hormati status interaktif WebView untuk TTS/SFX,
      // namun chat command LIVE tetap diizinkan saat background.
      if (!this.interactive) {
        this.counters.nativeExecuted += 1;
        return this.decide(stamp, false, false, 'unstamped-background', 'unstamped-background', true);
      }
      this.counters.live += 1;
      return this.decide(stamp, true, true, 'unstamped-live', 'unstamped-live', true);
    }

    if (this.sessionId === null) {
      this.sessionId = sessionId;
    } else if (sessionId < this.sessionId) {
      this.counters.stale += 1;
      return this.decide(stamp, false, false, 'stale-session', 'stale-session', false);
    } else if (sessionId > this.sessionId) {
      // Sesi native baru (reconnect): mulai generation baru sebelum klasifikasi.
      this.beginSession(sessionId);
    }

    // Event yang diklasifikasikan LIVE memang diserahkan ke konsumen tampilan, jadi cursor
    // pengiriman maju di sini — sama seperti NativeLiveRuntime.classifyLive. Tanpa ini,
    // catch-up tidak akan pernah bisa ditutup oleh cursor yang nyata.
    this.noteDelivered(sessionId, sequence);

    if (this.isClaimed(sessionId, sequence)) {
      this.counters.duplicate += 1;
      return this.decide(stamp, false, false, 'duplicate', 'duplicate', false);
    }

    // Event yang sudah dijalankan native tidak boleh diulang JS, tetapi status per efek
    // tetap menentukan apakah ada efek yang GAGAL dan boleh diambil alih dengan aman.
    if (stamp.mode === 'native_executed') {
      const runTts = effectOwnedByJs(stamp.ttsStatus, true);
      const runSfx = effectOwnedByJs(stamp.sfxStatus, true);
      this.claim(sessionId, sequence);
      if (runTts || runSfx) {
        this.counters.partialFallback += 1;
        return this.decide(stamp, runTts, runSfx, 'native-partial-fallback', 'native-partial-fallback', true);
      }
      this.counters.nativeExecuted += 1;
      return this.decide(stamp, false, false, 'native-already-executed', 'native-already-executed', true);
    }
    // Native sengaja membisukan efek (aturan pengguna / tipe tidak ditangani):
    // ini BUKAN kegagalan, jadi JS tidak boleh menjalankan efek yang dimatikan pengguna.
    // Chat command (Song Request) tetap dieksekusi karena bukan efek TTS/SFX.
    if (stamp.mode === 'native_suppressed') {
      this.claim(sessionId, sequence);
      this.counters.nativeSuppressed += 1;
      return this.decide(stamp, false, false, 'native-suppressed', 'native-suppressed', true);
    }
    if (stamp.mode === 'replay') {
      this.claim(sessionId, sequence);
      this.counters.replayOnly += 1;
      return this.decide(stamp, false, false, 'replay-payload', 'replay-payload', false);
    }

    // Native melaporkan nol efek berjalan (gagal / executor tidak tersedia), sehingga JS
    // WAJIB mengambil alih efek yang belum menghasilkan apa pun. Efek yang dimatikan
    // pengguna (not_configured) tetap tidak dijalankan. Klaim dicatat lebih dulu agar
    // pengiriman ulang tidak menghasilkan efek ganda.
    if (stamp.mode === 'native_fallback_js') {
      const runTts = effectOwnedByJs(stamp.ttsStatus, false);
      const runSfx = effectOwnedByJs(stamp.sfxStatus, false);
      this.claim(sessionId, sequence);
      if (runTts || runSfx) {
        this.counters.jsFallback += 1;
      } else {
        this.counters.nativeSuppressed += 1;
      }
      return this.decide(stamp, runTts, runSfx, 'native-fallback-js', 'native-fallback-js', true);
    }

    if (!this.interactive) {
      this.claim(sessionId, sequence);
      this.counters.nativeExecuted += 1;
      return this.decide(stamp, false, false, 'webview-not-interactive', 'webview-not-interactive', true);
    }

    // Revisi 26: event LIVE baru tetap diproses walau catch-up masih pending. Catch-up
    // hanya berlaku untuk backlog, bukan untuk event yang baru tiba dari transport.
    const runTts = effectOwnedByJs(stamp.ttsStatus, false);
    const runSfx = effectOwnedByJs(stamp.sfxStatus, false);
    this.claim(sessionId, sequence);
    if (!runTts && !runSfx) {
      this.counters.nativeSuppressed += 1;
      return this.decide(stamp, false, false, 'live-no-effect-needed', 'live-no-effect-needed', true);
    }
    if (this.catchUpPending) {
      this.counters.live += 1;
      return this.decide(stamp, runTts, runSfx, 'live-during-catch-up', 'live-during-catch-up', true);
    }
    this.counters.live += 1;
    return this.decide(stamp, runTts, runSfx, 'live-foreground', 'live-foreground', true);
  }

  /** Klasifikasi event replay/histori. Selalu display-only dan tidak memicu command. */
  classifyReplay(stamp: NativeDeliveryStamp): SideEffectDecision {
    this.counters.replayOnly += 1;
    return this.decide(stamp, false, false, 'replay-display-only', 'replay-display-only', false);
  }

  snapshot(): {
    generation: number;
    sessionId: number | null;
    interactive: boolean;
    catchUpPending: boolean;
    deliveredThrough: number;
    ledgerSize: number;
    live: number;
    nativeExecuted: number;
    nativeSuppressed: number;
    jsFallback: number;
    replayOnly: number;
    duplicate: number;
    stale: number;
    partialFallback: number;
  } {
    return {
      generation: this.generation,
      sessionId: this.sessionId,
      interactive: this.interactive,
      catchUpPending: this.catchUpPending,
      deliveredThrough: this.deliveredThrough,
      ledgerSize: this.claimed.size,
      ...this.counters,
    };
  }

  private decide(
    stamp: NativeDeliveryStamp,
    runTts: boolean,
    runSfx: boolean,
    ttsReason: string,
    sfxReason: string,
    runCommands: boolean
  ): SideEffectDecision {
    const runSideEffects = runTts || runSfx;
    return {
      runSideEffects,
      displayOnly: !runSideEffects,
      runTts,
      runSfx,
      runCommands,
      ttsAllowed: runTts,
      sfxAllowed: runSfx,
      ttsReason: runTts ? ttsReason : `${ttsReason}:tts-not-owned`,
      sfxReason: runSfx ? sfxReason : `${sfxReason}:sfx-not-owned`,
      mode: stamp.mode,
      // Alasan agregat: bila hanya satu efek dimiliki JS, sebutkan itu eksplisit agar
      // log/diagnostik tidak menyiratkan seluruh event dijalankan ulang.
      reason: runTts && runSfx ? ttsReason : runSideEffects ? `${ttsReason}:partial` : ttsReason,
      sessionId: stamp.sessionId,
      sequence: stamp.sequence,
    };
  }

  private claim(sessionId: number | null, sequence: number | null): void {
    if (sessionId === null || sequence === null) {
      return;
    }
    const key = `${sessionId}:${sequence}`;
    if (this.claimed.has(key)) {
      return;
    }
    this.claimed.add(key);
    this.claimOrder.push(key);
    while (this.claimOrder.length > OWNERSHIP_LEDGER_CAPACITY) {
      const evicted = this.claimOrder.shift();
      if (evicted !== undefined) {
        this.claimed.delete(evicted);
      }
    }
  }
}
