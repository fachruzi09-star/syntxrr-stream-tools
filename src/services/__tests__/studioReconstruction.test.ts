// Regression tests for SYNTXRR Studio reconstruction (Canvas layout, Presets, Templates, Inspectors, Music fallback honesty)
// Run via: bun run src/services/__tests__/studioReconstruction.test.ts

import fs from 'node:fs';
import path from 'node:path';
import type { CanvasOrientation, StudioPreset } from '../../types';
import {
  computeQuickAlignGeometry,
  computeStudioStageCanvasLayout,
  generateOrientationAwareTemplateElements,
  getStudioLogicalCanvasSpec,
  getStudioSafeZoneSpec,
  presetMatchesFilter,
  type StudioTemplateKind,
} from '../studioCanvasLayout';
import {
  STUDIO_ELEMENT_CATALOG,
  createStudioElementFromSource,
} from '../studioElementCatalog';
import {
  InternetArchiveMusicAdapter,
  MusicCatalogOrchestrator,
  WikimediaCommonsMusicAdapter,
} from '../musicCatalogProviders';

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

function assertNear(actual: number, expected: number, tolerance: number, message: string): void {
  if (Math.abs(actual - expected) > tolerance) {
    throw new Error(
      `Assertion failed (${message}): expected=${expected}±${tolerance} actual=${actual}`,
    );
  }
}

async function runTests(): Promise<void> {
  // 1. Canvas logical specs & exact aspect fitting across device viewports
  const viewports: Array<{ name: string; w: number; h: number; top: number; bottom: number }> = [
    { name: 'portrait_phone', w: 360, h: 680, top: 44, bottom: 96 },
    { name: 'landscape_phone', w: 800, h: 360, top: 40, bottom: 64 },
    { name: 'tablet', w: 768, h: 1024, top: 52, bottom: 96 },
    { name: 'desktop', w: 1280, h: 800, top: 56, bottom: 96 },
  ];
  const orientations: CanvasOrientation[] = ['9:16', '16:9', '1:1'];

  for (const orientation of orientations) {
    const spec = getStudioLogicalCanvasSpec(orientation);
    assert(spec.width > 0 && spec.height > 0, `spec dimensions positive for ${orientation}`);
    assertEqual(spec.resolutionLabel, `${spec.width}×${spec.height}`, `resolution label for ${orientation}`);

    for (const vp of viewports) {
      const layout = computeStudioStageCanvasLayout({
        stageWidth: vp.w,
        stageHeight: vp.h,
        orientation,
        topInsetPx: vp.top,
        bottomInsetPx: vp.bottom,
        leftInsetPx: 16,
        rightInsetPx: 16,
      });
      assert(layout.displayWidth <= vp.w, `${vp.name}/${orientation} fits width`);
      assert(layout.displayHeight <= vp.h, `${vp.name}/${orientation} fits height`);
      assert(layout.scalePercent >= 5, `${vp.name}/${orientation} reasonable scale`);
      assertNear(
        layout.displayWidth / layout.displayHeight,
        spec.aspectRatio,
        0.02,
        `${vp.name}/${orientation} exact aspect ratio without stretch`,
      );
    }
  }

  // 2. Safe zone specs for 9:16, 16:9, 1:1
  const safe916 = getStudioSafeZoneSpec('9:16');
  const safe169 = getStudioSafeZoneSpec('16:9');
  const safe11 = getStudioSafeZoneSpec('1:1');
  assert(safe916.rightActionClearancePct > 0, '9:16 reserves right action zone for TikTok LIVE');
  assertEqual(safe169.rightActionClearancePct, 0, '16:9 uses broadcast safe frame');
  assert(safe11.topClearancePct > 0 && safe11.bottomClearancePct > 0, '1:1 has top/bottom clearance');

  // 3. Quick align geometry helper
  const rect = { x: 10, y: 12, width: 30, height: 20 };
  assertEqual(computeQuickAlignGeometry(rect, 'center_h').x, 35, 'center_h computes horizontal midpoint');
  assertEqual(computeQuickAlignGeometry(rect, 'center_v').y, 40, 'center_v computes vertical midpoint');
  const centerBoth = computeQuickAlignGeometry(rect, 'center_both');
  assertEqual(centerBoth.x, 35, 'center_both horizontal');
  assertEqual(centerBoth.y, 40, 'center_both vertical');
  const fill = computeQuickAlignGeometry(rect, 'fill');
  assertEqual(fill.width, 100, 'fill covers full width');
  assertEqual(fill.height, 100, 'fill covers full height');
  const fitSafe = computeQuickAlignGeometry(rect, 'fit_safe');
  assertEqual(fitSafe.x, 6, 'fit_safe left margin');
  assertEqual(fitSafe.width, 88, 'fit_safe width');

  // 4. Shared preset filtering & search
  const mockPresets: StudioPreset[] = [
    {
      id: 'p_hp',
      name: 'Gaming Mobile 9:16',
      category: 'hp_screen',
      canvasOrientation: '9:16',
      elements: [],
      createdAt: 1,
      isFavorite: true,
      description: 'TikTok portrait',
    },
    {
      id: 'p_pc',
      name: 'Podcast Desktop',
      category: 'landscape',
      canvasOrientation: '16:9',
      elements: [],
      createdAt: 2,
      isFavorite: false,
      description: 'Dual cam horizontal',
    },
    {
      id: 'p_sq',
      name: 'Music Square',
      category: 'portrait',
      canvasOrientation: '1:1',
      elements: [],
      createdAt: 3,
      isFavorite: false,
      description: 'Square canvas',
    },
  ];
  assertEqual(
    mockPresets.filter((p) => presetMatchesFilter(p, 'all')).length,
    3,
    'filter all returns every preset',
  );
  assertEqual(
    mockPresets.filter((p) => presetMatchesFilter(p, 'favorites')).map((p) => p.id).join(','),
    'p_hp',
    'filter favorites returns starred preset',
  );
  assertEqual(
    mockPresets.filter((p) => presetMatchesFilter(p, 'hp_screen')).map((p) => p.id).join(','),
    'p_hp',
    'filter hp_screen matches 9:16',
  );
  assertEqual(
    mockPresets.filter((p) => presetMatchesFilter(p, 'landscape')).map((p) => p.id).join(','),
    'p_pc',
    'filter landscape matches 16:9',
  );
  assertEqual(
    mockPresets.filter((p) => presetMatchesFilter(p, 'portrait')).map((p) => p.id).join(','),
    'p_sq',
    'filter portrait matches 1:1',
  );
  assertEqual(
    mockPresets.filter((p) => presetMatchesFilter(p, 'all', 'podcast')).map((p) => p.id).join(','),
    'p_pc',
    'search matches preset name case-insensitively',
  );

  // 5. Orientation-aware templates across all 5 template kinds x 3 orientations
  const templateKinds: StudioTemplateKind[] = ['blank', 'gaming', 'chatting', 'music', 'podcast'];
  for (const orient of orientations) {
    for (const tmpl of templateKinds) {
      const elements = generateOrientationAwareTemplateElements(tmpl, orient);
      if (tmpl === 'blank') {
        assertEqual(elements.length, 0, `blank template empty for ${orient}`);
      } else {
        assert(elements.length >= 3, `${tmpl} template (${orient}) populates at least 3 elements`);
        for (const el of elements) {
          assert(el.x >= 0 && el.x + el.width <= 100.01, `${tmpl}/${orient}/${el.type} fits X bounds`);
          assert(el.y >= 0 && el.y + el.height <= 100.01, `${tmpl}/${orient}/${el.type} fits Y bounds`);
        }
      }
    }
  }

  // 6. Catalog covers all 26 element types and cascading placement clamps inside bounds
  assertEqual(STUDIO_ELEMENT_CATALOG.length, 26, 'Studio element catalog preserves all 26 element types');
  const cascaded: ReturnType<typeof createStudioElementFromSource>[] = [];
  for (const entry of STUDIO_ELEMENT_CATALOG) {
    const el = createStudioElementFromSource(entry.type, cascaded);
    assert(el.x >= 0 && el.x + el.width <= 100.01, `cascaded ${entry.type} stays within canvas width`);
    assert(el.y >= 0 && el.y + el.height <= 100.01, `cascaded ${entry.type} stays within canvas height`);
    cascaded.push(el);
  }

  // 7. Song Request honest error reporting on Wikimedia & Internet Archive HTTP/network failures
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async () => new Response('upstream error', { status: 503 })) as typeof fetch;

    const wiki = new WikimediaCommonsMusicAdapter();
    let wikiThrew = false;
    try {
      await wiki.search('ambient', { enableWikimediaCatalog: true } as any);
    } catch (error) {
      wikiThrew = error instanceof Error && error.message.includes('HTTP 503');
    }
    assert(wikiThrew, 'WikimediaCommonsMusicAdapter propagates HTTP 503 instead of empty array');

    const ia = new InternetArchiveMusicAdapter();
    let iaThrew = false;
    try {
      await ia.search('ambient', { enableOpenCcCatalog: true } as any);
    } catch (error) {
      iaThrew = error instanceof Error && error.message.includes('HTTP 503');
    }
    assert(iaThrew, 'InternetArchiveMusicAdapter propagates HTTP 503 instead of empty array');

    const orchestrator = new MusicCatalogOrchestrator();
    const summary = await orchestrator.searchCatalog('ambient', {
      enableAudiusCatalog: false,
      enableOpenCcCatalog: true,
      enableWikimediaCatalog: true,
      enableLocalAuthorizedCatalog: false,
    } as any);
    assert(
      summary.providerFailures?.some((f) => f.provider === 'internet_archive') &&
        summary.providerFailures?.some((f) => f.provider === 'wikimedia_commons'),
      'Orchestrator records providerFailures for both Open CC Archive and Wikimedia Commons when unreachable',
    );
    assert(
      (summary.errorMessage || '').toLowerCase().includes('gagal dihubungi'),
      'Orchestrator clearly differentiates unreachable providers from empty song catalog',
    );
  } finally {
    globalThis.fetch = originalFetch;
  }

  // 8. Static source parity across StudioView, StudioPresetHub, and PresetManagerView
  const studioSource = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/StudioView.tsx'),
    'utf8',
  );
  const hubSource = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/studio/StudioPresetHub.tsx'),
    'utf8',
  );
  const managerSource = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/PresetManagerView.tsx'),
    'utf8',
  );

  for (const [label, src] of [
    ['StudioView.tsx', studioSource],
    ['StudioPresetHub.tsx', hubSource],
    ['PresetManagerView.tsx', managerSource],
  ] as const) {
    assert(src.includes('presetMatchesFilter'), `${label} uses shared presetMatchesFilter`);
    assert(src.includes('StudioTemplateKind'), `${label} uses shared StudioTemplateKind`);
    assert(!src.includes('window.confirm'), `${label} avoids blocking window.confirm`);
    assert(src.includes('Hapus Preset'), `${label} renders in-app preset delete confirmation modal`);
  }
  assert(hubSource.includes("'podcast'"), 'StudioPresetHub.tsx exposes Dual / Podcast starter template');
  assert(managerSource.includes("'podcast'"), 'PresetManagerView.tsx exposes Dual / Podcast starter template');
  assert(studioSource.includes('activePreset.backgroundUri'), 'StudioView renders preset background media');
  assert(studioSource.includes('computeStudioStageCanvasLayout'), 'StudioView uses computeStudioStageCanvasLayout');
  assert(studioSource.includes('generateOrientationAwareTemplateElements'), 'StudioView uses orientation-aware templates');
  assert(managerSource.includes('generateOrientationAwareTemplateElements'), 'PresetManagerView uses orientation-aware templates');
}

await runTests()
  .then(() => {
    console.log('studioReconstruction: all assertions passed');
  })
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
