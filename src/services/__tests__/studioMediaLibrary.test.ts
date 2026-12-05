// Regression tests for Studio media-library hydration & `studio-media://` resolution.
// Run: bun run src/services/__tests__/studioMediaLibrary.test.ts
//
// Cakupan:
//  1. Referensi aset dikumpulkan dari properti elemen, URI studio-media://, background,
//     dan screensaver tanpa duplikat.
//  2. Aset yang belum ada di pustaka memori terdeteksi sebagai "missing" (pemicu hidrasi).
//  3. Resolver mengembalikan object URL aset, URL eksternal apa adanya, dan menandai
//     `needsHydration` untuk aset lokal yang belum dimuat.
//  4. Penggabungan pustaka idempoten: tidak membuat URL ganda, audio dilewati.
//  5. Impor preset v2: media hasil impor terdeteksi perlu hidrasi, lalu dapat dirender
//     setelah aset dimuat (kasus yang sebelumnya dirender kosong).

import type { StudioElement, StudioPreset } from '../../types';
import { StorageService, type StoredStudioMediaAsset } from '../storage';
import { buildPresetTransferJson, importPresetPackageFile } from '../presetTransfer';
import {
  buildStudioMediaItems,
  collectStudioMediaAssetIds,
  collectStudioPresetMediaAssetIds,
  findMissingStudioMediaAssetIds,
  mergeStudioMediaItems,
  resolveStudioMediaSrc,
} from '../studioMediaLibrary';

let assertionCount = 0;

function assert(condition: unknown, message: string): void {
  assertionCount += 1;
  if (!condition) throw new Error(`Assertion failed: ${message}`);
}

function assertEqual<T>(actual: T, expected: T, message: string): void {
  assertionCount += 1;
  if (actual !== expected) {
    throw new Error(`Assertion failed (${message}): expected=${String(expected)} actual=${String(actual)}`);
  }
}

function makeElement(overrides: Partial<StudioElement>): StudioElement {
  return {
    id: 'elem_test',
    name: 'Element',
    type: 'image',
    x: 10,
    y: 10,
    width: 30,
    height: 20,
    layer: 1,
    visible: true,
    locked: false,
    opacity: 100,
    rotation: 0,
    properties: {},
    ...overrides,
  };
}

async function runStudioMediaLibraryTests(): Promise<void> {
  // -------------------------------------------------------------------------
  // 1. Pengumpulan referensi aset
  // -------------------------------------------------------------------------
  const imageElement = makeElement({
    id: 'el_image',
    properties: { imageAssetId: 'asset_image_1', imageUrl: 'studio-media://asset_image_1' },
  });
  const videoElement = makeElement({
    id: 'el_video',
    type: 'video',
    properties: { videoAssetId: 'asset_video_1', videoUrl: 'blob:stale-webview-url' },
  });
  const externalElement = makeElement({
    id: 'el_ext',
    properties: { imageUrl: 'https://cdn.example.com/logo.png' },
  });
  const audioElement = makeElement({
    id: 'el_audio',
    type: 'audio',
    properties: { audioAssetId: 'asset_audio_1', audioUrl: 'studio-media://asset_audio_1' },
  });

  const collected = collectStudioMediaAssetIds({
    elements: [imageElement, videoElement, externalElement, audioElement],
    backgroundUri: 'studio-media://asset_bg_1',
    screensaver: { media: 'studio-media://asset_video_1', mediaType: 'video' },
  });
  assertEqual(collected.length, 4, '1a: koleksi memuat aset unik elemen, background, screensaver');
  assert(collected.includes('asset_image_1'), '1b: aset gambar terdeteksi dari field dan URI sekaligus');
  assert(collected.includes('asset_video_1'), '1c: aset video terdeteksi dan tidak terduplikasi dengan screensaver');
  assert(collected.includes('asset_audio_1'), '1d: aset audio tetap dilacak untuk proteksi hapus');
  assert(collected.includes('asset_bg_1'), '1e: background preset ikut dilacak');
  assert(!collected.some((id) => id.startsWith('http') || id.startsWith('blob:')), '1f: URL eksternal/blob bukan aset lokal');

  const presetForCollection: StudioPreset = {
    id: 'preset_1',
    name: 'Preset',
    category: 'hp_screen',
    canvasOrientation: '9:16',
    elements: [imageElement],
    createdAt: 1,
    isFavorite: false,
    description: '',
    backgroundUri: 'studio-media://asset_bg_1',
    screensaver: { media: 'studio-media://asset_bg_1' },
    schema: 2,
  };
  assertEqual(
    collectStudioPresetMediaAssetIds(presetForCollection).join(','),
    'asset_image_1,asset_bg_1',
    '1g: referensi preset aktif dihitung sekali meski dipakai elemen dan screensaver',
  );
  assertEqual(collectStudioPresetMediaAssetIds(null).length, 0, '1h: preset null aman');

  // -------------------------------------------------------------------------
  // 2. Deteksi aset yang belum ter-hidrasi (pemicu pemuatan dari IndexedDB)
  // -------------------------------------------------------------------------
  assertEqual(
    findMissingStudioMediaAssetIds({ elements: [imageElement, videoElement] }, []).join(','),
    'asset_image_1,asset_video_1',
    '2a: pustaka kosong membuat semua aset dianggap hilang',
  );
  assertEqual(
    findMissingStudioMediaAssetIds({ elements: [imageElement, videoElement] }, ['asset_image_1']).join(','),
    'asset_video_1',
    '2b: hanya aset yang benar-benar belum ada yang diminta',
  );
  assertEqual(
    findMissingStudioMediaAssetIds({ elements: [imageElement, videoElement] }, ['asset_image_1', 'asset_video_1']).length,
    0,
    '2c: tidak ada permintaan muat ulang setelah hidrasi lengkap',
  );

  // -------------------------------------------------------------------------
  // 3. Resolver sumber media
  // -------------------------------------------------------------------------
  const library = [
    { id: 'asset_image_1', assetId: 'asset_image_1', name: 'logo.png', type: 'image' as const, url: 'blob:library-image', addedAt: 1 },
  ];
  assertEqual(
    resolveStudioMediaSrc({ assetId: 'asset_image_1', rawUrl: 'studio-media://asset_image_1', library }).src,
    'blob:library-image',
    '3a: aset yang sudah ter-hidrasi dirender dari object URL pustaka',
  );
  assertEqual(
    resolveStudioMediaSrc({ assetId: 'asset_image_1', library, cachedUrl: 'blob:cached' }).src,
    'blob:cached',
    '3b: object URL cache komponen dipakai lebih dulu',
  );
  const missingResult = resolveStudioMediaSrc({ assetId: 'asset_new', rawUrl: 'studio-media://asset_new', library });
  assertEqual(missingResult.src, '', '3c: aset lokal yang belum dimuat tidak dirender sebagai URI mentah');
  assertEqual(missingResult.needsHydration, true, '3d: aset yang belum dimuat menandai needsHydration');
  assertEqual(
    resolveStudioMediaSrc({
      rawUrl: 'studio-media://asset_from_uri_only',
      library: [],
    }).needsHydration,
    true,
    '3e: URI studio-media:// tanpa field aset eksplisit tetap memicu hidrasi',
  );
  assertEqual(
    resolveStudioMediaSrc({ rawUrl: 'https://cdn.example.com/logo.png', library }).src,
    'https://cdn.example.com/logo.png',
    '3f: URL eksternal dikembalikan apa adanya tanpa hidrasi',
  );
  assertEqual(resolveStudioMediaSrc({ library }).needsHydration, false, '3g: elemen tanpa media tidak meminta hidrasi');
  assertEqual(resolveStudioMediaSrc({ rawUrl: '   ', library }).src, '', '3h: URL kosong tidak dirender');

  // -------------------------------------------------------------------------
  // 4. Build & merge pustaka
  // -------------------------------------------------------------------------
  const pngBlob = new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' });
  const mp4Blob = new Blob([new Uint8Array([4, 5, 6])], { type: 'video/mp4' });
  const audioBlob = new Blob([new Uint8Array([7])], { type: 'audio/mpeg' });
  const storedAssets: Array<StoredStudioMediaAsset & { blob: Blob }> = [
    { id: 'asset_a', name: 'a.png', type: 'image', mimeType: 'image/png', sizeBytes: 3, addedAt: 1, blob: pngBlob },
    { id: 'asset_b', name: 'b.mp4', type: 'video', mimeType: 'video/mp4', sizeBytes: 3, addedAt: 2, blob: mp4Blob },
    { id: 'asset_c', name: 'c.mp3', type: 'audio', mimeType: 'audio/mpeg', sizeBytes: 1, addedAt: 3, blob: audioBlob },
  ];
  const built = buildStudioMediaItems(storedAssets, (asset) => `blob:built-${asset.id}`);
  assertEqual(built.length, 2, '4a: hanya aset gambar/video yang masuk pustaka media');
  assert(
    built.every((item) => item.assetId === item.id && item.url.startsWith('blob:built-')),
    '4b: setiap item membawa assetId dan URL yang diberikan resolver',
  );
  assertEqual(
    buildStudioMediaItems(storedAssets, (asset) => (asset.id === 'asset_a' ? null : `blob:${asset.id}`)).length,
    1,
    '4c: aset tanpa URL (blob gagal dibaca) dilewati',
  );

  const previousItems = [
    { id: 'asset_a', assetId: 'asset_a', name: 'a.png', type: 'image' as const, url: 'blob:existing', addedAt: 1 },
  ];
  const merged = mergeStudioMediaItems(previousItems, built);
  assertEqual(merged.length, 2, '4d: merge tidak menduplikasi aset yang sudah ada');
  assertEqual(merged[0].url, 'blob:existing', '4e: object URL yang sudah hidup tidak diganti');
  assertEqual(merged[1].id, 'asset_b', '4f: aset baru ditambahkan ke pustaka');
  assertEqual(
    mergeStudioMediaItems([{ ...previousItems[0], url: '' }], [previousItems[0]])[0].url,
    'blob:existing',
    '4g: URL kosong pada entri lama diisi dari hasil hidrasi',
  );
  assertEqual(mergeStudioMediaItems(previousItems, previousItems).length, 1, '4h: merge idempoten');

  // -------------------------------------------------------------------------
  // 5. Impor preset: media hasil impor butuh hidrasi sebelum bisa dirender
  // -------------------------------------------------------------------------
  const storage = StorageService as unknown as {
    getStudioMediaAssetsForPresetTransfer: (ids: string[]) => Promise<Array<StoredStudioMediaAsset & { blob: Blob }>>;
    saveStudioMediaAssetsForPresetTransfer: (assets: Array<StoredStudioMediaAsset & { blob: Blob }>) => Promise<void>;
  };
  const originalGet = storage.getStudioMediaAssetsForPresetTransfer;
  const originalSave = storage.saveStudioMediaAssetsForPresetTransfer;
  const sourceAsset: StoredStudioMediaAsset & { blob: Blob } = {
    id: 'asset_original',
    name: 'overlay.png',
    type: 'image',
    mimeType: 'image/png',
    sizeBytes: pngBlob.size,
    addedAt: 10,
    blob: pngBlob,
  };
  const sourcePreset: StudioPreset = {
    id: 'preset_source',
    name: 'Preset Impor Media',
    category: 'hp_screen',
    canvasOrientation: '9:16',
    elements: [
      makeElement({
        id: 'elem_overlay',
        properties: { imageAssetId: sourceAsset.id, imageUrl: 'blob:stale-webview-url' },
      }),
    ],
    createdAt: 10,
    isFavorite: false,
    description: 'Impor media',
    backgroundUri: `studio-media://${sourceAsset.id}`,
    schema: 2,
  };
  let restoredAssets: Array<StoredStudioMediaAsset & { blob: Blob }> = [];
  try {
    storage.getStudioMediaAssetsForPresetTransfer = async () => [sourceAsset];
    storage.saveStudioMediaAssetsForPresetTransfer = async (assets) => {
      restoredAssets = assets;
    };
    const json = await buildPresetTransferJson(sourcePreset);
    const imported = await importPresetPackageFile(new File([json], 'preset.json', { type: 'application/json' }));

    const importedElement = imported.preset.elements[0];
    const importedAssetId = importedElement.properties.imageAssetId as string;
    assertEqual(restoredAssets.length, 1, '5a: impor benar-benar menyimpan blob media ke storage');
    assertEqual(importedAssetId, restoredAssets[0].id, '5b: elemen menunjuk ID aset hasil impor');

    const importedMissing = findMissingStudioMediaAssetIds(
      {
        elements: imported.preset.elements,
        backgroundUri: imported.preset.backgroundUri,
        screensaver: imported.preset.screensaver,
      },
      [],
    );
    assertEqual(
      importedMissing.join(','),
      importedAssetId,
      '5c: media impor (elemen + background) terdeteksi belum ter-hidrasi',
    );

    const beforeHydration = resolveStudioMediaSrc({
      assetId: importedAssetId,
      rawUrl: importedElement.properties.imageUrl,
      library: [],
    });
    assertEqual(beforeHydration.src, '', '5d: sebelum hidrasi elemen impor dirender kosong (cacat lama)');
    assertEqual(beforeHydration.needsHydration, true, '5e: resolver menandai aset impor harus dimuat');

    const hydratedItems = buildStudioMediaItems(restoredAssets, (asset) => `blob:hydrated-${asset.id}`);
    const hydratedLibrary = mergeStudioMediaItems([], hydratedItems);
    assertEqual(hydratedLibrary.length, 1, '5f: hidrasi menambahkan tepat satu aset impor ke pustaka');
    assertEqual(
      resolveStudioMediaSrc({ assetId: importedAssetId, library: hydratedLibrary }).src,
      `blob:hydrated-${importedAssetId}`,
      '5g: setelah hidrasi elemen impor dirender dari object URL aset',
    );
    assertEqual(
      resolveStudioMediaSrc({
        rawUrl: imported.preset.backgroundUri,
        library: hydratedLibrary,
      }).src,
      `blob:hydrated-${importedAssetId}`,
      '5h: background preset impor juga dapat dirender setelah hidrasi',
    );
    assertEqual(
      findMissingStudioMediaAssetIds(
        { elements: imported.preset.elements, backgroundUri: imported.preset.backgroundUri },
        hydratedLibrary.map((item) => item.assetId || item.id),
      ).length,
      0,
      '5i: setelah hidrasi tidak ada permintaan muat ulang yang tersisa',
    );
  } finally {
    storage.getStudioMediaAssetsForPresetTransfer = originalGet;
    storage.saveStudioMediaAssetsForPresetTransfer = originalSave;
  }

  console.log(`studioMediaLibrary: all assertions passed (${assertionCount} assertions)`);
}

await runStudioMediaLibraryTests().catch((error) => {
  console.error(error);
  throw error;
});
