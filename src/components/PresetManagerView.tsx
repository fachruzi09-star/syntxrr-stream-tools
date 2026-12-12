import React, { useRef, useState } from 'react';
import {
  StudioPreset,
  PresetCategory,
  CanvasOrientation,
} from '../types';
import { importPresetPackageFile, exportPresetPackageFile } from '../services/presetTransfer';
import { StorageService } from '../services/storage';
import {
  generateOrientationAwareTemplateElements,
  presetMatchesFilter,
  type StudioTemplateKind,
} from '../services/studioCanvasLayout';
import {
  Layout,
  Plus,
  Copy,
  Trash2,
  Edit2,
  Star,
  Check,
  Smartphone,
  Monitor,
  Square,
  ArrowRight,
  X,
  Download,
  Upload,
  Search,
} from 'lucide-react';

interface PresetManagerViewProps {
  presets: StudioPreset[];
  activePresetId: string;
  isModeBMutationLocked?: boolean;
  onSelectPreset: (presetId: string) => void;
  onCreatePreset: (
    preset: Omit<StudioPreset, 'id' | 'createdAt'>
  ) => void | boolean | Promise<void | boolean>;
  onCanImportPreset?: () => Promise<boolean>;
  onDuplicatePreset: (presetId: string) => void;
  onDeletePreset: (presetId: string) => void;
  onRenamePreset: (presetId: string, newName: string) => void;
  onToggleFavorite: (presetId: string) => void;
  onNavigateToStudio: () => void;
}

const AspectWireframe: React.FC<{ orientation: CanvasOrientation; active: boolean }> = ({
  orientation,
  active,
}) => {
  const frameClass =
    orientation === '9:16'
      ? 'w-6 h-10'
      : orientation === '16:9'
      ? 'w-11 h-6'
      : 'w-8 h-8';

  return (
    <div
      aria-hidden="true"
      className="w-12 h-12 rounded-xl bg-[var(--app-surface-muted)] border border-[var(--app-border)] flex items-center justify-center shrink-0"
    >
      <div
        className={`${frameClass} rounded border flex flex-col justify-between p-1 ${
          active
            ? 'border-[var(--app-accent)] bg-[var(--app-accent-soft)]'
            : 'border-[var(--app-border-strong)] bg-[var(--app-surface)]'
        }`}
      >
        <div className="h-1 w-2/3 rounded-full bg-current opacity-40" />
        <div className="h-1.5 w-full rounded-sm bg-current opacity-20" />
      </div>
    </div>
  );
};

export const PresetManagerView: React.FC<PresetManagerViewProps> = ({
  presets,
  activePresetId,
  isModeBMutationLocked = false,
  onSelectPreset,
  onCreatePreset,
  onCanImportPreset,
  onDuplicatePreset,
  onDeletePreset,
  onRenamePreset,
  onToggleFavorite,
  onNavigateToStudio,
}) => {
  const [activeCategory, setActiveCategory] = useState<PresetCategory>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [isCreateModalOpen, setIsCreateModalOpen] = useState(false);
  const [editingPresetId, setEditingPresetId] = useState<string | null>(null);
  const [editingName, setEditingName] = useState('');
  const [pendingDeletePresetId, setPendingDeletePresetId] = useState<string | null>(null);
  const presetImportInputRef = useRef<HTMLInputElement>(null);
  const isTransferringRef = useRef(false);
  const [isTransferringPreset, setIsTransferringPreset] = useState(false);
  const [transferNotice, setTransferNotice] = useState<{
    message: string;
    tone: 'success' | 'error';
  } | null>(null);
  const [createModalError, setCreateModalError] = useState<string | null>(null);

  const [newPresetName, setNewPresetName] = useState('');
  const [newCategory, setNewCategory] = useState<PresetCategory>('hp_screen');
  const [newOrientation, setNewOrientation] = useState<CanvasOrientation>('9:16');
  const [newDescription, setNewDescription] = useState('');
  const [starterTemplate, setStarterTemplate] = useState<StudioTemplateKind>('gaming');

  const filteredPresets = presets.filter((p) =>
    presetMatchesFilter(p, activeCategory, searchQuery)
  );
  const pendingDeletePreset = pendingDeletePresetId
    ? presets.find((p) => p.id === pendingDeletePresetId) || null
    : null;

  const notifyLockedModeB = () => {
    setTransferNotice({
      message:
        'Perubahan struktur preset (buat, impor, ubah nama, duplikasi, hapus, atau ganti preset) diblokir saat siaran Mode B aktif. Hentikan siaran terlebih dahulu.',
      tone: 'error',
    });
  };

  const handleStartRename = (preset: StudioPreset) => {
    if (isModeBMutationLocked) {
      notifyLockedModeB();
      return;
    }
    setEditingPresetId(preset.id);
    setEditingName(preset.name);
  };

  const handleSaveRename = (presetId: string) => {
    if (isModeBMutationLocked) {
      setEditingPresetId(null);
      notifyLockedModeB();
      return;
    }
    if (editingName.trim()) {
      onRenamePreset(presetId, editingName.trim());
    }
    setEditingPresetId(null);
  };

  const rollbackImportedMedia = async (assetIds: string[]) => {
    for (const assetId of assetIds) {
      try {
        await StorageService.deleteStudioMediaAsset(assetId);
      } catch {
        // Best-effort cleanup of orphaned media when preset creation is cancelled or fails.
      }
    }
  };

  const handleExportPreset = async (preset: StudioPreset) => {
    if (isTransferringRef.current) return;
    isTransferringRef.current = true;
    setIsTransferringPreset(true);
    setTransferNotice(null);
    try {
      await exportPresetPackageFile(preset);
      setTransferNotice({
        message: `Preset “${preset.name}” berhasil diekspor beserta media lokal yang dipakai.`,
        tone: 'success',
      });
    } catch (error) {
      setTransferNotice({
        message: error instanceof Error ? error.message : 'Preset gagal diekspor.',
        tone: 'error',
      });
    } finally {
      isTransferringRef.current = false;
      setIsTransferringPreset(false);
    }
  };

  const handleImportPresetFile = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file || isTransferringRef.current) return;
    if (isModeBMutationLocked) {
      notifyLockedModeB();
      return;
    }
    isTransferringRef.current = true;
    setIsTransferringPreset(true);
    setTransferNotice(null);
    try {
      if (onCanImportPreset && !(await onCanImportPreset())) {
        setTransferNotice({
          message:
            'Impor preset diblokir saat siaran Mode B aktif atau sibuk. Hentikan siaran terlebih dahulu.',
          tone: 'error',
        });
        return;
      }

      const imported = await importPresetPackageFile(file);
      const baseName = imported.preset.name.trim();
      const existingNames = new Set(presets.map((preset) => preset.name.trim().toLowerCase()));
      let name = baseName;
      if (existingNames.has(name.toLowerCase())) {
        name = `${baseName} (Impor)`;
        let copyIndex = 2;
        while (existingNames.has(name.toLowerCase())) {
          name = `${baseName} (Impor ${copyIndex})`;
          copyIndex += 1;
        }
      }

      let created: void | boolean;
      try {
        created = await onCreatePreset({ ...imported.preset, name });
      } catch (createError) {
        await rollbackImportedMedia(imported.importedAssetIds);
        throw createError;
      }
      if (created === false) {
        await rollbackImportedMedia(imported.importedAssetIds);
        setTransferNotice({
          message:
            'Impor preset diblokir saat siaran Mode B aktif atau sibuk. Hentikan siaran terlebih dahulu.',
          tone: 'error',
        });
        return;
      }

      setTransferNotice({
        message: `Preset “${name}” berhasil diimpor${
          imported.importedMediaCount ? ` bersama ${imported.importedMediaCount} file media` : ''
        } dan langsung dipilih.`,
        tone: 'success',
      });
    } catch (error) {
      setTransferNotice({
        message: error instanceof Error ? error.message : 'File preset gagal diimpor.',
        tone: 'error',
      });
    } finally {
      isTransferringRef.current = false;
      setIsTransferringPreset(false);
    }
  };

  const handleCreateSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newPresetName.trim() || isTransferringRef.current) return;
    if (isModeBMutationLocked) {
      setCreateModalError(
        'Pembuatan preset baru diblokir saat siaran Mode B aktif. Hentikan siaran terlebih dahulu.'
      );
      return;
    }

    const elements = generateOrientationAwareTemplateElements(starterTemplate, newOrientation);

    isTransferringRef.current = true;
    setIsTransferringPreset(true);
    setCreateModalError(null);
    try {
      const created = await onCreatePreset({
        name: newPresetName.trim(),
        category: newCategory,
        canvasOrientation: newOrientation,
        elements,
        isFavorite: false,
        description: newDescription.trim() || 'Preset tata letak kustom SYNTXRR STREAM',
        thumbnailColor: '#1E232D',
      });

      if (created === false) {
        setCreateModalError(
          'Pembuatan preset diblokir saat siaran Mode B aktif atau sibuk. Hentikan siaran terlebih dahulu.'
        );
        return;
      }

      setIsCreateModalOpen(false);
      setNewPresetName('');
      setNewDescription('');
      setCreateModalError(null);
    } catch (error) {
      setCreateModalError(
        error instanceof Error ? error.message : 'Preset gagal disimpan ke penyimpanan lokal.'
      );
    } finally {
      isTransferringRef.current = false;
      setIsTransferringPreset(false);
    }
  };

  return (
    <div className="space-y-4 pb-6">
      {/* Compact Header Action Bar */}
      <header className="rounded-2xl bg-[var(--app-surface)] border border-[var(--app-border)] p-3.5 sm:p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex items-baseline gap-2.5 min-w-0">
            <h1 className="font-display text-lg sm:text-xl font-bold text-[var(--app-text)] tracking-tight truncate">
              Manajer Preset
            </h1>
            <span className="text-xs text-[var(--app-text-muted)] tabular-metrics whitespace-nowrap">
              {presets.length} Tersimpan
            </span>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <input
              ref={presetImportInputRef}
              type="file"
              accept=".json,application/json"
              className="hidden"
              onChange={handleImportPresetFile}
            />
            <button
              type="button"
              disabled={isTransferringPreset || isModeBMutationLocked}
              onClick={() => {
                if (isModeBMutationLocked) {
                  notifyLockedModeB();
                  return;
                }
                presetImportInputRef.current?.click();
              }}
              className="btn-press min-h-[44px] px-3 rounded-xl bg-[var(--app-surface-muted)] hover:bg-[var(--app-surface-hover)] border border-[var(--app-border)] text-[var(--app-text)] font-semibold text-xs inline-flex items-center gap-1.5 disabled:opacity-50 whitespace-nowrap"
            >
              <Upload className="w-4 h-4 text-[var(--app-accent-text)]" />
              <span>Impor</span>
            </button>
            <button
              type="button"
              disabled={isModeBMutationLocked}
              onClick={() => {
                if (isModeBMutationLocked) {
                  notifyLockedModeB();
                  return;
                }
                setCreateModalError(null);
                setIsCreateModalOpen(true);
              }}
              className="btn-press min-h-[44px] px-3.5 rounded-xl bg-[var(--app-accent)] hover:bg-[var(--app-accent-hover)] disabled:opacity-50 text-[var(--app-accent-ink)] font-bold text-xs inline-flex items-center gap-1.5 whitespace-nowrap"
            >
              <Plus className="w-4 h-4" />
              <span>Buat Preset</span>
            </button>
          </div>
        </div>

        {/* Category Segmented Bar + Search */}
        <div className="pt-2.5 border-t border-[var(--app-border)] flex flex-col md:flex-row md:items-center justify-between gap-2">
          <div className="flex items-center gap-1 p-1 rounded-xl bg-[var(--app-surface-muted)] border border-[var(--app-border)] overflow-x-auto no-scrollbar">
            {(
              [
                { id: 'all', label: 'Semua' },
                { id: 'hp_screen', label: '9:16 HP' },
                { id: 'landscape', label: '16:9 PC' },
                { id: 'portrait', label: '1:1' },
                { id: 'favorites', label: 'Favorit' },
              ] as const
            ).map((cat) => (
              <button
                key={cat.id}
                type="button"
                onClick={() => setActiveCategory(cat.id)}
                className={`btn-press min-h-[44px] px-3 rounded-lg text-xs font-bold whitespace-nowrap shrink-0 transition-colors ${
                  activeCategory === cat.id
                    ? 'bg-[var(--app-accent)] text-[var(--app-accent-ink)]'
                    : 'text-[var(--app-text-secondary)] hover:text-[var(--app-text)]'
                }`}
              >
                {cat.label}
              </button>
            ))}
          </div>

          <div className="relative md:w-64 shrink-0">
            <Search className="w-3.5 h-3.5 text-[var(--app-text-muted)] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Cari nama preset..."
              className="w-full min-h-[44px] pl-8 pr-8 bg-[var(--app-surface-muted)] border border-[var(--app-border)] rounded-xl text-xs text-[var(--app-text)] placeholder-[var(--app-text-muted)] focus:outline-none focus:border-[var(--app-accent)]"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                aria-label="Hapus pencarian preset"
                className="min-h-[36px] min-w-[36px] absolute right-1 top-1/2 -translate-y-1/2 rounded-lg text-[var(--app-text-muted)] hover:text-[var(--app-text)] flex items-center justify-center"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        </div>

        {transferNotice && (
          <div
            role="status"
            aria-live="polite"
            className="rounded-xl border px-3.5 py-2.5 text-xs leading-relaxed anim-pop-in"
            style={
              transferNotice.tone === 'success'
                ? {
                    backgroundColor: 'var(--app-ok-soft)',
                    borderColor: 'color-mix(in srgb, var(--app-ok) 40%, transparent)',
                    color: 'var(--app-ok)',
                  }
                : {
                    backgroundColor: 'var(--app-error-soft)',
                    borderColor: 'color-mix(in srgb, var(--app-error) 45%, transparent)',
                    color: 'var(--app-error)',
                  }
            }
          >
            {transferNotice.message}
          </div>
        )}
      </header>

      {/* Filtered Empty State */}
      {filteredPresets.length === 0 ? (
        <section className="rounded-2xl bg-[var(--app-surface)] border border-[var(--app-border)] p-6 text-center space-y-2">
          <p className="text-sm font-bold text-[var(--app-text)]">
            Tidak ada preset yang cocok dengan filter saat ini
          </p>
          <p className="text-xs text-[var(--app-text-secondary)]">
            Coba ubah kategori atau kata kunci pencarian untuk melihat preset yang tersimpan.
          </p>
          <button
            type="button"
            onClick={() => {
              setActiveCategory('all');
              setSearchQuery('');
            }}
            className="btn-press mt-2 min-h-[44px] px-4 rounded-xl bg-[var(--app-surface-muted)] border border-[var(--app-border)] text-xs font-semibold text-[var(--app-text)]"
          >
            Tampilkan Semua Preset
          </button>
        </section>
      ) : (
      /* Preset Cards Grid */
      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3.5">
        {filteredPresets.map((preset) => {
          const isActive = preset.id === activePresetId;

          return (
            <div
              key={preset.id}
              className={`rounded-2xl border flex flex-col justify-between overflow-hidden transition-colors ${
                isActive
                  ? 'bg-[var(--app-surface-elevated)] border-[var(--app-accent)]'
                  : 'bg-[var(--app-surface)] border-[var(--app-border)] hover:border-[var(--app-border-strong)]'
              }`}
            >
              <div className="p-4 space-y-2.5">
                <div className="flex items-start justify-between gap-2.5">
                  <div className="flex items-center gap-3 min-w-0 flex-1">
                    <AspectWireframe orientation={preset.canvasOrientation} active={isActive} />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5 text-[11px] text-[var(--app-text-muted)] tabular-metrics">
                        <span>{preset.canvasOrientation}</span>
                        <span aria-hidden="true">·</span>
                        <span>{preset.elements.length} elemen</span>
                        {isActive && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span className="font-bold text-[var(--app-ok)]">Aktif</span>
                          </>
                        )}
                      </div>

                      {editingPresetId === preset.id ? (
                        <div className="flex items-center gap-1.5 mt-1">
                          <input
                            type="text"
                            value={editingName}
                            onChange={(e) => setEditingName(e.target.value)}
                            className="flex-1 min-w-0 min-h-[44px] bg-[var(--app-surface-muted)] border border-[var(--app-accent)] rounded-xl px-2.5 text-xs font-bold text-[var(--app-text)] focus:outline-none"
                            autoFocus
                          />
                          <button
                            type="button"
                            onClick={() => handleSaveRename(preset.id)}
                            className="btn-press min-h-[44px] px-2.5 bg-[var(--app-accent)] text-[var(--app-accent-ink)] text-xs rounded-xl font-bold"
                          >
                            Simpan
                          </button>
                          <button
                            type="button"
                            onClick={() => setEditingPresetId(null)}
                            className="btn-press min-h-[44px] px-2.5 bg-[var(--app-surface-muted)] border border-[var(--app-border)] text-[var(--app-text-secondary)] text-xs rounded-xl font-semibold"
                          >
                            Batal
                          </button>
                        </div>
                      ) : (
                        <div className="flex items-center gap-1 mt-0.5">
                          <h2 className="font-display text-sm sm:text-base font-bold text-[var(--app-text)] tracking-tight truncate">
                            {preset.name}
                          </h2>
                          <button
                            type="button"
                            disabled={isModeBMutationLocked}
                            onClick={() => handleStartRename(preset)}
                            className="min-w-[44px] min-h-[44px] -my-2 rounded-xl text-[var(--app-text-muted)] hover:text-[var(--app-text)] disabled:opacity-40 flex items-center justify-center shrink-0"
                            aria-label={`Ubah nama ${preset.name}`}
                          >
                            <Edit2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      )}
                    </div>
                  </div>

                  <button
                    type="button"
                    onClick={() => onToggleFavorite(preset.id)}
                    aria-label={preset.isFavorite ? `Hapus favorit ${preset.name}` : `Favoritkan ${preset.name}`}
                    className="btn-press min-w-[44px] min-h-[44px] -mt-1 -mr-1 rounded-xl text-[var(--app-text-muted)] hover:text-[var(--app-accent-text)] hover:bg-[var(--app-surface-muted)] flex items-center justify-center shrink-0"
                  >
                    <Star
                      className={`w-4 h-4 ${
                        preset.isFavorite ? 'fill-[var(--app-accent)] text-[var(--app-accent)]' : ''
                      }`}
                    />
                  </button>
                </div>

                <p className="text-xs text-[var(--app-text-muted)] line-clamp-2 leading-relaxed">
                  {preset.description}
                </p>
              </div>

              <div className="px-4 py-3 bg-[var(--app-surface-muted)] border-t border-[var(--app-border)] flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={isModeBMutationLocked}
                    onClick={() => {
                      if (isModeBMutationLocked) {
                        notifyLockedModeB();
                        return;
                      }
                      onDuplicatePreset(preset.id);
                    }}
                    className="btn-press min-w-[44px] min-h-[44px] rounded-xl bg-[var(--app-surface)] hover:bg-[var(--app-surface-hover)] border border-[var(--app-border)] text-[var(--app-text-secondary)] hover:text-[var(--app-text)] disabled:opacity-40 flex items-center justify-center"
                    aria-label={`Duplikasi ${preset.name}`}
                    title="Duplikasi Preset"
                  >
                    <Copy className="w-4 h-4" />
                  </button>
                  <button
                    type="button"
                    disabled={isTransferringPreset}
                    onClick={() => void handleExportPreset(preset)}
                    className="btn-press min-w-[44px] min-h-[44px] rounded-xl bg-[var(--app-surface)] hover:bg-[var(--app-surface-hover)] border border-[var(--app-border)] text-[var(--app-text-secondary)] hover:text-[var(--app-accent-text)] flex items-center justify-center disabled:opacity-50"
                    aria-label={`Ekspor ${preset.name}`}
                    title="Ekspor Preset beserta Media"
                  >
                    <Download className="w-4 h-4" />
                  </button>

                  {presets.length > 1 && (
                    <button
                      type="button"
                      disabled={isModeBMutationLocked}
                      onClick={() => {
                        if (isModeBMutationLocked) {
                          notifyLockedModeB();
                          return;
                        }
                        setPendingDeletePresetId(preset.id);
                      }}
                      className="btn-press min-w-[44px] min-h-[44px] rounded-xl bg-[var(--app-surface)] hover:bg-rose-950/60 border border-[var(--app-border)] hover:border-rose-700/60 text-[var(--app-text-muted)] hover:text-rose-300 disabled:opacity-40 flex items-center justify-center"
                      aria-label={`Hapus ${preset.name}`}
                      title="Hapus Preset"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  )}
                </div>

                {isActive ? (
                  <button
                    type="button"
                    onClick={onNavigateToStudio}
                    className="btn-press min-h-[44px] px-4 rounded-xl bg-[var(--app-accent)] hover:bg-[var(--app-accent-hover)] text-[var(--app-accent-ink)] font-bold text-xs inline-flex items-center gap-1.5 whitespace-nowrap"
                  >
                    <span>Buka Studio</span>
                    <ArrowRight className="w-3.5 h-3.5" />
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={isModeBMutationLocked}
                    onClick={() => {
                      if (isModeBMutationLocked) {
                        notifyLockedModeB();
                        return;
                      }
                      onSelectPreset(preset.id);
                    }}
                    className="btn-press min-h-[44px] px-4 rounded-xl bg-[var(--app-surface)] hover:bg-[var(--app-accent)] border border-[var(--app-border-strong)] hover:border-[var(--app-accent)] text-[var(--app-text)] hover:text-[var(--app-accent-ink)] disabled:opacity-40 font-bold text-xs whitespace-nowrap"
                  >
                    Gunakan Preset
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>
      )}

      {/* Create Preset Modal */}
      {isCreateModalOpen && (
        <div
          role="dialog"
          aria-modal="true"
          className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4"
        >
          <div className="bg-[var(--app-surface)] border border-[var(--app-border-strong)] rounded-2xl max-w-md w-full p-5 sm:p-6 shadow-[var(--app-shadow)] space-y-4 max-h-[90vh] overflow-y-auto anim-pop-in">
            <div className="flex items-center justify-between pb-3 border-b border-[var(--app-border)]">
              <div className="flex items-center gap-2">
                <Layout className="w-5 h-5 text-[var(--app-accent-text)]" />
                <h3 className="font-display text-base font-bold text-[var(--app-text)]">
                  Buat Preset Studio Baru
                </h3>
              </div>
              <button
                type="button"
                disabled={isTransferringPreset}
                onClick={() => {
                  setCreateModalError(null);
                  setIsCreateModalOpen(false);
                }}
                aria-label="Tutup dialog"
                className="btn-press min-w-[44px] min-h-[44px] flex items-center justify-center rounded-xl text-[var(--app-text-muted)] hover:text-[var(--app-text)] hover:bg-[var(--app-surface-elevated)] disabled:opacity-50"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleCreateSubmit} className="space-y-4">
              {createModalError && (
                <div
                  role="alert"
                  className="rounded-xl border border-rose-500/40 bg-rose-950/50 px-3.5 py-2.5 text-xs text-rose-200 leading-relaxed"
                >
                  {createModalError}
                </div>
              )}

              <div className="space-y-1.5">
                <label className="block text-xs font-semibold text-[var(--app-text-secondary)]">
                  Nama Preset
                </label>
                <input
                  type="text"
                  value={newPresetName}
                  onChange={(e) => setNewPresetName(e.target.value)}
                  placeholder="Misal: Mobile Gaming Pro, TikTok Live Malam"
                  required
                  className="w-full min-h-[44px] bg-[var(--app-surface-muted)] border border-[var(--app-border)] focus:border-[var(--app-accent)] rounded-xl px-3.5 text-xs text-[var(--app-text)] placeholder-[var(--app-text-muted)] focus:outline-none"
                />
              </div>

              <div className="space-y-1.5">
                <label className="block text-xs font-semibold text-[var(--app-text-secondary)]">
                  Orientasi Kanvas
                </label>
                <div className="grid grid-cols-3 gap-2">
                  {(
                    [
                      { id: '9:16', label: '9:16 HP', icon: <Smartphone className="w-4 h-4 mx-auto mb-1" /> },
                      { id: '16:9', label: '16:9 Wide', icon: <Monitor className="w-4 h-4 mx-auto mb-1" /> },
                      { id: '1:1', label: '1:1 Square', icon: <Square className="w-4 h-4 mx-auto mb-1" /> },
                    ] as const
                  ).map((orient) => (
                    <button
                      key={orient.id}
                      type="button"
                      onClick={() => {
                        setNewOrientation(orient.id);
                        if (orient.id === '9:16') setNewCategory('hp_screen');
                        else if (orient.id === '16:9') setNewCategory('landscape');
                        else setNewCategory('portrait');
                      }}
                      className={`btn-press min-h-[60px] p-2.5 rounded-xl text-center text-xs font-bold border transition-colors ${
                        newOrientation === orient.id
                          ? 'bg-[var(--app-accent)] border-[var(--app-accent)] text-[var(--app-accent-ink)]'
                          : 'bg-[var(--app-surface-muted)] border-[var(--app-border)] text-[var(--app-text-secondary)] hover:text-[var(--app-text)]'
                      }`}
                    >
                      {orient.icon}
                      <span>{orient.label}</span>
                    </button>
                  ))}
                </div>
              </div>

              <div className="space-y-1.5">
                <label className="block text-xs font-semibold text-[var(--app-text-secondary)]">
                  Template Permulaan
                </label>
                <div className="grid grid-cols-2 gap-2">
                  {(
                    [
                      { id: 'gaming', label: 'Mobile Gaming', desc: 'Screen + Facecam + Chat' },
                      { id: 'chatting', label: 'Just Chatting', desc: 'Kamera + Alert + Chat' },
                      { id: 'music', label: 'Music Stream', desc: 'Now Playing + Chat' },
                      { id: 'podcast', label: 'Dual / Podcast', desc: 'Dual Cam / Tamu + Chat' },
                      { id: 'blank', label: 'Kanvas Kosong', desc: 'Mulai dari nol' },
                    ] as const
                  ).map((tmpl) => (
                    <button
                      key={tmpl.id}
                      type="button"
                      onClick={() => setStarterTemplate(tmpl.id)}
                      className={`btn-press min-h-[58px] p-3 rounded-xl text-left border transition-colors ${
                        starterTemplate === tmpl.id
                          ? 'bg-[var(--app-surface-elevated)] border-[var(--app-accent)] text-[var(--app-text)]'
                          : 'bg-[var(--app-surface-muted)] border-[var(--app-border)] text-[var(--app-text-secondary)] hover:text-[var(--app-text)]'
                      }`}
                    >
                      <div className="text-xs font-bold text-[var(--app-text)]">{tmpl.label}</div>
                      <div className="text-[10px] text-[var(--app-text-muted)] mt-0.5">{tmpl.desc}</div>
                    </button>
                  ))}
                </div>
              </div>

              <div className="space-y-1.5">
                <label className="block text-xs font-semibold text-[var(--app-text-secondary)]">
                  Deskripsi (Opsional)
                </label>
                <textarea
                  value={newDescription}
                  onChange={(e) => setNewDescription(e.target.value)}
                  placeholder="Keterangan singkat tentang preset ini..."
                  rows={2}
                  className="w-full bg-[var(--app-surface-muted)] border border-[var(--app-border)] focus:border-[var(--app-accent)] rounded-xl px-3.5 py-2.5 text-xs text-[var(--app-text)] placeholder-[var(--app-text-muted)] focus:outline-none"
                />
              </div>

              <div className="pt-2 flex items-center justify-end gap-2.5">
                <button
                  type="button"
                  disabled={isTransferringPreset}
                  onClick={() => {
                    setCreateModalError(null);
                    setIsCreateModalOpen(false);
                  }}
                  className="btn-press min-h-[44px] px-4 rounded-xl bg-[var(--app-surface-muted)] hover:bg-[var(--app-surface-hover)] border border-[var(--app-border)] text-[var(--app-text-secondary)] text-xs font-semibold disabled:opacity-50"
                >
                  Batal
                </button>
                <button
                  type="submit"
                  disabled={isTransferringPreset}
                  className="btn-press min-h-[44px] px-5 rounded-xl bg-[var(--app-accent)] hover:bg-[var(--app-accent-hover)] text-[var(--app-accent-ink)] text-xs font-bold disabled:opacity-50 inline-flex items-center gap-1.5"
                >
                  {isTransferringPreset ? (
                    <span>Menyimpan...</span>
                  ) : (
                    <>
                      <Check className="w-4 h-4" />
                      <span>Simpan &amp; Buat Preset</span>
                    </>
                  )}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
      {/* In-App Delete Confirmation Modal */}
      {pendingDeletePreset && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={`Konfirmasi hapus preset ${pendingDeletePreset.name}`}
          className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4"
          onClick={() => setPendingDeletePresetId(null)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="bg-[var(--app-surface-elevated)] border border-[var(--app-border-strong)] rounded-2xl max-w-sm w-full p-5 shadow-2xl space-y-4 anim-pop-in"
          >
            <div className="space-y-1.5">
              <h3 className="text-sm font-display font-bold text-[var(--app-text)]">
                Hapus Preset Ini?
              </h3>
              <p className="text-xs text-[var(--app-text-secondary)] leading-relaxed">
                Preset <span className="font-bold text-[var(--app-text)]">“{pendingDeletePreset.name}”</span> akan dihapus permanen dari penyimpanan lokal.
              </p>
            </div>
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setPendingDeletePresetId(null)}
                className="btn-press min-h-[44px] px-4 rounded-xl bg-[var(--app-surface-muted)] border border-[var(--app-border)] text-xs font-semibold text-[var(--app-text-secondary)]"
              >
                Batal
              </button>
              <button
                type="button"
                onClick={() => {
                  const id = pendingDeletePreset.id;
                  setPendingDeletePresetId(null);
                  onDeletePreset(id);
                }}
                className="btn-press min-h-[44px] px-4 rounded-xl bg-rose-600 hover:bg-rose-500 text-white text-xs font-bold"
              >
                Ya, Hapus
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
