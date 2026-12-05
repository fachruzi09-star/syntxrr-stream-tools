// Focused tests for the Mode A Song Request command execution trace.
// Run via: bun run src/services/__tests__/songRequestCommandTrace.test.ts

import type { PluginListenerHandle } from '@capacitor/core';
import { streamEventBus } from '../eventBus';
import type { NativeTikTokRawEventPayload } from '../nativeCompanionBridge';
import type { NativeCommandDispatchTelemetry } from '../nativeCompanionBridge';
import { MusicCatalogOrchestrator } from '../musicCatalogProviders';
import {
  SongRequestEngine,
  type NativeAudioBridgeAdapter,
  type SongRequestCommandDiagnostic,
} from '../songRequestEngine';
import { TikTokLiveConnector } from '../tiktokLiveConnector';
import {
  MODE_A_COMMAND_STAGE_ORDER,
  buildSongRequestCommandTraceReport,
  evaluateModeACommandPipeline,
  sanitizeTraceText,
  type SongRequestCommandTraceSnapshot,
} from '../songRequestCommandTrace';

function assert(condition: unknown, message: string): void {
  if (!condition) {
    throw new Error(`Assertion failed: ${message}`);
  }
}

function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (actual !== expected) {
    throw new Error(`Assertion failed (${message}): expected=${String(expected)} actual=${String(actual)}`);
  }
}

function flush(ms = 25): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function emptyNativeTelemetry(): NativeCommandDispatchTelemetry {
  return {
    cmdReceivedNative: 0,
    cmdQueuedInNativeBatch: 0,
    cmdDispatchedToJs: 0,
    cmdBufferedNativeOnly: 0,
    cmdDispatchFailed: 0,
    cmdProcessedByNative: 0,
    lastCmdDispatchSessionId: 0,
    lastCmdDispatchSequence: 0,
    lastCmdDispatchStage: 'none',
    lastCmdDispatchReason: '',
  };
}

function makeSnapshot(
  patch: Partial<SongRequestCommandTraceSnapshot>
): SongRequestCommandTraceSnapshot {
  return {
    capturedAtMs: Date.now(),
    interactive: false,
    sessionGeneration: 1,
    native: emptyNativeTelemetry(),
    connectorCounters: { jsReceived: 0, dispatchedToBus: 0, droppedBeforeBus: 0 },
    connectorTraces: [],
    engineDiagnostics: [],
    engineStageCounters: {},
    playbackStatus: 'idle',
    nativePlaybackStatus: null,
    ...patch,
  };
}

function makeDiagnostic(
  patch: Partial<SongRequestCommandDiagnostic>
): SongRequestCommandDiagnostic {
  const receivedAtMs = Date.now();
  return {
    traceId: 'sr_cmd_test_1',
    receivedAtMs,
    commandCategory: 'play',
    queryLength: 16,
    isSimulation: false,
    nativeDeliveryMode: 'live',
    commandsAllowed: true,
    sideEffectsAllowed: false,
    displayOnly: true,
    ipcDelayMs: 42,
    transportLifecyclePhase: 'connected',
    isLiveChatConnected: true,
    status: 'failed',
    lastSuccessfulStage: 'policy_validated',
    stageTrace: [
      { stage: 'received_on_bus', atMs: receivedAtMs },
      { stage: 'command_parsed', atMs: receivedAtMs },
      { stage: 'play_handler_started', atMs: receivedAtMs },
      { stage: 'catalog_search_started', atMs: receivedAtMs },
      { stage: 'catalog_search_completed', atMs: receivedAtMs },
    ],
    failedStage: 'catalog_search_completed',
    catalogResultCategory: 'not_found',
    reason: 'not_found',
    detail: 'Track tidak ditemukan',
    ...patch,
  };
}

/** Bridge native palsu: perilaku "playing" dikendalikan test, bukan diasumsikan. */
function makeNativeBridge(options: {
  reportPlaying: boolean;
  reportError?: boolean;
}): NativeAudioBridgeAdapter & { emitPlaying: (trackId: string) => void } {
  let stateCb: ((ev: any) => void) | null = null;
  const emitPlaying = (trackId: string) => {
    stateCb?.({ trackId, status: 'playing', durationMs: 195_000, positionMs: 0 });
  };
  return {
    isNativeAndroid: () => true,
    playMusicTrack: async (opts: any) => {
      if (options.reportPlaying) {
        setTimeout(() => emitPlaying(opts.trackId), 5);
      }
      if (options.reportError) {
        setTimeout(() => {
          stateCb?.({ trackId: opts.trackId, status: 'error', errorMessage: 'native decode error' });
        }, 5);
      }
      return { success: true, status: 'preparing', isNative: true };
    },
    pauseMusicTrack: async () => ({
      success: true,
      isPlaying: false,
      status: 'paused',
      positionMs: 0,
      durationMs: 0,
      isNative: true,
    }),
    resumeMusicTrack: async () => ({
      success: true,
      isPlaying: true,
      status: 'playing',
      positionMs: 0,
      durationMs: 0,
      isNative: true,
    }),
    stopMusicTrack: async () => ({ success: true, isNative: true }),
    setMusicVolume: async (volume: number) => ({ success: true, volume, isNative: true }),
    getMusicStatus: async () => ({
      trackId: '',
      title: '',
      artist: '',
      status: 'idle',
      isPlaying: false,
      positionMs: 0,
      durationMs: 0,
      isNative: true,
    }),
    onMusicState: async (cb: (ev: any) => void) => {
      stateCb = cb;
      return { remove: async () => {} } as PluginListenerHandle;
    },
    onMusicTransport: async () => ({ remove: async () => {} }) as PluginListenerHandle,
    emitPlaying,
  };
}

function installAudiusFetchMock(options: { tracks: unknown[] }): void {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const urlStr = typeof input === 'string' ? input : input.toString();
    if (urlStr === 'https://api.audius.co') {
      return new Response(JSON.stringify({ data: ['https://discoveryprovider.audius.co'] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (urlStr.includes('discoveryprovider.audius.co/v1/tracks/search')) {
      return new Response(JSON.stringify({ data: options.tracks }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response('{}', { status: 404 });
  }) as typeof fetch;
}

const PLAYABLE_AUDIUS_TRACK = {
  id: 'aud_trace_1',
  title: 'Trace Song Alpha',
  duration: 195,
  is_streamable: true,
  user: { name: 'Trace CC' },
  creative_commons: { license: 'CC BY 4.0', allow_commercial: true, allow_derivative: true },
};

function configureEngine(
  engine: SongRequestEngine,
  options?: { youtubeApiKey?: string }
): void {
  engine.configureContext({
    operatingMode: 'MODE_A_TIKTOK_COMPANION',
    ...(options?.youtubeApiKey ? { youtubeApiKey: options.youtubeApiKey } : {}),
    catalogContext: {
      enableAudiusCatalog: true,
      enableWikimediaCatalog: false,
      enableOpenCcCatalog: false,
      enableLocalAuthorizedCatalog: false,
    } as any,
  });
  engine.updatePolicy({ userCooldownSec: 0 } as any);
}

function emitLivePlayCommand(eventId: string, content: string, username = 'viewer_trace'): void {
  streamEventBus.emit({
    id: eventId,
    type: 'chat',
    username,
    detail: content,
    timestamp: Date.now(),
    nativeDeliveryMode: 'live',
    commandsAllowed: true,
    sideEffectsAllowed: false,
    displayOnly: false,
    nativeReceivedAtMs: Date.now() - 30,
  } as any);
}

function lastDiagnostic(engine: SongRequestEngine): SongRequestCommandDiagnostic | null {
  const entries = engine.getCommandDiagnostics();
  return entries.length > 0 ? entries[entries.length - 1] : null;
}

function stageList(entry: SongRequestCommandDiagnostic | null): string[] {
  return entry ? entry.stageTrace.map((item) => item.stage) : [];
}

async function runCommandTraceTests(): Promise<void> {
  // =========================================================================
  // 1. Sanitizer: tidak pernah membocorkan URL, token, cookie, atau header.
  // =========================================================================
  const rawSecret =
    'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJl ' +
    'https://cdn.secret.example/stream/abc.mp3?token=tok_live_123&expires=1999999999';
  const sanitized = sanitizeTraceText(rawSecret);
  assert(!sanitized.includes('eyJhbGciOiJIUzI1NiJ9'), '1a: JWT tidak boleh tersisa');
  assert(!sanitized.includes('cdn.secret.example'), '1b: host URL stream tidak boleh tersisa');
  assert(!sanitized.includes('tok_live_123'), '1c: nilai token tidak boleh tersisa');
  assert(
    sanitized.includes('[url]') || sanitized.includes('[redacted]'),
    '1d: nilai sensitif diganti penanda sanitasi'
  );
  assertEqual(sanitizeTraceText(''), '-', '1e: teks kosong ditandai -');
  assertEqual(sanitizeTraceText(null), '-', '1f: teks null ditandai -');

  // =========================================================================
  // 2. Laporan: hanya kategori/status, tanpa teks chat penuh dan rahasia.
  // =========================================================================
  const privacyDiagnostic = makeDiagnostic({
    detail: 'https://cdn.private.example/audio.mp3?token=super_secret&expires=1',
    queryLength: 16,
  });
  const privacyReport = buildSongRequestCommandTraceReport(
    makeSnapshot({ engineDiagnostics: [privacyDiagnostic] })
  ).join('\n');
  assert(
    !privacyReport.includes('Lagu Rahasia XYZ'),
    '2a: query lagu tidak boleh muncul di laporan'
  );
  assert(
    !privacyReport.includes('cdn.private.example'),
    '2b: URL stream privat tidak boleh muncul di laporan'
  );
  assert(
    !privacyReport.includes('super_secret'),
    '2c: token tidak boleh muncul di laporan'
  );
  assert(
    !privacyReport.includes('!play'),
    '2d: teks chat mentah tidak boleh muncul di laporan'
  );
  assert(privacyReport.includes('category: play'), '2e: kategori perintah tetap terlihat');
  assert(
    privacyReport.includes('=== SONG REQUEST COMMAND TRACE (MODE A) ==='),
    '2f: laporan punya header yang jelas'
  );
  assert(
    MODE_A_COMMAND_STAGE_ORDER.length === 15,
    '2g: 15 tahap siklus hidup perintah terdaftar lengkap'
  );

  // =========================================================================
  // 3. Dispatch ke bridge BUKAN bukti JS memproses perintah.
  // =========================================================================
  const bridgeOnlySnapshot = makeSnapshot({
    native: {
      ...emptyNativeTelemetry(),
      cmdReceivedNative: 3,
      cmdQueuedInNativeBatch: 3,
      cmdDispatchedToJs: 3,
      lastCmdDispatchSessionId: 901,
      lastCmdDispatchSequence: 7,
      lastCmdDispatchStage: 'dispatched_to_js_batch',
      lastCmdDispatchReason: 'js-batch-emitted',
    },
  });
  const bridgeOnlyStages = evaluateModeACommandPipeline(bridgeOnlySnapshot);
  assertEqual(
    bridgeOnlyStages.find((item) => item.stage === 'bridge_dispatched')?.reached,
    true,
    '3a: dispatch native tercatat'
  );
  assertEqual(
    bridgeOnlyStages.find((item) => item.stage === 'js_received')?.reached,
    false,
    '3b: cmdDispatchedToJs tidak dihitung sebagai penerimaan JavaScript'
  );
  assertEqual(
    bridgeOnlyStages.find((item) => item.stage === 'engine_received')?.reached,
    false,
    '3c: cmdDispatchedToJs tidak dihitung sebagai pemrosesan SongRequestEngine'
  );
  const bridgeOnlyReport = buildSongRequestCommandTraceReport(bridgeOnlySnapshot).join('\n');
  assert(
    bridgeOnlyReport.includes('firstMissingStage: js_received'),
    '3d: laporan menunjuk tahap JS sebagai tahap pertama yang hilang'
  );

  // =========================================================================
  // 4. Penghitung JS naik hanya saat callback JavaScript benar-benar menerima.
  // =========================================================================
  let eventCb: ((payload: NativeTikTokRawEventPayload) => void) | null = null;
  const connector = new TikTokLiveConnector({
    isSupported: () => true,
    connect: async () => ({ accepted: true }),
    disconnect: async () => ({ success: true }),
    getStatus: async () => null,
    onState: async () => ({ remove: async () => {} }),
    onEvent: async (cb) => {
      eventCb = cb;
      return { remove: async () => { eventCb = null; } };
    },
  });
  try {
    await connector.ensureListenersAttached();
    connector.clearCommandDiagnostics();
    assertEqual(
      connector.getCommandTraceCounters().jsReceived,
      0,
      '4a: belum ada penerimaan sebelum event datang'
    );
    eventCb!({
      method: 'WebcastChatMessage',
      msgId: 'trace_cmd_1',
      userId: 'u_1',
      username: 'trace_viewer',
      content: '!play Trace Song Alpha',
      nativeSessionId: 77,
      nativeSequence: 1,
      nativeDeliveryMode: 'live',
      nativeSideEffectApplied: false,
      nativeReceivedAtMs: Date.now(),
    });
    await flush(10);
    const connectorCounters = connector.getCommandTraceCounters();
    assertEqual(connectorCounters.jsReceived, 1, '4b: JS mencatat penerimaan nyata');
    assertEqual(connectorCounters.dispatchedToBus, 1, '4c: publikasi bus tercatat');
    assertEqual(connectorCounters.droppedBeforeBus, 0, '4d: tidak ada drop palsu');
    const trace = connector
      .getCommandDiagnostics()
      .find((item) => item.nativeSequence === 1 && item.nativeSessionId === 77);
    assert(Boolean(trace), '4e: trace perintah dibuat');
    assertEqual(trace?.command, 'play', '4f: trace hanya menyimpan kategori perintah');
    const traceKeys = (trace || {}) as unknown as Record<string, unknown>;
    assert(!('commandText' in traceKeys), '4g: trace tidak menyimpan teks chat penuh');
    for (const forbidden of ['msgId', 'username', 'eventId']) {
      assert(
        !(forbidden in traceKeys),
        `4g: trace tidak menyimpan field sensitif ${forbidden}`
      );
    }
    assert(
      !JSON.stringify(traceKeys).includes('trace_viewer') &&
        !JSON.stringify(traceKeys).includes('Trace Song Alpha'),
      '4g: username penonton dan query lagu tidak tersimpan di trace'
    );
    connector.clearCommandDiagnostics();
    assertEqual(
      connector.getCommandTraceCounters().jsReceived,
      0,
      '4h: clear mereset penghitung penerimaan JS'
    );
  } finally {
    await connector.destroy();
  }
  streamEventBus.clearHistory();

  // =========================================================================
  // 5. Replay tetap diblokir dan tidak pernah mencapai tahap katalog.
  // =========================================================================
  installAudiusFetchMock({ tracks: [PLAYABLE_AUDIUS_TRACK] });
  const replayEngine = new SongRequestEngine(new MusicCatalogOrchestrator());
  try {
    configureEngine(replayEngine);
    replayEngine.clearCommandDiagnostics();
    streamEventBus.emit({
      id: 'trace_replay_cmd_1',
      type: 'chat',
      username: 'replay_viewer',
      detail: '!play Trace Song Alpha',
      timestamp: Date.now(),
      nativeDeliveryMode: 'replay',
      commandsAllowed: false,
      sideEffectsAllowed: false,
      displayOnly: true,
    } as any);
    await flush(20);
    const replayDiag = replayEngine
      .getCommandDiagnostics()
      .find((item) => item.commandCategory === 'play' && item.status === 'blocked');
    assert(Boolean(replayDiag), '5a: replay menghasilkan trace blocked');
    const replayDiagKeys = (replayDiag || {}) as unknown as Record<string, unknown>;
    for (const forbidden of ['eventId', 'username', 'command']) {
      assert(
        !(forbidden in replayDiagKeys),
        `5a: diagnostik engine tidak menyimpan field sensitif ${forbidden}`
      );
    }
    assert(
      !JSON.stringify(replayDiagKeys).includes('replay_viewer') &&
        !JSON.stringify(replayDiagKeys).includes('Trace Song Alpha'),
      '5a: username penonton dan query lagu tidak tersimpan di diagnostik engine'
    );
    assertEqual(replayDiag?.status, 'blocked', '5b: replay tetap diblokir');
    assertEqual(replayDiag?.reason, 'replay', '5c: alasan blokir replay eksplisit');
    assertEqual(
      stageList(replayDiag ?? null).join(','),
      'received_on_bus',
      '5d: replay berhenti di received_on_bus tanpa tahap katalog'
    );
    assertEqual(
      replayEngine.getState().queue.length,
      0,
      '5e: replay tidak menambahkan lagu ke antrean'
    );
    assertEqual(
      replayEngine.getCommandStageCounters().catalog_search_started,
      undefined,
      '5f: penghitung pencarian katalog tidak naik oleh replay'
    );
  } finally {
    replayEngine.destroy();
  }
  streamEventBus.clearHistory();

  // =========================================================================
  // 6. Perintah LIVE dicatat per tahap, terpisah dari ownership TTS/SFX.
  // =========================================================================
  installAudiusFetchMock({ tracks: [PLAYABLE_AUDIUS_TRACK] });
  const nativeEngine = new SongRequestEngine(new MusicCatalogOrchestrator(), {
    nativeBridge: makeNativeBridge({ reportPlaying: true }),
    nativePrepareTimeoutMs: 400,
  });
  try {
    configureEngine(nativeEngine);
    nativeEngine.clearCommandDiagnostics();
    emitLivePlayCommand('trace_live_cmd_1', '!play Trace Song Alpha');
    await flush(120);
    const liveDiag = lastDiagnostic(nativeEngine);
    assert(Boolean(liveDiag), '6a: perintah LIVE menghasilkan trace');
    const stages = stageList(liveDiag);
    for (const expected of [
      'received_on_bus',
      'command_parsed',
      'play_handler_started',
      'catalog_search_started',
      'catalog_search_completed',
      'catalog_validated',
      'play_invoked',
      'native_preparing',
      'native_playback_confirmed',
    ]) {
      assert(stages.includes(expected as any), `6b: tahap ${expected} tercatat saat dieksekusi`);
    }
    assertEqual(liveDiag?.commandsAllowed, true, '6c: commandsAllowed=true terpisah dari TTS/SFX');
    assertEqual(liveDiag?.sideEffectsAllowed, false, '6d: side effect native tetap tidak diulang JS');
    assertEqual(liveDiag?.status, 'completed', '6e: perintah selesai setelah native melaporkan playing');
    assertEqual(
      nativeEngine.getCommandStageCounters().play_handler_started,
      1,
      '6f: penghitung tahap hanya naik sekali per perintah'
    );
    assertEqual(
      nativeEngine.getCommandStageCounters().catalog_search_started,
      1,
      '6g: pencarian katalog dihitung sekali'
    );
  } finally {
    nativeEngine.destroy();
  }
  streamEventBus.clearHistory();

  // =========================================================================
  // 7. "playing" hanya dicatat setelah native benar-benar melaporkan playing.
  // =========================================================================
  installAudiusFetchMock({ tracks: [PLAYABLE_AUDIUS_TRACK] });
  const silentNativeEngine = new SongRequestEngine(new MusicCatalogOrchestrator(), {
    nativeBridge: makeNativeBridge({ reportPlaying: false }),
    nativePrepareTimeoutMs: 120,
  });
  try {
    configureEngine(silentNativeEngine);
    silentNativeEngine.clearCommandDiagnostics();
    emitLivePlayCommand('trace_silent_native_1', '!play Trace Song Alpha', 'viewer_silent');
    await flush(320);
    const silentDiag = lastDiagnostic(silentNativeEngine);
    const silentStages = stageList(silentDiag);
    assert(silentStages.includes('native_preparing'), '7a: tahap preparing tercatat');
    assert(silentStages.includes('play_invoked'), '7b: pemanggilan playMusicTrack tercatat');
    assert(
      !silentStages.includes('native_playback_confirmed'),
      '7c: playing TIDAK dicatat tanpa laporan nyata dari native'
    );
    assertEqual(silentDiag?.status, 'failed', '7d: perintah gagal bila native tidak mengonfirmasi');
    assertEqual(
      silentDiag?.failedStage,
      'native_preparing',
      '7e: tahap gagal menunjuk persiapan native'
    );
    assertEqual(
      silentNativeEngine.getCommandStageCounters().native_playback_confirmed,
      undefined,
      '7f: penghitung playing tidak naik tanpa bukti'
    );
  } finally {
    silentNativeEngine.destroy();
  }
  streamEventBus.clearHistory();

  // =========================================================================
  // 8. Kategori katalog dapat dibedakan: not_found vs metadata_only.
  // =========================================================================
  installAudiusFetchMock({ tracks: [] });
  const notFoundEngine = new SongRequestEngine(new MusicCatalogOrchestrator());
  try {
    configureEngine(notFoundEngine);
    notFoundEngine.clearCommandDiagnostics();
    emitLivePlayCommand('trace_notfound_1', '!play Lagu Tidak Ada XYZ 9999', 'viewer_missing');
    await flush(60);
    const notFoundDiag = lastDiagnostic(notFoundEngine);
    assertEqual(notFoundDiag?.status, 'failed', '8a: pencarian kosong berakhir failed');
    assertEqual(notFoundDiag?.reason, 'not_found', '8b: kategori not_found tercatat');
    assertEqual(
      notFoundDiag?.catalogResultCategory,
      'not_found',
      '8c: hasil katalog not_found tersimpan terpisah'
    );
    assertEqual(
      stageList(notFoundDiag).includes('catalog_validated'),
      false,
      '8d: validasi katalog tidak diklaim saat tidak ada kandidat'
    );
    assertEqual(
      notFoundDiag?.failedStage,
      'catalog_search_completed',
      '8e: tahap gagal menunjuk selesainya pencarian'
    );
  } finally {
    notFoundEngine.destroy();
  }
  streamEventBus.clearHistory();

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const urlStr = typeof input === 'string' ? input : input.toString();
    if (urlStr.startsWith('https://www.googleapis.com/youtube/v3/search')) {
      return new Response(
        JSON.stringify({
          items: [
            {
              id: { videoId: 'yt_trace_meta_1' },
              snippet: {
                title: 'Trace Metadata Only',
                channelTitle: 'Meta Channel',
                thumbnails: { medium: { url: 'https://i.ytimg.com/vi/yt_trace_meta_1/mqdefault.jpg' } },
                publishedAt: '2025-01-01T00:00:00Z',
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return new Response('{}', { status: 404 });
  }) as typeof fetch;

  const metadataEngine = new SongRequestEngine(new MusicCatalogOrchestrator());
  try {
    configureEngine(metadataEngine, { youtubeApiKey: 'test-catalog-key' });
    metadataEngine.clearCommandDiagnostics();
    emitLivePlayCommand('trace_meta_only_1', '!play Trace Metadata Only', 'viewer_meta');
    await flush(80);
    const metaDiag = lastDiagnostic(metadataEngine);
    assertEqual(metaDiag?.status, 'failed', '8f: kandidat metadata-only tidak diklaim sukses');
    assertEqual(
      metaDiag?.catalogResultCategory,
      'metadata_only',
      '8g: kategori metadata_only berbeda dari not_found'
    );
    assertEqual(
      stageList(metaDiag).includes('play_invoked'),
      false,
      '8h: metadata-only tidak pernah memanggil playMusicTrack'
    );
  } finally {
    metadataEngine.destroy();
  }
  streamEventBus.clearHistory();
}

await runCommandTraceTests()
  .then(() => {
    console.log('songRequestCommandTrace: all assertions passed');
  })
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
