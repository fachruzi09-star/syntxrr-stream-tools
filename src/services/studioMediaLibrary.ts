/**
 * studioMediaLibrary.ts
 *
 * Helper murni (tanpa DOM/IndexedDB) untuk pustaka media Studio:
 *  - mengumpulkan ID aset lokal yang dirujuk elemen/preset,
 *  - mendeteksi aset yang BELUM ter-hidrasi di memori,
 *  - menggabungkan hasil hidrasi tanpa membuat object URL ganda,
 *  - menyelesaikan `studio-media://<id>` menjadi URL yang bisa dirender.
 *
 * Cacat yang diperbaiki: elemen/preset hasil impor atau sesi setelah reload memakai
 * `studio-media://<id>`, sedangkan pustaka media di memori hanya diisi sekali saat
 * mount. Resolver lama hanya mencari di pustaka itu, sehingga elemen dirender kosong
 * (dan media hasil impor tidak muncul di tab Media) sampai aplikasi dimuat ulang.
 * Dengan helper ini, aset yang masih hilang terdeteksi dan bisa dimuat dari storage.
 */

import type { StudioElement, StudioPreset } from '../types';
import { getStudioMediaAssetIdFromUri } from './presetModel';

/** Field properti elemen yang menyimpan ID aset media lokal. */
const ASSET_ID_FIELDS = ['imageAssetId', 'videoAssetId', 'audioAssetId'] as const;
/** Field properti elemen yang mungkin menyimpan URI `studio-media://`. */
const ASSET_URL_FIELDS = ['imageUrl', 'videoUrl', 'audioUrl'] as const;

export interface StudioMediaItem {
  id: string;
  assetId?: string;
  mimeType?: string;
  name: string;
  type: 'image' | 'video';
  url: string;
  sizeBytes?: number;
  addedAt: number;
}

export interface StudioMediaAssetLike {
  id: string;
  name: string;
  type: 'image' | 'video' | 'audio';
  mimeType: string;
  sizeBytes: number;
  addedAt: number;
  blob: Blob;
}

export interface StudioMediaReferenceSource {
  elements?: ReadonlyArray<Pick<StudioElement, 'properties'> | null | undefined> | null;
  backgroundUri?: unknown;
  screensaver?: unknown;
}

function pushUnique(target: string[], seen: Set<string>, value: unknown): void {
  if (typeof value !== 'string') return;
  const normalized = value.trim();
  if (!normalized || seen.has(normalized)) return;
  seen.add(normalized);
  target.push(normalized);
}

/**
 * ID aset media lokal yang dirujuk elemen aktif dan metadata preset (background,
 * screensaver), dalam urutan stabil tanpa duplikat.
 */
export function collectStudioMediaAssetIds(source: StudioMediaReferenceSource): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();

  for (const element of source.elements || []) {
    const properties = (element?.properties || {}) as Record<string, unknown>;
    for (const field of ASSET_ID_FIELDS) {
      pushUnique(ids, seen, properties[field]);
    }
    for (const field of ASSET_URL_FIELDS) {
      const parsedId = getStudioMediaAssetIdFromUri(properties[field]);
      if (parsedId) pushUnique(ids, seen, parsedId);
    }
  }

  const backgroundId = getStudioMediaAssetIdFromUri(source.backgroundUri);
  if (backgroundId) pushUnique(ids, seen, backgroundId);

  const screensaver = source.screensaver as { media?: unknown } | null | undefined;
  const screensaverId = getStudioMediaAssetIdFromUri(screensaver?.media);
  if (screensaverId) pushUnique(ids, seen, screensaverId);

  return ids;
}

/** ID aset yang dirujuk tetapi belum ada di pustaka media di memori. */
export function findMissingStudioMediaAssetIds(
  source: StudioMediaReferenceSource,
  knownAssetIds: Iterable<string>,
): string[] {
  const known = new Set<string>();
  for (const id of knownAssetIds) {
    if (typeof id === 'string' && id.trim()) known.add(id.trim());
  }
  return collectStudioMediaAssetIds(source).filter((id) => !known.has(id));
}

/**
 * Memetakan aset tersimpan menjadi item pustaka. Aset audio dan aset yang tidak
 * mendapat URL (mis. blob gagal dibaca) dilewati agar pustaka tidak berisi item kosong.
 */
export function buildStudioMediaItems(
  assets: ReadonlyArray<StudioMediaAssetLike>,
  resolveUrl: (asset: StudioMediaAssetLike) => string | null | undefined,
): StudioMediaItem[] {
  const items: StudioMediaItem[] = [];
  const seen = new Set<string>();
  for (const asset of assets) {
    if (!asset || typeof asset.id !== 'string' || seen.has(asset.id)) continue;
    if (asset.type !== 'image' && asset.type !== 'video') continue;
    const url = resolveUrl(asset);
    if (typeof url !== 'string' || !url) continue;
    seen.add(asset.id);
    items.push({
      id: asset.id,
      assetId: asset.id,
      mimeType: asset.mimeType,
      name: asset.name,
      type: asset.type,
      url,
      sizeBytes: asset.sizeBytes,
      addedAt: asset.addedAt,
    });
  }
  return items;
}

/**
 * Menggabungkan item baru ke pustaka yang ada: item lama dipertahankan (termasuk
 * object URL yang sudah dibuat), item baru ditambahkan di belakang, dan duplikat
 * berdasarkan id/assetId dibuang sehingga tidak ada object URL ganda.
 */
export function mergeStudioMediaItems(
  previous: ReadonlyArray<StudioMediaItem>,
  incoming: ReadonlyArray<StudioMediaItem>,
): StudioMediaItem[] {
  const keyOf = (item: StudioMediaItem): string => item.assetId || item.id;
  const merged: StudioMediaItem[] = [];
  const indexByKey = new Map<string, number>();

  for (const item of previous) {
    const key = keyOf(item);
    if (!key || indexByKey.has(key)) continue;
    indexByKey.set(key, merged.length);
    merged.push(item);
  }

  for (const item of incoming) {
    const key = keyOf(item);
    if (!key) continue;
    const existingIndex = indexByKey.get(key);
    if (existingIndex === undefined) {
      indexByKey.set(key, merged.length);
      merged.push(item);
      continue;
    }
    const existing = merged[existingIndex];
    // URL yang sudah hidup tidak diganti; hanya isi URL kosong (mis. hidrasi gagal).
    if ((!existing.url || existing.url.length === 0) && item.url) {
      merged[existingIndex] = { ...existing, url: item.url, mimeType: existing.mimeType || item.mimeType };
    }
  }

  return merged;
}

export interface ResolveStudioMediaSrcInput {
  /** ID aset eksplisit dari properti elemen (imageAssetId/videoAssetId). */
  assetId?: string | null;
  /** URL mentah yang tersimpan di properti elemen. */
  rawUrl?: unknown;
  library: ReadonlyArray<StudioMediaItem>;
  /** Object URL yang sudah dibuat untuk aset ini (cache komponen). */
  cachedUrl?: string | null;
}

export interface ResolveStudioMediaSrcResult {
  src: string;
  /**
   * True bila aset lokal dirujuk tetapi belum tersedia di memori: pemanggil WAJIB
   * memuatnya dari storage lalu merender ulang, bukan membiarkannya kosong.
   */
  needsHydration: boolean;
}

/**
 * Menyelesaikan sumber media elemen: object URL aset lokal, URL eksternal apa adanya,
 * atau penanda bahwa aset lokal masih perlu dihidrasi.
 */
export function resolveStudioMediaSrc(input: ResolveStudioMediaSrcInput): ResolveStudioMediaSrcResult {
  const explicitId = typeof input.assetId === 'string' ? input.assetId.trim() : '';
  const parsedId = getStudioMediaAssetIdFromUri(input.rawUrl);
  const assetId = explicitId || parsedId;

  if (assetId) {
    if (typeof input.cachedUrl === 'string' && input.cachedUrl) {
      return { src: input.cachedUrl, needsHydration: false };
    }
    const item = input.library.find((entry) => entry.assetId === assetId || entry.id === assetId);
    if (item?.url) {
      return { src: item.url, needsHydration: false };
    }
    return { src: '', needsHydration: true };
  }

  const rawUrl = typeof input.rawUrl === 'string' ? input.rawUrl.trim() : '';
  if (rawUrl) {
    return { src: rawUrl, needsHydration: false };
  }
  return { src: '', needsHydration: false };
}

/** Referensi media sebuah preset (dipakai Studio saat preset aktif berubah). */
export function collectStudioPresetMediaAssetIds(
  preset: Pick<StudioPreset, 'elements' | 'backgroundUri' | 'screensaver'> | null | undefined,
): string[] {
  if (!preset) return [];
  return collectStudioMediaAssetIds({
    elements: preset.elements,
    backgroundUri: preset.backgroundUri,
    screensaver: preset.screensaver,
  });
}
