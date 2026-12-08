import { posix } from 'node:path';
import { neutralizeExtractedMarkdownBody } from './sanitize.js';
import {
  DEFAULT_CONVERSION_LIMITS,
  DocumentConversionError,
  MIME_EPUB,
  NORMALIZER_VERSION,
  PRIORITY_OVERRIDE,
  type ChapterSpan,
  type ConversionBudgetLimits,
  type DocumentConverter,
  type DocumentConverterResult,
  type StreamInfo,
} from './types.js';
import { detectEpubFromZip, hasZipMagic, readZipSelective } from './zip.js';

const FONT_OBFUSCATION_ALGORITHMS = new Set([
  'http://www.idpf.org/2008/embedding',
  'http://ns.adobe.com/pdf/enc#rc',
]);

const FORBIDDEN_DTD_DECL_RE = /<!\s*(?:ENTITY|ELEMENT|ATTLIST|NOTATION)\b/i;
const DOCTYPE_RE = /<!\s*DOCTYPE\b([^>]*)>/gi;
const BENIGN_W3C_PUBLIC_RE = new RegExp("^\\s*html\\s+PUBLIC\\s+[\"']-//W3C//DTD\\s+(?:XHTML|HTML)[^\"']*[\"'](?:\\s+[\"']https?://www\\.w3\\.org/[^\"']*[\"'])?\\s*$", "i");
const BENIGN_HTML5_RE = new RegExp("^\\s*html(?:\\s+SYSTEM\\s+[\"']about:legacy-compat[\"'])?\\s*$", "i");
const BENIGN_NCX_RE = new RegExp("^\\s*ncx\\s+PUBLIC\\s+[\"']-//NISO//DTD\\s+ncx[^\"']*[\"'](?:\\s+[\"'][^\"']*[\"'])?\\s*$", "i");

const HTML5_ENTITIES: Readonly<Record<string, string>> = Object.freeze({
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ensp: ' ',
  emsp: ' ',
  thinsp: ' ',
  shy: '',
  zwj: '',
  zwnj: '',
  mdash: '\u2014',
  ndash: '\u2013',
  minus: '\u2212',
  hellip: '\u2026',
  lsquo: '\u2018',
  rsquo: '\u2019',
  sbquo: '\u201a',
  ldquo: '\u201c',
  rdquo: '\u201d',
  bdquo: '\u201e',
  laquo: '\u00ab',
  raquo: '\u00bb',
  bull: '\u2022',
  middot: '\u00b7',
  copy: '\u00a9',
  reg: '\u00ae',
  trade: '\u2122',
  sect: '\u00a7',
  para: '\u00b6',
  deg: '\u00b0',
  plusmn: '\u00b1',
  times: '\u00d7',
  divide: '\u00f7',
  micro: '\u00b5',
  le: '\u2264',
  ge: '\u2265',
  ne: '\u2260',
  approx: '\u2248',
  equiv: '\u2261',
  infin: '\u221e',
  larr: '\u2190',
  uarr: '\u2191',
  rarr: '\u2192',
  darr: '\u2193',
  harr: '\u2194',
  euro: '\u20ac',
  pound: '\u00a3',
  yen: '\u00a5',
  cent: '\u00a2',
  frac12: '\u00bd',
  frac14: '\u00bc',
  frac34: '\u00be',
  alpha: '\u03b1',
  beta: '\u03b2',
  gamma: '\u03b3',
  delta: '\u03b4',
  epsilon: '\u03b5',
  theta: '\u03b8',
  lambda: '\u03bb',
  mu: '\u03bc',
  pi: '\u03c0',
  sigma: '\u03c3',
  tau: '\u03c4',
  phi: '\u03c6',
  omega: '\u03c9',
  Delta: '\u0394',
  Sigma: '\u03a3',
  Omega: '\u03a9',
});

export function decodeHtmlEntities(text: string): string {
  if (!text.includes('&')) return text;
  return text.replace(/&(#x[0-9a-fA-F]{1,6}|#[0-9]{1,7}|[A-Za-z][A-Za-z0-9]{1,31});/g, (full, body: string) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X'
        ? parseInt(body.slice(2), 16)
        : parseInt(body.slice(1), 10);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) {
        return '';
      }
      return String.fromCodePoint(code);
    }
    if (Object.hasOwn(HTML5_ENTITIES, body)) {
      return HTML5_ENTITIES[body];
    }
    return full;
  });
}

export function sanitizeAndStripSafeDoctype(xml: string, entryName: string): string {
  if (FORBIDDEN_DTD_DECL_RE.test(xml)) {
    throw new DocumentConversionError(
      'document_unreadable',
      `Forbidden DTD/entity declaration in ${entryName}.`,
      'Remove DTD entity declarations from the EPUB XML/XHTML content.',
      'xxe_forbidden',
    );
  }
  DOCTYPE_RE.lastIndex = 0;
  return xml.replace(DOCTYPE_RE, (_m, inner: string) => {
    if (inner.includes('[')) {
      throw new DocumentConversionError(
        'document_unreadable',
        `Forbidden internal DTD subset in DOCTYPE of ${entryName}.`,
        'Remove internal DTD subsets from the EPUB XML/XHTML content.',
        'xxe_forbidden',
      );
    }
    if (BENIGN_HTML5_RE.test(inner) || BENIGN_W3C_PUBLIC_RE.test(inner) || BENIGN_NCX_RE.test(inner)) {
      return '';
    }
    if (/\b(?:SYSTEM|PUBLIC)\b/i.test(inner)) {
      throw new DocumentConversionError(
        'document_unreadable',
        `Forbidden external DTD reference in DOCTYPE of ${entryName}.`,
        'Remove external DTD references from the EPUB XML/XHTML content.',
        'xxe_forbidden',
      );
    }
    if (/^\s*html\b/i.test(inner)) {
      return '';
    }
    throw new DocumentConversionError(
      'document_unreadable',
      `Unsupported DOCTYPE declaration in ${entryName}.`,
      'Use standard HTML5/XHTML markup without custom DTDs.',
      'xxe_forbidden',
    );
  });
}

interface XmlToken {
  readonly kind: 'open' | 'close' | 'self' | 'text';
  readonly tag?: string;
  readonly attrs?: Record<string, string>;
  readonly text?: string;
}

const VOID_HTML_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
  'link', 'meta', 'param', 'source', 'track', 'wbr',
]);

function parseAttributes(rawAttrs: string, maxAttrs: number, attrCount: { n: number }, entryName: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRe = /([A-Za-z_:][A-Za-z0-9._:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>\x60]+)))?/g;
  let m: RegExpExecArray | null;
  while ((m = attrRe.exec(rawAttrs))) {
    attrCount.n++;
    if (attrCount.n > maxAttrs) {
      throw new DocumentConversionError(
        'document_limit_exceeded',
        `XML attribute count exceeded limit in ${entryName}.`,
        'Split the EPUB or simplify oversized XHTML markup.',
        'xml_limit_attributes',
      );
    }
    const key = m[1].toLowerCase();
    const val = m[2] ?? m[3] ?? m[4] ?? '';
    attrs[key] = decodeHtmlEntities(val);
  }
  return attrs;
}

export function tokenizeBoundedXhtml(
  rawInput: string,
  entryName: string,
  limits: ConversionBudgetLimits = DEFAULT_CONVERSION_LIMITS,
): XmlToken[] {
  const cleaned = sanitizeAndStripSafeDoctype(rawInput.replace(/^\uFEFF/, ''), entryName);
  const tokens: XmlToken[] = [];
  const stack: string[] = [];
  let nodeCount = 0;
  let textBytes = 0;
  const attrCount = { n: 0 };
  let i = 0;
  const len = cleaned.length;

  while (i < len) {
    const lt = cleaned.indexOf('<', i);
    if (lt === -1) {
      const text = cleaned.slice(i);
      if (text) {
        textBytes += Buffer.byteLength(text, 'utf8');
        if (textBytes > limits.maxXmlTextBytes) {
          throw new DocumentConversionError(
            'document_limit_exceeded',
            `XML text size exceeded limit in ${entryName}.`,
            'Split oversized chapter files.',
            'xml_limit_text',
          );
        }
        tokens.push({ kind: 'text', text: decodeHtmlEntities(text) });
      }
      break;
    }

    if (lt > i) {
      const text = cleaned.slice(i, lt);
      textBytes += Buffer.byteLength(text, 'utf8');
      if (textBytes > limits.maxXmlTextBytes) {
        throw new DocumentConversionError(
          'document_limit_exceeded',
          `XML text size exceeded limit in ${entryName}.`,
          'Split oversized chapter files.',
          'xml_limit_text',
        );
      }
      tokens.push({ kind: 'text', text: decodeHtmlEntities(text) });
    }

    if (cleaned.startsWith('<!--', lt)) {
      const end = cleaned.indexOf('-->', lt + 4);
      i = end === -1 ? len : end + 3;
      continue;
    }
    if (cleaned.startsWith('<![CDATA[', lt)) {
      const end = cleaned.indexOf(']]>', lt + 9);
      const body = end === -1 ? cleaned.slice(lt + 9) : cleaned.slice(lt + 9, end);
      textBytes += Buffer.byteLength(body, 'utf8');
      if (textBytes > limits.maxXmlTextBytes) {
        throw new DocumentConversionError(
          'document_limit_exceeded',
          `XML text size exceeded limit in ${entryName}.`,
          'Split oversized chapter files.',
          'xml_limit_text',
        );
      }
      tokens.push({ kind: 'text', text: body });
      i = end === -1 ? len : end + 3;
      continue;
    }
    if (cleaned.startsWith('<?', lt)) {
      const end = cleaned.indexOf('?>', lt + 2);
      i = end === -1 ? len : end + 2;
      continue;
    }
    if (cleaned.startsWith('<!', lt)) {
      const end = cleaned.indexOf('>', lt + 2);
      i = end === -1 ? len : end + 1;
      continue;
    }

    // Find closing '>' outside quoted attributes
    let gt = -1;
    let quote: string | null = null;
    for (let k = lt + 1; k < len; k++) {
      const ch = cleaned[k];
      if (quote) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '>') {
        gt = k;
        break;
      }
    }
    if (gt === -1) break;

    const rawTag = cleaned.slice(lt + 1, gt).trim();
    i = gt + 1;
    if (!rawTag) continue;

    nodeCount++;
    if (nodeCount > limits.maxXmlNodes) {
      throw new DocumentConversionError(
        'document_limit_exceeded',
        `XML node count exceeded limit (${limits.maxXmlNodes}) in ${entryName}.`,
        'Simplify or split oversized chapter markup.',
        'xml_limit_nodes',
      );
    }

    if (rawTag[0] === '/') {
      const nameMatch = rawTag.slice(1).trim().match(/^([A-Za-z_:][A-Za-z0-9._:-]*)/);
      if (!nameMatch) continue;
      const rawName = nameMatch[1].toLowerCase();
      const tag = rawName.includes(':') ? rawName.split(':').pop()! : rawName;
      const idx = stack.lastIndexOf(tag);
      if (idx >= 0) stack.splice(idx);
      tokens.push({ kind: 'close', tag });
      continue;
    }

    const selfClosing = rawTag.endsWith('/');
    const body = selfClosing ? rawTag.slice(0, -1).trim() : rawTag;
    const nameMatch = body.match(/^([A-Za-z_:][A-Za-z0-9._:-]*)(?:\s+([\s\S]*))?$/);
    if (!nameMatch) continue;
    const rawName = nameMatch[1].toLowerCase();
    const tag = rawName.includes(':') ? rawName.split(':').pop()! : rawName;
    const attrs = nameMatch[2]
      ? parseAttributes(nameMatch[2], limits.maxXmlAttributes, attrCount, entryName)
      : {};

    if (selfClosing || VOID_HTML_TAGS.has(tag)) {
      tokens.push({ kind: 'self', tag, attrs });
    } else {
      stack.push(tag);
      if (stack.length > limits.maxXmlDepth) {
        throw new DocumentConversionError(
          'document_limit_exceeded',
          `XML nesting depth exceeded limit (${limits.maxXmlDepth}) in ${entryName}.`,
          'Flatten deeply nested XHTML content.',
          'xml_limit_depth',
        );
      }
      tokens.push({ kind: 'open', tag, attrs });
    }
  }

  return tokens;
}

export function resolveOpfRelativePath(opfPath: string, rawHref: string): string {
  const noFragment = rawHref.split('#')[0].split('?')[0].trim();
  if (!noFragment) {
    throw new DocumentConversionError(
      'document_unreadable',
      'Empty href in EPUB OPF manifest.',
      'Fix empty manifest href entries.',
      'epub_invalid_href',
    );
  }
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/i.test(noFragment) || noFragment.startsWith('/') || noFragment.includes('\\')) {
    throw new DocumentConversionError(
      'document_unreadable',
      `Unsafe EPUB href outside archive root: ${rawHref}`,
      'Ensure all EPUB manifest hrefs are relative POSIX paths inside the archive.',
      'epub_href_traversal',
    );
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(noFragment);
  } catch {
    decoded = noFragment;
  }
  if (decoded.includes('\\') || decoded.startsWith('/') || /[\x00-\x1f\x7f]/.test(decoded)) {
    throw new DocumentConversionError(
      'document_unreadable',
      `Unsafe decoded EPUB href: ${rawHref}`,
      'Ensure EPUB manifest hrefs contain no path traversal or control characters.',
      'epub_href_traversal',
    );
  }
  const opfDir = posix.dirname(opfPath);
  const combined = opfDir === '.' ? decoded : posix.join(opfDir, decoded);
  const normalized = posix.normalize(combined);
  if (
    !normalized ||
    normalized === '.' ||
    normalized === '..' ||
    normalized.startsWith('../') ||
    normalized.startsWith('/')
  ) {
    throw new DocumentConversionError(
      'document_unreadable',
      `EPUB href escapes archive root: ${rawHref}`,
      'Remove parent-directory traversal from EPUB manifest hrefs.',
      'epub_href_traversal',
    );
  }
  return normalized;
}

function checkEpubDrm(entries: ReadonlyMap<string, Buffer>, limits: ConversionBudgetLimits): void {
  if (entries.has('META-INF/rights.xml')) {
    throw new DocumentConversionError(
      'document_encrypted',
      'EPUB contains META-INF/rights.xml DRM metadata and cannot be ingested.',
      'Provide a DRM-free EPUB copy.',
      'epub_drm_encrypted',
      { fix: 'Provide a DRM-free EPUB copy.' },
    );
  }
  const encBuf = entries.get('META-INF/encryption.xml');
  if (!encBuf) return;
  const tokens = tokenizeBoundedXhtml(encBuf.toString('utf8'), 'META-INF/encryption.xml', limits);
  let sawEncryptedData = false;
  let hasNonFontEncryption = false;
  let currentAlgo: string | null = null;

  for (const tok of tokens) {
    if ((tok.kind === 'open' || tok.kind === 'self') && tok.tag === 'encrypteddata') {
      sawEncryptedData = true;
      currentAlgo = null;
    } else if ((tok.kind === 'open' || tok.kind === 'self') && tok.tag === 'encryptionmethod') {
      const algo = (tok.attrs?.algorithm ?? '').trim().toLowerCase();
      currentAlgo = algo;
      if (!algo || !FONT_OBFUSCATION_ALGORITHMS.has(algo)) {
        hasNonFontEncryption = true;
      }
    } else if (tok.kind === 'close' && tok.tag === 'encrypteddata') {
      if (!currentAlgo) hasNonFontEncryption = true;
    }
  }

  if (sawEncryptedData && hasNonFontEncryption) {
    throw new DocumentConversionError(
      'document_encrypted',
      'EPUB spine content is DRM-encrypted (META-INF/encryption.xml).',
      'Provide a DRM-free EPUB copy.',
      'epub_drm_encrypted',
      { fix: 'Provide a DRM-free EPUB copy.' },
    );
  }
}

function parseContainerOpfPath(containerXml: string, limits: ConversionBudgetLimits): string {
  const tokens = tokenizeBoundedXhtml(containerXml, 'META-INF/container.xml', limits);
  for (const tok of tokens) {
    if ((tok.kind === 'open' || tok.kind === 'self') && tok.tag === 'rootfile') {
      const fullPath = tok.attrs?.['full-path']?.trim();
      if (fullPath) {
        return resolveOpfRelativePath('container.xml', fullPath);
      }
    }
  }
  throw new DocumentConversionError(
    'document_unreadable',
    'EPUB META-INF/container.xml does not declare a rootfile full-path.',
    'Verify the EPUB archive is valid.',
    'epub_missing_opf',
  );
}

interface OpfData {
  readonly title?: string;
  readonly spinePaths: readonly string[];
  readonly navPath?: string;
  readonly ncxPath?: string;
}

function parseOpf(opfXml: string, opfPath: string, limits: ConversionBudgetLimits): OpfData {
  const tokens = tokenizeBoundedXhtml(opfXml, opfPath, limits);
  const manifest = new Map<string, { href: string; mediaType: string; properties: string }>();
  const spineIds: string[] = [];
  let inTitle = false;
  let titleText = '';
  let tocId: string | undefined;

  for (const tok of tokens) {
    if (tok.kind === 'open' && tok.tag === 'title') {
      if (!titleText) inTitle = true;
    } else if (tok.kind === 'close' && tok.tag === 'title') {
      inTitle = false;
    } else if (tok.kind === 'text' && inTitle && tok.text) {
      titleText += tok.text;
    } else if ((tok.kind === 'open' || tok.kind === 'self') && tok.tag === 'item') {
      const id = tok.attrs?.id?.trim();
      const href = tok.attrs?.href?.trim();
      if (id && href) {
        manifest.set(id, {
          href,
          mediaType: (tok.attrs?.['media-type'] ?? '').trim().toLowerCase(),
          properties: (tok.attrs?.properties ?? '').trim().toLowerCase(),
        });
      }
    } else if ((tok.kind === 'open' || tok.kind === 'self') && tok.tag === 'spine') {
      if (tok.attrs?.toc) tocId = tok.attrs.toc.trim();
    } else if ((tok.kind === 'open' || tok.kind === 'self') && tok.tag === 'itemref') {
      const idref = tok.attrs?.idref?.trim();
      const linear = (tok.attrs?.linear ?? 'yes').trim().toLowerCase();
      if (idref && linear !== 'no') spineIds.push(idref);
    }
  }

  const spinePaths: string[] = [];
  for (const idref of spineIds) {
    const item = manifest.get(idref);
    if (!item) {
      throw new DocumentConversionError(
        'document_unreadable',
        `EPUB spine references unknown manifest item "${idref}".`,
        'Verify the EPUB OPF manifest and spine are intact and uncorrupted.',
        'epub_missing_spine_manifest_item',
        { detail: { idref, opfPath } },
      );
    }
    const isHtml =
      item.mediaType === 'application/xhtml+xml' ||
      item.mediaType === 'text/html' ||
      /\.x?html?$/i.test(item.href);
    if (!isHtml) continue;
    spinePaths.push(resolveOpfRelativePath(opfPath, item.href));
  }

  let navPath: string | undefined;
  let ncxPath: string | undefined;
  for (const [id, item] of manifest) {
    if (item.properties.split(/\s+/).includes('nav')) {
      try { navPath = resolveOpfRelativePath(opfPath, item.href); } catch {}
    }
    if ((tocId && id === tocId) || item.mediaType === 'application/x-dtbncx+xml') {
      try { ncxPath = resolveOpfRelativePath(opfPath, item.href); } catch {}
    }
  }

  return {
    title: titleText.replace(/\s+/g, ' ').trim() || undefined,
    spinePaths,
    navPath,
    ncxPath,
  };
}

const SKIP_SUBTREE_TAGS = new Set(['script', 'style', 'nav', 'noscript', 'template', 'head']);

export function xhtmlToMarkdown(
  xhtml: string,
  entryName: string,
  limits: ConversionBudgetLimits = DEFAULT_CONVERSION_LIMITS,
): { markdown: string; heading?: string; tableTruncated?: boolean } {
  const tokens = tokenizeBoundedXhtml(xhtml, entryName, limits);
  const out: string[] = [];
  let tableTruncated = false;
  let skipDepth = 0;
  let preDepth = 0;
  let codeInline = false;
  let headingLevel = 0;
  let headingBuf = '';
  let firstHeading: string | undefined;
  const listStack: Array<{ ordered: boolean; index: number }> = [];
  let inTable = false;
  let tableRows: string[][] = [];
  let currentRow: string[] | null = null;
  let currentCell = '';
  let inCell = false;
  let blockquoteDepth = 0;

  const trailingNewlines = (): number => {
    let count = 0;
    for (let i = out.length - 1; i >= 0 && count < 2; i--) {
      const s = out[i];
      for (let j = s.length - 1; j >= 0 && count < 2; j--) {
        if (s[j] === '\n') count++;
        else return count;
      }
    }
    return count;
  };

  const pushBreak = (double = true) => {
    if (out.length === 0) return;
    const nl = trailingNewlines();
    if (double) {
      if (nl < 2) out.push(nl === 1 ? '\n' : '\n\n');
    } else if (nl < 1) {
      out.push('\n');
    }
  };

  const emitTable = () => {
    if (!tableRows.length) return;
    const maxCols = 128;
    const rawMaxCols = Math.max(...tableRows.map((r) => r.length));
    const cols = Math.min(maxCols, rawMaxCols);
    if (rawMaxCols > maxCols) tableTruncated = true;
    if (cols === 0) {
      tableRows = [];
      return;
    }
    const maxTableBytes = Math.min(limits.maxOutputBytes, 2 * 1024 * 1024);
    let tableBytes = 0;
    const padRow = (r: string[]) => {
      const cells: string[] = [];
      for (let i = 0; i < cols; i++) {
        cells.push((r[i] ?? '').replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim());
      }
      return '| ' + cells.join(' | ') + ' |';
    };
    pushBreak(true);
    const header = padRow(tableRows[0]) + '\n';
    const sep = '| ' + Array.from({ length: cols }, () => '---').join(' | ') + ' |\n';
    out.push(header, sep);
    tableBytes += header.length + sep.length;
    for (let r = 1; r < tableRows.length; r++) {
      const line = padRow(tableRows[r]) + '\n';
      if (tableBytes + line.length > maxTableBytes) {
        tableTruncated = true;
        break;
      }
      out.push(line);
      tableBytes += line.length;
    }
    out.push('\n');
    tableRows = [];
  };

  for (const tok of tokens) {
    if (tok.kind === 'open' && tok.tag && SKIP_SUBTREE_TAGS.has(tok.tag)) {
      skipDepth++;
      continue;
    }
    if (tok.kind === 'close' && tok.tag && SKIP_SUBTREE_TAGS.has(tok.tag)) {
      if (skipDepth > 0) skipDepth--;
      continue;
    }
    if (skipDepth > 0) continue;

    if (tok.kind === 'open' || tok.kind === 'self') {
      const tag = tok.tag ?? '';
      if (tag === 'h1' || tag === 'h2' || tag === 'h3' || tag === 'h4' || tag === 'h5' || tag === 'h6') {
        headingLevel = Math.min(4, Number(tag[1]));
        headingBuf = '';
      } else if (tag === 'p' || tag === 'div' || tag === 'section' || tag === 'article') {
        if (!inCell) pushBreak(tag === 'p');
      } else if (tag === 'br') {
        if (inCell) currentCell += ' ';
        else if (headingLevel > 0) headingBuf += ' ';
        else out.push('\n');
      } else if (tag === 'hr') {
        if (!inCell) { pushBreak(true); out.push('---\n\n'); }
      } else if (tag === 'ul') {
        pushBreak(listStack.length === 0);
        listStack.push({ ordered: false, index: 0 });
      } else if (tag === 'ol') {
        pushBreak(listStack.length === 0);
        listStack.push({ ordered: true, index: 0 });
      } else if (tag === 'li') {
        pushBreak(false);
        const indent = '  '.repeat(Math.max(0, listStack.length - 1));
        const top = listStack[listStack.length - 1];
        if (top) {
          top.index++;
          out.push(indent + (top.ordered ? `${top.index}. ` : '- '));
        } else {
          out.push('- ');
        }
      } else if (tag === 'blockquote') {
        pushBreak(true);
        blockquoteDepth++;
        out.push('> '.repeat(blockquoteDepth));
      } else if (tag === 'pre') {
        pushBreak(true);
        preDepth++;
        out.push('```\n');
      } else if (tag === 'code') {
        if (preDepth === 0) {
          codeInline = true;
          if (inCell) currentCell += '`';
          else if (headingLevel > 0) headingBuf += '`';
          else out.push('`');
        }
      } else if (tag === 'table') {
        inTable = true;
        tableRows = [];
      } else if (tag === 'tr' && inTable) {
        currentRow = [];
      } else if ((tag === 'td' || tag === 'th') && inTable) {
        inCell = true;
        currentCell = '';
      }
      continue;
    }

    if (tok.kind === 'close') {
      const tag = tok.tag ?? '';
      if (tag === 'h1' || tag === 'h2' || tag === 'h3' || tag === 'h4' || tag === 'h5' || tag === 'h6') {
        const cleanHeading = headingBuf.replace(/\s+/g, ' ').trim();
        if (cleanHeading) {
          if (!firstHeading) firstHeading = cleanHeading;
          pushBreak(true);
          out.push('#'.repeat(Math.max(1, headingLevel)) + ' ' + cleanHeading + '\n\n');
        }
        headingLevel = 0;
        headingBuf = '';
      } else if (tag === 'p') {
        if (!inCell) pushBreak(true);
      } else if (tag === 'ul' || tag === 'ol') {
        listStack.pop();
        if (listStack.length === 0) pushBreak(true);
      } else if (tag === 'li') {
        pushBreak(false);
      } else if (tag === 'blockquote') {
        if (blockquoteDepth > 0) blockquoteDepth--;
        pushBreak(true);
      } else if (tag === 'pre') {
        if (preDepth > 0) preDepth--;
        const joined = out.join('');
        if (!joined.endsWith('\n')) out.push('\n');
        out.push('```\n\n');
      } else if (tag === 'code') {
        if (preDepth === 0 && codeInline) {
          codeInline = false;
          if (inCell) currentCell += '`';
          else if (headingLevel > 0) headingBuf += '`';
          else out.push('`');
        }
      } else if ((tag === 'td' || tag === 'th') && inTable) {
        if (currentRow) currentRow.push(currentCell.trim());
        inCell = false;
        currentCell = '';
      } else if (tag === 'tr' && inTable) {
        if (currentRow && currentRow.some((c) => c.length > 0)) tableRows.push(currentRow);
        currentRow = null;
      } else if (tag === 'table' && inTable) {
        emitTable();
        inTable = false;
      }
      continue;
    }

    if (tok.kind === 'text' && tok.text) {
      const raw = tok.text;
      if (preDepth > 0) {
        out.push(raw);
      } else if (headingLevel > 0) {
        headingBuf += raw;
      } else if (inCell) {
        currentCell += raw;
      } else {
        const collapsed = raw.replace(/[ \t\r\n]+/g, ' ');
        if (collapsed === ' ') {
          const prev = out[out.length - 1] ?? '';
          if (prev && !/[\s\n]$/.test(prev)) out.push(' ');
        } else if (collapsed) {
          out.push(collapsed);
        }
      }
    }
  }

  const md = out
    .join('')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return { markdown: md, heading: firstHeading, tableTruncated };
}

export class EpubConverter implements DocumentConverter {
  readonly id = 'gskills-epub-override';
  readonly priority = PRIORITY_OVERRIDE;

  accepts(bytes: Buffer, info: StreamInfo, limits: ConversionBudgetLimits): boolean {
    if (!hasZipMagic(bytes)) return false;
    if (info.mimetype === MIME_EPUB || info.extension === '.epub') {
      return detectEpubFromZip(bytes, limits);
    }
    return detectEpubFromZip(bytes, limits);
  }

  convert(
    bytes: Buffer,
    _info: StreamInfo,
    limits: ConversionBudgetLimits = DEFAULT_CONVERSION_LIMITS,
  ): DocumentConverterResult {
    if (bytes.length > limits.maxInputBytes) {
      throw new DocumentConversionError(
        'document_limit_exceeded',
        `EPUB input size (${bytes.length} bytes) exceeds maxInputBytes (${limits.maxInputBytes}).`,
        'Increase maxInputBytes for local CLI book ingestion or split the EPUB.',
        'input_size_limit',
      );
    }

    // Pass 1: container + DRM metadata only
    const metaZip = readZipSelective(bytes, {
      limits,
      include: (name) =>
        name === 'mimetype' ||
        name === 'META-INF/container.xml' ||
        name === 'META-INF/encryption.xml' ||
        name === 'META-INF/rights.xml',
    });

    checkEpubDrm(metaZip.entries, limits);

    const containerBuf = metaZip.entries.get('META-INF/container.xml');
    if (!containerBuf) {
      throw new DocumentConversionError(
        'document_unreadable',
        'EPUB archive is missing META-INF/container.xml.',
        'Provide a valid EPUB 2 or EPUB 3 archive.',
        'epub_missing_container',
      );
    }
    const opfPath = parseContainerOpfPath(containerBuf.toString('utf8'), limits);

    // Pass 2: inflate OPF package file only
    const opfZip = readZipSelective(bytes, {
      limits,
      include: (name) => name === opfPath,
    });
    const opfBuf = opfZip.entries.get(opfPath);
    if (!opfBuf) {
      throw new DocumentConversionError(
        'document_unreadable',
        `EPUB OPF package not found in archive: ${opfPath}`,
        'Verify the EPUB archive is complete.',
        'epub_missing_opf',
      );
    }
    const opf = parseOpf(opfBuf.toString('utf8'), opfPath, limits);
    if (!opf.spinePaths.length) {
      throw new DocumentConversionError(
        'document_unreadable',
        'EPUB OPF spine contains no readable XHTML/HTML items.',
        'Verify the EPUB contains text chapters.',
        'epub_empty_spine',
      );
    }

    // Pass 3: selectively inflate ONLY spine XHTML/HTML items (+ TOC if needed), skipping images/fonts/audio!
    const wanted = new Set<string>(opf.spinePaths);
    if (opf.navPath) wanted.add(opf.navPath);
    if (opf.ncxPath) wanted.add(opf.ncxPath);

    const contentZip = readZipSelective(bytes, {
      limits,
      include: (name) => wanted.has(name),
    });

    const parts: string[] = [];
    const chapters: ChapterSpan[] = [];
    let cursor = 0;
    let truncated = false;
    let truncatedReason: string | undefined;

    for (let idx = 0; idx < opf.spinePaths.length; idx++) {
      const spinePath = opf.spinePaths[idx];
      const itemBuf = contentZip.entries.get(spinePath);
      if (!itemBuf) {
        throw new DocumentConversionError(
          'document_unreadable',
          `EPUB spine references missing archive member: ${spinePath}`,
          'Verify the EPUB archive is complete and uncorrupted.',
          'epub_missing_spine_member',
        );
      }
      const { markdown: rawMd, heading, tableTruncated: chTableTrunc } = xhtmlToMarkdown(itemBuf.toString('utf8'), spinePath, limits);
      if (chTableTrunc) {
        truncated = true;
        truncatedReason = truncatedReason ?? 'table_output_limit';
      }
      const safeMd = neutralizeExtractedMarkdownBody(rawMd);
      if (!safeMd) continue;

      const sep = parts.length > 0 ? '\n\n' : '';
      const nextBytes = Buffer.byteLength(parts.join('') + sep + safeMd, 'utf8');
      if (nextBytes > limits.maxOutputBytes) {
        truncated = true;
        truncatedReason = 'max_output_bytes';
        break;
      }

      if (sep) {
        parts.push(sep);
        cursor += sep.length;
      }
      const startOffset = cursor;
      parts.push(safeMd);
      cursor += safeMd.length;
      chapters.push({
        index: chapters.length,
        title: heading || `Section ${chapters.length + 1}`,
        href: spinePath,
        startOffset,
        endOffset: cursor,
      });
    }

    const fullMarkdown = parts.join('');
    if (!fullMarkdown.trim()) {
      throw new DocumentConversionError(
        'document_unreadable',
        'EPUB contained no extractable chapter text.',
        'Verify the EPUB has non-empty XHTML chapters.',
        'epub_empty_text',
      );
    }

    return {
      markdown: fullMarkdown,
      title: opf.title,
      converterId: this.id,
      convertedFrom: 'epub',
      ...(truncated ? { truncated: true, truncatedReason } : {}),
      chapters,
      ocrApplied: false,
      ocrPages: [],
      normalizerVersion: NORMALIZER_VERSION,
    };
  }
}
