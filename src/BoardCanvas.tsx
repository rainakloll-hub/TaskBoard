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
import {
  applyStrokeTransformToContext,
  BoardStrokeLiveTransformLayer,
  BoardStrokeSelectionOverlay,
  BrushType,
  getStrokeMetrics,
  hitTestStrokesAtPoint,
  invalidateStrokeMetrics,
  isPointInsideStrokeBox,
  StrokeItem,
  StrokePoint,
  StrokeTransform,
  useBoardStrokeInteraction,
} from './BoardStrokeObjects';

export type { BrushType, StrokeItem, StrokePoint, StrokeTransform };

/* ───────────────────────── Brush & Stroke Settings ───────────────────────── */

export interface BrushConfig {
  color: string;
  width: number;
  opacity: number;
}

export type BrushSettingsByType = Record<BrushType, BrushConfig>;

export const DEFAULT_BRUSH_SETTINGS: BrushSettingsByType = {
  pen: { color: '#18181B', width: 3, opacity: 1 },
  marker: { color: '#18181B', width: 7, opacity: 0.85 },
  highlighter: { color: '#FACC15', width: 24, opacity: 0.38 },
  eraser: { color: '#18181B', width: 24, opacity: 1 },
};

export const BRUSH_COLOR_SWATCHES: Array<{ hex: string; label: string }> = [
  { hex: '#18181B', label: 'Чёрный' },
  { hex: '#2563EB', label: 'Синий' },
  { hex: '#DC2626', label: 'Красный' },
  { hex: '#16A34A', label: 'Зелёный' },
  { hex: '#EA580C', label: 'Оранжевый' },
  { hex: '#7C3AED', label: 'Фиолетовый' },
  { hex: '#FACC15', label: 'Жёлтый' },
  { hex: '#EC4899', label: 'Розовый' },
];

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
    description: 'Полупрозрачное выделение поверх фона, не перекрывающее штрихи',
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

const renderStrokeToLayers = (
  inkCtx: CanvasRenderingContext2D | null,
  highlightCtx: CanvasRenderingContext2D | null,
  stroke: StrokeItem
) => {
  if (!stroke.points || stroke.points.length === 0) return;

  const tool: BrushType = stroke.tool ?? 'pen';
  const width = Math.max(1, stroke.width || 3);
  const opacity =
    typeof stroke.opacity === 'number' && Number.isFinite(stroke.opacity)
      ? Math.min(1, Math.max(0.02, stroke.opacity))
      : tool === 'highlighter'
      ? 0.38
      : 1;
  const metrics = tool !== 'eraser' ? getStrokeMetrics(stroke) : null;

  if (tool === 'pen') {
    if (!inkCtx || !metrics) return;
    inkCtx.save();
    applyStrokeTransformToContext(inkCtx, metrics);
    inkCtx.lineCap = 'round';
    inkCtx.lineJoin = 'round';
    inkCtx.lineWidth = width;
    inkCtx.globalCompositeOperation = 'source-over';
    inkCtx.globalAlpha = opacity;
    inkCtx.strokeStyle = stroke.color;
    inkCtx.fillStyle = stroke.color;
    drawSmoothPath(inkCtx, stroke.points, width);
    inkCtx.restore();
  } else if (tool === 'marker') {
    if (!inkCtx || !metrics) return;
    inkCtx.save();
    applyStrokeTransformToContext(inkCtx, metrics);
    inkCtx.lineCap = 'round';
    inkCtx.lineJoin = 'round';
    inkCtx.lineWidth = width;
    inkCtx.globalCompositeOperation = 'source-over';

    // Pass 1: soft felt/graphite core (scale shadowBlur with object scale)
    inkCtx.globalAlpha = opacity * 0.34;
    inkCtx.strokeStyle = stroke.color;
    inkCtx.fillStyle = stroke.color;
    inkCtx.shadowColor = stroke.color;
    inkCtx.shadowBlur = Math.max(0.5, width * metrics.sWidth * 0.14);
    drawSmoothPath(inkCtx, stroke.points, width);

    // Pass 2: deterministic paper-tooth textured stroke
    inkCtx.shadowBlur = 0;
    const pattern = getMarkerPattern(inkCtx, stroke.color);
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
    inkCtx.globalAlpha = opacity * 0.86;
    inkCtx.strokeStyle = pattern ?? stroke.color;
    inkCtx.fillStyle = pattern ?? stroke.color;
    drawSmoothPath(inkCtx, stroke.points, width);
    inkCtx.restore();
  } else if (tool === 'highlighter') {
    // Rendered on dedicated multiply-blended highlight canvas so text & ink stay crisp and legible
    if (!highlightCtx || !metrics) return;
    highlightCtx.save();
    applyStrokeTransformToContext(highlightCtx, metrics);
    highlightCtx.lineCap = 'round';
    highlightCtx.lineJoin = 'round';
    highlightCtx.lineWidth = width;
    highlightCtx.globalCompositeOperation = 'source-over';
    highlightCtx.globalAlpha = opacity;
    highlightCtx.strokeStyle = stroke.color;
    highlightCtx.fillStyle = stroke.color;
    drawSmoothPath(highlightCtx, stroke.points, width);
    highlightCtx.restore();
  } else {
    // Legacy or live eraser clears both ink and highlighter layers
    const eraseOn = (ctx: CanvasRenderingContext2D | null) => {
      if (!ctx) return;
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
    };
    eraseOn(inkCtx);
    eraseOn(highlightCtx);
  }
};

/* ───────────────────────── Individual DPR Canvas Tile ───────────────────────── */

interface TileCanvasPair {
  ink: HTMLCanvasElement | null;
  highlight: HTMLCanvasElement | null;
}

interface CanvasTileProps {
  tileIndex: number;
  tileTop: number;
  tileHeight: number;
  sheetWidth: number;
  dpr: number;
  strokes: StrokeItem[];
  hiddenStrokeId?: string | null;
  registerTile: (
    tileIndex: number,
    layer: 'ink' | 'highlight',
    canvas: HTMLCanvasElement | null
  ) => void;
}

const CanvasTile: React.FC<CanvasTileProps> = React.memo(
  ({
    tileIndex,
    tileTop,
    tileHeight,
    sheetWidth,
    dpr,
    strokes,
    hiddenStrokeId = null,
    registerTile,
  }) => {
    const inkCanvasRef = useRef<HTMLCanvasElement | null>(null);
    const highlightCanvasRef = useRef<HTMLCanvasElement | null>(null);

    const setInkCanvasRef = useCallback(
      (node: HTMLCanvasElement | null) => {
        inkCanvasRef.current = node;
        registerTile(tileIndex, 'ink', node);
      },
      [registerTile, tileIndex]
    );

    const setHighlightCanvasRef = useCallback(
      (node: HTMLCanvasElement | null) => {
        highlightCanvasRef.current = node;
        registerTile(tileIndex, 'highlight', node);
      },
      [registerTile, tileIndex]
    );

    useLayoutEffect(() => {
      const inkCanvas = inkCanvasRef.current;
      const highlightCanvas = highlightCanvasRef.current;
      if (!inkCanvas || !highlightCanvas || sheetWidth <= 0 || tileHeight <= 0) return;

      const backingWidth = Math.max(1, Math.round(sheetWidth * dpr));
      const backingHeight = Math.max(1, Math.round(tileHeight * dpr));

      for (const canvas of [inkCanvas, highlightCanvas]) {
        if (canvas.width !== backingWidth) {
          canvas.width = backingWidth;
        }
        if (canvas.height !== backingHeight) {
          canvas.height = backingHeight;
        }
      }

      const inkCtx = inkCanvas.getContext('2d');
      const highlightCtx = highlightCanvas.getContext('2d');
      if (!inkCtx || !highlightCtx) return;

      for (const ctx of [inkCtx, highlightCtx]) {
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, sheetWidth, tileHeight);
        ctx.translate(0, -tileTop);
      }

      const tileBottom = tileTop + tileHeight;
      for (let i = 0; i < strokes.length; i += 1) {
        const stroke = strokes[i];
        if (hiddenStrokeId && stroke.id === hiddenStrokeId) continue;
        const bounds = getStrokeYBounds(stroke);
        if (bounds.maxY < tileTop || bounds.minY > tileBottom) continue;
        renderStrokeToLayers(inkCtx, highlightCtx, stroke);
      }
    }, [dpr, hiddenStrokeId, sheetWidth, strokes, tileHeight, tileTop]);

    const baseStyle: React.CSSProperties = {
      position: 'absolute',
      top: `${tileTop}px`,
      left: 0,
      width: `${sheetWidth}px`,
      height: `${tileHeight}px`,
      pointerEvents: 'none',
      display: 'block',
    };

    return (
      <>
        <canvas
          ref={setInkCanvasRef}
          style={{
            ...baseStyle,
            zIndex: 5,
          }}
        />
        <canvas
          ref={setHighlightCanvasRef}
          style={{
            ...baseStyle,
            zIndex: 6,
            mixBlendMode: 'multiply',
          }}
        />
      </>
    );
  }
);

CanvasTile.displayName = 'CanvasTile';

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
  editingTextId: string | null;
  activeTool: 'cursor' | 'brush' | 'text';
  brushType: BrushType;
  brushConfig: BrushConfig;
  scrollContainerRef: React.RefObject<HTMLDivElement | null>;
  onCommitStroke: (stroke: StrokeItem) => void;
  onEraseStrokes: (eraserPoints: StrokePoint[], eraserWidth: number) => void;
  onSelectStroke: (strokeId: string | null) => void;
  onCommitStrokeTransform: (strokeId: string, nextTransform: StrokeTransform) => void;
  onDeleteStroke: (strokeId: string) => void;
  onMoveStrokeLayer: (strokeId: string, direction: 'forward' | 'backward') => void;
  onSelectImage: (imageId: string | null) => void;
  onCommitImageTransform: (imageId: string, nextTransform: ImageTransform) => void;
  onDeleteImage: (imageId: string) => void;
  onMoveImageLayer: (imageId: string, direction: 'forward' | 'backward') => void;
  onCreateTextAtPoint: (point: { x: number; y: number }, sheetWidth: number) => void;
  onSelectText: (textId: string | null) => void;
  onStartEditText: (textId: string | null) => void;
  onTextDraftChange: (textId: string, draftContent: string) => void;
  onCommitTextContent: (textId: string, nextContent: string, exitEditing: boolean) => void;
  onCommitTextTransform: (
    textId: string,
    nextGeom: { x: number; y: number; width: number }
  ) => void;
  onDeleteText: (textId: string) => void;
  onRequestExpandSheet?: (minHeight: number) => void;
}

export const BoardCanvas: React.FC<BoardCanvasProps> = ({
  boardId,
  sheetHeight,
  strokes,
  images,
  texts,
  selectedStrokeId,
  selectedImageId,
  selectedTextId,
  editingTextId,
  activeTool,
  brushType,
  brushConfig,
  scrollContainerRef,
  onCommitStroke,
  onEraseStrokes,
  onSelectStroke,
  onCommitStrokeTransform,
  onDeleteStroke,
  onMoveStrokeLayer,
  onSelectImage,
  onCommitImageTransform,
  onDeleteImage,
  onMoveImageLayer,
  onCreateTextAtPoint,
  onSelectText,
  onStartEditText,
  onTextDraftChange,
  onCommitTextContent,
  onCommitTextTransform,
  onDeleteText,
  onRequestExpandSheet,
}) => {
  const surfaceRef = useRef<HTMLDivElement | null>(null);
  const cursorRingRef = useRef<HTMLDivElement | null>(null);
  const tileCanvasesRef = useRef<Map<number, TileCanvasPair>>(new Map());
  const snapshotsRef = useRef<
    Map<number, { ink?: HTMLCanvasElement; highlight?: HTMLCanvasElement }>
  >(new Map());
  const activeStrokeRef = useRef<StrokeItem | null>(null);
  const activePointerIdRef = useRef<number | null>(null);
  const rafPendingRef = useRef<boolean>(false);

  const [sheetWidth, setSheetWidth] = useState<number>(1100);
  const [selectedTextHeight, setSelectedTextHeight] = useState<number>(44);
  const [hoveredStrokeId, setHoveredStrokeId] = useState<string | null>(null);
  const hoveredStrokeIdRef = useRef<string | null>(null);
  hoveredStrokeIdRef.current = hoveredStrokeId;
  const [viewportMetrics, setViewportMetrics] = useState<{
    scrollTop: number;
    clientHeight: number;
  }>({ scrollTop: 0, clientHeight: 1200 });
  const [dpr, setDpr] = useState<number>(() =>
    typeof window !== 'undefined' ? Math.max(1, window.devicePixelRatio || 1) : 1
  );

  // Sync devicePixelRatio changes (e.g. moving window across monitors or browser zoom)
  useEffect(() => {
    const updateDpr = () => {
      setDpr(Math.max(1, window.devicePixelRatio || 1));
    };
    window.addEventListener('resize', updateDpr);
    return () => window.removeEventListener('resize', updateDpr);
  }, []);

  // Track exact CSS width of the sheet and viewport scroll window
  useEffect(() => {
    const surface = surfaceRef.current;
    const scroller = scrollContainerRef.current;
    if (!surface) return;

    const measure = () => {
      setSheetWidth(surface.clientWidth);
      if (scroller) {
        setViewportMetrics({
          scrollTop: scroller.scrollTop,
          clientHeight: scroller.clientHeight,
        });
      }
    };

    measure();

    const resizeObserver = new ResizeObserver(measure);
    resizeObserver.observe(surface);
    if (scroller) resizeObserver.observe(scroller);

    const handleScroll = () => {
      if (!scroller) return;
      setViewportMetrics({
        scrollTop: scroller.scrollTop,
        clientHeight: scroller.clientHeight,
      });
    };

    scroller?.addEventListener('scroll', handleScroll, { passive: true });
    return () => {
      resizeObserver.disconnect();
      scroller?.removeEventListener('scroll', handleScroll);
    };
  }, [scrollContainerRef, boardId]);

  const registerTile = useCallback(
    (tileIndex: number, layer: 'ink' | 'highlight', canvas: HTMLCanvasElement | null) => {
      const existing = tileCanvasesRef.current.get(tileIndex) ?? {
        ink: null,
        highlight: null,
      };
      existing[layer] = canvas;
      if (!existing.ink && !existing.highlight) {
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
    const touchesInk = tool === 'pen' || tool === 'marker' || tool === 'eraser';
    const touchesHighlight = tool === 'highlighter' || tool === 'eraser';

    const bounds = getStrokeYBounds(active);
    const startTile = Math.max(0, Math.floor(bounds.minY / TILE_HEIGHT));
    const endTile = Math.max(startTile, Math.floor(bounds.maxY / TILE_HEIGHT));

    const restoreAndPrepare = (
      tileIdx: number,
      layer: 'ink' | 'highlight',
      tileCanvas: HTMLCanvasElement | null
    ): CanvasRenderingContext2D | null => {
      if (!tileCanvas) return null;
      let pairSnap = snapshotsRef.current.get(tileIdx);
      if (!pairSnap) {
        pairSnap = {};
        snapshotsRef.current.set(tileIdx, pairSnap);
      }
      let snap = pairSnap[layer];
      if (!snap) {
        snap = document.createElement('canvas');
        snap.width = tileCanvas.width;
        snap.height = tileCanvas.height;
        const snapCtx = snap.getContext('2d');
        if (snapCtx) {
          snapCtx.drawImage(tileCanvas, 0, 0);
        }
        pairSnap[layer] = snap;
      }

      const ctx = tileCanvas.getContext('2d');
      if (!ctx) return null;
      const tileTop = tileIdx * TILE_HEIGHT;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, tileCanvas.width, tileCanvas.height);
      ctx.drawImage(snap, 0, 0);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.translate(0, -tileTop);
      return ctx;
    };

    for (let tileIdx = startTile; tileIdx <= endTile; tileIdx += 1) {
      const pair = tileCanvasesRef.current.get(tileIdx);
      if (!pair) continue;

      const inkCtx = touchesInk ? restoreAndPrepare(tileIdx, 'ink', pair.ink) : null;
      const highlightCtx = touchesHighlight
        ? restoreAndPrepare(tileIdx, 'highlight', pair.highlight)
        : null;

      renderStrokeToLayers(inkCtx, highlightCtx, active);
    }
  }, [dpr]);

  const scheduleLiveDraw = useCallback(() => {
    if (rafPendingRef.current) return;
    rafPendingRef.current = true;
    window.requestAnimationFrame(drawLiveStrokeOnTouchedTiles);
  }, [drawLiveStrokeOnTouchedTiles]);

  const updateCursorIndicator = (clientX: number, clientY: number, visible: boolean) => {
    const ring = cursorRingRef.current;
    const surface = surfaceRef.current;
    if (!ring || !surface) return;

    if (!visible || activeTool !== 'brush') {
      ring.style.opacity = '0';
      return;
    }

    const rect = surface.getBoundingClientRect();
    const x = clientX - rect.left;
    const y = clientY - rect.top;
    const diameter = Math.max(4, brushConfig.width);

    ring.style.width = `${diameter}px`;
    ring.style.height = `${diameter}px`;
    ring.style.transform = `translate3d(${x - diameter / 2}px, ${y - diameter / 2}px, 0)`;
    ring.style.opacity = '1';
  };

  const restoreAllTileSnapshots = useCallback(() => {
    for (const [tileIdx, pairSnap] of snapshotsRef.current.entries()) {
      const pair = tileCanvasesRef.current.get(tileIdx);
      if (!pair) continue;
      if (pairSnap.ink && pair.ink) {
        const ctx = pair.ink.getContext('2d');
        if (ctx) {
          ctx.setTransform(1, 0, 0, 1, 0, 0);
          ctx.clearRect(0, 0, pair.ink.width, pair.ink.height);
          ctx.drawImage(pairSnap.ink, 0, 0);
        }
      }
      if (pairSnap.highlight && pair.highlight) {
        const ctx = pair.highlight.getContext('2d');
        if (ctx) {
          ctx.setTransform(1, 0, 0, 1, 0, 0);
          ctx.clearRect(0, 0, pair.highlight.width, pair.highlight.height);
          ctx.drawImage(pairSnap.highlight, 0, 0);
        }
      }
    }
    snapshotsRef.current.clear();
  }, []);

  const toSheetPoint = (clientX: number, clientY: number): StrokePoint => {
    const rect = surfaceRef.current!.getBoundingClientRect();
    return {
      x: roundCoord(clientX - rect.left),
      y: roundCoord(Math.max(0, Math.min(sheetHeight, clientY - rect.top))),
    };
  };

  const toRawBoardPoint = (clientX: number, clientY: number): StrokePoint => {
    const rect = surfaceRef.current!.getBoundingClientRect();
    return {
      x: clientX - rect.left,
      y: clientY - rect.top,
    };
  };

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

  const updateHoveredStrokeSync = useCallback((nextId: string | null) => {
    if (hoveredStrokeIdRef.current !== nextId) {
      hoveredStrokeIdRef.current = nextId;
      setHoveredStrokeId(nextId);
    }
  }, []);

  const handleImagePointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>, image: ImageItem) => {
      if (
        activeTool === 'cursor' &&
        surfaceRef.current &&
        (e.pointerType !== 'mouse' || e.button === 0)
      ) {
        const pt = toRawBoardPoint(e.clientX, e.clientY);
        const hitStroke = hitTestStrokesAtPoint(strokes, pt.x, pt.y);
        if (hitStroke) {
          startDragStroke(e, hitStroke);
          return;
        }
      }
      startDrag(e, image);
    },
    [activeTool, startDrag, startDragStroke, strokes]
  );

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (activeTool === 'cursor') {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      if (surfaceRef.current) {
        const pt = toRawBoardPoint(e.clientX, e.clientY);
        const hitStroke = hitTestStrokesAtPoint(strokes, pt.x, pt.y);
        if (hitStroke) {
          startDragStroke(e, hitStroke);
          return;
        }
        if (selectedStroke && isPointInsideStrokeBox(selectedStroke, pt.x, pt.y)) {
          startDragStroke(e, selectedStroke);
          return;
        }
      }
      onSelectStroke(null);
      onSelectImage(null);
      onSelectText(null);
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
    activeStrokeRef.current = {
      id: `stk_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
      points: [firstPt],
      color: brushConfig.color,
      width: brushConfig.width,
      tool: brushType,
      opacity: brushConfig.opacity,
    };

    updateCursorIndicator(e.clientX, e.clientY, e.pointerType === 'mouse');
    drawLiveStrokeOnTouchedTiles();
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (activeTool === 'cursor') {
      if (!isInteractingStroke && e.buttons === 0 && surfaceRef.current) {
        const target = e.target as HTMLElement | null;
        if (target?.closest('[data-board-text-id], button, [role="toolbar"]')) {
          updateHoveredStrokeSync(null);
        } else {
          const pt = toRawBoardPoint(e.clientX, e.clientY);
          const hit = hitTestStrokesAtPoint(strokes, pt.x, pt.y);
          updateHoveredStrokeSync(hit ? hit.id : null);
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
  const strokeHoverCursor: 'move' | 'pointer' | null =
    activeTool === 'cursor' && hoveredStrokeId !== null
      ? hoveredStrokeId === selectedStrokeId
        ? 'move'
        : 'pointer'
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
      {/* Images layer beneath text & strokes so users can annotate on top of images */}
      <BoardImagesUnderlay
        images={resolvedImages}
        selectedImageId={activeTool === 'cursor' ? selectedImageId : null}
        interactive={activeTool === 'cursor'}
        strokeHoverCursor={strokeHoverCursor}
        onImagePointerDown={handleImagePointerDown}
      />

      {/* Text blocks layer beneath multiply-blended highlighter so highlights tint cleanly over crisp text */}
      <BoardTextsLayer
        texts={resolvedTexts}
        selectedTextId={activeTool !== 'brush' ? selectedTextId : null}
        editingTextId={activeTool !== 'brush' ? editingTextId : null}
        interactive={activeTool !== 'brush'}
        onTextPointerDown={startDragText}
        onTextDoubleClick={handleTextDoubleClick}
        onTextDraftChange={onTextDraftChange}
        onCommitContent={onCommitTextContent}
        onMeasureSelectedHeight={setSelectedTextHeight}
        onRequestExpandSheet={onRequestExpandSheet}
      />

      {visibleTiles.map((tile) => (
        <CanvasTile
          key={tile.index}
          tileIndex={tile.index}
          tileTop={tile.top}
          tileHeight={tile.height}
          sheetWidth={sheetWidth}
          dpr={dpr}
          strokes={strokes}
          hiddenStrokeId={activeTransformStrokeId}
          registerTile={registerTile}
        />
      ))}

      {/* Isolated O(1) live canvas layer for actively dragged/resized/rotated stroke */}
      {activeTransformStroke && (
        <BoardStrokeLiveTransformLayer
          stroke={activeTransformStroke}
          sheetWidth={sheetWidth}
          sheetHeight={sheetHeight}
          scrollTop={viewportMetrics.scrollTop}
          clientHeight={viewportMetrics.clientHeight}
          dpr={dpr}
          renderStroke={renderStrokeToLayers}
        />
      )}

      {/* Active stroke selection outline, corner resize/rotate handles & floating layer/delete toolbar */}
      {activeTool === 'cursor' && selectedStroke && (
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
          onMoveLayer={onMoveStrokeLayer}
          onDelete={onDeleteStroke}
        />
      )}

      {/* Active image selection outline, corner resize/rotate handles & floating layer/delete toolbar */}
      {activeTool === 'cursor' && selectedImage && (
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
          onDelete={onDeleteImage}
        />
      )}

      {/* Active text selection outline, side width-resize handles & quick edit/delete actions */}
      {activeTool !== 'brush' && selectedText && (
        <BoardTextSelectionOverlay
          item={selectedText}
          measuredHeight={selectedTextHeight}
          isEditing={editingTextId === selectedText.id}
          isResizingWidth={isResizingWidth}
          sheetWidth={sheetWidth}
          onStartResizeWidth={startResizeTextWidth}
          onToggleEdit={handleToggleEditText}
          onDelete={onDeleteText}
        />
      )}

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
};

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

export const BrushControlsBar: React.FC<BrushControlsBarProps> = ({
  brushType,
  brushConfig,
  collapsed,
  onToggleCollapsed,
  onSelectBrushType,
  onUpdateBrushConfig,
}) => {
  const isEraser = brushType === 'eraser';
  const activeOption = BRUSH_TYPE_OPTIONS.find((item) => item.id === brushType)!;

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
              style={{ backgroundColor: brushConfig.color }}
            />
          )}
          <span className="text-zinc-400 font-mono-tabular">{brushConfig.width} px</span>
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
            const selected = brushConfig.color.toUpperCase() === swatch.hex.toUpperCase();
            return (
              <button
                key={swatch.hex}
                type="button"
                title={swatch.label}
                aria-label={`Цвет: ${swatch.label}`}
                aria-pressed={selected}
                onClick={() => onUpdateBrushConfig({ color: swatch.hex })}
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
              value={brushConfig.color}
              onChange={(e) => onUpdateBrushConfig({ color: e.target.value })}
              className="opacity-0 absolute inset-0 w-full h-full cursor-pointer"
            />
            <span
              className="w-2.5 h-2.5 rounded-full border border-white shadow-xs pointer-events-none"
              style={{ backgroundColor: brushConfig.color }}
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
            value={brushConfig.width}
            onChange={(e) => onUpdateBrushConfig({ width: Number(e.target.value) })}
            className="w-20 accent-zinc-900 cursor-pointer"
          />
          <span className="w-10 text-right font-mono-tabular text-zinc-800">
            {brushConfig.width} px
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
            value={Math.round(brushConfig.opacity * 100)}
            onChange={(e) =>
              onUpdateBrushConfig({ opacity: Math.min(1, Math.max(0.05, Number(e.target.value) / 100)) })
            }
            className="w-20 accent-zinc-900 cursor-pointer"
          />
          <span className="w-9 text-right font-mono-tabular text-zinc-800">
            {Math.round(brushConfig.opacity * 100)}%
          </span>
        </label>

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
};
