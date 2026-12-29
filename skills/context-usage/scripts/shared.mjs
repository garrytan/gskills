// What the three readers have in common: counting, reading logs, and the checks on a text.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

// Characters per token, measured against the input tokens the providers reported for first requests (December 2026).
const RATIOS = {
  claude: { prompt: 3.2, skills: 2.9, text: 2.9, tools: 2.68, extra: 300 },
  openai: { prompt: 5.2, skills: 4.4, text: 4.4, tools: 4.2, extra: 0 },
  other: { prompt: 3.6, skills: 3.6, text: 3.6, tools: 3.4, extra: 0 },
};
export const familyOf = (model) => (/claude|anthropic/i.test(model ?? '') ? 'claude' : /gpt|codex|openai|\bo\d/i.test(model ?? '') ? 'openai' : 'other');
export const tokensOf = (chars, kind, family) => Math.round(chars / RATIOS[family][kind]);
export const toolExtra = (family) => RATIOS[family].extra;

export const parse = (text) => { try { return JSON.parse(text); } catch { return null; } };
export const readText = (file) => { try { return fs.readFileSync(file, 'utf8'); } catch { return null; } };
export const readJson = (file) => parse(readText(file) ?? '');
export const list = (dir) => { try { return fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1)); } catch { return []; } };

export async function eachLine(file, fn, wanted = () => true) {
  const input = fs.createReadStream(file, 'utf8');
  const lines = readline.createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      if (!line || !wanted(line)) continue;
      const value = parse(line);
      if (value && fn(value) === false) return;
    }
  } finally { lines.close(); input.destroy(); }
}

// How often a named thing was used, and when last.
export class Uses {
  #seen = new Set();
  #map = new Map();
  add(name, at, id) {
    if (id) { const key = `${id}\n${name}`; if (this.#seen.has(key)) return; this.#seen.add(key); }
    const u = this.#map.get(name) ?? { count: 0, last: 0 };
    this.#map.set(name, { count: u.count + 1, last: Math.max(u.last, at || 0) });
  }
  atLeast(name, count) { if (!this.#map.has(name)) this.#map.set(name, { count, last: 0 }); }
  count(name) { return this.#map.get(name)?.count ?? 0; }
  // Every tool of a server starts with the same words.
  countAll(prefix) { return [...this.#map].reduce((n, [name, u]) => n + (name.startsWith(prefix) ? u.count : 0), 0); }
}

export const skillFiles = (text) => [...text.matchAll(/([\w.-]+)[\\/]+SKILL\.md/g)].map((m) => m[1]);

const expand = (target, base, home) => (target.startsWith('~/') ? path.join(home, target.slice(2)) : path.resolve(base, target));
const PLACEHOLDER = /[<>*${}|…\s]|\.\.\.|YYYY|^\/?(path|your)\b/i;

// The files a text points at that are not there. Careful on purpose: a doubtful one is left out.
export function missingPointers(content, file, { home, cwd }) {
  const dir = path.dirname(file);
  const missing = new Set();
  const named = new Set();
  const plain = content.replace(/^(```|~~~)[\s\S]*?^\1/gm, '');
  const gone = (target, places) => !PLACEHOLDER.test(target) && !places.some((p) => fs.existsSync(expand(target, p, home)));
  const check = (target, places) => { if (gone(target, places)) missing.add(target); };
  const prose = plain.replace(/`[^`\n]*`/g, '');
  for (const [, target] of prose.matchAll(/(?:^|[\s(])@((?:~\/|\.{0,2}\/)?[\w.-]+(?:\/[\w.-]+)*\.(?:md|mdc|txt|json|ya?ml|toml))(?![\w/])/gm)) check(target, [dir]);
  // A link that starts with a slash can also be a page of a website.
  const onDisk = (target) => !target.startsWith('/') || fs.existsSync(`/${target.split('/')[1]}`);
  for (const [, target] of prose.matchAll(/\]\(<?([^)\s>#]+)(?:#[^)]*)?>?\)/g)) if (!/^[a-z][a-z+.-]*:|^\/\//i.test(target) && onDisk(target)) check(decodeURI(target.replace(/%(?![0-9a-f]{2})/gi, '%25')), [dir, cwd]);
  for (const [, target] of plain.matchAll(/`((?:~\/|\.{1,2}\/|\/)?[\w.-]+(?:\/[\w.@-]+)+)`/g)) {
    if (!/\.(md|mdc|txt|json|ya?ml|toml|sh|py|mjs|js|ts)$/.test(target)) continue;
    // A relative path in passing is often one the agent is to make, so its folder at least has to be there.
    const relative = !/^[~/]/.test(target);
    if (relative && ![dir, cwd].some((p) => fs.existsSync(path.dirname(path.resolve(p, target))))) continue;
    if (gone(target, [dir, cwd]) && !missing.has(target)) named.add(target);
  }
  return { missing: [...missing], named: [...named] };
}

// The files a hook command names that are not there.
export function missingInCommand(command, { home, cwd }) {
  const words = [...command.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3]);
  return words.map((w) => w.replace(/^\$\{?(CLAUDE_PROJECT_DIR|HOME)\}?/, (_, name) => (name === 'HOME' ? home : cwd)))
    .filter((w) => /^(~\/|\/)[^\s$*;|&<>=]+$/.test(w) && !w.startsWith('/dev/') && !fs.existsSync(expand(w, cwd, home)));
}

// A short name for the program behind a hook command: the last file it names, else its first word.
export function commandName(command) {
  const words = [...command.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3]).filter((w) => !w.includes('=') && !w.startsWith('-') && !w.startsWith('/dev/'));
  return path.basename(words.filter((w) => w.includes('/')).at(-1) ?? words[0] ?? 'command');
}

export function commandsIn(hooks) {
  return Object.entries(hooks ?? {}).flatMap(([event, groups]) => (Array.isArray(groups) ? groups : []).flatMap((g) => g.hooks ?? []).filter((h) => typeof h.command === 'string').map((h) => ({ event, command: h.command })));
}

// Sentences of 60 letters or more that stand in more than one text.
export function repeated(texts) {
  const first = new Map();
  const pairs = new Map();
  for (const { part, text } of texts) {
    const own = new Set();
    for (const raw of text.split(/\n|(?<=[.!?])\s+/)) {
      const key = raw.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
      if (key.length < 60 || own.has(key)) continue;
      own.add(key);
      const other = first.get(key);
      if (!other) { first.set(key, part); continue; }
      if (other === part) continue;
      if (!pairs.has(part)) pairs.set(part, new Map());
      pairs.get(part).set(other, (pairs.get(part).get(other) ?? 0) + raw.length);
    }
  }
  return [...pairs].flatMap(([part, others]) => [...others].map(([other, chars]) => ({ part, other, chars })));
}

// "- name: description" lines. A description can run over several lines, so the known names say where an entry starts.
export function parseSkillList(text, names) {
  const known = names ? new Set(names) : null;
  const items = [];
  for (const line of text.split('\n')) {
    const m = line.match(/^- ([^\s:]+(?::[^\s:]+)*)(?::\s+(.*)|:?\s*)$/);
    if (m && (!known || known.has(m[1]))) items.push({ name: m[1], description: m[2] ?? '', chars: line.length + 1 });
    else if (items.length && line) { items.at(-1).chars += line.length + 1; items.at(-1).description += ` ${line.trim()}`; }
  }
  return items;
}
