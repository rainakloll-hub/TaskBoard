import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, Copy, Layers, Trash2 } from 'lucide-react';
import { formatRotationDeg } from './imageTransformGeometry';

/* ───────────────────────── Stroke Layer Model & Helpers ───────────────────────── */

export type StrokeLayer = 'below-images' | 'below-text' | 'above-text';

export type StrokeToolKind = 'pen' | 'marker' | 'highlighter' | 'eraser';

export interface StrokeStylePatch {
  color?: string;
  opacity?: number;
  layer?: StrokeLayer;
}

export const STROKE_LAYERS: readonly StrokeLayer[] = [
  'below-images',
  'below-text',
  'above-text',
];

export const HIT_TEST_LAYER_ORDER: readonly StrokeLayer[] = [
  'above-text',
  'below-text',
  'below-images',
];

export const LAYERS_ABOVE_IMAGES: ReadonlySet<StrokeLayer> = new Set<StrokeLayer>([
  'above-text',
  'below-text',
]);

export const LAYERS_ABOVE_TEXT: ReadonlySet<StrokeLayer> = new Set<StrokeLayer>([
  'above-text',
]);

export interface StrokeLayerOption {
  id: StrokeLayer;
  label: string;
  shortLabel: string;
  description: string;
}

export const STROKE_LAYER_OPTIONS: readonly StrokeLayerOption[] = [
  {
    id: 'below-images',
    label: 'За картинками',
    shortLabel: 'За картинками',
    description: 'За картинками — ниже изображений и текста',
  },
  {
    id: 'below-text',
    label: 'Над картинками / за текстом',
    shortLabel: 'За текстом',
    description: 'Над картинками / за текстом — поверх картинок, но под текстом',
  },
  {
    id: 'above-text',
    label: 'Над текстом',
    shortLabel: 'Над текстом',
    description: 'Над текстом — поверх всех картинок и текста',
  },
];

export const STROKE_COLOR_SWATCHES: Array<{ hex: string; label: string }> = [
  { hex: '#18181B', label: 'Чёрный' },
  { hex: '#2563EB', label: 'Синий' },
  { hex: '#DC2626', label: 'Красный' },
  { hex: '#16A34A', label: 'Зелёный' },
  { hex: '#EA580C', label: 'Оранжевый' },
  { hex: '#7C3AED', label: 'Фиолетовый' },
  { hex: '#FACC15', label: 'Жёлтый' },
  { hex: '#EC4899', label: 'Розовый' },
];

export const isStrokeLayer = (value: unknown): value is StrokeLayer =>
  value === 'below-images' || value === 'below-text' || value === 'above-text';

export const getDefaultStrokeLayer = (tool?: StrokeToolKind): StrokeLayer =>
  tool === 'highlighter' ? 'below-text' : 'above-text';

export const resolveStrokeLayer = (stroke: {
  layer?: unknown;
  tool?: StrokeToolKind;
}): StrokeLayer =>
  isStrokeLayer(stroke.layer) ? stroke.layer : getDefaultStrokeLayer(stroke.tool);

export const resolveStrokeOpacity = (stroke: {
  opacity?: number;
  tool?: StrokeToolKind;
}): number => {
  if (typeof stroke.opacity === 'number' && Number.isFinite(stroke.opacity)) {
    return Math.min(1, Math.max(0.02, stroke.opacity));
  }
  return stroke.tool === 'highlighter' ? 0.38 : 1;
};

/**
 * Z-index architecture on BoardCanvas surface:
 *   1 / 2   — 'below-images' static tiles / live transform
 *   3       — BoardImagesUnderlay
 *   5 / 6   — 'below-text' static tiles / live transform
 *   8       — BoardTextsLayer
 *   10 / 11 — 'above-text' static tiles / live transform
 *   20      — Selection overlays & floating toolbars
 *   30      — Brush cursor indicator
 */
export const getStrokeLayerStaticZIndex = (layer: StrokeLayer): number => {
  switch (layer) {
    case 'below-images':
      return 1;
    case 'below-text':
      return 5;
    case 'above-text':
      return 10;
  }
};

export const getStrokeLayerLiveZIndex = (layer: StrokeLayer): number => {
  switch (layer) {
    case 'below-images':
      return 2;
    case 'below-text':
      return 6;
    case 'above-text':
      return 11;
  }
};

export const getStrokeLayerOption = (layer: StrokeLayer): StrokeLayerOption =>
  STROKE_LAYER_OPTIONS.find((opt) => opt.id === layer) ?? STROKE_LAYER_OPTIONS[2];

export const normalizeHexForColorInput = (rawColor: string): string => {
  const trimmed = (rawColor || '').trim();
  if (/^#[0-9a-fA-F]{6}$/.test(trimmed)) {
    return trimmed.toLowerCase();
  }
  const shortMatch = /^#([0-9a-fA-F])([0-9a-fA-F])([0-9a-fA-F])$/.exec(trimmed);
  if (shortMatch) {
    const [, r, g, b] = shortMatch;
    return `#${r}${r}${g}${g}${b}${b}`.toLowerCase();
  }
  return '#18181b';
};

const createEditSessionKey = (prefix: string): string =>
  `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;

/* ───────────────────────── Brush Bar Layer Selector ───────────────────────── */

export const BrushLayerSelector: React.FC<{
  layer: StrokeLayer;
  disabled?: boolean;
  onSelectLayer: (layer: StrokeLayer) => void;
}> = React.memo(({ layer, disabled = false, onSelectLayer }) => {
  return (
    <div
      aria-disabled={disabled}
      className={`flex items-center gap-1.5 shrink-0 transition-opacity ${
        disabled ? 'opacity-35 pointer-events-none' : ''
      }`}
    >
      <span className="inline-flex items-center gap-1 text-xs text-zinc-600">
        <Layers className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
        <span>Слой</span>
      </span>
      <div
        role="radiogroup"
        aria-label="Слой для новых штрихов"
        className="flex items-center gap-0.5 bg-zinc-100 p-0.5 rounded-lg shrink-0"
      >
        {STROKE_LAYER_OPTIONS.map((option) => {
          const active = layer === option.id;
          return (
            <button
              key={option.id}
              type="button"
              role="radio"
              aria-checked={active}
              title={option.description}
              onClick={() => onSelectLayer(option.id)}
              className={`h-7 px-2 rounded-md inline-flex items-center text-xs font-medium whitespace-nowrap shrink-0 transition-colors focus-visible:outline-2 focus-visible:outline-blue-600 cursor-pointer ${
                active
                  ? 'bg-white text-zinc-950 shadow-xs'
                  : 'text-zinc-600 hover:text-zinc-900'
              }`}
            >
              <span>{option.label}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
});

BrushLayerSelector.displayName = 'BrushLayerSelector';

/* ───────────────────────── Floating Toolbar Above Selected Stroke ───────────────────────── */

export interface StrokeFloatingToolbarProps {
  strokeId: string;
  color: string;
  opacity: number;
  layer: StrokeLayer;
  layerIndex: number;
  totalStrokesInLayer: number;
  boxWidth: number;
  boxHeight: number;
  rotation: number;
  resizeModeHint: 'proportional' | 'free' | null;
  anchorCenterX: number;
  combinedTop: number;
  combinedBottom: number;
  sheetWidth: number;
  onPreviewStyle?: (strokeId: string, patch: StrokeStylePatch | null) => void;
  onUpdateStyle: (strokeId: string, patch: StrokeStylePatch, sessionKey?: string) => void;
  onMoveLayerOrder: (strokeId: string, direction: 'forward' | 'backward') => void;
  onDuplicate: (strokeId: string) => void;
  onDelete: (strokeId: string) => void;
}

export const StrokeFloatingToolbar: React.FC<StrokeFloatingToolbarProps> = React.memo(({
  strokeId,
  color,
  opacity,
  layer,
  layerIndex,
  totalStrokesInLayer,
  boxWidth,
  boxHeight,
  rotation,
  resizeModeHint,
  anchorCenterX,
  combinedTop,
  combinedBottom,
  sheetWidth,
  onPreviewStyle,
  onUpdateStyle,
  onMoveLayerOrder,
  onDuplicate,
  onDelete,
}) => {
  const toolbarRef = useRef<HTMLDivElement | null>(null);
  const colorInputRef = useRef<HTMLInputElement | null>(null);
  const colorSessionRef = useRef<string | null>(null);
  const opacitySessionRef = useRef<string | null>(null);
  const opacityPointerActiveRef = useRef(false);
  const previewRafRef = useRef<number | null>(null);
  const pendingPreviewRef = useRef<{
    strokeId: string;
    patch: StrokeStylePatch;
    sessionKey: string;
  } | null>(null);

  const [localPreview, setLocalPreview] = useState<{
    strokeId: string;
    color?: string;
    opacity?: number;
  } | null>(null);

  const onPreviewStyleRef = useRef(onPreviewStyle);
  onPreviewStyleRef.current = onPreviewStyle;
  const onUpdateStyleRef = useRef(onUpdateStyle);
  onUpdateStyleRef.current = onUpdateStyle;

  const flushPendingStyleCommit = useCallback(() => {
    if (previewRafRef.current !== null) {
      window.cancelAnimationFrame(previewRafRef.current);
      previewRafRef.current = null;
    }
    const pending = pendingPreviewRef.current;
    if (!pending) return;
    pendingPreviewRef.current = null;
    setLocalPreview(null);
    onPreviewStyleRef.current?.(pending.strokeId, null);
    onUpdateStyleRef.current(pending.strokeId, pending.patch, pending.sessionKey);
  }, []);

  const scheduleStylePreview = useCallback(
    (targetStrokeId: string, patch: StrokeStylePatch, sessionKey: string) => {
      if (!onPreviewStyleRef.current) {
        onUpdateStyleRef.current(targetStrokeId, patch, sessionKey);
        return;
      }
      const prev = pendingPreviewRef.current;
      const mergedPatch: StrokeStylePatch =
        prev && prev.strokeId === targetStrokeId ? { ...prev.patch, ...patch } : patch;
      pendingPreviewRef.current = {
        strokeId: targetStrokeId,
        patch: mergedPatch,
        sessionKey,
      };
      setLocalPreview({
        strokeId: targetStrokeId,
        ...(mergedPatch.color !== undefined ? { color: mergedPatch.color } : {}),
        ...(mergedPatch.opacity !== undefined ? { opacity: mergedPatch.opacity } : {}),
      });
      if (previewRafRef.current === null) {
        previewRafRef.current = window.requestAnimationFrame(() => {
          previewRafRef.current = null;
          const latest = pendingPreviewRef.current;
          if (latest) {
            onPreviewStyleRef.current?.(latest.strokeId, latest.patch);
          }
        });
      }
    },
    []
  );

  // Flush any live slider/color preview if selected stroke changes or toolbar unmounts
  useEffect(() => {
    return () => {
      flushPendingStyleCommit();
    };
  }, [strokeId, flushPendingStyleCommit]);

  // Commit native color picker selection when OS dialog finishes ('change' event)
  useEffect(() => {
    const input = colorInputRef.current;
    if (!input) return;
    const handleNativeColorChange = () => {
      flushPendingStyleCommit();
      colorSessionRef.current = null;
    };
    input.addEventListener('change', handleNativeColorChange);
    return () => {
      input.removeEventListener('change', handleNativeColorChange);
    };
  }, [flushPendingStyleCommit]);

  const [measuredSize, setMeasuredSize] = useState<{ width: number; height: number }>({
    width: 486,
    height: 76,
  });

  useLayoutEffect(() => {
    const el = toolbarRef.current;
    if (!el) return;
    const measure = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setMeasuredSize((prev) =>
          Math.abs(prev.width - rect.width) > 1 || Math.abs(prev.height - rect.height) > 1
            ? { width: rect.width, height: rect.height }
            : prev
        );
      }
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const activeLocal = localPreview && localPreview.strokeId === strokeId ? localPreview : null;
  const effectiveColor = activeLocal?.color ?? color;
  const effectiveOpacity = activeLocal?.opacity ?? opacity;

  const canMoveBackward = layerIndex > 0;
  const canMoveForward = layerIndex >= 0 && layerIndex < totalStrokesInLayer - 1;
  const opacityPercent = Math.round(Math.min(1, Math.max(0.05, effectiveOpacity)) * 100);
  const safeColorInputValue = normalizeHexForColorInput(effectiveColor);

  const requiredTopClearance = measuredSize.height + 16;
  const showToolbarBelow = combinedTop < requiredTopClearance;
  const toolbarTop = showToolbarBelow ? combinedBottom + 12 : combinedTop - 10;

  const halfBar = Math.min(measuredSize.width / 2 + 8, Math.max(0, sheetWidth / 2 - 4));
  const toolbarCenterX = Math.max(
    halfBar,
    Math.min(Math.max(halfBar, sheetWidth - halfBar), anchorCenterX)
  );

  return (
    <div
      ref={toolbarRef}
      role="toolbar"
      aria-label="Действия и стиль выбранного штриха"
      onPointerDown={(e) => e.stopPropagation()}
      onPointerMove={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      style={{
        left: `${toolbarCenterX}px`,
        top: `${toolbarTop}px`,
        maxWidth: `${Math.max(240, sheetWidth - 16)}px`,
        transform: showToolbarBelow ? 'translateX(-50%)' : 'translate(-50%, -100%)',
      }}
      className="pointer-events-auto absolute bg-white/95 backdrop-blur-sm border border-zinc-200 rounded-xl shadow-[0_6px_20px_rgba(0,0,0,0.1)] px-2.5 py-2 flex flex-col gap-1.5 select-none"
    >
      {/* Row 1: Color Presets + Custom Color Picker + Live Opacity Slider */}
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5">
        <div className="flex items-center gap-1.5 shrink-0" role="group" aria-label="Цвет штриха">
          {STROKE_COLOR_SWATCHES.map((swatch) => {
            const selected = effectiveColor.trim().toUpperCase() === swatch.hex.toUpperCase();
            return (
              <button
                key={swatch.hex}
                type="button"
                title={`Цвет: ${swatch.label}`}
                aria-label={`Цвет штриха: ${swatch.label}`}
                aria-pressed={selected}
                onClick={() => {
                  flushPendingStyleCommit();
                  colorSessionRef.current = null;
                  onUpdateStyle(strokeId, { color: swatch.hex });
                }}
                style={{ backgroundColor: swatch.hex }}
                className={`w-[18px] h-[18px] rounded-full transition-transform focus-visible:outline-2 focus-visible:outline-blue-600 cursor-pointer ${
                  selected
                    ? 'ring-2 ring-zinc-900 ring-offset-1 scale-105'
                    : 'border border-black/15 hover:scale-110'
                }`}
              />
            );
          })}

          <label
            title="Свой цвет штриха"
            className="relative w-5 h-5 rounded-full border border-zinc-300 overflow-hidden cursor-pointer flex items-center justify-center ml-0.5 hover:border-zinc-500 shrink-0"
            style={{
              background:
                'conic-gradient(#EF4444, #F59E0B, #10B981, #3B82F6, #8B5CF6, #EC4899, #EF4444)',
            }}
          >
            <input
              ref={colorInputRef}
              type="color"
              aria-label="Выбрать произвольный цвет штриха"
              value={safeColorInputValue}
              onPointerDown={() => {
                colorSessionRef.current = createEditSessionKey('stk_color');
              }}
              onFocus={() => {
                if (!colorSessionRef.current) {
                  colorSessionRef.current = createEditSessionKey('stk_color');
                }
              }}
              onChange={(e) => {
                if (!colorSessionRef.current) {
                  colorSessionRef.current = createEditSessionKey('stk_color');
                }
                scheduleStylePreview(
                  strokeId,
                  { color: e.target.value },
                  colorSessionRef.current
                );
              }}
              onBlur={() => {
                flushPendingStyleCommit();
                colorSessionRef.current = null;
              }}
              className="opacity-0 absolute inset-0 w-full h-full cursor-pointer"
            />
            <span
              className="w-2 h-2 rounded-full border border-white shadow-xs pointer-events-none"
              style={{ backgroundColor: effectiveColor }}
            />
          </label>
        </div>

        <div className="w-px h-4 bg-zinc-200 shrink-0" aria-hidden="true" />

        <label className="flex items-center gap-1.5 text-xs text-zinc-600 shrink-0">
          <span className="whitespace-nowrap">Прозрачн.</span>
          <input
            type="range"
            min={5}
            max={100}
            step={1}
            aria-label="Прозрачность выбранного штриха"
            value={opacityPercent}
            onPointerDown={() => {
              opacityPointerActiveRef.current = true;
              opacitySessionRef.current = createEditSessionKey('stk_opacity');
            }}
            onKeyDown={() => {
              if (!opacitySessionRef.current) {
                opacitySessionRef.current = createEditSessionKey('stk_opacity');
              }
            }}
            onChange={(e) => {
              const nextOpacity = Math.min(
                1,
                Math.max(0.05, Math.round(Number(e.target.value)) / 100)
              );
              const session =
                opacitySessionRef.current ??
                (opacitySessionRef.current = createEditSessionKey('stk_opacity'));
              if (opacityPointerActiveRef.current) {
                scheduleStylePreview(strokeId, { opacity: nextOpacity }, session);
              } else {
                onUpdateStyle(strokeId, { opacity: nextOpacity }, session);
              }
            }}
            onPointerUp={() => {
              opacityPointerActiveRef.current = false;
              flushPendingStyleCommit();
              opacitySessionRef.current = null;
            }}
            onPointerCancel={() => {
              opacityPointerActiveRef.current = false;
              flushPendingStyleCommit();
              opacitySessionRef.current = null;
            }}
            onBlur={() => {
              opacityPointerActiveRef.current = false;
              flushPendingStyleCommit();
              opacitySessionRef.current = null;
            }}
            className="w-20 accent-zinc-900 cursor-pointer"
          />
          <span className="w-8 text-right font-mono-tabular text-zinc-800">
            {opacityPercent}%
          </span>
        </label>
      </div>

      {/* Row 2: Stroke Layer Switcher + Within-Layer Order + Dimensions + Delete */}
      <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 pt-1 border-t border-zinc-100">
        <div className="flex items-center gap-1 shrink-0">
          <Layers className="w-3.5 h-3.5 text-zinc-400 shrink-0" aria-hidden="true" />
          <div
            role="radiogroup"
            aria-label="Слой выбранного штриха"
            className="flex items-center gap-0.5 bg-zinc-100 p-0.5 rounded-md"
          >
            {STROKE_LAYER_OPTIONS.map((option) => {
              const active = layer === option.id;
              return (
                <button
                  key={option.id}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  title={option.description}
                  onClick={() => onUpdateStyle(strokeId, { layer: option.id })}
                  className={`h-6 px-2 rounded text-[11px] font-medium whitespace-nowrap transition-colors focus-visible:outline-2 focus-visible:outline-blue-600 cursor-pointer ${
                    active
                      ? 'bg-white text-zinc-950 shadow-xs'
                      : 'text-zinc-600 hover:text-zinc-900'
                  }`}
                >
                  {option.shortLabel}
                </button>
              );
            })}
          </div>
        </div>

        <div className="flex items-center gap-0.5 shrink-0">
          <button
            type="button"
            disabled={!canMoveBackward}
            onClick={() => onMoveLayerOrder(strokeId, 'backward')}
            title="Ниже внутри текущего слоя"
            aria-label="Переместить штрих ниже внутри слоя"
            className="h-6 w-6 rounded inline-flex items-center justify-center text-zinc-700 hover:text-zinc-950 hover:bg-zinc-100 disabled:opacity-35 disabled:pointer-events-none transition-colors cursor-pointer"
          >
            <ArrowDown className="w-3.5 h-3.5" />
          </button>

          <button
            type="button"
            disabled={!canMoveForward}
            onClick={() => onMoveLayerOrder(strokeId, 'forward')}
            title="Выше внутри текущего слоя"
            aria-label="Переместить штрих выше внутри слоя"
            className="h-6 w-6 rounded inline-flex items-center justify-center text-zinc-700 hover:text-zinc-950 hover:bg-zinc-100 disabled:opacity-35 disabled:pointer-events-none transition-colors cursor-pointer"
          >
            <ArrowUp className="w-3.5 h-3.5" />
          </button>

          {totalStrokesInLayer > 1 && layerIndex >= 0 && (
            <span
              title="Порядок внутри слоя"
              className="px-1 text-[11px] text-zinc-400 font-mono-tabular"
            >
              {layerIndex + 1}/{totalStrokesInLayer}
            </span>
          )}

          <span className="px-1 text-[11px] text-zinc-400 font-mono-tabular hidden sm:inline">
            {Math.round(boxWidth)}×{Math.round(boxHeight)}
            {rotation !== 0 ? ` · ${formatRotationDeg(rotation)}` : ''}
            {resizeModeHint === 'free'
              ? ' · своб.'
              : resizeModeHint === 'proportional'
              ? ' · проп.'
              : ''}
          </span>

          <div className="w-px h-3.5 bg-zinc-200 mx-0.5 shrink-0" aria-hidden="true" />

          <button
            type="button"
            onClick={() => {
              flushPendingStyleCommit();
              onDuplicate(strokeId);
            }}
            title="Дублировать штрих"
            aria-label="Дублировать штрих"
            className="h-6 px-1.5 rounded inline-flex items-center gap-1 text-[11px] font-medium text-zinc-700 hover:text-zinc-950 hover:bg-zinc-100 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Copy className="w-3.5 h-3.5" />
            <span>Дублировать</span>
          </button>

          <button
            type="button"
            onClick={() => {
              pendingPreviewRef.current = null;
              onPreviewStyleRef.current?.(strokeId, null);
              onDelete(strokeId);
            }}
            title="Удалить штрих (Delete)"
            aria-label="Удалить штрих"
            className="h-6 px-1.5 rounded inline-flex items-center gap-1 text-[11px] font-medium text-zinc-600 hover:text-red-600 hover:bg-red-50 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Trash2 className="w-3.5 h-3.5" />
            <span>Удалить</span>
          </button>
        </div>
      </div>
    </div>
  );
});

StrokeFloatingToolbar.displayName = 'StrokeFloatingToolbar';
