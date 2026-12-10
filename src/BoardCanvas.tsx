import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  ChevronDown,
  ChevronUp,
  Eraser,
  Highlighter,
  Pencil,
  PenTool,
} from 'lucide-react';
import {
  BoardImageSelectionOverlay,
  BoardImagesUnderlay,
  ImageItem,
  ImageTransform,
  useBoardImageInteraction,
} from './BoardImages';
import {
  BoardTextSelectionOverlay,
  BoardTextsLayer,
  TextItem,
  useBoardTextInteraction,
} from './BoardTexts';
import { InlineFormatState } from './richTextEditor';
import {
  applyStrokeTransformToContext,
  BoardStrokeLiveTransformLayer,
  BoardStrokeSelectionOverlay,
  BrushType,
  getStrokeMetrics,
  hitTestStrokesAtPoint,
  invalidateStrokeMetrics,
  isPointInsideStrokeBox,
  resolveStrokeLayer,
  resolveStrokeOpacity,
  StrokeItem,
  StrokeLayer,
  StrokePoint,
  StrokeStylePatch,
  StrokeTransform,
  useBoardStrokeInteraction,
} from './BoardStrokeObjects';
import {
  BrushLayerSelector,
  getDefaultStrokeLayer,
  getStrokeLayerOption,
  getStrokeLayerStaticZIndex,
  isStrokeLayer,
  LAYERS_ABOVE_IMAGES,
  LAYERS_ABOVE_TEXT,
  STROKE_COLOR_SWATCHES,
  STROKE_LAYERS,
} from './StrokeStyleControls';
import {
  analyzeSelectionGrouping,
  BoardGroupStrokesLiveLayer,
  BoardMarqueeOverlay,
  BoardMultiSelectionOverlay,
  BoardObjectRef,
  BoardSelection,
  computeMultiSelectionGeometry,
  getBoardPointFromClient,
  getEffectiveUnitSelection,
  getSelectionCount,
  hitTestTopmostBoardObject,
  hitTestTopmostTextAtPoint,
  isObjectInSelection,
  toggleObjectInSelection,
  useBoardMultiSelectionInteraction,
} from './boardMultiSelection';

export type {
  BrushType,
  StrokeItem,
  StrokeLayer,
  StrokePoint,
  StrokeStylePatch,
  StrokeTransform,
};

/* ───────────────────────── Brush & Stroke Settings ───────────────────────── */

export interface BrushConfig {
  color: string;
  width: number;
  opacity: number;
  layer: StrokeLayer;
}

export type BrushSettingsByType = Record<BrushType, BrushConfig>;

export const DEFAULT_BRUSH_SETTINGS: BrushSettingsByType = {
  pen: { color: '#18181B', width: 3, opacity: 1, layer: 'above-text' },
  marker: { color: '#18181B', width: 7, opacity: 0.85, layer: 'above-text' },
  highlighter: { color: '#FACC15', width: 24, opacity: 0.38, layer: 'below-text' },
  eraser: { color: '#18181B', width: 24, opacity: 1, layer: 'above-text' },
};

export const BRUSH_COLOR_SWATCHES = STROKE_COLOR_SWATCHES;

export const BRUSH_TYPE_OPTIONS: Array<{
  id: BrushType;
  label: string;
  description: string;
}> = [
  { id: 'pen', label: 'Ручка', description: 'Чёткая плавная линия' },
  { id: 'marker', label: 'Маркер', description: 'Текстурный карандаш / маркер' },
  {
    id: 'highlighter',
    label: 'Хайлайтер',
    description: 'Полупрозрачный выделитель (по умолчанию рисует на слое за текстом)',
  },
  { id: 'eraser', label: 'Ластик', description: 'Стирание штрихов' },
];

const TILE_HEIGHT = 1600;
const MIN_POINT_DISTANCE = 1.5;

const roundCoord = (value: number): number => Math.round(value * 10) / 10;

/* ───────────────────────── Deterministic Marker Texture ───────────────────────── */

const markerPatternCache = new Map<string, HTMLCanvasElement>();

const getMarkerPattern = (
  ctx: CanvasRenderingContext2D,
  color: string
): CanvasPattern | null => {
  let tile = markerPatternCache.get(color);
  if (!tile) {
    if (markerPatternCache.size > 32) {
      const oldestKey = markerPatternCache.keys().next().value;
      if (oldestKey) markerPatternCache.delete(oldestKey);
    }

    tile = document.createElement('canvas');
    tile.width = 48;
    tile.height = 48;
    const pCtx = tile.getContext('2d');
    if (pCtx) {
      pCtx.fillStyle = color;
      pCtx.fillRect(0, 0, 48, 48);

      // Deterministic PRNG so texture never shimmers across redraws
      let seed = 0x9e3779b9;
      for (let i = 0; i < color.length; i += 1) {
        seed = (seed ^ color.charCodeAt(i)) * 0x85ebca6b;
      }
      const nextRand = () => {
        seed = (seed * 1664525 + 1013904223) >>> 0;
        return seed / 0xffffffff;
      };

      // Punch subtle paper-tooth micro-pores for felt/graphite texture
      pCtx.globalCompositeOperation = 'destination-out';
      for (let i = 0; i < 160; i += 1) {
        const px = nextRand() * 48;
        const py = nextRand() * 48;
        const radius = 0.45 + nextRand() * 0.9;
        pCtx.globalAlpha = 0.22 + nextRand() * 0.35;
        pCtx.beginPath();
        pCtx.arc(px, py, radius, 0, Math.PI * 2);
        pCtx.fill();
      }
    }
    markerPatternCache.set(color, tile);
  }
  return ctx.createPattern(tile, 'repeat');
};

/* ───────────────────────── Smooth Vector Stroke Renderer ───────────────────────── */

const getStrokeYBounds = (stroke: StrokeItem): { minY: number; maxY: number } => {
  const { worldBounds, sWidth } = getStrokeMetrics(stroke);
  const pad = Math.max(4, (stroke.width || 3) * sWidth * 0.3 + 4);
  return {
    minY: worldBounds.minY - pad,
    maxY: worldBounds.maxY + pad,
  };
};

const drawSmoothPath = (
  ctx: CanvasRenderingContext2D,
  points: StrokePoint[],
  width: number
) => {
  const len = points.length;
  if (len === 0) return;

  if (len === 1) {
    ctx.beginPath();
    ctx.arc(points[0].x, points[0].y, Math.max(0.5, width / 2), 0, Math.PI * 2);
    ctx.fill();
    return;
  }

  ctx.beginPath();
  ctx.moveTo(points[0].x, points[0].y);

  if (len === 2) {
    ctx.lineTo(points[1].x, points[1].y);
    ctx.stroke();
    return;
  }

  // Quadratic midpoint interpolation for C1-smooth curves without overshoot loops
  const firstMidX = (points[0].x + points[1].x) / 2;
  const firstMidY = (points[0].y + points[1].y) / 2;
  ctx.lineTo(firstMidX, firstMidY);

  for (let i = 1; i < len - 1; i += 1) {
    const curr = points[i];
    const next = points[i + 1];
    const midX = (curr.x + next.x) / 2;
    const midY = (curr.y + next.y) / 2;
    ctx.quadraticCurveTo(curr.x, curr.y, midX, midY);
  }

  const last = points[len - 1];
  ctx.lineTo(last.x, last.y);
  ctx.stroke();
};

const renderStrokeToContext = (
  ctx: CanvasRenderingContext2D | null,
  stroke: StrokeItem
) => {
  if (!ctx || !stroke.points || stroke.points.length === 0) return;

  const tool: BrushType = stroke.tool ?? 'pen';
  const width = Math.max(1, stroke.width || 3);
  const opacity = resolveStrokeOpacity(stroke);
  const metrics = tool !== 'eraser' ? getStrokeMetrics(stroke) : null;

  if (tool === 'pen' || tool === 'highlighter') {
    if (!metrics) return;
    ctx.save();
    applyStrokeTransformToContext(ctx, metrics);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.lineWidth = width;
    ctx.globalCompositeOperation = 'source-over';
    ctx.globalAlpha = opacity;
    ctx.strokeStyle = stroke.color;
    ctx.fillStyle = stroke.color;
    drawSmoothPath(ctx, stroke.points, width);
    ctx.restore();
  } else if (tool === 'marker') {
    if (!metrics) return;
    ctx.save();
    applyStrokeTransformToContext(ctx, metrics);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.lineWidth = width;
    ctx.globalCompositeOperation = 'source-over';

    // Pass 1: soft felt/graphite core (scale shadowBlur with object scale)
    ctx.globalAlpha = opacity * 0.34;
    ctx.strokeStyle = stroke.color;
    ctx.fillStyle = stroke.color;
    ctx.shadowColor = stroke.color;
    ctx.shadowBlur = Math.max(0.5, width * metrics.sWidth * 0.14);
    drawSmoothPath(ctx, stroke.points, width);

    // Pass 2: deterministic paper-tooth textured stroke
    ctx.shadowBlur = 0;
    const pattern = getMarkerPattern(ctx, stroke.color);
    if (
      pattern &&
      !metrics.isIdentity &&
      typeof pattern.setTransform === 'function' &&
      typeof DOMMatrix !== 'undefined'
    ) {
      pattern.setTransform(
        new DOMMatrix().scale(
          1 / Math.max(0.1, metrics.sx),
          1 / Math.max(0.1, metrics.sy)
        )
      );
    }
    ctx.globalAlpha = opacity * 0.86;
    ctx.strokeStyle = pattern ?? stroke.color;
    ctx.fillStyle = pattern ?? stroke.color;
    drawSmoothPath(ctx, stroke.points, width);
    ctx.restore();
  } else {
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.lineWidth = width;
    ctx.globalCompositeOperation = 'destination-out';
    ctx.globalAlpha = opacity;
    ctx.strokeStyle = '#000000';
    ctx.fillStyle = '#000000';
    drawSmoothPath(ctx, stroke.points, width);
    ctx.restore();
  }
};

/* ───────────────────────── Individual DPR Canvas Tile (3 Layer Planes) ───────────────────────── */

type TileLayerCanvases = Record<StrokeLayer, HTMLCanvasElement | null>;

const createEmptyTileCanvases = (): TileLayerCanvases => ({
  'below-images': null,
  'below-text': null,
  'above-text': null,
});

interface CanvasTileLayerProps {
  tileIndex: number;
  tileTop: number;
  tileHeight: number;
  sheetWidth: number;
  dpr: number;
  layer: StrokeLayer;
  layerStrokes: readonly StrokeItem[];
  registerTile: (
    tileIndex: number,
    layer: StrokeLayer,
    canvas: HTMLCanvasElement | null
  ) => void;
}

const areCanvasTileLayerPropsEqual = (
  prev: CanvasTileLayerProps,
  next: CanvasTileLayerProps
): boolean => {
  if (
    prev.tileIndex !== next.tileIndex ||
    prev.tileTop !== next.tileTop ||
    prev.tileHeight !== next.tileHeight ||
    prev.sheetWidth !== next.sheetWidth ||
    prev.dpr !== next.dpr ||
    prev.layer !== next.layer ||
    prev.registerTile !== next.registerTile
  ) {
    return false;
  }
  if (prev.layerStrokes === next.layerStrokes) return true;
  if (prev.layerStrokes.length !== next.layerStrokes.length) return false;
  for (let i = 0; i < prev.layerStrokes.length; i += 1) {
    if (prev.layerStrokes[i] !== next.layerStrokes[i]) return false;
  }
  return true;
};

const EMPTY_TILE_STROKES: readonly StrokeItem[] = [];

const CanvasTileLayer: React.FC<CanvasTileLayerProps> = React.memo(
  ({
    tileIndex,
    tileTop,
    tileHeight,
    sheetWidth,
    dpr,
    layer,
    layerStrokes,
    registerTile,
  }) => {
    const canvasRef = useRef<HTMLCanvasElement | null>(null);

    const setCanvasNode = useCallback(
      (node: HTMLCanvasElement | null) => {
        canvasRef.current = node;
        registerTile(tileIndex, layer, node);
      },
      [layer, registerTile, tileIndex]
    );

    useLayoutEffect(() => {
      const canvas = canvasRef.current;
      if (!canvas || sheetWidth <= 0 || tileHeight <= 0) return;

      // Lazy 1x1 backing store when this layer plane has zero strokes on this tile
      if (layerStrokes.length === 0) {
        if (canvas.width !== 1) canvas.width = 1;
        if (canvas.height !== 1) canvas.height = 1;
        const emptyCtx = canvas.getContext('2d');
        emptyCtx?.clearRect(0, 0, 1, 1);
        return;
      }

      const backingWidth = Math.max(1, Math.round(sheetWidth * dpr));
      const backingHeight = Math.max(1, Math.round(tileHeight * dpr));

      if (canvas.width !== backingWidth) {
        canvas.width = backingWidth;
      }
      if (canvas.height !== backingHeight) {
        canvas.height = backingHeight;
      }

      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, sheetWidth, tileHeight);
      ctx.translate(0, -tileTop);

      for (let i = 0; i < layerStrokes.length; i += 1) {
        renderStrokeToContext(ctx, layerStrokes[i]);
      }
    }, [dpr, layerStrokes, sheetWidth, tileHeight, tileTop]);

    return (
      <canvas
        ref={setCanvasNode}
        style={{
          position: 'absolute',
          top: `${tileTop}px`,
          left: 0,
          width: `${sheetWidth}px`,
          height: `${tileHeight}px`,
          pointerEvents: 'none',
          display: 'block',
          zIndex: getStrokeLayerStaticZIndex(layer),
        }}
      />
    );
  },
  areCanvasTileLayerPropsEqual
);

CanvasTileLayer.displayName = 'CanvasTileLayer';

/* ───────────────────────── Board Canvas Surface ───────────────────────── */

interface BoardCanvasProps {
  boardId: string;
  sheetHeight: number;
  strokes: StrokeItem[];
  images: ImageItem[];
  texts: TextItem[];
  selectedStrokeId: string | null;
  selectedImageId: string | null;
  selectedTextId: string | null;
  multiSelection: BoardSelection;
  editingTextId: string | null;
  activeTool: 'cursor' | 'brush' | 'text';
  brushType: BrushType;
  brushConfig: BrushConfig;
  scrollContainerRef: React.RefObject<HTMLDivElement | null>;
  onCommitStroke: (stroke: StrokeItem) => void;
  onEraseStrokes: (eraserPoints: StrokePoint[], eraserWidth: number) => void;
  onSelectStroke: (strokeId: string | null) => void;
  onCommitStrokeTransform: (strokeId: string, nextTransform: StrokeTransform) => void;
  onUpdateStrokeStyle: (
    strokeId: string,
    patch: StrokeStylePatch,
    sessionKey?: string
  ) => void;
  onDeleteStroke: (strokeId: string) => void;
  onDuplicateStroke: (strokeId: string) => void;
  onMoveStrokeLayer: (strokeId: string, direction: 'forward' | 'backward') => void;
  onSelectImage: (imageId: string | null) => void;
  onCommitImageTransform: (imageId: string, nextTransform: ImageTransform) => void;
  onDeleteImage: (imageId: string) => void;
  onDuplicateImage: (imageId: string) => void;
  onMoveImageLayer: (imageId: string, direction: 'forward' | 'backward') => void;
  onCreateTextAtPoint: (point: { x: number; y: number }, sheetWidth: number) => void;
  onSelectText: (textId: string | null) => void;
  onStartEditText: (textId: string | null) => void;
  onTextDraftChange: (textId: string, draftContent: string, draftRichHtml?: string) => void;
  onCommitTextContent: (
    textId: string,
    nextContent: string,
    exitEditing: boolean,
    nextRichHtml?: string
  ) => void;
  onInlineFormatStateChange?: (state: InlineFormatState | null) => void;
  onCommitTextTransform: (
    textId: string,
    nextGeom: { x: number; y: number; width: number }
  ) => void;
  onDeleteText: (textId: string) => void;
  onDuplicateText: (textId: string) => void;
  onSetMultiSelection: (next: BoardSelection) => void;
  onCommitGroupMove: (selection: BoardSelection, dx: number, dy: number) => void;
  onGroupSelected: () => void;
  onUngroupSelected: () => void;
  onDuplicateSelected: () => void;
  onDeleteSelected: () => void;
  onRequestExpandSheet?: (minHeight: number) => void;
}

export const BoardCanvas: React.FC<BoardCanvasProps> = React.memo(({
  boardId,
  sheetHeight,
  strokes,
  images,
  texts,
  selectedStrokeId,
  selectedImageId,
  selectedTextId,
  multiSelection,
  editingTextId,
  activeTool,
  brushType,
  brushConfig,
  scrollContainerRef,
  onCommitStroke,
  onEraseStrokes,
  onSelectStroke,
  onCommitStrokeTransform,
  onUpdateStrokeStyle,
  onDeleteStroke,
  onDuplicateStroke,
  onMoveStrokeLayer,
  onSelectImage,
  onCommitImageTransform,
  onDeleteImage,
  onDuplicateImage,
  onMoveImageLayer,
  onCreateTextAtPoint,
  onSelectText,
  onStartEditText,
  onTextDraftChange,
  onCommitTextContent,
  onInlineFormatStateChange,
  onCommitTextTransform,
  onDeleteText,
  onDuplicateText,
  onSetMultiSelection,
  onCommitGroupMove,
  onGroupSelected,
  onUngroupSelected,
  onDuplicateSelected,
  onDeleteSelected,
  onRequestExpandSheet,
}) => {
  const surfaceRef = useRef<HTMLDivElement | null>(null);
  const surfaceRectRef = useRef<DOMRect | null>(null);
  const cursorRingRef = useRef<HTMLDivElement | null>(null);
  const tileCanvasesRef = useRef<Map<number, TileLayerCanvases>>(new Map());
  const snapshotsRef = useRef<
    Map<number, Partial<Record<StrokeLayer, HTMLCanvasElement>>>
  >(new Map());
  const activeStrokeRef = useRef<StrokeItem | null>(null);
  const activePointerIdRef = useRef<number | null>(null);
  const rafPendingRef = useRef<boolean>(false);
  const hoverRafRef = useRef<number | null>(null);
  const pendingHoverEventRef = useRef<{
    clientX: number;
    clientY: number;
    target: HTMLElement | null;
  } | null>(null);
  const lastCursorTapRef = useRef<{
    time: number;
    clientX: number;
    clientY: number;
  } | null>(null);

  const [sheetWidth, setSheetWidth] = useState<number>(1100);
  const [selectedTextHeight, setSelectedTextHeight] = useState<number>(44);
  const [measuredTextHeights, setMeasuredTextHeights] = useState<Record<string, number>>({});
  const [hoveredStrokeId, setHoveredStrokeId] = useState<string | null>(null);
  const hoveredStrokeIdRef = useRef<string | null>(null);
  hoveredStrokeIdRef.current = hoveredStrokeId;
  const [liveStrokeStylePreview, setLiveStrokeStylePreview] = useState<{
    strokeId: string;
    patch: StrokeStylePatch;
  } | null>(null);
  const [viewportMetrics, setViewportMetrics] = useState<{
    scrollTop: number;
    clientHeight: number;
  }>({ scrollTop: 0, clientHeight: 1200 });
  const [dpr, setDpr] = useState<number>(() =>
    typeof window !== 'undefined' ? Math.max(1, window.devicePixelRatio || 1) : 1
  );

  const getSurfaceRect = useCallback((): DOMRect | null => {
    if (surfaceRectRef.current) return surfaceRectRef.current;
    const surface = surfaceRef.current;
    if (!surface) return null;
    const rect = surface.getBoundingClientRect();
    surfaceRectRef.current = rect;
    return rect;
  }, []);

  // Sync devicePixelRatio changes (e.g. moving window across monitors or browser zoom)
  useEffect(() => {
    const updateDpr = () => {
      surfaceRectRef.current = null;
      setDpr(Math.max(1, window.devicePixelRatio || 1));
    };
    window.addEventListener('resize', updateDpr);
    return () => window.removeEventListener('resize', updateDpr);
  }, []);

  // Cleanup hover rAF on unmount
  useEffect(
    () => () => {
      if (hoverRafRef.current !== null) {
        window.cancelAnimationFrame(hoverRafRef.current);
        hoverRafRef.current = null;
      }
    },
    []
  );

  // Track exact CSS width of the sheet and viewport scroll window (quantized + rAF-throttled)
  useEffect(() => {
    const surface = surfaceRef.current;
    const scroller = scrollContainerRef.current;
    if (!surface) return;

    let scrollRafId: number | null = null;

    const measure = () => {
      surfaceRectRef.current = null;
      const nextWidth = surface.clientWidth;
      setSheetWidth((prev) => (prev === nextWidth ? prev : nextWidth));
      if (scroller) {
        const nextTop = scroller.scrollTop;
        const nextHeight = scroller.clientHeight;
        setViewportMetrics((prev) =>
          prev.scrollTop === nextTop && prev.clientHeight === nextHeight
            ? prev
            : { scrollTop: nextTop, clientHeight: nextHeight }
        );
      }
    };

    measure();

    const resizeObserver = new ResizeObserver(measure);
    resizeObserver.observe(surface);
    if (scroller) resizeObserver.observe(scroller);

    const handleScroll = () => {
      surfaceRectRef.current = null;
      if (!scroller || scrollRafId !== null) return;
      scrollRafId = window.requestAnimationFrame(() => {
        scrollRafId = null;
        const nextTop = scroller.scrollTop;
        const nextHeight = scroller.clientHeight;
        setViewportMetrics((prev) => {
          if (
            prev.clientHeight === nextHeight &&
            Math.abs(nextTop - prev.scrollTop) < 160 &&
            !(nextTop === 0 && prev.scrollTop !== 0)
          ) {
            return prev;
          }
          return { scrollTop: nextTop, clientHeight: nextHeight };
        });
      });
    };

    scroller?.addEventListener('scroll', handleScroll, { passive: true });
    return () => {
      if (scrollRafId !== null) {
        window.cancelAnimationFrame(scrollRafId);
      }
      resizeObserver.disconnect();
      scroller?.removeEventListener('scroll', handleScroll);
    };
  }, [scrollContainerRef, boardId]);

  const registerTile = useCallback(
    (tileIndex: number, layer: StrokeLayer, canvas: HTMLCanvasElement | null) => {
      const existing =
        tileCanvasesRef.current.get(tileIndex) ?? createEmptyTileCanvases();
      existing[layer] = canvas;
      if (
        !existing['below-images'] &&
        !existing['below-text'] &&
        !existing['above-text']
      ) {
        tileCanvasesRef.current.delete(tileIndex);
        snapshotsRef.current.delete(tileIndex);
      } else {
        tileCanvasesRef.current.set(tileIndex, existing);
      }
    },
    []
  );

  // Compute visible + buffered tiles so even huge sheets use bounded GPU memory
  const visibleTiles = useMemo(() => {
    const totalTiles = Math.max(1, Math.ceil(sheetHeight / TILE_HEIGHT));
    const buffer = TILE_HEIGHT;
    const minY = Math.max(0, viewportMetrics.scrollTop - buffer);
    const maxY = viewportMetrics.scrollTop + viewportMetrics.clientHeight + buffer;

    const list: Array<{ index: number; top: number; height: number }> = [];
    for (let i = 0; i < totalTiles; i += 1) {
      const top = i * TILE_HEIGHT;
      const height = Math.min(TILE_HEIGHT, sheetHeight - top);
      if (height <= 0) continue;
      if (top + height >= minY && top <= maxY) {
        list.push({ index: i, top, height });
      }
    }
    return list;
  }, [sheetHeight, viewportMetrics.clientHeight, viewportMetrics.scrollTop]);

  const drawLiveStrokeOnTouchedTiles = useCallback(() => {
    rafPendingRef.current = false;
    const active = activeStrokeRef.current;
    if (!active || active.points.length === 0) return;

    const tool: BrushType = active.tool ?? 'pen';
    const touchedLayers: readonly StrokeLayer[] =
      tool === 'eraser' ? STROKE_LAYERS : [resolveStrokeLayer(active)];

    const bounds = getStrokeYBounds(active);
    const startTile = Math.max(0, Math.floor(bounds.minY / TILE_HEIGHT));
    const endTile = Math.max(startTile, Math.floor(bounds.maxY / TILE_HEIGHT));

    const restoreAndPrepare = (
      tileIdx: number,
      layer: StrokeLayer,
      tileCanvas: HTMLCanvasElement | null
    ): CanvasRenderingContext2D | null => {
      if (!tileCanvas) return null;
      const tileTop = tileIdx * TILE_HEIGHT;
      const tileHeight = Math.min(TILE_HEIGHT, Math.max(1, sheetHeight - tileTop));
      const expectedW = Math.max(1, Math.round(sheetWidth * dpr));
      const expectedH = Math.max(1, Math.round(tileHeight * dpr));
      if (tileCanvas.width !== expectedW) {
        tileCanvas.width = expectedW;
      }
      if (tileCanvas.height !== expectedH) {
        tileCanvas.height = expectedH;
      }

      let tileSnap = snapshotsRef.current.get(tileIdx);
      if (!tileSnap) {
        tileSnap = {};
        snapshotsRef.current.set(tileIdx, tileSnap);
      }
      let snap = tileSnap[layer];
      if (!snap) {
        snap = document.createElement('canvas');
        snap.width = tileCanvas.width;
        snap.height = tileCanvas.height;
        const snapCtx = snap.getContext('2d');
        if (snapCtx) {
          snapCtx.drawImage(tileCanvas, 0, 0);
        }
        tileSnap[layer] = snap;
      }

      const ctx = tileCanvas.getContext('2d');
      if (!ctx) return null;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, tileCanvas.width, tileCanvas.height);
      ctx.drawImage(snap, 0, 0);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.translate(0, -tileTop);
      return ctx;
    };

    for (let tileIdx = startTile; tileIdx <= endTile; tileIdx += 1) {
      const tileCanvases = tileCanvasesRef.current.get(tileIdx);
      if (!tileCanvases) continue;

      for (const layer of touchedLayers) {
        const ctx = restoreAndPrepare(tileIdx, layer, tileCanvases[layer]);
        if (ctx) {
          renderStrokeToContext(ctx, active);
        }
      }
    }
  }, [dpr, sheetHeight, sheetWidth]);

  const scheduleLiveDraw = useCallback(() => {
    if (rafPendingRef.current) return;
    rafPendingRef.current = true;
    window.requestAnimationFrame(drawLiveStrokeOnTouchedTiles);
  }, [drawLiveStrokeOnTouchedTiles]);

  const updateCursorIndicator = (clientX: number, clientY: number, visible: boolean) => {
    const ring = cursorRingRef.current;
    if (!ring) return;

    if (!visible || activeTool !== 'brush') {
      ring.style.opacity = '0';
      return;
    }

    const rect = getSurfaceRect();
    if (!rect) return;
    const x = clientX - rect.left;
    const y = clientY - rect.top;
    const diameter = Math.max(4, brushConfig.width);

    ring.style.width = `${diameter}px`;
    ring.style.height = `${diameter}px`;
    ring.style.transform = `translate3d(${x - diameter / 2}px, ${y - diameter / 2}px, 0)`;
    ring.style.opacity = '1';
  };

  const restoreAllTileSnapshots = useCallback(() => {
    for (const [tileIdx, tileSnap] of snapshotsRef.current.entries()) {
      const tileCanvases = tileCanvasesRef.current.get(tileIdx);
      if (!tileCanvases) continue;
      for (const layer of STROKE_LAYERS) {
        const snapCanvas = tileSnap[layer];
        const targetCanvas = tileCanvases[layer];
        if (snapCanvas && targetCanvas) {
          const ctx = targetCanvas.getContext('2d');
          if (ctx) {
            ctx.setTransform(1, 0, 0, 1, 0, 0);
            ctx.clearRect(0, 0, targetCanvas.width, targetCanvas.height);
            ctx.drawImage(snapCanvas, 0, 0);
          }
        }
      }
    }
    snapshotsRef.current.clear();
  }, []);

  const toRawBoardPoint = useCallback(
    (clientX: number, clientY: number): StrokePoint => {
      const rect = getSurfaceRect();
      if (!rect) {
        return getBoardPointFromClient(surfaceRef.current!, clientX, clientY);
      }
      return {
        x: clientX - rect.left,
        y: clientY - rect.top,
      };
    },
    [getSurfaceRect]
  );

  const toSheetPoint = useCallback(
    (clientX: number, clientY: number): StrokePoint => {
      const pt = toRawBoardPoint(clientX, clientY);
      return {
        x: roundCoord(pt.x),
        y: roundCoord(Math.max(0, Math.min(sheetHeight, pt.y))),
      };
    },
    [sheetHeight, toRawBoardPoint]
  );

  const handleMeasureTextHeight = useCallback((textId: string, height: number) => {
    setMeasuredTextHeights((prev) => (prev[textId] === height ? prev : { ...prev, [textId]: height }));
  }, []);

  const handlePreviewStrokeStyle = useCallback(
    (strokeId: string, patch: StrokeStylePatch | null) => {
      setLiveStrokeStylePreview(patch ? { strokeId, patch } : null);
    },
    []
  );

  const {
    marqueeRect,
    effectiveSelection,
    groupDragDelta,
    activeDraggedStrokeIds,
    isInteractingMulti,
    startMarqueeSelection,
    startGroupDrag,
  } = useBoardMultiSelectionInteraction({
    activeTool,
    surfaceRef,
    scrollContainerRef,
    sheetWidth,
    sheetHeight,
    strokes,
    images,
    texts,
    textHeights: measuredTextHeights,
    selection: multiSelection,
    onSetSelection: onSetMultiSelection,
    onCommitGroupMove,
    onRequestExpandSheet,
  });

  const multiSelectionCount = useMemo(
    () => getSelectionCount(effectiveSelection),
    [effectiveSelection]
  );
  const isMultiSelected = multiSelectionCount >= 2;

  const multiSelectedStrokeIdSet = useMemo(
    () => (isMultiSelected ? new Set(effectiveSelection.strokeIds) : null),
    [isMultiSelected, effectiveSelection.strokeIds]
  );
  const multiSelectedImageIdSet = useMemo(
    () => (isMultiSelected ? new Set(effectiveSelection.imageIds) : null),
    [isMultiSelected, effectiveSelection.imageIds]
  );
  const multiSelectedTextIdSet = useMemo(
    () => (isMultiSelected ? new Set(effectiveSelection.textIds) : null),
    [isMultiSelected, effectiveSelection.textIds]
  );

  const {
    selectedStroke,
    selectedDrawableIndex,
    totalDrawableStrokes,
    activeTransformStroke,
    activeTransformStrokeId,
    isInteractingStroke,
    resizeModeHint: strokeResizeModeHint,
    isRotating: isRotatingStroke,
    rotateSnapHint: strokeRotateSnapHint,
    lockedRotateSide: strokeLockedRotateSide,
    startDragStroke,
    startResizeStroke,
    startRotateStroke,
  } = useBoardStrokeInteraction({
    strokes,
    selectedStrokeId,
    activeTool,
    sheetWidth,
    sheetHeight,
    onSelectStroke,
    onCommitStrokeTransform,
    onRequestExpandSheet,
  });

  const {
    resolvedImages,
    selectedImage,
    selectedIndex,
    singleDragOffset: singleImageDragOffset,
    resizeModeHint,
    isRotating,
    rotateSnapHint,
    lockedRotateSide,
    startDrag,
    startResize,
    startRotate,
  } = useBoardImageInteraction({
    images,
    selectedImageId,
    activeTool,
    sheetWidth,
    sheetHeight,
    onSelectImage,
    onCommitImageTransform,
    onRequestExpandSheet,
  });

  const {
    resolvedTexts,
    selectedText,
    singleDragOffset: singleTextDragOffset,
    isResizingWidth,
    startDragText,
    startResizeTextWidth,
  } = useBoardTextInteraction({
    texts,
    selectedTextId,
    editingTextId,
    activeTool,
    sheetWidth,
    sheetHeight,
    onSelectText,
    onStartEditText,
    onCommitTextTransform,
    onRequestExpandSheet,
  });

  const activeStylePreview =
    liveStrokeStylePreview && liveStrokeStylePreview.strokeId === selectedStrokeId
      ? liveStrokeStylePreview
      : null;

  const effectiveHiddenStrokeId =
    activeTransformStrokeId ?? activeStylePreview?.strokeId ?? null;

  const liveRenderedSingleStroke = useMemo<StrokeItem | null>(() => {
    if (activeTransformStroke) {
      if (activeStylePreview && activeStylePreview.strokeId === activeTransformStroke.id) {
        return { ...activeTransformStroke, ...activeStylePreview.patch };
      }
      return activeTransformStroke;
    }
    if (activeStylePreview && selectedStroke && selectedStroke.id === activeStylePreview.strokeId) {
      return { ...selectedStroke, ...activeStylePreview.patch };
    }
    return null;
  }, [activeStylePreview, activeTransformStroke, selectedStroke]);

  // Pre-bucket visible strokes per (tileIndex, layer) so untouched layers & tiles never redraw
  const strokesByTileAndLayer = useMemo(() => {
    const map = new Map<number, Record<StrokeLayer, StrokeItem[]>>();
    for (let i = 0; i < visibleTiles.length; i += 1) {
      map.set(visibleTiles[i].index, {
        'below-images': [],
        'below-text': [],
        'above-text': [],
      });
    }
    if (visibleTiles.length === 0 || strokes.length === 0) return map;

    const minVisibleIdx = visibleTiles[0].index;
    const maxVisibleIdx = visibleTiles[visibleTiles.length - 1].index;

    for (let i = 0; i < strokes.length; i += 1) {
      const stroke = strokes[i];
      if (effectiveHiddenStrokeId && stroke.id === effectiveHiddenStrokeId) continue;
      if (activeDraggedStrokeIds && activeDraggedStrokeIds.has(stroke.id)) continue;

      const bounds = getStrokeYBounds(stroke);
      const startIdx = Math.max(minVisibleIdx, Math.floor(bounds.minY / TILE_HEIGHT));
      const endIdx = Math.min(
        maxVisibleIdx,
        Math.max(startIdx, Math.floor(bounds.maxY / TILE_HEIGHT))
      );
      if (startIdx > maxVisibleIdx || endIdx < minVisibleIdx) continue;

      const isEraser = (stroke.tool ?? 'pen') === 'eraser';
      const explicitEraserLayer =
        isEraser && isStrokeLayer(stroke.layer) ? stroke.layer : null;
      const normalLayer = !isEraser ? resolveStrokeLayer(stroke) : null;

      for (let tileIdx = startIdx; tileIdx <= endIdx; tileIdx += 1) {
        const bucket = map.get(tileIdx);
        if (!bucket) continue;
        const tileTop = tileIdx * TILE_HEIGHT;
        const tileBottom = tileTop + Math.min(TILE_HEIGHT, sheetHeight - tileTop);
        if (bounds.maxY < tileTop || bounds.minY > tileBottom) continue;

        if (isEraser) {
          if (explicitEraserLayer) {
            bucket[explicitEraserLayer].push(stroke);
          } else {
            bucket['below-images'].push(stroke);
            bucket['below-text'].push(stroke);
            bucket['above-text'].push(stroke);
          }
        } else if (normalLayer) {
          bucket[normalLayer].push(stroke);
        }
      }
    }

    return map;
  }, [activeDraggedStrokeIds, effectiveHiddenStrokeId, sheetHeight, strokes, visibleTiles]);

  const updateHoveredStrokeSync = useCallback((nextId: string | null) => {
    if (hoveredStrokeIdRef.current !== nextId) {
      hoveredStrokeIdRef.current = nextId;
      setHoveredStrokeId(nextId);
    }
  }, []);

  const multiSelectionGeometry = useMemo(() => {
    if (!isMultiSelected) return null;
    const geom = computeMultiSelectionGeometry({
      selection: effectiveSelection,
      strokes,
      images,
      texts,
      textHeights: measuredTextHeights,
      delta: groupDragDelta,
      surfaceEl: surfaceRef.current,
    });
    return geom.unionBounds ? geom : null;
  }, [
    effectiveSelection,
    groupDragDelta,
    images,
    isMultiSelected,
    measuredTextHeights,
    strokes,
    texts,
  ]);

  const groupingStatus = useMemo(
    () => analyzeSelectionGrouping(effectiveSelection, strokes, images, texts),
    [effectiveSelection, images, strokes, texts]
  );

  const checkDoubleTapAtClient = useCallback(
    (e: React.PointerEvent<HTMLElement>): boolean => {
      if (e.shiftKey) {
        lastCursorTapRef.current = null;
        return false;
      }
      const now = performance.now();
      const prev = lastCursorTapRef.current;
      const isDouble =
        e.detail >= 2 ||
        (prev !== null &&
          now - prev.time < 380 &&
          Math.hypot(e.clientX - prev.clientX, e.clientY - prev.clientY) < 10);
      lastCursorTapRef.current = isDouble
        ? null
        : { time: now, clientX: e.clientX, clientY: e.clientY };
      return isDouble;
    },
    []
  );

  const handleStrokeObjectPointerDown = useCallback(
    (e: React.PointerEvent<HTMLElement>, stroke: StrokeItem) => {
      const ref: BoardObjectRef = { kind: 'stroke', id: stroke.id };
      if (e.shiftKey) {
        e.stopPropagation();
        e.preventDefault();
        lastCursorTapRef.current = null;
        onSetMultiSelection(
          toggleObjectInSelection(effectiveSelection, ref, strokes, images, texts)
        );
        return;
      }

      if (isMultiSelected && isObjectInSelection(effectiveSelection, ref)) {
        startGroupDrag(e, effectiveSelection, {
          clickedObject: ref,
          wasPreSelectedMulti: true,
        });
        return;
      }

      const unit = getEffectiveUnitSelection(ref, strokes, images, texts);
      if (getSelectionCount(unit) >= 2) {
        startGroupDrag(e, unit, {
          clickedObject: ref,
          wasPreSelectedMulti: false,
        });
        return;
      }

      startDragStroke(e, stroke);
    },
    [
      effectiveSelection,
      images,
      isMultiSelected,
      onSetMultiSelection,
      startDragStroke,
      startGroupDrag,
      strokes,
      texts,
    ]
  );

  const handleImagePointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>, image: ImageItem) => {
      if (activeTool !== 'cursor') return;
      if (e.pointerType === 'mouse' && e.button !== 0) return;

      checkDoubleTapAtClient(e);

      if (surfaceRef.current) {
        const pt = toRawBoardPoint(e.clientX, e.clientY);
        const hitStroke = hitTestStrokesAtPoint(strokes, pt.x, pt.y, LAYERS_ABOVE_IMAGES);
        if (hitStroke) {
          handleStrokeObjectPointerDown(e, hitStroke);
          return;
        }
      }

      const ref: BoardObjectRef = { kind: 'image', id: image.id };
      if (e.shiftKey) {
        e.stopPropagation();
        e.preventDefault();
        onSetMultiSelection(
          toggleObjectInSelection(effectiveSelection, ref, strokes, images, texts)
        );
        return;
      }

      if (isMultiSelected && isObjectInSelection(effectiveSelection, ref)) {
        startGroupDrag(e, effectiveSelection, {
          clickedObject: ref,
          wasPreSelectedMulti: true,
        });
        return;
      }

      const unit = getEffectiveUnitSelection(ref, strokes, images, texts);
      if (getSelectionCount(unit) >= 2) {
        startGroupDrag(e, unit, {
          clickedObject: ref,
          wasPreSelectedMulti: false,
        });
        return;
      }

      startDrag(e, image);
    },
    [
      activeTool,
      checkDoubleTapAtClient,
      effectiveSelection,
      handleStrokeObjectPointerDown,
      images,
      isMultiSelected,
      onSetMultiSelection,
      startDrag,
      startGroupDrag,
      strokes,
      texts,
      toRawBoardPoint,
    ]
  );

  const handleTextPointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>, item: TextItem) => {
      if (activeTool === 'brush') return;
      if (e.pointerType === 'mouse' && e.button !== 0) return;

      if (activeTool === 'text') {
        startDragText(e, item);
        return;
      }

      const targetEl = e.target as HTMLElement | null;
      // Cursor mode: allow interacting inside active rich text editor when editing
      if (editingTextId === item.id && targetEl?.closest('[data-board-text-editor="true"]')) {
        return;
      }

      // Allow Ctrl/Cmd+click on links in view mode without dragging
      if (editingTextId !== item.id && (e.ctrlKey || e.metaKey) && targetEl?.closest('a[href]')) {
        e.stopPropagation();
        return;
      }

      const isDoubleTap = checkDoubleTapAtClient(e);
      if (isDoubleTap) {
        e.stopPropagation();
        e.preventDefault();
        onSelectText(item.id);
        onStartEditText(item.id);
        return;
      }

      if (surfaceRef.current) {
        const pt = toRawBoardPoint(e.clientX, e.clientY);
        const hitStroke = hitTestStrokesAtPoint(strokes, pt.x, pt.y, LAYERS_ABOVE_TEXT);
        if (hitStroke) {
          handleStrokeObjectPointerDown(e, hitStroke);
          return;
        }
      }

      const ref: BoardObjectRef = { kind: 'text', id: item.id };
      if (e.shiftKey) {
        e.stopPropagation();
        e.preventDefault();
        onSetMultiSelection(
          toggleObjectInSelection(effectiveSelection, ref, strokes, images, texts)
        );
        return;
      }

      if (isMultiSelected && isObjectInSelection(effectiveSelection, ref)) {
        startGroupDrag(e, effectiveSelection, {
          clickedObject: ref,
          wasPreSelectedMulti: true,
        });
        return;
      }

      const unit = getEffectiveUnitSelection(ref, strokes, images, texts);
      if (getSelectionCount(unit) >= 2) {
        startGroupDrag(e, unit, {
          clickedObject: ref,
          wasPreSelectedMulti: false,
        });
        return;
      }

      startDragText(e, item);
    },
    [
      activeTool,
      checkDoubleTapAtClient,
      editingTextId,
      effectiveSelection,
      handleStrokeObjectPointerDown,
      images,
      isMultiSelected,
      onSelectText,
      onSetMultiSelection,
      onStartEditText,
      startDragText,
      startGroupDrag,
      strokes,
      texts,
      toRawBoardPoint,
    ]
  );

  const handleCommonFramePointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (activeTool !== 'cursor') return;
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      const surface = surfaceRef.current;
      if (!surface) return;

      const pt = toRawBoardPoint(e.clientX, e.clientY);
      const isDoubleTap = checkDoubleTapAtClient(e);

      if (isDoubleTap) {
        const hitText = hitTestTopmostTextAtPoint(
          pt.x,
          pt.y,
          texts,
          measuredTextHeights,
          surface
        );
        if (hitText) {
          e.stopPropagation();
          e.preventDefault();
          onSelectText(hitText.id);
          onStartEditText(hitText.id);
          return;
        }
      }

      const hit = hitTestTopmostBoardObject(
        pt.x,
        pt.y,
        strokes,
        images,
        texts,
        measuredTextHeights,
        surface
      );

      if (e.shiftKey) {
        e.stopPropagation();
        e.preventDefault();
        if (hit) {
          onSetMultiSelection(
            toggleObjectInSelection(effectiveSelection, hit, strokes, images, texts)
          );
        }
        return;
      }

      startGroupDrag(e, effectiveSelection, {
        clickedObject: hit,
        wasPreSelectedMulti: true,
      });
    },
    [
      activeTool,
      checkDoubleTapAtClient,
      effectiveSelection,
      images,
      measuredTextHeights,
      onSelectText,
      onSetMultiSelection,
      onStartEditText,
      startGroupDrag,
      strokes,
      texts,
      toRawBoardPoint,
    ]
  );

  const handleCommonFrameDoubleClick = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (activeTool !== 'cursor') return;
      const surface = surfaceRef.current;
      if (!surface) return;
      const pt = getBoardPointFromClient(surface, e.clientX, e.clientY);
      const hitText = hitTestTopmostTextAtPoint(
        pt.x,
        pt.y,
        texts,
        measuredTextHeights,
        surface
      );
      if (hitText) {
        e.stopPropagation();
        e.preventDefault();
        onSelectText(hitText.id);
        onStartEditText(hitText.id);
      }
    },
    [activeTool, measuredTextHeights, onSelectText, onStartEditText, texts]
  );

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (activeTool === 'cursor') {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      checkDoubleTapAtClient(e);
      if (surfaceRef.current) {
        const pt = toRawBoardPoint(e.clientX, e.clientY);
        const hitStroke = hitTestStrokesAtPoint(strokes, pt.x, pt.y);
        if (hitStroke) {
          handleStrokeObjectPointerDown(e, hitStroke);
          return;
        }
        if (!e.shiftKey && selectedStroke && isPointInsideStrokeBox(selectedStroke, pt.x, pt.y)) {
          handleStrokeObjectPointerDown(e, selectedStroke);
          return;
        }
      }
      startMarqueeSelection(e);
      return;
    }
    if (activeTool === 'text') {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      onSelectStroke(null);
      onSelectImage(null);
      e.preventDefault();
      const pt = toSheetPoint(e.clientX, e.clientY);
      onCreateTextAtPoint(pt, sheetWidth);
      return;
    }
    if (activeTool !== 'brush') return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;

    const surface = surfaceRef.current;
    if (!surface) return;

    if (
      document.activeElement instanceof HTMLElement &&
      document.activeElement !== document.body
    ) {
      document.activeElement.blur();
    }

    e.preventDefault();
    surface.setPointerCapture(e.pointerId);
    activePointerIdRef.current = e.pointerId;
    snapshotsRef.current.clear();

    const firstPt = toSheetPoint(e.clientX, e.clientY);
    const strokeLayer: StrokeLayer = isStrokeLayer(brushConfig.layer)
      ? brushConfig.layer
      : getDefaultStrokeLayer(brushType);
    activeStrokeRef.current = {
      id: `stk_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
      points: [firstPt],
      color: brushConfig.color,
      width: brushConfig.width,
      tool: brushType,
      opacity: brushConfig.opacity,
      ...(brushType !== 'eraser' ? { layer: strokeLayer } : {}),
    };

    updateCursorIndicator(e.clientX, e.clientY, e.pointerType === 'mouse');
    drawLiveStrokeOnTouchedTiles();
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (activeTool === 'cursor') {
      if (!isInteractingStroke && !isInteractingMulti && e.buttons === 0 && surfaceRef.current) {
        pendingHoverEventRef.current = {
          clientX: e.clientX,
          clientY: e.clientY,
          target: e.target as HTMLElement | null,
        };
        if (hoverRafRef.current === null) {
          hoverRafRef.current = window.requestAnimationFrame(() => {
            hoverRafRef.current = null;
            const pending = pendingHoverEventRef.current;
            pendingHoverEventRef.current = null;
            if (!pending || !surfaceRef.current) return;
            const { clientX, clientY, target } = pending;
            if (
              target?.closest(
                'button, [role="toolbar"], input, label, textarea, [data-board-group-selection-frame="true"]'
              )
            ) {
              updateHoveredStrokeSync(null);
            } else if (target?.closest('[data-board-text-id]')) {
              if (editingTextId !== null) {
                updateHoveredStrokeSync(null);
              } else {
                const pt = toRawBoardPoint(clientX, clientY);
                const hit = hitTestStrokesAtPoint(strokes, pt.x, pt.y, LAYERS_ABOVE_TEXT);
                updateHoveredStrokeSync(hit ? hit.id : null);
              }
            } else if (target?.closest('[data-board-image-id]')) {
              const pt = toRawBoardPoint(clientX, clientY);
              const hit = hitTestStrokesAtPoint(strokes, pt.x, pt.y, LAYERS_ABOVE_IMAGES);
              updateHoveredStrokeSync(hit ? hit.id : null);
            } else {
              const pt = toRawBoardPoint(clientX, clientY);
              const hit = hitTestStrokesAtPoint(strokes, pt.x, pt.y);
              updateHoveredStrokeSync(hit ? hit.id : null);
            }
          });
        }
      }
      return;
    }

    if (activeTool !== 'brush') return;

    if (e.pointerType === 'mouse') {
      updateCursorIndicator(e.clientX, e.clientY, true);
    }

    if (activePointerIdRef.current !== e.pointerId || !activeStrokeRef.current) {
      return;
    }

    const nativeEvent = e.nativeEvent as PointerEvent;
    const events =
      typeof nativeEvent.getCoalescedEvents === 'function'
        ? nativeEvent.getCoalescedEvents()
        : [nativeEvent];
    const sourceEvents = events.length > 0 ? events : [nativeEvent];

    const pts = activeStrokeRef.current.points;
    let added = false;

    for (let i = 0; i < sourceEvents.length; i += 1) {
      const pt = toSheetPoint(sourceEvents[i].clientX, sourceEvents[i].clientY);
      const last = pts[pts.length - 1];
      const dx = pt.x - last.x;
      const dy = pt.y - last.y;
      if (dx * dx + dy * dy >= MIN_POINT_DISTANCE * MIN_POINT_DISTANCE) {
        pts.push(pt);
        added = true;
      }
    }

    if (added) {
      invalidateStrokeMetrics(activeStrokeRef.current);
      scheduleLiveDraw();
    }
  };

  const finishActiveStroke = (e: React.PointerEvent<HTMLDivElement>, commit: boolean) => {
    if (activePointerIdRef.current !== e.pointerId || !activeStrokeRef.current) return;

    const surface = surfaceRef.current;
    if (surface && surface.hasPointerCapture(e.pointerId)) {
      surface.releasePointerCapture(e.pointerId);
    }

    const finished = activeStrokeRef.current;
    if (commit) {
      const endPt = toSheetPoint(e.clientX, e.clientY);
      const last = finished.points[finished.points.length - 1];
      if (last && (endPt.x !== last.x || endPt.y !== last.y)) {
        finished.points.push(endPt);
      }
      invalidateStrokeMetrics(finished);
      if (finished.tool !== 'eraser') {
        drawLiveStrokeOnTouchedTiles();
      }
    }

    activePointerIdRef.current = null;
    activeStrokeRef.current = null;

    if (!commit) {
      restoreAllTileSnapshots();
      return;
    }

    if (finished.tool === 'eraser') {
      // Revert live pixel preview before applying exact vector splitting so missed erases leave tiles clean
      restoreAllTileSnapshots();
      onEraseStrokes([...finished.points], finished.width);
      return;
    }

    snapshotsRef.current.clear();
    onCommitStroke({
      ...finished,
      points: [...finished.points],
    });
  };

  // Clear in-progress stroke or stroke hover cursor if tool switches
  useEffect(() => {
    if (activeTool !== 'brush') {
      if (activeStrokeRef.current) {
        restoreAllTileSnapshots();
      } else {
        snapshotsRef.current.clear();
      }
      activePointerIdRef.current = null;
      activeStrokeRef.current = null;
      if (cursorRingRef.current) {
        cursorRingRef.current.style.opacity = '0';
      }
    }
    if (activeTool !== 'cursor') {
      updateHoveredStrokeSync(null);
    }
  }, [activeTool, restoreAllTileSnapshots, updateHoveredStrokeSync]);

  const handleTextDoubleClick = useCallback(
    (item: TextItem) => {
      onSelectText(item.id);
      onStartEditText(item.id);
    },
    [onSelectText, onStartEditText]
  );

  const handleToggleEditText = useCallback(
    (item: TextItem) => {
      if (editingTextId === item.id) {
        onStartEditText(null);
      } else {
        onStartEditText(item.id);
      }
    },
    [editingTextId, onStartEditText]
  );

  const isBrush = activeTool === 'brush';
  const isText = activeTool === 'text';
  const hoveredStroke = useMemo(
    () => (hoveredStrokeId ? strokes.find((s) => s.id === hoveredStrokeId) ?? null : null),
    [hoveredStrokeId, strokes]
  );
  const hoveredStrokeLayer = hoveredStroke ? resolveStrokeLayer(hoveredStroke) : null;
  const isHoveredStrokeSelected =
    hoveredStrokeId !== null &&
    (hoveredStrokeId === selectedStrokeId || Boolean(multiSelectedStrokeIdSet?.has(hoveredStrokeId)));
  const strokeHoverCursor: 'move' | 'pointer' | null =
    activeTool === 'cursor' && hoveredStrokeId !== null
      ? isHoveredStrokeSelected
        ? 'move'
        : 'pointer'
      : null;
  const imageStrokeHoverCursor =
    hoveredStrokeLayer && LAYERS_ABOVE_IMAGES.has(hoveredStrokeLayer)
      ? strokeHoverCursor
      : null;
  const textStrokeHoverCursor =
    hoveredStrokeLayer && LAYERS_ABOVE_TEXT.has(hoveredStrokeLayer)
      ? strokeHoverCursor
      : null;

  return (
    <div
      ref={surfaceRef}
      data-board-surface="true"
      data-board-id={boardId}
      data-tool={activeTool}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={(e) => finishActiveStroke(e, true)}
      onPointerCancel={(e) => finishActiveStroke(e, false)}
      onPointerLeave={(e) => {
        if (e.pointerType === 'mouse') {
          updateCursorIndicator(e.clientX, e.clientY, false);
          updateHoveredStrokeSync(null);
        }
      }}
      style={{
        height: `${sheetHeight}px`,
        touchAction: isBrush ? 'none' : 'auto',
      }}
      className={`relative isolate w-full bg-white select-none ${
        isBrush
          ? 'cursor-crosshair'
          : isText
          ? 'cursor-text'
          : strokeHoverCursor === 'move'
          ? 'cursor-move'
          : strokeHoverCursor === 'pointer'
          ? 'cursor-pointer'
          : 'cursor-default'
      }`}
    >
      {/* Images layer (z-3): sits above 'below-images' strokes (z-1..2) and below 'below-text' strokes (z-5..6) */}
      <BoardImagesUnderlay
        images={resolvedImages}
        selectedImageId={activeTool === 'cursor' && !isMultiSelected ? selectedImageId : null}
        multiSelectedImageIds={activeTool === 'cursor' ? multiSelectedImageIdSet : null}
        groupDragOffset={groupDragDelta}
        singleDragOffset={singleImageDragOffset}
        interactive={activeTool === 'cursor'}
        strokeHoverCursor={imageStrokeHoverCursor}
        onImagePointerDown={handleImagePointerDown}
      />

      {/* Text blocks layer (z-8): sits above 'below-text' strokes (z-5..6) and below 'above-text' strokes (z-10..11) */}
      <BoardTextsLayer
        texts={resolvedTexts}
        selectedTextId={activeTool !== 'brush' && !isMultiSelected ? selectedTextId : null}
        multiSelectedTextIds={activeTool === 'cursor' ? multiSelectedTextIdSet : null}
        groupDragOffset={groupDragDelta}
        singleDragOffset={singleTextDragOffset}
        editingTextId={activeTool !== 'brush' && !isMultiSelected ? editingTextId : null}
        interactive={activeTool !== 'brush'}
        strokeHoverCursor={textStrokeHoverCursor}
        onTextPointerDown={handleTextPointerDown}
        onTextDoubleClick={handleTextDoubleClick}
        onTextDraftChange={onTextDraftChange}
        onCommitContent={onCommitTextContent}
        onInlineFormatStateChange={onInlineFormatStateChange}
        onMeasureSelectedHeight={setSelectedTextHeight}
        onMeasureTextHeight={handleMeasureTextHeight}
        onRequestExpandSheet={onRequestExpandSheet}
      />

      {visibleTiles.map((tile) => {
        const tileBucket = strokesByTileAndLayer.get(tile.index);
        return (
          <React.Fragment key={tile.index}>
            {STROKE_LAYERS.map((layer) => (
              <CanvasTileLayer
                key={`${tile.index}_${layer}`}
                tileIndex={tile.index}
                tileTop={tile.top}
                tileHeight={tile.height}
                sheetWidth={sheetWidth}
                dpr={dpr}
                layer={layer}
                layerStrokes={tileBucket ? tileBucket[layer] : EMPTY_TILE_STROKES}
                registerTile={registerTile}
              />
            ))}
          </React.Fragment>
        );
      })}

      {/* Isolated O(1) live canvas layer for actively dragged/resized/rotated/style-previewed single stroke */}
      {liveRenderedSingleStroke && (
        <BoardStrokeLiveTransformLayer
          stroke={liveRenderedSingleStroke}
          sheetWidth={sheetWidth}
          sheetHeight={sheetHeight}
          scrollTop={viewportMetrics.scrollTop}
          clientHeight={viewportMetrics.clientHeight}
          dpr={dpr}
          renderStroke={renderStrokeToContext}
        />
      )}

      {/* Isolated live canvas layers for multi-selected strokes during group drag */}
      {activeDraggedStrokeIds && groupDragDelta && (
        <BoardGroupStrokesLiveLayer
          strokes={strokes}
          draggedStrokeIds={activeDraggedStrokeIds}
          dx={groupDragDelta.dx}
          dy={groupDragDelta.dy}
          sheetWidth={sheetWidth}
          sheetHeight={sheetHeight}
          scrollTop={viewportMetrics.scrollTop}
          clientHeight={viewportMetrics.clientHeight}
          dpr={dpr}
          renderStroke={renderStrokeToContext}
        />
      )}

      {/* Active single stroke selection outline, corner resize/rotate handles & floating style/layer/delete toolbar */}
      {activeTool === 'cursor' && !isMultiSelected && selectedStroke && (
        <BoardStrokeSelectionOverlay
          stroke={selectedStroke}
          layerIndex={selectedDrawableIndex}
          totalStrokes={totalDrawableStrokes}
          sheetWidth={sheetWidth}
          resizeModeHint={strokeResizeModeHint}
          isRotating={isRotatingStroke}
          rotateSnapHint={strokeRotateSnapHint}
          lockedRotateSide={strokeLockedRotateSide}
          onStartResize={startResizeStroke}
          onStartRotate={startRotateStroke}
          onUpdateStyle={onUpdateStrokeStyle}
          onPreviewStyle={handlePreviewStrokeStyle}
          onMoveLayer={onMoveStrokeLayer}
          onDuplicate={onDuplicateStroke}
          onDelete={onDeleteStroke}
        />
      )}

      {/* Active single image selection outline, corner resize/rotate handles & floating layer/delete toolbar */}
      {activeTool === 'cursor' && !isMultiSelected && selectedImage && (
        <BoardImageSelectionOverlay
          image={selectedImage}
          layerIndex={selectedIndex}
          totalImages={resolvedImages.length}
          sheetWidth={sheetWidth}
          resizeModeHint={resizeModeHint}
          isRotating={isRotating}
          rotateSnapHint={rotateSnapHint}
          lockedRotateSide={lockedRotateSide}
          onStartResize={startResize}
          onStartRotate={startRotate}
          onMoveLayer={onMoveImageLayer}
          onDuplicate={onDuplicateImage}
          onDelete={onDeleteImage}
        />
      )}

      {/* Active single text selection outline, side width-resize handles & quick edit/delete actions */}
      {activeTool !== 'brush' && !isMultiSelected && selectedText && (
        <BoardTextSelectionOverlay
          item={selectedText}
          measuredHeight={selectedTextHeight}
          isEditing={editingTextId === selectedText.id}
          isResizingWidth={isResizingWidth}
          sheetWidth={sheetWidth}
          onStartResizeWidth={startResizeTextWidth}
          onToggleEdit={handleToggleEditText}
          onDuplicate={onDuplicateText}
          onDelete={onDeleteText}
        />
      )}

      {/* Multi-object / Linked-group common selection frame, individual highlights & Link/Unlink toolbar */}
      {activeTool === 'cursor' && isMultiSelected && multiSelectionGeometry?.unionBounds && (
        <BoardMultiSelectionOverlay
          itemBoxes={multiSelectionGeometry.itemBoxes}
          unionBounds={multiSelectionGeometry.unionBounds}
          groupingStatus={groupingStatus}
          sheetWidth={sheetWidth}
          isDraggingGroup={groupDragDelta !== null}
          onFramePointerDown={handleCommonFramePointerDown}
          onFrameDoubleClick={handleCommonFrameDoubleClick}
          onGroupSelected={onGroupSelected}
          onUngroupSelected={onUngroupSelected}
          onDuplicateSelected={onDuplicateSelected}
          onDeleteSelected={onDeleteSelected}
        />
      )}

      {/* Semi-transparent marquee selection rectangle */}
      {activeTool === 'cursor' && marqueeRect && <BoardMarqueeOverlay rect={marqueeRect} />}

      {/* Live brush size cursor indicator */}
      <div
        ref={cursorRingRef}
        aria-hidden="true"
        style={{
          opacity: 0,
          borderColor: brushType === 'eraser' ? '#52525B' : brushConfig.color,
          backgroundColor:
            brushType === 'eraser'
              ? 'rgba(255,255,255,0.6)'
              : brushType === 'highlighter'
              ? `${brushConfig.color}33`
              : 'transparent',
        }}
        className="pointer-events-none absolute top-0 left-0 rounded-full border shadow-[0_0_0_1px_rgba(255,255,255,0.85)] z-30 transition-opacity duration-75"
      />
    </div>
  );
});

BoardCanvas.displayName = 'BoardCanvas';

/* ───────────────────────── Floating Brush Controls Bar ───────────────────────── */

interface BrushControlsBarProps {
  brushType: BrushType;
  brushConfig: BrushConfig;
  collapsed: boolean;
  onToggleCollapsed: () => void;
  onSelectBrushType: (type: BrushType) => void;
  onUpdateBrushConfig: (patch: Partial<BrushConfig>) => void;
}

const BrushTypeIcon: React.FC<{ type: BrushType; className?: string }> = ({
  type,
  className = 'w-3.5 h-3.5',
}) => {
  switch (type) {
    case 'pen':
      return <PenTool className={className} />;
    case 'marker':
      return <Pencil className={className} />;
    case 'highlighter':
      return <Highlighter className={className} />;
    case 'eraser':
      return <Eraser className={className} />;
  }
};

export const BrushControlsBar: React.FC<BrushControlsBarProps> = React.memo(({
  brushType,
  brushConfig,
  collapsed,
  onToggleCollapsed,
  onSelectBrushType,
  onUpdateBrushConfig,
}) => {
  const [localPreview, setLocalPreview] = useState<Partial<BrushConfig> | null>(null);
  const pendingPatchRef = useRef<Partial<BrushConfig> | null>(null);
  const rafRef = useRef<number | null>(null);
  const onUpdateRef = useRef(onUpdateBrushConfig);
  onUpdateRef.current = onUpdateBrushConfig;

  const flushPendingBrushPatch = useCallback(() => {
    if (rafRef.current !== null) {
      window.cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    const patch = pendingPatchRef.current;
    pendingPatchRef.current = null;
    if (patch) {
      onUpdateRef.current(patch);
    }
    setLocalPreview(null);
  }, []);

  const scheduleBrushPatch = useCallback((patch: Partial<BrushConfig>) => {
    setLocalPreview((prev) => ({ ...(prev ?? {}), ...patch }));
    pendingPatchRef.current = { ...(pendingPatchRef.current ?? {}), ...patch };
    if (rafRef.current === null) {
      rafRef.current = window.requestAnimationFrame(() => {
        rafRef.current = null;
        const queued = pendingPatchRef.current;
        pendingPatchRef.current = null;
        if (queued) {
          onUpdateRef.current(queued);
        }
      });
    }
  }, []);

  useEffect(() => {
    setLocalPreview(null);
  }, [brushType]);

  useEffect(
    () => () => {
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
      }
      if (pendingPatchRef.current) {
        onUpdateRef.current(pendingPatchRef.current);
        pendingPatchRef.current = null;
      }
    },
    []
  );

  const effectiveColor = localPreview?.color ?? brushConfig.color;
  const effectiveWidth = localPreview?.width ?? brushConfig.width;
  const effectiveOpacity = localPreview?.opacity ?? brushConfig.opacity;

  const isEraser = brushType === 'eraser';
  const activeOption = BRUSH_TYPE_OPTIONS.find((item) => item.id === brushType)!;
  const activeLayer: StrokeLayer = isStrokeLayer(brushConfig.layer)
    ? brushConfig.layer
    : getDefaultStrokeLayer(brushType);
  const activeLayerOption = getStrokeLayerOption(activeLayer);

  const handleSelectLayer = useCallback(
    (nextLayer: StrokeLayer) => {
      onUpdateRef.current({ layer: nextLayer });
    },
    []
  );

  if (collapsed) {
    return (
      <div className="sticky top-3 z-20 flex justify-center pointer-events-none px-4 h-0 overflow-visible">
        <button
          type="button"
          onClick={onToggleCollapsed}
          title="Показать настройки кисти"
          className="pointer-events-auto h-9 px-3 rounded-lg bg-white/95 backdrop-blur-sm border border-zinc-200 shadow-sm hover:border-zinc-300 text-xs font-medium text-zinc-800 inline-flex items-center gap-2 cursor-pointer"
        >
          <BrushTypeIcon type={brushType} className="w-3.5 h-3.5 text-zinc-700" />
          <span>{activeOption.label}</span>
          {!isEraser && (
            <span
              className="w-3 h-3 rounded-full border border-zinc-300 shrink-0"
              style={{ backgroundColor: effectiveColor }}
            />
          )}
          <span className="text-zinc-400 font-mono-tabular">{effectiveWidth} px</span>
          {!isEraser && (
            <span className="text-zinc-500 border-l border-zinc-200 pl-2">
              {activeLayerOption.shortLabel}
            </span>
          )}
          <ChevronDown className="w-3.5 h-3.5 text-zinc-500" />
        </button>
      </div>
    );
  }

  return (
    <div className="sticky top-3 z-20 flex justify-center pointer-events-none px-3 h-0 overflow-visible">
      <div
        role="region"
        aria-label="Настройки кисти"
        onPointerDown={(e) => e.stopPropagation()}
        onPointerMove={(e) => e.stopPropagation()}
        className="pointer-events-auto max-w-full bg-white/95 backdrop-blur-sm border border-zinc-200 rounded-xl shadow-[0_4px_20px_rgba(0,0,0,0.08)] px-2.5 py-2 flex flex-wrap items-center gap-x-3 gap-y-2"
      >
        {/* 1. Brush Type Switcher */}
        <div
          role="radiogroup"
          aria-label="Тип кисти"
          className="flex items-center gap-0.5 bg-zinc-100 p-0.5 rounded-lg shrink-0"
        >
          {BRUSH_TYPE_OPTIONS.map((option) => {
            const active = brushType === option.id;
            return (
              <button
                key={option.id}
                type="button"
                role="radio"
                aria-checked={active}
                title={option.description}
                onClick={() => onSelectBrushType(option.id)}
                className={`h-7 px-2.5 rounded-md inline-flex items-center gap-1.5 text-xs font-medium whitespace-nowrap shrink-0 transition-colors focus-visible:outline-2 focus-visible:outline-blue-600 cursor-pointer ${
                  active
                    ? 'bg-white text-zinc-950 shadow-xs'
                    : 'text-zinc-600 hover:text-zinc-900'
                }`}
              >
                <BrushTypeIcon type={option.id} className="w-3.5 h-3.5" />
                <span>{option.label}</span>
              </button>
            );
          })}
        </div>

        <div className="hidden sm:block w-px h-5 bg-zinc-200 shrink-0" aria-hidden="true" />

        {/* 2. Color Picker */}
        <div
          aria-disabled={isEraser}
          className={`flex items-center gap-1.5 shrink-0 transition-opacity ${
            isEraser ? 'opacity-35 pointer-events-none' : ''
          }`}
        >
          {BRUSH_COLOR_SWATCHES.map((swatch) => {
            const selected = effectiveColor.toUpperCase() === swatch.hex.toUpperCase();
            return (
              <button
                key={swatch.hex}
                type="button"
                title={swatch.label}
                aria-label={`Цвет: ${swatch.label}`}
                aria-pressed={selected}
                onClick={() => {
                  setLocalPreview(null);
                  onUpdateBrushConfig({ color: swatch.hex });
                }}
                style={{ backgroundColor: swatch.hex }}
                className={`w-5 h-5 rounded-full transition-transform focus-visible:outline-2 focus-visible:outline-blue-600 cursor-pointer ${
                  selected
                    ? 'ring-2 ring-zinc-900 ring-offset-2 scale-105'
                    : 'border border-black/15 hover:scale-110'
                }`}
              />
            );
          })}

          <label
            title="Свой цвет"
            className="relative w-6 h-6 rounded-full border border-zinc-300 overflow-hidden cursor-pointer flex items-center justify-center ml-0.5 hover:border-zinc-500"
            style={{
              background:
                'conic-gradient(#EF4444, #F59E0B, #10B981, #3B82F6, #8B5CF6, #EC4899, #EF4444)',
            }}
          >
            <input
              type="color"
              aria-label="Выбрать произвольный цвет"
              value={effectiveColor}
              onChange={(e) => scheduleBrushPatch({ color: e.target.value })}
              onBlur={flushPendingBrushPatch}
              className="opacity-0 absolute inset-0 w-full h-full cursor-pointer"
            />
            <span
              className="w-2.5 h-2.5 rounded-full border border-white shadow-xs pointer-events-none"
              style={{ backgroundColor: effectiveColor }}
            />
          </label>
        </div>

        <div className="hidden sm:block w-px h-5 bg-zinc-200 shrink-0" aria-hidden="true" />

        {/* 3. Thickness Slider */}
        <label className="flex items-center gap-2 text-xs text-zinc-600 shrink-0">
          <span className="whitespace-nowrap">Толщина</span>
          <input
            type="range"
            min={1}
            max={60}
            step={1}
            aria-label="Толщина кисти"
            value={effectiveWidth}
            onChange={(e) => scheduleBrushPatch({ width: Number(e.target.value) })}
            onPointerUp={flushPendingBrushPatch}
            onPointerCancel={flushPendingBrushPatch}
            onBlur={flushPendingBrushPatch}
            className="w-20 accent-zinc-900 cursor-pointer"
          />
          <span className="w-10 text-right font-mono-tabular text-zinc-800">
            {effectiveWidth} px
          </span>
        </label>

        <div className="hidden sm:block w-px h-5 bg-zinc-200 shrink-0" aria-hidden="true" />

        {/* 4. Opacity Slider */}
        <label className="flex items-center gap-2 text-xs text-zinc-600 shrink-0">
          <span className="whitespace-nowrap">Прозрачность</span>
          <input
            type="range"
            min={5}
            max={100}
            step={1}
            aria-label="Прозрачность кисти"
            value={Math.round(effectiveOpacity * 100)}
            onChange={(e) =>
              scheduleBrushPatch({
                opacity: Math.min(1, Math.max(0.05, Number(e.target.value) / 100)),
              })
            }
            onPointerUp={flushPendingBrushPatch}
            onPointerCancel={flushPendingBrushPatch}
            onBlur={flushPendingBrushPatch}
            className="w-20 accent-zinc-900 cursor-pointer"
          />
          <span className="w-9 text-right font-mono-tabular text-zinc-800">
            {Math.round(effectiveOpacity * 100)}%
          </span>
        </label>

        <div className="hidden sm:block w-px h-5 bg-zinc-200 shrink-0" aria-hidden="true" />

        {/* 5. Target Layer Selector for New Strokes */}
        <BrushLayerSelector
          layer={activeLayer}
          disabled={isEraser}
          onSelectLayer={handleSelectLayer}
        />

        <button
          type="button"
          onClick={onToggleCollapsed}
          title="Свернуть панель кисти"
          aria-label="Свернуть панель кисти"
          className="h-7 w-7 rounded-md text-zinc-400 hover:text-zinc-800 hover:bg-zinc-100 inline-flex items-center justify-center shrink-0 cursor-pointer"
        >
          <ChevronUp className="w-3.5 h-3.5" />
        </button>
      </div>
    </div>
  );
});

BrushControlsBar.displayName = 'BrushControlsBar';

