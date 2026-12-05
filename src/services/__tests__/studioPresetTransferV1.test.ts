// Focused test: legacy v1 preset packages without a `media` block stay importable.
// Run via: bun run src/services/__tests__/studioPresetTransferV1.test.ts

import { importPresetPackageFile } from '../presetTransfer';

function assert(condition: unknown, message: string): void {
  if (!condition) throw new Error(`Assertion failed: ${message}`);
}

function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (actual !== expected) {
    throw new Error(`Assertion failed (${message}): expected=${String(expected)} actual=${String(actual)}`);
  }
}

function buildLegacyV1Package(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    app: 'SYNTXRR STREAM',
    format: 'syntxrr-preset',
    schemaVersion: 1,
    exportedAt: '2025-01-01T00:00:00.000Z',
    preset: {
      name: 'Preset Lama',
      category: 'hp_screen',
      canvasOrientation: '9:16',
      isFavorite: false,
      description: 'Preset lama tanpa blok media',
      elements: [
        {
          id: 'legacy_text_1',
          type: 'text',
          name: 'Judul Lama',
          x: 10,
          y: 12,
          width: 60,
          height: 12,
          layer: 1,
          visible: true,
          locked: false,
          opacity: 100,
          rotation: 0,
          properties: { text: 'Halo', imageUrl: 'https://cdn.example.com/logo.png' },
        },
      ],
    },
    // Catatan: paket v1 lama bisa tidak memiliki properti `media` sama sekali.
    ...overrides,
  });
}

async function runLegacyV1Tests(): Promise<void> {
  // 1. Paket v1 tanpa `media` diimpor, elemen URL-based tetap utuh.
  const imported = await importPresetPackageFile(
    new File([buildLegacyV1Package()], 'legacy-v1-no-media.json', { type: 'application/json' }),
  );
  assertEqual(imported.preset.elements.length, 1, '1a: elemen legacy dipertahankan');
  assertEqual(imported.preset.name, 'Preset Lama', '1b: nama preset dipertahankan');
  assertEqual(imported.importedMediaCount, 0, '1c: tidak ada media yang direstore');
  assertEqual(imported.preset.canvasOrientation, '9:16', '1d: orientasi legacy dipetakan');
  assertEqual(imported.preset.groups?.length, 0, '1e: struktur grup kosong untuk v1');
  assert(
    imported.preset.elements[0]?.type === 'text',
    '1f: jenis elemen legacy dipertahankan',
  );

  // 2. Paket v2 TANPA `media` tetap ditolak (v2 wajib membawa media yang dirujuk).
  const v2WithoutMedia = JSON.parse(buildLegacyV1Package());
  v2WithoutMedia.schemaVersion = 2;
  let v2Rejected = false;
  try {
    await importPresetPackageFile(
      new File([JSON.stringify(v2WithoutMedia)], 'v2-no-media.json', { type: 'application/json' }),
    );
  } catch (error) {
    v2Rejected = error instanceof Error && error.message.includes('Daftar media');
  }
  assert(v2Rejected, '2a: paket v2 tanpa blok media tetap ditolak');

  // 3. Paket v1 yang merujuk aset lokal tanpa media tidak boleh diimpor diam-diam rusak.
  const legacyWithLocalAsset = JSON.parse(buildLegacyV1Package());
  legacyWithLocalAsset.preset.elements[0].properties.imageAssetId = 'legacy_asset_1';
  let localAssetRejected = false;
  try {
    await importPresetPackageFile(
      new File([JSON.stringify(legacyWithLocalAsset)], 'legacy-local-asset.json', {
        type: 'application/json',
      }),
    );
  } catch (error) {
    localAssetRejected =
      error instanceof Error && error.message.includes('tidak disertakan');
  }
  assert(localAssetRejected, '3a: referensi aset lokal tanpa media tetap ditolak');
}

await runLegacyV1Tests()
  .then(() => {
    console.log('studioPresetTransferV1: all assertions passed');
  })
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
