import {
  extractPlainTextFromHtml,
  hasMeaningfulRichFormatting,
  normalizeCssColorToHex,
  ParsedClipboardTextResult,
  plainTextToEditableHtml,
  sanitizeRichHtml,
} from './richTextPaste';

/* ───────────────────────── Inline Selection & Format State ───────────────────────── */

export interface InlineFormatState {
  hasNonEmptySelection: boolean;
  bold: boolean;
  italic: boolean;
  underline: boolean;
  strikethrough: boolean;
  color: string | null;
}

export interface InlineFormatPatch {
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strikethrough?: boolean;
  color?: string;
}

export interface EditorContentSnapshot {
  content: string;
  richHtml?: string;
}

interface SavedEditorSelection {
  textId: string;
  range: Range;
}

let savedEditorSelection: SavedEditorSelection | null = null;

export const getActiveEditorElement = (textId: string): HTMLElement | null => {
  if (typeof document === 'undefined') return null;
  const escaped =
    typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
      ? CSS.escape(textId)
      : textId.replace(/["\\]/g, '\\$&');
  return document.querySelector<HTMLElement>(`[data-board-text-editor-id="${escaped}"]`);
};

export const clearSavedEditorSelection = (textId?: string): void => {
  if (!textId || savedEditorSelection?.textId === textId) {
    savedEditorSelection = null;
  }
};

const isRangeInsideElement = (range: Range, el: HTMLElement): boolean =>
  el.contains(range.startContainer) && el.contains(range.endContainer);

export const captureEditorSelection = (textId: string, editorEl: HTMLElement): Range | null => {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0) return null;
  const range = sel.getRangeAt(0);
  if (!isRangeInsideElement(range, editorEl)) return null;
  if (!range.collapsed) {
    savedEditorSelection = {
      textId,
      range: range.cloneRange(),
    };
  } else if (savedEditorSelection?.textId === textId) {
    savedEditorSelection = null;
  }
  return range;
};

export const placeCaretAtEnd = (editorEl: HTMLElement): void => {
  const sel = window.getSelection();
  if (!sel) return;
  const range = document.createRange();
  range.selectNodeContents(editorEl);
  range.collapse(false);
  sel.removeAllRanges();
  sel.addRange(range);
};

/* ───────────────────────── Read Editor Content & Format State ───────────────────────── */

export const readEditorContent = (editorEl: HTMLElement): EditorContentSnapshot => {
  const rawHtml = editorEl.innerHTML;
  if (!rawHtml || rawHtml === '<br>' || rawHtml === '<p><br></p>' || rawHtml === '<div><br></div>') {
    return { content: '', richHtml: undefined };
  }

  const sanitized = sanitizeRichHtml(rawHtml, { preserveInlineColor: true });
  if (!sanitized) {
    return { content: '', richHtml: undefined };
  }

  const plainText = extractPlainTextFromHtml(sanitized);
  if (hasMeaningfulRichFormatting(sanitized)) {
    return {
      content: plainText,
      richHtml: sanitized,
    };
  }

  return {
    content: plainText,
    richHtml: undefined,
  };
};

export const readInlineFormatState = (editorEl: HTMLElement): InlineFormatState | null => {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0) return null;
  const range = sel.getRangeAt(0);
  if (!isRangeInsideElement(range, editorEl)) return null;

  const hasNonEmptySelection = !range.collapsed && sel.toString().length > 0;
  if (!hasNonEmptySelection) {
    return {
      hasNonEmptySelection: false,
      bold: false,
      italic: false,
      underline: false,
      strikethrough: false,
      color: null,
    };
  }

  let bold = false;
  let italic = false;
  let underline = false;
  let strikethrough = false;
  let color: string | null = null;

  try {
    bold = document.queryCommandState('bold');
    italic = document.queryCommandState('italic');
    underline = document.queryCommandState('underline');
    strikethrough = document.queryCommandState('strikeThrough');
    const rawColor = document.queryCommandValue('foreColor');
    color = normalizeCssColorToHex(rawColor);
  } catch {
    // Fallback if queryCommandState is unavailable
  }

  return {
    hasNonEmptySelection: true,
    bold,
    italic,
    underline,
    strikethrough,
    color,
  };
};

/* ───────────────────────── Paste at Caret (With Undo Support) ───────────────────────── */

export const insertPastedContentAtSelection = (
  editorEl: HTMLElement,
  parsed: ParsedClipboardTextResult
): EditorContentSnapshot => {
  if (document.activeElement !== editorEl) {
    editorEl.focus({ preventScroll: true });
  }

  const sel = window.getSelection();
  if (sel && (sel.rangeCount === 0 || !isRangeInsideElement(sel.getRangeAt(0), editorEl))) {
    placeCaretAtEnd(editorEl);
  }

  let htmlToInsert =
    parsed.hasRichFormatting && parsed.richHtml
      ? parsed.richHtml
      : plainTextToEditableHtml(parsed.plainText);

  // If pasting a single formatted paragraph inline (e.g. a bold phrase or link) inside existing text,
  // unwrap the outer <p> so it does not split the current line unnecessarily.
  if (parsed.hasRichFormatting && parsed.richHtml && typeof DOMParser !== 'undefined') {
    const doc = new DOMParser().parseFromString(parsed.richHtml, 'text/html');
    if (
      doc.body.childNodes.length === 1 &&
      doc.body.firstElementChild?.tagName.toLowerCase() === 'p'
    ) {
      htmlToInsert = doc.body.firstElementChild.innerHTML;
    }
  }

  let inserted = false;
  try {
    if (parsed.hasRichFormatting && parsed.richHtml) {
      inserted = document.execCommand('insertHTML', false, htmlToInsert);
    } else {
      inserted = document.execCommand('insertText', false, parsed.plainText);
    }
  } catch {
    inserted = false;
  }

  if (!inserted) {
    const activeSel = window.getSelection();
    if (activeSel && activeSel.rangeCount > 0) {
      const range = activeSel.getRangeAt(0);
      if (isRangeInsideElement(range, editorEl)) {
        range.deleteContents();
        const frag = range.createContextualFragment(htmlToInsert);
        const lastInserted = frag.lastChild;
        range.insertNode(frag);
        if (lastInserted) {
          range.setStartAfter(lastInserted);
          range.collapse(true);
          activeSel.removeAllRanges();
          activeSel.addRange(range);
        }
      }
    }
  }

  return readEditorContent(editorEl);
};

/* ───────────────────────── Apply Inline Style to Selected Fragment ───────────────────────── */

const getUsableNonCollapsedRange = (
  textId: string,
  editorEl: HTMLElement
): { range: Range; fromSaved: boolean } | null => {
  const sel = window.getSelection();
  if (sel && sel.rangeCount > 0) {
    const liveRange = sel.getRangeAt(0);
    if (isRangeInsideElement(liveRange, editorEl) && !liveRange.collapsed) {
      return { range: liveRange, fromSaved: false };
    }
  }

  if (
    savedEditorSelection &&
    savedEditorSelection.textId === textId &&
    !savedEditorSelection.range.collapsed &&
    isRangeInsideElement(savedEditorSelection.range, editorEl)
  ) {
    return { range: savedEditorSelection.range, fromSaved: true };
  }

  return null;
};

export const isInlineApplicablePatch = (patch: Record<string, unknown>): boolean => {
  const keys = Object.keys(patch);
  if (keys.length === 0) return false;
  const inlineKeys = new Set(['bold', 'italic', 'underline', 'strikethrough', 'color']);
  return keys.every((key) => inlineKeys.has(key));
};

export const applyInlineFormatToActiveEditor = (
  textId: string,
  patch: InlineFormatPatch
): {
  content: string;
  richHtml?: string;
  inlineState: InlineFormatState | null;
} | null => {
  const editorEl = getActiveEditorElement(textId);
  if (!editorEl) return null;

  const target = getUsableNonCollapsedRange(textId, editorEl);
  if (!target) return null;

  const activeEl = document.activeElement as HTMLElement | null;
  const isNativeColorInputFocused =
    activeEl?.tagName === 'INPUT' && (activeEl as HTMLInputElement).type === 'color';

  const sel = window.getSelection();
  if (!sel) return null;

  if (target.fromSaved) {
    sel.removeAllRanges();
    sel.addRange(target.range.cloneRange());
  }

  if (!isNativeColorInputFocused && document.activeElement !== editorEl) {
    editorEl.focus({ preventScroll: true });
  }

  let applied = false;

  try {
    if (patch.bold !== undefined) {
      document.execCommand('bold', false);
      applied = true;
    }
    if (patch.italic !== undefined) {
      document.execCommand('italic', false);
      applied = true;
    }
    if (patch.underline !== undefined) {
      document.execCommand('underline', false);
      applied = true;
    }
    if (patch.strikethrough !== undefined) {
      document.execCommand('strikeThrough', false);
      applied = true;
    }
    if (patch.color !== undefined) {
      const safeHex = normalizeCssColorToHex(patch.color);
      if (safeHex) {
        if (isNativeColorInputFocused) {
          // Apply color directly via Range without stealing focus from native color picker
          const range = sel.rangeCount > 0 ? sel.getRangeAt(0) : target.range;
          if (isRangeInsideElement(range, editorEl) && !range.collapsed) {
            const existingColorSpan =
              range.commonAncestorContainer.nodeType === Node.ELEMENT_NODE &&
              (range.commonAncestorContainer as HTMLElement).tagName.toLowerCase() === 'span' &&
              (range.commonAncestorContainer as HTMLElement).style.color
                ? (range.commonAncestorContainer as HTMLElement)
                : null;
            if (existingColorSpan && existingColorSpan.textContent === range.toString()) {
              existingColorSpan.style.color = safeHex;
              savedEditorSelection = { textId, range: range.cloneRange() };
            } else {
              const span = document.createElement('span');
              span.style.color = safeHex;
              const extracted = range.extractContents();
              span.appendChild(extracted);
              range.insertNode(span);
              const nextRange = document.createRange();
              nextRange.selectNodeContents(span);
              sel.removeAllRanges();
              sel.addRange(nextRange);
              savedEditorSelection = { textId, range: nextRange.cloneRange() };
            }
            applied = true;
          }
        } else {
          try {
            document.execCommand('styleWithCSS', false, 'true');
          } catch {
            // Ignore browsers that reject styleWithCSS
          }
          document.execCommand('foreColor', false, safeHex);
          try {
            document.execCommand('styleWithCSS', false, 'false');
          } catch {
            // Ignore
          }
          applied = true;
        }
      }
    }
  } catch {
    return null;
  }

  if (!applied) return null;

  // Refresh saved range after DOM mutation
  captureEditorSelection(textId, editorEl);

  const snapshot = readEditorContent(editorEl);
  const inlineState = readInlineFormatState(editorEl);
  return {
    content: snapshot.content,
    richHtml: snapshot.richHtml,
    inlineState,
  };
};

/* ───────────────────────── Async Clipboard Fallback (Electron & Browser) ───────────────────────── */

export interface AsyncClipboardPayload {
  html: string;
  plain: string;
  imageFiles: File[];
}

const base64PngToFile = (base64: string): File | null => {
  if (!base64) return null;
  try {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new File([bytes], `clipboard-${Date.now()}.png`, { type: 'image/png' });
  } catch {
    return null;
  }
};

export const readAsyncClipboardPayload = async (): Promise<AsyncClipboardPayload | null> => {
  // 1. Electron desktop bridge (instant, no browser permission prompts, works on any keyboard layout)
  const desktopBridge = typeof window !== 'undefined' ? window.listDesktop : undefined;
  if (desktopBridge?.isElectron && typeof desktopBridge.readClipboard === 'function') {
    try {
      const res = await desktopBridge.readClipboard();
      if (res && res.ok) {
        const imageFiles: File[] = [];
        if (res.imagePngBase64) {
          const imgFile = base64PngToFile(res.imagePngBase64);
          if (imgFile) imageFiles.push(imgFile);
        }
        return {
          html: typeof res.html === 'string' ? res.html : '',
          plain: typeof res.text === 'string' ? res.text : '',
          imageFiles,
        };
      }
    } catch {
      // Fall through to web Clipboard API
    }
  }

  if (typeof navigator === 'undefined' || !navigator.clipboard) {
    return null;
  }

  // 2. Standard Async Clipboard API (reads text/html, text/plain, and image/*)
  if (typeof navigator.clipboard.read === 'function') {
    try {
      const items = await navigator.clipboard.read();
      let html = '';
      let plain = '';
      const imageFiles: File[] = [];
      for (const item of items) {
        for (const type of item.types) {
          if (type === 'text/html' && !html) {
            const blob = await item.getType(type);
            html = await blob.text();
          } else if (type === 'text/plain' && !plain) {
            const blob = await item.getType(type);
            plain = await blob.text();
          } else if (type.startsWith('image/')) {
            const blob = await item.getType(type);
            const ext = type.split('/')[1]?.replace(/[^a-z0-9]/gi, '') || 'png';
            imageFiles.push(new File([blob], `clipboard-${Date.now()}.${ext}`, { type }));
          }
        }
      }
      if (html || plain || imageFiles.length > 0) {
        return { html, plain, imageFiles };
      }
    } catch {
      // Fall through to readText()
    }
  }

  // 3. Fallback to readText() (Markdown detection still restores rich formatting!)
  if (typeof navigator.clipboard.readText === 'function') {
    try {
      const plain = await navigator.clipboard.readText();
      if (plain) {
        return { html: '', plain, imageFiles: [] };
      }
    } catch {
      return null;
    }
  }

  return null;
};

