import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Copy, Link2, Trash2, Unlink } from 'lucide-react';
import { ImageItem } from './BoardImages';
import {
  getStrokeMetrics,
  hitTestSingleStroke,
  isSelectableStroke,
  resolveStrokeLayer,
  StrokeItem,
  StrokeLayer,
  strokePointToWorldX,
  strokePointToWorldY,
} from './BoardStrokeObjects';
import { TextItem } from './BoardTexts';
import {
  getRotatedImageBounds,
  normalizeRotationDeg,
  RotatedBounds,
  roundCoord,
} from './imageTransformGeometry';
import { getStrokeLayerLiveZIndex, STROKE_LAYERS } from './StrokeStyleControls';

/* ───────────────────────── Selection & Group Types ───────────────────────── */

export type BoardObjectKind = 'stroke' | 'image' | 'text';

export interface BoardObjectRef {
  kind: BoardObjectKind;
  id: string;
}

export interface BoardSelection {
  strokeIds: string[];
  imageIds: string[];
  textIds: string[];
}

export interface MarqueeRect {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  width: number;
  height: number;
}

export interface SelectionItemHighlightBox {
  key: string;
  kind: BoardObjectKind;
  x: number;
  y: number;
  width: number;
  height: number;
  rotation: number;
}

export const EMPTY_BOARD_SELECTION: BoardSelection = {
  strokeIds: [],
  imageIds: [],
  textIds: [],
};

const DEG_TO_RAD = Math.PI / 180;

/* ───────────────────────── Selection Set Helpers ───────────────────────── */

export const getSelectionCount = (sel: BoardSelection): number =>
  sel.strokeIds.length + sel.imageIds.length + sel.textIds.length;

export const isSelectionEmpty = (sel: BoardSelection): boolean => getSelectionCount(sel) === 0;

const uniqueStrings = (list: readonly string[]): string[] => {
  if (list.length <= 1) return [...list];
  return Array.from(new Set(list));
};

export const areSelectionsEqual = (a: BoardSelection, b: BoardSelection): boolean => {
  if (
    a.strokeIds.length !== b.strokeIds.length ||
    a.imageIds.length !== b.imageIds.length ||
    a.textIds.length !== b.textIds.length
  ) {
    return false;
  }
  const bStrokes = new Set(b.strokeIds);
  for (const id of a.strokeIds) {
    if (!bStrokes.has(id)) return false;
  }
  const bImages = new Set(b.imageIds);
  for (const id of a.imageIds) {
    if (!bImages.has(id)) return false;
  }
  const bTexts = new Set(b.textIds);
  for (const id of a.textIds) {
    if (!bTexts.has(id)) return false;
  }
  return true;
};

export const isObjectInSelection = (sel: BoardSelection, ref: BoardObjectRef): boolean => {
  if (ref.kind === 'stroke') return sel.strokeIds.includes(ref.id);
  if (ref.kind === 'image') return sel.imageIds.includes(ref.id);
  return sel.textIds.includes(ref.id);
};

export const selectionFromSingle = (ref: BoardObjectRef): BoardSelection => {
  if (ref.kind === 'stroke') {
    return { strokeIds: [ref.id], imageIds: [], textIds: [] };
  }
  if (ref.kind === 'image') {
    return { strokeIds: [], imageIds: [ref.id], textIds: [] };
  }
  return { strokeIds: [], imageIds: [], textIds: [ref.id] };
};

export const mergeSelections = (a: BoardSelection, b: BoardSelection): BoardSelection => ({
  strokeIds: uniqueStrings([...a.strokeIds, ...b.strokeIds]),
  imageIds: uniqueStrings([...a.imageIds, ...b.imageIds]),
  textIds: uniqueStrings([...a.textIds, ...b.textIds]),
});

export const subtractSelections = (
  base: BoardSelection,
  toRemove: BoardSelection
): BoardSelection => {
  const rmStrokes = new Set(toRemove.strokeIds);
  const rmImages = new Set(toRemove.imageIds);
  const rmTexts = new Set(toRemove.textIds);
  return {
    strokeIds: base.strokeIds.filter((id) => !rmStrokes.has(id)),
    imageIds: base.imageIds.filter((id) => !rmImages.has(id)),
    textIds: base.textIds.filter((id) => !rmTexts.has(id)),
  };
};

export const pruneSelectionToBoard = (
  sel: BoardSelection,
  strokes: readonly StrokeItem[],
  images: readonly ImageItem[],
  texts: readonly TextItem[]
): BoardSelection => {
  if (isSelectionEmpty(sel)) return EMPTY_BOARD_SELECTION;
  const validStrokes = new Set<string>();
  for (const s of strokes) {
    if (isSelectableStroke(s)) validStrokes.add(s.id);
  }
  const validImages = new Set(images.map((img) => img.id));
  const validTexts = new Set(texts.map((txt) => txt.id));

  const next: BoardSelection = {
    strokeIds: uniqueStrings(sel.strokeIds.filter((id) => validStrokes.has(id))),
    imageIds: uniqueStrings(sel.imageIds.filter((id) => validImages.has(id))),
    textIds: uniqueStrings(sel.textIds.filter((id) => validTexts.has(id))),
  };
  return areSelectionsEqual(sel, next) ? sel : next;
};

/* ───────────────────────── Object Grouping (groupId) Logic ───────────────────────── */

export const getObjectGroupId = (
  ref: BoardObjectRef,
  strokes: readonly StrokeItem[],
  images: readonly ImageItem[],
  texts: readonly TextItem[]
): string | undefined => {
  if (ref.kind === 'stroke') {
    const found = strokes.find((s) => s.id === ref.id && isSelectableStroke(s));
    return found?.groupId;
  }
  if (ref.kind === 'image') {
    return images.find((img) => img.id === ref.id)?.groupId;
  }
  return texts.find((txt) => txt.id === ref.id)?.groupId;
};

export const getSelectionForGroupId = (
  groupId: string,
  strokes: readonly StrokeItem[],
  images: readonly ImageItem[],
  texts: readonly TextItem[]
): BoardSelection => {
  if (!groupId) return EMPTY_BOARD_SELECTION;
  return {
    strokeIds: strokes
      .filter((s) => isSelectableStroke(s) && s.groupId === groupId)
      .map((s) => s.id),
    imageIds: images.filter((img) => img.groupId === groupId).map((img) => img.id),
    textIds: texts.filter((txt) => txt.groupId === groupId).map((txt) => txt.id),
  };
};

export const getEffectiveUnitSelection = (
  ref: BoardObjectRef,
  strokes: readonly StrokeItem[],
  images: readonly ImageItem[],
  texts: readonly TextItem[]
): BoardSelection => {
  const groupId = getObjectGroupId(ref, strokes, images, texts);
  if (groupId) {
    const groupSel = getSelectionForGroupId(groupId, strokes, images, texts);
    if (getSelectionCount(groupSel) >= 2) {
      return groupSel;
    }
  }
  return selectionFromSingle(ref);
};

export const expandSelectionWithGroups = (
  sel: BoardSelection,
  strokes: readonly StrokeItem[],
  images: readonly ImageItem[],
  texts: readonly TextItem[]
): BoardSelection => {
  if (isSelectionEmpty(sel)) return EMPTY_BOARD_SELECTION;

  const strokeSet = new Set(sel.strokeIds);
  const imageSet = new Set(sel.imageIds);
  const textSet = new Set(sel.textIds);
  const touchedGroupIds = new Set<string>();

  for (const s of strokes) {
    if (isSelectableStroke(s) && strokeSet.has(s.id) && s.groupId) {
      touchedGroupIds.add(s.groupId);
    }
  }
  for (const img of images) {
    if (imageSet.has(img.id) && img.groupId) {
      touchedGroupIds.add(img.groupId);
    }
  }
  for (const txt of texts) {
    if (textSet.has(txt.id) && txt.groupId) {
      touchedGroupIds.add(txt.groupId);
    }
  }

  if (touchedGroupIds.size === 0) {
    return {
      strokeIds: Array.from(strokeSet),
      imageIds: Array.from(imageSet),
      textIds: Array.from(textSet),
    };
  }

  for (const s of strokes) {
    if (isSelectableStroke(s) && s.groupId && touchedGroupIds.has(s.groupId)) {
      strokeSet.add(s.id);
    }
  }
  for (const img of images) {
    if (img.groupId && touchedGroupIds.has(img.groupId)) {
      imageSet.add(img.id);
    }
  }
  for (const txt of texts) {
    if (txt.groupId && touchedGroupIds.has(txt.groupId)) {
      textSet.add(txt.id);
    }
  }

  return {
    strokeIds: Array.from(strokeSet),
    imageIds: Array.from(imageSet),
    textIds: Array.from(textSet),
  };
};

export const isSelectionContainingAll = (
  outer: BoardSelection,
  inner: BoardSelection
): boolean => {
  const sSet = new Set(outer.strokeIds);
  for (const id of inner.strokeIds) if (!sSet.has(id)) return false;
  const iSet = new Set(outer.imageIds);
  for (const id of inner.imageIds) if (!iSet.has(id)) return false;
  const tSet = new Set(outer.textIds);
  for (const id of inner.textIds) if (!tSet.has(id)) return false;
  return true;
};

export const toggleObjectInSelection = (
  current: BoardSelection,
  ref: BoardObjectRef,
  strokes: readonly StrokeItem[],
  images: readonly ImageItem[],
  texts: readonly TextItem[]
): BoardSelection => {
  const unit = getEffectiveUnitSelection(ref, strokes, images, texts);
  if (isSelectionContainingAll(current, unit)) {
    return subtractSelections(current, unit);
  }
  return mergeSelections(current, unit);
};

export interface SelectionGroupingStatus {
  count: number;
  allSameGroup: boolean;
  canGroup: boolean;
  canUngroup: boolean;
  sharedGroupId: string | null;
}

export const analyzeSelectionGrouping = (
  sel: BoardSelection,
  strokes: readonly StrokeItem[],
  images: readonly ImageItem[],
  texts: readonly TextItem[]
): SelectionGroupingStatus => {
  const strokeSet = new Set(sel.strokeIds);
  const imageSet = new Set(sel.imageIds);
  const textSet = new Set(sel.textIds);

  const itemGroups: Array<string | undefined> = [];
  for (const s of strokes) {
    if (isSelectableStroke(s) && strokeSet.has(s.id)) itemGroups.push(s.groupId);
  }
  for (const img of images) {
    if (imageSet.has(img.id)) itemGroups.push(img.groupId);
  }
  for (const txt of texts) {
    if (textSet.has(txt.id)) itemGroups.push(txt.groupId);
  }

  const count = itemGroups.length;
  if (count < 2) {
    return {
      count,
      allSameGroup: false,
      canGroup: false,
      canUngroup: false,
      sharedGroupId: null,
    };
  }

  const firstGroup = itemGroups[0];
  const allSameGroup = Boolean(firstGroup) && itemGroups.every((g) => g === firstGroup);
  const anyGrouped = itemGroups.some((g) => Boolean(g));

  return {
    count,
    allSameGroup,
    canGroup: !allSameGroup,
    canUngroup: anyGrouped,
    sharedGroupId: allSameGroup && firstGroup ? firstGroup : null,
  };
};

export const cleanupSingletonGroupIds = (
  strokes: StrokeItem[],
  images: ImageItem[],
  texts: TextItem[]
): { strokes: StrokeItem[]; images: ImageItem[]; texts: TextItem[] } => {
  const counts = new Map<string, number>();
  for (const s of strokes) {
    if (isSelectableStroke(s) && s.groupId) {
      counts.set(s.groupId, (counts.get(s.groupId) ?? 0) + 1);
    }
  }
  for (const img of images) {
    if (img.groupId) {
      counts.set(img.groupId, (counts.get(img.groupId) ?? 0) + 1);
    }
  }
  for (const txt of texts) {
    if (txt.groupId) {
      counts.set(txt.groupId, (counts.get(txt.groupId) ?? 0) + 1);
    }
  }

  let hasSingleton = false;
  for (const c of counts.values()) {
    if (c < 2) {
      hasSingleton = true;
      break;
    }
  }
  if (!hasSingleton) {
    return { strokes, images, texts };
  }

  const stripIfSingleton = <T extends { groupId?: string }>(items: T[]): T[] => {
    let changed = false;
    const next = items.map((item) => {
      if (item.groupId && (counts.get(item.groupId) ?? 0) < 2) {
        changed = true;
        const { groupId: _removed, ...rest } = item;
        return rest as T;
      }
      return item;
    });
    return changed ? next : items;
  };

  return {
    strokes: stripIfSingleton(strokes),
    images: stripIfSingleton(images),
    texts: stripIfSingleton(texts),
  };
};

export const applyLinkGroupToBoard = (
  sel: BoardSelection,
  newGroupId: string,
  strokes: StrokeItem[],
  images: ImageItem[],
  texts: TextItem[]
): { strokes: StrokeItem[]; images: ImageItem[]; texts: TextItem[] } | null => {
  const status = analyzeSelectionGrouping(sel, strokes, images, texts);
  if (status.count < 2 || status.allSameGroup) return null;

  const strokeSet = new Set(sel.strokeIds);
  const imageSet = new Set(sel.imageIds);
  const textSet = new Set(sel.textIds);

  const nextStrokes = strokes.map((s) =>
    isSelectableStroke(s) && strokeSet.has(s.id) ? { ...s, groupId: newGroupId } : s
  );
  const nextImages = images.map((img) =>
    imageSet.has(img.id) ? { ...img, groupId: newGroupId } : img
  );
  const nextTexts = texts.map((txt) =>
    textSet.has(txt.id) ? { ...txt, groupId: newGroupId } : txt
  );

  return cleanupSingletonGroupIds(nextStrokes, nextImages, nextTexts);
};

export const applyUnlinkGroupToBoard = (
  sel: BoardSelection,
  strokes: StrokeItem[],
  images: ImageItem[],
  texts: TextItem[]
): { strokes: StrokeItem[]; images: ImageItem[]; texts: TextItem[] } | null => {
  const strokeSet = new Set(sel.strokeIds);
  const imageSet = new Set(sel.imageIds);
  const textSet = new Set(sel.textIds);

  let changed = false;

  const nextStrokes = strokes.map((s) => {
    if (isSelectableStroke(s) && strokeSet.has(s.id) && s.groupId) {
      changed = true;
      const { groupId: _removed, ...rest } = s;
      return rest;
    }
    return s;
  });

  const nextImages = images.map((img) => {
    if (imageSet.has(img.id) && img.groupId) {
      changed = true;
      const { groupId: _removed, ...rest } = img;
      return rest;
    }
    return img;
  });

  const nextTexts = texts.map((txt) => {
    if (textSet.has(txt.id) && txt.groupId) {
      changed = true;
      const { groupId: _removed, ...rest } = txt;
      return rest;
    }
    return txt;
  });

  if (!changed) return null;
  return cleanupSingletonGroupIds(nextStrokes, nextImages, nextTexts);
};

export const deleteSelectedItemsFromBoard = (
  sel: BoardSelection,
  strokes: StrokeItem[],
  images: ImageItem[],
  texts: TextItem[]
): { strokes: StrokeItem[]; images: ImageItem[]; texts: TextItem[] } | null => {
  if (isSelectionEmpty(sel)) return null;

  const strokeSet = new Set(sel.strokeIds);
  const imageSet = new Set(sel.imageIds);
  const textSet = new Set(sel.textIds);

  const nextStrokes = strokes.filter((s) => !(isSelectableStroke(s) && strokeSet.has(s.id)));
  const nextImages = images.filter((img) => !imageSet.has(img.id));
  const nextTexts = texts.filter((txt) => !textSet.has(txt.id));

  if (
    nextStrokes.length === strokes.length &&
    nextImages.length === images.length &&
    nextTexts.length === texts.length
  ) {
    return null;
  }

  return cleanupSingletonGroupIds(nextStrokes, nextImages, nextTexts);
};

export const translateSelectedItemsOnBoard = (
  sel: BoardSelection,
  dx: number,
  dy: number,
  strokes: StrokeItem[],
  images: ImageItem[],
  texts: TextItem[]
): {
  strokes: StrokeItem[];
  images: ImageItem[];
  texts: TextItem[];
  minSheetHeight: number;
} | null => {
  const rDx = roundCoord(dx);
  const rDy = roundCoord(dy);
  if (rDx === 0 && rDy === 0) return null;
  if (isSelectionEmpty(sel)) return null;

  const strokeSet = new Set(sel.strokeIds);
  const imageSet = new Set(sel.imageIds);
  const textSet = new Set(sel.textIds);

  let changed = false;
  let maxBottom = 0;

  const nextStrokes = strokes.map((s) => {
    if (!isSelectableStroke(s) || !strokeSet.has(s.id)) return s;
    changed = true;
    const initial = getStrokeMetrics(s).transform;
    const nextTransform = {
      ...initial,
      x: roundCoord(initial.x + rDx),
      y: roundCoord(initial.y + rDy),
      rotation: normalizeRotationDeg(initial.rotation),
    };
    const bounds = getRotatedImageBounds(nextTransform);
    if (bounds.maxY > maxBottom) maxBottom = bounds.maxY;
    return {
      ...s,
      transform: nextTransform,
    };
  });

  const nextImages = images.map((img) => {
    if (!imageSet.has(img.id)) return img;
    changed = true;
    const nextImg: ImageItem = {
      ...img,
      x: roundCoord(img.x + rDx),
      y: roundCoord(img.y + rDy),
    };
    const bounds = getRotatedImageBounds(nextImg);
    if (bounds.maxY > maxBottom) maxBottom = bounds.maxY;
    return nextImg;
  });

  const nextTexts = texts.map((txt) => {
    if (!textSet.has(txt.id)) return txt;
    changed = true;
    const nextTxt: TextItem = {
      ...txt,
      x: roundCoord(txt.x + rDx),
      y: roundCoord(Math.max(0, txt.y + rDy)),
    };
    const estBottom = nextTxt.y + estimateTextHeightFallback(nextTxt) + 40;
    if (estBottom > maxBottom) maxBottom = estBottom;
    return nextTxt;
  });

  if (!changed) return null;
  return {
    strokes: nextStrokes,
    images: nextImages,
    texts: nextTexts,
    minSheetHeight: Math.ceil(maxBottom + 160),
  };
};

/* ───────────────────────── Zoom/Scroll-Aware Coordinates & Intersection Geometry ───────────────────────── */

export const getBoardPointFromClient = (
  surfaceEl: HTMLElement,
  clientX: number,
  clientY: number
): { x: number; y: number } => {
  const rect = surfaceEl.getBoundingClientRect();
  const scaleX = surfaceEl.offsetWidth > 0 ? rect.width / surfaceEl.offsetWidth : 1;
  const scaleY = surfaceEl.offsetHeight > 0 ? rect.height / surfaceEl.offsetHeight : 1;
  return {
    x: (clientX - rect.left) / (scaleX || 1),
    y: (clientY - rect.top) / (scaleY || 1),
  };
};

export const buildMarqueeRect = (
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  sheetWidth: number,
  sheetHeight: number
): MarqueeRect => {
  const clampedX1 = Math.max(0, Math.min(sheetWidth, x1));
  const clampedX2 = Math.max(0, Math.min(sheetWidth, x2));
  const clampedY1 = Math.max(0, Math.min(sheetHeight, y1));
  const clampedY2 = Math.max(0, Math.min(sheetHeight, y2));

  const minX = Math.min(clampedX1, clampedX2);
  const maxX = Math.max(clampedX1, clampedX2);
  const minY = Math.min(clampedY1, clampedY2);
  const maxY = Math.max(clampedY1, clampedY2);

  return {
    minX,
    minY,
    maxX,
    maxY,
    width: maxX - minX,
    height: maxY - minY,
  };
};

const estimateTextHeightFallback = (item: TextItem): number => {
  const rawLines = (item.content || '').split('\n');
  const approxCharsPerLine = Math.max(
    8,
    Math.floor((item.width - 24) / Math.max(6, item.fontSize * 0.56))
  );
  let visualLines = 0;
  for (let i = 0; i < rawLines.length; i += 1) {
    visualLines += Math.max(1, Math.ceil(rawLines[i].length / approxCharsPerLine));
  }
  const richPadding = item.richHtml ? Math.round(item.fontSize * 1.4) : 0;
  return Math.max(
    36,
    Math.round(Math.max(1, visualLines) * item.fontSize * item.lineHeight + 16 + richPadding)
  );
};

export const resolveTextBlockHeight = (
  item: TextItem,
  textHeights: Readonly<Record<string, number>>,
  _surfaceEl?: HTMLElement | null
): number => {
  const cached = textHeights[item.id];
  if (typeof cached === 'number' && cached > 0) {
    return Math.max(32, cached);
  }
  return estimateTextHeightFallback(item);
};

export const isPointInsideRotatedRect = (
  px: number,
  py: number,
  rect: { x: number; y: number; width: number; height: number; rotation?: number }
): boolean => {
  const cx = rect.x + rect.width / 2;
  const cy = rect.y + rect.height / 2;
  const dx = px - cx;
  const dy = py - cy;
  const rot = rect.rotation ?? 0;
  if (rot === 0) {
    return Math.abs(dx) <= rect.width / 2 && Math.abs(dy) <= rect.height / 2;
  }
  const rad = rot * DEG_TO_RAD;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const localX = dx * cos + dy * sin;
  const localY = -dx * sin + dy * cos;
  return Math.abs(localX) <= rect.width / 2 && Math.abs(localY) <= rect.height / 2;
};

/**
 * Exact 2D Separating Axis Theorem (SAT) intersection between a rotated rectangle (OBB)
 * and an axis-aligned marquee rectangle (AABB).
 */
export const doesRotatedRectIntersectAABB = (
  rect: { x: number; y: number; width: number; height: number; rotation?: number },
  box: MarqueeRect
): boolean => {
  const aabb = getRotatedImageBounds(rect);
  if (
    aabb.maxX < box.minX ||
    aabb.minX > box.maxX ||
    aabb.maxY < box.minY ||
    aabb.minY > box.maxY
  ) {
    return false;
  }

  const rot = normalizeRotationDeg(rect.rotation ?? 0);
  if (rot === 0) {
    return true;
  }

  const rad = rot * DEG_TO_RAD;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const absCos = Math.abs(cos);
  const absSin = Math.abs(sin);

  const boxCenterX = (box.minX + box.maxX) * 0.5;
  const boxCenterY = (box.minY + box.maxY) * 0.5;
  const boxHalfW = box.width * 0.5;
  const boxHalfH = box.height * 0.5;

  const dx = boxCenterX - aabb.centerX;
  const dy = boxCenterY - aabb.centerY;

  // Axis 3: image local X axis (cos, sin)
  const projLocalX = Math.abs(dx * cos + dy * sin);
  const maxLocalX = rect.width * 0.5 + boxHalfW * absCos + boxHalfH * absSin;
  if (projLocalX > maxLocalX) return false;

  // Axis 4: image local Y axis (-sin, cos)
  const projLocalY = Math.abs(-dx * sin + dy * cos);
  const maxLocalY = rect.height * 0.5 + boxHalfW * absSin + boxHalfH * absCos;
  if (projLocalY > maxLocalY) return false;

  return true;
};

export const doesTextIntersectAABB = (
  text: TextItem,
  height: number,
  box: MarqueeRect
): boolean =>
  !(
    text.x + text.width < box.minX ||
    text.x > box.maxX ||
    text.y + height < box.minY ||
    text.y > box.maxY
  );

const pointToRectDistanceSq = (px: number, py: number, box: MarqueeRect): number => {
  const dx = px < box.minX ? box.minX - px : px > box.maxX ? px - box.maxX : 0;
  const dy = py < box.minY ? box.minY - py : py > box.maxY ? py - box.maxY : 0;
  return dx * dx + dy * dy;
};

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
  const dx = px - (ax + t * abx);
  const dy = py - (ay + t * aby);
  return dx * dx + dy * dy;
};

const segmentIntersectsAABB = (
  ax: number,
  ay: number,
  bx: number,
  by: number,
  box: MarqueeRect
): boolean => {
  let t0 = 0;
  let t1 = 1;
  const dx = bx - ax;
  const dy = by - ay;

  const clip = (p: number, q: number): boolean => {
    if (Math.abs(p) <= 1e-9) {
      return q >= 0;
    }
    const r = q / p;
    if (p < 0) {
      if (r > t1) return false;
      if (r > t0) t0 = r;
    } else {
      if (r < t0) return false;
      if (r < t1) t1 = r;
    }
    return true;
  };

  return (
    clip(-dx, ax - box.minX) &&
    clip(dx, box.maxX - ax) &&
    clip(-dy, ay - box.minY) &&
    clip(dy, box.maxY - ay)
  );
};

export const doesStrokeIntersectAABB = (stroke: StrokeItem, box: MarqueeRect): boolean => {
  if (!isSelectableStroke(stroke)) return false;

  const m = getStrokeMetrics(stroke);
  const r = (Math.max(1, stroke.width || 3) * m.sWidth) / 2;

  if (
    m.worldBounds.maxX + r < box.minX ||
    m.worldBounds.minX - r > box.maxX ||
    m.worldBounds.maxY + r < box.minY ||
    m.worldBounds.minY - r > box.maxY
  ) {
    return false;
  }

  const rSq = r * r;
  const pts = stroke.points;
  const len = pts.length;

  let prevX = strokePointToWorldX(m, pts[0].x, pts[0].y);
  let prevY = strokePointToWorldY(m, pts[0].x, pts[0].y);

  if (pointToRectDistanceSq(prevX, prevY, box) <= rSq) {
    return true;
  }

  for (let i = 1; i < len; i += 1) {
    const currX = strokePointToWorldX(m, pts[i].x, pts[i].y);
    const currY = strokePointToWorldY(m, pts[i].x, pts[i].y);

    if (
      segmentIntersectsAABB(prevX, prevY, currX, currY, box) ||
      pointToRectDistanceSq(currX, currY, box) <= rSq ||
      pointToSegmentDistanceSq(box.minX, box.minY, prevX, prevY, currX, currY) <= rSq ||
      pointToSegmentDistanceSq(box.maxX, box.minY, prevX, prevY, currX, currY) <= rSq ||
      pointToSegmentDistanceSq(box.minX, box.maxY, prevX, prevY, currX, currY) <= rSq ||
      pointToSegmentDistanceSq(box.maxX, box.maxY, prevX, prevY, currX, currY) <= rSq
    ) {
      return true;
    }

    prevX = currX;
    prevY = currY;
  }

  return false;
};

export const findObjectsInMarquee = (
  box: MarqueeRect,
  strokes: readonly StrokeItem[],
  images: readonly ImageItem[],
  texts: readonly TextItem[],
  textHeights: Readonly<Record<string, number>>,
  surfaceEl?: HTMLElement | null
): BoardSelection => {
  const strokeIds: string[] = [];
  const imageIds: string[] = [];
  const textIds: string[] = [];

  for (let i = 0; i < strokes.length; i += 1) {
    const s = strokes[i];
    if (doesStrokeIntersectAABB(s, box)) {
      strokeIds.push(s.id);
    }
  }

  for (let i = 0; i < images.length; i += 1) {
    const img = images[i];
    if (doesRotatedRectIntersectAABB(img, box)) {
      imageIds.push(img.id);
    }
  }

  for (let i = 0; i < texts.length; i += 1) {
    const txt = texts[i];
    const h = resolveTextBlockHeight(txt, textHeights, surfaceEl);
    if (doesTextIntersectAABB(txt, h, box)) {
      textIds.push(txt.id);
    }
  }

  return expandSelectionWithGroups(
    { strokeIds, imageIds, textIds },
    strokes,
    images,
    texts
  );
};

export const hitTestTopmostTextAtPoint = (
  px: number,
  py: number,
  texts: readonly TextItem[],
  textHeights: Readonly<Record<string, number>>,
  surfaceEl?: HTMLElement | null
): TextItem | null => {
  for (let i = texts.length - 1; i >= 0; i -= 1) {
    const txt = texts[i];
    const h = resolveTextBlockHeight(txt, textHeights, surfaceEl);
    if (px >= txt.x && px <= txt.x + txt.width && py >= txt.y && py <= txt.y + h) {
      return txt;
    }
  }
  return null;
};

const hitTestStrokeInSingleLayer = (
  strokes: readonly StrokeItem[],
  px: number,
  py: number,
  layer: StrokeLayer
): StrokeItem | null => {
  for (let i = strokes.length - 1; i >= 0; i -= 1) {
    const s = strokes[i];
    if (!isSelectableStroke(s)) continue;
    if (resolveStrokeLayer(s) !== layer) continue;
    if (hitTestSingleStroke(s, px, py)) return s;
  }
  return null;
};

/**
 * Hit-tests the topmost object across all board z-planes:
 * 1. 'above-text' strokes -> 2. texts -> 3. 'below-text' strokes -> 4. rotated images -> 5. 'below-images' strokes
 */
export const hitTestTopmostBoardObject = (
  px: number,
  py: number,
  strokes: readonly StrokeItem[],
  images: readonly ImageItem[],
  texts: readonly TextItem[],
  textHeights: Readonly<Record<string, number>>,
  surfaceEl?: HTMLElement | null
): BoardObjectRef | null => {
  const aboveTextStroke = hitTestStrokeInSingleLayer(strokes, px, py, 'above-text');
  if (aboveTextStroke) return { kind: 'stroke', id: aboveTextStroke.id };

  const hitText = hitTestTopmostTextAtPoint(px, py, texts, textHeights, surfaceEl);
  if (hitText) return { kind: 'text', id: hitText.id };

  const belowTextStroke = hitTestStrokeInSingleLayer(strokes, px, py, 'below-text');
  if (belowTextStroke) return { kind: 'stroke', id: belowTextStroke.id };

  for (let i = images.length - 1; i >= 0; i -= 1) {
    const img = images[i];
    if (isPointInsideRotatedRect(px, py, img)) {
      return { kind: 'image', id: img.id };
    }
  }

  const belowImagesStroke = hitTestStrokeInSingleLayer(strokes, px, py, 'below-images');
  if (belowImagesStroke) return { kind: 'stroke', id: belowImagesStroke.id };

  return null;
};

/* ───────────────────────── Multi-Selection Bounds & Group Drag Clamping ───────────────────────── */

export const computeMultiSelectionGeometry = (params: {
  selection: BoardSelection;
  strokes: readonly StrokeItem[];
  images: readonly ImageItem[];
  texts: readonly TextItem[];
  textHeights: Readonly<Record<string, number>>;
  delta?: { dx: number; dy: number } | null;
  surfaceEl?: HTMLElement | null;
}): {
  itemBoxes: SelectionItemHighlightBox[];
  unionBounds: RotatedBounds | null;
} => {
  const { selection, strokes, images, texts, textHeights, delta, surfaceEl } = params;
  const dx = delta?.dx ?? 0;
  const dy = delta?.dy ?? 0;

  const strokeSet = new Set(selection.strokeIds);
  const imageSet = new Set(selection.imageIds);
  const textSet = new Set(selection.textIds);

  const itemBoxes: SelectionItemHighlightBox[] = [];
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;

  const includeAabb = (bMinX: number, bMaxX: number, bMinY: number, bMaxY: number) => {
    if (bMinX < minX) minX = bMinX;
    if (bMaxX > maxX) maxX = bMaxX;
    if (bMinY < minY) minY = bMinY;
    if (bMaxY > maxY) maxY = bMaxY;
  };

  for (let i = 0; i < images.length; i += 1) {
    const img = images[i];
    if (!imageSet.has(img.id)) continue;
    const x = roundCoord(img.x + dx);
    const y = roundCoord(img.y + dy);
    const rotation = normalizeRotationDeg(img.rotation ?? 0);
    const bounds = getRotatedImageBounds({
      x,
      y,
      width: img.width,
      height: img.height,
      rotation,
    });
    includeAabb(bounds.minX, bounds.maxX, bounds.minY, bounds.maxY);
    itemBoxes.push({
      key: `img:${img.id}`,
      kind: 'image',
      x,
      y,
      width: img.width,
      height: img.height,
      rotation,
    });
  }

  for (let i = 0; i < texts.length; i += 1) {
    const txt = texts[i];
    if (!textSet.has(txt.id)) continue;
    const x = roundCoord(txt.x + dx);
    const y = roundCoord(txt.y + dy);
    const h = resolveTextBlockHeight(txt, textHeights, surfaceEl);
    includeAabb(x, x + txt.width, y, y + h);
    itemBoxes.push({
      key: `txt:${txt.id}`,
      kind: 'text',
      x,
      y,
      width: txt.width,
      height: h,
      rotation: 0,
    });
  }

  for (let i = 0; i < strokes.length; i += 1) {
    const s = strokes[i];
    if (!isSelectableStroke(s) || !strokeSet.has(s.id)) continue;
    const box = getStrokeMetrics(s).transform;
    const x = roundCoord(box.x + dx);
    const y = roundCoord(box.y + dy);
    const rotation = normalizeRotationDeg(box.rotation);
    const bounds = getRotatedImageBounds({
      x,
      y,
      width: box.width,
      height: box.height,
      rotation,
    });
    includeAabb(bounds.minX, bounds.maxX, bounds.minY, bounds.maxY);
    itemBoxes.push({
      key: `stk:${s.id}`,
      kind: 'stroke',
      x,
      y,
      width: box.width,
      height: box.height,
      rotation,
    });
  }

  if (!Number.isFinite(minX) || !Number.isFinite(minY)) {
    return { itemBoxes: [], unionBounds: null };
  }

  return {
    itemBoxes,
    unionBounds: {
      minX,
      maxX,
      minY,
      maxY,
      width: maxX - minX,
      height: maxY - minY,
      centerX: (minX + maxX) * 0.5,
      centerY: (minY + maxY) * 0.5,
    },
  };
};

export const clampGroupDragDelta = (
  initialBounds: RotatedBounds,
  rawDx: number,
  rawDy: number,
  sheetWidth: number
): { dx: number; dy: number } => {
  const minVisible = Math.min(48, Math.max(16, initialBounds.width));
  const minDx = Math.min(0, minVisible - initialBounds.maxX);
  const maxDx = Math.max(0, Math.max(0, sheetWidth - minVisible) - initialBounds.minX);
  const minAllowedTop = Math.min(0, initialBounds.minY);
  const minDy = minAllowedTop - initialBounds.minY;

  return {
    dx: roundCoord(Math.max(minDx, Math.min(maxDx, rawDx))),
    dy: roundCoord(Math.max(minDy, rawDy)),
  };
};

/* ───────────────────────── Marquee & Group Drag Interaction Hook ───────────────────────── */

interface MarqueeGestureState {
  mode: 'marquee';
  pointerId: number;
  startBoardX: number;
  startBoardY: number;
  startClientX: number;
  startClientY: number;
  lastClientX: number;
  lastClientY: number;
  additive: boolean;
  baseSelection: BoardSelection;
  active: boolean;
}

interface GroupDragGestureState {
  mode: 'group-drag';
  pointerId: number;
  startBoardX: number;
  startBoardY: number;
  startClientX: number;
  startClientY: number;
  lastClientX: number;
  lastClientY: number;
  selection: BoardSelection;
  initialBounds: RotatedBounds;
  clickedObject: BoardObjectRef | null;
  wasPreSelectedMulti: boolean;
  moved: boolean;
}

type MultiGestureState = MarqueeGestureState | GroupDragGestureState;

interface CachedSurfaceTransform {
  left: number;
  top: number;
  scaleX: number;
  scaleY: number;
  scrollerTop: number;
  scrollerBottom: number;
  dirty: boolean;
}

const captureSurfaceTransform = (
  surfaceEl: HTMLElement,
  scrollerEl: HTMLElement | null
): CachedSurfaceTransform => {
  const rect = surfaceEl.getBoundingClientRect();
  const offsetW = surfaceEl.offsetWidth;
  const offsetH = surfaceEl.offsetHeight;
  const scrollerRect = scrollerEl ? scrollerEl.getBoundingClientRect() : null;
  return {
    left: rect.left,
    top: rect.top,
    scaleX: offsetW > 0 ? rect.width / offsetW || 1 : 1,
    scaleY: offsetH > 0 ? rect.height / offsetH || 1 : 1,
    scrollerTop: scrollerRect ? scrollerRect.top : 0,
    scrollerBottom: scrollerRect ? scrollerRect.bottom : 0,
    dirty: false,
  };
};

export const useBoardMultiSelectionInteraction = ({
  activeTool,
  surfaceRef,
  scrollContainerRef,
  sheetWidth,
  sheetHeight,
  strokes,
  images,
  texts,
  textHeights,
  selection,
  onSetSelection,
  onCommitGroupMove,
  onRequestExpandSheet,
}: {
  activeTool: 'cursor' | 'brush' | 'text';
  surfaceRef: React.RefObject<HTMLDivElement | null>;
  scrollContainerRef: React.RefObject<HTMLDivElement | null>;
  sheetWidth: number;
  sheetHeight: number;
  strokes: StrokeItem[];
  images: ImageItem[];
  texts: TextItem[];
  textHeights: Readonly<Record<string, number>>;
  selection: BoardSelection;
  onSetSelection: (next: BoardSelection) => void;
  onCommitGroupMove: (selection: BoardSelection, dx: number, dy: number) => void;
  onRequestExpandSheet?: (minHeight: number) => void;
}) => {
  const [isGestureMounted, setIsGestureMounted] = useState(false);
  const [marqueeRect, setMarqueeRect] = useState<MarqueeRect | null>(null);
  const [liveMarqueeSelection, setLiveMarqueeSelection] = useState<BoardSelection | null>(null);
  const [groupDragDelta, setGroupDragDelta] = useState<{ dx: number; dy: number } | null>(null);
  const [activeDraggedStrokeIds, setActiveDraggedStrokeIds] =
    useState<ReadonlySet<string> | null>(null);

  const gestureRef = useRef<MultiGestureState | null>(null);
  const cachedMetricsRef = useRef<CachedSurfaceTransform | null>(null);
  const moveRafRef = useRef<number | null>(null);
  const pendingClientRef = useRef<{ clientX: number; clientY: number } | null>(null);

  const liveMarqueeSelectionRef = useRef<BoardSelection | null>(null);
  liveMarqueeSelectionRef.current = liveMarqueeSelection;
  const groupDragDeltaRef = useRef<{ dx: number; dy: number } | null>(null);
  groupDragDeltaRef.current = groupDragDelta;

  const strokesRef = useRef(strokes);
  strokesRef.current = strokes;
  const imagesRef = useRef(images);
  imagesRef.current = images;
  const textsRef = useRef(texts);
  textsRef.current = texts;
  const textHeightsRef = useRef(textHeights);
  textHeightsRef.current = textHeights;
  const selectionRef = useRef(selection);
  selectionRef.current = selection;
  const sheetWidthRef = useRef(sheetWidth);
  sheetWidthRef.current = sheetWidth;
  const sheetHeightRef = useRef(sheetHeight);
  sheetHeightRef.current = sheetHeight;

  const resolveFastBoardPoint = useCallback(
    (clientX: number, clientY: number): { x: number; y: number } | null => {
      const surface = surfaceRef.current;
      if (!surface) return null;
      let metrics = cachedMetricsRef.current;
      if (!metrics || metrics.dirty) {
        metrics = captureSurfaceTransform(surface, scrollContainerRef.current);
        cachedMetricsRef.current = metrics;
      }
      return {
        x: (clientX - metrics.left) / metrics.scaleX,
        y: (clientY - metrics.top) / metrics.scaleY,
      };
    },
    [scrollContainerRef, surfaceRef]
  );

  const updateGestureAtClient = useCallback(
    (clientX: number, clientY: number) => {
      const state = gestureRef.current;
      const surface = surfaceRef.current;
      if (!state || !surface) return;

      state.lastClientX = clientX;
      state.lastClientY = clientY;

      const pt = resolveFastBoardPoint(clientX, clientY);
      if (!pt) return;
      const clientDx = clientX - state.startClientX;
      const clientDy = clientY - state.startClientY;
      const boardDx = pt.x - state.startBoardX;
      const boardDy = pt.y - state.startBoardY;

      if (state.mode === 'marquee') {
        if (
          !state.active &&
          Math.abs(clientDx) < 3 &&
          Math.abs(clientDy) < 3 &&
          Math.abs(boardDx) < 3 &&
          Math.abs(boardDy) < 3
        ) {
          return;
        }
        state.active = true;

        const rect = buildMarqueeRect(
          state.startBoardX,
          state.startBoardY,
          pt.x,
          pt.y,
          sheetWidthRef.current,
          sheetHeightRef.current
        );
        setMarqueeRect(rect);

        const hit = findObjectsInMarquee(
          rect,
          strokesRef.current,
          imagesRef.current,
          textsRef.current,
          textHeightsRef.current,
          surface
        );
        const nextSelection = state.additive ? mergeSelections(state.baseSelection, hit) : hit;
        const currentLive = liveMarqueeSelectionRef.current ?? selectionRef.current;
        if (!areSelectionsEqual(currentLive, nextSelection)) {
          liveMarqueeSelectionRef.current = nextSelection;
          setLiveMarqueeSelection(nextSelection);
        }
      } else {
        // mode === 'group-drag'
        if (
          !state.moved &&
          Math.abs(clientDx) < 2 &&
          Math.abs(clientDy) < 2 &&
          Math.abs(boardDx) < 2 &&
          Math.abs(boardDy) < 2
        ) {
          return;
        }

        if (!state.moved) {
          state.moved = true;
          if (state.selection.strokeIds.length > 0) {
            setActiveDraggedStrokeIds(new Set(state.selection.strokeIds));
          }
        }

        const clamped = clampGroupDragDelta(
          state.initialBounds,
          boardDx,
          boardDy,
          sheetWidthRef.current
        );
        groupDragDeltaRef.current = clamped;
        setGroupDragDelta(clamped);

        const requiredHeight = Math.ceil(state.initialBounds.maxY + clamped.dy + 160);
        if (requiredHeight > sheetHeightRef.current) {
          onRequestExpandSheet?.(requiredHeight);
        }
      }

      // Gentle vertical auto-scroll when dragging marquee or group near top/bottom viewport edge
      const scroller = scrollContainerRef.current;
      const metrics = cachedMetricsRef.current;
      if (scroller && metrics && (state.mode === 'marquee' ? state.active : state.moved)) {
        const edgeZone = 36;
        if (clientY < metrics.scrollerTop + edgeZone && scroller.scrollTop > 0) {
          const speed = Math.min(18, Math.ceil((metrics.scrollerTop + edgeZone - clientY) * 0.45));
          scroller.scrollTop = Math.max(0, scroller.scrollTop - speed);
          metrics.dirty = true;
        } else if (
          clientY > metrics.scrollerBottom - edgeZone &&
          scroller.scrollTop + scroller.clientHeight < scroller.scrollHeight
        ) {
          const speed = Math.min(
            18,
            Math.ceil((clientY - (metrics.scrollerBottom - edgeZone)) * 0.45)
          );
          scroller.scrollTop += speed;
          metrics.dirty = true;
        }
      }
    },
    [onRequestExpandSheet, resolveFastBoardPoint, scrollContainerRef, surfaceRef]
  );

  const endGesture = useCallback(
    (commit: boolean) => {
      if (moveRafRef.current !== null) {
        window.cancelAnimationFrame(moveRafRef.current);
        moveRafRef.current = null;
      }
      const pending = pendingClientRef.current;
      pendingClientRef.current = null;
      if (commit && pending && gestureRef.current) {
        updateGestureAtClient(pending.clientX, pending.clientY);
      }

      const state = gestureRef.current;
      cachedMetricsRef.current = null;
      if (!state) {
        setIsGestureMounted(false);
        return;
      }
      gestureRef.current = null;
      setIsGestureMounted(false);

      if (state.mode === 'marquee') {
        const finalMarqueeSel = liveMarqueeSelectionRef.current;
        liveMarqueeSelectionRef.current = null;
        setLiveMarqueeSelection(null);
        setMarqueeRect(null);

        if (commit) {
          const resolvedTarget = finalMarqueeSel ?? state.baseSelection;
          if (!areSelectionsEqual(selectionRef.current, resolvedTarget)) {
            onSetSelection(resolvedTarget);
          }
        }
        return;
      }

      const finalDelta = groupDragDeltaRef.current;
      groupDragDeltaRef.current = null;
      setGroupDragDelta(null);
      setActiveDraggedStrokeIds(null);

      if (commit && state.moved && finalDelta && (finalDelta.dx !== 0 || finalDelta.dy !== 0)) {
        onCommitGroupMove(state.selection, finalDelta.dx, finalDelta.dy);
      } else if (commit && !state.moved && state.wasPreSelectedMulti && state.clickedObject) {
        // Plain click without dragging on a specific object inside a larger multi-selection
        // selects that object (or its linked group)
        const targetUnit = getEffectiveUnitSelection(
          state.clickedObject,
          strokesRef.current,
          imagesRef.current,
          textsRef.current
        );
        if (!areSelectionsEqual(state.selection, targetUnit)) {
          onSetSelection(targetUnit);
        }
      }
    },
    [onCommitGroupMove, onSetSelection, updateGestureAtClient]
  );

  useEffect(() => {
    if (!isGestureMounted) return;

    const scheduleFrame = () => {
      if (moveRafRef.current !== null) return;
      moveRafRef.current = window.requestAnimationFrame(() => {
        moveRafRef.current = null;
        const latest = pendingClientRef.current;
        pendingClientRef.current = null;
        if (latest) {
          updateGestureAtClient(latest.clientX, latest.clientY);
        }
      });
    };

    const handlePointerMove = (e: PointerEvent) => {
      const state = gestureRef.current;
      if (!state || e.pointerId !== state.pointerId) return;
      e.preventDefault();
      pendingClientRef.current = { clientX: e.clientX, clientY: e.clientY };
      scheduleFrame();
    };

    const handlePointerUp = (e: PointerEvent) => {
      const state = gestureRef.current;
      if (!state || e.pointerId !== state.pointerId) return;
      pendingClientRef.current = { clientX: e.clientX, clientY: e.clientY };
      endGesture(true);
    };

    const handlePointerCancel = (e: PointerEvent) => {
      const state = gestureRef.current;
      if (!state || e.pointerId !== state.pointerId) return;
      endGesture(false);
    };

    const scroller = scrollContainerRef.current;
    const handleScrollOrResize = () => {
      if (cachedMetricsRef.current) {
        cachedMetricsRef.current.dirty = true;
      }
      const state = gestureRef.current;
      if (!state) return;
      if (state.mode === 'marquee' && !state.active) return;
      if (state.mode === 'group-drag' && !state.moved) return;
      pendingClientRef.current = {
        clientX: state.lastClientX,
        clientY: state.lastClientY,
      };
      scheduleFrame();
    };

    window.addEventListener('pointermove', handlePointerMove, { passive: false });
    window.addEventListener('pointerup', handlePointerUp);
    window.addEventListener('pointercancel', handlePointerCancel);
    window.addEventListener('resize', handleScrollOrResize);
    scroller?.addEventListener('scroll', handleScrollOrResize, { passive: true });

    return () => {
      if (moveRafRef.current !== null) {
        window.cancelAnimationFrame(moveRafRef.current);
        moveRafRef.current = null;
      }
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', handlePointerUp);
      window.removeEventListener('pointercancel', handlePointerCancel);
      window.removeEventListener('resize', handleScrollOrResize);
      scroller?.removeEventListener('scroll', handleScrollOrResize);
    };
  }, [isGestureMounted, endGesture, scrollContainerRef, updateGestureAtClient]);

  useEffect(() => {
    if (activeTool !== 'cursor' && gestureRef.current) {
      endGesture(false);
    }
  }, [activeTool, endGesture]);

  const startMarqueeSelection = useCallback(
    (e: React.PointerEvent<HTMLElement>) => {
      if (activeTool !== 'cursor') return;
      const surface = surfaceRef.current;
      if (!surface) return;

      e.preventDefault();
      if (
        document.activeElement instanceof HTMLElement &&
        document.activeElement !== document.body
      ) {
        document.activeElement.blur();
      }

      const metrics = captureSurfaceTransform(surface, scrollContainerRef.current);
      cachedMetricsRef.current = metrics;
      const pt = {
        x: (e.clientX - metrics.left) / metrics.scaleX,
        y: (e.clientY - metrics.top) / metrics.scaleY,
      };
      const additive = e.shiftKey;
      const baseSelection = additive ? selectionRef.current : EMPTY_BOARD_SELECTION;

      liveMarqueeSelectionRef.current = baseSelection;
      setLiveMarqueeSelection(baseSelection);

      gestureRef.current = {
        mode: 'marquee',
        pointerId: e.pointerId,
        startBoardX: pt.x,
        startBoardY: pt.y,
        startClientX: e.clientX,
        startClientY: e.clientY,
        lastClientX: e.clientX,
        lastClientY: e.clientY,
        additive,
        baseSelection,
        active: false,
      };
      setIsGestureMounted(true);
    },
    [activeTool, scrollContainerRef, surfaceRef]
  );

  const startGroupDrag = useCallback(
    (
      e: React.PointerEvent<HTMLElement>,
      targetSelection: BoardSelection,
      options?: {
        clickedObject?: BoardObjectRef | null;
        wasPreSelectedMulti?: boolean;
      }
    ) => {
      if (activeTool !== 'cursor') return;
      const surface = surfaceRef.current;
      if (!surface) return;

      e.stopPropagation();
      e.preventDefault();

      if (!areSelectionsEqual(selectionRef.current, targetSelection)) {
        onSetSelection(targetSelection);
      }

      const { unionBounds } = computeMultiSelectionGeometry({
        selection: targetSelection,
        strokes: strokesRef.current,
        images: imagesRef.current,
        texts: textsRef.current,
        textHeights: textHeightsRef.current,
        surfaceEl: surface,
      });
      if (!unionBounds) return;

      const metrics = captureSurfaceTransform(surface, scrollContainerRef.current);
      cachedMetricsRef.current = metrics;
      const pt = {
        x: (e.clientX - metrics.left) / metrics.scaleX,
        y: (e.clientY - metrics.top) / metrics.scaleY,
      };

      gestureRef.current = {
        mode: 'group-drag',
        pointerId: e.pointerId,
        startBoardX: pt.x,
        startBoardY: pt.y,
        startClientX: e.clientX,
        startClientY: e.clientY,
        lastClientX: e.clientX,
        lastClientY: e.clientY,
        selection: targetSelection,
        initialBounds: unionBounds,
        clickedObject: options?.clickedObject ?? null,
        wasPreSelectedMulti: options?.wasPreSelectedMulti ?? false,
        moved: false,
      };
      setIsGestureMounted(true);
    },
    [activeTool, onSetSelection, scrollContainerRef, surfaceRef]
  );

  return {
    effectiveSelection: liveMarqueeSelection ?? selection,
    marqueeRect,
    groupDragDelta,
    activeDraggedStrokeIds,
    isInteractingMulti: marqueeRect !== null || groupDragDelta !== null,
    startMarqueeSelection,
    startGroupDrag,
  };
};

/* ───────────────────────── Visual Overlays (Marquee, Live Group Strokes, Group Frame) ───────────────────────── */

export const BoardMarqueeOverlay: React.FC<{ rect: MarqueeRect }> = React.memo(({ rect }) => (
  <div
    aria-hidden="true"
    data-board-marquee="true"
    style={{
      left: `${rect.minX}px`,
      top: `${rect.minY}px`,
      width: `${Math.max(1, rect.width)}px`,
      height: `${Math.max(1, rect.height)}px`,
    }}
    className="pointer-events-none absolute z-[25] border border-blue-500 bg-blue-500/10 rounded-[2px]"
  />
));

BoardMarqueeOverlay.displayName = 'BoardMarqueeOverlay';

export const BoardGroupStrokesLiveLayer: React.FC<{
  strokes: readonly StrokeItem[];
  draggedStrokeIds: ReadonlySet<string>;
  dx: number;
  dy: number;
  sheetWidth: number;
  sheetHeight: number;
  scrollTop: number;
  clientHeight: number;
  dpr: number;
  renderStroke: (ctx: CanvasRenderingContext2D, stroke: StrokeItem) => void;
}> = React.memo(({
  strokes,
  draggedStrokeIds,
  dx,
  dy,
  sheetWidth,
  sheetHeight,
  scrollTop,
  clientHeight,
  dpr,
  renderStroke,
}) => {
  const belowImagesRef = useRef<HTMLCanvasElement | null>(null);
  const belowTextRef = useRef<HTMLCanvasElement | null>(null);
  const aboveTextRef = useRef<HTMLCanvasElement | null>(null);

  const draggedByLayer = useMemo(() => {
    const map: Record<StrokeLayer, StrokeItem[]> = {
      'below-images': [],
      'below-text': [],
      'above-text': [],
    };
    for (let i = 0; i < strokes.length; i += 1) {
      const s = strokes[i];
      if (!isSelectableStroke(s) || !draggedStrokeIds.has(s.id)) continue;
      map[resolveStrokeLayer(s)].push(s);
    }
    return map;
  }, [draggedStrokeIds, strokes]);

  const buffer = 384;
  const quantStep = 256;
  const layerTop = Math.max(0, Math.floor((scrollTop - buffer) / quantStep) * quantStep);
  const layerBottom = Math.min(
    sheetHeight,
    Math.ceil((scrollTop + clientHeight + buffer) / quantStep) * quantStep
  );
  const layerHeight = Math.max(1, layerBottom - layerTop);

  useLayoutEffect(() => {
    if (sheetWidth <= 0 || layerHeight <= 0) return;

    const backingWidth = Math.max(1, Math.round(sheetWidth * dpr));
    const backingHeight = Math.max(1, Math.round(layerHeight * dpr));

    const canvasByLayer: Record<StrokeLayer, HTMLCanvasElement | null> = {
      'below-images': belowImagesRef.current,
      'below-text': belowTextRef.current,
      'above-text': aboveTextRef.current,
    };

    for (const layer of STROKE_LAYERS) {
      const canvas = canvasByLayer[layer];
      const list = draggedByLayer[layer];
      if (!canvas || list.length === 0) continue;

      if (canvas.width !== backingWidth) canvas.width = backingWidth;
      if (canvas.height !== backingHeight) canvas.height = backingHeight;

      const ctx = canvas.getContext('2d');
      if (!ctx) continue;

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, sheetWidth, layerHeight);
      ctx.translate(dx, dy - layerTop);

      for (let i = 0; i < list.length; i += 1) {
        renderStroke(ctx, list[i]);
      }
    }
  }, [dpr, draggedByLayer, dx, dy, layerHeight, layerTop, renderStroke, sheetWidth]);

  const baseStyle: React.CSSProperties = {
    position: 'absolute',
    top: `${layerTop}px`,
    left: 0,
    width: `${sheetWidth}px`,
    height: `${layerHeight}px`,
    pointerEvents: 'none',
    display: 'block',
  };

  return (
    <>
      {draggedByLayer['below-images'].length > 0 && (
        <canvas
          ref={belowImagesRef}
          aria-hidden="true"
          style={{ ...baseStyle, zIndex: getStrokeLayerLiveZIndex('below-images') }}
        />
      )}
      {draggedByLayer['below-text'].length > 0 && (
        <canvas
          ref={belowTextRef}
          aria-hidden="true"
          style={{ ...baseStyle, zIndex: getStrokeLayerLiveZIndex('below-text') }}
        />
      )}
      {draggedByLayer['above-text'].length > 0 && (
        <canvas
          ref={aboveTextRef}
          aria-hidden="true"
          style={{ ...baseStyle, zIndex: getStrokeLayerLiveZIndex('above-text') }}
        />
      )}
    </>
  );
});

BoardGroupStrokesLiveLayer.displayName = 'BoardGroupStrokesLiveLayer';

const GROUP_FRAME_PAD = 6;

export const BoardMultiSelectionOverlay: React.FC<{
  itemBoxes: SelectionItemHighlightBox[];
  unionBounds: RotatedBounds;
  groupingStatus: SelectionGroupingStatus;
  sheetWidth: number;
  isDraggingGroup: boolean;
  onFramePointerDown: (e: React.PointerEvent<HTMLDivElement>) => void;
  onFrameDoubleClick: (e: React.MouseEvent<HTMLDivElement>) => void;
  onGroupSelected: () => void;
  onUngroupSelected: () => void;
  onDuplicateSelected: () => void;
  onDeleteSelected: () => void;
}> = React.memo(({
  itemBoxes,
  unionBounds,
  groupingStatus,
  sheetWidth,
  isDraggingGroup,
  onFramePointerDown,
  onFrameDoubleClick,
  onGroupSelected,
  onUngroupSelected,
  onDuplicateSelected,
  onDeleteSelected,
}) => {
  const frameLeft = unionBounds.minX - GROUP_FRAME_PAD;
  const frameTop = unionBounds.minY - GROUP_FRAME_PAD;
  const frameWidth = Math.max(12, unionBounds.width + GROUP_FRAME_PAD * 2);
  const frameHeight = Math.max(12, unionBounds.height + GROUP_FRAME_PAD * 2);

  const showToolbarBelow = frameTop < 52;
  const toolbarTop = showToolbarBelow ? frameTop + frameHeight + 10 : frameTop - 10;

  const halfBar = Math.min(244, Math.max(0, sheetWidth / 2 - 8));
  const toolbarCenterX = Math.max(
    halfBar,
    Math.min(Math.max(halfBar, sheetWidth - halfBar), unionBounds.centerX)
  );

  return (
    <div className="absolute inset-0 z-[20] pointer-events-none">
      {/* Individual Highlight Outlines for Every Selected Object */}
      {itemBoxes.map((box) => (
        <div
          key={box.key}
          aria-hidden="true"
          style={{
            left: `${box.x}px`,
            top: `${box.y}px`,
            width: `${box.width}px`,
            height: `${box.height}px`,
            transform: box.rotation !== 0 ? `rotate(${box.rotation}deg)` : undefined,
            transformOrigin: 'center center',
          }}
          className={`pointer-events-none absolute border-[1.5px] border-blue-500/75 bg-blue-500/[0.03] ${
            box.kind === 'text' ? 'rounded-md' : ''
          }`}
        />
      ))}

      {/* Unified Common Group Selection Frame (draggable anywhere inside) */}
      <div
        data-board-group-selection-frame="true"
        onPointerDown={onFramePointerDown}
        onDoubleClick={onFrameDoubleClick}
        style={{
          left: `${frameLeft}px`,
          top: `${frameTop}px`,
          width: `${frameWidth}px`,
          height: `${frameHeight}px`,
          touchAction: 'none',
        }}
        className={`pointer-events-auto absolute rounded-[4px] border-2 ${
          groupingStatus.allSameGroup
            ? 'border-blue-600'
            : 'border-dashed border-blue-600'
        } cursor-move`}
      />

      {/* Upright Floating Toolbar Above / Below Common Frame */}
      {!isDraggingGroup && (
        <div
          role="toolbar"
          aria-label="Действия с выделенными объектами"
          onPointerDown={(e) => e.stopPropagation()}
          style={{
            left: `${toolbarCenterX}px`,
            top: `${toolbarTop}px`,
            transform: showToolbarBelow ? 'translateX(-50%)' : 'translate(-50%, -100%)',
          }}
          className="pointer-events-auto absolute bg-white/95 backdrop-blur-sm border border-zinc-200 rounded-lg shadow-[0_4px_16px_rgba(0,0,0,0.08)] px-1.5 py-1 flex items-center gap-1 whitespace-nowrap select-none"
        >
          <span className="px-1.5 text-[11px] font-medium text-zinc-500 inline-flex items-center gap-1">
            {groupingStatus.allSameGroup ? (
              <>
                <Link2 className="w-3 h-3 text-blue-600 shrink-0" />
                <span>Связка · {groupingStatus.count}</span>
              </>
            ) : (
              <span>Выбрано: {groupingStatus.count}</span>
            )}
          </span>

          <div className="w-px h-4 bg-zinc-200 mx-0.5 shrink-0" aria-hidden="true" />

          {groupingStatus.canGroup && (
            <button
              type="button"
              onClick={onGroupSelected}
              title="Связать выделенные объекты в группу (Ctrl+G)"
              aria-label="Связать выделенные объекты"
              className="h-7 px-2.5 rounded-md inline-flex items-center gap-1.5 text-xs font-medium text-zinc-700 hover:text-zinc-950 hover:bg-zinc-100 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Link2 className="w-3.5 h-3.5 text-blue-600" />
              <span>Связать</span>
            </button>
          )}

          {groupingStatus.canUngroup && (
            <button
              type="button"
              onClick={onUngroupSelected}
              title="Развязать связанные объекты (Ctrl+Shift+G)"
              aria-label="Развязать связанные объекты"
              className="h-7 px-2.5 rounded-md inline-flex items-center gap-1.5 text-xs font-medium text-zinc-700 hover:text-zinc-950 hover:bg-zinc-100 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Unlink className="w-3.5 h-3.5 text-zinc-600" />
              <span>Развязать</span>
            </button>
          )}

          <div className="w-px h-4 bg-zinc-200 mx-0.5 shrink-0" aria-hidden="true" />

          <button
            type="button"
            onClick={onDuplicateSelected}
            title="Дублировать выделенные объекты"
            aria-label="Дублировать выделенные объекты"
            className="h-7 px-2.5 rounded-md inline-flex items-center gap-1.5 text-xs font-medium text-zinc-700 hover:text-zinc-950 hover:bg-zinc-100 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Copy className="w-3.5 h-3.5 text-zinc-600" />
            <span>Дублировать</span>
          </button>

          <button
            type="button"
            onClick={onDeleteSelected}
            title="Удалить выделенные объекты (Delete)"
            aria-label="Удалить выделенные объекты"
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

BoardMultiSelectionOverlay.displayName = 'BoardMultiSelectionOverlay';
