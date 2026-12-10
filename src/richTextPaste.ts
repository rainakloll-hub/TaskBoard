/* ───────────────────────── Rich Text Paste Sanitizer & Markdown Converter ───────────────────────── */

export interface SanitizeRichHtmlOptions {
  /**
   * When true, preserves validated `<span style="color: #rrggbb">` (used for internal
   * inline toolbar color and loading saved `richHtml`).
   * When false (default, used for external clipboard paste), strips all inline colors
   * and external styling so pasted text inherits the board block's style cleanly.
   */
  preserveInlineColor?: boolean;
}

export interface ParsedClipboardTextResult {
  plainText: string;
  richHtml?: string;
  hasRichFormatting: boolean;
  hasTableOrCode: boolean;
}

const MAX_RICH_HTML_LENGTH = 500_000;

/** Tags whose entire subtree must be dropped (scripts, styles, UI widgets, embeds). */
const DROP_SUBTREE_TAGS = new Set([
  'script',
  'style',
  'iframe',
  'object',
  'embed',
  'applet',
  'noscript',
  'template',
  'svg',
  'math',
  'canvas',
  'audio',
  'video',
  'source',
  'picture',
  'img',
  'form',
  'input',
  'button',
  'textarea',
  'select',
  'option',
  'optgroup',
  'meta',
  'link',
  'base',
  'title',
  'head',
  'colgroup',
  'col',
  'dialog',
]);

/** Semantic block tags that introduce line/paragraph breaks when extracting plain text. */
const BLOCK_TAGS = new Set([
  'p',
  'div',
  'h1',
  'h2',
  'h3',
  'h4',
  'li',
  'blockquote',
  'pre',
  'tr',
  'hr',
  'table',
  'ul',
  'ol',
]);

/** Tags considered meaningful rich formatting (beyond plain text / paragraphs / line breaks). */
const RICH_FORMATTING_TAGS = new Set([
  'h1',
  'h2',
  'h3',
  'h4',
  'strong',
  'em',
  'u',
  's',
  'ul',
  'ol',
  'li',
  'blockquote',
  'hr',
  'code',
  'pre',
  'table',
  'thead',
  'tbody',
  'tr',
  'th',
  'td',
  'a',
]);

/* ───────────────────────── Color & URL Validation ───────────────────────── */

const HEX_COLOR_RE = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
const RGB_COLOR_RE = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})(?:\s*,\s*[\d.]+)?\s*\)$/i;

export const normalizeCssColorToHex = (raw: string | null | undefined): string | null => {
  if (!raw) return null;
  const trimmed = raw.trim();
  const hexMatch = HEX_COLOR_RE.exec(trimmed);
  if (hexMatch) {
    const digits = hexMatch[1];
    if (digits.length === 3) {
      return `#${digits[0]}${digits[0]}${digits[1]}${digits[1]}${digits[2]}${digits[2]}`.toUpperCase();
    }
    return `#${digits.toUpperCase()}`;
  }
  const rgbMatch = RGB_COLOR_RE.exec(trimmed);
  if (rgbMatch) {
    const r = Math.min(255, Math.max(0, Number(rgbMatch[1])));
    const g = Math.min(255, Math.max(0, Number(rgbMatch[2])));
    const b = Math.min(255, Math.max(0, Number(rgbMatch[3])));
    const toHex = (n: number) => n.toString(16).padStart(2, '0').toUpperCase();
    return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
  }
  return null;
};

/**
 * Validates href strictly to allow only http:, https:, and mailto: URLs.
 * Rejects javascript:, vbscript:, data:, blob:, protocol-relative //, and control characters.
 */
export const sanitizeLinkHref = (raw: string | null | undefined): string | null => {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  // Reject ASCII control characters or embedded whitespace bypass attempts
  if (/[\u0000-\u001F\u007F]/.test(trimmed)) return null;
  if (trimmed.startsWith('//')) return null;

  try {
    const parsed = new URL(trimmed);
    const protocol = parsed.protocol.toLowerCase();
    if (protocol === 'http:' || protocol === 'https:' || protocol === 'mailto:') {
      return parsed.href;
    }
    return null;
  } catch {
    return null;
  }
};

/* ───────────────────────── Inline Style Parsing Helpers ───────────────────────── */

const parseStyleDeclarations = (styleAttr: string | null): Map<string, string> => {
  const map = new Map<string, string>();
  if (!styleAttr) return map;
  const parts = styleAttr.split(';');
  for (let i = 0; i < parts.length; i += 1) {
    const decl = parts[i];
    const colonIdx = decl.indexOf(':');
    if (colonIdx <= 0) continue;
    const prop = decl.slice(0, colonIdx).trim().toLowerCase();
    const val = decl
      .slice(colonIdx + 1)
      .replace(/!important/gi, '')
      .trim();
    if (prop && val) {
      map.set(prop, val);
    }
  }
  return map;
};

const isBoldFontWeight = (value: string | undefined): boolean => {
  if (!value) return false;
  const lower = value.toLowerCase();
  if (lower === 'bold' || lower === 'bolder') return true;
  const numeric = Number(lower);
  return Number.isFinite(numeric) && numeric >= 600;
};

const isNormalFontWeight = (value: string | undefined): boolean => {
  if (!value) return false;
  const lower = value.toLowerCase();
  if (lower === 'normal') return true;
  const numeric = Number(lower);
  return Number.isFinite(numeric) && numeric > 0 && numeric < 600;
};

/* ───────────────────────── Strict Whitelist DOMParser Sanitizer ───────────────────────── */

const wrapWithInlineFormatting = (
  doc: Document,
  nodes: Node[],
  formats: {
    bold?: boolean;
    italic?: boolean;
    underline?: boolean;
    strike?: boolean;
    color?: string | null;
  }
): Node[] => {
  if (nodes.length === 0) return [];
  let current = nodes;

  const wrap = (tag: string, color?: string) => {
    const el = doc.createElement(tag);
    if (tag === 'span' && color) {
      el.setAttribute('style', `color: ${color}`);
    }
    for (const child of current) {
      el.appendChild(child);
    }
    current = [el];
  };

  if (formats.color) wrap('span', formats.color);
  if (formats.strike) wrap('s');
  if (formats.underline) wrap('u');
  if (formats.italic) wrap('em');
  if (formats.bold) wrap('strong');

  return current;
};

const hasBlockChildren = (nodes: Node[]): boolean => {
  for (const n of nodes) {
    if (n.nodeType === Node.ELEMENT_NODE) {
      const tag = (n as Element).tagName.toLowerCase();
      if (BLOCK_TAGS.has(tag)) return true;
    }
  }
  return false;
};

const MONOSPACE_FONT_RE =
  /(?:^|[\s,'"])(?:monospace|ui-monospace|jetbrains\s*mono|fira\s*code|roboto\s*mono|source\s*code\s*pro|consolas|menlo|monaco|courier)/i;

const collectTableCellsInto = (
  doc: Document,
  container: Element,
  outRow: HTMLElement,
  options: SanitizeRichHtmlOptions
): void => {
  for (const child of Array.from(container.children)) {
    const t = child.tagName.toLowerCase();
    if (DROP_SUBTREE_TAGS.has(t)) continue;
    if (t === 'th' || t === 'td') {
      const cellTag = t === 'th' ? 'th' : 'td';
      const outCell = doc.createElement(cellTag);
      const colSpan = Number(child.getAttribute('colspan'));
      if (Number.isInteger(colSpan) && colSpan > 1 && colSpan <= 20) {
        outCell.setAttribute('colspan', String(colSpan));
      }
      const rowSpan = Number(child.getAttribute('rowspan'));
      if (Number.isInteger(rowSpan) && rowSpan > 1 && rowSpan <= 20) {
        outCell.setAttribute('rowspan', String(rowSpan));
      }
      const children = sanitizeChildren(doc, child, options, false);
      for (const c of children) outCell.appendChild(c);
      outRow.appendChild(outCell);
    } else if (child.querySelector('th, td')) {
      collectTableCellsInto(doc, child, outRow, options);
    }
  }
};

const sanitizeTableRow = (
  doc: Document,
  rowEl: Element,
  options: SanitizeRichHtmlOptions
): HTMLElement | null => {
  const outRow = doc.createElement('tr');
  collectTableCellsInto(doc, rowEl, outRow, options);
  return outRow.childNodes.length > 0 ? outRow : null;
};

const collectTableRowsInto = (
  doc: Document,
  container: Element,
  outSection: HTMLElement,
  options: SanitizeRichHtmlOptions
): void => {
  for (const child of Array.from(container.children)) {
    const t = child.tagName.toLowerCase();
    if (DROP_SUBTREE_TAGS.has(t)) continue;
    if (t === 'tr') {
      const cleanRow = sanitizeTableRow(doc, child, options);
      if (cleanRow) outSection.appendChild(cleanRow);
    } else if (child.querySelector('tr')) {
      collectTableRowsInto(doc, child, outSection, options);
    }
  }
};

const sanitizeTableSection = (
  doc: Document,
  sectionEl: Element,
  tagName: 'thead' | 'tbody',
  options: SanitizeRichHtmlOptions
): HTMLElement | null => {
  const outSection = doc.createElement(tagName);
  collectTableRowsInto(doc, sectionEl, outSection, options);
  return outSection.childNodes.length > 0 ? outSection : null;
};

const collectTableSectionsInto = (
  doc: Document,
  container: Element,
  outTable: HTMLElement,
  state: { looseBody: HTMLElement | null },
  options: SanitizeRichHtmlOptions
): void => {
  for (const child of Array.from(container.children)) {
    const tag = child.tagName.toLowerCase();
    if (DROP_SUBTREE_TAGS.has(tag)) continue;
    if (tag === 'thead') {
      const cleanHead = sanitizeTableSection(doc, child, 'thead', options);
      if (cleanHead) outTable.appendChild(cleanHead);
    } else if (tag === 'tbody' || tag === 'tfoot') {
      const cleanBody = sanitizeTableSection(doc, child, 'tbody', options);
      if (cleanBody) outTable.appendChild(cleanBody);
    } else if (tag === 'tr') {
      const cleanRow = sanitizeTableRow(doc, child, options);
      if (cleanRow) {
        if (!state.looseBody) {
          state.looseBody = doc.createElement('tbody');
          outTable.appendChild(state.looseBody);
        }
        state.looseBody.appendChild(cleanRow);
      }
    } else if (child.querySelector('thead, tbody, tfoot, tr')) {
      collectTableSectionsInto(doc, child, outTable, state, options);
    }
  }
};

const sanitizeTable = (
  doc: Document,
  tableEl: Element,
  options: SanitizeRichHtmlOptions
): HTMLElement | null => {
  const outTable = doc.createElement('table');
  const state: { looseBody: HTMLElement | null } = { looseBody: null };
  collectTableSectionsInto(doc, tableEl, outTable, state, options);
  return outTable.childNodes.length > 0 ? outTable : null;
};

const appendListItemElement = (
  doc: Document,
  liEl: Element,
  outList: HTMLElement,
  options: SanitizeRichHtmlOptions
): void => {
  const li = doc.createElement('li');
  const sanitized = sanitizeChildren(doc, liEl, options, false);
  for (const n of sanitized) li.appendChild(n);
  if (li.textContent?.trim() || li.querySelector('ul, ol, code, pre, hr')) {
    outList.appendChild(li);
  }
};

const appendNestedListToList = (
  doc: Document,
  nestedListEl: Element,
  nestedTag: 'ul' | 'ol',
  outList: HTMLElement,
  options: SanitizeRichHtmlOptions
): void => {
  const nested = sanitizeList(doc, nestedListEl, nestedTag, options);
  if (!nested) return;
  const prevLi = outList.lastElementChild;
  if (prevLi && prevLi.tagName.toLowerCase() === 'li') {
    prevLi.appendChild(nested);
  } else {
    const wrapperLi = doc.createElement('li');
    wrapperLi.appendChild(nested);
    outList.appendChild(wrapperLi);
  }
};

const collectListItemsInto = (
  doc: Document,
  container: Element,
  outList: HTMLElement,
  options: SanitizeRichHtmlOptions
): void => {
  for (const child of Array.from(container.childNodes)) {
    if (child.nodeType !== Node.ELEMENT_NODE) continue;
    const childEl = child as Element;
    const childTag = childEl.tagName.toLowerCase();
    if (DROP_SUBTREE_TAGS.has(childTag)) continue;

    if (childTag === 'li') {
      appendListItemElement(doc, childEl, outList, options);
    } else if (childTag === 'ul' || childTag === 'ol') {
      appendNestedListToList(doc, childEl, childTag, outList, options);
    } else if (childEl.querySelector('li, ul, ol')) {
      // Custom/wrapper elements (e.g. Angular <ms-cmark-node>, <div>, <span>) wrapping <li>
      collectListItemsInto(doc, childEl, outList, options);
    } else {
      // Fallback for non-empty content placed directly inside a list without <li>
      const fallbackNodes = sanitizeNode(doc, childEl, options, false);
      if (fallbackNodes.length > 0) {
        const li = doc.createElement('li');
        for (const n of fallbackNodes) li.appendChild(n);
        if (li.textContent?.trim() || li.querySelector('ul, ol, code, pre, hr')) {
          outList.appendChild(li);
        }
      }
    }
  }
};

const sanitizeList = (
  doc: Document,
  listEl: Element,
  listTag: 'ul' | 'ol',
  options: SanitizeRichHtmlOptions
): HTMLElement | null => {
  const outList = doc.createElement(listTag);
  if (listTag === 'ol') {
    const rawStart = listEl.getAttribute('start');
    if (rawStart) {
      const startNum = Number(rawStart);
      if (Number.isInteger(startNum) && startNum > 1 && startNum <= 9999) {
        outList.setAttribute('start', String(startNum));
      }
    }
  }
  collectListItemsInto(doc, listEl, outList, options);
  return outList.childNodes.length > 0 ? outList : null;
};

const sanitizeNode = (
  doc: Document,
  node: Node,
  options: SanitizeRichHtmlOptions,
  inPre: boolean
): Node[] => {
  if (node.nodeType === Node.TEXT_NODE) {
    const rawText = node.textContent ?? '';
    if (!rawText) return [];
    if (inPre) {
      return [doc.createTextNode(rawText)];
    }
    // Collapse raw HTML source indentation/newlines into single spaces while preserving \u00A0
    const normalized = rawText.replace(/[\t\r\n]+/g, ' ').replace(/ {2,}/g, ' ');
    if (!normalized) return [];
    return [doc.createTextNode(normalized)];
  }

  if (node.nodeType !== Node.ELEMENT_NODE) {
    return [];
  }

  const el = node as Element;
  const tag = el.tagName.toLowerCase();

  if (DROP_SUBTREE_TAGS.has(tag)) {
    return [];
  }

  // Code block <pre> -> always emit <pre><code>plain text</code></pre>
  if (tag === 'pre') {
    const codeText = (el.textContent ?? '').replace(/\r\n?/g, '\n');
    const trimmed = codeText.replace(/^\n+|\n+$/g, '');
    if (!trimmed) return [];
    const pre = doc.createElement('pre');
    const code = doc.createElement('code');
    code.textContent = trimmed;
    pre.appendChild(code);
    return [pre];
  }

  if (inPre) {
    const text = el.textContent ?? '';
    return text ? [doc.createTextNode(text)] : [];
  }

  if (tag === 'br') {
    return [doc.createElement('br')];
  }

  if (tag === 'hr') {
    return [doc.createElement('hr')];
  }

  if (tag === 'table') {
    const table = sanitizeTable(doc, el, options);
    return table ? [table] : [];
  }

  if (tag === 'ul' || tag === 'ol') {
    const list = sanitizeList(doc, el, tag, options);
    return list ? [list] : [];
  }

  // Standalone <li> (e.g., partial list selection copied without outer <ul>/<ol>)
  if (tag === 'li') {
    const li = doc.createElement('li');
    const children = sanitizeChildren(doc, el, options, false);
    for (const c of children) li.appendChild(c);
    return li.textContent?.trim() || li.querySelector('ul, ol, code, pre, hr') ? [li] : [];
  }

  if (tag === 'code' || tag === 'kbd' || tag === 'samp' || tag === 'tt') {
    const text = el.textContent ?? '';
    if (!text) return [];
    const code = doc.createElement('code');
    code.textContent = text;
    return [code];
  }

  if (tag === 'a') {
    const children = sanitizeChildren(doc, el, options, false);
    if (children.length === 0) return [];
    const safeHref = sanitizeLinkHref(el.getAttribute('href'));
    if (!safeHref) {
      return children;
    }
    const anchor = doc.createElement('a');
    anchor.setAttribute('href', safeHref);
    anchor.setAttribute('target', '_blank');
    anchor.setAttribute('rel', 'noopener noreferrer');
    for (const c of children) anchor.appendChild(c);
    return [anchor];
  }

  if (tag === 'h1' || tag === 'h2' || tag === 'h3' || tag === 'h4' || tag === 'h5' || tag === 'h6') {
    const mappedTag = tag === 'h5' || tag === 'h6' ? 'h4' : tag;
    const heading = doc.createElement(mappedTag);
    const children = sanitizeChildren(doc, el, options, false);
    for (const c of children) heading.appendChild(c);
    return heading.textContent?.trim() ? [heading] : [];
  }

  if (tag === 'blockquote') {
    const bq = doc.createElement('blockquote');
    const children = sanitizeChildren(doc, el, options, false);
    for (const c of children) bq.appendChild(c);
    return bq.textContent?.trim() ? [bq] : [];
  }

  // Extract semantic inline styles (crucial for Google Docs, Notion, Gemini, execCommand)
  const styles = parseStyleDeclarations(el.getAttribute('style'));
  const fontWeight = styles.get('font-weight');
  const fontStyle = styles.get('font-style');
  const textDec = `${styles.get('text-decoration') ?? ''} ${styles.get('text-decoration-line') ?? ''}`.toLowerCase();

  const styleBold = isBoldFontWeight(fontWeight);
  const styleItalic = fontStyle?.toLowerCase() === 'italic' || fontStyle?.toLowerCase() === 'oblique';
  const styleUnderline = textDec.includes('underline');
  const styleStrike = textDec.includes('line-through');

  let preservedColor: string | null = null;
  if (options.preserveInlineColor) {
    if (tag === 'font') {
      preservedColor = normalizeCssColorToHex(el.getAttribute('color'));
    }
    if (!preservedColor) {
      preservedColor = normalizeCssColorToHex(styles.get('color'));
    }
  }

  // Semantic inline tags
  if (tag === 'strong' || tag === 'b') {
    const children = sanitizeChildren(doc, el, options, false);
    // Google Docs wraps copied fragments in `<b style="font-weight:normal">...</b>`
    const isActuallyBold = !isNormalFontWeight(fontWeight);
    if (!isActuallyBold && !styleItalic && !styleUnderline && !styleStrike && !preservedColor) {
      return children;
    }
    if (hasBlockChildren(children)) {
      return children;
    }
    return wrapWithInlineFormatting(doc, children, {
      bold: isActuallyBold,
      italic: styleItalic,
      underline: styleUnderline,
      strike: styleStrike,
      color: preservedColor,
    });
  }

  if (tag === 'em' || tag === 'i') {
    const children = sanitizeChildren(doc, el, options, false);
    if (hasBlockChildren(children)) return children;
    return wrapWithInlineFormatting(doc, children, {
      bold: styleBold,
      italic: fontStyle?.toLowerCase() !== 'normal',
      underline: styleUnderline,
      strike: styleStrike,
      color: preservedColor,
    });
  }

  if (tag === 'u' || tag === 'ins') {
    const children = sanitizeChildren(doc, el, options, false);
    if (hasBlockChildren(children)) return children;
    return wrapWithInlineFormatting(doc, children, {
      bold: styleBold,
      italic: styleItalic,
      underline: true,
      strike: styleStrike,
      color: preservedColor,
    });
  }

  if (tag === 's' || tag === 'del' || tag === 'strike') {
    const children = sanitizeChildren(doc, el, options, false);
    if (hasBlockChildren(children)) return children;
    return wrapWithInlineFormatting(doc, children, {
      bold: styleBold,
      italic: styleItalic,
      underline: styleUnderline,
      strike: true,
      color: preservedColor,
    });
  }

  if (tag === 'p') {
    const children = sanitizeChildren(doc, el, options, false);
    if (children.length === 0) return [];
    if (hasBlockChildren(children)) {
      return children;
    }
    const wrapped = wrapWithInlineFormatting(doc, children, {
      bold: styleBold,
      italic: styleItalic,
      underline: styleUnderline,
      strike: styleStrike,
      color: preservedColor,
    });
    const p = doc.createElement('p');
    for (const c of wrapped) p.appendChild(c);
    if (!p.textContent?.trim() && !p.querySelector('br')) {
      return [];
    }
    return [p];
  }

  if (
    tag === 'div' ||
    tag === 'section' ||
    tag === 'article' ||
    tag === 'main' ||
    tag === 'header' ||
    tag === 'footer' ||
    tag === 'aside' ||
    tag === 'figure' ||
    tag === 'figcaption' ||
    tag === 'dd' ||
    tag === 'dt'
  ) {
    const children = sanitizeChildren(doc, el, options, false);
    if (children.length === 0) return [];
    // If container holds block elements, unwrap container so we don't nest blocks inside <p>
    if (hasBlockChildren(children)) {
      return children;
    }
    // Plain inline content inside a <div> -> emit <p> to preserve line separation
    const wrapped = wrapWithInlineFormatting(doc, children, {
      bold: styleBold,
      italic: styleItalic,
      underline: styleUnderline,
      strike: styleStrike,
      color: preservedColor,
    });
    const p = doc.createElement('p');
    for (const c of wrapped) p.appendChild(c);
    if (!p.textContent?.trim() && !p.querySelector('br')) {
      return [];
    }
    return [p];
  }

  // Inline wrappers (span, font, mark, small, sub, sup, custom tags, etc.): unwrap & apply semantic styles
  const children = sanitizeChildren(doc, el, options, false);
  if (children.length === 0) return [];
  if (hasBlockChildren(children)) {
    return children;
  }

  const fontFamilyStyle = styles.get('font-family');
  if (
    tag === 'span' &&
    fontFamilyStyle &&
    MONOSPACE_FONT_RE.test(fontFamilyStyle) &&
    !el.querySelector('code, pre')
  ) {
    const plain = (el.textContent ?? '').trim();
    if (plain.length > 0 && plain.length <= 300 && !plain.includes('\n')) {
      const code = doc.createElement('code');
      code.textContent = el.textContent ?? plain;
      return wrapWithInlineFormatting(doc, [code], {
        bold: styleBold,
        italic: styleItalic,
        underline: styleUnderline,
        strike: styleStrike,
        color: preservedColor,
      });
    }
  }

  return wrapWithInlineFormatting(doc, children, {
    bold: styleBold,
    italic: styleItalic,
    underline: styleUnderline,
    strike: styleStrike,
    color: preservedColor,
  });
};

const isBlockElementNode = (node: Node | undefined): boolean => {
  if (!node || node.nodeType !== Node.ELEMENT_NODE) return false;
  return BLOCK_TAGS.has((node as Element).tagName.toLowerCase());
};

const isWhitespaceOnlyTextNode = (node: Node): boolean =>
  node.nodeType === Node.TEXT_NODE && !(node.textContent ?? '').trim();

const sanitizeChildren = (
  doc: Document,
  parent: Node,
  options: SanitizeRichHtmlOptions,
  inPre: boolean
): Node[] => {
  const rawResult: Node[] = [];
  for (const child of Array.from(parent.childNodes)) {
    const clean = sanitizeNode(doc, child, options, inPre);
    for (const item of clean) {
      rawResult.push(item);
    }
  }

  if (inPre) return rawResult;

  // 1. Wrap consecutive loose <li> nodes (from partial list selection) into a <ul>
  const grouped: Node[] = [];
  let looseUl: HTMLElement | null = null;
  for (let i = 0; i < rawResult.length; i += 1) {
    const item = rawResult[i];
    const isLi = item.nodeType === Node.ELEMENT_NODE && (item as Element).tagName.toLowerCase() === 'li';
    if (isLi) {
      if (!looseUl) {
        looseUl = doc.createElement('ul');
        grouped.push(looseUl);
      }
      looseUl.appendChild(item);
    } else if (looseUl && isWhitespaceOnlyTextNode(item)) {
      // Ignore whitespace between consecutive loose <li> elements
      continue;
    } else {
      looseUl = null;
      grouped.push(item);
    }
  }

  // 2. Strip whitespace-only text nodes that sit directly adjacent to block elements
  const result: Node[] = [];
  for (let i = 0; i < grouped.length; i += 1) {
    const curr = grouped[i];
    if (isWhitespaceOnlyTextNode(curr)) {
      const prev = result[result.length - 1];
      const next = grouped[i + 1];
      if (!prev || !next || isBlockElementNode(prev) || isBlockElementNode(next)) {
        continue;
      }
    }
    result.push(curr);
  }

  return result;
};

const cleanupRootNodes = (root: HTMLElement): void => {
  // Remove leading/trailing whitespace-only text nodes
  while (
    root.firstChild &&
    root.firstChild.nodeType === Node.TEXT_NODE &&
    !(root.firstChild.textContent ?? '').trim()
  ) {
    root.removeChild(root.firstChild);
  }
  while (
    root.lastChild &&
    root.lastChild.nodeType === Node.TEXT_NODE &&
    !(root.lastChild.textContent ?? '').trim()
  ) {
    root.removeChild(root.lastChild);
  }
  // Remove trailing empty <p><br></p> artifacts left by editors
  while (root.lastElementChild) {
    const last = root.lastElementChild;
    const tag = last.tagName.toLowerCase();
    if (tag === 'p' && !(last.textContent ?? '').trim() && !last.querySelector('hr, table, pre')) {
      root.removeChild(last);
    } else {
      break;
    }
  }
};

export const sanitizeRichHtml = (
  rawHtml: string,
  options: SanitizeRichHtmlOptions = {}
): string => {
  if (!rawHtml || typeof rawHtml !== 'string') return '';
  const bounded = rawHtml.length > MAX_RICH_HTML_LENGTH ? rawHtml.slice(0, MAX_RICH_HTML_LENGTH) : rawHtml;

  if (typeof DOMParser === 'undefined') {
    return '';
  }

  const parser = new DOMParser();
  const parsed = parser.parseFromString(bounded, 'text/html');
  const outDoc = document.implementation.createHTMLDocument('');
  const outBody = outDoc.body;

  const cleanNodes = sanitizeChildren(outDoc, parsed.body, options, false);
  for (const n of cleanNodes) {
    outBody.appendChild(n);
  }

  cleanupRootNodes(outBody);
  return outBody.innerHTML.trim();
};

export const hasMeaningfulRichFormatting = (sanitizedHtml: string): boolean => {
  if (!sanitizedHtml) return false;
  if (typeof DOMParser === 'undefined') return false;
  const doc = new DOMParser().parseFromString(sanitizedHtml, 'text/html');
  const allElements = doc.body.querySelectorAll('*');
  for (let i = 0; i < allElements.length; i += 1) {
    const el = allElements[i];
    const tag = el.tagName.toLowerCase();
    if (RICH_FORMATTING_TAGS.has(tag)) return true;
    if (tag === 'span' && el.getAttribute('style')) return true;
  }
  return false;
};

/* ───────────────────────── Plain-Text Extraction & Conversion ───────────────────────── */

const appendPlainTextFromNode = (node: Node, out: string[]): void => {
  if (node.nodeType === Node.TEXT_NODE) {
    out.push(node.textContent ?? '');
    return;
  }
  if (node.nodeType !== Node.ELEMENT_NODE) return;

  const el = node as Element;
  const tag = el.tagName.toLowerCase();

  if (tag === 'br') {
    out.push('\n');
    return;
  }
  if (tag === 'hr') {
    if (out.length > 0 && !out[out.length - 1].endsWith('\n')) out.push('\n');
    out.push('---');
    out.push('\n');
    return;
  }
  if (tag === 'pre') {
    if (out.length > 0 && !out[out.length - 1].endsWith('\n')) out.push('\n');
    out.push((el.textContent ?? '').replace(/\r\n?/g, '\n'));
    out.push('\n');
    return;
  }
  if (tag === 'tr') {
    if (out.length > 0 && !out[out.length - 1].endsWith('\n')) out.push('\n');
    const cells = Array.from(el.children);
    cells.forEach((cell, idx) => {
      if (idx > 0) out.push('\t');
      const cellBuf: string[] = [];
      for (const c of Array.from(cell.childNodes)) {
        appendPlainTextFromNode(c, cellBuf);
      }
      out.push(cellBuf.join('').replace(/\n+/g, ' ').trim());
    });
    out.push('\n');
    return;
  }

  const isFirstParaInLi =
    tag === 'p' &&
    el.parentElement?.tagName.toLowerCase() === 'li' &&
    el === el.parentElement.firstElementChild;
  const isBlock = BLOCK_TAGS.has(tag);
  if (isBlock && !isFirstParaInLi && out.length > 0 && !out[out.length - 1].endsWith('\n')) {
    out.push('\n');
  }

  if (tag === 'li') {
    const parentTag = el.parentElement?.tagName.toLowerCase();
    if (parentTag === 'ol') {
      const siblings = Array.from(el.parentElement?.children ?? []).filter(
        (c) => c.tagName.toLowerCase() === 'li'
      );
      const startAttr = Number(el.parentElement?.getAttribute('start'));
      const base = Number.isInteger(startAttr) && startAttr > 1 ? startAttr : 1;
      const idx = siblings.indexOf(el) + base;
      out.push(`${idx}. `);
    } else {
      out.push('• ');
    }
  }

  for (const child of Array.from(el.childNodes)) {
    appendPlainTextFromNode(child, out);
  }

  if (isBlock && out.length > 0 && !out[out.length - 1].endsWith('\n')) {
    out.push('\n');
  }
};

export const extractPlainTextFromHtml = (html: string): string => {
  if (!html) return '';
  if (typeof DOMParser === 'undefined') return html.replace(/<[^>]+>/g, '');
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const out: string[] = [];
  for (const child of Array.from(doc.body.childNodes)) {
    appendPlainTextFromNode(child, out);
  }
  return out
    .join('')
    .replace(/\u00A0/g, ' ')
    .replace(/\r\n?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/^\n+|\n+$/g, '');
};

export const escapeHtml = (text: string): string =>
  text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

export const plainTextToEditableHtml = (text: string): string => {
  if (!text) return '';
  const normalized = text.replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  if (lines.length === 1) {
    return escapeHtml(lines[0]);
  }
  return lines.map((line) => (line.length > 0 ? `<p>${escapeHtml(line)}</p>` : '<p><br></p>')).join('');
};

/* ───────────────────────── Markdown Detection & Safe Converter ───────────────────────── */

const TABLE_SEP_LINE_RE = /^\s*\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)+\|?\s*$/;

export const detectMarkdown = (text: string): boolean => {
  const normalized = text.replace(/\r\n?/g, '\n');
  if (!normalized.trim()) return false;

  // Strong multi-line / structural signals
  if (/^```/m.test(normalized)) return true;
  if (/^#{1,6}\s+\S/m.test(normalized)) return true;
  if (/^>\s+\S/m.test(normalized)) return true;
  if (/^(?:---+|\*\*\*+|___+)\s*$/m.test(normalized)) return true;

  // Lists (unordered or ordered)
  if (/^[ \t]*[-*+]\s+\S/m.test(normalized)) return true;
  if (/^[ \t]*\d+\.\s+\S/m.test(normalized)) return true;

  // GFM Table (header row + separator row)
  const lines = normalized.split('\n');
  for (let i = 0; i < lines.length - 1; i += 1) {
    if (lines[i].includes('|') && TABLE_SEP_LINE_RE.test(lines[i + 1])) {
      return true;
    }
  }

  // Inline formatting signals
  if (/\*\*[^*\n]+?\*\*/.test(normalized)) return true;
  if (/__[^_\n]+?__/.test(normalized)) return true;
  if (/~~[^~\n]+?~~/.test(normalized)) return true;
  if (/`[^`\n]+?`/.test(normalized)) return true;
  if (/\[[^\]\n]+?\]\(https?:\/\/[^\s)]+\)/.test(normalized)) return true;
  // Single-asterisk italic bounded by non-spaces (avoids matching `2 * 3 * 4`)
  if (/(^|[\s([{"'«—–-])\*[^*\s](?:[^*\n]*?[^*\s])?\*(?=$|[\s.,!?;:)\]}"'»—–-])/m.test(normalized)) {
    return true;
  }

  return false;
};

const renderInlineMarkdown = (raw: string): string => {
  const codeTokens: string[] = [];
  // 1. Protect inline code spans first
  let work = raw.replace(/`([^`\n]+?)`/g, (_match, codeBody: string) => {
    const idx = codeTokens.length;
    codeTokens.push(`<code>${escapeHtml(codeBody)}</code>`);
    return `\u0000CODE${idx}\u0000`;
  });

  // 2. Escape remaining raw HTML characters
  work = escapeHtml(work);

  // 3. Links: [label](url)
  work = work.replace(/\[([^\]]+?)\]\(([^)\s]+?)\)/g, (_match, label: string, rawUrl: string) => {
    const unescapedUrl = rawUrl.replace(/&amp;/g, '&');
    const safeHref = sanitizeLinkHref(unescapedUrl);
    if (!safeHref) return label;
    return `<a href="${escapeHtml(safeHref)}" target="_blank" rel="noopener noreferrer">${label}</a>`;
  });

  // 4. Bold + Italic: ***text***
  work = work.replace(/\*\*\*([^*\n]+?)\*\*\*/g, '<strong><em>$1</em></strong>');

  // 5. Bold: **text** or __text__
  work = work.replace(/\*\*([^*\n]+?)\*\*/g, '<strong>$1</strong>');
  work = work.replace(/(^|[\s([{"'«—–-])__([^_\n]+?)__(?=$|[\s.,!?;:)\]}"'»—–-])/g, '$1<strong>$2</strong>');

  // 6. Strikethrough: ~~text~~
  work = work.replace(/~~([^~\n]+?)~~/g, '<s>$1</s>');

  // 7. Italic: *text* or _text_
  work = work.replace(
    /(^|[\s([{"'«—–-])\*([^*\s](?:[^*\n]*?[^*\s])?)\*(?=$|[\s.,!?;:)\]}"'»—–-])/g,
    '$1<em>$2</em>'
  );
  work = work.replace(
    /(^|[\s([{"'«—–-])_([^_\s](?:[^_\n]*?[^_\s])?)_(?=$|[\s.,!?;:)\]}"'»—–-])/g,
    '$1<em>$2</em>'
  );

  // 8. Restore inline code tokens
  work = work.replace(/\u0000CODE(\d+)\u0000/g, (_match, idxStr: string) => {
    return codeTokens[Number(idxStr)] ?? '';
  });

  return work;
};

const splitTableRowCells = (line: string): string[] => {
  let trimmed = line.trim();
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
  if (trimmed.endsWith('|')) trimmed = trimmed.slice(0, -1);
  return trimmed.split('|').map((cell) => cell.trim());
};

const isListLine = (
  line: string
): { indent: number; type: 'ul' | 'ol'; start?: number; content: string } | null => {
  const ulMatch = /^([ \t]*)[-*+]\s+(.*)$/.exec(line);
  if (ulMatch) {
    return {
      indent: ulMatch[1].replace(/\t/g, '  ').length,
      type: 'ul',
      content: ulMatch[2],
    };
  }
  const olMatch = /^([ \t]*)(\d+)\.\s+(.*)$/.exec(line);
  if (olMatch) {
    const num = Number(olMatch[2]);
    return {
      indent: olMatch[1].replace(/\t/g, '  ').length,
      type: 'ol',
      start: Number.isInteger(num) && num > 1 && num <= 9999 ? num : undefined,
      content: olMatch[3],
    };
  }
  return null;
};

const parseMarkdownBlocks = (lines: string[]): string => {
  const htmlParts: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Skip blank lines
    if (!line.trim()) {
      i += 1;
      continue;
    }

    // Fenced code block ```
    const fenceMatch = /^\s*```/.exec(line);
    if (fenceMatch) {
      i += 1;
      const codeLines: string[] = [];
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1; // consume closing ```
      htmlParts.push(`<pre><code>${escapeHtml(codeLines.join('\n'))}</code></pre>`);
      continue;
    }

    // Horizontal rule
    if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line)) {
      htmlParts.push('<hr>');
      i += 1;
      continue;
    }

    // Heading (# .. ######)
    const headingMatch = /^\s*(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (headingMatch) {
      const level = Math.min(4, headingMatch[1].length);
      htmlParts.push(`<h${level}>${renderInlineMarkdown(headingMatch[2])}</h${level}>`);
      i += 1;
      continue;
    }

    // GFM Table
    if (i + 1 < lines.length && line.includes('|') && TABLE_SEP_LINE_RE.test(lines[i + 1])) {
      const headerCells = splitTableRowCells(line);
      i += 2; // skip header and separator
      const bodyRows: string[][] = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
        bodyRows.push(splitTableRowCells(lines[i]));
        i += 1;
      }
      const headHtml = `<thead><tr>${headerCells
        .map((c) => `<th>${renderInlineMarkdown(c)}</th>`)
        .join('')}</tr></thead>`;
      const bodyHtml =
        bodyRows.length > 0
          ? `<tbody>${bodyRows
              .map(
                (row) =>
                  `<tr>${headerCells
                    .map((_, colIdx) => `<td>${renderInlineMarkdown(row[colIdx] ?? '')}</td>`)
                    .join('')}</tr>`
              )
              .join('')}</tbody>`
          : '';
      htmlParts.push(`<table>${headHtml}${bodyHtml}</table>`);
      continue;
    }

    // Blockquote
    if (/^\s*>\s?/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ''));
        i += 1;
      }
      const inner = parseMarkdownBlocks(quoteLines);
      htmlParts.push(`<blockquote>${inner}</blockquote>`);
      continue;
    }

    // List (ul / ol with nested indent, loose blank lines, and continuation line support)
    const firstList = isListLine(line);
    if (firstList) {
      const stack: Array<{ type: 'ul' | 'ol'; indent: number }> = [];
      const listBuf: string[] = [];

      const openList = (type: 'ul' | 'ol', indent: number, start?: number) => {
        stack.push({ type, indent });
        if (type === 'ol' && start && start > 1) {
          listBuf.push(`<ol start="${start}">`);
        } else {
          listBuf.push(`<${type}>`);
        }
      };
      const closeTopList = () => {
        const popped = stack.pop();
        if (popped) {
          listBuf.push(`</li></${popped.type}>`);
        }
      };

      let isFirstItemAtLevel = true;
      while (i < lines.length) {
        if (!lines[i].trim()) {
          // Allow blank lines between consecutive list items (loose Markdown lists)
          let lookahead = i + 1;
          while (lookahead < lines.length && !lines[lookahead].trim()) {
            lookahead += 1;
          }
          const nextList = lookahead < lines.length ? isListLine(lines[lookahead]) : null;
          if (nextList && stack.length > 0) {
            i = lookahead;
          } else {
            break;
          }
        }

        const parsedItem = isListLine(lines[i]);
        if (!parsedItem) {
          // Indented continuation line inside current list item
          if (stack.length > 0 && /^[ \t]{2,}\S/.test(lines[i])) {
            listBuf.push(`<br>${renderInlineMarkdown(lines[i].trim())}`);
            i += 1;
            continue;
          }
          break;
        }

        if (stack.length === 0) {
          openList(parsedItem.type, parsedItem.indent, parsedItem.start);
          isFirstItemAtLevel = true;
        } else {
          const top = stack[stack.length - 1];
          if (parsedItem.indent > top.indent + 1) {
            openList(parsedItem.type, parsedItem.indent, parsedItem.start);
            isFirstItemAtLevel = true;
          } else {
            while (stack.length > 1 && parsedItem.indent < stack[stack.length - 1].indent - 1) {
              closeTopList();
            }
            if (stack[stack.length - 1].type !== parsedItem.type) {
              closeTopList();
              openList(parsedItem.type, parsedItem.indent, parsedItem.start);
              isFirstItemAtLevel = true;
            } else {
              isFirstItemAtLevel = false;
            }
          }
        }

        if (!isFirstItemAtLevel) {
          listBuf.push('</li>');
        }
        listBuf.push(`<li>${renderInlineMarkdown(parsedItem.content)}`);
        isFirstItemAtLevel = false;
        i += 1;
      }

      while (stack.length > 0) {
        closeTopList();
      }
      htmlParts.push(listBuf.join(''));
      continue;
    }

    // Paragraph (consume lines until blank line or next structural block)
    const paraLines: string[] = [];
    while (i < lines.length) {
      const curr = lines[i];
      if (!curr.trim()) break;
      if (
        paraLines.length > 0 &&
        (/^\s*```/.test(curr) ||
          /^\s*#{1,6}\s+\S/.test(curr) ||
          /^\s*>\s?/.test(curr) ||
          /^\s*(?:---+|\*\*\*+|___+)\s*$/.test(curr) ||
          isListLine(curr) !== null ||
          (i + 1 < lines.length && curr.includes('|') && TABLE_SEP_LINE_RE.test(lines[i + 1])))
      ) {
        break;
      }
      paraLines.push(curr);
      i += 1;
    }
    htmlParts.push(`<p>${paraLines.map((l) => renderInlineMarkdown(l)).join('<br>')}</p>`);
  }

  return htmlParts.join('');
};

export const markdownToSafeHtml = (markdown: string): string => {
  const normalized = markdown.replace(/\r\n?/g, '\n');
  const rawHtml = parseMarkdownBlocks(normalized.split('\n'));
  // Run through the strict DOMParser whitelist sanitizer as defense-in-depth
  return sanitizeRichHtml(rawHtml, { preserveInlineColor: false });
};

/* ───────────────────────── Clipboard Entry Point & Width Sizing ───────────────────────── */

const countNonWhitespaceChars = (text: string): number =>
  text.replace(/\s+/g, '').length;

export const parseClipboardStrings = (
  rawHtmlInput: string | null | undefined,
  rawPlainInput: string | null | undefined
): ParsedClipboardTextResult | null => {
  const rawHtml = typeof rawHtmlInput === 'string' ? rawHtmlInput : '';
  const rawPlain = typeof rawPlainInput === 'string' ? rawPlainInput.replace(/\r\n?/g, '\n') : '';

  let sanitizedPlainFromHtml = '';

  if (rawHtml.trim()) {
    const sanitized = sanitizeRichHtml(rawHtml, { preserveInlineColor: false });
    if (sanitized) {
      sanitizedPlainFromHtml = extractPlainTextFromHtml(sanitized);
      const rawPlainNonWs = countNonWhitespaceChars(rawPlain);
      const sanitizedNonWs = countNonWhitespaceChars(sanitizedPlainFromHtml);
      // Safety net: if exotic custom HTML markup caused major content loss relative to text/plain,
      // prefer converting or inserting rawPlain instead of dropping the user's text.
      const sufferedMajorLoss = rawPlainNonWs >= 20 && sanitizedNonWs < rawPlainNonWs * 0.65;

      if (!sufferedMajorLoss && hasMeaningfulRichFormatting(sanitized)) {
        const plainText = sanitizedPlainFromHtml || rawPlain.trim();
        if (plainText || /<hr\b/i.test(sanitized)) {
          return {
            plainText,
            richHtml: sanitized,
            hasRichFormatting: true,
            hasTableOrCode: /<(table|pre)\b/i.test(sanitized),
          };
        }
      }
    }
  }

  const effectivePlain = rawPlain.trim() ? rawPlain : sanitizedPlainFromHtml;
  if (!effectivePlain.trim()) {
    return null;
  }

  if (detectMarkdown(effectivePlain)) {
    const converted = markdownToSafeHtml(effectivePlain);
    if (converted && hasMeaningfulRichFormatting(converted)) {
      const plainText = extractPlainTextFromHtml(converted) || effectivePlain;
      return {
        plainText,
        richHtml: converted,
        hasRichFormatting: true,
        hasTableOrCode: /<(table|pre)\b/i.test(converted),
      };
    }
  }

  return {
    plainText: effectivePlain,
    richHtml: undefined,
    hasRichFormatting: false,
    hasTableOrCode: false,
  };
};

export const parseClipboardForRichText = (
  clipboardData: DataTransfer | null | undefined
): ParsedClipboardTextResult | null => {
  if (!clipboardData) return null;
  const rawHtml = clipboardData.getData('text/html') ?? '';
  const rawPlain = clipboardData.getData('text/plain') ?? '';
  return parseClipboardStrings(rawHtml, rawPlain);
};

export const computePastedTextBlockWidth = (
  parsed: ParsedClipboardTextResult,
  sheetWidth: number,
  minWidth = 88,
  defaultWidth = 280
): number => {
  const maxAllowed = Math.max(minWidth, Math.floor(sheetWidth - 32));
  let target = defaultWidth;

  if (parsed.hasTableOrCode) {
    target = parsed.richHtml && /<table\b/i.test(parsed.richHtml) ? 560 : 520;
  } else if (parsed.hasRichFormatting) {
    const longestLine = parsed.plainText
      .split('\n')
      .reduce((max, line) => Math.max(max, line.length), 0);
    target = longestLine > 60 ? 500 : 440;
  } else {
    const lines = parsed.plainText.split('\n');
    const longestLine = lines.reduce((max, line) => Math.max(max, line.length), 0);
    if (longestLine > 48 || lines.length >= 4) {
      target = 420;
    } else if (longestLine > 28) {
      target = 340;
    }
  }

  return Math.round(Math.max(minWidth, Math.min(maxAllowed, target)));
};
