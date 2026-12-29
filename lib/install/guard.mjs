import fs from 'node:fs';
import path from 'node:path';
import { GskillsError } from './errors.mjs';
import { getHarness } from './harnesses.mjs';
import { applyOps, codexLoads, codexSurroundings, label, orphans, planCodex, present, quoteKey, readModel, sameOutside, target, where } from './guard-codex.mjs';
import { cleanVersion, compareVersions, readJson, sha256, which, writeFileAtomic, writeJson } from './util.mjs';

// gskills guard: a person's own command (gskills guard lock <tool>, or gskills
// guard on for every tool of the action table, guard.json) makes tools ask
// before they run, through the harness's own lock. Nothing else ever does: no
// install, update, level or sync locks a tool by itself, and in the default
// mode a sync takes out what earlier releases wrote.
// On Claude Code that is one permissions.ask rule per tool name, mcp__*__<tool>,
// in the user settings file, which matches the tool on every server. gskills
// owns only the rules it recorded in state.json, removes them one by one, and
// never restores a whole settings file to do it. On Codex it is one
// approval_mode = "prompt" table per server and tool in config.toml
// (guard-codex.mjs), recorded and removed the same way.
export const TABLE_FILE = 'guard.json';
export const TESTED = { 'claude-code': '2.1.332', codex: '0.172.0' };
export const MODES = ['auto', 'on', 'off'];
const NO_TABLE = { table: { version: null, tools: [] } };
export const REPLANS = 3;
const CC = 'claude-code';
const CX = 'codex';
const NAMES_OF = { 'claude-code': 'Claude Code', codex: 'Codex' };

// The launch modes no settings file shows, where the harness skips the
// question or answers it for the person.
export const LAUNCH_GAPS = [
  'claude started with --setting-sources that leave out user settings, or an Agent SDK app that does not load them',
  'an installed mod, a PermissionRequest hook or --permission-prompt-tool that answers prompts for you',
];
export const CODEX_LAUNCH_GAPS = [
  'codex started with --dangerously-bypass-approvals-and-sandbox, which runs every call without asking',
  'Codex\'s auto-review answering approvals for you (--approve-for-me, or approvals_reviewer = "auto_review" set at launch)',
  'a -c override or --profile at launch that sets approval_mode for a guarded tool (codex -c \'mcp_servers.<id>.tools.<tool>.approval_mode="approve"\' lets one run through)',
];

// The action table in dir: { table, digest }, { missing: true } when this
// gskills has none, or { error } when it cannot be read.
export function loadTable(dir) {
  const file = path.join(dir, TABLE_FILE);
  let bytes;
  try { bytes = fs.readFileSync(file); } catch (e) { return e.code === 'ENOENT' ? { missing: true, file } : { error: e.message, file }; }
  let table;
  try { table = JSON.parse(bytes.toString('utf8')); } catch { return { error: 'not valid JSON', file }; }
  if (table?.version !== 1 || !Array.isArray(table.tools)) return { error: 'not an action table gskills reads (version ' + JSON.stringify(table?.version) + ')', file };
  return { table, digest: sha256(bytes), file };
}

export const claudeName = (tool) => String(tool).replace(/[^A-Za-z0-9_-]/g, '_');
export const ruleOf = (tool) => 'mcp__*__' + claudeName(tool);
export const tableNames = (t) => (t?.table?.tools ?? []).map((x) => x.tool);
const TOOL = /^[A-Za-z0-9_.\- ]{1,128}$/;
export const validTool = (t) => typeof t === 'string' && TOOL.test(t) && !t.startsWith('mcp__') && t !== '__proto__';
const oneEach = (tools) => tools.filter((t, i) => tools.findIndex((x) => ruleOf(x) === ruleOf(t)) === i);

// An allow rule's server and tool parts: tool null for a whole server
// (mcp__<server> or mcp__<server>__*).
function parseAllow(rule) {
  const m = /^mcp__([^*()]+?)(?:__(.+))?$/.exec(String(rule));
  if (!m || /[()]/.test(rule)) return null;
  return { server: m[1], tool: m[2] === undefined || m[2] === '*' ? null : m[2] };
}

export const wholeServer = (rule) => parseAllow(rule)?.tool === null;

// The person's allow rules that gskills' ask rules override for at least one
// of the named tools: a whole server (mcp__<server>, mcp__<server>__*) or any
// rule with a wildcard (mcp__*, mcp__*__send_email). An exact allow is
// honoured instead, so it is never one of them.
function overridden(allowRules, names) {
  const spelled = names.map(claudeName);
  return allowRules.filter((rule) => {
    const m = /^mcp__([^()]+?)(?:__([^()]+))?$/.exec(String(rule));
    if (!m) return false;
    if (m[2] === undefined || String(rule).endsWith('__*')) return true;
    if (!m[1].includes('*') && !m[2].includes('*')) return false;
    const re = new RegExp('^' + m[2].split('*').map((s) => s.replace(/[^A-Za-z0-9_-]/g, '\\$&')).join('.*') + '$');
    return spelled.some((n) => re.test(n));
  });
}

export function guardOf(state) {
  const g = state?.guard ?? {};
  return {
    mode: MODES.includes(g.mode) ? g.mode : 'auto',
    allow: g.allow ?? {},
    lock: g.lock ?? [],
    codex: { allow: g.codex?.allow ?? [], lock: g.codex?.lock ?? [] },
    removed_unconfirmed: g.removed_unconfirmed ?? [],
    harness_versions: g.harness_versions ?? {},
    table: g.table ?? null,
    guarded: g.guarded ?? {},
    entries: g.entries ?? {},
    pending: g.pending ?? {},
    ...(g.taken ? { taken: g.taken } : {}),
  };
}

// The table a guard uses: the whole action table once the person ran gskills
// guard on, else an empty one, so only their own gskills guard lock counts.
const tableFor = (g, table) => (g.mode === 'on' ? table : NO_TABLE);

// Whether the person locked a tool themselves in one harness.
const hasLocks = (g, h) => g.lock.length > 0 || (h === CX && g.codex.lock.length > 0);
const lockedByPerson = (g, h, x) => g.lock.includes(x.tool) || (h === CX && g.codex.lock.some((l) => l.server === x.server && l.tool === x.tool));

// The recorded choices as they count now: outside gskills guard on, an allow
// or a hand-deleted entry matters only for a tool the person locked.
function inEffect(g) {
  if (g.mode === 'on') return g;
  return { ...g, allow: {}, codex: { ...g.codex, allow: g.codex.allow.filter((x) => g.lock.includes(x.tool)) }, removed_unconfirmed: g.removed_unconfirmed.filter((x) => lockedByPerson(g, x.harness, x)) };
}

export const coverageOf = (g, h, args) => coverage({ ...args, harness: h, mode: g.mode, locks: hasLocks(g, h), table: tableFor(g, args.table) });

// Whether the lock is on for one harness, and why not when it isn't: only a
// person's own gskills guard on or lock turns it on. idle marks the default,
// where there is nothing to lock.
export function coverage({ harness, level, mode, locks = false, table, version, managedOnly = false }) {
  const no = (state, reason) => ({ active: false, state, reason });
  if (getHarness(harness)?.pluginHost && !getHarness(harness)?.guard) return no('not_applied', 'Level 0, no hooks');
  if (!(level > 0)) return no('off', 'level 0 has no reminder and no lock');
  if (harness === 'openclaw') return { ...no('reminder_only', 'gskills locks no tools on OpenClaw'), idle: true };
  if (!TESTED[harness]) return no('reminder_only', 'gskills has no lock for ' + harness);
  if (mode === 'off') return no('reminder_only', 'the guard is off');
  if (mode === 'auto' && !locks) return { ...no('reminder_only', 'gskills locks none of your tools'), idle: true };
  if (mode === 'auto' && level < 2) return no('reminder_only', 'level 1 keeps the reminder only; the tools you locked ask first from level 2');
  if (!table || table.missing) return no('reminder_only', 'this gskills has no action table');
  if (table.error) return no('reminder_only', 'the action table ' + table.file + ' is ' + table.error);
  const v = cleanVersion(version);
  const name = NAMES_OF[harness];
  if (!v) return no('reminder_only', 'gskills could not read the ' + name + ' version, and the lock is tested from ' + TESTED[harness]);
  if (compareVersions(v, TESTED[harness]) < 0) return no('reminder_only', name + ' ' + v + ' is older than ' + TESTED[harness] + ', the version the lock was tested on; update ' + name + ', then run gskills guard sync');
  if (managedOnly) return no('reminder_only', 'managed settings load only managed permission rules (allowManagedPermissionRulesOnly)');
  return { active: true, state: 'asks_first', reason: null };
}

const minorMoved = (tested, running) => {
  const [a, b] = [cleanVersion(tested), cleanVersion(running)];
  return a && b && a.split('.').slice(0, 2).join('.') !== b.split('.').slice(0, 2).join('.');
};

export function managedOnly(paths) {
  try { return readJson(paths.claudeManagedSettings)?.allowManagedPermissionRulesOnly === true; } catch { return false; }
}

// The tools the person wants asked: the table's (gskills guard on) and their own locks, less the
// ones they allowed and the ones whose rule vanished without a word, one per
// rule when two spellings fold to the same one.
function wanted(g, table) {
  const removed = new Set(g.removed_unconfirmed.filter((r) => r.harness === CC).map((r) => r.tool));
  return oneEach([...tableNames(table), ...g.lock].filter((t) => !Object.hasOwn(g.allow, t) && !removed.has(t)));
}

// The command that guards a tool again after its rule vanished: reset for a
// table tool, lock for one the person added with gskills guard lock.
export function reguard(tool, g, table) {
  const inTable = table ? tableNames(table).includes(tool) : false;
  return 'gskills guard ' + (g.lock.includes(tool) && !inTable ? 'lock ' : 'reset ') + tool;
}

// The settings file as it is: its bytes, digest and identity, or why gskills
// will not write it.
function readLive(file) {
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!st) return { exists: false, doc: {}, digest: null, ident: null };
  if (st.isSymbolicLink()) return { refused: file + ' is a symbolic link (to ' + fs.readlinkSync(file) + '); gskills does not write through links' };
  if (!st.isFile()) return { refused: file + ' is not a regular file' };
  const bytes = fs.readFileSync(file);
  const digest = sha256(bytes);
  let doc;
  try { doc = JSON.parse(bytes.toString('utf8')); } catch { return { refused: file + ' is not valid JSON', digest }; }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return { refused: file + ' does not hold a settings object', digest };
  if (doc.permissions !== undefined && (typeof doc.permissions !== 'object' || Array.isArray(doc.permissions))) return { refused: file + ': permissions is not an object', digest };
  for (const k of ['ask', 'allow']) if (doc.permissions?.[k] !== undefined && !Array.isArray(doc.permissions[k])) return { refused: file + ': permissions.' + k + ' is not a list', digest };
  return { exists: true, doc, bytes, digest, ident: identity(st) };
}

const identity = (st) => [st.dev, st.ino, st.mode, st.size].join(':');
function sameFile(file, live) {
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!st) return !live.exists;
  if (!live.exists || st.isSymbolicLink() || !st.isFile() || identity(st) !== live.ident) return false;
  return sha256(fs.readFileSync(file)) === live.digest;
}

// Writes text over file in one rename, unless the file changed since live
// was read (false, nothing written). The new file is written beside the old
// one first, then the old one is checked, read into the displaced copy in
// ~/.gskills/guard/ (mode 0600) and renamed over.
function commitFile(paths, file, live, text, { hooks, attempt, keep }) {
  const tmp = file + '.gskills-guard-' + process.pid + '.tmp';
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  if (live.exists) { try { fs.chmodSync(tmp, fs.statSync(file).mode & 0o777); } catch {} }
  hooks.beforeCheck?.(file, attempt);
  if (!sameFile(file, live)) { fs.rmSync(tmp, { force: true }); return false; }
  hooks.afterCheck?.(file);
  let displaced = null;
  try { displaced = fs.readFileSync(file); } catch {}
  fs.renameSync(tmp, file);
  let raced = false;
  if (displaced) {
    const guardDir = path.join(paths.gskills, 'guard');
    const copy = path.join(guardDir, keep);
    fs.mkdirSync(guardDir, { recursive: true, mode: 0o700 });
    writeFileAtomic(copy, displaced, 0o600);
    raced = sha256(displaced) !== live.digest;
  }
  return { committed: true, raced };
}

// config.toml as it is: its text, digest and identity, or why gskills will
// not write it.
function readText(file) {
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!st) return { exists: false, text: '', digest: null, ident: null };
  if (st.isSymbolicLink()) return { refused: file + ' is a symbolic link (to ' + fs.readlinkSync(file) + '); gskills does not write through links' };
  if (!st.isFile()) return { refused: file + ' is not a regular file' };
  const bytes = fs.readFileSync(file);
  return { exists: true, text: bytes.toString('utf8'), digest: sha256(bytes), ident: identity(st) };
}

const askOf = (doc) => (Array.isArray(doc.permissions?.ask) ? doc.permissions.ask : []);

// Claude Code's side of one plan: what to add and remove, the person's exact
// allows honoured and the blanket allows overridden.
function planClaude(g, table, doc) {
  const ask = askOf(doc);
  const allows = (Array.isArray(doc.permissions?.allow) ? doc.permissions.allow : []).map((r) => ({ rule: r, ...parseAllow(r) })).filter((a) => a.server);
  const recorded = g.entries[CC]?.rules ?? [];
  const ours = new Set(recorded.map((r) => r.rule));
  const allowRules = Array.isArray(doc.permissions?.allow) ? doc.permissions.allow : [];
  for (const [tool, a] of Object.entries(g.allow)) if (a.by === 'settings' && !(a.rules ?? []).some((r) => allowRules.includes(r))) delete g.allow[tool];
  const honoured = [];
  for (const tool of wanted(g, table)) {
    if (ours.has(ruleOf(tool)) || g.lock.includes(tool)) continue;
    const exact = allows.filter((a) => a.tool === claudeName(tool)).map((a) => a.rule);
    if (exact.length) honoured.push({ tool, rules: exact });
  }
  for (const h of honoured) g.allow[h.tool] = { by: 'settings', rules: h.rules };
  const want = wanted(g, table);
  const wantRules = new Map(want.map((t) => [ruleOf(t), t]));
  const add = [...wantRules].filter(([rule]) => !ask.includes(rule) && !ours.has(rule)).map(([rule, tool]) => ({ rule, tool }));
  const remove = recorded.filter((r) => !wantRules.has(r.rule));
  return { add, remove, honoured, blanket: overridden(allowRules, want), want };
}

// The settings text without the given ask rules, every other byte as it was,
// or null when that can't be done exactly.
function dropRules(text, rules) {
  let pos = 0;
  const ws = () => { while (/\s/.test(text[pos] ?? '')) pos++; };
  const string = () => { const m = /"(?:[^"\\]|\\.)*"/y; m.lastIndex = pos; const hit = m.exec(text)[0]; pos += hit.length; return hit; };
  const value = () => {
    const node = { start: pos };
    if (text[pos] === '"') node.string = JSON.parse(string());
    else if (text[pos] === '{' || text[pos] === '[') {
      const object = text[pos] === '{';
      const close = object ? '}' : ']';
      node.parts = [];
      pos++;
      for (ws(); text[pos] !== close; ws()) {
        if (text[pos] === ',') { pos++; continue; }
        const part = { start: pos };
        if (object) { part.key = JSON.parse(string()); ws(); pos++; ws(); }
        part.value = value();
        part.end = pos;
        node.parts.push(part);
      }
      pos++;
    } else while (pos < text.length && !/[\s,\]}]/.test(text[pos])) pos++;
    node.end = pos;
    return node;
  };
  const cuts = [];
  const drop = (path, gone) => {
    const { parts, start, end } = path[path.length - 1].node;
    if (gone.size === parts.length) {
      if (path.length === 1) { cuts.push([start + 1, end - 1]); return; }
      drop(path.slice(0, -1), new Set([path[path.length - 1].at]));
      return;
    }
    const first = parts.findIndex((_, i) => !gone.has(i));
    for (const i of gone) cuts.push(i < first ? [parts[i].start, parts[i + 1].start] : [parts[i - 1].end, parts[i].end]);
  };
  const at = (node, key) => (node?.parts ?? []).findLastIndex((p) => p.key === key);
  try {
    ws();
    const root = value();
    const p = at(root, 'permissions');
    const permissions = root.parts[p].value;
    const a = at(permissions, 'ask');
    const ask = permissions.parts[a].value;
    const gone = new Set();
    for (const rule of rules) { const i = ask.parts.findIndex((x, j) => x.value.string === rule && !gone.has(j)); if (i >= 0) gone.add(i); }
    if (gone.size) drop([{ node: root }, { node: permissions, at: p }, { node: ask, at: a }], gone);
  } catch { return null; }
  let out = text;
  for (const [from, to] of cuts.sort((x, y) => y[0] - x[0])) out = out.slice(0, from) + out.slice(to);
  return out;
}

// The settings file after a plan. Taking rules out leaves every other byte as
// it was; adding some writes the file in the two-space form Claude Code uses.
function claudeText(live, plan) {
  const next = applyClaude(live.doc, plan);
  if (!plan.add.length) {
    const text = dropRules(live.bytes.toString('utf8'), plan.remove.map((r) => r.rule));
    try { if (text !== null && JSON.stringify(JSON.parse(text)) === JSON.stringify(next)) return text; } catch {}
  }
  return JSON.stringify(next, null, 2) + '\n';
}

function applyClaude(doc, plan) {
  const next = structuredClone(doc);
  const ask = [...askOf(next)];
  for (const r of plan.remove) { const i = ask.indexOf(r.rule); if (i >= 0) ask.splice(i, 1); }
  for (const r of plan.add) ask.push(r.rule);
  if (ask.length) (next.permissions ??= {}).ask = ask;
  else if (next.permissions) {
    delete next.permissions.ask;
    if (!Object.keys(next.permissions).length) delete next.permissions;
  }
  return next;
}

// A pending delta left by a run that stopped between recording it and the
// rename, settled from the file: a rule present as written is gskills', an
// absent one was never written, and a rule it meant to clear that is still
// there stays recorded.
function reconcilePending(g, doc) {
  const p = g.pending[CC];
  if (!p) return false;
  const ask = askOf(doc);
  const rules = [...(g.entries[CC]?.rules ?? [])];
  for (const r of p.set ?? []) if (ask.includes(r.rule) && !rules.some((x) => x.rule === r.rule)) rules.push(r);
  const cleared = (p.clear ?? []).filter((r) => !ask.includes(r.rule)).map((r) => r.rule);
  g.entries[CC] = { ...(g.entries[CC] ?? {}), file: p.file, rules: rules.filter((r) => !cleared.includes(r.rule)) };
  delete g.pending[CC];
  return true;
}

// A rule gskills recorded that is no longer in the file was removed by someone
// else: it is "removed, not confirmed", never read as the person's consent.
// A tool in settled is one the person just decided on, so its rule is only
// forgotten.
function noteVanished(g, doc, settled = []) {
  const ask = askOf(doc);
  const rules = g.entries[CC]?.rules ?? [];
  const gone = rules.filter((r) => !ask.includes(r.rule));
  if (!gone.length) return [];
  g.entries[CC].rules = rules.filter((r) => ask.includes(r.rule));
  const marked = gone.filter((r) => !settled.some((t) => ruleOf(t) === r.rule) && (g.mode !== 'auto' || lockedByPerson(g, CC, r)));
  for (const r of marked) if (!g.removed_unconfirmed.some((x) => x.harness === CC && x.tool === r.tool)) g.removed_unconfirmed.push({ harness: CC, tool: r.tool, rule: r.rule });
  return marked;
}

function saveGuard(paths, g) {
  const st = readJson(paths.state);
  writeJson(paths.state, { ...st, guard: g }, 0o600);
}

// Brings each harness's lock in line with the table, the level and the
// person's choices, under the install lock the caller holds. Per harness it
// reads the file and its identity, plans, records the pending delta, checks
// the file again just before an atomic rename (planning again, up to REPLANS
// times, when it changed) and records what it wrote. check plans and writes
// nothing. off plans for an empty lock (uninstall). guard plans from the
// given choices instead of the recorded ones (with check, for --dry-run).
// settled names tools the person just decided on (gskills guard allow, lock
// or reset), whose vanished rules are not marked "removed, not confirmed".
// A broken action table, or one missing from an install that recorded it,
// keeps the rules as they are wherever the lock would be on, and so does an
// installed table whose digest is not the one the receipt recorded. Only
// gskills guard on uses the table, so in the default mode no state of it keeps
// a rule in place. Outside gskills guard on, the rules gskills owns come out
// even for a Claude Code that state.json no longer lists. hooks.beforeCheck and hooks.afterCheck are for tests. A process-local
// lock cannot stop another editor: the new file is written beside the old one
// first, then the old one is checked, read into the copy kept at
// ~/.gskills/guard/claude-settings.displaced.json and renamed over, so an
// edit that lands after the check is kept in that copy, and only one that
// lands in the instant between that last read and the rename is lost.
export function syncGuard(paths, { tableDir, versions = {}, level, check = false, off = false, hooks = {}, guard = null, settled = [], env = process.env } = {}) {
  const state = readJson(paths.state);
  const g = guard ? structuredClone(guard) : guardOf(state);
  let table = loadTable(tableDir);
  let recordedTable = null;
  let receiptUnreadable = false;
  if (path.resolve(tableDir) === path.resolve(paths.app)) { try { recordedTable = readJson(paths.receipt, {})?.guard_table ?? null; } catch { receiptUnreadable = true; } }
  if (receiptUnreadable) table = { error: 'unchecked, because the install receipt ' + paths.receipt + ' cannot be read', file: table.file };
  else if (recordedTable && table.missing) table = { error: 'missing, though this install recorded it', file: table.file };
  else if (recordedTable && table.table && table.digest !== recordedTable) table = { error: 'not the one this install recorded (sha256 ' + table.digest + ', recorded ' + recordedTable + ')', file: table.file };
  const lvl = level ?? state.level ?? 0;
  if (g.mode === 'auto') g.removed_unconfirmed = inEffect(g).removed_unconfirmed;
  const owned = off || g.mode !== 'on' ? [CC, CX].filter((h) => recordedIn(g, h).length || g.pending[h]) : [];
  const harnesses = [...new Set([...Object.keys(state.harnesses ?? {}), ...owned])];
  for (const h of harnesses) g.harness_versions[h] = versions[h] ?? g.harness_versions[h] ?? state.harnesses?.[h]?.version ?? null;
  const before = { table: g.table, guarded: structuredClone(g.guarded), [CC]: g.entries[CC]?.rules ?? [], [CX]: g.entries[CX]?.keys ?? [] };
  const out = { mode: g.mode, level: lvl, table: null, harnesses: {}, failed: [] };
  for (const h of harnesses) {
    const args = { level: lvl, version: g.harness_versions[h], managedOnly: h === CC && managedOnly(paths) };
    const asked = off ? { ...g, mode: 'off' } : g;
    const use = tableFor(asked, table);
    const cov = coverageOf(asked, h, { ...args, table });
    if (h !== CC && h !== CX) { out.harnesses[h] = { ...cov, result: 'unchanged' }; continue; }
    if (use.error && coverageOf(asked, h, { ...args, table: {} }).active) {
      out.harnesses[h] = { ...cov, result: 'refused', reason: 'the action table ' + table.file + ' is ' + table.error + ', so gskills left the ' + (h === CC ? 'ask rules' : 'approval_mode entries') + ' it wrote as they are', file: h === CC ? paths.claudeSettings : paths.codexConfig, guarded: recordedIn(g, h) };
      out.failed.push(h);
      continue;
    }
    const opts = { cov, check, hooks, settled, env };
    out.harnesses[h] = h === CC ? syncClaude(paths, g, cov.active && !off ? use : null, opts) : syncCodex(paths, g, cov.active && !off ? use : null, opts);
    const r = out.harnesses[h];
    if (r.result === 'busy' || r.result === 'refused' || r.code) out.failed.push(h);
  }
  const names = table.table ? tableNames(table) : [];
  const was = before.table?.names ?? [];
  out.table = { from: before.table?.version ?? null, to: table.table?.version ?? null, added: names.filter((n) => !was.includes(n)), removed: was.filter((n) => !names.includes(n)) };
  if (g.mode === 'auto' && !settled.length && !off) {
    out.taken = [CC, CX].flatMap((h) => {
      const r = out.harnesses[h];
      if (r?.result !== 'committed') return [];
      const took = [...(r.remove ?? []), ...(r.swept ?? [])];
      const tools = before[h].filter((e) => !lockedByPerson(g, h, e) && took.includes(h === CC ? e.rule : label(e.server, e.tool))).map((e) => (h === CC ? e.tool : label(e.server, e.tool)));
      return tools.length ? [{ harness: h, file: r.file, tools }] : [];
    });
  }
  const gone = (out.taken ?? []).flatMap((t) => t.tools.map((tool) => ({ harness: t.harness, tool })));
  if (gone.length) g.taken = { at: new Date().toISOString(), tools: gone };
  out.newly = {};
  for (const [h, r] of Object.entries(out.harnesses)) {
    const prior = before.guarded[h] ?? [];
    const now = r.guarded ?? [];
    out.newly[h] = { added: now.filter((n) => !prior.includes(n)), removed: prior.filter((n) => !now.includes(n)) };
    if (!check) g.guarded[h] = now;
  }
  if (!check) {
    g.table = table.table ? { version: table.table.version, refreshed: table.table.refreshed ?? null, digest: table.digest, names } : null;
    saveGuard(paths, g);
  }
  return out;
}

function syncClaude(paths, g, table, { cov, check, hooks, settled }) {
  const file = paths.claudeSettings;
  const tableLike = table ?? { table: { tools: [] } };
  const recorded = () => (g.entries[CC]?.rules ?? []).map((r) => r.tool);
  const moved = [g.entries[CC]?.file, g.pending[CC]?.file].find((f) => f && f !== file);
  if (moved && (recorded().length || g.pending[CC])) return { ...cov, result: 'refused', reason: 'gskills wrote its ask rules in ' + moved + ', but the Claude Code settings file is now ' + file + '; run gskills with the Claude Code folder it used before (CLAUDE_CONFIG_DIR) to change or remove them', file, guarded: recorded() };
  for (let attempt = 0; attempt <= REPLANS; attempt++) {
    const live = readLive(file);
    if (live.refused) {
      const extra = live.digest !== undefined ? { digest: live.digest } : {};
      if (!recorded().length && !g.pending[CC] && !table) return { ...cov, result: 'unchanged', file, guarded: [], ...extra };
      return { ...cov, result: 'refused', reason: live.refused, file, guarded: recorded(), ...extra };
    }
    reconcilePending(g, live.doc);
    const vanished = noteVanished(g, live.doc, settled);
    const lockFor = table ? g : { ...g, lock: [] };
    const plan = planClaude(lockFor, tableLike, live.doc);
    const recordedAfter = [...(g.entries[CC]?.rules ?? []).filter((r) => !plan.remove.some((x) => x.rule === r.rule)), ...plan.add];
    const askNow = askOf(live.doc);
    const guarded = plan.want.filter((t) => recordedAfter.some((r) => r.tool === t) || askNow.includes(ruleOf(t)));
    const report = { ...cov, file, add: plan.add.map((r) => r.rule), remove: plan.remove.map((r) => r.rule), honoured: plan.honoured, blanket: table ? plan.blanket : [], vanished: vanished.map((r) => r.tool), reguard: Object.fromEntries(vanished.map((r) => [r.tool, reguard(r.tool, g, table)])), guarded };
    if (!plan.add.length && !plan.remove.length) {
      if (!check) g.entries[CC] = { ...(g.entries[CC] ?? {}), file, home: paths.claude, rules: g.entries[CC]?.rules ?? [] };
      return { ...report, result: 'unchanged', digest: live.digest };
    }
    if (check) return { ...report, result: 'pending' };
    g.pending[CC] = { file, set: plan.add, clear: plan.remove };
    saveGuard(paths, g);
    const text = claudeText(live, plan);
    const wrote = commitFile(paths, file, live, text, { hooks, attempt, keep: 'claude-settings.displaced.json' });
    if (!wrote) { delete g.pending[CC]; saveGuard(paths, g); continue; }
    g.entries[CC] = { file, home: paths.claude, rules: recordedAfter };
    delete g.pending[CC];
    saveGuard(paths, g);
    const digest = sha256(text);
    return { ...report, result: 'committed', digest, ...(wrote.raced ? { displaced_raced: true } : {}) };
  }
  delete g.pending[CC];
  saveGuard(paths, g);
  return { ...cov, result: 'busy', reason: file + ' kept changing while gskills wrote it (' + (REPLANS + 1) + ' tries)', file, guarded: (g.entries[CC]?.rules ?? []).map((r) => r.tool) };
}

// What gskills recorded as its own in one harness: the tools of its ask rules
// on Claude Code, server/tool labels on Codex.
export const recordedIn = (g, h) => (h === CC ? (g.entries[CC]?.rules ?? []).map((r) => r.tool) : (g.entries[CX]?.keys ?? []).map((k) => label(k.server, k.tool)));

// The tools that should ask on one Codex server: the table's and the extra
// locks, less the ones allowed with gskills guard allow (an allow rule
// honoured on Claude Code is Claude Code's only), plus codex:<server>/<tool>
// locks, less codex:<server>/<tool> allows and entries removed, not confirmed.
function codexWanted(g, table) {
  if (!table) return () => [];
  const bare = [...tableNames(table), ...g.lock].filter((t) => !Object.hasOwn(g.allow, t) || g.allow[t].by === 'settings');
  return (server) => {
    const here = (list) => list.filter((x) => x.server === server).map((x) => x.tool);
    const removed = new Set(g.removed_unconfirmed.filter((r) => r.harness === CX && r.server === server).map((r) => r.tool));
    const allowed = new Set(here(g.codex.allow));
    return [...new Set([...bare, ...here(g.codex.lock)])].filter((t) => !allowed.has(t) && !removed.has(t));
  };
}
const codexTakeover = (g) => (server, tool) => g.lock.includes(tool) || g.codex.lock.some((x) => x.server === server && x.tool === tool);
const sameKey = (a) => (b) => a.server === b.server && a.tool === b.tool;

// A pending Codex delta settled from the file, as on Claude Code.
function reconcileCodexPending(g, model) {
  const p = g.pending[CX];
  if (!p) return;
  const keys = [...(g.entries[CX]?.keys ?? [])];
  for (const e of p.set ?? []) if (present(model, e) && !keys.some(sameKey(e))) keys.push(e);
  const cleared = (p.clear ?? []).filter((e) => !present(model, e));
  g.entries[CX] = { ...(g.entries[CX] ?? {}), file: p.file, keys: keys.filter((k) => !cleared.some(sameKey(k))) };
  delete g.pending[CX];
}

// Recorded Codex entries no longer in the file as written. Under a server the
// file still defines, each is "removed, not confirmed" (unless the person just
// decided on it); under a server that is gone, as after codex mcp remove, it
// is only dropped, and the next sync guards the server again if it comes back.
function noteCodexVanished(g, model, settled) {
  const keys = g.entries[CX]?.keys ?? [];
  const gone = keys.filter((e) => !present(model, e) && model.defined(e.server));
  if (g.entries[CX]) g.entries[CX].keys = keys.filter((e) => present(model, e));
  g.removed_unconfirmed = g.removed_unconfirmed.filter((r) => r.harness !== CX || model.defined(r.server));
  const marked = gone.filter((e) => !settled.includes(e.tool) && !settled.includes(target(e.server, e.tool)) && (g.mode !== 'auto' || lockedByPerson(g, CX, e)));
  for (const e of marked) if (!g.removed_unconfirmed.some((x) => x.harness === CX && sameKey(x)(e))) g.removed_unconfirmed.push({ harness: CX, server: e.server, tool: e.tool });
  return marked;
}

// Codex's side of one sync. Per try it reads config.toml, settles a pending
// record, takes out gskills' own tables left under a server the file no
// longer defines (refusing, and naming the lines, when any other table is
// left there), plans, and checks the edited text twice before the rename: as
// TOML it must equal the old text outside gskills' own keys, and Codex itself
// must load it. A server whose lines Codex refuses is left as it was and the
// others are written; when Codex can't answer, nothing is added.
// A sync with nothing guarded, or any skipped/refused server, exception or
// unguarded Codex surrounding, is partly guarded rather than full asks_first.
const hasCodexGaps = (r, recordedGuard, table, afterText, afterKeys) => {
  const g = inEffect(recordedGuard);
  if (!r.guarded.length || r.gaps?.length || r.refused_servers?.length || r.code || r.vanished?.length) return true;
  const afterModel = readModel(afterText);
  if (afterModel.error) return true;
  const afterPlan = planCodex(afterModel, { entries: afterKeys, wanted: codexWanted(g, table), takeover: codexTakeover(g) });
  if (afterPlan.honoured.some((h) => h.value !== 'prompt') || afterPlan.gaps.length || afterPlan.add.length) return true;
  if (g.removed_unconfirmed.some((x) => x.harness === CX && afterModel.defined(x.server))) return true;
  if (Object.values(g.allow).some((a) => a.by === 'command') || g.codex.allow.length) return true;
  const names = [...new Set([...(table ? tableNames(table) : []), ...g.lock, ...g.codex.lock.map((l) => l.tool)])];
  return codexSurroundings(afterText, names).length > 0;
};
const guardedState = (r, g, table, afterText, afterKeys) => (
  r.state === 'asks_first' && hasCodexGaps(r, g, table, afterText, afterKeys) ? { ...r, state: 'partly' } : r
);

function syncCodex(paths, g, table, { cov, check, hooks, settled, env }) {
  const file = paths.codexConfig;
  const recorded = () => g.entries[CX]?.keys ?? [];
  const fail = (code, reason, extra = {}) => ({ ...cov, state: cov.state === 'asks_first' ? 'partly' : cov.state, result: 'refused', code, reason, file, guarded: recordedIn(g, CX), ...extra });
  const moved = [g.entries[CX]?.file, g.pending[CX]?.file].find((f) => f && f !== file);
  if (moved && (recorded().length || g.pending[CX])) return fail(null, 'gskills wrote its approval_mode entries in ' + moved + ', but the Codex config file is now ' + file + '; run gskills with the Codex folder it used before (CODEX_HOME) to change or remove them');
  const wanted = codexWanted(g, table);
  const takeover = codexTakeover(g);
  for (let attempt = 0; attempt <= REPLANS; attempt++) {
    const live = readText(file);
    const quiet = !recorded().length && !g.pending[CX] && !table;
    if (quiet) return { ...cov, result: 'unchanged', file, guarded: [], ...(live.refused ? {} : { digest: live.digest }) };
    if (live.refused) return fail(null, live.refused);
    const model = readModel(live.text);
    if (model.error) return fail('GSKILLS_GUARD_CONFIG_UNREADABLE', 'gskills cannot read ' + where(file, model.error) + ' as TOML, so it wrote nothing there', { digest: live.digest });
    reconcileCodexPending(g, model);
    const orphan = orphans(model, recorded());
    if (orphan.left.length) return fail('GSKILLS_GUARD_ORPHAN', 'Codex will not start with ' + file + ': it has tool tables under a server it no longer defines (' + orphan.left.map((o) => label(o.server, o.tool) + ' at line' + (o.lines.length > 1 ? 's ' : ' ') + o.lines.join(', ')).join('; ') + '), and gskills did not write them as they are', { orphans: orphan.left, digest: live.digest });
    const vanished = noteCodexVanished(g, model, settled);
    const swept = orphan.clean.map((o) => o.entry);
    const plan = planCodex(model, { entries: recorded().filter((e) => !swept.includes(e)), wanted, takeover });
    for (const o of orphan.clean) for (const l of o.lines) plan.ops.push({ del: l });
    const lbl = (e) => label(e.server, e.tool);
    const report = { ...cov, file, add: plan.add.map(lbl), remove: plan.remove.map(lbl), honoured: plan.honoured, blanket: plan.overrides.map((o) => o.server + ' (default_tools_approval_mode = "' + o.mode + '")'), gaps: plan.gaps, vanished: vanished.map(lbl), reguard: Object.fromEntries(vanished.map((e) => [lbl(e), 'gskills guard ' + (g.mode === 'auto' ? 'lock ' : 'reset ') + target(e.server, e.tool)])), swept: swept.map(lbl) };
    const guardedBy = (adds) => [...plan.keep, ...adds].map(lbl).concat(plan.honoured.filter((h) => h.value === 'prompt').map(lbl));
    if (!plan.ops.length) {
      if (!check) g.entries[CX] = { ...(g.entries[CX] ?? {}), file, home: paths.codex, keys: recorded() };
      return guardedState({ ...report, result: 'unchanged', guarded: guardedBy([]), digest: live.digest }, g, table, live.text, recorded());
    }
    if (check) {
      const afterKeys = [...recorded().filter((e) => !plan.remove.includes(e) && !swept.includes(e)), ...plan.add];
      return guardedState({ ...report, result: 'pending', guarded: guardedBy(plan.add) }, g, table, applyOps(live.text, plan.ops), afterKeys);
    }
    const servers = new Set(plan.add.map((e) => e.server));
    const candidate = () => applyOps(live.text, plan.ops.filter((op) => !op.server || servers.has(op.server)));
    const differs = sameOutside(live.text, candidate(), { add: plan.add, remove: plan.remove, orphaned: swept });
    if (differs) return fail('GSKILLS_GUARD_CODEX_REFUSED', differs + ' in ' + file + ', so gskills wrote nothing there', { digest: live.digest });
    const refusedBy = [];
    let unavailable = null;
    if (servers.size) {
      const check1 = (text) => (hooks.codexLoads ?? codexLoads)(text, { env, bin: which('codex', env) });
      let v = check1(candidate());
      if (v.config) {
        const before = check1(live.text);
        if (before.config) return fail('GSKILLS_GUARD_CONFIG_UNREADABLE', 'Codex does not load ' + where(file, before.config) + ' even before gskills\' change, so gskills wrote nothing there; Codex may still start, but gskills cannot check its own lines', { config: before.config, digest: live.digest });
        v = before.unavailable ? before : null;
        for (const s of [...servers]) {
          if (v) break;
          const one = check1(applyOps(live.text, plan.ops.filter((op) => !op.server || op.server === s)));
          if (one.unavailable) v = one;
          else if (one.config) { servers.delete(s); refusedBy.push({ server: s, ...one.config }); }
        }
        if (!v) {
          v = servers.size ? check1(candidate()) : { ok: true };
          if (v.config) { for (const s of servers) refusedBy.push({ server: s, ...v.config }); servers.clear(); }
        }
      }
      if (v.unavailable) { unavailable = v.unavailable; servers.clear(); }
    }
    const adds = plan.add.filter((e) => servers.has(e.server));
    const text = candidate();
    const partial = unavailable
      ? { code: 'GSKILLS_GUARD_CODEX_UNAVAILABLE', reason: 'Codex (' + (unavailable.codex ?? 'codex') + ') could not check the change: ' + unavailable.kind + ', after ' + unavailable.elapsed_ms + ' ms; gskills added nothing to ' + file, unavailable: { ...unavailable, version: g.harness_versions[CX] ?? null } }
      : refusedBy.length ? { code: 'GSKILLS_GUARD_CODEX_REFUSED', reason: 'Codex refused the entries for ' + refusedBy.map((x) => x.server + (x.kind ? ' (' + x.kind + (x.key ? ' in ' + x.key : '') + ')' : '')).join(', ') + ', so gskills left ' + (refusedBy.length === 1 ? 'that server' : 'those servers') + ' as ' + (refusedBy.length === 1 ? 'it was' : 'they were') + ' in ' + file, refused_servers: refusedBy.map((x) => x.server), refused_lines: plan.add.filter((e) => refusedBy.some((x) => x.server === e.server)).flatMap((e) => [e.header ?? '[mcp_servers.' + quoteKey(e.server) + '.tools.' + quoteKey(e.tool) + ']', e.line]) } : {};
    const added = adds.map(lbl);
    if (text === live.text) return guardedState({ ...report, ...partial, add: added, result: 'refused', guarded: guardedBy([]), digest: live.digest }, g, table, live.text, recorded());
    g.pending[CX] = { file, set: adds, clear: [...plan.remove, ...swept] };
    saveGuard(paths, g);
    const wrote = commitFile(paths, file, live, text, { hooks, attempt, keep: 'codex-config.displaced.toml' });
    if (!wrote) { delete g.pending[CX]; saveGuard(paths, g); continue; }
    g.entries[CX] = { file, home: paths.codex, keys: [...recorded().filter((e) => !plan.remove.includes(e) && !swept.includes(e)), ...adds] };
    delete g.pending[CX];
    saveGuard(paths, g);
    const digest = sha256(text);
    return guardedState({ ...report, ...partial, add: added, result: 'committed', guarded: guardedBy(adds), digest, ...(wrote.raced ? { displaced_raced: true } : {}) }, g, table, text, g.entries[CX].keys);
  }
  delete g.pending[CX];
  saveGuard(paths, g);
  return { ...cov, state: cov.state === 'asks_first' ? 'partly' : cov.state, result: 'busy', reason: file + ' kept changing while gskills wrote it (' + (REPLANS + 1) + ' tries)', file, guarded: recordedIn(g, CX) };
}

// The busy and partial errors a sync's failures turn into.
export function guardError(out, { partial = false, applied = '' } = {}) {
  const failed = out.failed.map((h) => [h, out.harnesses[h]]);
  const busy = failed.find(([, r]) => r.result === 'busy');
  const what = failed.map(([h, r]) => h + ': ' + r.reason).join('; ');
  if (partial) return new GskillsError('GSKILLS_GUARD_PARTIAL', applied + ' The guard was not fully written: ' + what + '.', { fix: 'gskills guard sync', recovery: applied + ' Only the guard is unfinished; gskills guard sync retries it, and gskills guard sync --check shows what it would change.', context: { harnesses: Object.fromEntries(failed.map(([h, r]) => [h, r.code ?? r.result])) } });
  if (busy) return new GskillsError('GSKILLS_GUARD_BUSY', what + '. Nothing was written.', { fix: 'gskills guard sync', context: { file: busy[1].file } });
  const coded = failed.find(([, r]) => r.code)?.[1];
  if (coded) {
    const fix = {
      GSKILLS_GUARD_CODEX_REFUSED: 'Add the lines below to ' + coded.file + ' by hand, or stop one asking with: gskills guard allow codex:<server>/<tool>',
      GSKILLS_GUARD_CODEX_UNAVAILABLE: 'gskills guard sync   (once codex features list runs)',
      GSKILLS_GUARD_CONFIG_UNREADABLE: 'Fix ' + coded.file + ' at the line named (Codex may still load it), then run gskills guard sync',
      GSKILLS_GUARD_ORPHAN: 'Delete the lines named in ' + coded.file + ', or put back the server they belong to, then run gskills guard sync',
    }[coded.code];
    const recovery = coded.code === 'GSKILLS_GUARD_CODEX_REFUSED' && coded.refused_lines?.length ? 'The other servers were written. The lines Codex refused, to add by hand:\n  ' + coded.refused_lines.join('\n  ') : undefined;
    return new GskillsError(coded.code, what + '.', { fix, recovery, context: { file: coded.file, ...(coded.unavailable ? { codex: coded.unavailable.codex, error: coded.unavailable.kind, elapsed_ms: coded.unavailable.elapsed_ms, version: coded.unavailable.version } : {}) } });
  }
  return new GskillsError('GSKILLS_GUARD_PARTIAL', 'The guard was not written: ' + what + '.', { exit: 1, fix: 'Fix the file named above, then run gskills guard sync', recovery: 'Nothing was written to that file; other harnesses were synced.' });
}

// The local allow rules Claude Code's "Yes, and don't ask again" writes into a
// project's .claude/settings.local.json, for a guarded tool.
export function localAllows(dir, names) {
  const file = path.join(dir, '.claude', 'settings.local.json');
  let doc;
  try { doc = readJson(file); } catch { return []; }
  const spell = new Map(names.map((n) => [claudeName(n), n]));
  return (Array.isArray(doc?.permissions?.allow) ? doc.permissions.allow : []).flatMap((rule) => {
    const a = parseAllow(rule);
    return a?.tool && spell.has(a.tool) ? [{ file, rule, tool: spell.get(a.tool) }] : [];
  });
}

// What gskills status, gskills guard and doctor show for each harness. Reads only.
export function guardStatus(paths, state, { tableDir, cwd = process.cwd() } = {}) {
  const g = inEffect(guardOf(state));
  const installed = loadTable(tableDir);
  const table = tableFor(g, installed);
  const level = state.level ?? 0;
  const names = oneEach([...(table.table ? tableNames(table) : []), ...g.lock]);
  const out = { mode: g.mode, table_version: installed.table?.version ?? null, table_refreshed: installed.table?.refreshed ?? null, harnesses: {} };
  for (const h of Object.keys(state.harnesses ?? {})) {
    const running = g.harness_versions[h] ?? state.harnesses[h]?.version ?? null;
    const cov = coverageOf(g, h, { level, table, version: running, managedOnly: h === CC && managedOnly(paths) });
    const base = { state: cov.state, reason: cov.reason, configured: [], effective: 'unverified', unverified: [], gaps: [], overrides: [], honoured: [], allowed: [], removed_unconfirmed: [], local_allows: [], version_tested: TESTED[h] ?? null, version_running: running };
    if (h === CX) { out.harnesses[h] = codexStatus(paths, g, table, base, cov, names); continue; }
    if (h !== CC) {
      out.harnesses[h] = base;
      continue;
    }
    base.unverified = [...LAUNCH_GAPS];
    if (!cov.active) { out.harnesses[h] = base; continue; }
    const live = readLive(paths.claudeSettings);
    if (live.refused) { out.harnesses[h] = { ...base, state: 'reminder_only', reason: live.refused }; continue; }
    const ask = askOf(live.doc);
    const recorded = g.entries[CC]?.rules ?? [];
    const missing = recorded.filter((r) => !ask.includes(r.rule)).map((r) => r.tool);
    base.configured = names.filter((t) => !Object.hasOwn(g.allow, t) && ask.includes(ruleOf(t))).map(ruleOf);
    base.removed_unconfirmed = [...new Set([...g.removed_unconfirmed.filter((r) => r.harness === CC).map((r) => r.tool), ...missing])];
    base.allowed = Object.entries(g.allow).map(([tool, a]) => ({ tool, by: a.by, rules: a.rules ?? [] }));
    base.honoured = base.allowed.filter((a) => a.by === 'settings');
    base.overrides = overridden(Array.isArray(live.doc.permissions?.allow) ? live.doc.permissions.allow : [], names.filter((t) => !Object.hasOwn(g.allow, t)));
    base.local_allows = localAllows(cwd, names);
    for (const t of base.removed_unconfirmed) base.gaps.push({ reason: 'removed, not confirmed', tool: t });
    for (const a of base.allowed) base.gaps.push({ reason: a.by === 'settings' ? 'your own allow rule' : 'allowed by you', tool: a.tool });
    const unset = names.filter((t) => !Object.hasOwn(g.allow, t) && !base.removed_unconfirmed.includes(t) && !ask.includes(ruleOf(t)));
    for (const t of unset) base.gaps.push({ reason: 'not written yet; gskills guard sync writes it', tool: t });
    base.proxies = (table.table?.proxies ?? []).map((p) => p.tool);
    base.state = base.gaps.length ? 'partly' : 'asks_first';
    if (minorMoved(TESTED[CC], running)) base.version_note = 'tested on ' + TESTED[CC] + ', running ' + cleanVersion(running);
    out.harnesses[h] = base;
  }
  return out;
}

// Codex's part of the status: the entries in config.toml, the servers and
// tools that don't ask and why, and what else Codex loads that gskills can see
// but doesn't guard. A server inventory gskills can't read or that is empty is
// never reported as guarded.
function codexStatus(paths, g, table, base, cov, names) {
  base.unverified = [...CODEX_LAUNCH_GAPS, 'ChatGPT apps'];
  if (!cov.active) return base;
  const file = paths.codexConfig;
  const live = readText(file);
  if (live.refused) return { ...base, state: 'reminder_only', reason: live.refused };
  const model = readModel(live.text);
  if (model.error) return { ...base, state: 'reminder_only', reason: 'GSKILLS_GUARD_CONFIG_UNREADABLE at ' + where(file, model.error) };
  const keys = g.entries[CX]?.keys ?? [];
  const plan = planCodex(model, { entries: keys, wanted: codexWanted(g, table), takeover: codexTakeover(g) });
  const lbl = (e) => label(e.server, e.tool);
  base.configured = [...keys.filter((e) => present(model, e) && model.defined(e.server)).map(lbl), ...plan.honoured.filter((x) => x.value === 'prompt').map(lbl)];
  base.servers = [...new Set(base.configured.map((l) => l.slice(0, l.lastIndexOf('/'))))];
  base.removed_unconfirmed = [...g.removed_unconfirmed.filter((r) => r.harness === CX && model.defined(r.server)).map(lbl), ...keys.filter((e) => !present(model, e) && model.defined(e.server)).map(lbl)].filter((x, i, a) => a.indexOf(x) === i);
  base.allowed = [...Object.entries(g.allow).filter(([, a]) => a.by === 'command').map(([tool]) => ({ tool, by: 'command', rules: [] })), ...g.codex.allow.map((x) => ({ tool: target(x.server, x.tool), by: 'command', rules: [] }))];
  base.honoured = plan.honoured.filter((x) => x.value !== 'prompt').map((x) => ({ tool: target(x.server, x.tool), value: x.value }));
  base.overrides = plan.overrides.map((o) => o.server + ' (default_tools_approval_mode = "' + o.mode + '")');
  const gap = (reason, tool) => base.gaps.push(tool ? { reason, tool } : { reason });
  for (const t of base.removed_unconfirmed) gap('removed, not confirmed', 'codex:' + t);
  for (const a of base.allowed) gap('allowed by you', a.tool.startsWith('codex:') ? a.tool : a.tool + ' (every server)');
  for (const x of base.honoured) gap(MODE_WORDS.test(x.value) ? 'your setting: ' + x.value + '; gskills guard lock ' + x.tool + ' guards it' : 'your setting: ' + x.value + '; fix or remove this approval_mode line in ' + file + ' by hand, then run gskills guard sync', x.tool);
  for (const x of plan.gaps) gap(x.reason, x.tool ? target(x.server, x.tool) : 'server ' + x.server);
  for (const e of plan.add) gap('not written yet; gskills guard sync writes it', target(e.server, e.tool));
  const orphan = orphans(model, keys);
  for (const o of [...orphan.left, ...orphan.clean.map((c) => ({ ...c.entry, lines: c.lines.map((l) => l + 1) }))]) gap('Codex will not start: this tool table is under a server ' + file + ' no longer defines, at line' + (o.lines.length > 1 ? 's ' : ' ') + o.lines.join(', ') + '; gskills guard sync', target(o.server, o.tool));
  const defined = [...model.servers.values()].filter((s) => model.defined(s.id));
  if (!defined.length && !model.inline.size) gap('no MCP servers in ' + file + ', so nothing is guarded yet; gskills guard sync guards a server once you add one');
  for (const x of codexSurroundings(live.text, [...new Set([...(table.table ? tableNames(table) : []), ...g.lock, ...g.codex.lock.map((l) => l.tool)])])) gap(x.reason);
  base.state = base.gaps.length ? 'partly' : 'asks_first';
  if (minorMoved(TESTED[CX], base.version_running)) base.version_note = 'tested on ' + TESTED[CX] + ', running ' + cleanVersion(base.version_running);
  return base;
}

const MODE_WORDS = /^(auto|prompt|writes|approve)$/;
export const STATE_WORDS = { asks_first: 'asks first', partly: 'partly', reminder_only: 'reminder only', off: 'off', not_applied: 'not applied' };

// One line per harness for gskills status and the install summary.
export function guardLine(h, s) {
  const words = STATE_WORDS[s.state];
  if ((s.state === 'asks_first' || s.state === 'partly') && h === CX) {
    const n = s.configured.length;
    const m = (s.servers ?? [...new Set(s.configured.map((l) => l.slice(0, l.lastIndexOf('/'))))]).length;
    return 'guard ' + words + ' (' + n + ' entr' + (n === 1 ? 'y' : 'ies') + ' on ' + m + ' server' + (m === 1 ? '' : 's') + (s.gaps.length ? '; ' + s.gaps.map((x) => (x.tool ? x.tool + ': ' : '') + x.reason).join(', ') : '') + ')' + (s.version_note ? ', ' + s.version_note : '');
  }
  if (s.state === 'asks_first' || s.state === 'partly') {
    const n = s.configured.length;
    return 'guard ' + words + ' (' + n + ' rule name' + (n === 1 ? '' : 's') + ' on any server' + (s.gaps.length ? '; ' + s.gaps.map((x) => x.tool + ': ' + x.reason).join(', ') : '') + ')' + (s.version_note ? ', ' + s.version_note : '');
  }
  if (h === 'openclaw') return 'guard reminder only (gskills locks no tools on OpenClaw)';
  if (s.state === 'not_applied') return 'guard: not applied (' + (s.reason ?? 'Level 0, no hooks') + ')';
  return 'guard ' + words + (s.reason ? ' (' + s.reason + ')' : '');
}

// The fix line for an allow Claude Code's "Yes, and don't ask again" wrote.
export const localAllowLine = (a) => a.rule + ' in ' + a.file + ' does not stop ' + a.tool + ' asking; to stop it asking on every server, run: gskills guard allow ' + a.tool;

// The "newly guarded" block an install, upgrade or level change prints when
// the guarded set grows or shrinks, and one line when a sync took out what an
// earlier release locked.
export const newlyLines = (out) => [...takenLine(out), ...claudeNewly(out), ...codexNewly(out)];

const takenIn = (out, h) => (out.taken ?? []).find((t) => t.harness === h)?.tools ?? [];
const dropped = (out, h) => out.newly[h].removed.filter((t) => !takenIn(out, h).includes(t));

function takenLine(out) {
  if (!out.taken?.length) return [];
  const what = ({ harness, tools: { length: n }, ...t }) => n + (harness === CX ? ' approval_mode entr' + (n === 1 ? 'y' : 'ies') : ' ask rule' + (n === 1 ? '' : 's')) + ' from ' + t.file;
  return ['gskills no longer makes your tools ask first. It took out the ' + out.taken.map(what).join(' and the ') + ' that it had added; everything else there is as it was.'];
}

function codexNewly(out) {
  const lines = [];
  const r = out.harnesses[CX];
  const n = out.newly?.[CX];
  if (!r || !n) return lines;
  const entries = (k) => k + ' entr' + (k === 1 ? 'y' : 'ies');
  if (n.added.length) {
    lines.push('Newly guarded in Codex: these tools now ask you before they run (' + entries(n.added.length) + ' in ' + r.file + '): ' + n.added.join(', ') + '.');
    for (const b of r.blanket ?? []) lines.push('  They ask even though you approved every tool of ' + b + '.');
    lines.push('  Codex no longer offers "Always allow" for them. With nobody there to answer, as in codex exec, these calls are refused and the run carries on.');
    lines.push('  Not guarded in Codex: ChatGPT apps, servers from plugins or a project\'s .codex/config.toml, and sessions started with --dangerously-bypass-approvals-and-sandbox or Codex\'s auto-review. gskills guard lists them.');
    lines.push('  gskills guard allow codex:<server>/<tool> turns one back on one server; gskills guard allow <tool> on every server and harness; gskills guard off turns the guard off.');
  }
  for (const h of r.honoured ?? []) if (h.value !== 'prompt') lines.push(MODE_WORDS.test(h.value) ? 'Left alone in Codex: ' + target(h.server, h.tool) + ', because you set its approval_mode to "' + h.value + '" yourself. gskills guard lock ' + target(h.server, h.tool) + ' guards it.' : 'Left alone in Codex: ' + target(h.server, h.tool) + ', because its approval_mode is ' + h.value + '. Fix or remove that line in ' + r.file + ' by hand, then run gskills guard sync.');
  for (const x of r.gaps ?? []) lines.push('Not guarded in Codex: ' + (x.tool ? target(x.server, x.tool) : 'server ' + x.server) + ', because ' + x.reason + '.');
  if (dropped(out, CX).length) lines.push('No longer guarded in Codex: ' + dropped(out, CX).join(', ') + '.');
  for (const t of r.vanished ?? []) lines.push('Removed, not confirmed: the approval_mode entry for ' + t + ' was taken out of ' + r.file + ' by something other than gskills. gskills guard allow codex:' + t + ' confirms that; ' + (r.reguard?.[t] ?? 'gskills guard reset codex:' + t) + ' guards it again.');
  for (const t of (r.swept ?? []).filter((x) => !takenIn(out, CX).includes(x))) lines.push('Took out gskills\' entry for ' + t + ' from ' + r.file + ': its server is no longer defined there, and Codex would not start with it.');
  return lines;
}

function claudeNewly(out) {
  const lines = [];
  const r = out.harnesses[CC];
  const n = out.newly?.[CC];
  if (!r || !n) return lines;
  if (n.added.length) {
    lines.push('Newly guarded in Claude Code: these tools now ask you before they run, on any server (' + n.added.length + '): ' + n.added.join(', ') + '.');
    for (const rule of r.blanket ?? []) lines.push(wholeServer(rule) ? '  They ask even though you allowed every tool of a server (' + rule + ').' : '  They ask even though your wildcard allow ' + rule + ' covers them.');
    for (const h of r.honoured ?? []) lines.push('  Left alone: ' + h.tool + ', because you allowed it yourself (' + h.rules.join(', ') + '); that covers it on every server. gskills guard lock ' + h.tool + ' guards it.');
    lines.push('  With nobody there to answer, as in claude -p, these calls are refused and the run carries on: it exits 0 and lists them in permission_denials.');
    lines.push('  gskills guard lists them; gskills guard allow <tool> turns one back, on every server; gskills guard off turns the guard off.');
  }
  if (dropped(out, CC).length) lines.push('No longer guarded in Claude Code: ' + dropped(out, CC).join(', ') + '.');
  for (const t of r.vanished ?? []) lines.push('Removed, not confirmed: the ask rule for ' + t + ' was taken out of ' + r.file + ' by something other than gskills. gskills guard allow ' + t + ' confirms that; ' + (r.reguard?.[t] ?? 'gskills guard reset ' + t) + ' guards it again.');
  return lines;
}
