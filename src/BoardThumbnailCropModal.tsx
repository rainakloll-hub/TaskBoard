import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Check, ClipboardPaste, Crop, X } from 'lucide-react';

export const THUMBNAIL_MAX_SIZE = 128;
const THUMBNAIL_QUALITY = 0.84;
const MIN_CROP_SIZE = 32;

export interface PendingThumbnailCrop {
  boardId: string;
  boardName: string;
  src: string;
  img: HTMLImageElement;
  naturalWidth: number;
  naturalHeight: number;
  mimeType: string;
}

interface CropSquare {
  x: number;
  y: number;
  size: number;
}

type DragMode =
  | { kind: 'move'; startImgX: number; startImgY: number; startCrop: CropSquare }
  | { kind: 'nw' | 'ne' | 'sw' | 'se'; startCrop: CropSquare };

export const readBlobAsDataUrl = (blob: Blob): Promise<string> =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        resolve(reader.result);
      } else {
        reject(new Error('Не удалось прочитать изображение из буфера обмена.'));
      }
    };
    reader.onerror = () => reject(new Error('Ошибка чтения изображения из буфера обмена.'));
    reader.readAsDataURL(blob);
  });

export const loadImageFromDataUrl = (src: string): Promise<HTMLImageElement> =>
  new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Изображение в буфере обмена повреждено или не поддерживается.'));
    img.src = src;
  });

const encodeCanvasToCompactDataUrl = (
  canvas: HTMLCanvasElement,
  mimeType: string
): string => {
  try {
    const webp = canvas.toDataURL('image/webp', THUMBNAIL_QUALITY);
    if (webp.startsWith('data:image/webp')) {
      return webp;
    }
  } catch {
    // Fallback below
  }

  const isOpaqueSource =
    mimeType === 'image/jpeg' || mimeType === 'image/jpg' || mimeType === 'image/bmp';
  if (isOpaqueSource) {
    return canvas.toDataURL('image/jpeg', THUMBNAIL_QUALITY);
  }

  const png = canvas.toDataURL('image/png');
  if (png.length <= 45_000) {
    return png;
  }

  const flatCanvas = document.createElement('canvas');
  flatCanvas.width = canvas.width;
  flatCanvas.height = canvas.height;
  const flatCtx = flatCanvas.getContext('2d');
  if (!flatCtx) return png;
  flatCtx.fillStyle = '#FFFFFF';
  flatCtx.fillRect(0, 0, canvas.width, canvas.height);
  flatCtx.drawImage(canvas, 0, 0);
  return flatCanvas.toDataURL('image/jpeg', THUMBNAIL_QUALITY);
};

export const encodeSmallThumbnailDirect = (
  img: HTMLImageElement,
  naturalWidth: number,
  naturalHeight: number,
  mimeType: string
): string => {
  const width = Math.max(1, Math.min(THUMBNAIL_MAX_SIZE, Math.round(naturalWidth)));
  const height = Math.max(1, Math.min(THUMBNAIL_MAX_SIZE, Math.round(naturalHeight)));
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Не удалось подготовить иконку доски.');
  }
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, 0, 0, width, height);
  return encodeCanvasToCompactDataUrl(canvas, mimeType);
};

export const renderCroppedThumbnail = (
  img: HTMLImageElement,
  crop: CropSquare,
  mimeType: string
): string => {
  const outputSide = Math.max(1, Math.min(THUMBNAIL_MAX_SIZE, Math.round(crop.size)));
  const canvas = document.createElement('canvas');
  canvas.width = outputSide;
  canvas.height = outputSide;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Не удалось обрезать иконку доски.');
  }
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(
    img,
    crop.x,
    crop.y,
    crop.size,
    crop.size,
    0,
    0,
    outputSide,
    outputSide
  );
  return encodeCanvasToCompactDataUrl(canvas, mimeType);
};

const clamp = (value: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, value));

const computeInitialCrop = (naturalWidth: number, naturalHeight: number): CropSquare => {
  const minSide = Math.min(naturalWidth, naturalHeight);
  const preferredSize =
    minSide <= 280 ? minSide : clamp(Math.round(minSide * 0.42), THUMBNAIL_MAX_SIZE, minSide);
  return {
    x: Math.round((naturalWidth - preferredSize) / 2),
    y: Math.round((naturalHeight - preferredSize) / 2),
    size: preferredSize,
  };
};

export interface BoardThumbnailCropModalProps {
  pending: PendingThumbnailCrop;
  onConfirm: (dataUrl: string) => void;
  onCancel: () => void;
  onReplaceFromPaste?: (blob: Blob) => void;
}

export const BoardThumbnailCropModal: React.FC<BoardThumbnailCropModalProps> = ({
  pending,
  onConfirm,
  onCancel,
  onReplaceFromPaste,
}) => {
  const { naturalWidth, naturalHeight } = pending;
  const maxCropSize = Math.max(1, Math.min(naturalWidth, naturalHeight));
  const minCropSize = Math.min(MIN_CROP_SIZE, maxCropSize);

  const [crop, setCrop] = useState<CropSquare>(() =>
    computeInitialCrop(naturalWidth, naturalHeight)
  );
  const [viewportSize, setViewportSize] = useState(() => ({
    width: typeof window !== 'undefined' ? window.innerWidth : 1280,
    height: typeof window !== 'undefined' ? window.innerHeight : 800,
  }));

  const stageRef = useRef<HTMLDivElement | null>(null);
  const previewCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const dragModeRef = useRef<DragMode | null>(null);
  const cropRef = useRef<CropSquare>(crop);
  cropRef.current = crop;

  // Reset crop whenever a new image is loaded into the modal
  useEffect(() => {
    setCrop(computeInitialCrop(pending.naturalWidth, pending.naturalHeight));
  }, [pending.src, pending.naturalWidth, pending.naturalHeight]);

  // Track window resize so full screenshot always fits comfortably
  useEffect(() => {
    const handleResize = () => {
      setViewportSize({ width: window.innerWidth, height: window.innerHeight });
    };
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, []);

  // Compute displayed image size maintaining aspect ratio inside modal bounds
  const { displayWidth, displayHeight, scale } = useMemo(() => {
    const maxW = Math.max(260, Math.min(760, viewportSize.width - 80));
    const maxH = Math.max(220, Math.min(460, viewportSize.height - 260));
    const nextScale = Math.min(maxW / naturalWidth, maxH / naturalHeight, 1);
    return {
      displayWidth: Math.max(1, Math.round(naturalWidth * nextScale)),
      displayHeight: Math.max(1, Math.round(naturalHeight * nextScale)),
      scale: nextScale,
    };
  }, [naturalWidth, naturalHeight, viewportSize.height, viewportSize.width]);

  // Draw live 64x64 preview canvas whenever crop changes
  useEffect(() => {
    const canvas = previewCanvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(
      pending.img,
      crop.x,
      crop.y,
      crop.size,
      crop.size,
      0,
      0,
      canvas.width,
      canvas.height
    );
  }, [crop, pending.img]);

  const handleConfirmClick = useCallback(() => {
    const dataUrl = renderCroppedThumbnail(pending.img, cropRef.current, pending.mimeType);
    onConfirm(dataUrl);
  }, [onConfirm, pending.img, pending.mimeType]);

  // Keyboard shortcuts (Escape / Enter) + capture Ctrl+V so it never leaks to canvas
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onCancel();
      } else if (event.key === 'Enter') {
        event.preventDefault();
        event.stopPropagation();
        handleConfirmClick();
      }
    };

    const handleCapturePaste = (event: ClipboardEvent) => {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (!onReplaceFromPaste || !event.clipboardData) return;

      const items = event.clipboardData.items;
      if (items) {
        for (let i = 0; i < items.length; i += 1) {
          const item = items[i];
          if (item.kind === 'file' && item.type.startsWith('image/')) {
            const file = item.getAsFile();
            if (file) {
              onReplaceFromPaste(file);
              return;
            }
          }
        }
      }
      const files = event.clipboardData.files;
      if (files) {
        for (let i = 0; i < files.length; i += 1) {
          const file = files[i];
          if (file && file.type.startsWith('image/')) {
            onReplaceFromPaste(file);
            return;
          }
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown, { capture: true });
    window.addEventListener('paste', handleCapturePaste, { capture: true });
    return () => {
      window.removeEventListener('keydown', handleKeyDown, { capture: true });
      window.removeEventListener('paste', handleCapturePaste, { capture: true });
    };
  }, [handleConfirmClick, onCancel, onReplaceFromPaste]);

  const clientToImageCoords = useCallback(
    (clientX: number, clientY: number): { imgX: number; imgY: number } | null => {
      const stage = stageRef.current;
      if (!stage) return null;
      const rect = stage.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return null;
      return {
        imgX: ((clientX - rect.left) / rect.width) * naturalWidth,
        imgY: ((clientY - rect.top) / rect.height) * naturalHeight,
      };
    },
    [naturalHeight, naturalWidth]
  );

  const handleStagePointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    const coords = clientToImageCoords(event.clientX, event.clientY);
    if (!coords) return;

    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);

    const current = cropRef.current;
    const insideBox =
      coords.imgX >= current.x &&
      coords.imgX <= current.x + current.size &&
      coords.imgY >= current.y &&
      coords.imgY <= current.y + current.size;

    if (insideBox) {
      dragModeRef.current = {
        kind: 'move',
        startImgX: coords.imgX,
        startImgY: coords.imgY,
        startCrop: current,
      };
    } else {
      // Click anywhere on the screenshot to immediately center & drag the crop box there
      const centered: CropSquare = {
        x: clamp(coords.imgX - current.size / 2, 0, naturalWidth - current.size),
        y: clamp(coords.imgY - current.size / 2, 0, naturalHeight - current.size),
        size: current.size,
      };
      setCrop(centered);
      cropRef.current = centered;
      dragModeRef.current = {
        kind: 'move',
        startImgX: coords.imgX,
        startImgY: coords.imgY,
        startCrop: centered,
      };
    }
  };

  const handleCornerPointerDown = (
    event: React.PointerEvent<HTMLButtonElement>,
    corner: 'nw' | 'ne' | 'sw' | 'se'
  ) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    stageRef.current?.setPointerCapture(event.pointerId);
    dragModeRef.current = {
      kind: corner,
      startCrop: cropRef.current,
    };
  };

  const handleStagePointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const mode = dragModeRef.current;
    if (!mode) return;
    const coords = clientToImageCoords(event.clientX, event.clientY);
    if (!coords) return;

    if (mode.kind === 'move') {
      const dx = coords.imgX - mode.startImgX;
      const dy = coords.imgY - mode.startImgY;
      setCrop({
        x: clamp(mode.startCrop.x + dx, 0, naturalWidth - mode.startCrop.size),
        y: clamp(mode.startCrop.y + dy, 0, naturalHeight - mode.startCrop.size),
        size: mode.startCrop.size,
      });
      return;
    }

    const { startCrop } = mode;
    if (mode.kind === 'nw') {
      const anchorX = startCrop.x + startCrop.size;
      const anchorY = startCrop.y + startCrop.size;
      const maxAllowed = Math.min(anchorX, anchorY);
      const nextSize = clamp(
        Math.max(anchorX - coords.imgX, anchorY - coords.imgY),
        minCropSize,
        maxAllowed
      );
      setCrop({ x: anchorX - nextSize, y: anchorY - nextSize, size: nextSize });
    } else if (mode.kind === 'ne') {
      const anchorX = startCrop.x;
      const anchorY = startCrop.y + startCrop.size;
      const maxAllowed = Math.min(naturalWidth - anchorX, anchorY);
      const nextSize = clamp(
        Math.max(coords.imgX - anchorX, anchorY - coords.imgY),
        minCropSize,
        maxAllowed
      );
      setCrop({ x: anchorX, y: anchorY - nextSize, size: nextSize });
    } else if (mode.kind === 'sw') {
      const anchorX = startCrop.x + startCrop.size;
      const anchorY = startCrop.y;
      const maxAllowed = Math.min(anchorX, naturalHeight - anchorY);
      const nextSize = clamp(
        Math.max(anchorX - coords.imgX, coords.imgY - anchorY),
        minCropSize,
        maxAllowed
      );
      setCrop({ x: anchorX - nextSize, y: anchorY, size: nextSize });
    } else if (mode.kind === 'se') {
      const anchorX = startCrop.x;
      const anchorY = startCrop.y;
      const maxAllowed = Math.min(naturalWidth - anchorX, naturalHeight - anchorY);
      const nextSize = clamp(
        Math.max(coords.imgX - anchorX, coords.imgY - anchorY),
        minCropSize,
        maxAllowed
      );
      setCrop({ x: anchorX, y: anchorY, size: nextSize });
    }
  };

  const handleStagePointerUp = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!dragModeRef.current) return;
    dragModeRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  const updateCropSizeCentered = useCallback(
    (nextRawSize: number) => {
      setCrop((prev) => {
        const nextSize = clamp(nextRawSize, minCropSize, maxCropSize);
        const centerX = prev.x + prev.size / 2;
        const centerY = prev.y + prev.size / 2;
        return {
          x: clamp(centerX - nextSize / 2, 0, naturalWidth - nextSize),
          y: clamp(centerY - nextSize / 2, 0, naturalHeight - nextSize),
          size: nextSize,
        };
      });
    },
    [maxCropSize, minCropSize, naturalHeight, naturalWidth]
  );

  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const handleWheel = (event: WheelEvent) => {
      event.preventDefault();
      const step = Math.max(8, Math.round(maxCropSize * 0.06));
      const delta = event.deltaY < 0 ? -step : step;
      updateCropSizeCentered(cropRef.current.size + delta);
    };
    stage.addEventListener('wheel', handleWheel, { passive: false });
    return () => stage.removeEventListener('wheel', handleWheel);
  }, [maxCropSize, updateCropSizeCentered]);

  const boxLeft = crop.x * scale;
  const boxTop = crop.y * scale;
  const boxSize = Math.max(12, crop.size * scale);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="thumbnail-crop-title"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onCancel();
      }}
      className="fixed inset-0 z-50 bg-zinc-950/50 backdrop-blur-[2px] flex items-center justify-center p-4"
    >
      <div className="bg-white border border-zinc-200 rounded-xl shadow-2xl w-full max-w-[820px] max-h-[92vh] flex flex-col overflow-hidden">
        {/* Header */}
        <div className="px-5 py-3.5 border-b border-zinc-200/80 flex items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <Crop className="w-4 h-4 text-zinc-600 shrink-0" />
              <h2
                id="thumbnail-crop-title"
                className="text-sm font-semibold text-zinc-950 truncate"
              >
                Выбор области для иконки — {pending.boardName}
              </h2>
            </div>
            <p className="text-xs text-zinc-500 mt-0.5">
              Перетащите квадрат на нужный фрагмент изображения и при необходимости измените его размер за углы
            </p>
          </div>
          <button
            type="button"
            onClick={onCancel}
            title="Закрыть"
            aria-label="Закрыть"
            className="p-1.5 rounded-md text-zinc-400 hover:text-zinc-900 hover:bg-zinc-100 transition-colors cursor-pointer shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Interactive Image Stage */}
        <div className="flex-1 min-h-0 bg-zinc-900/95 p-4 flex items-center justify-center overflow-hidden">
          <div
            ref={stageRef}
            onPointerDown={handleStagePointerDown}
            onPointerMove={handleStagePointerMove}
            onPointerUp={handleStagePointerUp}
            onPointerCancel={handleStagePointerUp}
            style={{ width: displayWidth, height: displayHeight }}
            className="relative overflow-hidden rounded select-none touch-none cursor-crosshair shadow-lg"
          >
            <img
              src={pending.src}
              alt="Изображение из буфера обмена"
              draggable={false}
              style={{ width: displayWidth, height: displayHeight }}
              className="block select-none pointer-events-none"
            />

            {/* Square Selection Frame with Darkened Outer Scrim */}
            <div
              style={{
                left: boxLeft,
                top: boxTop,
                width: boxSize,
                height: boxSize,
                boxShadow: '0 0 0 9999px rgba(9, 9, 11, 0.58)',
              }}
              className="absolute border-2 border-white shadow-sm cursor-move"
            >
              {/* Subtle rule-of-thirds guides */}
              <div
                aria-hidden="true"
                className="pointer-events-none absolute inset-0 grid grid-cols-3 grid-rows-3 opacity-35"
              >
                <div className="border-r border-b border-white/70" />
                <div className="border-r border-b border-white/70" />
                <div className="border-b border-white/70" />
                <div className="border-r border-b border-white/70" />
                <div className="border-r border-b border-white/70" />
                <div className="border-b border-white/70" />
                <div className="border-r border-white/70" />
                <div className="border-r border-white/70" />
                <div />
              </div>

              {/* Corner Resize Handles */}
              <button
                type="button"
                aria-label="Изменить размер за верхний левый угол"
                onPointerDown={(e) => handleCornerPointerDown(e, 'nw')}
                className="absolute -top-1.5 -left-1.5 w-3.5 h-3.5 rounded-sm bg-white border border-blue-600 shadow cursor-nwse-resize"
              />
              <button
                type="button"
                aria-label="Изменить размер за верхний правый угол"
                onPointerDown={(e) => handleCornerPointerDown(e, 'ne')}
                className="absolute -top-1.5 -right-1.5 w-3.5 h-3.5 rounded-sm bg-white border border-blue-600 shadow cursor-nesw-resize"
              />
              <button
                type="button"
                aria-label="Изменить размер за нижний левый угол"
                onPointerDown={(e) => handleCornerPointerDown(e, 'sw')}
                className="absolute -bottom-1.5 -left-1.5 w-3.5 h-3.5 rounded-sm bg-white border border-blue-600 shadow cursor-nesw-resize"
              />
              <button
                type="button"
                aria-label="Изменить размер за нижний правый угол"
                onPointerDown={(e) => handleCornerPointerDown(e, 'se')}
                className="absolute -bottom-1.5 -right-1.5 w-3.5 h-3.5 rounded-sm bg-white border border-blue-600 shadow cursor-nwse-resize"
              />
            </div>
          </div>
        </div>

        {/* Footer: Live Preview + Size Slider + Actions */}
        <div className="px-5 py-3.5 border-t border-zinc-200/80 bg-[#F8F9FA] flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-4 min-w-0">
            {/* Live Preview as it appears in Sidebar */}
            <div className="flex items-center gap-2 bg-white border border-zinc-200 rounded-md px-2 py-1.5 shadow-[0_1px_2px_rgba(0,0,0,0.03)] shrink-0">
              <canvas
                ref={previewCanvasRef}
                width={64}
                height={64}
                className="w-8 h-8 rounded-md border border-zinc-200/90 bg-zinc-50 shrink-0"
              />
              <div className="min-w-0 max-w-[130px]">
                <div className="text-xs font-medium text-zinc-900 truncate">
                  {pending.boardName}
                </div>
                <div className="text-[10px] text-zinc-400 font-mono-tabular">
                  {Math.round(crop.size)} × {Math.round(crop.size)} px
                </div>
              </div>
            </div>

            {maxCropSize > minCropSize && (
              <label className="flex items-center gap-2 text-xs text-zinc-600">
                <span className="whitespace-nowrap">Размер области</span>
                <input
                  type="range"
                  min={minCropSize}
                  max={maxCropSize}
                  value={Math.round(crop.size)}
                  onChange={(e) => updateCropSizeCentered(Number(e.target.value))}
                  className="w-28 sm:w-36 accent-blue-600 cursor-pointer"
                />
              </label>
            )}
          </div>

          <div className="flex items-center gap-2 ml-auto">
            <button
              type="button"
              onClick={onCancel}
              className="h-9 px-3.5 rounded-md border border-zinc-200 bg-white hover:bg-zinc-100 text-zinc-700 text-sm font-medium transition-colors cursor-pointer"
            >
              Отмена
            </button>
            <button
              type="button"
              onClick={handleConfirmClick}
              className="h-9 px-4 rounded-md bg-zinc-900 hover:bg-zinc-800 text-white text-sm font-medium inline-flex items-center gap-1.5 transition-colors cursor-pointer"
            >
              <Check className="w-4 h-4" />
              <span>Подтвердить</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

/* ───────────────────────── Fallback Ctrl+V Paste Modal ───────────────────────── */

export interface ClipboardPasteFallbackModalProps {
  boardName: string;
  onImageBlob: (blob: Blob) => void;
  onNoImagePasted: () => void;
  onCancel: () => void;
}

export const ClipboardPasteFallbackModal: React.FC<ClipboardPasteFallbackModalProps> = ({
  boardName,
  onImageBlob,
  onNoImagePasted,
  onCancel,
}) => {
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onCancel();
      }
    };

    const handleCapturePaste = (event: ClipboardEvent) => {
      event.preventDefault();
      event.stopImmediatePropagation();

      const dt = event.clipboardData;
      if (dt?.items) {
        for (let i = 0; i < dt.items.length; i += 1) {
          const item = dt.items[i];
          if (item.kind === 'file' && item.type.startsWith('image/')) {
            const file = item.getAsFile();
            if (file) {
              onImageBlob(file);
              return;
            }
          }
        }
      }

      if (dt?.files) {
        for (let i = 0; i < dt.files.length; i += 1) {
          const file = dt.files[i];
          if (file && file.type.startsWith('image/')) {
            onImageBlob(file);
            return;
          }
        }
      }

      onNoImagePasted();
    };

    window.addEventListener('keydown', handleKeyDown, { capture: true });
    window.addEventListener('paste', handleCapturePaste, { capture: true });
    return () => {
      window.removeEventListener('keydown', handleKeyDown, { capture: true });
      window.removeEventListener('paste', handleCapturePaste, { capture: true });
    };
  }, [onCancel, onImageBlob, onNoImagePasted]);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="paste-icon-fallback-title"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onCancel();
      }}
      className="fixed inset-0 z-50 bg-zinc-950/45 backdrop-blur-[2px] flex items-center justify-center p-4"
    >
      <div className="bg-white border border-zinc-200 rounded-xl shadow-xl w-full max-w-sm p-5 space-y-4">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <div className="w-9 h-9 rounded-lg bg-zinc-100 border border-zinc-200 flex items-center justify-center text-zinc-700 shrink-0">
              <ClipboardPaste className="w-4 h-4" />
            </div>
            <div>
              <h2
                id="paste-icon-fallback-title"
                className="text-sm font-semibold text-zinc-950"
              >
                Вставка иконки из буфера
              </h2>
              <p className="text-xs text-zinc-500 truncate max-w-[220px]">{boardName}</p>
            </div>
          </div>
          <button
            type="button"
            onClick={onCancel}
            aria-label="Закрыть"
            className="p-1 rounded-md text-zinc-400 hover:text-zinc-900 hover:bg-zinc-100 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <p className="text-sm text-zinc-600 leading-relaxed">
          Браузер ограничил прямой доступ к буферу обмена. Нажмите{' '}
          <kbd className="px-1.5 py-0.5 text-xs font-mono bg-zinc-100 border border-zinc-300 rounded text-zinc-800">
            Ctrl+V
          </kbd>{' '}
          (или{' '}
          <kbd className="px-1.5 py-0.5 text-xs font-mono bg-zinc-100 border border-zinc-300 rounded text-zinc-800">
            ⌘V
          </kbd>
          ), чтобы вставить скриншот.
        </p>

        <div className="flex justify-end">
          <button
            type="button"
            onClick={onCancel}
            className="h-8 px-3 rounded-md border border-zinc-200 bg-white hover:bg-zinc-100 text-zinc-700 text-xs font-medium cursor-pointer"
          >
            Отмена
          </button>
        </div>
      </div>
    </div>
  );
};
