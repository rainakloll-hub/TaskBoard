import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, ImageOff, Trash2 } from 'lucide-react';

/* ───────────────────────── Image Types & Normalization ───────────────────────── */

export interface ImageItem {
  id: string;
  src: string;
  x: number;
  y: number;
  width: number;
  height: number;
  name?: string;
  naturalWidth?: number;
  naturalHeight?: number;
}

export type ResizeCorner = 'nw' | 'ne' | 'sw' | 'se';

export interface LoadedImageAsset {
  src: string;
  naturalWidth: number;
  naturalHeight: number;
  name?: string;
}

const MIN_IMAGE_SIZE = 32;
const MAX_STORED_DIMENSION = 1920;
const LARGE_FILE_BYTES = 1_500_000;

const createImageId = () =>
  `img_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;

const roundCoord = (value: number): number => Math.round(value * 10) / 10;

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

  return {
    id: typeof img.id === 'string' && img.id.trim() ? img.id : createImageId(),
    src: img.src,
    x,
    y,
    width,
    height,
    name: typeof img.name === 'string' && img.name.trim() ? img.name.trim() : undefined,
    naturalWidth:
      typeof img.naturalWidth === 'number' && Number.isFinite(img.naturalWidth) && img.naturalWidth > 0
        ? Math.round(img.naturalWidth)
        : undefined,
    naturalHeight:
      typeof img.naturalHeight === 'number' && Number.isFinite(img.naturalHeight) && img.naturalHeight > 0
        ? Math.round(img.naturalHeight)
        : undefined,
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

const optimizeImageIfHuge = (
  img: HTMLImageElement,
  originalDataUrl: string,
  mimeType: string,
  byteSize: number
): string => {
  // Keep vector SVGs and potentially animated GIFs untouched
  if (mimeType === 'image/svg+xml' || mimeType === 'image/gif') {
    return originalDataUrl;
  }

  const nw = img.naturalWidth;
  const nh = img.naturalHeight;
  const maxSide = Math.max(nw, nh);

  if (maxSide <= MAX_STORED_DIMENSION && byteSize <= LARGE_FILE_BYTES) {
    return originalDataUrl;
  }

  const scale = maxSide > MAX_STORED_DIMENSION ? MAX_STORED_DIMENSION / maxSide : 1;
  const targetW = Math.max(1, Math.round(nw * scale));
  const targetH = Math.max(1, Math.round(nh * scale));

  const canvas = document.createElement('canvas');
  canvas.width = targetW;
  canvas.height = targetH;
  const ctx = canvas.getContext('2d');
  if (!ctx) return originalDataUrl;

  ctx.drawImage(img, 0, 0, targetW, targetH);

  // Preserve transparency for PNG/WebP; use high-quality JPEG for opaque photos
  const outputMime =
    mimeType === 'image/jpeg' || mimeType === 'image/jpg' ? 'image/jpeg' : 'image/webp';
  try {
    const encoded = canvas.toDataURL(outputMime, 0.88);
    return encoded.length < originalDataUrl.length ? encoded : originalDataUrl;
  } catch {
    return originalDataUrl;
  }
};

export const loadImageAssetFromFile = async (file: File): Promise<LoadedImageAsset> => {
  const dataUrl = await readBlobAsDataUrl(file);
  const img = await loadHtmlImage(dataUrl);
  const naturalWidth = Math.max(1, img.naturalWidth || 320);
  const naturalHeight = Math.max(1, img.naturalHeight || 240);
  const optimizedSrc = optimizeImageIfHuge(img, dataUrl, file.type, file.size);

  return {
    src: optimizedSrc,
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
    name: asset.name,
    naturalWidth: asset.naturalWidth,
    naturalHeight: asset.naturalHeight,
  };
};

/* ───────────────────────── Geometry & Resize Math ───────────────────────── */

interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

const computeResizedRect = (
  initial: Rect,
  corner: ResizeCorner,
  dx: number,
  dy: number,
  freeRatio: boolean
): Rect => {
  const isEast = corner === 'ne' || corner === 'se';
  const isSouth = corner === 'sw' || corner === 'se';

  const anchorX = isEast ? initial.x : initial.x + initial.width;
  const anchorY = isSouth ? initial.y : initial.y + initial.height;

  if (freeRatio) {
    let width = Math.max(MIN_IMAGE_SIZE, isEast ? initial.width + dx : initial.width - dx);
    let height = Math.max(MIN_IMAGE_SIZE, isSouth ? initial.height + dy : initial.height - dy);
    let x = isEast ? anchorX : anchorX - width;
    let y = isSouth ? anchorY : anchorY - height;

    if (y < 0) {
      y = 0;
      height = Math.max(MIN_IMAGE_SIZE, anchorY);
    }

    return {
      x: roundCoord(x),
      y: roundCoord(y),
      width: roundCoord(width),
      height: roundCoord(height),
    };
  }

  // Proportional resize (default)
  const rawW = isEast ? initial.width + dx : initial.width - dx;
  const rawH = isSouth ? initial.height + dy : initial.height - dy;

  const scaleX = rawW / initial.width;
  const scaleY = rawH / initial.height;

  const chosenScale =
    Math.abs(scaleX - 1) >= Math.abs(scaleY - 1) ? scaleX : scaleY;

  const minScale = Math.max(MIN_IMAGE_SIZE / initial.width, MIN_IMAGE_SIZE / initial.height);
  let scale = Math.max(minScale, chosenScale);

  // Prevent growing past the top edge (y < 0) when dragging top handles
  if (!isSouth) {
    const maxScaleForTop = anchorY / initial.height;
    if (maxScaleForTop >= minScale) {
      scale = Math.min(scale, maxScaleForTop);
    }
  }

  const width = Math.max(MIN_IMAGE_SIZE, initial.width * scale);
  const height = Math.max(MIN_IMAGE_SIZE, initial.height * scale);
  const x = isEast ? anchorX : anchorX - width;
  const y = isSouth ? anchorY : Math.max(0, anchorY - height);

  return {
    x: roundCoord(x),
    y: roundCoord(y),
    width: roundCoord(width),
    height: roundCoord(height),
  };
};

/* ───────────────────────── Individual Image View ───────────────────────── */

interface BoardImageTileProps {
  image: ImageItem;
  zIndex: number;
  isSelected: boolean;
  interactive: boolean;
  onPointerDown: (e: React.PointerEvent<HTMLDivElement>, image: ImageItem) => void;
}

const BoardImageTile: React.FC<BoardImageTileProps> = React.memo(
  ({ image, zIndex, isSelected, interactive, onPointerDown }) => {
    const [loadFailed, setLoadFailed] = useState(false);

    useEffect(() => {
      setLoadFailed(false);
    }, [image.src]);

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
          zIndex,
          touchAction: interactive ? 'none' : 'auto',
        }}
        className={`group select-none ${
          interactive
            ? isSelected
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
  mode: 'drag' | 'resize';
  imageId: string;
  pointerId: number;
  startClientX: number;
  startClientY: number;
  lastClientX: number;
  lastClientY: number;
  shiftKey: boolean;
  initialRect: Rect;
  corner?: ResizeCorner;
  moved: boolean;
}

export interface BoardImagesProps {
  images: ImageItem[];
  selectedImageId: string | null;
  activeTool: 'cursor' | 'brush' | 'text';
  sheetWidth: number;
  sheetHeight: number;
  onSelectImage: (imageId: string | null) => void;
  onCommitImageTransform: (imageId: string, nextRect: Rect) => void;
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
  const [draftRect, setDraftRect] = useState<{ id: string; rect: Rect } | null>(null);
  const [resizeModeHint, setResizeModeHint] = useState<'proportional' | 'free' | null>(null);

  const interactionRef = useRef<InteractionState | null>(null);
  const draftRectRef = useRef<{ id: string; rect: Rect } | null>(null);
  draftRectRef.current = draftRect;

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

      const dx = clientX - state.startClientX;
      const dy = clientY - state.startClientY;

      if (!state.moved && Math.abs(dx) < 2 && Math.abs(dy) < 2) {
        return;
      }
      state.moved = true;

      let nextRect: Rect;
      if (state.mode === 'drag') {
        const minVisible = Math.min(48, state.initialRect.width);
        const minX = -state.initialRect.width + minVisible;
        const maxX = Math.max(0, sheetWidthRef.current - minVisible);
        nextRect = {
          x: roundCoord(Math.max(minX, Math.min(maxX, state.initialRect.x + dx))),
          y: roundCoord(Math.max(0, state.initialRect.y + dy)),
          width: state.initialRect.width,
          height: state.initialRect.height,
        };
      } else {
        setResizeModeHint(shiftKey ? 'free' : 'proportional');
        nextRect = computeResizedRect(
          state.initialRect,
          state.corner!,
          dx,
          dy,
          shiftKey
        );
      }

      const nextDraft = { id: state.imageId, rect: nextRect };
      draftRectRef.current = nextDraft;
      setDraftRect(nextDraft);

      // Grow sheet downward seamlessly if image reaches bottom edge
      const requiredHeight = Math.ceil(nextRect.y + nextRect.height + 160);
      if (requiredHeight > sheetHeightRef.current) {
        onRequestExpandSheet?.(requiredHeight);
      }
    },
    [onRequestExpandSheet]
  );

  const endInteraction = useCallback(
    (commit: boolean) => {
      const state = interactionRef.current;
      if (!state) return;
      interactionRef.current = null;
      setResizeModeHint(null);

      const finalDraft = draftRectRef.current;
      draftRectRef.current = null;
      setDraftRect(null);

      if (commit && state.moved && finalDraft && finalDraft.id === state.imageId) {
        onCommitImageTransform(state.imageId, finalDraft.rect);
      }
    },
    [onCommitImageTransform]
  );

  // Global pointer & Shift key listeners during active drag/resize
  useEffect(() => {
    const handlePointerMove = (e: PointerEvent) => {
      const state = interactionRef.current;
      if (!state || e.pointerId !== state.pointerId) return;
      e.preventDefault();
      applyInteractionAt(e.clientX, e.clientY, e.shiftKey);
    };

    const handlePointerUp = (e: PointerEvent) => {
      const state = interactionRef.current;
      if (!state || e.pointerId !== state.pointerId) return;
      endInteraction(true);
    };

    const handlePointerCancel = (e: PointerEvent) => {
      const state = interactionRef.current;
      if (!state || e.pointerId !== state.pointerId) return;
      endInteraction(false);
    };

    const handleShiftToggle = (e: KeyboardEvent) => {
      const state = interactionRef.current;
      if (!state || state.mode !== 'resize' || e.key !== 'Shift') return;
      applyInteractionAt(state.lastClientX, state.lastClientY, e.shiftKey);
    };

    window.addEventListener('pointermove', handlePointerMove, { passive: false });
    window.addEventListener('pointerup', handlePointerUp);
    window.addEventListener('pointercancel', handlePointerCancel);
    window.addEventListener('keydown', handleShiftToggle);
    window.addEventListener('keyup', handleShiftToggle);

    return () => {
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', handlePointerUp);
      window.removeEventListener('pointercancel', handlePointerCancel);
      window.removeEventListener('keydown', handleShiftToggle);
      window.removeEventListener('keyup', handleShiftToggle);
    };
  }, [applyInteractionAt, endInteraction]);

  // Cancel any in-flight drag/resize if tool changes away from cursor
  useEffect(() => {
    if (activeTool !== 'cursor' && interactionRef.current) {
      endInteraction(false);
    }
  }, [activeTool, endInteraction]);

  const startDrag = useCallback(
    (e: React.PointerEvent<HTMLDivElement>, image: ImageItem) => {
      if (activeTool !== 'cursor') return;
      if (e.pointerType === 'mouse' && e.button !== 0) return;

      e.stopPropagation();
      e.preventDefault();
      onSelectImage(image.id);

      interactionRef.current = {
        mode: 'drag',
        imageId: image.id,
        pointerId: e.pointerId,
        startClientX: e.clientX,
        startClientY: e.clientY,
        lastClientX: e.clientX,
        lastClientY: e.clientY,
        shiftKey: e.shiftKey,
        initialRect: {
          x: image.x,
          y: image.y,
          width: image.width,
          height: image.height,
        },
        moved: false,
      };
    },
    [activeTool, onSelectImage]
  );

  const startResize = useCallback(
    (e: React.PointerEvent<HTMLButtonElement>, image: ImageItem, corner: ResizeCorner) => {
      if (activeTool !== 'cursor') return;
      if (e.pointerType === 'mouse' && e.button !== 0) return;

      e.stopPropagation();
      e.preventDefault();

      interactionRef.current = {
        mode: 'resize',
        imageId: image.id,
        pointerId: e.pointerId,
        startClientX: e.clientX,
        startClientY: e.clientY,
        lastClientX: e.clientX,
        lastClientY: e.clientY,
        shiftKey: e.shiftKey,
        initialRect: {
          x: image.x,
          y: image.y,
          width: image.width,
          height: image.height,
        },
        corner,
        moved: false,
      };
      setResizeModeHint(e.shiftKey ? 'free' : 'proportional');
    },
    [activeTool]
  );

  const resolvedImages = images.map((img) =>
    draftRect && draftRect.id === img.id ? { ...img, ...draftRect.rect } : img
  );

  const selectedIndex =
    selectedImageId !== null
      ? resolvedImages.findIndex((img) => img.id === selectedImageId)
      : -1;
  const selectedImage = selectedIndex >= 0 ? resolvedImages[selectedIndex] : null;

  return {
    resolvedImages,
    selectedImage,
    selectedIndex,
    resizeModeHint,
    startDrag,
    startResize,
  };
};

/* ───────────────────────── Underlay (Images) & Selection Overlay ───────────────────────── */

export const BoardImagesUnderlay: React.FC<{
  images: ImageItem[];
  selectedImageId: string | null;
  interactive: boolean;
  onImagePointerDown: (e: React.PointerEvent<HTMLDivElement>, image: ImageItem) => void;
}> = ({ images, selectedImageId, interactive, onImagePointerDown }) => {
  if (images.length === 0) return null;

  return (
    <div
      aria-label="Картинки на доске"
      className="absolute inset-0 z-[1] isolate pointer-events-none overflow-hidden"
    >
      {images.map((image, index) => (
        <BoardImageTile
          key={image.id}
          image={image}
          zIndex={index + 1}
          isSelected={image.id === selectedImageId}
          interactive={interactive}
          onPointerDown={onImagePointerDown}
        />
      ))}
    </div>
  );
};

const CORNER_HANDLES: Array<{
  corner: ResizeCorner;
  cursor: string;
  positionClass: string;
  ariaLabel: string;
}> = [
  {
    corner: 'nw',
    cursor: 'cursor-nwse-resize',
    positionClass: '-top-3 -left-3',
    ariaLabel: 'Изменить размер за верхний левый угол',
  },
  {
    corner: 'ne',
    cursor: 'cursor-nesw-resize',
    positionClass: '-top-3 -right-3',
    ariaLabel: 'Изменить размер за верхний правый угол',
  },
  {
    corner: 'sw',
    cursor: 'cursor-nesw-resize',
    positionClass: '-bottom-3 -left-3',
    ariaLabel: 'Изменить размер за нижний левый угол',
  },
  {
    corner: 'se',
    cursor: 'cursor-nwse-resize',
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
  onStartResize: (
    e: React.PointerEvent<HTMLButtonElement>,
    image: ImageItem,
    corner: ResizeCorner
  ) => void;
  onMoveLayer: (imageId: string, direction: 'forward' | 'backward') => void;
  onDelete: (imageId: string) => void;
}> = ({
  image,
  layerIndex,
  totalImages,
  sheetWidth,
  resizeModeHint,
  onStartResize,
  onMoveLayer,
  onDelete,
}) => {
  const canMoveBackward = layerIndex > 0;
  const canMoveForward = layerIndex < totalImages - 1;
  const showToolbarBelow = image.y < 58;

  // Keep the floating toolbar horizontally inside the sheet
  const halfBar = Math.min(180, Math.max(0, sheetWidth / 2 - 8));
  const toolbarAnchorX = Math.max(
    halfBar,
    Math.min(sheetWidth - halfBar, image.x + image.width / 2)
  );
  const toolbarOffsetX = toolbarAnchorX - (image.x + image.width / 2);

  return (
    <div className="absolute inset-0 z-[20] pointer-events-none">
      {/* Selection Outline + 4 Corner Handles */}
      <div
        style={{
          left: `${image.x}px`,
          top: `${image.y}px`,
          width: `${image.width}px`,
          height: `${image.height}px`,
        }}
        className="absolute border-2 border-blue-600 pointer-events-none"
      >
        {CORNER_HANDLES.map((handle) => (
          <button
            key={handle.corner}
            type="button"
            aria-label={handle.ariaLabel}
            title="Потяните для изменения размера (Shift — свободно)"
            onPointerDown={(e) => onStartResize(e, image, handle.corner)}
            className={`pointer-events-auto absolute ${handle.positionClass} w-6 h-6 flex items-center justify-center ${handle.cursor} focus-visible:outline-none group`}
          >
            <span className="w-3 h-3 rounded-[3px] bg-white border-2 border-blue-600 shadow-xs transition-transform group-hover:scale-115" />
          </button>
        ))}

        {/* Floating Action Bar for Selected Image */}
        <div
          role="toolbar"
          aria-label="Действия с выбранной картинкой"
          onPointerDown={(e) => e.stopPropagation()}
          style={{
            left: '50%',
            transform: `translateX(calc(-50% + ${toolbarOffsetX}px))`,
          }}
          className={`pointer-events-auto absolute ${
            showToolbarBelow ? 'top-full mt-3' : 'bottom-full mb-3'
          } bg-white/95 backdrop-blur-sm border border-zinc-200 rounded-lg shadow-[0_4px_16px_rgba(0,0,0,0.08)] px-1.5 py-1 flex items-center gap-1 whitespace-nowrap select-none`}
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
            {resizeModeHint === 'free'
              ? ' · свободно'
              : resizeModeHint === 'proportional'
              ? ' · пропорц.'
              : ''}
          </span>

          <div className="w-px h-4 bg-zinc-200 mx-0.5 shrink-0" aria-hidden="true" />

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
      </div>
    </div>
  );
};
