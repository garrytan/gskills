import { load, type Schema } from 'js-yaml';
/**
 * Most characters a YAML document's aliases may add once expanded. js-yaml
 * keeps an alias as a reference to its anchor, so a few hundred bytes of nested
 * anchors (`&a2 [*a1, *a1, ...]`) load instantly and expand exponentially the
 * first time anything serializes or walks the value. Without aliases the
 * expanded size never exceeds the text, so the bound is the text length plus
 * this; real frontmatter that uses anchors at all adds a few hundred.
 */
export const MAX_YAML_ALIAS_EXPANSION = 65_536;

/** Shaped like js-yaml's own error (`reason`, `mark`) so every caller's location handling reads it unchanged. */
export class YamlAliasBoundError extends Error {
  readonly reason = 'yaml aliases expand past the frontmatter size limit';
  constructor(readonly mark: { line: number; column: number }) {
    super('YAML aliases expand past the frontmatter size limit');
    this.name = 'YamlAliasBoundError';
  }
}

/**
 * The one js-yaml entry point for content gbrain did not write. Loads, then
 * measures the value as if every alias were copied out (strings by length,
 * keys by length, other nodes as one; shared nodes memoized, a cycle infinite)
 * and throws YamlAliasBoundError past the bound, before any caller can walk it.
 */
export function loadBoundedYaml(text: string, opts: { schema?: Schema; json?: boolean } = {}): unknown {
  const value = load(text, opts);
  const limit = text.length + MAX_YAML_ALIAS_EXPANSION;
  const sizes = new Map<object, number>();
  const size = (node: unknown): number => {
    if (typeof node === 'string') return node.length;
    if (node === null || typeof node !== 'object') return 1;
    if (ArrayBuffer.isView(node)) return node.byteLength;
    const known = sizes.get(node);
    if (known !== undefined) return known;
    sizes.set(node, Infinity);
    let total = 1;
    if (Array.isArray(node)) for (const child of node) { total += size(child); if (total > limit) break; }
    else for (const [key, child] of Object.entries(node)) { total += key.length + size(child); if (total > limit) break; }
    sizes.set(node, total);
    return total;
  };
  if (size(value) <= limit) return value;
  const lines = text.split('\n');
  const line = Math.max(0, lines.findIndex(row => ALIAS_TOKEN.test(row.replace(QUOTED_SCALAR, ''))));
  const at = ALIAS_TOKEN.exec((lines[line] ?? '').replace(QUOTED_SCALAR, ''));
  throw new YamlAliasBoundError({ line, column: at ? at.index + at[0].indexOf('*') : 0 });
}
const ALIAS_TOKEN = /(?:^|[\s,[{])\*[^\s,[\]{}]/;
const QUOTED_SCALAR = /"(?:[^"\\]|\\.)*"|'(?:[^']|'')*'/g;
