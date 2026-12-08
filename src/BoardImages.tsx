import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, Copy, ImageOff, RotateCw, Trash2 } from 'lucide-react';
import {
  computeDraggedTransform,
  computeResizedTransform,
  computeRotatedAngle,
  formatRotationDeg,
  getCornerResizeCursorClass,
  getRotatedImageBounds,
  getRotateHandleWorldPoint,
  ImageTransform,
  MIN_IMAGE_SIZE,
  normalizeRotationDeg,
  pickRotateHandleSide,
  ResizeCorner,
  RotateHandleSide,
  roundCoord,
} from './imageTransformGeometry';

export type { ImageTransform, ResizeCorner, RotateHandleSide };
export { getRotatedImageBounds, normalizeRotationDeg };

/* ───────────────────────── Image Types & Normalization ───────────────────────── */

export interface ImageItem {
  id: string;
  src: string;
  x: number;
  y: number;
  width: number;
  height: number;
  rotation?: number;
  name?: string;
  naturalWidth?: number;
  naturalHeight?: number;
  groupId?: string;
}

export interface LoadedImageAsset {
  src: string;
  naturalWidth: number;
  naturalHeight: number;
  name?: string;
}

const MAX_STORED_DIMENSION = 1920;
const LARGE_FILE_BYTES = 1_500_000;

const createImageId = () =>
  `img_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;

const isSafeImageSrc = (src: string): boolean => {
  const trimmed = src.trim();
  return (
    trimmed.startsWith('data:image/') ||
    trimmed.startsWith('blob:') ||
    trimmed.startsWith('https://') ||
    trimmed.startsWith('http://')
  );
};

export const normalizeImage = (raw: unknown): ImageItem | null => {
  if (!raw || typeof raw !== 'object') return null;
  const img = raw as Partial<ImageItem>;
  if (typeof img.src !== 'string' || !isSafeImageSrc(img.src)) return null;

  const width =
    typeof img.width === 'number' && Number.isFinite(img.width)
      ? Math.max(MIN_IMAGE_SIZE, roundCoord(img.width))
      : 320;
  const height =
    typeof img.height === 'number' && Number.isFinite(img.height)
      ? Math.max(MIN_IMAGE_SIZE, roundCoord(img.height))
      : 240;
  const x =
    typeof img.x === 'number' && Number.isFinite(img.x) ? roundCoord(img.x) : 40;
  const y =
    typeof img.y === 'number' && Number.isFinite(img.y) ? Math.max(0, roundCoord(img.y)) : 40;
  const rotation =
    typeof img.rotation === 'number' && Number.isFinite(img.rotation)
      ? normalizeRotationDeg(img.rotation)
      : 0;

  const groupId =
    typeof img.groupId === 'string' && img.groupId.trim() && img.groupId.trim().length <= 128
      ? img.groupId.trim()
      : undefined;

  return {
    id: typeof img.id === 'string' && img.id.trim() ? img.id : createImageId(),
    src: img.src,
    x,
    y,
    width,
    height,
    rotation,
    name: typeof img.name === 'string' && img.name.trim() ? img.name.trim() : undefined,
    naturalWidth:
      typeof img.naturalWidth === 'number' && Number.isFinite(img.naturalWidth) && img.naturalWidth > 0
        ? Math.round(img.naturalWidth)
        : undefined,
    naturalHeight:
      typeof img.naturalHeight === 'number' && Number.isFinite(img.naturalHeight) && img.naturalHeight > 0
        ? Math.round(img.naturalHeight)
        : undefined,
    ...(groupId ? { groupId } : {}),
  };
};

/* ───────────────────────── Image Loading & Sizing Helpers ───────────────────────── */

const readBlobAsDataUrl = (blob: Blob): Promise<string> =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        resolve(reader.result);
      } else {
        reject(new Error('Не удалось прочитать файл изображения.'));
      }
    };
    reader.onerror = () => reject(new Error('Ошибка чтения файла изображения.'));
    reader.readAsDataURL(blob);
  });

const loadHtmlImage = (src: string): Promise<HTMLImageElement> =>
  new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Файл не является корректным изображением.'));
    img.src = src;
  });

const estimateDataUrlByteLength = (dataUrl: string): number => {
  const commaIdx = dataUrl.indexOf(',');
  if (commaIdx === -1) return dataUrl.length;
  return Math.floor((dataUrl.length - commaIdx - 1) * 0.75);
};

const downscaleImageToDataUrl = (
  img: HTMLImageElement,
  mimeType: string
): string | null => {
  const nw = img.naturalWidth;
  const nh = img.naturalHeight;
  const maxSide = Math.max(nw, nh);
  const scale = maxSide > MAX_STORED_DIMENSION ? MAX_STORED_DIMENSION / maxSide : 1;
  const targetW = Math.max(1, Math.round(nw * scale));
  const targetH = Math.max(1, Math.round(nh * scale));

  const canvas = document.createElement('canvas');
  canvas.width = targetW;
  canvas.height = targetH;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    canvas.width = 0;
    canvas.height = 0;
    return null;
  }

  ctx.drawImage(img, 0, 0, targetW, targetH);

  // Preserve transparency for PNG/WebP; use high-quality JPEG for opaque photos
  const outputMime =
    mimeType === 'image/jpeg' || mimeType === 'image/jpg' ? 'image/jpeg' : 'image/webp';
  try {
    return canvas.toDataURL(outputMime, 0.88);
  } catch {
    return null;
  } finally {
    // Release temporary bitmap memory immediately
    canvas.width = 0;
    canvas.height = 0;
  }
};

export const loadImageAssetFromFile = async (file: File): Promise<LoadedImageAsset> => {
  const objectUrl = URL.createObjectURL(file);
  let img: HTMLImageElement;
  try {
    img = await loadHtmlImage(objectUrl);
  } finally {
    URL.revokeObjectURL(objectUrl);
  }

  const naturalWidth = Math.max(1, img.naturalWidth || 320);
  const naturalHeight = Math.max(1, img.naturalHeight || 240);
  const maxSide = Math.max(naturalWidth, naturalHeight);
  const canDownscale =
    file.type !== 'image/svg+xml' &&
    file.type !== 'image/gif' &&
    (maxSide > MAX_STORED_DIMENSION || file.size > LARGE_FILE_BYTES);

  if (canDownscale) {
    const encoded = downscaleImageToDataUrl(img, file.type);
    if (encoded && estimateDataUrlByteLength(encoded) < file.size) {
      return {
        src: encoded,
        naturalWidth,
        naturalHeight,
        name: file.name || undefined,
      };
    }
  }

  const originalDataUrl = await readBlobAsDataUrl(file);
  return {
    src: originalDataUrl,
    naturalWidth,
    naturalHeight,
    name: file.name || undefined,
  };
};

export const extractImageFilesFromFileList = (files: FileList | File[] | null | undefined): File[] => {
  if (!files) return [];
  const result: File[] = [];
  for (let i = 0; i < files.length; i += 1) {
    const file = files[i];
    if (file && file.type.startsWith('image/')) {
      result.push(file);
    }
  }
  return result;
};

export const extractImageFilesFromClipboard = (clipboardData: DataTransfer | null): File[] => {
  if (!clipboardData) return [];

  const fromItems: File[] = [];
  if (clipboardData.items) {
    for (let i = 0; i < clipboardData.items.length; i += 1) {
      const item = clipboardData.items[i];
      if (item.kind === 'file' && item.type.startsWith('image/')) {
        const file = item.getAsFile();
        if (file) fromItems.push(file);
      }
    }
  }

  if (fromItems.length > 0) return fromItems;
  return extractImageFilesFromFileList(clipboardData.files);
};

export const createPlacedImageItem = (
  asset: LoadedImageAsset,
  placement: {
    sheetWidth: number;
    anchorX: number;
    anchorY: number;
    cascadeIndex: number;
  }
): ImageItem => {
  const maxInitialWidth = Math.max(160, Math.min(540, Math.round(placement.sheetWidth * 0.62)));
  const maxInitialHeight = 480;

  let width = asset.naturalWidth;
  let height = asset.naturalHeight;

  const scale = Math.min(1, maxInitialWidth / width, maxInitialHeight / height);
  width = Math.max(MIN_IMAGE_SIZE, Math.round(width * scale));
  height = Math.max(MIN_IMAGE_SIZE, Math.round(height * scale));

  const offset = placement.cascadeIndex * 24;
  const rawX = placement.anchorX - width / 2 + offset;
  const rawY = placement.anchorY - height / 2 + offset;

  const maxX = Math.max(16, placement.sheetWidth - width - 16);
  const x = roundCoord(Math.max(16, Math.min(maxX, rawX)));
  const y = roundCoord(Math.max(24, rawY));

  return {
    id: createImageId(),
    src: asset.src,
    x,
    y,
    width,
    height,
    rotation: 0,
    name: asset.name,
    naturalWidth: asset.naturalWidth,
    naturalHeight: asset.naturalHeight,
  };
};

/* ───────────────────────── Individual Image View ───────────────────────── */

interface BoardImageTileProps {
  image: ImageItem;
  zIndex: number;
  isSelected: boolean;
  interactive: boolean;
  strokeHoverCursor?: 'move' | 'pointer' | null;
  dragOffsetX?: number;
  dragOffsetY?: number;
  onPointerDown: (e: React.PointerEvent<HTMLDivElement>, image: ImageItem) => void;
}

const BoardImageTile: React.FC<BoardImageTileProps> = React.memo(
  ({
    image,
    zIndex,
    isSelected,
    interactive,
    strokeHoverCursor = null,
    dragOffsetX = 0,
    dragOffsetY = 0,
    onPointerDown,
  }) => {
    const [loadFailed, setLoadFailed] = useState(false);

    useEffect(() => {
      setLoadFailed(false);
    }, [image.src]);

    const rotation = normalizeRotationDeg(image.rotation ?? 0);
    const hasOffset = dragOffsetX !== 0 || dragOffsetY !== 0;
    const transformStyle = hasOffset
      ? rotation !== 0
        ? `translate3d(${dragOffsetX}px, ${dragOffsetY}px, 0) rotate(${rotation}deg)`
        : `translate3d(${dragOffsetX}px, ${dragOffsetY}px, 0)`
      : rotation !== 0
      ? `rotate(${rotation}deg)`
      : undefined;

    return (
      <div
        data-board-image-id={image.id}
        onPointerDown={(e) => {
          if (!interactive) return;
          onPointerDown(e, image);
        }}
        style={{
          position: 'absolute',
          left: `${image.x}px`,
          top: `${image.y}px`,
          width: `${image.width}px`,
          height: `${image.height}px`,
          transform: transformStyle,
          transformOrigin: 'center center',
          willChange: hasOffset ? 'transform' : undefined,
          zIndex,
          touchAction: interactive ? 'none' : 'auto',
        }}
        className={`group select-none ${
          interactive
            ? strokeHoverCursor === 'move'
              ? 'pointer-events-auto cursor-move'
              : strokeHoverCursor === 'pointer'
              ? 'pointer-events-auto cursor-pointer'
              : isSelected
              ? 'pointer-events-auto cursor-move'
              : 'pointer-events-auto cursor-pointer hover:outline-1 hover:outline-blue-400/70'
            : 'pointer-events-none'
        }`}
      >
        {loadFailed ? (
          <div className="w-full h-full bg-zinc-100 border border-zinc-200 flex flex-col items-center justify-center gap-1.5 px-3 text-center text-zinc-500">
            <ImageOff className="w-5 h-5 text-zinc-400 shrink-0" />
            <span className="text-xs truncate max-w-full">
              {image.name ?? 'Не удалось загрузить изображение'}
            </span>
          </div>
        ) : (
          <img
            src={image.src}
            alt={image.name ?? 'Изображение на доске'}
            decoding="async"
            draggable={false}
            referrerPolicy="no-referrer"
            onError={() => setLoadFailed(true)}
            className="w-full h-full object-fill block select-none pointer-events-none"
          />
        )}
      </div>
    );
  }
);

BoardImageTile.displayName = 'BoardImageTile';

/* ───────────────────────── Board Images Controller Hook & Layers ───────────────────────── */

interface InteractionState {
  mode: 'drag' | 'resize' | 'rotate';
  imageId: string;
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
  initialTransform: ImageTransform;
  corner?: ResizeCorner;
  startPointerAngleDeg?: number;
  lastValidRotationDeg?: number;
  moved: boolean;
}

const resolveBoardPointCached = (
  state: Pick<
    InteractionState,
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

const toImageTransform = (image: ImageItem): ImageTransform => ({
  x: image.x,
  y: image.y,
  width: image.width,
  height: image.height,
  rotation: normalizeRotationDeg(image.rotation ?? 0),
});

export interface BoardImagesProps {
  images: ImageItem[];
  selectedImageId: string | null;
  activeTool: 'cursor' | 'brush' | 'text';
  sheetWidth: number;
  sheetHeight: number;
  onSelectImage: (imageId: string | null) => void;
  onCommitImageTransform: (imageId: string, nextTransform: ImageTransform) => void;
  onDeleteImage: (imageId: string) => void;
  onMoveImageLayer: (imageId: string, direction: 'forward' | 'backward') => void;
  onRequestExpandSheet?: (minHeight: number) => void;
}

export const useBoardImageInteraction = ({
  images,
  selectedImageId,
  activeTool,
  sheetWidth,
  sheetHeight,
  onSelectImage,
  onCommitImageTransform,
  onRequestExpandSheet,
}: Omit<BoardImagesProps, 'onDeleteImage' | 'onMoveImageLayer'>) => {
  const [isInteracting, setIsInteracting] = useState(false);
  const [draftTransform, setDraftTransform] = useState<{
    id: string;
    transform: ImageTransform;
  } | null>(null);
  const [resizeModeHint, setResizeModeHint] = useState<'proportional' | 'free' | null>(null);
  const [isRotating, setIsRotating] = useState(false);
  const [rotateSnapHint, setRotateSnapHint] = useState(false);
  const [lockedRotateSide, setLockedRotateSide] = useState<RotateHandleSide | null>(null);

  const interactionRef = useRef<InteractionState | null>(null);
  const draftTransformRef = useRef<{ id: string; transform: ImageTransform } | null>(null);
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

      let nextTransform: ImageTransform;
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
          shiftKey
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

      const nextDraft = { id: state.imageId, transform: nextTransform };
      draftTransformRef.current = nextDraft;
      setDraftTransform(nextDraft);

      // Grow sheet downward seamlessly if any rotated corner reaches the bottom edge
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

      if (commit && state.moved && finalDraft && finalDraft.id === state.imageId) {
        onCommitImageTransform(state.imageId, finalDraft.transform);
      }
    },
    [applyInteractionAt, onCommitImageTransform]
  );

  // Attach global pointer & Shift key listeners ONLY during an active drag/resize/rotate gesture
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

  // Cancel any in-flight drag/resize/rotate if tool changes away from cursor
  useEffect(() => {
    if (activeTool !== 'cursor' && interactionRef.current) {
      endInteraction(false);
    }
  }, [activeTool, endInteraction]);

  const captureOriginMetrics = (
    targetEl: HTMLElement,
    image: ImageItem,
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
      const boxEl =
        (targetEl.closest('[data-board-image-selection-frame="true"]') as HTMLElement | null) ??
        (targetEl.closest('[data-board-image-id]') as HTMLElement | null);
      if (boxEl) {
        const boxRect = boxEl.getBoundingClientRect();
        const boxCenterClientX = boxRect.left + boxRect.width / 2;
        const boxCenterClientY = boxRect.top + boxRect.height / 2;
        cachedSurfaceLeft = boxCenterClientX - (image.x + image.width / 2);
        cachedSurfaceTop = boxCenterClientY - (image.y + image.height / 2);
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

  const startDrag = useCallback(
    (e: React.PointerEvent<HTMLDivElement>, image: ImageItem) => {
      if (activeTool !== 'cursor') return;
      if (e.pointerType === 'mouse' && e.button !== 0) return;

      e.stopPropagation();
      e.preventDefault();
      onSelectImage(image.id);

      const metrics = captureOriginMetrics(e.currentTarget, image, e.clientX, e.clientY);

      interactionRef.current = {
        mode: 'drag',
        imageId: image.id,
        pointerId: e.pointerId,
        ...metrics,
        startClientX: e.clientX,
        startClientY: e.clientY,
        lastClientX: e.clientX,
        lastClientY: e.clientY,
        shiftKey: e.shiftKey,
        initialTransform: toImageTransform(image),
        moved: false,
      };
      setIsInteracting(true);
    },
    [activeTool, onSelectImage]
  );

  const startResize = useCallback(
    (e: React.PointerEvent<HTMLButtonElement>, image: ImageItem, corner: ResizeCorner) => {
      if (activeTool !== 'cursor') return;
      if (e.pointerType === 'mouse' && e.button !== 0) return;

      e.stopPropagation();
      e.preventDefault();

      const metrics = captureOriginMetrics(e.currentTarget, image, e.clientX, e.clientY);

      interactionRef.current = {
        mode: 'resize',
        imageId: image.id,
        pointerId: e.pointerId,
        ...metrics,
        startClientX: e.clientX,
        startClientY: e.clientY,
        lastClientX: e.clientX,
        lastClientY: e.clientY,
        shiftKey: e.shiftKey,
        initialTransform: toImageTransform(image),
        corner,
        moved: false,
      };
      setResizeModeHint(e.shiftKey ? 'free' : 'proportional');
      setIsInteracting(true);
    },
    [activeTool]
  );

  const startRotate = useCallback(
    (
      e: React.PointerEvent<HTMLButtonElement>,
      image: ImageItem,
      side: RotateHandleSide
    ) => {
      if (activeTool !== 'cursor') return;
      if (e.pointerType === 'mouse' && e.button !== 0) return;

      e.stopPropagation();
      e.preventDefault();

      const metrics = captureOriginMetrics(e.currentTarget, image, e.clientX, e.clientY);
      const initialTransform = toImageTransform(image);
      const centerX = initialTransform.x + initialTransform.width / 2;
      const centerY = initialTransform.y + initialTransform.height / 2;
      const startPointerAngleDeg =
        Math.atan2(metrics.startBoardY - centerY, metrics.startBoardX - centerX) *
        (180 / Math.PI);

      interactionRef.current = {
        mode: 'rotate',
        imageId: image.id,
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

  // Keep image items un-mutated during pure drag so BoardImageTile translates via GPU transform
  const singleDragOffset = useMemo(() => {
    if (!draftTransform) return null;
    const baseImg = images.find((img) => img.id === draftTransform.id);
    if (!baseImg) return null;
    const baseRot = normalizeRotationDeg(baseImg.rotation ?? 0);
    if (
      baseImg.width === draftTransform.transform.width &&
      baseImg.height === draftTransform.transform.height &&
      baseRot === draftTransform.transform.rotation
    ) {
      return {
        id: draftTransform.id,
        dx: draftTransform.transform.x - baseImg.x,
        dy: draftTransform.transform.y - baseImg.y,
      };
    }
    return null;
  }, [images, draftTransform]);

  const underlayImages = useMemo(() => {
    if (!draftTransform || singleDragOffset) return images;
    return images.map((img) =>
      img.id === draftTransform.id ? { ...img, ...draftTransform.transform } : img
    );
  }, [images, draftTransform, singleDragOffset]);

  const selectedIndex = useMemo(
    () =>
      selectedImageId !== null
        ? images.findIndex((img) => img.id === selectedImageId)
        : -1,
    [images, selectedImageId]
  );

  const selectedImage = useMemo(() => {
    if (selectedIndex < 0) return null;
    const base = images[selectedIndex];
    if (draftTransform && draftTransform.id === base.id) {
      return { ...base, ...draftTransform.transform };
    }
    return base;
  }, [images, selectedIndex, draftTransform]);

  return {
    resolvedImages: underlayImages,
    singleDragOffset,
    selectedImage,
    selectedIndex,
    resizeModeHint,
    isRotating,
    rotateSnapHint,
    lockedRotateSide,
    startDrag,
    startResize,
    startRotate,
  };
};

/* ───────────────────────── Underlay (Images) & Selection Overlay ───────────────────────── */

export const BoardImagesUnderlay: React.FC<{
  images: ImageItem[];
  selectedImageId: string | null;
  multiSelectedImageIds?: ReadonlySet<string> | null;
  groupDragOffset?: { dx: number; dy: number } | null;
  singleDragOffset?: { id: string; dx: number; dy: number } | null;
  interactive: boolean;
  strokeHoverCursor?: 'move' | 'pointer' | null;
  onImagePointerDown: (e: React.PointerEvent<HTMLDivElement>, image: ImageItem) => void;
}> = React.memo(({
  images,
  selectedImageId,
  multiSelectedImageIds = null,
  groupDragOffset = null,
  singleDragOffset = null,
  interactive,
  strokeHoverCursor = null,
  onImagePointerDown,
}) => {
  if (images.length === 0) return null;

  return (
    <div
      aria-label="Картинки на доске"
      className="absolute inset-0 z-[3] isolate pointer-events-none overflow-hidden"
    >
      {images.map((image, index) => {
        const isMultiSelected = Boolean(multiSelectedImageIds?.has(image.id));
        const isSelected = image.id === selectedImageId || isMultiSelected;
        const offsetX =
          isMultiSelected && groupDragOffset
            ? groupDragOffset.dx
            : singleDragOffset && singleDragOffset.id === image.id
            ? singleDragOffset.dx
            : 0;
        const offsetY =
          isMultiSelected && groupDragOffset
            ? groupDragOffset.dy
            : singleDragOffset && singleDragOffset.id === image.id
            ? singleDragOffset.dy
            : 0;

        return (
          <BoardImageTile
            key={image.id}
            image={image}
            zIndex={index + 1}
            isSelected={isSelected}
            interactive={interactive}
            strokeHoverCursor={strokeHoverCursor}
            dragOffsetX={offsetX}
            dragOffsetY={offsetY}
            onPointerDown={onImagePointerDown}
          />
        );
      })}
    </div>
  );
});

BoardImagesUnderlay.displayName = 'BoardImagesUnderlay';

const CORNER_HANDLES: Array<{
  corner: ResizeCorner;
  positionClass: string;
  ariaLabel: string;
}> = [
  {
    corner: 'nw',
    positionClass: '-top-3 -left-3',
    ariaLabel: 'Изменить размер за верхний левый угол',
  },
  {
    corner: 'ne',
    positionClass: '-top-3 -right-3',
    ariaLabel: 'Изменить размер за верхний правый угол',
  },
  {
    corner: 'sw',
    positionClass: '-bottom-3 -left-3',
    ariaLabel: 'Изменить размер за нижний левый угол',
  },
  {
    corner: 'se',
    positionClass: '-bottom-3 -right-3',
    ariaLabel: 'Изменить размер за нижний правый угол',
  },
];

export const BoardImageSelectionOverlay: React.FC<{
  image: ImageItem;
  layerIndex: number;
  totalImages: number;
  sheetWidth: number;
  resizeModeHint: 'proportional' | 'free' | null;
  isRotating?: boolean;
  rotateSnapHint?: boolean;
  lockedRotateSide?: RotateHandleSide | null;
  onStartResize: (
    e: React.PointerEvent<HTMLButtonElement>,
    image: ImageItem,
    corner: ResizeCorner
  ) => void;
  onStartRotate: (
    e: React.PointerEvent<HTMLButtonElement>,
    image: ImageItem,
    side: RotateHandleSide
  ) => void;
  onMoveLayer: (imageId: string, direction: 'forward' | 'backward') => void;
  onDuplicate: (imageId: string) => void;
  onDelete: (imageId: string) => void;
}> = React.memo(({
  image,
  layerIndex,
  totalImages,
  sheetWidth,
  resizeModeHint,
  isRotating = false,
  rotateSnapHint = false,
  lockedRotateSide = null,
  onStartResize,
  onStartRotate,
  onMoveLayer,
  onDuplicate,
  onDelete,
}) => {
  const canMoveBackward = layerIndex > 0;
  const canMoveForward = layerIndex < totalImages - 1;
  const rotation = normalizeRotationDeg(image.rotation ?? 0);

  const handleSide: RotateHandleSide = lockedRotateSide ?? pickRotateHandleSide(image);
  const bounds = getRotatedImageBounds(image);
  const handleWorldPt = getRotateHandleWorldPoint(image, handleSide);

  // Account for both the rotated image AABB and the protruding rotation handle
  const combinedTop = Math.min(bounds.minY, handleWorldPt.y - 16);
  const combinedBottom = Math.max(bounds.maxY, handleWorldPt.y + 16);
  const showToolbarBelow = combinedTop < 52;
  const toolbarTop = showToolbarBelow ? combinedBottom + 12 : combinedTop - 10;

  // Keep the upright floating toolbar horizontally inside the sheet
  const halfBar = Math.min(252, Math.max(0, sheetWidth / 2 - 8));
  const toolbarCenterX = Math.max(
    halfBar,
    Math.min(Math.max(halfBar, sheetWidth - halfBar), bounds.centerX)
  );

  // Live upright angle badge position right outside the rotation handle
  const rawAngleTipPt = getRotateHandleWorldPoint(image, handleSide, 30);
  const angleTipX = Math.max(
    48,
    Math.min(Math.max(48, sheetWidth - 48), rawAngleTipPt.x)
  );
  const angleTipY = Math.max(18, rawAngleTipPt.y);

  return (
    <div className="absolute inset-0 z-[20] pointer-events-none">
      {/* Rotated Selection Outline + 4 Corner Resize Handles + Rotation Handle */}
      <div
        data-board-image-selection-frame="true"
        style={{
          left: `${image.x}px`,
          top: `${image.y}px`,
          width: `${image.width}px`,
          height: `${image.height}px`,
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
          aria-label="Повернуть картинку"
          title="Потяните для поворота (Shift — шаг 15°)"
          onPointerDown={(e) => onStartRotate(e, image, handleSide)}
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
              onPointerDown={(e) => onStartResize(e, image, handle.corner)}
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

      {/* Upright Floating Action Bar for Selected Image (positioned in board coordinates) */}
      {!isRotating && (
        <div
          role="toolbar"
          aria-label="Действия с выбранной картинкой"
          onPointerDown={(e) => e.stopPropagation()}
          style={{
            left: `${toolbarCenterX}px`,
            top: `${toolbarTop}px`,
            transform: showToolbarBelow
              ? 'translateX(-50%)'
              : 'translate(-50%, -100%)',
          }}
          className="pointer-events-auto absolute bg-white/95 backdrop-blur-sm border border-zinc-200 rounded-lg shadow-[0_4px_16px_rgba(0,0,0,0.08)] px-1.5 py-1 flex items-center gap-1 whitespace-nowrap select-none"
        >
          <button
            type="button"
            disabled={!canMoveBackward}
            onClick={() => onMoveLayer(image.id, 'backward')}
            title="Переместить назад на слой"
            aria-label="Переместить назад на слой"
            className="h-7 px-2 rounded-md inline-flex items-center gap-1 text-xs font-medium text-zinc-700 hover:text-zinc-950 hover:bg-zinc-100 disabled:opacity-35 disabled:pointer-events-none transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <ArrowDown className="w-3.5 h-3.5" />
            <span>Назад</span>
          </button>

          <button
            type="button"
            disabled={!canMoveForward}
            onClick={() => onMoveLayer(image.id, 'forward')}
            title="Переместить вперёд на слой"
            aria-label="Переместить вперёд на слой"
            className="h-7 px-2 rounded-md inline-flex items-center gap-1 text-xs font-medium text-zinc-700 hover:text-zinc-950 hover:bg-zinc-100 disabled:opacity-35 disabled:pointer-events-none transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <ArrowUp className="w-3.5 h-3.5" />
            <span>Вперёд</span>
          </button>

          {totalImages > 1 && (
            <span className="px-1 text-[11px] text-zinc-400 font-mono-tabular">
              {layerIndex + 1}/{totalImages}
            </span>
          )}

          <div className="w-px h-4 bg-zinc-200 mx-0.5 shrink-0" aria-hidden="true" />

          <span className="px-1.5 text-[11px] text-zinc-500 font-mono-tabular">
            {Math.round(image.width)}×{Math.round(image.height)}
            {rotation !== 0 ? ` · ${formatRotationDeg(rotation)}` : ''}
            {resizeModeHint === 'free'
              ? ' · свободно'
              : resizeModeHint === 'proportional'
              ? ' · пропорц.'
              : ''}
          </span>

          <div className="w-px h-4 bg-zinc-200 mx-0.5 shrink-0" aria-hidden="true" />

          <button
            type="button"
            onClick={() => onDuplicate(image.id)}
            title="Дублировать картинку"
            aria-label="Дублировать картинку"
            className="h-7 px-2 rounded-md inline-flex items-center gap-1 text-xs font-medium text-zinc-700 hover:text-zinc-950 hover:bg-zinc-100 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Copy className="w-3.5 h-3.5" />
            <span>Дублировать</span>
          </button>

          <button
            type="button"
            onClick={() => onDelete(image.id)}
            title="Удалить картинку (Delete)"
            aria-label="Удалить картинку"
            className="h-7 px-2 rounded-md inline-flex items-center gap-1 text-xs font-medium text-zinc-600 hover:text-red-600 hover:bg-red-50 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Trash2 className="w-3.5 h-3.5" />
            <span>Удалить</span>
          </button>
        </div>
      )}
    </div>
  );
});

BoardImageSelectionOverlay.displayName = 'BoardImageSelectionOverlay';
