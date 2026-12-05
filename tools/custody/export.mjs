// The only way anything leaves custody. A staged folder in the outbox is
// checked file by file against an allow-list of (path pattern, shape) pairs,
// then scanned in memory against every live sealed set. One refusal stops the
// whole export and nothing is copied. Refusals are codes; a refused file is
// named by its index unless its path matches the allow-list.
import { constants } from 'node:buffer';
import fs from 'node:fs';
import path from 'node:path';
import { decryptToPipe } from './age.mjs';
import { CANARY_ASK, caseText, FIXTURE_PATH, fromTask, SPAN_WORDS, spans, undoTopUp } from './author.mjs';
import { loadSalt } from './digest.mjs';
import { actorOf, append, checkPublished, GENESIS, ID, parseLines, readLog, requireCleanLog, validateLine, verifyLines, withCustodyLock } from './log.mjs';
import { again, args, canonical, cli, custodyRoot, emit, ensureDir, fail, inside, isMain, layout, ramBase, randomId, requirePrivate, sha256, writeCustodyFile } from './paths.mjs';
import { checkSealed } from './run.mjs';
import { validateVerdict } from './verdict.mjs';

export const MAX_FILE = 8 * 1024 * 1024;
const NAME = '[a-z0-9][a-z0-9-]{0,63}';
const SET = 's_[0-9a-f]{16}';

const text = (max) => (v) => typeof v === 'string' && v.length > 0 && v.length <= max;
const exact = (obj, keys) => obj && typeof obj === 'object' && !Array.isArray(obj) && Object.keys(obj).length === keys.length && Object.keys(obj).every((k) => keys.includes(k));

function devJob(v, m) {
  if (!exact(v, ['version', 'id', 'skill', 'task', 'ext', 'fixtures', 'covers'])) return false;
  if (v.version !== 2 || v.id !== m[3] || v.skill !== m[1] || v.task?.id !== v.id || !fromTask(v)) return false;
  return Array.isArray(v.covers) && v.covers.length <= 50 && v.covers.every((c) => exact(c, ['file', 'text_sha256']) && typeof c.file === 'string' && FIXTURE_PATH.test(c.file) && ID.hex64.test(c.text_sha256));
}

const KEYS = ['version', 'skill', 'set_id', 'count', 'case_ids', 'digest', 'created'];

function scriptInput(s, count) {
  return exact(s, ['share', 'scored', 'fed', 'declaration_sha256']) && typeof s.share === 'number' && s.share > 0 && s.share <= 1 && Number.isSafeInteger(s.scored) && s.scored > 0 && s.scored <= count && Number.isSafeInteger(s.fed) && s.fed >= Math.ceil(s.share * s.scored) && s.fed <= s.scored && ID.hex64.test(s.declaration_sha256);
}

function manifest(v, m) {
  if (!exact(v, KEYS) && !(exact(v, [...KEYS, 'script_input']) && scriptInput(v.script_input, v.count))) return false;
  return v.version === 1 && v.skill === m[1] && v.set_id === m[2] && Array.isArray(v.case_ids) && v.case_ids.length === v.count && v.case_ids.every((c) => ID.case.test(c)) && ID.keyed.test(v.digest) && /^\d{4}-\d\d-\d\d$/.test(v.created);
}

// A counted verdict leaves only with the VERDICT line that logged its
// decision, so a verdict staged by a run that died before that line stays in.
function verdict(v, m, { decisions }) {
  try {
    validateVerdict(v);
  } catch {
    return false;
  }
  return v.request_id === m[1] && (v.dry_run || decisions.has(v.set_id + ' ' + v.request_id + ' ' + v.verdict));
}

function logExport(raw) {
  try {
    const lines = parseLines(raw);
    lines.forEach(validateLine);
    verifyLines(lines);
    return true;
  } catch {
    return false;
  }
}

function head(v) {
  return exact(v, ['version', 'seq', 'head']) && v.version === 1 && Number.isSafeInteger(v.seq) && ID.hex64.test(v.head);
}

function logPair(outbox) {
  let lines;
  let h;
  try {
    lines = parseLines(fs.readFileSync(path.join(outbox, 'log', 'log-export.jsonl'), 'utf8'));
    h = JSON.parse(fs.readFileSync(path.join(outbox, 'log', 'head.json'), 'utf8'));
  } catch {
    fail('LOG_PAIR');
  }
  if (!head(h) || h.seq !== lines.length || h.head !== (lines.at(-1)?.hash ?? GENESIS)) fail('LOG_PAIR');
}

export const ALLOW = [
  { re: new RegExp('^(' + NAME + ')/(' + SET + ')/sealed\\.manifest\\.json$'), json: manifest, cases: true, set: true },
  { re: new RegExp('^(' + NAME + ')/(' + SET + ')/dev/(d_[0-9a-f]{16})\\.json$'), json: devJob, set: true },
  { re: /^verdicts\/([a-z0-9][a-z0-9-]{2,63})\.json$/, json: verdict },
  { re: /^log\/log-export\.jsonl$/, raw: logExport, cases: true },
  { re: /^log\/head\.json$/, json: head },
];

// What a sealed body looks like from outside: every 8-word span, the plain
// sha256 of every sealed input, and the opaque case ids. Sets that are lost,
// or spent because their key leaked, are left out: their key is gone, and
// they decide nothing again.
export function sealedIndex(root, env = process.env) {
  const actor = actorOf(env);
  const index = { spans: new Map(), digests: new Set(), cases: new Set() };
  const lines = readLog(root);
  const lost = new Set(lines.filter((l) => l.kind === 'LOST' || (l.kind === 'SPENT' && l.reason === 'key-leak')).map((l) => l.set));
  for (const seal of lines.filter((l) => l.kind === 'SEAL' && !lost.has(l.set))) {
    const file = path.join(layout(root).sets, seal.skill, seal.set + '.set.age');
    const ram = randomId('pipe:');
    append(root, { kind: 'OPEN', purpose: 'leak-scan', set: seal.set, ram }, actor);
    try {
      const bytes = decryptToPipe(file, root, env);
      index.digests.add(sha256(bytes));
      let bundle;
      try {
        bundle = JSON.parse(bytes.toString('utf8'));
      } catch {
        fail('SET_UNREADABLE');
      }
      if (bundle.version !== 2) fail('SET_VERSION');
      addCases(index, bundle.cases ?? []);
    } finally {
      append(root, { kind: 'CLOSE', purpose: 'leak-scan', set: seal.set, ram, gone: true }, actor);
    }
  }
  return index;
}

// Adds sealed cases to an index as sealedIndex reads them from a set.
export function addCases(index, cases) {
  for (const c of cases) {
    index.cases.add(c.id);
    index.digests.add(sha256(canonical(c.task)));
    index.digests.add(sha256(canonical(c)));
    const walk = (v) => (typeof v === 'string' ? index.digests.add(sha256(v)) : v && typeof v === 'object' ? Object.values(v).forEach(walk) : null);
    walk({ task: c.task, ext: c.ext, fixtures: c.fixtures });
    for (const b of Object.values(c.fixtures ?? {})) walk(Buffer.from(b, 'base64').toString('utf8'));
    for (const s of spans(caseText(c))) index.spans.set(s, [...(index.spans.get(s) ?? []), c.id]);
  }
}

export const keyStrings = (salt) => [salt.toString('hex'), salt.toString('base64'), salt.toString('base64url')];

// JSON and JSONL hide line breaks and other characters behind escapes, so a
// sealed span that crosses a line would not match the raw text. Spans are
// taken from the raw text and from up to three rounds of unescaping, which
// covers JSON strings nested inside JSON lines.
function unescaped(t) {
  const out = [t];
  let cur = t;
  for (let round = 0; round < 3 && cur.includes('\\'); round++) {
    cur = cur
      .replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
      .replace(/\\[nrtbf]/g, ' ')
      .replace(/\\(["\\/])/g, '$1');
    out.push(cur);
  }
  return out;
}

export function textSpans(t) {
  return new Set(unescaped(t).flatMap((s) => [...spans(s)]));
}

// An age secret key or plugin identity, with its encoded body. The bare
// prefix, as a document naming it has, is not a key.
const KEY_TEXT = /AGE-(?:SECRET-KEY-(?:[0-9A-Z]{1,16}-)?|PLUGIN-[0-9A-Z-]{1,64}-)1[02-9AC-HJ-NP-Z]{20,}/i;

// Returns the first refusal code for one file's bytes, or null.
export function scan(bytes, { index, salt, keys, allowCases }) {
  const t = bytes.toString('utf8');
  if (t.includes('age-encryption.org/')) return 'AGE_HEADER';
  if (KEY_TEXT.test(t) || bytes.includes(salt) || keys.some((k) => t.includes(k))) return 'KEY_MATERIAL';
  for (const m of t.matchAll(/[0-9a-fA-F]{64}/g)) if (index.digests.has(m[0].toLowerCase())) return 'PLAIN_DIGEST';
  for (const s of textSpans(t)) if (index.spans.has(s)) return 'SEALED_SPAN';
  if (!allowCases) for (const m of t.matchAll(/c_[0-9a-f]{16}/g)) if (index.cases.has(m[0])) return 'PER_CASE';
  return null;
}

// A dev job's fixtures are base64, which the scan of the raw file can't read,
// so each decoded fixture is scanned too.
export function fixtureScan(bytes, ctx) {
  let v;
  try {
    v = JSON.parse(bytes.toString('utf8'));
  } catch {
    return null;
  }
  const fixtures = v && typeof v.fixtures === 'object' && !Array.isArray(v.fixtures) ? Object.values(v.fixtures) : [];
  for (const b of fixtures) {
    const code = scan(Buffer.from(String(b), 'base64'), { ...ctx, allowCases: false });
    if (code) return code;
  }
  return null;
}

function listFiles(dir) {
  const out = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out.push({ abs: p, file: e.isFile() });
    }
  };
  walk(dir);
  return out;
}

// Every part of the path below the destination must be a real folder, and
// the file itself a real file or absent: a link planted there could point
// back into custody or at unrelated data.
function checkTarget(dest, target) {
  let p = dest;
  for (const part of path.relative(dest, target).split(path.sep)) {
    p = path.join(p, part);
    let st;
    try {
      st = fs.lstatSync(p);
    } catch {
      return;
    }
    if (st.isSymbolicLink() || (p === target ? !st.isFile() : !st.isDirectory())) fail('DEST_LINK');
  }
}

export function exportStaged(o) {
  requirePrivate(o.root);
  return withCustodyLock(o.root, () => releaseStaged(o));
}

function releaseStaged({ root, from, to, env = process.env }) {
  requireCleanLog(root);
  undoTopUp(root);
  const outbox = layout(root).outbox;
  const src = path.resolve(outbox, from ?? '');
  if (!fs.existsSync(src) || !(src === outbox || inside(fs.realpathSync(src), fs.realpathSync(outbox)))) fail('FROM_OUTSIDE_OUTBOX');
  if (!to || !path.isAbsolute(to)) fail('USAGE');
  const dest = path.resolve(to);
  let real = dest;
  while (!fs.existsSync(real)) real = path.dirname(real);
  real = path.join(fs.realpathSync(real), path.relative(real, dest));
  for (const forbidden of [root, ramBase(env), '/dev/shm']) for (const d of [dest, real]) if (d === forbidden || inside(d, forbidden)) fail('DEST_FORBIDDEN');
  const files = listFiles(src);
  if (!files.length) fail('NOTHING_TO_EXPORT');
  const staged = files.map((f, i) => {
    const rel = path.relative(outbox, f.abs).split(path.sep).join('/');
    const rule = ALLOW.find((x) => x.re.test(rel));
    const where = rule ? { file: rel } : { file_index: i, files: files.length };
    if (!f.file || !rule) fail('NOT_ALLOWED', where);
    const bytes = fs.readFileSync(f.abs);
    if (bytes.length > MAX_FILE) fail('TOO_LARGE', where);
    return { abs: f.abs, rel: path.relative(src, f.abs), match: rel.match(rule.re), bytes, rule, where };
  });
  const salt = loadSalt(root);
  const keys = keyStrings(salt);
  const index = sealedIndex(root, env);
  const log = readLog(root);
  const decisions = new Set(log.filter((l) => l.kind === 'VERDICT').map((l) => l.set + ' ' + l.request + ' ' + l.verdict));
  // A set's manifest and public jobs leave only once its STAGED line says
  // staging finished; a set that stopped between its SEAL and STAGED lines
  // may have only some of them staged, and is never used.
  const stagedSets = new Set(log.filter((l) => l.kind === 'STAGED').map((l) => l.set));
  for (const c of staged) if (c.rule.set && !stagedSets.has(c.match[2])) fail('SET_NOT_STAGED', c.where);
  // The log export and its head are written one after the other, so an
  // export cut short between them pairs a new log with an old head. Either
  // leaves only with the other, and only when the head is the export's last line.
  if (staged.some((c) => c.rule.raw === logExport || c.rule.json === head)) logPair(outbox);
  // A log never replaces a head already published where it is going unless it
  // still holds that head's line, as it would not after a restore from an older
  // snapshot: that head is the checkpoint that shows the lines lost since.
  const newHead = staged.find((c) => c.rule.json === head);
  const oldHead = newHead && path.join(dest, newHead.rel);
  if (oldHead && fs.existsSync(oldHead)) {
    checkTarget(dest, oldHead);
    let published;
    try {
      published = JSON.parse(fs.readFileSync(oldHead, 'utf8'));
    } catch {
      fail('PUBLISHED_HEAD_BAD');
    }
    checkPublished(parseLines(fs.readFileSync(path.join(outbox, 'log', 'log-export.jsonl'), 'utf8')), published);
  }
  for (const c of staged) {
    const code = scan(c.bytes, { index, salt, keys, allowCases: !!c.rule.cases }) ?? (c.rule.json === devJob ? fixtureScan(c.bytes, { index, salt, keys }) : null);
    if (code) fail(code, c.where);
    let ok;
    if (c.rule.raw) ok = c.rule.raw(c.bytes.toString('utf8'));
    else {
      let v;
      try {
        v = JSON.parse(c.bytes.toString('utf8'));
      } catch {
        fail('SCHEMA', c.where);
      }
      ok = c.rule.json(v, c.match, { decisions });
    }
    if (!ok) fail('SCHEMA', c.where);
  }
  for (const c of staged) {
    checkTarget(dest, path.join(dest, c.rel));
    const old = fs.lstatSync(path.join(dest, c.rel), { throwIfNoEntry: false });
    if (old && !(old.mode & 0o200)) fail('DEST_READ_ONLY', c.where);
  }
  // The log's head is published last, so a release cut short leaves the new
  // log beside the old head, which that log still holds, never a head that the
  // log beside it lacks.
  for (const c of [...staged].sort((a, b) => (a.rule.json === head) - (b.rule.json === head))) {
    const target = path.join(dest, c.rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    checkTarget(dest, target);
    const old = fs.lstatSync(target, { throwIfNoEntry: false });
    const tmp = path.join(path.dirname(target), '.' + path.basename(target) + '.' + randomId('x') + '.tmp');
    const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o644);
    try {
      if (old) fs.fchmodSync(fd, old.mode & 0o777);
      fs.writeFileSync(fd, c.bytes);
      fs.fsyncSync(fd);
    } catch (err) {
      fs.rmSync(tmp, { force: true });
      throw err;
    } finally {
      fs.closeSync(fd);
    }
    try {
      checkTarget(dest, target);
    } catch (err) {
      fs.rmSync(tmp, { force: true });
      throw err;
    }
    fs.renameSync(tmp, target);
  }
  for (const c of staged.filter((x) => x.rule.json === devJob)) {
    const dir = ensureDir(path.join(ensureDir(layout(root).released, root), c.match[1]), root);
    writeCustodyFile(path.join(dir, c.match[3] + '.json'), root, c.bytes);
  }
  for (const f of files) fs.rmSync(f.abs);
  return { files: staged.length };
}

// The case ids whose 8-word spans appear in one text, read the way textSpans
// reads it, but walking the words once instead of holding every span of a
// large file.
function caseHits(t, index, hits) {
  for (const s of unescaped(t)) {
    const w = [];
    for (const m of s.toLowerCase().matchAll(/[\p{L}\p{N}]+/gu)) {
      w.push(m[0]);
      if (w.length > SPAN_WORDS) w.shift();
      if (w.length === SPAN_WORDS) for (const c of index.spans.get(w.join(' ')) ?? []) hits.add(c);
    }
  }
}

// Every regular file under a folder, not following links. A drive that mounts
// lazily lists its files but fetches a file's bytes only when it is read, so
// every file is read in full here, and the count and bytes read can be checked
// against what the drive's own history says it holds. A file or folder that
// vanishes or can't be read, or a file too large to read as one string, is
// counted as unread and the walk goes on.
function readTree(dir, visit) {
  const seen = { files: 0, bytes: 0, links: 0, unread: 0 };
  const walk = (d) => {
    let entries;
    try {
      entries = again(() => fs.readdirSync(d, { withFileTypes: true }));
    } catch {
      seen.unread += 1;
      return;
    }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) {
        let bytes;
        try {
          bytes = again(() => fs.readFileSync(p));
        } catch {
          seen.unread += 1;
          continue;
        }
        if (bytes.length > constants.MAX_STRING_LENGTH) {
          seen.unread += 1;
          continue;
        }
        seen.files += 1;
        seen.bytes += bytes.length;
        visit(bytes);
      } else seen.links += 1;
    }
  };
  walk(dir);
  return seen;
}

// Looks for live sealed text and key material in a file or every file under
// a folder, such as a saved thread transcript or a mounted drive, with one
// leak-scan OPEN and CLOSE per live set for the whole call. Reports only
// opaque case ids, so the operator can retire them without seeing what
// matched. A folder must hold files, every one of them readable, and exactly as
// many as --expect-files and --expect-bytes say when given, or the scan proves
// nothing about it and fails short, naming the cases it found so far.
export function scanFile({ root, file, dir, expectFiles, expectBytes, env = process.env }) {
  requireCleanLog(root);
  if (!file === !dir) fail('USAGE');
  let one;
  if (file) {
    try {
      one = fs.readFileSync(file);
    } catch {
      fail('SCAN_FILE_MISSING');
    }
  }
  if (dir && !fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) fail('SCAN_NOT_FOLDER');
  if (dir) {
    const [real, custody] = [fs.realpathSync(dir), fs.realpathSync(root)];
    if (real === custody || inside(real, custody) || inside(custody, real)) fail('SCAN_CUSTODY');
  }
  const salt = loadSalt(root);
  const keys = keyStrings(salt);
  const index = sealedIndex(root, env);
  const hits = new Set();
  let key = false;
  const visit = (bytes) => {
    const t = bytes.toString('utf8');
    key ||= KEY_TEXT.test(t) || bytes.includes(salt) || keys.some((k) => t.includes(k));
    caseHits(t, index, hits);
  };
  let seen = { files: 1, bytes: 0, links: 0 };
  if (one) visit(one);
  else {
    seen = readTree(dir, visit);
    const cases = [...hits].sort();
    if (seen.unread || (expectFiles !== undefined && seen.files !== expectFiles) || (expectBytes !== undefined && seen.bytes !== expectBytes)) fail('SCAN_SHORT', { files: seen.files, bytes: seen.bytes, unread: seen.unread, key, count: cases.length, cases: cases.slice(0, 50) });
    if (!seen.files) fail('SCAN_EMPTY');
  }
  return { key, cases: [...hits].sort(), ...(dir ? seen : {}) };
}

// The positive check for a canary set: decrypts the set and one run's sealed
// outputs through a pipe, scans the session files in them in memory, and says
// how many of the set's canary cases a model replied to. Only runs of a canary
// set are opened, and only counts leave.
// A canary counts as found only where a model wrote its reply, the case's
// phrase in reverse order, which no prompt holds: a harness that copies the
// prompt into its session files, as Codex does, shows only that the prompt
// arrived. Only files under each session's host folder are read. The runner's
// own copy of the tasks holds the reply as the case's must, and a dry run
// reaches no model, so neither counts.
const SESSION_FILE = /^out\/runner\/runs\/[^/]+\/[^/]+\/[^/]+\/[^/]+\/host\//;

// The 8-word spans of each case's reply that its prompt doesn't hold. A canary
// sealed before replies were asked for has none and is refused.
export function replyIndex(set) {
  const index = { spans: new Map() };
  for (const c of set.cases) {
    if (!String(c.task?.prompt).startsWith(CANARY_ASK) || c.task.must?.length !== 1) fail('CANARY_OUTDATED');
    const prompt = spans(c.task.prompt);
    for (const s of spans(c.task.must[0])) if (!prompt.has(s)) index.spans.set(s, [c.id]);
  }
  return index;
}

export function scanRun({ root, request, env = process.env }) {
  requireCleanLog(root);
  const lines = readLog(root);
  const open = lines.find((l) => l.kind === 'OPEN' && l.request === request && (l.purpose === 'run' || l.purpose === 'dry-run'));
  if (!open) fail('RUN_UNKNOWN');
  const seal = lines.find((l) => l.kind === 'SEAL' && l.set === open.set);
  if (seal?.purpose !== 'canary') fail('NOT_CANARY');
  if (open.purpose !== 'run') fail('RUN_DRY');
  const file = path.join(layout(root).runs, request, 'outputs.age');
  if (!fs.existsSync(file)) fail('RUN_OUTPUTS_MISSING');
  const hits = new Set();
  const ram = randomId('pipe:');
  let files = 0;
  append(root, { kind: 'OPEN', purpose: 'leak-scan', request, set: open.set, ram }, actorOf(env));
  try {
    let bytes;
    try {
      bytes = decryptToPipe(path.join(layout(root).sets, seal.skill, seal.set + '.set.age'), root, env);
    } catch (e) {
      fail(e.code === 'AGE_DECRYPT_FAILED' ? e.code : 'SET_UNREADABLE');
    }
    checkSealed(bytes, seal, loadSalt(root));
    const index = replyIndex(JSON.parse(bytes.toString('utf8')));
    let bundle;
    try {
      bundle = JSON.parse(decryptToPipe(file, root, env).toString('utf8'));
    } catch (e) {
      fail(e.code === 'AGE_DECRYPT_FAILED' ? e.code : 'RUN_OUTPUTS_BAD');
    }
    for (const [name, b] of Object.entries(bundle)) {
      if (!SESSION_FILE.test(name)) continue;
      files += 1;
      caseHits(Buffer.from(String(b), 'base64').toString('utf8'), index, hits);
    }
  } finally {
    append(root, { kind: 'CLOSE', purpose: 'leak-scan', request, set: open.set, ram, gone: true }, actorOf(env));
  }
  const found = seal.cases.filter((c) => hits.has(c));
  return { run: request, files, canary: seal.cases.length, found: found.length, missed: seal.cases.length - found.length };
}

const count = (v) => {
  if (v === undefined) return undefined;
  const n = Number(v);
  return Number.isSafeInteger(n) && n >= 0 ? n : fail('USAGE');
};

async function main(argv) {
  const { command, flags } = args(argv, { release: { from: 'str', to: 'str' }, scan: { file: 'str', dir: 'str', 'expect-files': 'str', 'expect-bytes': 'str', run: 'str' } });
  if (command === 'release') return emit(exportStaged({ root: custodyRoot(), from: flags.from, to: flags.to }));
  if (flags.run) {
    if (flags.file || flags.dir || flags['expect-files'] || flags['expect-bytes'] || !ID.request.test(flags.run)) fail('USAGE');
    const r = scanRun({ root: custodyRoot(), request: flags.run });
    if (r.missed) fail('CANARY_MISSED', r);
    return emit(r);
  }
  if (flags.file && (flags['expect-files'] || flags['expect-bytes'])) fail('USAGE');
  const found = scanFile({ root: custodyRoot(), file: flags.file, dir: flags.dir, expectFiles: count(flags['expect-files']), expectBytes: count(flags['expect-bytes']) });
  if (found.key) fail('KEY_MATERIAL_FOUND');
  if (found.cases.length) fail('SEALED_SPAN_FOUND', { count: found.cases.length, cases: found.cases.slice(0, 50) });
  emit({ clean: true, ...(flags.dir ? { files: found.files, bytes: found.bytes, links: found.links } : {}) });
}

if (isMain(import.meta.url)) cli(main);
