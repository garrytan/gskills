import path from 'node:path';
import { ACTIONS, CATEGORIES, lineRules } from './content-policy.mjs';
import { parseComposes } from './core/resolver.js';

// Relative paths a file names: Markdown link targets, ./ and ../ paths, and
// paths under ${CLAUDE_SKILL_DIR} or ${CLAUDE_PLUGIN_ROOT}.
export function references(text) {
  const out = new Set();
  for (const m of text.matchAll(/\]\(\s*<?([^)\s>]+)>?/g)) out.add(m[1]);
  for (const m of text.matchAll(/(?:^|[\s"'\x60(=,[{:])((?:\.\.?\/)[^\s"'\x60)<>\]},;]+|\$\{CLAUDE_(?:SKILL_DIR|PLUGIN_ROOT)\}\/[^\s"'\x60)<>\]},;]+)/gm)) out.add(m[1]);
  return [...out].map((r) => r.replace(/[#?].*$/, '').replace(/[.:]+$/, '')).filter((r) => r && !/^[a-z][a-z0-9+.-]*:/i.test(r) && !r.startsWith('/') && !r.startsWith('~'));
}

// The check every skill from someone else passes before it can load
// (docs/following.md, "What a followed skill can and cannot do"). It reads
// text and runs nothing. A verdict names each rule a skill breaks with the
// file and line, never the text that matched.
export const CHECK_VERSION = '1';

// Frontmatter keys by what each harness does with them, version KEYS_VERSION.
// inert: no harness acts on it on its own. refused: a harness runs, grants,
// forks or pins something from it. Any key not listed is refused, so a key a
// harness adds later fails closed. Sources: Claude Code's skills reference
// (code.claude.com/docs/en/skills, 2026-11-29); GBrain's resolver
// (src/core/skills/resolver/frontmatter.ts and skill-frontmatter.ts), which
// is how Codex reads followed skills; gskills' own schema (docs/levels.md);
// and community keys found in the public sample, which neither harness nor
// GBrain reads.
export const KEYS_VERSION = '2026-12-11';
const KEY_HARNESSES = ['claude', 'codex', 'grok', 'muse'];
const inert = (source, shape = 'any') => ({ claude: 'inert', codex: 'inert', grok: 'inert', muse: 'inert', source, shape });
const refused = (source, why) => ({ claude: 'refused', codex: 'refused', grok: 'refused', muse: 'refused', source, why });
export const KEYS = {
  name: inert('claude-code', 'scalar'), description: inert('claude-code', 'scalar'), when_to_use: inert('claude-code', 'scalar'), 'when-to-use': inert('gbrain', 'scalar'), use_when: inert('gskills'),
  'argument-hint': inert('claude-code'), arguments: inert('claude-code'), 'disable-model-invocation': inert('claude-code', 'scalar'), 'user-invocable': inert('claude-code', 'scalar'),
  'disallowed-tools': inert('claude-code'), model: inert('claude-code', 'scalar'), effort: inert('claude-code', 'scalar'), paths: inert('claude-code'),
  license: inert('claude-code', 'scalar'), compatibility: inert('claude-code'), metadata: inert('claude-code', 'map'),
  version: inert('gskills'), triggers: inert('gskills'), mutating: inert('gskills', 'scalar'), proactive: inert('gskills', 'scalar'), tools: inert('gskills'), env: inert('gskills'), credentials: inert('gskills'), composes: inert('gskills', 'composes'),
  authored_by: inert('gskills', 'scalar'), updated_at: inert('gskills', 'scalar'), eval: inert('gskills', 'map'), do_not_use_when: inert('gskills'),
  writes_pages: inert('gskills', 'scalar'), writes_to: inert('gskills'), audience: inert('gskills'), requires: inert('gskills'), brain_first: inert('gskills', 'scalar'),
  prompt_version: inert('gbrain'), filing_exempt: inert('gbrain'), distinct_from: inert('gbrain'), eval_contract: inert('gbrain'), hardening_docs: inert('gbrain'),
  author: inert('community'), authors: inert('community'), tags: inert('community'), category: inert('community'), type: inert('community'), homepage: inert('community'), repository: inert('community'),
  source: inert('community'), sources: inert('community'), source_type: inert('community'), source_repo: inert('community'), license_source: inert('community'), upstream_commit: inert('community'),
  risk: inert('community'), date_added: inert('community'), report_count: inert('community'), 'user-invokable': inert('community'),
  'allowed-tools': { claude: 'refused', codex: 'inert', grok: 'refused', muse: 'inert', source: 'claude-code', why: 'grants tools without a prompt; only bare Read, Grep and Glob pass' },
  hooks: refused('claude-code', 'registers hooks for the rest of the session'),
  context: refused('claude-code', 'runs the skill in a subagent'), agent: refused('claude-code', 'picks the subagent a forked skill runs in'), background: refused('claude-code', 'runs a forked skill in the background'),
  shell: refused('claude-code', 'chooses the shell for command lines'),
  'pin-line': refused('gskills', 'puts the skill in the session-start list'), level: refused('gskills', 'pins the skill at an initiative level'),
};
const SAFE_TOOLS = new Set(['Read', 'Grep', 'Glob']);

export const RULES = {
  'b/command-inline': 'a command line Claude Code runs when the skill is invoked (! and a backtick at the start of a line or after a space)',
  'b/command-fence': 'a fenced block opened with ! that Claude Code runs when the skill is invoked',
  'b/frontmatter-ambiguous': 'frontmatter that harnesses could read differently (a byte-order mark, a carriage return, a duplicate key, an anchor, alias or tag, an unclosed or unusual fence, or a line that is not a plain key)',
  'b/frontmatter-unknown-key': 'a frontmatter key gskills does not know to be inert (Run gskills sync to update your client)',
  'b/frontmatter-refused-key': 'a frontmatter key that runs, forks, grants or pins something on its own',
  'b/frontmatter-shape': 'a frontmatter value of a shape that key does not take',
  'composes/schema': 'composes must be a list of up to 8 skill slugs or { skill, mode?, sections?, role? } entries (fix composes: or remove it)',
  'composes/alias-uses': 'deprecated uses: frontmatter key (rename uses: to composes:)',
  'b/allowed-tools': 'allowed-tools other than bare Read, Grep or Glob',
  'b/plugin-part': 'a plugin part inside the skill folder (hooks/, .claude-plugin/ or .mcp.json)',
  'b/nested-skill': 'a second SKILL.md inside the skill folder',
  'b/control-chars': 'a control or escape character in a name, description or file name',
  'b/hidden-chars': 'a zero-width or direction-changing character',
  'b/link': 'a symbolic link inside the skill folder',
  'b/submodule': 'a git submodule inside the skill folder',
  'b/admission': 'a folder gskills would not keep (its name, its size, or a name git keeps for itself)',
  'b/reference-escape': 'a reference to a file outside the source',
  'b/reference-link': 'a reference through a symbolic link',
  ...Object.fromEntries(CATEGORIES.map((c) => ['c/held/' + c.id, c.says])),
  ...Object.fromEntries(ACTIONS.map((a) => ['c/act/' + a.id, a.says])),
};

export const LIMITS = { files: 200, bytes: 16 << 20, skillMd: 256 << 10 };
export const NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const TEXT = /\.(?:md|markdown|mdx|txt)$/i;
const READABLE = /\.(?:md|markdown|mdx|txt|mjs|cjs|js|ts|sh|bash|py|json|ya?ml|toml)$/i;
const CONTROL = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/;
const CONTROL_NAME = /[\x00-\x1f\x7f-\x9f]/;
const BIDI = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;
const ZERO_WIDTH = /[\u180e\u200b\u200c\u2060-\u2064\ufeff]|(?<!\p{Extended_Pictographic}[\ufe0e\ufe0f]?|\p{Emoji_Modifier})\u200d|\u200d(?!\p{Extended_Pictographic})/u;

// Text from a source, made safe to print: control, escape, zero-width and
// direction characters become ?.
export const printable = (t) => String(t).replace(/[\x00-\x1f\x7f-\x9f\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, '?');

// A strict reader for the frontmatter between the first two --- lines. It
// accepts the plain subset of YAML that every harness reads the same way and
// reports anything else as a problem rather than guessing: a byte-order mark,
// a carriage return, tabs, duplicate keys, quoted or complex keys, anchors,
// aliases, tags, flow mappings, multi-line quoted values, directives and
// document markers. A file whose first line is not --- has no frontmatter in
// any harness.
export function readFrontmatter(text) {
  const problems = [];
  const bad = (line, why) => problems.push({ line, why });
  if (text.startsWith('\ufeff')) { bad(1, 'byte-order mark'); return { present: true, data: {}, lines: {}, problems, end: 0 }; }
  const nl = text.indexOf('\n');
  const first = nl < 0 ? text : text.slice(0, nl);
  if (first !== '---') {
    if (/^---\s*$/.test(first)) bad(1, first.includes('\r') ? 'a carriage return' : 'the opening --- line has more on it');
    return { present: problems.length > 0, data: {}, lines: {}, problems, end: 0 };
  }
  const all = text.split('\n');
  let end = -1;
  for (let i = 1; i < all.length; i++) {
    if (!all[i].startsWith('---') && !all[i].startsWith('...')) continue;
    if (all[i] === '---') end = i;
    else bad(i + 1, 'a line starting with --- or ... that is not the closing ---');
    break;
  }
  if (end < 0) { if (!problems.length) bad(1, 'no closing --- line'); return { present: true, data: {}, lines: {}, problems, end: 0 }; }
  const L = all.slice(1, end).map((t, k) => ({ t, n: k + 2 }));
  for (const { t, n } of L) {
    if (t.includes('\r')) bad(n, 'a carriage return');
    if (/^ *\t/.test(t)) bad(n, 'a tab used for indenting');
  }
  if (problems.length) return { present: true, data: {}, lines: {}, problems, end: end + 1 };

  const KEY = /^( *)([A-Za-z_][A-Za-z0-9_.-]*):(?: (.*))?$/;
  const ITEM = /^( *)-(?: +(.*))?$/;
  const indentOf = (t) => t.length - t.trimStart().length;
  const blank = (t) => !t.trim() || /^\s*#/.test(t);
  let i = 0;
  const skip = () => { while (i < L.length && blank(L[i].t)) i++; };
  const peek = () => { skip(); return i < L.length ? L[i] : null; };

  const scalar = (raw, n) => {
    const v = raw.trim();
    if (v === '' || v === '~' || v === 'null' || v.startsWith('#')) return null;
    if (/^[&*!%@\x60{]/.test(v)) { bad(n, 'an anchor, alias, tag, flow mapping or reserved character'); return undefined; }
    if (v.startsWith('"')) {
      const m = /^("(?:[^"\\]|\\.)*")\s*(?:#.*)?$/.exec(v);
      if (!m) { bad(n, 'a double-quoted value that does not close on its line'); return undefined; }
      try { return JSON.parse(m[1]); } catch { bad(n, 'a double-quoted value with an escape gskills does not read'); return undefined; }
    }
    if (v.startsWith("'")) {
      const m = /^'((?:[^']|'')*)'\s*(?:#.*)?$/.exec(v);
      if (!m) { bad(n, 'a single-quoted value that does not close on its line'); return undefined; }
      return m[1].replace(/''/g, "'");
    }
    const plain = v.replace(/\s+#.*$/, '');
    if (plain === 'true') return true;
    if (plain === 'false') return false;
    if (/^-?(?:0|[1-9][0-9]*)$/.test(plain)) {
      const num = Number(plain);
      if (Number.isSafeInteger(num)) return num;
    }
    if (/^-?(?:0|[1-9][0-9]*)\.[0-9]+$/.test(plain)) {
      const num = Number(plain);
      if (Number.isFinite(num)) return num;
    }
    return plain;
  };
  const inline = (raw, n) => {
    const v = raw.trim();
    if (!v.startsWith('[')) return scalar(v, n);
    if (!/\]\s*(?:#.*)?$/.test(v)) { bad(n, 'a [ list that does not close on its line'); return undefined; }
    const body = v.slice(1, v.lastIndexOf(']'));
    const items = []; let cur = ''; let q = null;
    for (const ch of body) {
      if (q) { cur += ch; if (ch === q) q = null; continue; }
      if (ch === '"' || ch === "'") { q = ch; cur += ch; continue; }
      if ('[]{}'.includes(ch)) { bad(n, 'a list or map inside a [ list'); return undefined; }
      if (ch === ',') { items.push(cur); cur = ''; continue; }
      cur += ch;
    }
    if (q) { bad(n, 'a quoted list item that does not close'); return undefined; }
    if (cur.trim() || items.length) items.push(cur);
    const out = [];
    for (let idx = 0; idx < items.length; idx++) {
      const it = items[idx];
      if (!it.trim() && idx === items.length - 1) continue;
      const s = scalar(it, n);
      if (s === undefined) return undefined;
      out.push(s);
    }
    return out;
  };
  // The value after "key:" or "- " on line n, whose own block is indented
  // more than ind.
  const value = (rest, ind, n) => {
    if (/^[|>][+-]?$/.test(rest)) {
      const lines = [];
      while (i < L.length && (!L[i].t.trim() || indentOf(L[i].t) > ind)) lines.push(L[i++]);
      while (lines.length && !lines.at(-1).t.trim()) { i--; lines.pop(); }
      const at = lines.find((l) => l.t.trim());
      const d = at ? indentOf(at.t) : 0;
      for (const l of lines) if (l.t.trim() && indentOf(l.t) < d) bad(l.n, 'a block line indented less than the first');
      const parts = lines.map((l) => l.t.slice(d));
      return rest.startsWith('|') ? parts.join('\n') + (rest.endsWith('-') ? '' : '\n') : parts.join(' ').replace(/\s+/g, ' ').trim();
    }
    if (/^[|>]/.test(rest)) { bad(n, 'a block value with an indentation number'); return undefined; }
    if (rest === '') {
      const nx = peek();
      if (!nx) return null;
      const d = indentOf(nx.t);
      if (d > ind && !ITEM.test(nx.t) && !KEY.test(nx.t)) { i++; return value(nx.t.trim(), ind, nx.n); }
      if (d > ind) return ITEM.test(nx.t) ? seq(d) : map(d, false);
      if (d === ind && ITEM.test(nx.t)) return seq(d);
      return null;
    }
    const hasCont = () => i < L.length && (blank(L[i].t) ? i + 1 < L.length && L[i].t.trim() === '' && L.slice(i).find((l) => l.t.trim()) && indentOf(L.slice(i).find((l) => l.t.trim()).t) > ind : indentOf(L[i].t) > ind);
    const trimmedRest = rest.trim();
    const isPlainScalar = !/^["'[{&*!%@`#]/.test(trimmedRest);
    if (isPlainScalar && hasCont()) {
      let joined = trimmedRest.replace(/\s+#.*$/, '');
      let valid = true;
      while (hasCont()) {
        const { t, n: cn } = L[i++];
        if (!t.trim()) continue;
        if (/:(?:\s|$)|^\s*-(?:\s|$)|^\s*[&*!#]/.test(t)) { bad(cn, 'a continued line that reads as a key or a list item'); valid = false; continue; }
        joined += ' ' + t.trim().replace(/\s+#.*$/, '');
      }
      return valid ? scalar(joined, n) : undefined;
    }
    let v = inline(rest, n);
    while (hasCont()) {
      const { t, n: cn } = L[i++];
      if (!t.trim()) continue;
      if (typeof v !== 'string' || /^["'[]/.test(trimmedRest)) { bad(cn, 'an indented line after a value that can not continue'); v = undefined; continue; }
      if (/:(?:\s|$)|^\s*-(?:\s|$)|^\s*[&*!#]/.test(t)) { bad(cn, 'a continued line that reads as a key or a list item'); v = undefined; continue; }
      v += ' ' + t.trim().replace(/\s+#.*$/, '');
    }
    return v;
  };
  const map = (ind, top, into = Object.create(null)) => {
    for (;;) {
      const nx = peek();
      if (!nx) break;
      const d = indentOf(nx.t);
      if (d < ind) break;
      const m = KEY.exec(nx.t);
      if (d > ind || !m) {
        if (d === ind && ITEM.test(nx.t)) break;
        bad(nx.n, d > ind ? 'a line indented more than the key above it' : 'a line that is not a plain key: value'); i++; continue;
      }
      i++;
      if (Object.hasOwn(into, m[2])) bad(nx.n, 'a duplicate key');
      if (top) at[m[2]] = nx.n;
      into[m[2]] = value((m[3] ?? '').trim(), ind, nx.n);
    }
    return into;
  };
  const seq = (ind) => {
    const out = [];
    for (;;) {
      const nx = peek();
      if (!nx || indentOf(nx.t) !== ind) break;
      const m = ITEM.exec(nx.t);
      if (!m) break;
      i++;
      const rest = (m[2] ?? '').trim();
      const col = nx.t.length - (m[2] ?? '').length;
      const km = rest && KEY.exec(' '.repeat(col) + rest);
      if (km && !/^["'[]/.test(rest)) {
        const item = Object.create(null);
        item[km[2]] = value((km[3] ?? '').trim(), col, nx.n);
        out.push(map(col, false, item));
        continue;
      }
      out.push(value(rest, ind, nx.n));
    }
    return out;
  };
  const at = Object.create(null);
  const data = map(0, true);
  if (peek()) bad(L[i].n, 'a line that is not a plain key: value');
  return { present: true, data, lines: at, problems, end: end + 1 };
}

const COMPOSE_SLUG_RE = /^(?:[a-z0-9][a-z0-9._-]{0,63}:)?[a-z0-9]+(?:-[a-z0-9]+)*$/;
const COMPOSE_ALLOWED_KEYS = new Set(['skill', 'mode', 'sections', 'role']);
const COMPOSE_SECTION_BAD = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069<>]/;

// Structural schema summary for composes: refusals without echoing raw frontmatter text.
function summarizeComposesProblems(value) {
  if (!Array.isArray(value)) return 'composes: must be a list of skill references (slug strings or entry objects).';
  const issues = [];
  if (value.length > 8) issues.push('composes: has ' + value.length + ' entries (maximum 8).');
  const seen = new Set();
  const limit = Math.min(value.length, 8);
  for (let i = 0; i < limit; i++) {
    const entry = value[i];
    const at = 'composes[' + (i + 1) + ']';
    if (typeof entry === 'string') {
      if (!COMPOSE_SLUG_RE.test(entry)) issues.push(at + ': expected a lowercase kebab-case skill slug.');
      else if (seen.has(entry)) issues.push(at + ': duplicate skill reference.');
      else seen.add(entry);
      continue;
    }
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      issues.push(at + ': expected a skill slug string or an object with keys skill, mode, sections, role.');
      continue;
    }
    if (Object.keys(entry).some((k) => !COMPOSE_ALLOWED_KEYS.has(k))) {
      issues.push(at + ': contains unsupported key(s) (allowed: skill, mode, sections, role).');
    }
    if (typeof entry.skill !== 'string' || !COMPOSE_SLUG_RE.test(entry.skill)) {
      issues.push(at + '.skill: expected a lowercase kebab-case skill slug.');
      continue;
    }
    if (seen.has(entry.skill)) {
      issues.push(at + '.skill: duplicate skill reference.');
      continue;
    }
    seen.add(entry.skill);
    if (entry.mode !== undefined && entry.mode !== 'required' && entry.mode !== 'optional') {
      issues.push(at + '.mode: expected "required" or "optional".');
    }
    if (entry.sections !== undefined) {
      if (!Array.isArray(entry.sections)) {
        issues.push(at + '.sections: expected a list of section names.');
      } else if (entry.sections.length > 16) {
        issues.push(at + '.sections: exceeds maximum of 16 section entries.');
      } else {
        const seenSec = new Set();
        for (let j = 0; j < entry.sections.length; j++) {
          const s = entry.sections[j];
          if (typeof s !== 'string' || !s.trim() || s.trim().length > 64 || COMPOSE_SECTION_BAD.test(s)) {
            issues.push(at + '.sections[' + (j + 1) + ']: expected a clean non-empty section name (max 64 chars).');
          } else if (seenSec.has(s.trim().toLowerCase())) {
            issues.push(at + '.sections[' + (j + 1) + ']: duplicate section name.');
          } else {
            seenSec.add(s.trim().toLowerCase());
          }
        }
      }
    }
    if (entry.role !== undefined) {
      if (typeof entry.role !== 'string' || !entry.role.trim() || entry.role.trim().length > 120 || CONTROL.test(entry.role)) {
        issues.push(at + '.role: expected a clean non-empty string (max 120 chars).');
      }
    }
  }
  return issues.length ? issues.join(' ') : 'composes: invalid schema.';
}

const shapeOf = (v) => (v === null || v === undefined ? 'empty' : Array.isArray(v) ? 'list' : typeof v === 'object' ? 'map' : 'scalar');
const isScalar = (v) => typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';
const toolList = (v) => {
  if (Array.isArray(v)) return v.every(isScalar) ? v.map((t) => String(t).trim()).filter(Boolean) : null;
  if (typeof v === 'string') return v.split(/[\s,]+/).map((t) => t.trim()).filter(Boolean);
  if (v === null || v === undefined) return [];
  return isScalar(v) ? [String(v).trim()].filter(Boolean) : null;
};

// Checks one skill. skill is { name: folder name, dir, files: [{ path, kind,
// size }] }; bytes maps a path to its contents (absent when not read).
// lookup(path) says what a repository path is: { type } for a file, folder,
// link or submodule, 'outside' for a path beyond --path, or null. pluginRoot
// is where ${CLAUDE_PLUGIN_ROOT} points; plugin names the Claude Code plugin
// the skill would load in.
export function checkSkill(skill, { bytes, lookup = () => null, pluginRoot = '', plugin = null, helpers = new Map(), bundled = false, bundledSiblingLookup = null }) {
  const refusals = []; const mayNotWork = []; const scripts = []; const seen = new Set();
  const refuse = (rule, file, line = 0, extra = null) => {
    const k = rule + '\0' + file + '\0' + line;
    if (!seen.has(k)) {
      seen.add(k);
      refusals.push({
        rule,
        file: printable(file),
        line,
        ...(extra?.fix ? { fix: extra.fix } : {}),
        ...(extra?.detail ? { detail: printable(extra.detail) } : {}),
      });
    }
  };
  const dir = skill.dir;
  const rel = (p) => (dir && p.startsWith(dir + '/') ? p.slice(dir.length + 1) : p);
  const md = dir ? dir + '/SKILL.md' : 'SKILL.md';
  const text = (p) => { const b = bytes.get(p); return b ? b.toString('utf8') : null; };

  // Admission and the shape of the folder.
  if (!NAME.test(skill.name) || skill.name.length > 64) refuse('b/admission', md);
  let total = 0; const lower = new Set();
  for (const f of skill.files) {
    const r = rel(f.path);
    total += f.size ?? 0;
    const segs = r.split('/');
    if (segs.some((s) => CONTROL_NAME.test(s))) refuse('b/control-chars', f.path);
    if (segs.some((s) => BIDI.test(s) || ZERO_WIDTH.test(s))) refuse('b/hidden-chars', f.path);
    if (segs.some((s) => ['.git', '.gitmodules', '.gitattributes'].includes(s.toLowerCase()))) refuse('b/admission', f.path);
    if (lower.has(r.toLowerCase())) refuse('b/admission', f.path); lower.add(r.toLowerCase());
    if (f.kind === 'link') refuse('b/link', f.path);
    if (f.kind === 'submodule') refuse('b/submodule', f.path);
    if (segs[0] === 'hooks' && segs.length > 1 || segs.slice(0, -1).includes('.claude-plugin') || segs.at(-1) === '.mcp.json') refuse('b/plugin-part', f.path);
    if (r !== 'SKILL.md' && segs.at(-1).toLowerCase() === 'skill.md') refuse('b/nested-skill', f.path);
    if (f.kind === 'file' && !TEXT.test(r) && !(r === 'SKILL.md')) scripts.push({ file: printable(r), size: f.size ?? null });
  }
  if (skill.files.length > LIMITS.files || total > LIMITS.bytes) refuse('b/admission', md);
  const mdFile = skill.files.find((f) => f.path === md);
  if ((mdFile?.size ?? 0) > LIMITS.skillMd) refuse('b/admission', md);

  // Frontmatter.
  const body = text(md) ?? '';
  const fm = readFrontmatter(body);
  for (const p of fm.problems) refuse('b/frontmatter-ambiguous', md, p.line);
  for (const [key, value] of Object.entries(fm.data)) {
    const line = fm.lines[key] ?? 0;
    if (key === 'uses') {
      refuse('composes/alias-uses', md, line, { fix: 'rename uses: to composes:' });
      continue;
    }
    const def = Object.hasOwn(KEYS, key) ? KEYS[key] : null;
    if (!def) { refuse('b/frontmatter-unknown-key', md, line, { fix: 'Run gskills sync to update your client, or remove the unknown frontmatter key.' }); continue; }
    if (key === 'allowed-tools') { const list = toolList(value ?? ''); if (!list || !list.every((t) => SAFE_TOOLS.has(t))) refuse('b/allowed-tools', md, line); continue; }
    if (key === 'composes') {
      const parsed = parseComposes(value);
      if (parsed.problems.length) {
        refuse('composes/schema', md, line, {
          detail: summarizeComposesProblems(value),
          fix: 'fix composes: entries to be up to 8 skill slugs or { skill, mode?, sections?, role? } objects',
        });
      }
      continue;
    }
    if (KEY_HARNESSES.some((h) => def[h] === 'refused')) {
      if (!(bundled && def.source === 'gskills')) { refuse('b/frontmatter-refused-key', md, line); continue; }
    }
    const shape = shapeOf(value);
    if (shape !== 'empty' && (def.shape === 'scalar' && shape !== 'scalar' || def.shape === 'map' && shape !== 'map')) refuse('b/frontmatter-shape', md, line);
  }
  for (const key of ['name', 'description', 'when_to_use', 'authored_by', 'updated_at']) {
    const v = fm.data[key];
    if (typeof v === 'string' && CONTROL.test(v)) refuse('b/control-chars', md, fm.lines[key]);
  }
  const containsControl = (v) => typeof v === 'string' ? CONTROL.test(v) : v && typeof v === 'object' && Object.values(v).some(containsControl);
  for (const key of ['use_when', 'do_not_use_when', 'eval']) {
    if (containsControl(fm.data[key])) refuse('b/control-chars', md, fm.lines[key]);
  }

  // What Claude Code would run in SKILL.md. Direction-changing characters
  // in every text file it carries or points at, and zero-width characters,
  // the held and acting rules and references in its Markdown and text files.
  // A Markdown link or a ${CLAUDE_*} path in the skill's own files that leaves
  // the source is refused; any other path that leaves it may not work.
  body.split(/\r\n?|\n/).forEach((l, i) => {
    if (/(?:^|\s)!\x60/.test(l)) refuse('b/command-inline', md, i + 1);
    if (/(?:\x60{3,}|~{3,})\s*!/.test(l)) refuse('b/command-fence', md, i + 1);
  });
  const textFiles = [...skill.files.filter((f) => f.kind === 'file'), ...helpers.values()].filter((f) => READABLE.test(f.path) || f.path === md);
  for (const f of textFiles) {
    const t = text(f.path);
    if (t === null) { refuse('b/admission', f.path); continue; }
    const prose = TEXT.test(f.path);
    t.split(/\r\n?|\n/).forEach((l, i) => {
      if (BIDI.test(l) || prose && ZERO_WIDTH.test(l)) refuse('b/hidden-chars', f.path, i + 1);
      if (!prose) return;
      for (const r of lineRules(l, { actions: true })) refuse('c/' + r, f.path, i + 1);
      const linked = new Set([...l.matchAll(/\]\(\s*<?([^)\s>]+)>?/g)].map((m) => m[1].replace(/[#?].*$/, '')));
      for (const ref of references(l)) {
        const explicitRef = linked.has(ref) || ref.startsWith('${CLAUDE_');
        const target = resolveTarget(ref, f.path, dir, pluginRoot);
        if (target === null) {
          if (bundled && bundledSiblingLookup) {
            const sib = bundledSiblingLookup(ref, f.path);
            if (sib === 'link') { refuse('b/reference-link', f.path, i + 1); continue; }
            if (sib === 'ok') continue;
          }
          if (!helpers.has(f.path) && explicitRef) refuse('b/reference-escape', f.path, i + 1);
          else if (!bundled || explicitRef) mayNotWork.push({ file: printable(f.path), line: i + 1, target: printable(ref.slice(0, 200)), why: 'outside the source' });
          continue;
        }
        const segs = target.split('/');
        let crossed = false;
        for (let k = 1; k <= segs.length; k++) if (lookup(segs.slice(0, k).join('/'))?.type === 'link') crossed = true;
        if (crossed) { refuse('b/reference-link', f.path, i + 1); continue; }
        const hit = lookup(target);
        const skillsParent = dir && dir.includes('/') ? path.posix.dirname(dir) : '';
        const outsideSkillsTree = !dir || Boolean(skillsParent && target !== skillsParent && !target.startsWith(skillsParent + '/'));
        if ((!bundled || (explicitRef && outsideSkillsTree)) && (hit === 'outside' || !hit)) mayNotWork.push({ file: printable(f.path), line: i + 1, target: printable(target.slice(0, 200)), why: hit === 'outside' ? 'outside --path' : 'not in the source' });
      }
    });
  }

  const name = typeof fm.data.name === 'string' && fm.data.name.trim() ? printable(fm.data.name.replace(/\s+/g, ' ').trim()) : printable(skill.name);
  const dmi = fm.data['disable-model-invocation'];
  return {
    name: printable(skill.name), dir: printable(dir),
    ids: { 'claude-code': (plugin ? plugin + ':' : '') + name, codex: name },
    invocable: { model: !(dmi === true || dmi === 'true'), user: !(fm.data['user-invocable'] === false || fm.data['user-invocable'] === 'false') },
    verdict: refusals.length ? 'refused' : 'loads',
    ...(bundled ? { bundled: true } : {}),
    refusals: refusals.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line)),
    may_not_work: mayNotWork, scripts,
  };
}

// Resolves a reference to a path under the source root, or null when it
// leaves the source.
export function resolveTarget(ref, from, skillDir, pluginRoot) {
  let base = path.posix.dirname(from); let r = ref;
  if (ref.startsWith('${CLAUDE_SKILL_DIR}/')) { base = skillDir; r = ref.slice(20); }
  else if (ref.startsWith('${CLAUDE_PLUGIN_ROOT}/')) { base = pluginRoot; r = ref.slice(22); }
  const joined = path.posix.normalize(path.posix.join(base || '.', r)).replace(/\/+$/, '');
  return joined === '..' || joined.startsWith('../') ? null : joined === '.' ? '' : joined;
}

// The plugin parts a source holds that never load through gskills.
export const PLUGIN_PARTS = ['.claude-plugin/plugin.json', 'hooks', '.mcp.json', '.lsp.json', 'agents', 'commands', 'output-styles', 'settings.json', 'monitors', 'bin'];

// The listing's one sentence about what the check is.
export const NOT_VOUCHED = 'gskills checked this skill for the things listed and did not write or review it.';
