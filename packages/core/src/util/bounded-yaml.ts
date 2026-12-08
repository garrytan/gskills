import { load, type Schema, type State } from 'js-yaml';

/** Maximum UTF-8 byte length accepted for a YAML frontmatter block (64 KiB). */
export const MAX_YAML_FRONTMATTER_BYTES = 64 * 1024;

/** Maximum nesting depth accepted for bounded YAML documents (root = 1). */
export const MAX_YAML_DEPTH = 8;

/**
 * Most characters a YAML document's aliases may add once expanded when
 * `rejectAliases` is explicitly disabled.
 */
export const MAX_YAML_ALIAS_EXPANSION = 65_536;

export type YamlLimitCode = 'yaml_size_limit' | 'yaml_depth_limit' | 'yaml_alias_rejected';

export interface YamlMark {
  line: number;
  column: number;
}

/** Shaped like js-yaml's own error (`reason`, `mark`) so every caller's location handling reads it unchanged. */
export class YamlLimitError extends Error {
  readonly code: YamlLimitCode;
  readonly reason: string;
  readonly mark: YamlMark;
  constructor(code: YamlLimitCode, reason: string, mark: YamlMark = { line: 0, column: 0 }) {
    super(reason);
    this.name = 'YamlLimitError';
    this.code = code;
    this.reason = reason;
    this.mark = mark;
  }
}

/** Shaped like js-yaml's own error (`reason`, `mark`) so every caller's location handling reads it unchanged. */
export class YamlAliasBoundError extends YamlLimitError {
  constructor(mark: YamlMark, reason = 'yaml aliases are not allowed in bounded YAML') {
    super('yaml_alias_rejected', reason, mark);
    this.name = 'YamlAliasBoundError';
  }
}

export interface LoadBoundedYamlOptions {
  schema?: Schema;
  json?: boolean;
  /** Maximum UTF-8 byte length of the YAML input. Defaults to MAX_YAML_FRONTMATTER_BYTES (64 KiB). */
  maxBytes?: number;
  /** Maximum container nesting depth (root = 1). Defaults to MAX_YAML_DEPTH (8). */
  maxDepth?: number;
  /** Reject YAML anchors and aliases outright. Defaults to true. */
  rejectAliases?: boolean;
}

type StateWithAnchors = State & { anchorMap?: Record<string, unknown> };

/**
 * The one js-yaml entry point for untrusted/frontmatter YAML. Enforces a 64 KiB
 * input cap, rejects anchors/aliases before expansion by default, and enforces a
 * maximum nesting depth of 8.
 */
export function loadBoundedYaml(text: string, opts: LoadBoundedYamlOptions = {}): unknown {
  const maxBytes = opts.maxBytes ?? MAX_YAML_FRONTMATTER_BYTES;
  const maxDepth = opts.maxDepth ?? MAX_YAML_DEPTH;
  const rejectAliases = opts.rejectAliases ?? true;

  if (Number.isFinite(maxBytes) && Buffer.byteLength(text, 'utf8') > maxBytes) {
    throw new YamlLimitError(
      'yaml_size_limit',
      `YAML frontmatter exceeds the ${maxBytes}-byte limit`,
      { line: 0, column: 0 },
    );
  }

  let anchorRejected: YamlMark | null = null;
  let value: unknown;
  const jsYamlMaxDepth = Number.isFinite(maxDepth) ? Math.max(maxDepth + 1, 100) : 512;
  try {
    const loadOpts = {
      schema: opts.schema,
      json: opts.json,
      maxDepth: jsYamlMaxDepth,
      listener(_eventType: unknown, state: State) {
        if (!rejectAliases || anchorRejected) return;
        const anchors = (state as StateWithAnchors).anchorMap;
        if (anchors && Object.keys(anchors).length > 0) {
          anchorRejected = {
            line: Math.max(0, state.line ?? 0),
            column: Math.max(0, (state.position ?? 0) - (state.lineStart ?? 0)),
          };
          throw new YamlAliasBoundError(anchorRejected);
        }
      },
    };
    value = load(text, loadOpts as Parameters<typeof load>[1]);
  } catch (err) {
    if (err instanceof YamlLimitError) throw err;
    const reason =
      err && typeof err === 'object' && typeof (err as { reason?: unknown }).reason === 'string'
        ? (err as { reason: string }).reason
        : '';
    const depthDiag = reason || (err instanceof RangeError ? err.message : '');
    if (err instanceof RangeError || /nesting exceeded maxDepth|maximum call stack|stack size exceeded/i.test(depthDiag)) {
      const limitLabel = Number.isFinite(maxDepth) ? maxDepth : jsYamlMaxDepth;
      throw new YamlLimitError(
        'yaml_depth_limit',
        `YAML nesting depth exceeds the maximum of ${limitLabel}`,
        { line: 0, column: 0 },
      );
    }
    throw err;
  }

  const limit = text.length + MAX_YAML_ALIAS_EXPANSION;
  const memo = new Map<object, { size: number; height: number }>();
  const active = new Set<object>();

  const inspect = (node: unknown, depth: number): { size: number; height: number } => {
    if (typeof node === 'string') return { size: node.length, height: 0 };
    if (node === null || typeof node !== 'object') return { size: 1, height: 0 };
    if (ArrayBuffer.isView(node)) return { size: node.byteLength, height: 0 };
    const nextDepth = depth + 1;
    if (Number.isFinite(maxDepth) && nextDepth > maxDepth) {
      throw new YamlLimitError(
        'yaml_depth_limit',
        `YAML nesting depth exceeds the maximum of ${maxDepth}`,
        { line: 0, column: 0 },
      );
    }
    if (active.has(node)) {
      throw new YamlAliasBoundError({ line: 0, column: 0 }, 'yaml aliases expand past the frontmatter size limit');
    }
    const known = memo.get(node);
    if (known !== undefined) {
      if (rejectAliases) {
        throw new YamlAliasBoundError({ line: 0, column: 0 });
      }
      if (Number.isFinite(maxDepth) && depth + known.height > maxDepth) {
        throw new YamlLimitError(
          'yaml_depth_limit',
          `YAML nesting depth exceeds the maximum of ${maxDepth}`,
          { line: 0, column: 0 },
        );
      }
      return known;
    }
    active.add(node);
    let total = 1;
    let maxChildHeight = 0;
    if (Array.isArray(node)) {
      for (const child of node) {
        const res = inspect(child, nextDepth);
        total += res.size;
        if (res.height > maxChildHeight) maxChildHeight = res.height;
        if (total > limit) break;
      }
    } else {
      for (const [key, child] of Object.entries(node)) {
        const res = inspect(child, nextDepth);
        total += key.length + res.size;
        if (res.height > maxChildHeight) maxChildHeight = res.height;
        if (total > limit) break;
      }
    }
    active.delete(node);
    const entry = { size: total, height: 1 + maxChildHeight };
    memo.set(node, entry);
    return entry;
  };

  if (inspect(value, 0).size <= limit) return value;
  const lines = text.split('\n');
  const line = Math.max(0, lines.findIndex(row => ALIAS_TOKEN.test(row.replace(QUOTED_SCALAR, ''))));
  const at = ALIAS_TOKEN.exec((lines[line] ?? '').replace(QUOTED_SCALAR, ''));
  throw new YamlAliasBoundError(
    { line, column: at ? at.index + at[0].indexOf('*') : 0 },
    'yaml aliases expand past the frontmatter size limit',
  );
}

const ALIAS_TOKEN = /(?:^|[\s,[{])\*[^\s,[\]{}]/;
const QUOTED_SCALAR = /"(?:[^"\\]|\\.)*"|'(?:[^']|'')*'/g;
