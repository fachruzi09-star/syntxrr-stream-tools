import type {
  CanvasOrientation,
  PresetCategory,
  StudioElement,
  StudioPreset,
} from '../types';
import { defaultCanvasSpec } from './presetModel';
import { createStudioElementFromSource } from './studioElementCatalog';

export type StudioTemplateKind = 'blank' | 'gaming' | 'chatting' | 'music' | 'podcast';

export type StudioElementQuickAlignAction =
  | 'center_h'
  | 'center_v'
  | 'center_both'
  | 'fill'
  | 'fit_safe';

export interface StudioLogicalCanvasSpec {
  orientation: CanvasOrientation;
  kind: 'portrait' | 'landscape' | 'square';
  width: number;
  height: number;
  aspectRatio: number;
  shortLabel: string;
  resolutionLabel: string;
}

export interface StudioStageCanvasLayoutInput {
  stageWidth: number;
  stageHeight: number;
  orientation: CanvasOrientation;
  topInsetPx?: number;
  bottomInsetPx?: number;
  leftInsetPx?: number;
  rightInsetPx?: number;
  minWidthPx?: number;
  minHeightPx?: number;
}

export interface StudioStageCanvasLayout {
  logicalWidth: number;
  logicalHeight: number;
  aspectRatio: number;
  displayWidth: number;
  displayHeight: number;
  scaleFactor: number;
  scalePercent: number;
  availableWidth: number;
  availableHeight: number;
}

export interface StudioSafeZoneSpec {
  orientation: CanvasOrientation;
  outerMarginPct: number;
  topClearancePct: number;
  bottomClearancePct: number;
  rightActionClearancePct: number;
  topLabel: string;
  bottomLabel: string;
  rightLabel?: string;
}

const round1 = (value: number): number => Math.round(value * 10) / 10;

export function getStudioLogicalCanvasSpec(
  orientation: CanvasOrientation,
): StudioLogicalCanvasSpec {
  const base = defaultCanvasSpec(orientation);
  const kind =
    orientation === '16:9'
      ? 'landscape'
      : orientation === '1:1'
      ? 'square'
      : 'portrait';
  const shortLabel =
    orientation === '16:9'
      ? '16:9 Landscape'
      : orientation === '1:1'
      ? '1:1 Square'
      : '9:16 Portrait';

  return {
    orientation,
    kind,
    width: base.width,
    height: base.height,
    aspectRatio: base.width / base.height,
    shortLabel,
    resolutionLabel: `${base.width}×${base.height}`,
  };
}

/**
 * Computes exact uniform-scaled canvas display dimensions that fit cleanly inside
 * available stage space after accounting for floating headers/docks, preserving
 * exact 9:16, 16:9, or 1:1 aspect ratio without stretching or clipping.
 */
export function computeStudioStageCanvasLayout(
  input: StudioStageCanvasLayoutInput,
): StudioStageCanvasLayout {
  const spec = getStudioLogicalCanvasSpec(input.orientation);
  const topInset = Math.max(0, Number(input.topInsetPx) || 0);
  const bottomInset = Math.max(0, Number(input.bottomInsetPx) || 0);
  const leftInset = Math.max(0, Number(input.leftInsetPx) || 0);
  const rightInset = Math.max(0, Number(input.rightInsetPx) || 0);

  const stageW = Number.isFinite(input.stageWidth) && input.stageWidth > 0 ? input.stageWidth : 360;
  const stageH = Number.isFinite(input.stageHeight) && input.stageHeight > 0 ? input.stageHeight : 560;

  const minW = Math.max(120, Number(input.minWidthPx) || 140);
  const minH = Math.max(120, Number(input.minHeightPx) || 140);

  const availableWidth = Math.max(minW, stageW - leftInset - rightInset);
  const availableHeight = Math.max(minH, stageH - topInset - bottomInset);

  const scaleByW = availableWidth / spec.width;
  const scaleByH = availableHeight / spec.height;
  const scaleFactor = Math.max(0.05, Math.min(scaleByW, scaleByH));

  const displayWidth = Math.max(1, Math.round(spec.width * scaleFactor));
  const displayHeight = Math.max(1, Math.round(displayWidth / spec.aspectRatio));

  return {
    logicalWidth: spec.width,
    logicalHeight: spec.height,
    aspectRatio: spec.aspectRatio,
    displayWidth,
    displayHeight,
    scaleFactor,
    scalePercent: Math.round(scaleFactor * 100),
    availableWidth: Math.round(availableWidth),
    availableHeight: Math.round(availableHeight),
  };
}

export function getStudioSafeZoneSpec(
  orientation: CanvasOrientation,
): StudioSafeZoneSpec {
  if (orientation === '16:9') {
    return {
      orientation,
      outerMarginPct: 5,
      topClearancePct: 6,
      bottomClearancePct: 10,
      rightActionClearancePct: 0,
      topLabel: 'AREA AMAN SIARAN (5% MARGIN)',
      bottomLabel: 'LOWER THIRD / DESKRIPSI STREAM',
    };
  }
  if (orientation === '1:1') {
    return {
      orientation,
      outerMarginPct: 6,
      topClearancePct: 8,
      bottomClearancePct: 10,
      rightActionClearancePct: 0,
      topLabel: 'HEADER & INFO HOST (1:1)',
      bottomLabel: 'FOOTER / KOMENTAR AMAN',
    };
  }
  return {
    orientation: '9:16',
    outerMarginPct: 4,
    topClearancePct: 11,
    bottomClearancePct: 18,
    rightActionClearancePct: 13,
    topLabel: 'HEADER TIKTOK LIVE (HOST / VIEWER)',
    bottomLabel: 'ZONA KOMENTAR & CAPTION TIKTOK',
    rightLabel: 'TOMBOL AKSI',
  };
}

export function computeQuickAlignGeometry(
  element: Pick<StudioElement, 'x' | 'y' | 'width' | 'height'>,
  action: StudioElementQuickAlignAction,
): Partial<Pick<StudioElement, 'x' | 'y' | 'width' | 'height'>> {
  const safeW = Math.max(4, Math.min(100, Number(element.width) || 20));
  const safeH = Math.max(2, Math.min(100, Number(element.height) || 10));

  switch (action) {
    case 'center_h':
      return { x: round1(Math.max(0, (100 - safeW) / 2)) };
    case 'center_v':
      return { y: round1(Math.max(0, (100 - safeH) / 2)) };
    case 'center_both':
      return {
        x: round1(Math.max(0, (100 - safeW) / 2)),
        y: round1(Math.max(0, (100 - safeH) / 2)),
      };
    case 'fill':
      return { x: 0, y: 0, width: 100, height: 100 };
    case 'fit_safe':
      return { x: 6, y: 12, width: 88, height: 70 };
  }
}

export function presetMatchesFilter(
  preset: StudioPreset,
  filter: PresetCategory | CanvasOrientation,
  searchQuery: string = '',
): boolean {
  const q = searchQuery.trim().toLowerCase();
  if (q) {
    const hay = `${preset.name} ${preset.description || ''} ${preset.canvasOrientation}`.toLowerCase();
    if (!hay.includes(q)) return false;
  }

  if (filter === 'all') return true;
  if (filter === 'favorites') return Boolean(preset.isFavorite);
  if (filter === '9:16' || filter === 'hp_screen') {
    return preset.canvasOrientation === '9:16';
  }
  if (filter === '16:9' || filter === 'landscape') {
    return preset.canvasOrientation === '16:9';
  }
  if (filter === '1:1' || filter === 'portrait') {
    return preset.canvasOrientation === '1:1' || preset.category === 'portrait';
  }
  return preset.category === filter;
}

/**
 * Generates orientation-aware starter templates tailored accurately to 9:16, 16:9, or 1:1.
 */
export function generateOrientationAwareTemplateElements(
  template: StudioTemplateKind,
  orientation: CanvasOrientation,
): StudioElement[] {
  if (template === 'blank') return [];

  const elements: StudioElement[] = [];
  const pushEl = (
    type: StudioElement['type'],
    overrides: Parameters<typeof createStudioElementFromSource>[2],
  ) => {
    elements.push(createStudioElementFromSource(type, elements, overrides));
  };

  if (orientation === '16:9') {
    if (template === 'gaming') {
      pushEl('screen_capture', {
        name: 'Layar Game Utama (16:9)',
        x: 0,
        y: 0,
        width: 100,
        height: 100,
        locked: false,
      });
      pushEl('camera', {
        name: 'Facecam Sudut Bawah',
        x: 74,
        y: 62,
        width: 23,
        height: 32,
        properties: { borderRadius: 16, borderColor: '#F2C230', borderWidth: 3 },
      });
      pushEl('chat_message', {
        name: 'Live Chat Penonton',
        x: 3,
        y: 56,
        width: 30,
        height: 36,
        opacity: 88,
        properties: { maxMessages: 4, bgOpacity: 75 },
      });
      pushEl('event_alert', {
        name: 'Notifikasi Gift & Follow',
        x: 32,
        y: 5,
        width: 36,
        height: 14,
      });
      return elements;
    }

    if (template === 'chatting') {
      pushEl('camera', {
        name: 'Kamera Utama Full Frame',
        x: 0,
        y: 0,
        width: 100,
        height: 100,
        properties: { facingMode: 'user', borderWidth: 0, borderRadius: 0 },
      });
      pushEl('chat_message', {
        name: 'Chat Penonton Kanan',
        x: 68,
        y: 18,
        width: 29,
        height: 68,
        opacity: 88,
        properties: { maxMessages: 6 },
      });
      pushEl('text', {
        name: 'Judul Room Siaran',
        x: 3,
        y: 5,
        width: 44,
        height: 10,
        properties: { text: 'NGOBROL MALAM BARENG', fontSize: 22, fontWeight: 'bold' },
      });
      pushEl('live_viewer_counter', {
        name: 'Penonton LIVE',
        x: 78,
        y: 5,
        width: 19,
        height: 10,
      });
      return elements;
    }

    if (template === 'music') {
      pushEl('shape', {
        name: 'Latar Musik Studio',
        x: 0,
        y: 0,
        width: 100,
        height: 100,
        locked: true,
        properties: { backgroundColor: '#0F131B', borderWidth: 0, borderRadius: 0 },
      });
      pushEl('song_request', {
        name: 'Pemutar Lagu & Request',
        x: 4,
        y: 12,
        width: 52,
        height: 26,
        properties: { showArt: true, showRequester: true, showQueueCount: true },
      });
      pushEl('lyrics', {
        name: 'Lirik Sinkronisasi',
        x: 4,
        y: 44,
        width: 52,
        height: 38,
        properties: { autoFetchLyrics: true, align: 'left' },
      });
      pushEl('chat_message', {
        name: 'Antrean Request Chat',
        x: 60,
        y: 12,
        width: 36,
        height: 76,
        properties: { maxMessages: 6 },
      });
      return elements;
    }

    // podcast (16:9)
    pushEl('camera', {
      name: 'Host Kamera',
      x: 3,
      y: 12,
      width: 46,
      height: 62,
      properties: { facingMode: 'user', borderRadius: 16, borderColor: '#F2C230' },
    });
    pushEl('screen_capture', {
      name: 'Tampilan Tamu / Materi',
      x: 51,
      y: 12,
      width: 46,
      height: 62,
      properties: { borderRadius: 16 },
    });
    pushEl('running_text', {
      name: 'Ticker Topik Podcast',
      x: 3,
      y: 82,
      width: 94,
      height: 11,
      properties: { text: 'DISKUSI LIVE • KIRIM PERTANYAAN KALIAN DI CHAT!', speed: 4 },
    });
    return elements;
  }

  if (orientation === '1:1') {
    if (template === 'gaming') {
      pushEl('screen_capture', {
        name: 'Layar Game (1:1)',
        x: 0,
        y: 12,
        width: 100,
        height: 60,
      });
      pushEl('camera', {
        name: 'Facecam Kotak',
        x: 68,
        y: 4,
        width: 26,
        height: 26,
        properties: { borderRadius: 16, borderColor: '#F2C230' },
      });
      pushEl('chat_message', {
        name: 'Live Chat',
        x: 5,
        y: 74,
        width: 90,
        height: 22,
        opacity: 90,
      });
      return elements;
    }

    if (template === 'music') {
      pushEl('song_request', {
        name: 'Now Playing Widget',
        x: 6,
        y: 14,
        width: 88,
        height: 24,
      });
      pushEl('lyrics', {
        name: 'Lirik Lagu',
        x: 6,
        y: 42,
        width: 88,
        height: 28,
      });
      pushEl('chat_message', {
        name: 'Chat Request',
        x: 6,
        y: 73,
        width: 88,
        height: 22,
      });
      return elements;
    }

    if (template === 'podcast') {
      pushEl('camera', {
        name: 'Kamera Host (1:1)',
        x: 4,
        y: 8,
        width: 92,
        height: 54,
        properties: { borderRadius: 16 },
      });
      pushEl('dynamic_text', {
        name: 'Judul Episode',
        x: 6,
        y: 65,
        width: 88,
        height: 12,
        properties: { template: 'PODCAST LIVE • {waktu}' },
      });
      pushEl('chat_message', {
        name: 'Komentar Penonton',
        x: 6,
        y: 79,
        width: 88,
        height: 17,
      });
      return elements;
    }

    // chatting 1:1
    pushEl('camera', {
      name: 'Kamera Utama',
      x: 0,
      y: 0,
      width: 100,
      height: 100,
      properties: { facingMode: 'user', borderRadius: 0, borderWidth: 0 },
    });
    pushEl('event_alert', {
      name: 'Alert Gift & Follow',
      x: 10,
      y: 6,
      width: 80,
      height: 14,
    });
    pushEl('chat_message', {
      name: 'Chat Kaca',
      x: 6,
      y: 68,
      width: 88,
      height: 26,
      opacity: 85,
    });
    return elements;
  }

  // Default 9:16 Portrait (HP / TikTok LIVE Vertical)
  if (template === 'gaming') {
    pushEl('screen_capture', {
      name: 'Layar Game (Screen Capture)',
      x: 0,
      y: 22,
      width: 100,
      height: 46,
      locked: false,
    });
    pushEl('camera', {
      name: 'Facecam Portrait',
      x: 6,
      y: 5,
      width: 30,
      height: 16,
      properties: { borderRadius: 16, borderColor: '#F2C230', borderWidth: 3 },
    });
    pushEl('event_alert', {
      name: 'Alert Gift & Follow',
      x: 38,
      y: 6,
      width: 56,
      height: 12,
    });
    pushEl('chat_message', {
      name: 'Live Chat Penonton',
      x: 5,
      y: 71,
      width: 84,
      height: 18,
      opacity: 90,
      properties: { maxMessages: 4 },
    });
    pushEl('running_text', {
      name: 'Running Text Info',
      x: 0,
      y: 92,
      width: 100,
      height: 6,
      properties: { text: 'TAP LAYAR & FOLLOW • REQUEST LAGU KETIK !play JUDUL', speed: 4 },
    });
    return elements;
  }

  if (template === 'chatting') {
    pushEl('camera', {
      name: 'Kamera Utama Full Frame',
      x: 0,
      y: 0,
      width: 100,
      height: 100,
      properties: { facingMode: 'user', borderWidth: 0, borderRadius: 0 },
    });
    pushEl('event_alert', {
      name: 'Alert Gift & Follow',
      x: 8,
      y: 12,
      width: 84,
      height: 11,
    });
    pushEl('progress_bar', {
      name: 'Target Gift Hari Ini',
      x: 6,
      y: 54,
      width: 82,
      height: 10,
    });
    pushEl('chat_message', {
      name: 'Kotak Chat Kaca',
      x: 5,
      y: 66,
      width: 82,
      height: 22,
      opacity: 85,
      properties: { maxMessages: 5 },
    });
    return elements;
  }

  if (template === 'music') {
    pushEl('song_request', {
      name: 'Now Playing Widget',
      x: 5,
      y: 14,
      width: 90,
      height: 16,
      properties: { showArt: true, showRequester: true, showQueueCount: true },
    });
    pushEl('lyrics', {
      name: 'Lirik Sinkronisasi',
      x: 5,
      y: 33,
      width: 90,
      height: 22,
      properties: { autoFetchLyrics: true, align: 'center' },
    });
    pushEl('chat_message', {
      name: 'Request Queue Chat',
      x: 5,
      y: 58,
      width: 84,
      height: 24,
      opacity: 90,
      properties: { maxMessages: 5 },
    });
    return elements;
  }

  // podcast 9:16
  pushEl('camera', {
    name: 'Host Kamera Atas',
    x: 4,
    y: 8,
    width: 92,
    height: 36,
    properties: { borderRadius: 16, borderColor: '#F2C230' },
  });
  pushEl('screen_capture', {
    name: 'Materi / Layar Tamu',
    x: 4,
    y: 46,
    width: 92,
    height: 28,
    properties: { borderRadius: 14 },
  });
  pushEl('chat_message', {
    name: 'Tanya Jawab Chat',
    x: 4,
    y: 76,
    width: 82,
    height: 16,
    opacity: 88,
  });
  return elements;
}
