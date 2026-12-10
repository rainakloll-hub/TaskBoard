import { ImageItem } from './BoardImages';
import {
  getStrokeMetrics,
  isSelectableStroke,
  StrokeItem,
} from './BoardStrokeObjects';
import { TextItem } from './BoardTexts';
import {
  BoardSelection,
  clampGroupDragDelta,
  isSelectionEmpty,
} from './boardMultiSelection';
import {
  getRotatedImageBounds,
  normalizeRotationDeg,
  RotatedBounds,
  roundCoord,
} from './imageTransformGeometry';
import { createId } from './projectStorage';

/* ───────────────────────── Constants & Types ───────────────────────── */

export const BOARD_CLIPBOARD_MIME = 'application/x-list-board-clipboard';
export const DUPLICATE_OFFSET_PX = 20;

export interface BoardClipboardPayload {
  token: string;
  sourceBoardId: string;
  strokes: StrokeItem[];
  images: ImageItem[];
  texts: TextItem[];
  clipboardSynced: boolean;
  lastPasteBoardId: string | null;
  pasteCountOnBoard: number;
}

export interface ClonedBoardBatch {
  strokes: StrokeItem[];
  images: ImageItem[];
  texts: TextItem[];
  selection: BoardSelection;
  minSheetHeight: number;
}

/* ───────────────────────── Deep Clone Helpers ───────────────────────── */

let cloneSeq = 0;

const createUniqueCloneId = (prefix: string): string => {
  cloneSeq = (cloneSeq + 1) % 1_000_000;
  return `${createId(prefix)}_${cloneSeq.toString(36)}`;
};

const deepCloneStroke = (stroke: StrokeItem): StrokeItem => ({
  id: stroke.id,
  // Committed stroke point arrays are treated as immutable across transforms and eraser splits
  points: stroke.points,
  color: stroke.color,
  width: stroke.width,
  ...(stroke.tool !== undefined ? { tool: stroke.tool } : {}),
  ...(typeof stroke.opacity === 'number' ? { opacity: stroke.opacity } : {}),
  ...(stroke.layer !== undefined ? { layer: stroke.layer } : {}),
  ...(stroke.transform
    ? {
        transform: {
          x: stroke.transform.x,
          y: stroke.transform.y,
          width: stroke.transform.width,
          height: stroke.transform.height,
          rotation: normalizeRotationDeg(stroke.transform.rotation),
        },
      }
    : {}),
  ...(stroke.groupId ? { groupId: stroke.groupId } : {}),
});

const deepCloneImage = (image: ImageItem): ImageItem => ({
  id: image.id,
  src: image.src,
  x: image.x,
  y: image.y,
  width: image.width,
  height: image.height,
  rotation: normalizeRotationDeg(image.rotation ?? 0),
  ...(image.name !== undefined ? { name: image.name } : {}),
  ...(typeof image.naturalWidth === 'number' ? { naturalWidth: image.naturalWidth } : {}),
  ...(typeof image.naturalHeight === 'number' ? { naturalHeight: image.naturalHeight } : {}),
  ...(image.groupId ? { groupId: image.groupId } : {}),
});

const deepCloneText = (text: TextItem): TextItem => ({
  id: text.id,
  content: text.content,
  ...(text.richHtml ? { richHtml: text.richHtml } : {}),
  x: text.x,
  y: text.y,
  width: text.width,
  fontFamily: text.fontFamily,
  fontSize: text.fontSize,
  color: text.color,
  backgroundColor: text.backgroundColor,
  bold: text.bold,
  italic: text.italic,
  underline: text.underline,
  strikethrough: text.strikethrough,
  align: text.align,
  lineHeight: text.lineHeight,
  ...(text.groupId ? { groupId: text.groupId } : {}),
});

const estimateTextBlockHeight = (item: TextItem): number => {
  const rawLines = (item.content || '').split('\n');
  const approxCharsPerLine = Math.max(8, Math.floor((item.width - 24) / Math.max(6, item.fontSize * 0.56)));
  let visualLines = 0;
  for (let i = 0; i < rawLines.length; i += 1) {
    visualLines += Math.max(1, Math.ceil(rawLines[i].length / approxCharsPerLine));
  }
  const richPadding = item.richHtml ? Math.round(item.fontSize * 1.4) : 0;
  return Math.max(36, Math.round(Math.max(1, visualLines) * item.fontSize * item.lineHeight + 16 + richPadding));
};

const computePayloadUnionBounds = (
  strokes: readonly StrokeItem[],
  images: readonly ImageItem[],
  texts: readonly TextItem[]
): RotatedBounds | null => {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;

  const include = (bMinX: number, bMaxX: number, bMinY: number, bMaxY: number) => {
    if (bMinX < minX) minX = bMinX;
    if (bMaxX > maxX) maxX = bMaxX;
    if (bMinY < minY) minY = bMinY;
    if (bMaxY > maxY) maxY = bMaxY;
  };

  for (let i = 0; i < strokes.length; i += 1) {
    const s = strokes[i];
    if (!isSelectableStroke(s)) continue;
    const wb = getStrokeMetrics(s).worldBounds;
    include(wb.minX, wb.maxX, wb.minY, wb.maxY);
  }

  for (let i = 0; i < images.length; i += 1) {
    const img = images[i];
    const wb = getRotatedImageBounds(img);
    include(wb.minX, wb.maxX, wb.minY, wb.maxY);
  }

  for (let i = 0; i < texts.length; i += 1) {
    const txt = texts[i];
    const h = estimateTextBlockHeight(txt);
    include(txt.x, txt.x + txt.width, txt.y, txt.y + h);
  }

  if (!Number.isFinite(minX) || !Number.isFinite(minY)) {
    return null;
  }

  return {
    minX,
    maxX,
    minY,
    maxY,
    width: maxX - minX,
    height: maxY - minY,
    centerX: (minX + maxX) * 0.5,
    centerY: (minY + maxY) * 0.5,
  };
};

/* ───────────────────────── Public Clipboard & Instantiation API ───────────────────────── */

export const createClipboardPayloadFromSelection = (params: {
  selection: BoardSelection;
  strokes: readonly StrokeItem[];
  images: readonly ImageItem[];
  texts: readonly TextItem[];
  sourceBoardId: string;
}): BoardClipboardPayload | null => {
  const { selection, strokes, images, texts, sourceBoardId } = params;
  if (isSelectionEmpty(selection)) return null;

  const strokeSet = new Set(selection.strokeIds);
  const imageSet = new Set(selection.imageIds);
  const textSet = new Set(selection.textIds);

  const copiedStrokes: StrokeItem[] = [];
  for (let i = 0; i < strokes.length; i += 1) {
    const s = strokes[i];
    if (isSelectableStroke(s) && strokeSet.has(s.id)) {
      copiedStrokes.push(deepCloneStroke(s));
    }
  }

  const copiedImages: ImageItem[] = [];
  for (let i = 0; i < images.length; i += 1) {
    const img = images[i];
    if (imageSet.has(img.id)) {
      copiedImages.push(deepCloneImage(img));
    }
  }

  const copiedTexts: TextItem[] = [];
  for (let i = 0; i < texts.length; i += 1) {
    const txt = texts[i];
    if (textSet.has(txt.id)) {
      copiedTexts.push(deepCloneText(txt));
    }
  }

  if (copiedStrokes.length === 0 && copiedImages.length === 0 && copiedTexts.length === 0) {
    return null;
  }

  return {
    token: createUniqueCloneId('clip'),
    sourceBoardId,
    strokes: copiedStrokes,
    images: copiedImages,
    texts: copiedTexts,
    clipboardSynced: false,
    lastPasteBoardId: null,
    pasteCountOnBoard: 0,
  };
};

/**
 * Plain-text representation written alongside our custom MIME marker on Ctrl+C.
 * Always non-empty so the OS reliably replaces any older image in the system clipboard.
 */
export const getBoardClipboardPlainTextFallback = (
  payload: Pick<BoardClipboardPayload, 'texts'>
): string => {
  const nonEmptyTexts = payload.texts
    .map((t) => t.content.trim())
    .filter((content) => content.length > 0);
  if (nonEmptyTexts.length > 0) {
    return nonEmptyTexts.join('\n\n');
  }
  return '';
};

export const getBoardClipboardHtmlFallback = (
  payload: Pick<BoardClipboardPayload, 'texts'>
): string => {
  const richBlocks = payload.texts
    .map((t) => t.richHtml?.trim() ?? '')
    .filter((html) => html.length > 0);
  if (richBlocks.length === 0) return '';
  return richBlocks.join('<br>');
};

/**
 * Instantiates fresh clones from a clipboard payload or selection snapshot:
 * - Assigns unique new IDs to every object
 * - Remaps any multi-object groupId (>= 2 items) to a fresh independent groupId
 *   and strips orphan singleton groupIds
 * - Shifts all items uniformly by (offsetX, offsetY), gently keeping them inside the sheet horizontally
 */
export const instantiateClonedBoardObjects = (
  source: Pick<BoardClipboardPayload, 'strokes' | 'images' | 'texts'>,
  options: {
    offsetX?: number;
    offsetY?: number;
    sheetWidth: number;
  }
): ClonedBoardBatch | null => {
  const { strokes, images, texts } = source;
  if (strokes.length === 0 && images.length === 0 && texts.length === 0) {
    return null;
  }

  const rawDx = options.offsetX ?? DUPLICATE_OFFSET_PX;
  const rawDy = options.offsetY ?? DUPLICATE_OFFSET_PX;
  const unionBounds = computePayloadUnionBounds(strokes, images, texts);
  if (!unionBounds) return null;

  let dx = roundCoord(rawDx);
  let dy = roundCoord(Math.max(-unionBounds.minY, rawDy));

  const safeSheetWidth = Math.max(200, options.sheetWidth);
  const edgePad = 8;
  if (unionBounds.width <= safeSheetWidth - edgePad * 2) {
    const minDx = edgePad - unionBounds.minX;
    const maxDx = safeSheetWidth - edgePad - unionBounds.maxX;
    dx = roundCoord(Math.max(minDx, Math.min(maxDx, dx)));
  } else {
    const clamped = clampGroupDragDelta(unionBounds, dx, dy, safeSheetWidth);
    dx = clamped.dx;
    dy = clamped.dy;
  }

  // Count group membership within the copied subset so linked groups become independent linked groups
  const groupCounts = new Map<string, number>();
  for (const s of strokes) {
    if (s.groupId) groupCounts.set(s.groupId, (groupCounts.get(s.groupId) ?? 0) + 1);
  }
  for (const img of images) {
    if (img.groupId) groupCounts.set(img.groupId, (groupCounts.get(img.groupId) ?? 0) + 1);
  }
  for (const txt of texts) {
    if (txt.groupId) groupCounts.set(txt.groupId, (groupCounts.get(txt.groupId) ?? 0) + 1);
  }

  const groupIdRemap = new Map<string, string>();
  for (const [oldGroupId, count] of groupCounts.entries()) {
    if (count >= 2) {
      groupIdRemap.set(oldGroupId, createUniqueCloneId('grp'));
    }
  }

  const mapGroupId = (oldGroupId?: string): string | undefined =>
    oldGroupId ? groupIdRemap.get(oldGroupId) : undefined;

  let maxBottom = 0;

  const newStrokes: StrokeItem[] = strokes.map((s) => {
    const cloned = deepCloneStroke(s);
    const initialTransform = getStrokeMetrics(cloned).transform;
    const nextTransform = {
      x: roundCoord(initialTransform.x + dx),
      y: roundCoord(initialTransform.y + dy),
      width: initialTransform.width,
      height: initialTransform.height,
      rotation: normalizeRotationDeg(initialTransform.rotation),
    };
    const bounds = getRotatedImageBounds(nextTransform);
    if (bounds.maxY > maxBottom) maxBottom = bounds.maxY;

    const nextGroupId = mapGroupId(cloned.groupId);
    const { groupId: _oldGroup, ...rest } = cloned;
    return {
      ...rest,
      id: createUniqueCloneId('stk'),
      transform: nextTransform,
      ...(nextGroupId ? { groupId: nextGroupId } : {}),
    };
  });

  const newImages: ImageItem[] = images.map((img) => {
    const cloned = deepCloneImage(img);
    const nextX = roundCoord(cloned.x + dx);
    const nextY = roundCoord(Math.max(0, cloned.y + dy));
    const nextGroupId = mapGroupId(cloned.groupId);
    const { groupId: _oldGroup, ...rest } = cloned;
    const nextImg: ImageItem = {
      ...rest,
      id: createUniqueCloneId('img'),
      x: nextX,
      y: nextY,
      ...(nextGroupId ? { groupId: nextGroupId } : {}),
    };
    const bounds = getRotatedImageBounds(nextImg);
    if (bounds.maxY > maxBottom) maxBottom = bounds.maxY;
    return nextImg;
  });

  const newTexts: TextItem[] = texts.map((txt) => {
    const cloned = deepCloneText(txt);
    const nextX = roundCoord(cloned.x + dx);
    const nextY = roundCoord(Math.max(0, cloned.y + dy));
    const nextGroupId = mapGroupId(cloned.groupId);
    const { groupId: _oldGroup, ...rest } = cloned;
    const nextTxt: TextItem = {
      ...rest,
      id: createUniqueCloneId('txt'),
      x: nextX,
      y: nextY,
      ...(nextGroupId ? { groupId: nextGroupId } : {}),
    };
    const estBottom = nextTxt.y + estimateTextBlockHeight(nextTxt) + 40;
    if (estBottom > maxBottom) maxBottom = estBottom;
    return nextTxt;
  });

  return {
    strokes: newStrokes,
    images: newImages,
    texts: newTexts,
    selection: {
      strokeIds: newStrokes.map((s) => s.id),
      imageIds: newImages.map((img) => img.id),
      textIds: newTexts.map((txt) => txt.id),
    },
    minSheetHeight: Math.ceil(maxBottom + 160),
  };
};
