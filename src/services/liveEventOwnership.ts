// liveEventOwnership — Isolasi ownership & replay untuk event LIVE (sisi TypeScript)
//
// Modul ini adalah cermin dari NativeLiveRuntime.java. Tujuannya satu: memastikan setiap
// event LIVE memiliki TEPAT SATU owner side effect, sehingga:
//  - event yang sudah dijalankan native saat WebView beku tidak diulang oleh JS (TTS
//    membacakan chat lama), dan
//  - event replay/histori tidak pernah memicu side effect (TTS, SFX, aksi Studio).
//
// Keputusan diambil berdasarkan stempel yang dipasang native pada setiap event
// (nativeDeliveryMode / nativeSideEffectApplied / nativeRuntimeGeneration) dan, untuk
// event tanpa stempel (adapter lama atau simulasi), berdasarkan status interaktif WebView
// serta cursor sesi yang dipantau di sini.
//
// Modul ini bebas side effect dan bebas dependensi agar dapat diuji deterministik.

/** Mode pengiriman event yang dipasang native pada payload. */
export type NativeDeliveryMode =
  | 'live'
  | 'native_executed'
  | 'native_suppressed'
  | 'native_fallback_js'
  | 'replay';

/** Stempel ownership yang dibaca dari payload event native. */
export interface NativeDeliveryStamp {
  sessionId: number | null;
  sequence: number | null;
  mode: NativeDeliveryMode;
  sideEffectApplied: boolean;
  runtimeGeneration: number | null;
}

/** Keputusan untuk satu event. */
export interface SideEffectDecision {
  /** True hanya jika JS adalah owner side effect untuk event ini. */
  runSideEffects: boolean;
  /** True jika event hanya boleh mengubah tampilan/histori. */
  displayOnly: boolean;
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

/** Membaca stempel ownership dari payload event native. */
export function readNativeDeliveryStamp(raw: RawStampCarrier | null | undefined): NativeDeliveryStamp {
  if (!raw || typeof raw !== 'object') {
    return {
      sessionId: null,
      sequence: null,
      mode: 'live',
      sideEffectApplied: false,
      runtimeGeneration: null,
    };
  }
  return {
    sessionId: toPositiveInteger(raw.nativeSessionId),
    sequence: toNonNegativeInteger(raw.nativeSequence),
    mode: normalizeDeliveryMode(raw.nativeDeliveryMode),
    sideEffectApplied: raw.nativeSideEffectApplied === true,
    runtimeGeneration: toPositiveInteger(raw.nativeRuntimeGeneration),
  };
}

/**
 * Tracker ownership event LIVE untuk sisi JS.
 *
 * Semantik (identik dengan NativeLiveRuntime):
 *  - Sesi native yang lebih lama tidak boleh memicu side effect (stale protection).
 *  - Event duplikat (sessionId+sequence sama) tidak pernah memicu side effect dua kali.
 *  - Saat WebView tidak interaktif, native adalah owner: JS hanya menampilkan.
 *  - Setelah kembali ke foreground, backlog background hanya untuk tampilan sampai
 *    catch-up selesai.
 *  - Replay selalu display-only.
 */
export class LiveEventOwnership {
  private sessionId: number | null = null;
  private generation = 1;
  private interactive = true;
  private catchUpPending = false;
  private readonly claimed = new Set<string>();
  private readonly claimOrder: string[] = [];
  private counters = {
    live: 0,
    nativeExecuted: 0,
    nativeSuppressed: 0,
    jsFallback: 0,
    replayOnly: 0,
    duplicate: 0,
    stale: 0,
  };

  /** Memulai sesi baru: cursor sesi diadopsi dan ledger dibersihkan. */
  beginSession(sessionId?: number | null): number {
    this.sessionId = toPositiveInteger(sessionId ?? null);
    this.generation += 1;
    this.claimed.clear();
    this.claimOrder.length = 0;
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
      // Payload lama tanpa stempel: hormati status interaktif WebView.
      if (!this.interactive) {
        this.counters.nativeExecuted += 1;
        return this.decision(false, stamp, 'unstamped-background');
      }
      if (this.catchUpPending) {
        this.counters.replayOnly += 1;
        return this.decision(false, stamp, 'unstamped-catch-up');
      }
      this.counters.live += 1;
      return this.decision(true, stamp, 'unstamped-live');
    }

    if (this.sessionId === null) {
      this.sessionId = sessionId;
    } else if (sessionId < this.sessionId) {
      this.counters.stale += 1;
      return this.decision(false, stamp, 'stale-session');
    } else if (sessionId > this.sessionId) {
      // Sesi native baru (reconnect): mulai generation baru sebelum klasifikasi.
      this.beginSession(sessionId);
    }

    if (this.isClaimed(sessionId, sequence)) {
      this.counters.duplicate += 1;
      return this.decision(false, stamp, 'duplicate');
    }

    // Event yang sudah dijalankan native tidak boleh diulang JS.
    if (stamp.mode === 'native_executed') {
      this.claim(sessionId, sequence);
      this.counters.nativeExecuted += 1;
      return this.decision(false, stamp, 'native-already-executed');
    }
    // Native sengaja membisukan efek (aturan pengguna / tipe tidak ditangani):
    // ini BUKAN kegagalan, jadi JS tidak boleh menjalankan efek yang dimatikan pengguna.
    if (stamp.mode === 'native_suppressed') {
      this.claim(sessionId, sequence);
      this.counters.nativeSuppressed += 1;
      return this.decision(false, stamp, 'native-suppressed');
    }
    if (stamp.mode === 'replay') {
      this.claim(sessionId, sequence);
      this.counters.replayOnly += 1;
      return this.decision(false, stamp, 'replay-payload');
    }

    // Native gagal / executor tidak tersedia: nol efek berjalan di native, sehingga JS
    // WAJIB menjalankannya. Klaim dicatat lebih dulu agar pengiriman ulang tidak
    // menghasilkan efek ganda.
    if (stamp.mode === 'native_fallback_js') {
      this.claim(sessionId, sequence);
      this.counters.jsFallback += 1;
      return this.decision(true, stamp, 'native-fallback-js');
    }

    if (!this.interactive) {
      this.claim(sessionId, sequence);
      this.counters.nativeExecuted += 1;
      return this.decision(false, stamp, 'webview-not-interactive');
    }

    if (this.catchUpPending) {
      this.claim(sessionId, sequence);
      this.counters.replayOnly += 1;
      return this.decision(false, stamp, 'background-backlog');
    }

    this.claim(sessionId, sequence);
    this.counters.live += 1;
    return this.decision(true, stamp, 'live-foreground');
  }

  /** Klasifikasi event replay/histori. Selalu display-only. */
  classifyReplay(stamp: NativeDeliveryStamp): SideEffectDecision {
    this.counters.replayOnly += 1;
    return this.decision(false, stamp, 'replay-display-only');
  }

  snapshot(): {
    generation: number;
    sessionId: number | null;
    interactive: boolean;
    catchUpPending: boolean;
    ledgerSize: number;
    live: number;
    nativeExecuted: number;
    nativeSuppressed: number;
    jsFallback: number;
    replayOnly: number;
    duplicate: number;
    stale: number;
  } {
    return {
      generation: this.generation,
      sessionId: this.sessionId,
      interactive: this.interactive,
      catchUpPending: this.catchUpPending,
      ledgerSize: this.claimed.size,
      ...this.counters,
    };
  }

  private decision(
    runSideEffects: boolean,
    stamp: NativeDeliveryStamp,
    reason: string
  ): SideEffectDecision {
    return {
      runSideEffects,
      displayOnly: !runSideEffects,
      mode: stamp.mode,
      reason,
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
