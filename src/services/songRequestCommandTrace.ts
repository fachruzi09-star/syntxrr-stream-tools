/**
 * songRequestCommandTrace.ts
 *
 * Laporan diagnostik ringkas untuk menjawab satu pertanyaan: di tahap mana perintah
 * Song Request berhenti ketika TikTok di foreground dan SYNTXRR di background (Mode A)?
 *
 * Sifat modul ini:
 *  - Diagnostik saja. Tidak mengubah ownership, replay policy, katalog, atau playback.
 *  - Tidak mengirim apa pun ke jaringan dan tidak menulis penyimpanan.
 *  - Hanya memuat kategori perintah, status, penghitung, timestamp, dan sequence.
 *    Teks chat, cookie, sesi TikTok, API key, dan URL stream tidak pernah dimasukkan.
 */

import { getMusicStatus } from './nativeAudioBridge';
import {
  getBackgroundRuntimeStats,
  type NativeCommandDispatchTelemetry,
} from './nativeCompanionBridge';
import {
  songRequestEngine,
  type SongRequestCommandDiagnostic,
  type SongRequestCommandStage,
} from './songRequestEngine';
import {
  tiktokLiveConnector,
  type TikTokCommandPipelineTrace,
  type TikTokCommandTraceCounters,
} from './tiktokLiveConnector';

export type ModeACommandStageId =
  | 'native_received'
  | 'native_batched'
  | 'bridge_dispatched'
  | 'js_received'
  | 'connector_accepted'
  | 'bus_published'
  | 'engine_received'
  | 'command_parsed'
  | 'play_handler_started'
  | 'catalog_search_started'
  | 'catalog_search_completed'
  | 'catalog_validated'
  | 'play_invoked'
  | 'native_preparing'
  | 'native_playback';

/** Urutan lengkap siklus hidup perintah Mode A, dari native sampai pemutaran. */
export const MODE_A_COMMAND_STAGE_ORDER: readonly ModeACommandStageId[] = [
  'native_received',
  'native_batched',
  'bridge_dispatched',
  'js_received',
  'connector_accepted',
  'bus_published',
  'engine_received',
  'command_parsed',
  'play_handler_started',
  'catalog_search_started',
  'catalog_search_completed',
  'catalog_validated',
  'play_invoked',
  'native_preparing',
  'native_playback',
];

export interface ModeACommandStageStatus {
  stage: ModeACommandStageId;
  reached: boolean;
  /** Sumber bukti tahap ini (bukan asumsi). */
  evidence: string;
}

export interface SongRequestCommandTraceSnapshot {
  capturedAtMs: number;
  /** true/false dari runtime native, null bila plugin tidak tersedia. */
  interactive: boolean | null;
  sessionGeneration: number | null;
  native: NativeCommandDispatchTelemetry | null;
  connectorCounters: TikTokCommandTraceCounters;
  connectorTraces: TikTokCommandPipelineTrace[];
  engineDiagnostics: SongRequestCommandDiagnostic[];
  engineStageCounters: Partial<Record<SongRequestCommandStage, number>>;
  playbackStatus: string;
  nativePlaybackStatus: string | null;
}

const SECRET_PATTERNS: Array<[RegExp, string]> = [
  // Header/parameter rahasia: token, cookie, API key, signature, AWS presign.
  [
    /\b(authorization|cookie|set-cookie|bearer|sessionid|session_id|access_token|refresh_token|api[_-]?key|token|secret|signature|sig|expires|credential)\b\s*[:=]\s*[^\s,;]+/gi,
    '$1=[redacted]',
  ],
  // Query string sensitif di dalam URL.
  [
    /([?&](?:token|key|api_key|secret|signature|sig|expires|auth|credential|x-amz-[a-z-]+)=)[^&\s]+/gi,
    '$1[redacted]',
  ],
  // JWT (mis. token akses Euler/Spotify).
  [/\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}/g, '[redacted-jwt]'],
  // URL stream penuh.
  [/\bhttps?:\/\/[^\s]+/gi, '[url]'],
];

/**
 * Sanitasi teks bebas sebelum ditampilkan/di-copy. Tidak pernah mengembalikan
 * teks chat mentah, URL, token, atau header otorisasi.
 */
export function sanitizeTraceText(value: string | null | undefined, maxLength = 160): string {
  if (!value) return '-';
  let out = String(value);
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  out = out.replace(/\s+/g, ' ').trim();
  if (!out) return '-';
  return out.length > maxLength ? `${out.slice(0, maxLength)}...` : out;
}

function isPlayCommand(entry: SongRequestCommandDiagnostic): boolean {
  return entry.commandCategory === 'play';
}

function lastCommand(entries: SongRequestCommandDiagnostic[]): SongRequestCommandDiagnostic | null {
  if (entries.length === 0) return null;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    if (isPlayCommand(entries[i])) return entries[i];
  }
  return entries[entries.length - 1];
}

function hasEngineStage(entry: SongRequestCommandDiagnostic | null, stage: SongRequestCommandStage): boolean {
  return Boolean(entry && entry.stageTrace.some((item) => item.stage === stage));
}

function engineCounter(
  snapshot: SongRequestCommandTraceSnapshot,
  ...stages: SongRequestCommandStage[]
): number {
  return stages.reduce((sum, stage) => sum + (snapshot.engineStageCounters[stage] || 0), 0);
}

/**
 * Mengevaluasi 15 tahap siklus hidup perintah. Setiap tahap hanya ditandai
 * tercapai bila ada bukti nyata dari penghitung/trace, bukan dari asumsi.
 */
export function evaluateModeACommandPipeline(
  snapshot: SongRequestCommandTraceSnapshot
): ModeACommandStageStatus[] {
  const native = snapshot.native;
  const connectorCounters = snapshot.connectorCounters;
  const latest = lastCommand(snapshot.engineDiagnostics);
  const acceptedTrace = snapshot.connectorTraces.some(
    (trace) => trace.outcome === 'dispatched_to_bus'
  );

  return [
    {
      stage: 'native_received',
      reached: Boolean(native && native.cmdReceivedNative > 0),
      evidence: 'native.cmdReceivedNative',
    },
    {
      stage: 'native_batched',
      reached: Boolean(native && native.cmdQueuedInNativeBatch > 0),
      evidence: 'native.cmdQueuedInNativeBatch',
    },
    {
      stage: 'bridge_dispatched',
      reached: Boolean(native && native.cmdDispatchedToJs > 0),
      evidence: 'native.cmdDispatchedToJs (bukan bukti JS memproses)',
    },
    {
      stage: 'js_received',
      reached: connectorCounters.jsReceived > 0,
      evidence: 'js.connector.received',
    },
    {
      stage: 'connector_accepted',
      reached: acceptedTrace || connectorCounters.dispatchedToBus > 0,
      evidence: 'connector trace/accepted counter',
    },
    {
      stage: 'bus_published',
      reached: connectorCounters.dispatchedToBus > 0,
      evidence: 'js.connector.dispatchedToBus',
    },
    {
      stage: 'engine_received',
      reached: hasEngineStage(latest, 'received_on_bus'),
      evidence: 'engine stageTrace.received_on_bus',
    },
    {
      stage: 'command_parsed',
      reached: hasEngineStage(latest, 'command_parsed'),
      evidence: 'engine stageTrace.command_parsed',
    },
    {
      stage: 'play_handler_started',
      reached: hasEngineStage(latest, 'play_handler_started'),
      evidence: 'engine stageTrace.play_handler_started',
    },
    {
      stage: 'catalog_search_started',
      reached: hasEngineStage(latest, 'catalog_search_started'),
      evidence: 'engine stageTrace.catalog_search_started',
    },
    {
      stage: 'catalog_search_completed',
      reached: hasEngineStage(latest, 'catalog_search_completed'),
      evidence: 'engine stageTrace.catalog_search_completed',
    },
    {
      stage: 'catalog_validated',
      reached: hasEngineStage(latest, 'catalog_validated') || hasEngineStage(latest, 'catalog_resolved'),
      evidence: 'engine stageTrace.catalog_validated',
    },
    {
      stage: 'play_invoked',
      reached: hasEngineStage(latest, 'play_invoked'),
      evidence: 'engine stageTrace.play_invoked',
    },
    {
      stage: 'native_preparing',
      reached: hasEngineStage(latest, 'native_preparing'),
      evidence: 'engine stageTrace.native_preparing',
    },
    {
      stage: 'native_playback',
      reached:
        hasEngineStage(latest, 'native_playback_confirmed') ||
        hasEngineStage(latest, 'playback_started'),
      evidence: 'engine stageTrace.native_playback_confirmed',
    },
  ];
}

function formatStagePath(entry: SongRequestCommandDiagnostic): string {
  if (entry.stageTrace.length === 0) return '-';
  return entry.stageTrace.map((item) => item.stage).join(' > ');
}

function formatStageTimeline(entry: SongRequestCommandDiagnostic): string {
  if (entry.stageTrace.length === 0) return '-';
  const base = entry.receivedAtMs;
  return entry.stageTrace
    .map((item) => `${item.stage}@+${Math.max(0, item.atMs - base)}ms`)
    .join(' ');
}

/**
 * Menyusun laporan teks siap-copy. Aman ditampilkan di UI diagnostik.
 */
export function buildSongRequestCommandTraceReport(
  snapshot: SongRequestCommandTraceSnapshot
): string[] {
  const pipeline = evaluateModeACommandPipeline(snapshot);
  const firstMissing = pipeline.find((item) => !item.reached);
  const entry = lastCommand(snapshot.engineDiagnostics);
  const native = snapshot.native;

  const lines: string[] = [
    '=== SONG REQUEST COMMAND TRACE (MODE A) ===',
    `capturedAt: ${new Date(snapshot.capturedAtMs).toISOString()}`,
    `webview: ${snapshot.interactive === null ? 'unknown' : snapshot.interactive ? 'foreground/interactive' : 'background/non-interactive'}`,
    `native.sessionGeneration: ${snapshot.sessionGeneration ?? '-'}`,
    `native.lastCmd: session=${native ? native.lastCmdDispatchSessionId : '-'} sequence=${native ? native.lastCmdDispatchSequence : '-'}`,
    `native.lastCmd.stage: ${native ? sanitizeTraceText(native.lastCmdDispatchStage) : '-'}`,
    `native.lastCmd.reason: ${native ? sanitizeTraceText(native.lastCmdDispatchReason) : '-'}`,
    '--- native command counters ---',
    `native.cmdReceived: ${native ? native.cmdReceivedNative : '-'}`,
    `native.cmdQueuedInBatch: ${native ? native.cmdQueuedInNativeBatch : '-'}`,
    `native.cmdDispatchedToJs: ${native ? native.cmdDispatchedToJs : '-'}`,
    `native.cmdBufferedNativeOnly: ${native ? native.cmdBufferedNativeOnly : '-'}`,
    `native.cmdDispatchFailed: ${native ? native.cmdDispatchFailed : '-'}`,
    `native.cmdProcessedByNative: ${native ? native.cmdProcessedByNative : 0} (Song Request tetap milik JS)`,
    '--- js receipts (bukti nyata eksekusi JS) ---',
    `js.connector.received: ${snapshot.connectorCounters.jsReceived}`,
    `js.connector.dispatchedToBus: ${snapshot.connectorCounters.dispatchedToBus}`,
    `js.connector.droppedBeforeBus: ${snapshot.connectorCounters.droppedBeforeBus}`,
    `js.engine.command_parsed: ${engineCounter(snapshot, 'command_parsed')}`,
    `js.engine.play_handler_started: ${engineCounter(snapshot, 'play_handler_started')}`,
    `js.engine.catalog_search_started: ${engineCounter(snapshot, 'catalog_search_started')}`,
    `js.engine.catalog_search_completed: ${engineCounter(snapshot, 'catalog_search_completed')}`,
    `js.engine.catalog_validated: ${engineCounter(snapshot, 'catalog_validated', 'catalog_resolved')}`,
    `js.engine.play_invoked: ${engineCounter(snapshot, 'play_invoked')}`,
    `js.engine.native_preparing: ${engineCounter(snapshot, 'native_preparing')}`,
    `js.engine.native_playback_confirmed: ${engineCounter(snapshot, 'native_playback_confirmed', 'playback_started')}`,
  ];

  if (entry) {
    lines.push(
      '--- last play command ---',
      `traceId: ${entry.traceId}`,
      `category: ${sanitizeTraceText(entry.commandCategory)}`,
      `queryLength: ${entry.queryLength} (isi query tidak disimpan)`,
      `delivery: ${sanitizeTraceText(entry.nativeDeliveryMode || 'unknown')}`,
      `commandsAllowed: ${entry.commandsAllowed === undefined ? 'unknown' : String(entry.commandsAllowed)}`,
      `displayOnly: ${entry.displayOnly === undefined ? 'unknown' : String(entry.displayOnly)}`,
      `ipcDelayMs: ${entry.ipcDelayMs === null ? '-' : entry.ipcDelayMs}`,
      `transport: ${sanitizeTraceText(entry.transportLifecyclePhase)} connected=${String(entry.isLiveChatConnected)}`,
      `status: ${entry.status}`,
      `lastSuccessfulStage: ${entry.lastSuccessfulStage}`,
      `failedStage: ${entry.failedStage || '-'}`,
      `reason: ${entry.reason ? sanitizeTraceText(entry.reason) : '-'}`,
      `catalogResult: ${entry.catalogResultCategory ? sanitizeTraceText(entry.catalogResultCategory) : '-'}`,
      `provider: ${entry.resolvedProvider ? sanitizeTraceText(entry.resolvedProvider) : '-'}`,
      `queuePosition: ${entry.queuePosition ?? '-'}`,
      `stagePath: ${formatStagePath(entry)}`,
      `stageTimeline: ${formatStageTimeline(entry)}`
    );
  } else {
    lines.push('--- last play command ---', 'belum ada perintah Song Request yang tercatat');
  }

  lines.push('--- pipeline (bukti agregat seluruh sesi) ---');
  for (const item of pipeline) {
    lines.push(`${item.stage}: ${item.reached ? 'ok' : 'MISS'} (${item.evidence})`);
  }

  lines.push(
    '--- native playback ---',
    `engine.playbackStatus: ${sanitizeTraceText(snapshot.playbackStatus)}`,
    `native.playerStatus: ${snapshot.nativePlaybackStatus ? sanitizeTraceText(snapshot.nativePlaybackStatus) : '-'}`,
    '--- verdict ---',
    `firstMissingStage: ${firstMissing ? firstMissing.stage : 'none'}`,
    `lastCommandFailedStage: ${entry?.failedStage || '-'}`,
    `lastCommandReason: ${entry?.reason ? sanitizeTraceText(entry.reason) : '-'}`
  );

  return lines;
}

/** Mengambil snapshot dari instance aktif (bukan mock) lalu menyusun laporan. */
export async function collectSongRequestCommandTraceReport(): Promise<string[]> {
  const [nativeStats, nativeMusic] = await Promise.all([
    getBackgroundRuntimeStats().catch(() => null),
    getMusicStatus().catch(() => null),
  ]);
  return buildSongRequestCommandTraceReport({
    capturedAtMs: Date.now(),
    interactive: nativeStats ? nativeStats.interactive : null,
    sessionGeneration: nativeStats ? nativeStats.sessionGeneration : null,
    native: nativeStats ? nativeStats.commandDispatch : null,
    connectorCounters: tiktokLiveConnector.getCommandTraceCounters(),
    connectorTraces: tiktokLiveConnector.getCommandDiagnostics(),
    engineDiagnostics: songRequestEngine.getCommandDiagnostics(),
    engineStageCounters: songRequestEngine.getCommandStageCounters(),
    playbackStatus: songRequestEngine.getState().playbackStatus,
    nativePlaybackStatus: nativeMusic ? nativeMusic.status : null,
  });
}
