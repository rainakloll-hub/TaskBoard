import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { RotateCw } from 'lucide-react';
import {
  computeDraggedTransform,
  computeResizedTransform,
  computeRotatedAngle,
  formatRotationDeg,
  getCornerResizeCursorClass,
  getRotatedImageBounds,
  getRotateHandleWorldPoint,
  ImageTransform,
  MIN_STROKE_BOX_SIZE,
  normalizeRotationDeg,
  pickRotateHandleSide,
  ResizeCorner,
  RotatedBounds,
  RotateHandleSide,
  roundCoord,
} from './imageTransformGeometry';
import {
  getStrokeLayerLiveZIndex,
  HIT_TEST_LAYER_ORDER,
  resolveStrokeLayer,
  resolveStrokeOpacity,
  StrokeFloatingToolbar,
  StrokeLayer,
  StrokeStylePatch,
} from './StrokeStyleControls';

export type { StrokeLayer, StrokeStylePatch };
export { resolveStrokeLayer, resolveStrokeOpacity };

/* ───────────────────────── Stroke Object Types ───────────────────────── */

export type BrushType = 'pen' | 'marker' | 'highlighter' | 'eraser';

export interface StrokePoint {
  x: number;
  y: number;
}

export type StrokeTransform = ImageTransform;

export interface StrokeItem {
  id: string;
  points: StrokePoint[];
  color: string;
  width: number;
  tool?: BrushType;
  opacity?: number;
  layer?: StrokeLayer;
  transform?: StrokeTransform;
  groupId?: string;
}

export interface StrokeBaseBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface CachedStrokeMetrics {
  baseBox: StrokeBaseBox;
  transform: StrokeTransform;
  isIdentity: boolean;
  worldBounds: RotatedBounds;
  sx: number;
  sy: number;
  sWidth: number;
  cos: number;
  sin: number;
  baseCenterX: number;
  baseCenterY: number;
}

const DEG_TO_RAD = Math.PI / 180;

const createStrokeFragmentId = (): string =>
  `stk_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;

export const isSelectableStroke = (stroke: StrokeItem): boolean =>
  (stroke.tool ?? 'pen') !== 'eraser' && stroke.points.length > 0;

/* ───────────────────────── Cached Stroke Geometry & World Transform ───────────────────────── */

const strokeMetricsCache = new WeakMap<StrokeItem, CachedStrokeMetrics>();

export const invalidateStrokeMetrics = (stroke: StrokeItem): void => {
  strokeMetricsCache.delete(stroke);
};

export const getStrokeBaseBox = (
  points: StrokePoint[],
  strokeWidth: number
): StrokeBaseBox => {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;

  for (let i = 0; i < points.length; i += 1) {
    const pt = points[i];
    if (pt.x < minX) minX = pt.x;
    if (pt.x > maxX) maxX = pt.x;
    if (pt.y < minY) minY = pt.y;
    if (pt.y > maxY) maxY = pt.y;
  }

  if (!Number.isFinite(minX) || !Number.isFinite(minY)) {
    return { x: 0, y: 0, width: MIN_STROKE_BOX_SIZE, height: MIN_STROKE_BOX_SIZE };
  }

  const pad = Math.max(4, (strokeWidth || 3) / 2 + 2);
  const visMinX = minX - pad;
  const visMaxX = maxX + pad;
  const visMinY = minY - pad;
  const visMaxY = maxY + pad;

  const cx = (visMinX + visMaxX) / 2;
  const cy = (visMinY + visMaxY) / 2;

  const width = roundCoord(Math.max(MIN_STROKE_BOX_SIZE, visMaxX - visMinX));
  const height = roundCoord(Math.max(MIN_STROKE_BOX_SIZE, visMaxY - visMinY));
  const x = roundCoord(cx - width / 2);
  const y = roundCoord(cy - height / 2);

  return { x, y, width, height };
};

export const getStrokeMetrics = (stroke: StrokeItem): CachedStrokeMetrics => {
  const cached = strokeMetricsCache.get(stroke);
  if (cached) return cached;

  const baseBox = getStrokeBaseBox(stroke.points, stroke.width);
  const rawTransform = stroke.transform;
  const rotation = rawTransform ? normalizeRotationDeg(rawTransform.rotation) : 0;

  const transform: StrokeTransform = rawTransform
    ? {
        x: rawTransform.x,
        y: rawTransform.y,
        width: Math.max(MIN_STROKE_BOX_SIZE, rawTransform.width),
        height: Math.max(MIN_STROKE_BOX_SIZE, rawTransform.height),
        rotation,
      }
    : {
        x: baseBox.x,
        y: baseBox.y,
        width: baseBox.width,
        height: baseBox.height,
        rotation: 0,
      };

  const isIdentity =
    !rawTransform ||
    (transform.x === baseBox.x &&
      transform.y === baseBox.y &&
      transform.width === baseBox.width &&
      transform.height === baseBox.height &&
      rotation === 0);

  const sx = baseBox.width > 0 ? transform.width / baseBox.width : 1;
  const sy = baseBox.height > 0 ? transform.height / baseBox.height : 1;
  const sWidth = Math.sqrt(Math.max(0.01, sx * sy));

  const rad = rotation * DEG_TO_RAD;
  const cos = rotation === 0 ? 1 : Math.cos(rad);
  const sin = rotation === 0 ? 0 : Math.sin(rad);

  const worldBounds = getRotatedImageBounds(transform);

  const metrics: CachedStrokeMetrics = {
    baseBox,
    transform,
    isIdentity,
    worldBounds,
    sx,
    sy,
    sWidth,
    cos,
    sin,
    baseCenterX: baseBox.x + baseBox.width / 2,
    baseCenterY: baseBox.y + baseBox.height / 2,
  };

  strokeMetricsCache.set(stroke, metrics);
  return metrics;
};

export const applyStrokeTransformToContext = (
  ctx: CanvasRenderingContext2D,
  metrics: CachedStrokeMetrics
): void => {
  if (metrics.isIdentity) return;
  ctx.translate(metrics.worldBounds.centerX, metrics.worldBounds.centerY);
  if (metrics.transform.rotation !== 0) {
    ctx.rotate(metrics.transform.rotation * DEG_TO_RAD);
  }
  ctx.scale(metrics.sx, metrics.sy);
  ctx.translate(-metrics.baseCenterX, -metrics.baseCenterY);
};

/* ───────────────────────── Fast Hit-Testing in World Coordinates ───────────────────────── */

const pointToSegmentDistanceSq = (
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number
): number => {
  const abx = bx - ax;
  const aby = by - ay;
  const lenSq = abx * abx + aby * aby;
  if (lenSq <= 1e-8) {
    const dx = px - ax;
    const dy = py - ay;
    return dx * dx + dy * dy;
  }
  let t = ((px - ax) * abx + (py - ay) * aby) / lenSq;
  if (t < 0) t = 0;
  else if (t > 1) t = 1;
  const projX = ax + t * abx;
  const projY = ay + t * aby;
  const dx = px - projX;
  const dy = py - projY;
  return dx * dx + dy * dy;
};

export const strokePointToWorldX = (m: CachedStrokeMetrics, px: number, py: number): number => {
  if (m.isIdentity) return px;
  const lx = (px - m.baseCenterX) * m.sx;
  const ly = (py - m.baseCenterY) * m.sy;
  return m.worldBounds.centerX + lx * m.cos - ly * m.sin;
};

export const strokePointToWorldY = (m: CachedStrokeMetrics, px: number, py: number): number => {
  if (m.isIdentity) return py;
  const lx = (px - m.baseCenterX) * m.sx;
  const ly = (py - m.baseCenterY) * m.sy;
  return m.worldBounds.centerY + lx * m.sin + ly * m.cos;
};

const toWorldX = strokePointToWorldX;
const toWorldY = strokePointToWorldY;

export const hitTestSingleStroke = (
  stroke: StrokeItem,
  boardX: number,
  boardY: number,
  extraTolerancePx = 7
): boolean => {
  if (!isSelectableStroke(stroke)) return false;

  const m = getStrokeMetrics(stroke);
  const worldHalfWidth = (Math.max(1, stroke.width || 3) * m.sWidth) / 2;
  const hitRadius = Math.max(8, worldHalfWidth + extraTolerancePx);

  if (
    boardX < m.worldBounds.minX - hitRadius ||
    boardX > m.worldBounds.maxX + hitRadius ||
    boardY < m.worldBounds.minY - hitRadius ||
    boardY > m.worldBounds.maxY + hitRadius
  ) {
    return false;
  }

  const hitRadiusSq = hitRadius * hitRadius;
  const pts = stroke.points;
  const len = pts.length;

  let prevX = toWorldX(m, pts[0].x, pts[0].y);
  let prevY = toWorldY(m, pts[0].x, pts[0].y);

  if (len === 1) {
    const dx = boardX - prevX;
    const dy = boardY - prevY;
    return dx * dx + dy * dy <= hitRadiusSq;
  }

  for (let i = 1; i < len; i += 1) {
    const currX = toWorldX(m, pts[i].x, pts[i].y);
    const currY = toWorldY(m, pts[i].x, pts[i].y);
    if (pointToSegmentDistanceSq(boardX, boardY, prevX, prevY, currX, currY) <= hitRadiusSq) {
      return true;
    }
    prevX = currX;
    prevY = currY;
  }

  return false;
};

export const hitTestStrokesAtPoint = (
  strokes: StrokeItem[],
  boardX: number,
  boardY: number,
  allowedLayers?: ReadonlySet<StrokeLayer>
): StrokeItem | null => {
  for (let l = 0; l < HIT_TEST_LAYER_ORDER.length; l += 1) {
    const layer = HIT_TEST_LAYER_ORDER[l];
    if (allowedLayers && !allowedLayers.has(layer)) continue;
    for (let i = strokes.length - 1; i >= 0; i -= 1) {
      const stroke = strokes[i];
      if (resolveStrokeLayer(stroke) !== layer) continue;
      if (hitTestSingleStroke(stroke, boardX, boardY)) {
        return stroke;
      }
    }
  }
  return null;
};

export const isPointInsideStrokeBox = (
  stroke: StrokeItem,
  boardX: number,
  boardY: number
): boolean => {
  if (!isSelectableStroke(stroke)) return false;
  const m = getStrokeMetrics(stroke);
  const dx = boardX - m.worldBounds.centerX;
  const dy = boardY - m.worldBounds.centerY;
  const localX = dx * m.cos + dy * m.sin;
  const localY = -dx * m.sin + dy * m.cos;
  return (
    Math.abs(localX) <= m.transform.width / 2 &&
    Math.abs(localY) <= m.transform.height / 2
  );
};

/* ───────────────────────── Vector Eraser Stroke Splitter ───────────────────────── */

const computeChainLength = (pts: StrokePoint[]): number => {
  let total = 0;
  for (let i = 1; i < pts.length; i += 1) {
    total += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
  }
  return total;
};

export const eraseStrokesByPath = (
  strokes: StrokeItem[],
  eraserPoints: StrokePoint[],
  eraserWidth: number
): { strokes: StrokeItem[]; changed: boolean } => {
  if (eraserPoints.length === 0 || strokes.length === 0) {
    return { strokes, changed: false };
  }

  const eraserRadius = Math.max(1, eraserWidth) / 2;
  let eMinX = Infinity;
  let eMaxX = -Infinity;
  let eMinY = Infinity;
  let eMaxY = -Infinity;

  for (let i = 0; i < eraserPoints.length; i += 1) {
    const p = eraserPoints[i];
    if (p.x < eMinX) eMinX = p.x;
    if (p.x > eMaxX) eMaxX = p.x;
    if (p.y < eMinY) eMinY = p.y;
    if (p.y > eMaxY) eMaxY = p.y;
  }

  const distSqToEraser = (wx: number, wy: number): number => {
    if (eraserPoints.length === 1) {
      const dx = wx - eraserPoints[0].x;
      const dy = wy - eraserPoints[0].y;
      return dx * dx + dy * dy;
    }
    let best = Infinity;
    for (let i = 0; i < eraserPoints.length - 1; i += 1) {
      const a = eraserPoints[i];
      const b = eraserPoints[i + 1];
      const dSq = pointToSegmentDistanceSq(wx, wy, a.x, a.y, b.x, b.y);
      if (dSq < best) best = dSq;
    }
    return best;
  };

  let changed = false;
  const nextStrokes: StrokeItem[] = [];

  for (let idx = 0; idx < strokes.length; idx += 1) {
    const stroke = strokes[idx];
    if (!isSelectableStroke(stroke)) {
      nextStrokes.push(stroke);
      continue;
    }

    const m = getStrokeMetrics(stroke);
    const worldWidth = Math.max(1, roundCoord((stroke.width || 3) * m.sWidth));
    const cutRadius = eraserRadius + Math.min(4, worldWidth * 0.25);

    if (
      m.worldBounds.maxX < eMinX - cutRadius ||
      m.worldBounds.minX > eMaxX + cutRadius ||
      m.worldBounds.maxY < eMinY - cutRadius ||
      m.worldBounds.minY > eMaxY + cutRadius
    ) {
      nextStrokes.push(stroke);
      continue;
    }

    const srcPts = stroke.points;

    // Single-point dot stroke
    if (srcPts.length === 1) {
      const wx = toWorldX(m, srcPts[0].x, srcPts[0].y);
      const wy = toWorldY(m, srcPts[0].x, srcPts[0].y);
      const dotCutR = eraserRadius + worldWidth * 0.45;
      if (distSqToEraser(wx, wy) <= dotCutR * dotCutR) {
        changed = true;
      } else {
        nextStrokes.push(stroke);
      }
      continue;
    }

    const cutRadiusSq = cutRadius * cutRadius;
    const isErased = (wx: number, wy: number): boolean =>
      distSqToEraser(wx, wy) <= cutRadiusSq;

    const bisectBoundary = (keptPt: StrokePoint, erasedPt: StrokePoint): StrokePoint => {
      let loX = keptPt.x;
      let loY = keptPt.y;
      let hiX = erasedPt.x;
      let hiY = erasedPt.y;
      for (let iter = 0; iter < 4; iter += 1) {
        const mx = (loX + hiX) * 0.5;
        const my = (loY + hiY) * 0.5;
        if (isErased(mx, my)) {
          hiX = mx;
          hiY = my;
        } else {
          loX = mx;
          loY = my;
        }
      }
      return { x: roundCoord(loX), y: roundCoord(loY) };
    };

    const stepLen = Math.max(2, Math.min(5, eraserRadius * 0.35));
    const boxMinX = eMinX - cutRadius;
    const boxMaxX = eMaxX + cutRadius;
    const boxMinY = eMinY - cutRadius;
    const boxMaxY = eMaxY + cutRadius;

    const chains: StrokePoint[][] = [];
    let currentChain: StrokePoint[] = [];
    let strokeModified = false;

    const pushUnique = (chain: StrokePoint[], pt: StrokePoint) => {
      const last = chain[chain.length - 1];
      if (!last || last.x !== pt.x || last.y !== pt.y) {
        chain.push(pt);
      }
    };

    const firstWorld: StrokePoint = {
      x: toWorldX(m, srcPts[0].x, srcPts[0].y),
      y: toWorldY(m, srcPts[0].x, srcPts[0].y),
    };
    let prevPt = firstWorld;
    let prevErased = isErased(firstWorld.x, firstWorld.y);

    if (!prevErased) {
      currentChain.push({ x: roundCoord(firstWorld.x), y: roundCoord(firstWorld.y) });
    } else {
      strokeModified = true;
    }

    for (let i = 0; i < srcPts.length - 1; i += 1) {
      const a = prevPt;
      const b: StrokePoint = {
        x: toWorldX(m, srcPts[i + 1].x, srcPts[i + 1].y),
        y: toWorldY(m, srcPts[i + 1].x, srcPts[i + 1].y),
      };

      const segMinX = a.x < b.x ? a.x : b.x;
      const segMaxX = a.x > b.x ? a.x : b.x;
      const segMinY = a.y < b.y ? a.y : b.y;
      const segMaxY = a.y > b.y ? a.y : b.y;

      // Fast skip when entire segment sits outside the eraser AABB
      if (
        !prevErased &&
        (segMaxX < boxMinX || segMinX > boxMaxX || segMaxY < boxMinY || segMinY > boxMaxY)
      ) {
        pushUnique(currentChain, { x: roundCoord(b.x), y: roundCoord(b.y) });
        prevPt = b;
        prevErased = false;
        continue;
      }

      const segLen = Math.hypot(b.x - a.x, b.y - a.y);
      const steps = Math.max(1, Math.ceil(segLen / stepLen));

      for (let s = 1; s <= steps; s += 1) {
        const currPt: StrokePoint =
          s === steps
            ? b
            : {
                x: a.x + ((b.x - a.x) * s) / steps,
                y: a.y + ((b.y - a.y) * s) / steps,
              };
        const currErased = isErased(currPt.x, currPt.y);

        if (!prevErased && !currErased) {
          if (s === steps) {
            pushUnique(currentChain, { x: roundCoord(b.x), y: roundCoord(b.y) });
          }
        } else if (!prevErased && currErased) {
          strokeModified = true;
          const cutPt = bisectBoundary(prevPt, currPt);
          pushUnique(currentChain, cutPt);
          if (currentChain.length > 0) {
            chains.push(currentChain);
            currentChain = [];
          }
        } else if (prevErased && !currErased) {
          strokeModified = true;
          const cutPt = bisectBoundary(currPt, prevPt);
          currentChain = [cutPt];
          if (s === steps) {
            pushUnique(currentChain, { x: roundCoord(b.x), y: roundCoord(b.y) });
          }
        } else {
          strokeModified = true;
        }

        prevPt = currPt;
        prevErased = currErased;
      }
    }

    if (currentChain.length > 0) {
      chains.push(currentChain);
    }

    if (!strokeModified) {
      nextStrokes.push(stroke);
      continue;
    }

    changed = true;

    const validChains = chains.filter(
      (chain) => chain.length >= 2 && computeChainLength(chain) >= 1.2
    );

    for (let c = 0; c < validChains.length; c += 1) {
      nextStrokes.push({
        id: validChains.length === 1 ? stroke.id : createStrokeFragmentId(),
        points: validChains[c],
        color: stroke.color,
        width: worldWidth,
        tool: stroke.tool ?? 'pen',
        opacity: stroke.opacity,
        ...(stroke.layer ? { layer: stroke.layer } : {}),
        ...(stroke.groupId ? { groupId: stroke.groupId } : {}),
      });
    }
  }

  return { strokes: changed ? nextStrokes : strokes, changed };
};

/* ───────────────────────── Stroke Object Interaction Hook ───────────────────────── */

interface StrokeInteractionState {
  mode: 'drag' | 'resize' | 'rotate';
  strokeId: string;
  pointerId: number;
  surfaceEl: HTMLElement | null;
  cachedSurfaceLeft: number;
  cachedSurfaceTop: number;
  surfaceRectDirty: boolean;
  startBoardX: number;
  startBoardY: number;
  startClientX: number;
  startClientY: number;
  lastClientX: number;
  lastClientY: number;
  shiftKey: boolean;
  initialTransform: StrokeTransform;
  corner?: ResizeCorner;
  startPointerAngleDeg?: number;
  lastValidRotationDeg?: number;
  moved: boolean;
}

const resolveBoardPointCached = (
  state: Pick<
    StrokeInteractionState,
    'surfaceEl' | 'cachedSurfaceLeft' | 'cachedSurfaceTop' | 'surfaceRectDirty'
  >,
  clientX: number,
  clientY: number
): { x: number; y: number; left: number; top: number } => {
  let left = state.cachedSurfaceLeft;
  let top = state.cachedSurfaceTop;
  if (state.surfaceEl && state.surfaceRectDirty) {
    const rect = state.surfaceEl.getBoundingClientRect();
    left = rect.left;
    top = rect.top;
  }
  return {
    x: clientX - left,
    y: clientY - top,
    left,
    top,
  };
};

export const useBoardStrokeInteraction = ({
  strokes,
  selectedStrokeId,
  activeTool,
  sheetWidth,
  sheetHeight,
  onSelectStroke,
  onCommitStrokeTransform,
  onRequestExpandSheet,
}: {
  strokes: StrokeItem[];
  selectedStrokeId: string | null;
  activeTool: 'cursor' | 'brush' | 'text';
  sheetWidth: number;
  sheetHeight: number;
  onSelectStroke: (strokeId: string | null) => void;
  onCommitStrokeTransform: (strokeId: string, nextTransform: StrokeTransform) => void;
  onRequestExpandSheet?: (minHeight: number) => void;
}) => {
  const [isInteracting, setIsInteracting] = useState(false);
  const [draftTransform, setDraftTransform] = useState<{
    id: string;
    transform: StrokeTransform;
  } | null>(null);
  const [resizeModeHint, setResizeModeHint] = useState<'proportional' | 'free' | null>(null);
  const [isRotating, setIsRotating] = useState(false);
  const [rotateSnapHint, setRotateSnapHint] = useState(false);
  const [lockedRotateSide, setLockedRotateSide] = useState<RotateHandleSide | null>(null);

  const interactionRef = useRef<StrokeInteractionState | null>(null);
  const draftTransformRef = useRef<{ id: string; transform: StrokeTransform } | null>(null);
  draftTransformRef.current = draftTransform;
  const moveRafRef = useRef<number | null>(null);
  const pendingPointerRef = useRef<{
    clientX: number;
    clientY: number;
    shiftKey: boolean;
  } | null>(null);

  const sheetWidthRef = useRef(sheetWidth);
  sheetWidthRef.current = sheetWidth;
  const sheetHeightRef = useRef(sheetHeight);
  sheetHeightRef.current = sheetHeight;

  const applyInteractionAt = useCallback(
    (clientX: number, clientY: number, shiftKey: boolean) => {
      const state = interactionRef.current;
      if (!state) return;

      state.lastClientX = clientX;
      state.lastClientY = clientY;
      state.shiftKey = shiftKey;

      if (state.mode === 'rotate') {
        setRotateSnapHint((prev) => (prev === shiftKey ? prev : shiftKey));
      }

      const clientDx = clientX - state.startClientX;
      const clientDy = clientY - state.startClientY;

      const boardPt = resolveBoardPointCached(state, clientX, clientY);
      state.cachedSurfaceLeft = boardPt.left;
      state.cachedSurfaceTop = boardPt.top;
      state.surfaceRectDirty = false;

      const dx = boardPt.x - state.startBoardX;
      const dy = boardPt.y - state.startBoardY;

      const allowImmediateSnap =
        state.mode === 'rotate' &&
        shiftKey &&
        normalizeRotationDeg(Math.round(state.initialTransform.rotation / 15) * 15) !==
          state.initialTransform.rotation;

      if (
        !state.moved &&
        !allowImmediateSnap &&
        Math.abs(clientDx) < 2 &&
        Math.abs(clientDy) < 2 &&
        Math.abs(dx) < 2 &&
        Math.abs(dy) < 2
      ) {
        return;
      }
      state.moved = true;

      let nextTransform: StrokeTransform;
      if (state.mode === 'drag') {
        nextTransform = computeDraggedTransform(
          state.initialTransform,
          dx,
          dy,
          sheetWidthRef.current
        );
      } else if (state.mode === 'resize') {
        const nextHint = shiftKey ? 'free' : 'proportional';
        setResizeModeHint((prev) => (prev === nextHint ? prev : nextHint));
        nextTransform = computeResizedTransform(
          state.initialTransform,
          state.corner!,
          dx,
          dy,
          shiftKey,
          MIN_STROKE_BOX_SIZE
        );
      } else {
        const centerX = state.initialTransform.x + state.initialTransform.width / 2;
        const centerY = state.initialTransform.y + state.initialTransform.height / 2;
        const nextRotation = computeRotatedAngle({
          centerX,
          centerY,
          startPointerAngleDeg: state.startPointerAngleDeg ?? -90,
          initialRotationDeg: state.initialTransform.rotation,
          pointerX: boardPt.x,
          pointerY: boardPt.y,
          fallbackRotationDeg:
            state.lastValidRotationDeg ?? state.initialTransform.rotation,
          snapToStep: shiftKey,
        });
        state.lastValidRotationDeg = nextRotation;
        nextTransform = {
          ...state.initialTransform,
          rotation: nextRotation,
        };
      }

      const nextDraft = { id: state.strokeId, transform: nextTransform };
      draftTransformRef.current = nextDraft;
      setDraftTransform(nextDraft);

      const bounds = getRotatedImageBounds(nextTransform);
      const requiredHeight = Math.ceil(bounds.maxY + 160);
      if (requiredHeight > sheetHeightRef.current) {
        onRequestExpandSheet?.(requiredHeight);
      }
    },
    [onRequestExpandSheet]
  );

  const endInteraction = useCallback(
    (commit: boolean) => {
      if (moveRafRef.current !== null) {
        window.cancelAnimationFrame(moveRafRef.current);
        moveRafRef.current = null;
      }
      const pending = pendingPointerRef.current;
      pendingPointerRef.current = null;
      if (commit && pending && interactionRef.current) {
        applyInteractionAt(pending.clientX, pending.clientY, pending.shiftKey);
      }

      const state = interactionRef.current;
      if (!state) {
        setIsInteracting(false);
        return;
      }
      interactionRef.current = null;
      setIsInteracting(false);
      setResizeModeHint(null);
      setIsRotating(false);
      setRotateSnapHint(false);
      setLockedRotateSide(null);

      const finalDraft = draftTransformRef.current;
      draftTransformRef.current = null;
      setDraftTransform(null);

      if (commit && state.moved && finalDraft && finalDraft.id === state.strokeId) {
        onCommitStrokeTransform(state.strokeId, finalDraft.transform);
      }
    },
    [applyInteractionAt, onCommitStrokeTransform]
  );

  useEffect(() => {
    if (!isInteracting) return;

    const markSurfaceRectDirty = () => {
      if (interactionRef.current) {
        interactionRef.current.surfaceRectDirty = true;
      }
    };

    const handlePointerMove = (e: PointerEvent) => {
      const state = interactionRef.current;
      if (!state || e.pointerId !== state.pointerId) return;
      e.preventDefault();
      pendingPointerRef.current = {
        clientX: e.clientX,
        clientY: e.clientY,
        shiftKey: e.shiftKey,
      };
      if (moveRafRef.current === null) {
        moveRafRef.current = window.requestAnimationFrame(() => {
          moveRafRef.current = null;
          const latest = pendingPointerRef.current;
          pendingPointerRef.current = null;
          if (latest) {
            applyInteractionAt(latest.clientX, latest.clientY, latest.shiftKey);
          }
        });
      }
    };

    const handlePointerUp = (e: PointerEvent) => {
      const state = interactionRef.current;
      if (!state || e.pointerId !== state.pointerId) return;
      pendingPointerRef.current = {
        clientX: e.clientX,
        clientY: e.clientY,
        shiftKey: e.shiftKey,
      };
      endInteraction(true);
    };

    const handlePointerCancel = (e: PointerEvent) => {
      const state = interactionRef.current;
      if (!state || e.pointerId !== state.pointerId) return;
      endInteraction(false);
    };

    const handleShiftToggle = (e: KeyboardEvent) => {
      const state = interactionRef.current;
      if (
        !state ||
        (state.mode !== 'resize' && state.mode !== 'rotate') ||
        e.key !== 'Shift'
      ) {
        return;
      }
      applyInteractionAt(state.lastClientX, state.lastClientY, e.shiftKey);
    };

    window.addEventListener('pointermove', handlePointerMove, { passive: false });
    window.addEventListener('pointerup', handlePointerUp);
    window.addEventListener('pointercancel', handlePointerCancel);
    window.addEventListener('keydown', handleShiftToggle);
    window.addEventListener('keyup', handleShiftToggle);
    window.addEventListener('scroll', markSurfaceRectDirty, true);
    window.addEventListener('resize', markSurfaceRectDirty);

    return () => {
      if (moveRafRef.current !== null) {
        window.cancelAnimationFrame(moveRafRef.current);
        moveRafRef.current = null;
      }
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', handlePointerUp);
      window.removeEventListener('pointercancel', handlePointerCancel);
      window.removeEventListener('keydown', handleShiftToggle);
      window.removeEventListener('keyup', handleShiftToggle);
      window.removeEventListener('scroll', markSurfaceRectDirty, true);
      window.removeEventListener('resize', markSurfaceRectDirty);
    };
  }, [isInteracting, applyInteractionAt, endInteraction]);

  useEffect(() => {
    if (activeTool !== 'cursor' && interactionRef.current) {
      endInteraction(false);
    }
  }, [activeTool, endInteraction]);

  const captureOriginMetrics = (
    targetEl: HTMLElement,
    transform: StrokeTransform,
    clientX: number,
    clientY: number
  ) => {
    const surfaceEl = targetEl.closest('[data-board-surface="true"]') as HTMLElement | null;
    let cachedSurfaceLeft = 0;
    let cachedSurfaceTop = 0;

    if (surfaceEl) {
      const rect = surfaceEl.getBoundingClientRect();
      cachedSurfaceLeft = rect.left;
      cachedSurfaceTop = rect.top;
    } else {
      const boxEl = targetEl.closest(
        '[data-board-stroke-selection-frame="true"]'
      ) as HTMLElement | null;
      if (boxEl) {
        const boxRect = boxEl.getBoundingClientRect();
        const boxCenterClientX = boxRect.left + boxRect.width / 2;
        const boxCenterClientY = boxRect.top + boxRect.height / 2;
        cachedSurfaceLeft = boxCenterClientX - (transform.x + transform.width / 2);
        cachedSurfaceTop = boxCenterClientY - (transform.y + transform.height / 2);
      }
    }

    return {
      surfaceEl,
      cachedSurfaceLeft,
      cachedSurfaceTop,
      surfaceRectDirty: false,
      startBoardX: clientX - cachedSurfaceLeft,
      startBoardY: clientY - cachedSurfaceTop,
    };
  };

  const startDragStroke = useCallback(
    (e: React.PointerEvent<HTMLElement>, stroke: StrokeItem) => {
      if (activeTool !== 'cursor') return;
      if (e.pointerType === 'mouse' && e.button !== 0) return;

      e.stopPropagation();
      e.preventDefault();
      onSelectStroke(stroke.id);

      const initialTransform = getStrokeMetrics(stroke).transform;
      const metrics = captureOriginMetrics(
        e.currentTarget,
        initialTransform,
        e.clientX,
        e.clientY
      );

      interactionRef.current = {
        mode: 'drag',
        strokeId: stroke.id,
        pointerId: e.pointerId,
        ...metrics,
        startClientX: e.clientX,
        startClientY: e.clientY,
        lastClientX: e.clientX,
        lastClientY: e.clientY,
        shiftKey: e.shiftKey,
        initialTransform,
        moved: false,
      };
      setIsInteracting(true);
    },
    [activeTool, onSelectStroke]
  );

  const startResizeStroke = useCallback(
    (e: React.PointerEvent<HTMLButtonElement>, stroke: StrokeItem, corner: ResizeCorner) => {
      if (activeTool !== 'cursor') return;
      if (e.pointerType === 'mouse' && e.button !== 0) return;

      e.stopPropagation();
      e.preventDefault();

      const initialTransform = getStrokeMetrics(stroke).transform;
      const metrics = captureOriginMetrics(
        e.currentTarget,
        initialTransform,
        e.clientX,
        e.clientY
      );

      interactionRef.current = {
        mode: 'resize',
        strokeId: stroke.id,
        pointerId: e.pointerId,
        ...metrics,
        startClientX: e.clientX,
        startClientY: e.clientY,
        lastClientX: e.clientX,
        lastClientY: e.clientY,
        shiftKey: e.shiftKey,
        initialTransform,
        corner,
        moved: false,
      };
      setResizeModeHint(e.shiftKey ? 'free' : 'proportional');
      setIsInteracting(true);
    },
    [activeTool]
  );

  const startRotateStroke = useCallback(
    (
      e: React.PointerEvent<HTMLButtonElement>,
      stroke: StrokeItem,
      side: RotateHandleSide
    ) => {
      if (activeTool !== 'cursor') return;
      if (e.pointerType === 'mouse' && e.button !== 0) return;

      e.stopPropagation();
      e.preventDefault();

      const initialTransform = getStrokeMetrics(stroke).transform;
      const metrics = captureOriginMetrics(
        e.currentTarget,
        initialTransform,
        e.clientX,
        e.clientY
      );
      const centerX = initialTransform.x + initialTransform.width / 2;
      const centerY = initialTransform.y + initialTransform.height / 2;
      const startPointerAngleDeg =
        Math.atan2(metrics.startBoardY - centerY, metrics.startBoardX - centerX) *
        (180 / Math.PI);

      interactionRef.current = {
        mode: 'rotate',
        strokeId: stroke.id,
        pointerId: e.pointerId,
        ...metrics,
        startClientX: e.clientX,
        startClientY: e.clientY,
        lastClientX: e.clientX,
        lastClientY: e.clientY,
        shiftKey: e.shiftKey,
        initialTransform,
        startPointerAngleDeg,
        lastValidRotationDeg: initialTransform.rotation,
        moved: false,
      };
      setLockedRotateSide(side);
      setIsRotating(true);
      setRotateSnapHint(e.shiftKey);
      setIsInteracting(true);
    },
    [activeTool]
  );

  const { selectedStroke, selectedDrawableIndex, totalDrawableStrokes, activeTransformStroke } =
    useMemo(() => {
      let foundStroke: StrokeItem | null = null;
      let liveStroke: StrokeItem | null = null;

      for (let i = 0; i < strokes.length; i += 1) {
        const s = strokes[i];
        if (!isSelectableStroke(s)) continue;
        const resolved =
          draftTransform && draftTransform.id === s.id
            ? { ...s, transform: draftTransform.transform }
            : s;

        if (draftTransform && draftTransform.id === s.id) {
          liveStroke = resolved;
        }
        if (selectedStrokeId && s.id === selectedStrokeId) {
          foundStroke = resolved;
        }
      }

      let drawableInLayerCount = 0;
      let foundIndexInLayer = -1;
      if (foundStroke) {
        const activeLayer = resolveStrokeLayer(foundStroke);
        for (let i = 0; i < strokes.length; i += 1) {
          const s = strokes[i];
          if (!isSelectableStroke(s)) continue;
          if (resolveStrokeLayer(s) !== activeLayer) continue;
          if (s.id === foundStroke.id) {
            foundIndexInLayer = drawableInLayerCount;
          }
          drawableInLayerCount += 1;
        }
      }

      return {
        selectedStroke: foundStroke,
        selectedDrawableIndex: foundIndexInLayer,
        totalDrawableStrokes: drawableInLayerCount,
        activeTransformStroke: liveStroke,
      };
    }, [draftTransform, selectedStrokeId, strokes]);

  return {
    selectedStroke,
    selectedDrawableIndex,
    totalDrawableStrokes,
    activeTransformStroke,
    activeTransformStrokeId: draftTransform?.id ?? null,
    isInteractingStroke: draftTransform !== null,
    resizeModeHint,
    isRotating,
    rotateSnapHint,
    lockedRotateSide,
    startDragStroke,
    startResizeStroke,
    startRotateStroke,
  };
};

/* ───────────────────────── O(1) Live Single-Stroke Transform Layer ───────────────────────── */

export const BoardStrokeLiveTransformLayer: React.FC<{
  stroke: StrokeItem;
  sheetWidth: number;
  sheetHeight: number;
  scrollTop: number;
  clientHeight: number;
  dpr: number;
  renderStroke: (ctx: CanvasRenderingContext2D, stroke: StrokeItem) => void;
}> = React.memo(({
  stroke,
  sheetWidth,
  sheetHeight,
  scrollTop,
  clientHeight,
  dpr,
  renderStroke,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const strokeLayer = resolveStrokeLayer(stroke);

  const buffer = 384;
  const quantStep = 256;
  const layerTop = Math.max(0, Math.floor((scrollTop - buffer) / quantStep) * quantStep);
  const layerBottom = Math.min(
    sheetHeight,
    Math.ceil((scrollTop + clientHeight + buffer) / quantStep) * quantStep
  );
  const layerHeight = Math.max(1, layerBottom - layerTop);

  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || sheetWidth <= 0 || layerHeight <= 0) return;

    const backingWidth = Math.max(1, Math.round(sheetWidth * dpr));
    const backingHeight = Math.max(1, Math.round(layerHeight * dpr));

    if (canvas.width !== backingWidth) canvas.width = backingWidth;
    if (canvas.height !== backingHeight) canvas.height = backingHeight;

    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, sheetWidth, layerHeight);
    ctx.translate(0, -layerTop);

    renderStroke(ctx, stroke);
  }, [dpr, layerHeight, layerTop, renderStroke, sheetWidth, stroke]);

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      style={{
        position: 'absolute',
        top: `${layerTop}px`,
        left: 0,
        width: `${sheetWidth}px`,
        height: `${layerHeight}px`,
        pointerEvents: 'none',
        display: 'block',
        zIndex: getStrokeLayerLiveZIndex(strokeLayer),
      }}
    />
  );
});

BoardStrokeLiveTransformLayer.displayName = 'BoardStrokeLiveTransformLayer';

/* ───────────────────────── Active Stroke Selection Frame & Floating Toolbar ───────────────────────── */

const CORNER_HANDLES: Array<{
  corner: ResizeCorner;
  positionClass: string;
  ariaLabel: string;
}> = [
  {
    corner: 'nw',
    positionClass: '-top-3 -left-3',
    ariaLabel: 'Изменить размер штриха за верхний левый угол',
  },
  {
    corner: 'ne',
    positionClass: '-top-3 -right-3',
    ariaLabel: 'Изменить размер штриха за верхний правый угол',
  },
  {
    corner: 'sw',
    positionClass: '-bottom-3 -left-3',
    ariaLabel: 'Изменить размер штриха за нижний левый угол',
  },
  {
    corner: 'se',
    positionClass: '-bottom-3 -right-3',
    ariaLabel: 'Изменить размер штриха за нижний правый угол',
  },
];

export const BoardStrokeSelectionOverlay: React.FC<{
  stroke: StrokeItem;
  layerIndex: number;
  totalStrokes: number;
  sheetWidth: number;
  resizeModeHint: 'proportional' | 'free' | null;
  isRotating?: boolean;
  rotateSnapHint?: boolean;
  lockedRotateSide?: RotateHandleSide | null;
  onStartResize: (
    e: React.PointerEvent<HTMLButtonElement>,
    stroke: StrokeItem,
    corner: ResizeCorner
  ) => void;
  onStartRotate: (
    e: React.PointerEvent<HTMLButtonElement>,
    stroke: StrokeItem,
    side: RotateHandleSide
  ) => void;
  onPreviewStyle?: (strokeId: string, patch: StrokeStylePatch | null) => void;
  onUpdateStyle: (strokeId: string, patch: StrokeStylePatch, sessionKey?: string) => void;
  onMoveLayer: (strokeId: string, direction: 'forward' | 'backward') => void;
  onDuplicate: (strokeId: string) => void;
  onDelete: (strokeId: string) => void;
}> = React.memo(({
  stroke,
  layerIndex,
  totalStrokes,
  sheetWidth,
  resizeModeHint,
  isRotating = false,
  rotateSnapHint = false,
  lockedRotateSide = null,
  onStartResize,
  onStartRotate,
  onPreviewStyle,
  onUpdateStyle,
  onMoveLayer,
  onDuplicate,
  onDelete,
}) => {
  const metrics = getStrokeMetrics(stroke);
  const box = metrics.transform;
  const rotation = normalizeRotationDeg(box.rotation);

  const handleSide: RotateHandleSide = lockedRotateSide ?? pickRotateHandleSide(box);
  const bounds = metrics.worldBounds;
  const handleWorldPt = getRotateHandleWorldPoint(box, handleSide);

  const combinedTop = Math.min(bounds.minY, handleWorldPt.y - 16);
  const combinedBottom = Math.max(bounds.maxY, handleWorldPt.y + 16);

  const rawAngleTipPt = getRotateHandleWorldPoint(box, handleSide, 30);
  const angleTipX = Math.max(
    48,
    Math.min(Math.max(48, sheetWidth - 48), rawAngleTipPt.x)
  );
  const angleTipY = Math.max(18, rawAngleTipPt.y);

  return (
    <div className="absolute inset-0 z-[20] pointer-events-none">
      {/* Rotated Selection Outline + 4 Corner Resize Handles + Rotation Handle */}
      <div
        data-board-stroke-selection-frame="true"
        style={{
          left: `${box.x}px`,
          top: `${box.y}px`,
          width: `${box.width}px`,
          height: `${box.height}px`,
          transform: rotation !== 0 ? `rotate(${rotation}deg)` : undefined,
          transformOrigin: 'center center',
        }}
        className="absolute border-2 border-blue-600 pointer-events-none"
      >
        {/* Rotation Handle Stem + Circular Grip */}
        <div
          aria-hidden="true"
          className={`absolute left-1/2 -translate-x-1/2 w-0.5 h-[14px] bg-blue-600 pointer-events-none ${
            handleSide === 'top' ? '-top-[14px]' : '-bottom-[14px]'
          }`}
        />
        <button
          type="button"
          aria-label="Повернуть штрих"
          title="Потяните для поворота (Shift — шаг 15°)"
          onPointerDown={(e) => onStartRotate(e, stroke, handleSide)}
          className={`pointer-events-auto absolute left-1/2 -translate-x-1/2 ${
            handleSide === 'top' ? '-top-[42px]' : '-bottom-[42px]'
          } w-8 h-8 flex items-center justify-center ${
            isRotating ? 'cursor-grabbing' : 'cursor-grab'
          } focus-visible:outline-none group`}
        >
          <span
            className={`w-6 h-6 rounded-full border-2 border-blue-600 shadow-xs flex items-center justify-center transition-transform ${
              isRotating
                ? 'bg-blue-600 text-white scale-110'
                : 'bg-white text-blue-600 group-hover:scale-110'
            }`}
          >
            <RotateCw className="w-3 h-3" />
          </span>
        </button>

        {/* 4 Corner Resize Handles with Rotation-Aware Cursors */}
        {CORNER_HANDLES.map((handle) => {
          const cursorClass = getCornerResizeCursorClass(handle.corner, rotation);
          return (
            <button
              key={handle.corner}
              type="button"
              aria-label={handle.ariaLabel}
              title="Потяните для изменения размера (Shift — свободно)"
              onPointerDown={(e) => onStartResize(e, stroke, handle.corner)}
              className={`pointer-events-auto absolute ${handle.positionClass} w-6 h-6 flex items-center justify-center ${cursorClass} focus-visible:outline-none group`}
            >
              <span className="w-3 h-3 rounded-[3px] bg-white border-2 border-blue-600 shadow-xs transition-transform group-hover:scale-115" />
            </button>
          );
        })}
      </div>

      {/* Upright Live Angle Readout Badge during Active Rotation */}
      {isRotating && (
        <div
          role="status"
          aria-live="polite"
          style={{
            left: `${angleTipX}px`,
            top: `${angleTipY}px`,
            transform: 'translate(-50%, -50%)',
          }}
          className="pointer-events-none absolute bg-zinc-900/95 text-white text-[11px] font-medium font-mono-tabular px-2 py-0.5 rounded-md shadow-[0_4px_12px_rgba(0,0,0,0.18)] whitespace-nowrap select-none"
        >
          {formatRotationDeg(rotation)}
          {rotateSnapHint ? ' · 15°' : ''}
        </div>
      )}

      {/* Upright Floating Style, Layer & Action Bar for Selected Stroke */}
      {!isRotating && (
        <StrokeFloatingToolbar
          strokeId={stroke.id}
          color={stroke.color}
          opacity={resolveStrokeOpacity(stroke)}
          layer={resolveStrokeLayer(stroke)}
          layerIndex={layerIndex}
          totalStrokesInLayer={totalStrokes}
          boxWidth={box.width}
          boxHeight={box.height}
          rotation={rotation}
          resizeModeHint={resizeModeHint}
          anchorCenterX={bounds.centerX}
          combinedTop={combinedTop}
          combinedBottom={combinedBottom}
          sheetWidth={sheetWidth}
          onPreviewStyle={onPreviewStyle}
          onUpdateStyle={onUpdateStyle}
          onMoveLayerOrder={onMoveLayer}
          onDuplicate={onDuplicate}
          onDelete={onDelete}
        />
      )}
    </div>
  );
});

BoardStrokeSelectionOverlay.displayName = 'BoardStrokeSelectionOverlay';
