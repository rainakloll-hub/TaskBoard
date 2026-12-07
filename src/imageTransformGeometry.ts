export type ResizeCorner = 'nw' | 'ne' | 'sw' | 'se';

export type RotateHandleSide = 'top' | 'bottom';

export interface ImageTransform {
  x: number;
  y: number;
  width: number;
  height: number;
  rotation: number;
}

export interface RotatedBounds {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  width: number;
  height: number;
  centerX: number;
  centerY: number;
}

export const MIN_IMAGE_SIZE = 32;
export const MIN_STROKE_BOX_SIZE = 24;
export const ROTATION_SNAP_STEP_DEG = 15;
export const ROTATE_HANDLE_OFFSET_PX = 26;

const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;

export const roundCoord = (value: number): number => Math.round(value * 10) / 10;

/**
 * Normalizes any degree angle into (-180, 180] rounded to 0.1°.
 */
export const normalizeRotationDeg = (deg: number): number => {
  if (typeof deg !== 'number' || !Number.isFinite(deg)) return 0;
  let normalized = ((deg % 360) + 360) % 360;
  if (normalized > 180) {
    normalized -= 360;
  }
  const rounded = Math.round(normalized * 10) / 10;
  if (Object.is(rounded, -0) || rounded === -180) {
    return Math.abs(rounded);
  }
  return rounded;
};

export const formatRotationDeg = (deg: number): string => {
  const normalized = normalizeRotationDeg(deg);
  const text = Number.isInteger(normalized) ? `${normalized}` : normalized.toFixed(1);
  return `${text}°`;
};

/**
 * Computes the axis-aligned bounding box (AABB) of a rotated rectangle in board coordinates.
 */
export const getRotatedImageBounds = (rect: {
  x: number;
  y: number;
  width: number;
  height: number;
  rotation?: number;
}): RotatedBounds => {
  const centerX = rect.x + rect.width / 2;
  const centerY = rect.y + rect.height / 2;
  const rad = (rect.rotation ?? 0) * DEG_TO_RAD;
  const absCos = Math.abs(Math.cos(rad));
  const absSin = Math.abs(Math.sin(rad));

  const halfW = (rect.width / 2) * absCos + (rect.height / 2) * absSin;
  const halfH = (rect.width / 2) * absSin + (rect.height / 2) * absCos;

  return {
    minX: centerX - halfW,
    maxX: centerX + halfW,
    minY: centerY - halfH,
    maxY: centerY + halfH,
    width: halfW * 2,
    height: halfH * 2,
    centerX,
    centerY,
  };
};

/**
 * Computes the world (board) position of the rotation handle (or an outward point along its stem).
 */
export const getRotateHandleWorldPoint = (
  rect: {
    x: number;
    y: number;
    width: number;
    height: number;
    rotation?: number;
  },
  side: RotateHandleSide = 'top',
  extraOutwardPx = 0
): { x: number; y: number } => {
  const centerX = rect.x + rect.width / 2;
  const centerY = rect.y + rect.height / 2;
  const rad = (rect.rotation ?? 0) * DEG_TO_RAD;
  const sin = Math.sin(rad);
  const cos = Math.cos(rad);

  const distance = rect.height / 2 + ROTATE_HANDLE_OFFSET_PX + extraOutwardPx;
  const localY = side === 'top' ? -distance : distance;

  return {
    x: centerX - localY * sin,
    y: centerY + localY * cos,
  };
};

/**
 * Picks 'top' by default, flipping to 'bottom' only when the top handle would be clipped
 * above the top edge of the board scrollport (y < 13).
 */
export const pickRotateHandleSide = (rect: {
  x: number;
  y: number;
  width: number;
  height: number;
  rotation?: number;
}): RotateHandleSide => {
  const topPt = getRotateHandleWorldPoint(rect, 'top');
  if (topPt.y >= 13) return 'top';
  const bottomPt = getRotateHandleWorldPoint(rect, 'bottom');
  return bottomPt.y > topPt.y ? 'bottom' : 'top';
};

/**
 * Returns the CSS resize cursor class aligned with the rotated corner's world diagonal.
 */
export const getCornerResizeCursorClass = (
  corner: ResizeCorner,
  rotationDeg = 0
): string => {
  const baseAngle =
    corner === 'se'
      ? 45
      : corner === 'sw'
      ? 135
      : corner === 'nw'
      ? -135
      : -45;

  // Fold angle into [0, 180) because resize cursors are bidirectional
  const worldAngle = (((baseAngle + rotationDeg) % 180) + 180) % 180;

  if (worldAngle >= 22.5 && worldAngle < 67.5) {
    return 'cursor-nwse-resize';
  }
  if (worldAngle >= 67.5 && worldAngle < 112.5) {
    return 'cursor-ns-resize';
  }
  if (worldAngle >= 112.5 && worldAngle < 157.5) {
    return 'cursor-nesw-resize';
  }
  return 'cursor-ew-resize';
};

/**
 * Translates an image by (dx, dy) in board space while keeping its rotated AABB reachable on the sheet
 * without ever introducing jumps if a previously rotated corner already sits above y = 0.
 */
export const computeDraggedTransform = (
  initial: ImageTransform,
  dx: number,
  dy: number,
  sheetWidth: number
): ImageTransform => {
  const initialBounds = getRotatedImageBounds(initial);
  const halfAabbW = initialBounds.width / 2;
  const halfAabbH = initialBounds.height / 2;

  const minVisible = Math.min(48, initialBounds.width);
  const minCenterX = Math.min(initialBounds.centerX, minVisible - halfAabbW);
  const maxCenterX = Math.max(
    initialBounds.centerX,
    Math.max(0, sheetWidth - minVisible) + halfAabbW
  );

  // Prevent pushing the visual top above y = 0, while avoiding sudden downward jumps
  // if rotating near the top edge previously placed minY < 0.
  const minAllowedAabbTop = Math.min(0, initialBounds.minY);
  const minCenterY = minAllowedAabbTop + halfAabbH;

  const nextCenterX = Math.max(minCenterX, Math.min(maxCenterX, initialBounds.centerX + dx));
  const nextCenterY = Math.max(minCenterY, initialBounds.centerY + dy);

  return {
    x: roundCoord(nextCenterX - initial.width / 2),
    y: roundCoord(nextCenterY - initial.height / 2),
    width: initial.width,
    height: initial.height,
    rotation: initial.rotation,
  };
};

/**
 * Resizes a rotated image from one of its 4 corners while keeping the opposite corner
 * strictly anchored in world (board) coordinates.
 */
export const computeResizedTransform = (
  initial: ImageTransform,
  corner: ResizeCorner,
  dx: number,
  dy: number,
  freeRatio: boolean,
  minSize = MIN_IMAGE_SIZE
): ImageTransform => {
  const sx = corner === 'ne' || corner === 'se' ? 1 : -1;
  const sy = corner === 'sw' || corner === 'se' ? 1 : -1;

  const rad = initial.rotation * DEG_TO_RAD;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const absCos = Math.abs(cos);
  const absSin = Math.abs(sin);

  const initialCenterX = initial.x + initial.width / 2;
  const initialCenterY = initial.y + initial.height / 2;

  // Fixed world anchor (opposite corner)
  const anchorX =
    initialCenterX - sx * (initial.width / 2) * cos + sy * (initial.height / 2) * sin;
  const anchorY =
    initialCenterY - sx * (initial.width / 2) * sin - sy * (initial.height / 2) * cos;

  // Project world pointer delta onto rotated local axes u = (cos, sin), v = (-sin, cos)
  const localDx = dx * cos + dy * sin;
  const localDy = -dx * sin + dy * cos;

  const rawW = initial.width + sx * localDx;
  const rawH = initial.height + sy * localDy;

  const initialBounds = getRotatedImageBounds(initial);
  const minAllowedTop = Math.min(0, initialBounds.minY);

  // Linear coefficients describing how growing w or h moves aabb.minY upward from anchorY:
  // aabb.minY(w, h) = anchorY - kw * w - kh * h
  const kw = 0.5 * (absSin - sx * sin);
  const kh = 0.5 * (absCos - sy * cos);
  const maxUpwardSpan = anchorY - minAllowedTop;

  let width: number;
  let height: number;

  if (freeRatio) {
    width = Math.max(minSize, rawW);
    height = Math.max(minSize, rawH);

    const upwardSpan = kw * width + kh * height;
    if (upwardSpan > maxUpwardSpan && (kw > 1e-6 || kh > 1e-6)) {
      if (kw > 1e-6 && kh <= 1e-6) {
        width = Math.max(minSize, maxUpwardSpan / kw);
      } else if (kh > 1e-6 && kw <= 1e-6) {
        height = Math.max(minSize, maxUpwardSpan / kh);
      } else {
        const minSpan = kw * minSize + kh * minSize;
        if (maxUpwardSpan <= minSpan) {
          width = minSize;
          height = minSize;
        } else {
          const factor = (maxUpwardSpan - minSpan) / (upwardSpan - minSpan);
          width = minSize + (width - minSize) * factor;
          height = minSize + (height - minSize) * factor;
        }
      }
    }
  } else {
    const scaleX = rawW / initial.width;
    const scaleY = rawH / initial.height;
    const chosenScale =
      Math.abs(scaleX - 1) >= Math.abs(scaleY - 1) ? scaleX : scaleY;

    const minScale = Math.max(
      minSize / initial.width,
      minSize / initial.height
    );
    let scale = Math.max(minScale, chosenScale);

    const upwardRate = kw * initial.width + kh * initial.height;
    if (upwardRate > 1e-6) {
      const maxScaleForTop = maxUpwardSpan / upwardRate;
      if (maxScaleForTop >= minScale) {
        scale = Math.min(scale, maxScaleForTop);
      }
    }

    width = Math.max(minSize, initial.width * scale);
    height = Math.max(minSize, initial.height * scale);
  }

  const roundedW = roundCoord(width);
  const roundedH = roundCoord(height);

  // Recompute center from fixed world anchor using rounded dimensions so anchor never drifts
  const nextCenterX = anchorX + sx * (roundedW / 2) * cos - sy * (roundedH / 2) * sin;
  const nextCenterY = anchorY + sx * (roundedW / 2) * sin + sy * (roundedH / 2) * cos;

  return {
    x: roundCoord(nextCenterX - roundedW / 2),
    y: roundCoord(nextCenterY - roundedH / 2),
    width: roundedW,
    height: roundedH,
    rotation: initial.rotation,
  };
};

/**
 * Computes the new rotation angle (in degrees) from pointer movement around the image center,
 * optionally snapping to 15° increments when Shift is held.
 */
export const computeRotatedAngle = (params: {
  centerX: number;
  centerY: number;
  startPointerAngleDeg: number;
  initialRotationDeg: number;
  pointerX: number;
  pointerY: number;
  fallbackRotationDeg: number;
  snapToStep: boolean;
}): number => {
  const vx = params.pointerX - params.centerX;
  const vy = params.pointerY - params.centerY;

  let rawAngle: number;
  if (Math.hypot(vx, vy) < 6) {
    rawAngle = params.fallbackRotationDeg;
  } else {
    const pointerAngleDeg = Math.atan2(vy, vx) * RAD_TO_DEG;
    rawAngle = params.initialRotationDeg + (pointerAngleDeg - params.startPointerAngleDeg);
  }

  const targetAngle = params.snapToStep
    ? Math.round(rawAngle / ROTATION_SNAP_STEP_DEG) * ROTATION_SNAP_STEP_DEG
    : rawAngle;

  return normalizeRotationDeg(targetAngle);
};
