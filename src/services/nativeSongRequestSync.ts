import type {
  NativeLocalSongRequestStagingResult,
  NativeSongRequestQueueEntry,
} from './nativeCompanionBridge';
import type { SongRequestItem } from './songRequestEngine';

export const NATIVE_LOCAL_URI_PREFIX = 'native-local://';
export const MAX_LOCAL_NATIVE_STAGE_BYTES = 25 * 1024 * 1024;
const ALLOWED_LOCAL_AUDIO_EXTENSIONS = new Set([
  'mp3',
  'm4a',
  'aac',
  'ogg',
  'opus',
  'wav',
  'flac',
  'webm',
]);
const ALLOWED_LOCAL_AUDIO_MIMES = new Set([
  'audio/mpeg',
  'audio/mp3',
  'audio/mp4',
  'audio/m4a',
  'audio/x-m4a',
  'audio/aac',
  'audio/x-aac',
  'audio/ogg',
  'application/ogg',
  'audio/opus',
  'audio/wav',
  'audio/x-wav',
  'audio/wave',
  'audio/flac',
  'audio/x-flac',
  'audio/webm',
]);

export interface LocalNativeStageRecord {
  status: 'staged' | 'failed';
  assetKey: string;
  nativeUri?: string;
  error?: string;
}

export interface LocalAudioSourcePayload {
  blob: Blob;
  mimeType: string;
  name?: string;
}

export interface LocalNativeStagingDependencies {
  loadStudioAssetBlob: (assetId: string) => Promise<LocalAudioSourcePayload | null>;
  getSessionLocalFile: (trackId: string) => File | undefined;
  stageAudio: (options: {
    assetKey: string;
    dataBase64: string;
    mimeType: string;
    fileName?: string;
  }) => Promise<NativeLocalSongRequestStagingResult>;
  getStagedKeys: () => Promise<string[]>;
}

function stableShortHash(input: string): string {
  let h = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

/**
 * Generates an opaque, path-safe native asset key matching `^[a-zA-Z0-9_-]{1,96}$`
 * for `authorized_local_asset` items (Studio Media IndexedDB or Music Center File map).
 */
export function buildLocalSongRequestAssetKey(
  item: Pick<SongRequestItem, 'sourceType' | 'localAssetId' | 'localSessionTrackId'> | null | undefined
): string | null {
  if (!item || item.sourceType !== 'authorized_local_asset') return null;
  const studioId = item.localAssetId?.trim();
  const sessionId = item.localSessionTrackId?.trim();
  const prefix = studioId ? 'studio_' : sessionId ? 'session_' : '';
  const rawId = studioId || sessionId || '';
  if (!prefix || !rawId) return null;

  const cleaned = rawId.replace(/[^a-zA-Z0-9_-]/g, '_');
  const maxBodyLen = 96 - prefix.length;
  if (cleaned === rawId && cleaned.length > 0 && cleaned.length <= maxBodyLen) {
    return prefix + cleaned;
  }
  const hashSuffix = '_' + stableShortHash(rawId);
  const bodySlice = (cleaned || 'asset').slice(0, Math.max(1, maxBodyLen - hashSuffix.length));
  return prefix + bodySlice + hashSuffix;
}

export function isAuthorizedLocalAudioFileAllowed(mimeType: string | undefined, fileName?: string): boolean {
  const cleanMime = (mimeType || '').split(';')[0].trim().toLowerCase();
  if (cleanMime && ALLOWED_LOCAL_AUDIO_MIMES.has(cleanMime)) {
    return true;
  }
  if (!cleanMime || cleanMime === 'application/octet-stream') {
    const ext = (fileName || '').trim().toLowerCase().split('.').pop() || '';
    return ALLOWED_LOCAL_AUDIO_EXTENSIONS.has(ext);
  }
  return false;
}

async function blobToBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  if (typeof btoa === 'function') {
    return btoa(binary);
  }
  return Buffer.from(bytes).toString('base64');
}

export function mapSongRequestItemToNativeEntry(
  item: SongRequestItem | null | undefined,
  stageCache?: ReadonlyMap<string, LocalNativeStageRecord>
): NativeSongRequestQueueEntry | null {
  if (!item) return null;

  if (item.sourceType === 'authorized_local_asset') {
    const assetKey = buildLocalSongRequestAssetKey(item);
    if (!assetKey) return null;
    const cached = stageCache?.get(assetKey);
    if (!cached || cached.status !== 'staged') {
      return null;
    }
    const localAssetId = item.localAssetId?.trim();
    const localSessionTrackId = item.localSessionTrackId?.trim();
    return {
      id: item.id,
      title: item.title,
      artist: item.artist || 'Local Audio',
      provider: 'local_authorized',
      providerTrackId: item.providerTrackId || localAssetId || localSessionTrackId || item.id,
      sourceType: 'authorized_local_asset',
      url: cached.nativeUri || NATIVE_LOCAL_URI_PREFIX + assetKey,
      mimeType: item.mimeType || 'audio/mpeg',
      durationSec: Number.isFinite(item.durationSec) ? Math.max(0, Math.round(item.durationSec)) : 0,
      requester: item.requester || 'Viewer',
      licenseType: item.licenseType || 'Local Authorized Asset',
      attribution: item.attribution || '',
      requestedAt: item.requestedAt || Date.now(),
      ...(localAssetId ? { localAssetId } : {}),
      ...(localSessionTrackId ? { localSessionTrackId } : {}),
      localAssetKey: assetKey,
    };
  }

  if (!item.audioUrl) return null;
  const lowerUrl = item.audioUrl.trim().toLowerCase();
  if (!lowerUrl.startsWith('http://') && !lowerUrl.startsWith('https://')) return null;
  return {
    id: item.id,
    title: item.title,
    artist: item.artist || 'Unknown Artist',
    provider: item.provider,
    providerTrackId: item.providerTrackId || item.id,
    sourceType: item.sourceType,
    url: item.audioUrl,
    mimeType: item.mimeType || 'audio/mpeg',
    durationSec: Number.isFinite(item.durationSec) ? Math.max(0, Math.round(item.durationSec)) : 0,
    requester: item.requester || 'Viewer',
    licenseType: item.licenseType || '',
    attribution: item.attribution || '',
    ...(item.externalUrl ? { externalUrl: item.externalUrl } : {}),
    requestedAt: item.requestedAt || Date.now(),
  };
}

export function collectLocalStagingWarnings(
  items: Array<SongRequestItem | null | undefined>,
  stageCache: ReadonlyMap<string, LocalNativeStageRecord>
): string[] {
  const warnings: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    if (!item || item.sourceType !== 'authorized_local_asset') continue;
    const key = buildLocalSongRequestAssetKey(item);
    if (!key) continue;
    const rec = stageCache.get(key);
    if (rec?.status === 'failed') {
      const msg = `Audio lokal "${item.title}" tidak dapat disiapkan untuk latar belakang: ${
        rec.error || 'aset tidak tersedia'
      }`;
      if (!seen.has(msg)) {
        seen.add(msg);
        warnings.push(msg);
      }
    }
  }
  return warnings;
}

/**
 * Stages any un-staged `authorized_local_asset` entries once into Android app-private
 * storage, updating `stageCache` in place so repeated queue syncs never re-transfer Blobs.
 */
export async function ensureLocalItemsStagedForNative(
  items: Array<SongRequestItem | null | undefined>,
  stageCache: Map<string, LocalNativeStageRecord>,
  deps: LocalNativeStagingDependencies,
  inFlightKeys?: Set<string>
): Promise<{ newlyResolvedCount: number; warnings: string[] }> {
  const pending: Array<{ item: SongRequestItem; key: string }> = [];
  const queuedKeys = new Set<string>();

  for (const item of items) {
    if (!item || item.sourceType !== 'authorized_local_asset') continue;
    const key = buildLocalSongRequestAssetKey(item);
    if (!key || queuedKeys.has(key)) continue;
    if (stageCache.has(key) || inFlightKeys?.has(key)) continue;
    queuedKeys.add(key);
    pending.push({ item, key });
  }

  if (pending.length === 0) {
    return {
      newlyResolvedCount: 0,
      warnings: collectLocalStagingWarnings(items, stageCache),
    };
  }

  let existingNativeKeys = new Set<string>();
  try {
    const keys = await deps.getStagedKeys();
    existingNativeKeys = new Set(keys);
  } catch {
    // proceed with staging attempts if querying keys fails
  }

  let newlyResolvedCount = 0;
  for (const { item, key } of pending) {
    if (existingNativeKeys.has(key)) {
      stageCache.set(key, {
        status: 'staged',
        assetKey: key,
        nativeUri: NATIVE_LOCAL_URI_PREFIX + key,
      });
      newlyResolvedCount += 1;
      continue;
    }

    inFlightKeys?.add(key);
    try {
      let blobPayload: LocalAudioSourcePayload | null = null;
      if (item.localAssetId?.trim()) {
        blobPayload = await deps.loadStudioAssetBlob(item.localAssetId.trim());
      } else if (item.localSessionTrackId?.trim()) {
        const file = deps.getSessionLocalFile(item.localSessionTrackId.trim());
        if (file) {
          blobPayload = {
            blob: file,
            mimeType: file.type || item.mimeType || 'audio/mpeg',
            name: file.name || item.title,
          };
        }
      }

      if (!blobPayload || !blobPayload.blob || blobPayload.blob.size <= 0) {
        stageCache.set(key, {
          status: 'failed',
          assetKey: key,
          error: 'File atau aset audio lokal tidak ditemukan di perangkat.',
        });
        newlyResolvedCount += 1;
        continue;
      }

      if (blobPayload.blob.size > MAX_LOCAL_NATIVE_STAGE_BYTES) {
        stageCache.set(key, {
          status: 'failed',
          assetKey: key,
          error: 'Ukuran file melebihi batas maksimum 25 MB.',
        });
        newlyResolvedCount += 1;
        continue;
      }

      const resolvedMime = blobPayload.mimeType || item.mimeType || 'audio/mpeg';
      if (!isAuthorizedLocalAudioFileAllowed(resolvedMime, blobPayload.name || item.title)) {
        stageCache.set(key, {
          status: 'failed',
          assetKey: key,
          error: 'Format file bukan audio lokal yang didukung.',
        });
        newlyResolvedCount += 1;
        continue;
      }

      const dataBase64 = await blobToBase64(blobPayload.blob);
      const stageResult = await deps.stageAudio({
        assetKey: key,
        dataBase64,
        mimeType: resolvedMime,
        fileName: blobPayload.name || item.title,
      });

      if (stageResult.staged) {
        stageCache.set(key, {
          status: 'staged',
          assetKey: key,
          nativeUri: stageResult.nativeUri || NATIVE_LOCAL_URI_PREFIX + key,
        });
      } else {
        stageCache.set(key, {
          status: 'failed',
          assetKey: key,
          error: stageResult.error || 'Gagal menyalin file ke penyimpanan latar belakang.',
        });
      }
      newlyResolvedCount += 1;
    } catch (err) {
      stageCache.set(key, {
        status: 'failed',
        assetKey: key,
        error: err instanceof Error ? err.message : 'Gagal membaca aset audio lokal.',
      });
      newlyResolvedCount += 1;
    } finally {
      inFlightKeys?.delete(key);
    }
  }

  return {
    newlyResolvedCount,
    warnings: collectLocalStagingWarnings(items, stageCache),
  };
}
