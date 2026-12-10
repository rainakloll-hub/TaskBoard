import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  AlignCenter,
  AlignLeft,
  AlignRight,
  Bold,
  Check,
  ChevronDown,
  Copy,
  Italic,
  Minus,
  PaintBucket,
  Pencil,
  Plus,
  Strikethrough,
  Trash2,
  Type,
  Underline,
} from 'lucide-react';
import {
  captureEditorSelection,
  clearSavedEditorSelection,
  InlineFormatState,
  insertPastedContentAtSelection,
  placeCaretAtEnd,
  readAsyncClipboardPayload,
  readEditorContent,
  readInlineFormatState,
} from './richTextEditor';
import {
  extractPlainTextFromHtml,
  hasMeaningfulRichFormatting,
  parseClipboardForRichText,
  parseClipboardStrings,
  plainTextToEditableHtml,
  sanitizeRichHtml,
} from './richTextPaste';

/* ───────────────────────── Text Types & Defaults ───────────────────────── */

export type TextFontFamily = 'sans' | 'serif' | 'lora' | 'mono' | 'hand' | 'display';
export type TextAlign = 'left' | 'center' | 'right';
export type TextResizeSide = 'w' | 'e';

export interface TextStyle {
  fontFamily: TextFontFamily;
  fontSize: number;
  color: string;
  backgroundColor: string; // 'transparent' or hex color
  bold: boolean;
  italic: boolean;
  underline: boolean;
  strikethrough: boolean;
  align: TextAlign;
  lineHeight: number;
}

export interface TextItem extends TextStyle {
  id: string;
  content: string;
  richHtml?: string;
  x: number;
  y: number;
  width: number;
  groupId?: string;
}

export const MIN_TEXT_WIDTH = 88;
export const DEFAULT_TEXT_WIDTH = 280;
export const MIN_FONT_SIZE = 10;
export const MAX_FONT_SIZE = 96;

export const DEFAULT_TEXT_STYLE: TextStyle = {
  fontFamily: 'sans',
  fontSize: 18,
  color: '#18181B',
  backgroundColor: 'transparent',
  bold: false,
  italic: false,
  underline: false,
  strikethrough: false,
  align: 'left',
  lineHeight: 1.45,
};

export const TEXT_FONT_OPTIONS: Array<{
  id: TextFontFamily;
  label: string;
  cssFamily: string;
}> = [
  {
    id: 'sans',
    label: 'Гротеск',
    cssFamily: "'Manrope', 'Plus Jakarta Sans', -apple-system, BlinkMacSystemFont, sans-serif",
  },
  {
    id: 'serif',
    label: 'Антиква',
    cssFamily: "'PT Serif', Georgia, 'Times New Roman', serif",
  },
  {
    id: 'lora',
    label: 'Книжный',
    cssFamily: "'Lora', Georgia, serif",
  },
  {
    id: 'mono',
    label: 'Моноширинный',
    cssFamily: "'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, monospace",
  },
  {
    id: 'hand',
    label: 'Рукописный',
    cssFamily: "'Caveat', cursive",
  },
  {
    id: 'display',
    label: 'Плакатный',
    cssFamily: "'Oswald', 'Manrope', sans-serif",
  },
];

export const TEXT_FONT_SIZE_PRESETS = [12, 14, 16, 18, 20, 24, 28, 32, 40, 48, 64, 72];

export const TEXT_LINE_HEIGHT_OPTIONS: Array<{ value: number; label: string }> = [
  { value: 1.0, label: '1.0' },
  { value: 1.15, label: '1.15' },
  { value: 1.3, label: '1.3' },
  { value: 1.45, label: '1.45' },
  { value: 1.65, label: '1.65' },
  { value: 1.85, label: '1.85' },
  { value: 2.1, label: '2.1' },
];

export const TEXT_COLOR_SWATCHES: Array<{ hex: string; label: string }> = [
  { hex: '#18181B', label: 'Чёрный' },
  { hex: '#52525B', label: 'Графитовый' },
  { hex: '#2563EB', label: 'Синий' },
  { hex: '#DC2626', label: 'Красный' },
  { hex: '#16A34A', label: 'Зелёный' },
  { hex: '#EA580C', label: 'Оранжевый' },
  { hex: '#7C3AED', label: 'Фиолетовый' },
  { hex: '#DB2777', label: 'Розовый' },
  { hex: '#FFFFFF', label: 'Белый' },
];

export const TEXT_BG_SWATCHES: Array<{ value: string; label: string }> = [
  { value: 'transparent', label: 'Без фона' },
  { value: '#FEF9C3', label: 'Жёлтый стикер' },
  { value: '#DBEAFE', label: 'Голубой' },
  { value: '#DCFCE7', label: 'Мятный' },
  { value: '#FCE7F3', label: 'Розовый' },
  { value: '#F3E8FF', label: 'Лавандовый' },
  { value: '#FFEDD5', label: 'Персиковый' },
  { value: '#F4F4F5', label: 'Светло-серый' },
  { value: '#18181B', label: 'Тёмный' },
];

export const getFontFamilyCss = (family: TextFontFamily): string =>
  TEXT_FONT_OPTIONS.find((item) => item.id === family)?.cssFamily ??
  TEXT_FONT_OPTIONS[0].cssFamily;

const createTextId = () =>
  `txt_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;

const roundCoord = (value: number): number => Math.round(value * 10) / 10;

const isValidColor = (val: unknown): val is string =>
  typeof val === 'string' &&
  (val === 'transparent' || /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(val.trim()));

export const normalizeTextItem = (raw: unknown): TextItem | null => {
  if (!raw || typeof raw !== 'object') return null;
  const t = raw as Partial<TextItem>;

  const validFont: TextFontFamily = TEXT_FONT_OPTIONS.some((f) => f.id === t.fontFamily)
    ? (t.fontFamily as TextFontFamily)
    : DEFAULT_TEXT_STYLE.fontFamily;

  const validAlign: TextAlign =
    t.align === 'left' || t.align === 'center' || t.align === 'right'
      ? t.align
      : DEFAULT_TEXT_STYLE.align;

  const fontSize =
    typeof t.fontSize === 'number' && Number.isFinite(t.fontSize)
      ? Math.round(Math.min(MAX_FONT_SIZE, Math.max(MIN_FONT_SIZE, t.fontSize)))
      : DEFAULT_TEXT_STYLE.fontSize;

  const lineHeight =
    typeof t.lineHeight === 'number' && Number.isFinite(t.lineHeight)
      ? Math.round(Math.min(2.5, Math.max(0.9, t.lineHeight)) * 100) / 100
      : DEFAULT_TEXT_STYLE.lineHeight;

  const width =
    typeof t.width === 'number' && Number.isFinite(t.width)
      ? Math.max(MIN_TEXT_WIDTH, roundCoord(t.width))
      : DEFAULT_TEXT_WIDTH;

  const x = typeof t.x === 'number' && Number.isFinite(t.x) ? roundCoord(t.x) : 40;
  const y = typeof t.y === 'number' && Number.isFinite(t.y) ? Math.max(0, roundCoord(t.y)) : 40;

  const groupId =
    typeof t.groupId === 'string' && t.groupId.trim() && t.groupId.trim().length <= 128
      ? t.groupId.trim()
      : undefined;

  let richHtml: string | undefined;
  if (typeof t.richHtml === 'string' && t.richHtml.trim()) {
    const sanitized = sanitizeRichHtml(t.richHtml, { preserveInlineColor: true });
    if (sanitized && hasMeaningfulRichFormatting(sanitized)) {
      richHtml = sanitized;
    }
  }

  const rawContent = typeof t.content === 'string' ? t.content : '';
  const content = rawContent || (richHtml ? extractPlainTextFromHtml(richHtml) : '');

  return {
    id: typeof t.id === 'string' && t.id.trim() ? t.id : createTextId(),
    content,
    ...(richHtml ? { richHtml } : {}),
    x,
    y,
    width,
    fontFamily: validFont,
    fontSize,
    color: isValidColor(t.color) && t.color !== 'transparent' ? t.color.trim() : DEFAULT_TEXT_STYLE.color,
    backgroundColor: isValidColor(t.backgroundColor)
      ? t.backgroundColor.trim()
      : DEFAULT_TEXT_STYLE.backgroundColor,
    bold: Boolean(t.bold),
    italic: Boolean(t.italic),
    underline: Boolean(t.underline),
    strikethrough: Boolean(t.strikethrough),
    align: validAlign,
    lineHeight,
    ...(groupId ? { groupId } : {}),
  };
};

export const createTextItemAtPoint = (
  point: { x: number; y: number },
  sheetWidth: number,
  style: TextStyle
): TextItem => {
  const width = Math.min(DEFAULT_TEXT_WIDTH, Math.max(MIN_TEXT_WIDTH, sheetWidth - 32));
  const maxX = Math.max(16, sheetWidth - width - 16);
  const x = roundCoord(Math.max(16, Math.min(maxX, point.x - 12)));
  const y = roundCoord(Math.max(12, point.y - Math.round(style.fontSize * 0.75)));

  return {
    id: createTextId(),
    content: '',
    x,
    y,
    width,
    ...style,
  };
};

export const extractTextStyle = (item: TextItem): TextStyle => ({
  fontFamily: item.fontFamily,
  fontSize: item.fontSize,
  color: item.color,
  backgroundColor: item.backgroundColor,
  bold: item.bold,
  italic: item.italic,
  underline: item.underline,
  strikethrough: item.strikethrough,
  align: item.align,
  lineHeight: item.lineHeight,
});

const buildTextDecoration = (underline: boolean, strikethrough: boolean): string => {
  if (underline && strikethrough) return 'underline line-through';
  if (underline) return 'underline';
  if (strikethrough) return 'line-through';
  return 'none';
};

/* ───────────────────────── Drag & Width Resize Controller Hook ───────────────────────── */

interface TextGeometry {
  x: number;
  y: number;
  width: number;
}

interface TextInteractionState {
  mode: 'drag' | 'resize';
  textId: string;
  pointerId: number;
  startClientX: number;
  startClientY: number;
  initial: TextGeometry;
  side?: TextResizeSide;
  moved: boolean;
}

export const useBoardTextInteraction = ({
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
}: {
  texts: TextItem[];
  selectedTextId: string | null;
  editingTextId: string | null;
  activeTool: 'cursor' | 'brush' | 'text';
  sheetWidth: number;
  sheetHeight: number;
  onSelectText: (textId: string | null) => void;
  onStartEditText: (textId: string | null) => void;
  onCommitTextTransform: (textId: string, nextGeom: TextGeometry) => void;
  onRequestExpandSheet?: (minHeight: number) => void;
}) => {
  const [isInteracting, setIsInteracting] = useState(false);
  const [draftGeom, setDraftGeom] = useState<{ id: string; geom: TextGeometry } | null>(null);
  const [isResizingWidth, setIsResizingWidth] = useState(false);

  const interactionRef = useRef<TextInteractionState | null>(null);
  const draftGeomRef = useRef<{ id: string; geom: TextGeometry } | null>(null);
  draftGeomRef.current = draftGeom;
  const moveRafRef = useRef<number | null>(null);
  const pendingPointerRef = useRef<{ clientX: number; clientY: number } | null>(null);

  const activeToolRef = useRef(activeTool);
  activeToolRef.current = activeTool;
  const sheetWidthRef = useRef(sheetWidth);
  sheetWidthRef.current = sheetWidth;
  const sheetHeightRef = useRef(sheetHeight);
  sheetHeightRef.current = sheetHeight;

  const applyInteractionAt = useCallback(
    (clientX: number, clientY: number) => {
      const state = interactionRef.current;
      if (!state) return;

      const dx = clientX - state.startClientX;
      const dy = clientY - state.startClientY;

      if (!state.moved && Math.abs(dx) < 2 && Math.abs(dy) < 2) {
        return;
      }
      state.moved = true;

      let nextGeom: TextGeometry;
      if (state.mode === 'drag') {
        const minVisible = Math.min(48, state.initial.width);
        const minX = -state.initial.width + minVisible;
        const maxX = Math.max(0, sheetWidthRef.current - minVisible);
        nextGeom = {
          x: roundCoord(Math.max(minX, Math.min(maxX, state.initial.x + dx))),
          y: roundCoord(Math.max(0, state.initial.y + dy)),
          width: state.initial.width,
        };
      } else {
        const sw = Math.max(MIN_TEXT_WIDTH + 32, sheetWidthRef.current);
        if (state.side === 'e') {
          const maxWidth = Math.max(MIN_TEXT_WIDTH, sw - state.initial.x - 8);
          const width = roundCoord(
            Math.max(MIN_TEXT_WIDTH, Math.min(maxWidth, state.initial.width + dx))
          );
          nextGeom = {
            x: state.initial.x,
            y: state.initial.y,
            width,
          };
        } else {
          const rightEdge = state.initial.x + state.initial.width;
          const maxWidth = Math.max(MIN_TEXT_WIDTH, rightEdge - 8);
          const width = roundCoord(
            Math.max(MIN_TEXT_WIDTH, Math.min(maxWidth, state.initial.width - dx))
          );
          const x = roundCoord(rightEdge - width);
          nextGeom = {
            x,
            y: state.initial.y,
            width,
          };
        }
      }

      const nextDraft = { id: state.textId, geom: nextGeom };
      draftGeomRef.current = nextDraft;
      setDraftGeom(nextDraft);

      const requiredHeight = Math.ceil(nextGeom.y + 220);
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
        applyInteractionAt(pending.clientX, pending.clientY);
      }

      const state = interactionRef.current;
      if (!state) {
        setIsInteracting(false);
        return;
      }
      interactionRef.current = null;
      setIsInteracting(false);
      setIsResizingWidth(false);

      const finalDraft = draftGeomRef.current;
      draftGeomRef.current = null;
      setDraftGeom(null);

      if (commit && state.moved && finalDraft && finalDraft.id === state.textId) {
        onCommitTextTransform(state.textId, finalDraft.geom);
      } else if (
        commit &&
        !state.moved &&
        state.mode === 'drag' &&
        activeToolRef.current === 'text'
      ) {
        onStartEditText(state.textId);
      }
    },
    [applyInteractionAt, onCommitTextTransform, onStartEditText]
  );

  useEffect(() => {
    if (!isInteracting) return;

    const handlePointerMove = (e: PointerEvent) => {
      const state = interactionRef.current;
      if (!state || e.pointerId !== state.pointerId) return;
      e.preventDefault();
      pendingPointerRef.current = { clientX: e.clientX, clientY: e.clientY };
      if (moveRafRef.current === null) {
        moveRafRef.current = window.requestAnimationFrame(() => {
          moveRafRef.current = null;
          const latest = pendingPointerRef.current;
          pendingPointerRef.current = null;
          if (latest) {
            applyInteractionAt(latest.clientX, latest.clientY);
          }
        });
      }
    };

    const handlePointerUp = (e: PointerEvent) => {
      const state = interactionRef.current;
      if (!state || e.pointerId !== state.pointerId) return;
      pendingPointerRef.current = { clientX: e.clientX, clientY: e.clientY };
      endInteraction(true);
    };

    const handlePointerCancel = (e: PointerEvent) => {
      const state = interactionRef.current;
      if (!state || e.pointerId !== state.pointerId) return;
      endInteraction(false);
    };

    window.addEventListener('pointermove', handlePointerMove, { passive: false });
    window.addEventListener('pointerup', handlePointerUp);
    window.addEventListener('pointercancel', handlePointerCancel);

    return () => {
      if (moveRafRef.current !== null) {
        window.cancelAnimationFrame(moveRafRef.current);
        moveRafRef.current = null;
      }
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', handlePointerUp);
      window.removeEventListener('pointercancel', handlePointerCancel);
    };
  }, [isInteracting, applyInteractionAt, endInteraction]);

  useEffect(() => {
    if (activeTool === 'brush' && interactionRef.current) {
      endInteraction(false);
    }
  }, [activeTool, endInteraction]);

  const startDragText = useCallback(
    (e: React.PointerEvent<HTMLElement>, item: TextItem) => {
      if (activeTool === 'brush') return;
      if (e.pointerType === 'mouse' && e.button !== 0) return;

      e.stopPropagation();
      const targetEl = e.target as HTMLElement | null;
      // Do not intercept drag when user is directly editing inside the rich editor
      if (editingTextId === item.id && targetEl?.closest('[data-board-text-editor="true"]')) {
        return;
      }

      // Allow Ctrl/Cmd+click on links in view mode to open without starting a block drag
      if (editingTextId !== item.id && (e.ctrlKey || e.metaKey) && targetEl?.closest('a[href]')) {
        return;
      }

      // Let double-click pass through cleanly to enter edit mode without starting a drag
      if (e.detail >= 2) {
        onSelectText(item.id);
        onStartEditText(item.id);
        return;
      }

      e.preventDefault();
      onSelectText(item.id);

      interactionRef.current = {
        mode: 'drag',
        textId: item.id,
        pointerId: e.pointerId,
        startClientX: e.clientX,
        startClientY: e.clientY,
        initial: {
          x: item.x,
          y: item.y,
          width: item.width,
        },
        moved: false,
      };
      setIsInteracting(true);
    },
    [activeTool, editingTextId, onSelectText, onStartEditText]
  );

  const startResizeTextWidth = useCallback(
    (e: React.PointerEvent<HTMLButtonElement>, item: TextItem, side: TextResizeSide) => {
      if (activeTool === 'brush') return;
      if (e.pointerType === 'mouse' && e.button !== 0) return;

      e.stopPropagation();
      e.preventDefault();

      interactionRef.current = {
        mode: 'resize',
        textId: item.id,
        pointerId: e.pointerId,
        startClientX: e.clientX,
        startClientY: e.clientY,
        initial: {
          x: item.x,
          y: item.y,
          width: item.width,
        },
        side,
        moved: false,
      };
      setIsResizingWidth(true);
      setIsInteracting(true);
    },
    [activeTool]
  );

  const singleDragOffset = useMemo(() => {
    if (!draftGeom) return null;
    const baseItem = texts.find((item) => item.id === draftGeom.id);
    if (!baseItem) return null;
    if (baseItem.width === draftGeom.geom.width) {
      return {
        id: draftGeom.id,
        dx: draftGeom.geom.x - baseItem.x,
        dy: draftGeom.geom.y - baseItem.y,
      };
    }
    return null;
  }, [texts, draftGeom]);

  const resolvedTexts = useMemo(() => {
    if (!draftGeom || singleDragOffset) return texts;
    return texts.map((item) =>
      item.id === draftGeom.id ? { ...item, ...draftGeom.geom } : item
    );
  }, [texts, draftGeom, singleDragOffset]);

  const selectedText = useMemo(() => {
    if (selectedTextId === null) return null;
    const base = texts.find((item) => item.id === selectedTextId) ?? null;
    if (!base) return null;
    if (draftGeom && draftGeom.id === base.id) {
      return { ...base, ...draftGeom.geom };
    }
    return base;
  }, [texts, selectedTextId, draftGeom]);

  return {
    resolvedTexts,
    singleDragOffset,
    selectedText,
    isResizingWidth,
    startDragText,
    startResizeTextWidth,
  };
};

/* ───────────────────────── Individual Text Block View & Editor ───────────────────────── */

interface BoardTextTileProps {
  item: TextItem;
  isSelected: boolean;
  isEditing: boolean;
  interactive: boolean;
  strokeHoverCursor?: 'move' | 'pointer' | null;
  dragOffsetX?: number;
  dragOffsetY?: number;
  onPointerDown: (e: React.PointerEvent<HTMLDivElement>, item: TextItem) => void;
  onDoubleClick: (item: TextItem) => void;
  onDraftChange: (textId: string, draftContent: string, draftRichHtml?: string) => void;
  onCommitContent: (
    textId: string,
    nextContent: string,
    exitEditing: boolean,
    nextRichHtml?: string
  ) => void;
  onInlineFormatStateChange?: (state: InlineFormatState | null) => void;
  onMeasureSelectedHeight?: (height: number) => void;
  onMeasureTextHeight?: (textId: string, height: number) => void;
  onRequestExpandSheet?: (minHeight: number) => void;
}

const BoardTextTile: React.FC<BoardTextTileProps> = React.memo(
  ({
    item,
    isSelected,
    isEditing,
    interactive,
    strokeHoverCursor = null,
    dragOffsetX = 0,
    dragOffsetY = 0,
    onPointerDown,
    onDoubleClick,
    onDraftChange,
    onCommitContent,
    onInlineFormatStateChange,
    onMeasureSelectedHeight,
    onMeasureTextHeight,
    onRequestExpandSheet,
  }) => {
    const containerRef = useRef<HTMLDivElement | null>(null);
    const editorRef = useRef<HTMLDivElement | null>(null);
    const draftRef = useRef<{ content: string; richHtml?: string }>({
      content: item.content,
      richHtml: item.richHtml,
    });
    const [isDraftEmpty, setIsDraftEmpty] = useState(
      () => item.content.trim().length === 0 && !item.richHtml
    );
    const itemRef = useRef(item);
    itemRef.current = item;
    const linkDownPosRef = useRef<{ x: number; y: number } | null>(null);
    const lastEditorPasteAtRef = useRef(0);
    const pendingPasteTimerRef = useRef<number | null>(null);

    useEffect(() => {
      return () => {
        if (pendingPasteTimerRef.current !== null) {
          window.clearTimeout(pendingPasteTimerRef.current);
          pendingPasteTimerRef.current = null;
        }
      };
    }, []);

    const safeViewHtml = useMemo(
      () =>
        item.richHtml ? sanitizeRichHtml(item.richHtml, { preserveInlineColor: true }) : '',
      [item.richHtml]
    );

    // Initialize contentEditable DOM and focus whenever entering edit mode
    useLayoutEffect(() => {
      if (!isEditing) {
        clearSavedEditorSelection(itemRef.current.id);
        onInlineFormatStateChange?.(null);
        return;
      }
      const editor = editorRef.current;
      if (!editor) return;

      const cur = itemRef.current;
      draftRef.current = { content: cur.content, richHtml: cur.richHtml };
      setIsDraftEmpty(cur.content.trim().length === 0 && !cur.richHtml);
      onDraftChange(cur.id, cur.content, cur.richHtml);

      editor.innerHTML = cur.richHtml
        ? sanitizeRichHtml(cur.richHtml, { preserveInlineColor: true })
        : plainTextToEditableHtml(cur.content);

      editor.focus({ preventScroll: true });
      placeCaretAtEnd(editor);
      onInlineFormatStateChange?.(readInlineFormatState(editor));
    }, [isEditing, onDraftChange, onInlineFormatStateChange]);

    // Sync local draft when item content changes externally (e.g. Undo/Redo)
    useEffect(() => {
      const prev = draftRef.current;
      const sameContent = prev.content === item.content;
      const sameRich = (prev.richHtml ?? '') === (item.richHtml ?? '');
      if (sameContent && sameRich) return;

      draftRef.current = { content: item.content, richHtml: item.richHtml };
      setIsDraftEmpty(item.content.trim().length === 0 && !item.richHtml);

      if (isEditing && editorRef.current) {
        const domSnap = readEditorContent(editorRef.current);
        if (
          domSnap.content === item.content &&
          (domSnap.richHtml ?? '') === (item.richHtml ?? '')
        ) {
          draftRef.current = domSnap;
          return;
        }
        editorRef.current.innerHTML = item.richHtml
          ? sanitizeRichHtml(item.richHtml, { preserveInlineColor: true })
          : plainTextToEditableHtml(item.content);
        placeCaretAtEnd(editorRef.current);
      }
    }, [isEditing, item.content, item.richHtml]);

    // Track text selection inside active contentEditable so toolbar buttons can target fragments
    useEffect(() => {
      if (!isEditing) return;

      const handleSelectionChange = () => {
        const editor = editorRef.current;
        if (!editor) return;
        const range = captureEditorSelection(itemRef.current.id, editor);
        if (range) {
          onInlineFormatStateChange?.(readInlineFormatState(editor));
        } else {
          const activeEl = document.activeElement as HTMLElement | null;
          if (!activeEl?.closest('[data-text-toolbar="true"]')) {
            onInlineFormatStateChange?.(null);
          }
        }
      };

      document.addEventListener('selectionchange', handleSelectionChange);
      return () => {
        document.removeEventListener('selectionchange', handleSelectionChange);
      };
    }, [isEditing, onInlineFormatStateChange]);

    // Observe exact rendered height so single & multi selection frames and marquee hit-testing match DOM height
    useLayoutEffect(() => {
      const node = containerRef.current;
      if (!node) return;
      if (!onMeasureTextHeight && (!isSelected || !onMeasureSelectedHeight)) return;

      const report = () => {
        const h = node.offsetHeight;
        onMeasureTextHeight?.(itemRef.current.id, h);
        if (isSelected && onMeasureSelectedHeight) {
          onMeasureSelectedHeight(h);
          const bottom = itemRef.current.y + h + 160;
          onRequestExpandSheet?.(bottom);
        }
      };

      report();
      const observer = new ResizeObserver(report);
      observer.observe(node);
      return () => observer.disconnect();
    }, [
      isSelected,
      isEditing,
      item.width,
      item.fontSize,
      item.lineHeight,
      item.content,
      item.richHtml,
      onMeasureSelectedHeight,
      onMeasureTextHeight,
      onRequestExpandSheet,
    ]);

    const syncFromEditorDom = useCallback(() => {
      const editor = editorRef.current;
      if (!editor) return draftRef.current;
      const snap = readEditorContent(editor);
      draftRef.current = snap;
      const nextEmpty = snap.content.trim().length === 0 && !snap.richHtml;
      setIsDraftEmpty((prev) => (prev === nextEmpty ? prev : nextEmpty));
      onDraftChange(itemRef.current.id, snap.content, snap.richHtml);
      return snap;
    }, [onDraftChange]);

    const typographyStyle: React.CSSProperties = {
      fontFamily: getFontFamilyCss(item.fontFamily),
      fontSize: `${item.fontSize}px`,
      fontWeight: item.bold ? 700 : 400,
      fontStyle: item.italic ? 'italic' : 'normal',
      textDecorationLine: buildTextDecoration(item.underline, item.strikethrough),
      textAlign: item.align,
      lineHeight: item.lineHeight,
      color: item.color,
      overflowWrap: 'anywhere',
      wordBreak: 'break-word',
    };

    const hasBackground = item.backgroundColor !== 'transparent';
    const isEmpty = isEditing ? isDraftEmpty : item.content.trim().length === 0 && !safeViewHtml;
    const hasOffset = dragOffsetX !== 0 || dragOffsetY !== 0;

    return (
      <div
        ref={containerRef}
        data-board-text-id={item.id}
        onPointerDown={(e) => {
          if (!interactive) return;
          if (!isEditing) {
            const anchor = (e.target as HTMLElement | null)?.closest('a[href]');
            linkDownPosRef.current = anchor ? { x: e.clientX, y: e.clientY } : null;
          }
          onPointerDown(e, item);
        }}
        onClick={(e) => {
          if (isEditing) return;
          const anchor = (e.target as HTMLElement | null)?.closest('a[href]');
          if (!anchor) return;
          const down = linkDownPosRef.current;
          linkDownPosRef.current = null;
          if (down && !(e.ctrlKey || e.metaKey)) {
            const moved = Math.hypot(e.clientX - down.x, e.clientY - down.y);
            if (moved >= 4) {
              e.preventDefault();
              return;
            }
          }
          e.stopPropagation();
        }}
        onDragStart={(e) => {
          if (!isEditing) e.preventDefault();
        }}
        onDoubleClick={(e) => {
          if (!interactive) return;
          e.stopPropagation();
          onDoubleClick(item);
        }}
        style={{
          position: 'absolute',
          left: `${item.x}px`,
          top: `${item.y}px`,
          width: `${item.width}px`,
          transform: hasOffset ? `translate3d(${dragOffsetX}px, ${dragOffsetY}px, 0)` : undefined,
          willChange: hasOffset ? 'transform' : undefined,
          backgroundColor: hasBackground ? item.backgroundColor : 'transparent',
          touchAction: interactive && !isEditing ? 'none' : 'auto',
        }}
        className={`rounded-md transition-shadow ${
          interactive
            ? isEditing
              ? 'pointer-events-auto cursor-text select-text'
              : strokeHoverCursor === 'move'
              ? 'pointer-events-auto cursor-move select-none'
              : strokeHoverCursor === 'pointer'
              ? 'pointer-events-auto cursor-pointer select-none'
              : isSelected
              ? 'pointer-events-auto cursor-move select-none'
              : 'pointer-events-auto cursor-pointer select-none hover:outline-1 hover:outline-blue-400/70'
            : 'pointer-events-none select-none'
        }`}
      >
        {isEditing ? (
          <div className="relative">
            {isDraftEmpty && (
              <div
                aria-hidden="true"
                style={typographyStyle}
                className="pointer-events-none select-none absolute inset-0 px-3 py-2 text-zinc-400/75"
              >
                Введите текст…
              </div>
            )}
            <div
              ref={editorRef}
              contentEditable
              suppressContentEditableWarning
              role="textbox"
              aria-multiline="true"
              aria-label="Редактирование текста на доске"
              data-board-text-editor="true"
              data-board-text-editor-id={item.id}
              onPointerDown={(e) => e.stopPropagation()}
              onInput={() => {
                syncFromEditorDom();
              }}
              onPaste={(e) => {
                lastEditorPasteAtRef.current = performance.now();
                if (pendingPasteTimerRef.current !== null) {
                  window.clearTimeout(pendingPasteTimerRef.current);
                  pendingPasteTimerRef.current = null;
                }
                e.preventDefault();
                e.stopPropagation();
                const editor = editorRef.current;
                if (!editor) return;
                const parsed = parseClipboardForRichText(e.clipboardData);
                if (!parsed) return;
                const snap = insertPastedContentAtSelection(editor, parsed);
                draftRef.current = snap;
                const nextEmpty = snap.content.trim().length === 0 && !snap.richHtml;
                setIsDraftEmpty((prev) => (prev === nextEmpty ? prev : nextEmpty));
                onDraftChange(itemRef.current.id, snap.content, snap.richHtml);
                onInlineFormatStateChange?.(readInlineFormatState(editor));
              }}
              onDrop={(e) => {
                e.preventDefault();
                const editor = editorRef.current;
                if (!editor) return;
                const parsed = parseClipboardForRichText(e.dataTransfer);
                if (!parsed) return;
                const snap = insertPastedContentAtSelection(editor, parsed);
                draftRef.current = snap;
                const nextEmpty = snap.content.trim().length === 0 && !snap.richHtml;
                setIsDraftEmpty((prev) => (prev === nextEmpty ? prev : nextEmpty));
                onDraftChange(itemRef.current.id, snap.content, snap.richHtml);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  e.preventDefault();
                  e.stopPropagation();
                  const snap = syncFromEditorDom();
                  onCommitContent(itemRef.current.id, snap.content, true, snap.richHtml);
                } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                  e.preventDefault();
                  e.stopPropagation();
                  const snap = syncFromEditorDom();
                  onCommitContent(itemRef.current.id, snap.content, true, snap.richHtml);
                } else if (
                  (e.ctrlKey || e.metaKey) &&
                  !e.altKey &&
                  !e.shiftKey &&
                  (e.code === 'KeyV' || e.key.toLowerCase() === 'v')
                ) {
                  const triggerAt = performance.now();
                  if (pendingPasteTimerRef.current !== null) {
                    window.clearTimeout(pendingPasteTimerRef.current);
                  }
                  pendingPasteTimerRef.current = window.setTimeout(() => {
                    pendingPasteTimerRef.current = null;
                    if (lastEditorPasteAtRef.current >= triggerAt) return;
                    void readAsyncClipboardPayload().then((payload) => {
                      if (!payload || lastEditorPasteAtRef.current >= triggerAt) return;
                      const editor = editorRef.current;
                      if (!editor || !editor.isConnected) return;
                      const parsed = parseClipboardStrings(payload.html, payload.plain);
                      if (!parsed) return;
                      const snap = insertPastedContentAtSelection(editor, parsed);
                      draftRef.current = snap;
                      const nextEmpty = snap.content.trim().length === 0 && !snap.richHtml;
                      setIsDraftEmpty((prev) => (prev === nextEmpty ? prev : nextEmpty));
                      onDraftChange(itemRef.current.id, snap.content, snap.richHtml);
                      onInlineFormatStateChange?.(readInlineFormatState(editor));
                    });
                  }, 55);
                }
              }}
              onKeyUp={() => {
                const editor = editorRef.current;
                if (!editor) return;
                captureEditorSelection(itemRef.current.id, editor);
                onInlineFormatStateChange?.(readInlineFormatState(editor));
              }}
              onBlur={(e) => {
                const snap = syncFromEditorDom();
                const nextFocused = e.relatedTarget as HTMLElement | null;
                if (nextFocused && nextFocused.closest('[data-text-toolbar="true"]')) {
                  // Persist typed text while keeping block selected/editing when interacting with formatting controls
                  const cur = itemRef.current;
                  if (
                    snap.content !== cur.content ||
                    (snap.richHtml ?? '') !== (cur.richHtml ?? '')
                  ) {
                    onCommitContent(cur.id, snap.content, false, snap.richHtml);
                  }
                  return;
                }
                onCommitContent(itemRef.current.id, snap.content, true, snap.richHtml);
              }}
              style={typographyStyle}
              className="board-rich-text w-full bg-transparent border-0 outline-none px-3 py-2 min-h-[1.5em] whitespace-pre-wrap"
            />
          </div>
        ) : (
          <div
            style={typographyStyle}
            className="px-3 py-2 min-h-[1.5em]"
          >
            {isEmpty ? (
              <span className="opacity-40 select-none">Двойной клик для ввода…</span>
            ) : safeViewHtml ? (
              <div
                className="board-rich-text"
                dangerouslySetInnerHTML={{ __html: safeViewHtml }}
              />
            ) : (
              <div className="whitespace-pre-wrap">{item.content}</div>
            )}
          </div>
        )}
      </div>
    );
  }
);

BoardTextTile.displayName = 'BoardTextTile';

/* ───────────────────────── Board Texts Underlay Layer ───────────────────────── */

export const BoardTextsLayer: React.FC<{
  texts: TextItem[];
  selectedTextId: string | null;
  multiSelectedTextIds?: ReadonlySet<string> | null;
  groupDragOffset?: { dx: number; dy: number } | null;
  singleDragOffset?: { id: string; dx: number; dy: number } | null;
  editingTextId: string | null;
  interactive: boolean;
  strokeHoverCursor?: 'move' | 'pointer' | null;
  onTextPointerDown: (e: React.PointerEvent<HTMLDivElement>, item: TextItem) => void;
  onTextDoubleClick: (item: TextItem) => void;
  onTextDraftChange: (textId: string, draftContent: string, draftRichHtml?: string) => void;
  onCommitContent: (
    textId: string,
    nextContent: string,
    exitEditing: boolean,
    nextRichHtml?: string
  ) => void;
  onInlineFormatStateChange?: (state: InlineFormatState | null) => void;
  onMeasureSelectedHeight: (height: number) => void;
  onMeasureTextHeight?: (textId: string, height: number) => void;
  onRequestExpandSheet?: (minHeight: number) => void;
}> = React.memo(({
  texts,
  selectedTextId,
  multiSelectedTextIds = null,
  groupDragOffset = null,
  singleDragOffset = null,
  editingTextId,
  interactive,
  strokeHoverCursor = null,
  onTextPointerDown,
  onTextDoubleClick,
  onTextDraftChange,
  onCommitContent,
  onInlineFormatStateChange,
  onMeasureSelectedHeight,
  onMeasureTextHeight,
  onRequestExpandSheet,
}) => {
  if (texts.length === 0) return null;

  return (
    <div
      aria-label="Текстовые блоки на доске"
      className="absolute inset-0 z-[8] isolate pointer-events-none"
    >
      {texts.map((item) => {
        const isMultiSelected = Boolean(multiSelectedTextIds?.has(item.id));
        const isSelected = item.id === selectedTextId || isMultiSelected;
        const offsetX =
          isMultiSelected && groupDragOffset
            ? groupDragOffset.dx
            : singleDragOffset && singleDragOffset.id === item.id
            ? singleDragOffset.dx
            : 0;
        const offsetY =
          isMultiSelected && groupDragOffset
            ? groupDragOffset.dy
            : singleDragOffset && singleDragOffset.id === item.id
            ? singleDragOffset.dy
            : 0;

        return (
          <BoardTextTile
            key={item.id}
            item={item}
            isSelected={isSelected}
            isEditing={item.id === editingTextId}
            interactive={interactive}
            strokeHoverCursor={strokeHoverCursor}
            dragOffsetX={offsetX}
            dragOffsetY={offsetY}
            onPointerDown={onTextPointerDown}
            onDoubleClick={onTextDoubleClick}
            onDraftChange={onTextDraftChange}
            onCommitContent={onCommitContent}
            onInlineFormatStateChange={
              item.id === editingTextId ? onInlineFormatStateChange : undefined
            }
            onMeasureSelectedHeight={
              item.id === selectedTextId ? onMeasureSelectedHeight : undefined
            }
            onMeasureTextHeight={onMeasureTextHeight}
            onRequestExpandSheet={onRequestExpandSheet}
          />
        );
      })}
    </div>
  );
});

BoardTextsLayer.displayName = 'BoardTextsLayer';

/* ───────────────────────── Active Text Selection Outline & Width Handles ───────────────────────── */

export const BoardTextSelectionOverlay: React.FC<{
  item: TextItem;
  measuredHeight: number;
  isEditing: boolean;
  isResizingWidth: boolean;
  sheetWidth: number;
  onStartResizeWidth: (
    e: React.PointerEvent<HTMLButtonElement>,
    item: TextItem,
    side: TextResizeSide
  ) => void;
  onToggleEdit: (item: TextItem) => void;
  onDuplicate: (textId: string) => void;
  onDelete: (textId: string) => void;
}> = React.memo(({
  item,
  measuredHeight,
  isEditing,
  isResizingWidth,
  sheetWidth,
  onStartResizeWidth,
  onToggleEdit,
  onDuplicate,
  onDelete,
}) => {
  const height = Math.max(36, measuredHeight);
  const showActionsBelow = item.y < 48;

  const halfBar = Math.min(172, Math.max(0, sheetWidth / 2 - 8));
  const anchorX = Math.max(halfBar, Math.min(sheetWidth - halfBar, item.x + item.width / 2));
  const offsetX = anchorX - (item.x + item.width / 2);

  return (
    <div className="absolute inset-0 z-[20] pointer-events-none">
      <div
        style={{
          left: `${item.x}px`,
          top: `${item.y}px`,
          width: `${item.width}px`,
          height: `${height}px`,
        }}
        className={`absolute rounded-md pointer-events-none ${
          isEditing
            ? 'border-2 border-dashed border-blue-500'
            : 'border-2 border-blue-600'
        }`}
      >
        {/* Left width resize handle */}
        <button
          type="button"
          data-text-toolbar="true"
          aria-label="Изменить ширину текстового блока слева"
          title="Потяните, чтобы изменить ширину"
          onPointerDown={(e) => onStartResizeWidth(e, item, 'w')}
          className="pointer-events-auto absolute top-0 bottom-0 -left-3 w-5 flex items-center justify-center cursor-ew-resize focus-visible:outline-none group"
        >
          <span className="w-1.5 h-6 max-h-[70%] rounded-full bg-white border-2 border-blue-600 shadow-xs transition-transform group-hover:scale-y-115" />
        </button>

        {/* Right width resize handle */}
        <button
          type="button"
          data-text-toolbar="true"
          aria-label="Изменить ширину текстового блока справа"
          title="Потяните, чтобы изменить ширину"
          onPointerDown={(e) => onStartResizeWidth(e, item, 'e')}
          className="pointer-events-auto absolute top-0 bottom-0 -right-3 w-5 flex items-center justify-center cursor-ew-resize focus-visible:outline-none group"
        >
          <span className="w-1.5 h-6 max-h-[70%] rounded-full bg-white border-2 border-blue-600 shadow-xs transition-transform group-hover:scale-y-115" />
        </button>

        {/* Compact contextual action strip on selected block */}
        <div
          role="toolbar"
          data-text-toolbar="true"
          aria-label="Действия с текстовым блоком"
          onPointerDown={(e) => e.stopPropagation()}
          onMouseDown={(e) => e.preventDefault()}
          style={{
            left: '50%',
            transform: `translateX(calc(-50% + ${offsetX}px))`,
          }}
          className={`pointer-events-auto absolute ${
            showActionsBelow ? 'top-full mt-2.5' : 'bottom-full mb-2.5'
          } bg-white/95 backdrop-blur-sm border border-zinc-200 rounded-lg shadow-[0_4px_16px_rgba(0,0,0,0.08)] px-1.5 py-1 flex items-center gap-1 whitespace-nowrap select-none`}
        >
          <button
            type="button"
            onClick={() => onToggleEdit(item)}
            title={isEditing ? 'Завершить редактирование (Esc)' : 'Редактировать текст (двойной клик)'}
            className="h-6 px-2 rounded-md inline-flex items-center gap-1 text-xs font-medium text-zinc-700 hover:text-zinc-950 hover:bg-zinc-100 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            {isEditing ? (
              <>
                <Check className="w-3.5 h-3.5 text-blue-600" />
                <span>Готово</span>
              </>
            ) : (
              <>
                <Pencil className="w-3 h-3" />
                <span>Изменить</span>
              </>
            )}
          </button>

          {isResizingWidth && (
            <>
              <div className="w-px h-3.5 bg-zinc-200 mx-0.5 shrink-0" aria-hidden="true" />
              <span className="px-1 text-[11px] text-zinc-500 font-mono-tabular">
                {Math.round(item.width)} px
              </span>
            </>
          )}

          <div className="w-px h-3.5 bg-zinc-200 mx-0.5 shrink-0" aria-hidden="true" />

          <button
            type="button"
            onClick={() => onDuplicate(item.id)}
            title="Дублировать текстовый блок"
            aria-label="Дублировать текстовый блок"
            className="h-6 px-2 rounded-md inline-flex items-center gap-1 text-xs font-medium text-zinc-700 hover:text-zinc-950 hover:bg-zinc-100 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Copy className="w-3.5 h-3.5" />
            <span>Дублировать</span>
          </button>

          <button
            type="button"
            onClick={() => onDelete(item.id)}
            title="Удалить текстовый блок (Delete)"
            aria-label="Удалить текстовый блок"
            className="h-6 px-2 rounded-md inline-flex items-center gap-1 text-xs font-medium text-zinc-600 hover:text-red-600 hover:bg-red-50 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Trash2 className="w-3.5 h-3.5" />
            <span>Удалить</span>
          </button>
        </div>
      </div>
    </div>
  );
});

BoardTextSelectionOverlay.displayName = 'BoardTextSelectionOverlay';

/* ───────────────────────── Floating Text Formatting Bar ───────────────────────── */

interface TextControlsBarProps {
  style: TextStyle;
  hasSelection: boolean;
  onUpdateStyle: (patch: Partial<TextStyle>) => void;
  onDuplicateSelected?: () => void;
  onDeleteSelected?: () => void;
}

export const TextControlsBar: React.FC<TextControlsBarProps> = React.memo(({
  style,
  hasSelection,
  onUpdateStyle,
  onDuplicateSelected,
  onDeleteSelected,
}) => {
  const [openPicker, setOpenPicker] = useState<'none' | 'color' | 'bg'>('none');
  const barRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (openPicker === 'none') return;
    const handleOutside = (event: MouseEvent) => {
      if (barRef.current && !barRef.current.contains(event.target as Node)) {
        setOpenPicker('none');
      }
    };
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpenPicker('none');
    };
    document.addEventListener('mousedown', handleOutside);
    document.addEventListener('keydown', handleEscape);
    return () => {
      document.removeEventListener('mousedown', handleOutside);
      document.removeEventListener('keydown', handleEscape);
    };
  }, [openPicker]);

  const keepFocusMouseDown = (e: React.MouseEvent) => {
    const tag = (e.target as HTMLElement).tagName;
    if (tag !== 'SELECT' && tag !== 'OPTION' && tag !== 'INPUT') {
      e.preventDefault();
    }
  };

  const stepFontSize = (delta: number) => {
    const next = Math.min(MAX_FONT_SIZE, Math.max(MIN_FONT_SIZE, style.fontSize + delta));
    onUpdateStyle({ fontSize: next });
  };

  const isBgTransparent = style.backgroundColor === 'transparent';

  return (
    <div className="sticky top-3 z-20 flex justify-center pointer-events-none px-3 h-0 overflow-visible">
      <div
        ref={barRef}
        role="region"
        data-text-toolbar="true"
        aria-label="Настройки текста"
        onPointerDown={(e) => e.stopPropagation()}
        onMouseDown={keepFocusMouseDown}
        className="pointer-events-auto max-w-full bg-white/95 backdrop-blur-sm border border-zinc-200 rounded-xl shadow-[0_4px_20px_rgba(0,0,0,0.08)] px-2.5 py-1.5 flex flex-wrap items-center gap-x-2 gap-y-1.5 select-none"
      >
        {/* 1. Font Family */}
        <label className="relative inline-flex items-center shrink-0" title="Семейство шрифта">
          <span className="sr-only">Семейство шрифта</span>
          <select
            aria-label="Семейство шрифта"
            value={style.fontFamily}
            onChange={(e) => onUpdateStyle({ fontFamily: e.target.value as TextFontFamily })}
            style={{ fontFamily: getFontFamilyCss(style.fontFamily) }}
            className="h-7 pl-2 pr-6 rounded-md border border-zinc-200 bg-white hover:border-zinc-300 text-xs font-medium text-zinc-900 appearance-none cursor-pointer focus-visible:outline-2 focus-visible:outline-blue-600"
          >
            {TEXT_FONT_OPTIONS.map((font) => (
              <option key={font.id} value={font.id} style={{ fontFamily: font.cssFamily }}>
                {font.label}
              </option>
            ))}
          </select>
          <ChevronDown
            aria-hidden="true"
            className="w-3 h-3 text-zinc-400 pointer-events-none absolute right-1.5"
          />
        </label>

        {/* 2. Font Size */}
        <div
          className="inline-flex items-center border border-zinc-200 rounded-md bg-white shrink-0"
          title="Размер шрифта"
        >
          <button
            type="button"
            aria-label="Уменьшить размер шрифта"
            onClick={() => stepFontSize(-2)}
            disabled={style.fontSize <= MIN_FONT_SIZE}
            className="h-7 w-6 inline-flex items-center justify-center text-zinc-600 hover:text-zinc-950 hover:bg-zinc-100 rounded-l-md disabled:opacity-35 cursor-pointer"
          >
            <Minus className="w-3 h-3" />
          </button>
          <div className="relative flex items-center">
            <select
              aria-label="Размер шрифта"
              value={
                TEXT_FONT_SIZE_PRESETS.includes(style.fontSize)
                  ? String(style.fontSize)
                  : 'custom'
              }
              onChange={(e) => {
                const parsed = Number(e.target.value);
                if (Number.isFinite(parsed)) {
                  onUpdateStyle({ fontSize: parsed });
                }
              }}
              className="h-7 pl-1.5 pr-4 bg-transparent text-xs font-mono-tabular text-zinc-900 appearance-none cursor-pointer focus-visible:outline-none text-center"
            >
              {!TEXT_FONT_SIZE_PRESETS.includes(style.fontSize) && (
                <option value="custom">{style.fontSize}</option>
              )}
              {TEXT_FONT_SIZE_PRESETS.map((sz) => (
                <option key={sz} value={String(sz)}>
                  {sz}
                </option>
              ))}
            </select>
            <ChevronDown
              aria-hidden="true"
              className="w-2.5 h-2.5 text-zinc-400 pointer-events-none absolute right-1"
            />
          </div>
          <button
            type="button"
            aria-label="Увеличить размер шрифта"
            onClick={() => stepFontSize(2)}
            disabled={style.fontSize >= MAX_FONT_SIZE}
            className="h-7 w-6 inline-flex items-center justify-center text-zinc-600 hover:text-zinc-950 hover:bg-zinc-100 rounded-r-md disabled:opacity-35 cursor-pointer"
          >
            <Plus className="w-3 h-3" />
          </button>
        </div>

        <div className="hidden sm:block w-px h-5 bg-zinc-200 shrink-0" aria-hidden="true" />

        {/* 3. Text Color Popover */}
        <div className="relative shrink-0">
          <button
            type="button"
            title="Цвет текста"
            aria-label="Цвет текста"
            aria-expanded={openPicker === 'color'}
            onClick={() => setOpenPicker((p) => (p === 'color' ? 'none' : 'color'))}
            className={`h-7 px-2 rounded-md inline-flex flex-col items-center justify-center gap-0.5 border transition-colors cursor-pointer ${
              openPicker === 'color'
                ? 'border-zinc-400 bg-zinc-100'
                : 'border-zinc-200 bg-white hover:bg-zinc-50'
            }`}
          >
            <Type className="w-3.5 h-3.5 text-zinc-800" />
            <span
              className="w-4 h-1 rounded-full border border-black/15"
              style={{ backgroundColor: style.color }}
            />
          </button>

          {openPicker === 'color' && (
            <div
              data-text-toolbar="true"
              className="absolute left-0 top-full mt-2 w-56 bg-white border border-zinc-200 rounded-lg shadow-lg p-2.5 z-50 space-y-2"
            >
              <div className="text-[11px] font-medium text-zinc-500">Цвет текста</div>
              <div className="flex flex-wrap items-center gap-1.5">
                {TEXT_COLOR_SWATCHES.map((swatch) => {
                  const selected = style.color.toUpperCase() === swatch.hex.toUpperCase();
                  return (
                    <button
                      key={swatch.hex}
                      type="button"
                      title={swatch.label}
                      aria-label={`Цвет текста: ${swatch.label}`}
                      onClick={() => {
                        onUpdateStyle({ color: swatch.hex });
                        setOpenPicker('none');
                      }}
                      style={{ backgroundColor: swatch.hex }}
                      className={`w-6 h-6 rounded-full transition-transform cursor-pointer ${
                        selected
                          ? 'ring-2 ring-zinc-900 ring-offset-2 scale-105'
                          : 'border border-black/15 hover:scale-110'
                      }`}
                    />
                  );
                })}
                <label
                  title="Свой цвет текста"
                  className="relative w-6 h-6 rounded-full border border-zinc-300 overflow-hidden cursor-pointer flex items-center justify-center hover:border-zinc-500"
                  style={{
                    background:
                      'conic-gradient(#EF4444, #F59E0B, #10B981, #3B82F6, #8B5CF6, #EC4899, #EF4444)',
                  }}
                >
                  <input
                    type="color"
                    aria-label="Выбрать произвольный цвет текста"
                    value={style.color}
                    onChange={(e) => onUpdateStyle({ color: e.target.value })}
                    className="opacity-0 absolute inset-0 w-full h-full cursor-pointer"
                  />
                  <span
                    className="w-2.5 h-2.5 rounded-full border border-white shadow-xs pointer-events-none"
                    style={{ backgroundColor: style.color }}
                  />
                </label>
              </div>
            </div>
          )}
        </div>

        {/* 4. Background / Backdrop Color Popover */}
        <div className="relative shrink-0">
          <button
            type="button"
            title="Цвет фона / подложки"
            aria-label="Цвет фона / подложки"
            aria-expanded={openPicker === 'bg'}
            onClick={() => setOpenPicker((p) => (p === 'bg' ? 'none' : 'bg'))}
            className={`h-7 px-2 rounded-md inline-flex flex-col items-center justify-center gap-0.5 border transition-colors cursor-pointer ${
              openPicker === 'bg'
                ? 'border-zinc-400 bg-zinc-100'
                : 'border-zinc-200 bg-white hover:bg-zinc-50'
            }`}
          >
            <PaintBucket className="w-3.5 h-3.5 text-zinc-700" />
            <span
              className="w-4 h-1 rounded-full border border-black/15"
              style={
                isBgTransparent
                  ? {
                      background:
                        'repeating-linear-gradient(135deg, #e4e4e7 0 2px, #ffffff 2px 4px)',
                    }
                  : { backgroundColor: style.backgroundColor }
              }
            />
          </button>

          {openPicker === 'bg' && (
            <div
              data-text-toolbar="true"
              className="absolute left-0 top-full mt-2 w-56 bg-white border border-zinc-200 rounded-lg shadow-lg p-2.5 z-50 space-y-2"
            >
              <div className="text-[11px] font-medium text-zinc-500">Фон / подложка</div>
              <div className="flex flex-wrap items-center gap-1.5">
                {TEXT_BG_SWATCHES.map((swatch) => {
                  const selected =
                    style.backgroundColor.toUpperCase() === swatch.value.toUpperCase();
                  const isNone = swatch.value === 'transparent';
                  return (
                    <button
                      key={swatch.value}
                      type="button"
                      title={swatch.label}
                      aria-label={`Фон: ${swatch.label}`}
                      onClick={() => {
                        onUpdateStyle({ backgroundColor: swatch.value });
                        setOpenPicker('none');
                      }}
                      style={
                        isNone
                          ? {
                              background:
                                'linear-gradient(135deg, transparent 44%, #dc2626 45%, #dc2626 55%, transparent 56%), #ffffff',
                            }
                          : { backgroundColor: swatch.value }
                      }
                      className={`w-6 h-6 rounded-full transition-transform cursor-pointer ${
                        selected
                          ? 'ring-2 ring-zinc-900 ring-offset-2 scale-105'
                          : 'border border-black/15 hover:scale-110'
                      }`}
                    />
                  );
                })}
                <label
                  title="Свой цвет фона"
                  className="relative w-6 h-6 rounded-full border border-zinc-300 overflow-hidden cursor-pointer flex items-center justify-center hover:border-zinc-500"
                  style={{
                    background:
                      'conic-gradient(#EF4444, #F59E0B, #10B981, #3B82F6, #8B5CF6, #EC4899, #EF4444)',
                  }}
                >
                  <input
                    type="color"
                    aria-label="Выбрать произвольный цвет фона"
                    value={isBgTransparent ? '#FEF9C3' : style.backgroundColor}
                    onChange={(e) => onUpdateStyle({ backgroundColor: e.target.value })}
                    className="opacity-0 absolute inset-0 w-full h-full cursor-pointer"
                  />
                  <span
                    className="w-2.5 h-2.5 rounded-full border border-white shadow-xs pointer-events-none"
                    style={{
                      backgroundColor: isBgTransparent ? '#ffffff' : style.backgroundColor,
                    }}
                  />
                </label>
              </div>
            </div>
          )}
        </div>

        <div className="hidden sm:block w-px h-5 bg-zinc-200 shrink-0" aria-hidden="true" />

        {/* 5. Font Style & Decoration (Bold, Italic, Underline, Strikethrough) */}
        <div
          role="group"
          aria-label="Начертание"
          className="flex items-center gap-0.5 bg-zinc-100 p-0.5 rounded-lg shrink-0"
        >
          <button
            type="button"
            aria-pressed={style.bold}
            title="Жирный"
            aria-label="Жирный"
            onClick={() => onUpdateStyle({ bold: !style.bold })}
            className={`h-6 w-7 rounded-md inline-flex items-center justify-center transition-colors cursor-pointer ${
              style.bold
                ? 'bg-white text-zinc-950 shadow-xs'
                : 'text-zinc-600 hover:text-zinc-950'
            }`}
          >
            <Bold className="w-3.5 h-3.5" />
          </button>

          <button
            type="button"
            aria-pressed={style.italic}
            title="Курсив"
            aria-label="Курсив"
            onClick={() => onUpdateStyle({ italic: !style.italic })}
            className={`h-6 w-7 rounded-md inline-flex items-center justify-center transition-colors cursor-pointer ${
              style.italic
                ? 'bg-white text-zinc-950 shadow-xs'
                : 'text-zinc-600 hover:text-zinc-950'
            }`}
          >
            <Italic className="w-3.5 h-3.5" />
          </button>

          <button
            type="button"
            aria-pressed={style.underline}
            title="Подчёркнутый"
            aria-label="Подчёркнутый"
            onClick={() => onUpdateStyle({ underline: !style.underline })}
            className={`h-6 w-7 rounded-md inline-flex items-center justify-center transition-colors cursor-pointer ${
              style.underline
                ? 'bg-white text-zinc-950 shadow-xs'
                : 'text-zinc-600 hover:text-zinc-950'
            }`}
          >
            <Underline className="w-3.5 h-3.5" />
          </button>

          <button
            type="button"
            aria-pressed={style.strikethrough}
            title="Зачёркнутый"
            aria-label="Зачёркнутый"
            onClick={() => onUpdateStyle({ strikethrough: !style.strikethrough })}
            className={`h-6 w-7 rounded-md inline-flex items-center justify-center transition-colors cursor-pointer ${
              style.strikethrough
                ? 'bg-white text-zinc-950 shadow-xs'
                : 'text-zinc-600 hover:text-zinc-950'
            }`}
          >
            <Strikethrough className="w-3.5 h-3.5" />
          </button>
        </div>

        {/* 6. Alignment (Left / Center / Right) */}
        <div
          role="radiogroup"
          aria-label="Выравнивание текста"
          className="flex items-center gap-0.5 bg-zinc-100 p-0.5 rounded-lg shrink-0"
        >
          {(
            [
              { id: 'left', label: 'По левому краю', Icon: AlignLeft },
              { id: 'center', label: 'По центру', Icon: AlignCenter },
              { id: 'right', label: 'По правому краю', Icon: AlignRight },
            ] as const
          ).map(({ id, label, Icon }) => {
            const active = style.align === id;
            return (
              <button
                key={id}
                type="button"
                role="radio"
                aria-checked={active}
                title={label}
                aria-label={label}
                onClick={() => onUpdateStyle({ align: id })}
                className={`h-6 w-7 rounded-md inline-flex items-center justify-center transition-colors cursor-pointer ${
                  active
                    ? 'bg-white text-zinc-950 shadow-xs'
                    : 'text-zinc-600 hover:text-zinc-950'
                }`}
              >
                <Icon className="w-3.5 h-3.5" />
              </button>
            );
          })}
        </div>

        <div className="hidden sm:block w-px h-5 bg-zinc-200 shrink-0" aria-hidden="true" />

        {/* 7. Line Height */}
        <label
          className="relative inline-flex items-center gap-1.5 text-xs text-zinc-600 shrink-0"
          title="Межстрочный интервал"
        >
          <span className="whitespace-nowrap">Интервал</span>
          <div className="relative inline-flex items-center">
            <select
              aria-label="Межстрочный интервал"
              value={
                TEXT_LINE_HEIGHT_OPTIONS.some((opt) => Math.abs(opt.value - style.lineHeight) < 0.01)
                  ? String(
                      TEXT_LINE_HEIGHT_OPTIONS.find(
                        (opt) => Math.abs(opt.value - style.lineHeight) < 0.01
                      )!.value
                    )
                  : 'custom'
              }
              onChange={(e) => {
                const parsed = Number(e.target.value);
                if (Number.isFinite(parsed)) {
                  onUpdateStyle({ lineHeight: parsed });
                }
              }}
              className="h-7 pl-2 pr-5 rounded-md border border-zinc-200 bg-white hover:border-zinc-300 text-xs font-mono-tabular text-zinc-900 appearance-none cursor-pointer focus-visible:outline-2 focus-visible:outline-blue-600"
            >
              {!TEXT_LINE_HEIGHT_OPTIONS.some(
                (opt) => Math.abs(opt.value - style.lineHeight) < 0.01
              ) && <option value="custom">{style.lineHeight.toFixed(2)}</option>}
              {TEXT_LINE_HEIGHT_OPTIONS.map((opt) => (
                <option key={opt.value} value={String(opt.value)}>
                  {opt.label}
                </option>
              ))}
            </select>
            <ChevronDown
              aria-hidden="true"
              className="w-3 h-3 text-zinc-400 pointer-events-none absolute right-1"
            />
          </div>
        </label>

        {hasSelection && (onDuplicateSelected || onDeleteSelected) && (
          <>
            <div className="hidden sm:block w-px h-5 bg-zinc-200 shrink-0" aria-hidden="true" />
            {onDuplicateSelected && (
              <button
                type="button"
                onClick={onDuplicateSelected}
                title="Дублировать выделенный текст"
                aria-label="Дублировать выделенный текст"
                className="h-7 w-7 rounded-md inline-flex items-center justify-center text-zinc-600 hover:text-zinc-950 hover:bg-zinc-100 transition-colors shrink-0 cursor-pointer"
              >
                <Copy className="w-3.5 h-3.5" />
              </button>
            )}
            {onDeleteSelected && (
              <button
                type="button"
                onClick={onDeleteSelected}
                title="Удалить выделенный текст (Delete)"
                aria-label="Удалить выделенный текст"
                className="h-7 w-7 rounded-md inline-flex items-center justify-center text-zinc-500 hover:text-red-600 hover:bg-red-50 transition-colors shrink-0 cursor-pointer"
              >
                <Trash2 className="w-3.5 h-3.5" />
              </button>
            )}
          </>
        )}
      </div>
    </div>
  );
});

TextControlsBar.displayName = 'TextControlsBar';
