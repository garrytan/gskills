#!/usr/bin/env node
// Offline helper for skill-library-cleanup. It never deletes or edits a skill.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';

const HELP = [
  'library.mjs scan    --dir <skills> [--min 0.2]                 likely duplicates, most alike first',
  'library.mjs links   --dir <skills> --skill <old> [--root <p>] [--jobs <p>]',
  '  What names <old>: "references" must be changed, "mentions" are for a person to read.',
  'library.mjs cost    --dir <skills> --skill <old> --into <new> [--questions 12] [--session <tokens>] [--price-in <usd> --price-out <usd>]',
  '  How many model calls and tokens a blind test takes. Prices are per million tokens.',
  'library.mjs save    --dir <skills> --skill <old> --into <new>  copy <old> byte for byte into <new>',
  'library.mjs check   --dir <skills> --skill <old> [--into <new> | --same-as <copy>] [--root <p>] [--jobs <p>] [--removed [--ref origin/main]]',
  '  Before removal: nothing would be lost and nothing still refers to <old>.',
  '  --same-as: <old> is an exact copy of another skill, so that one is the saved copy.',
  '  Without either: a plain retirement, where git history is the saved copy.',
  '  --removed: the old folder is gone. --ref: also confirm it on that branch (fetch first).',
  'library.mjs restore --dir <skills> --skill <old> --into <new>  bring <old> back from its saved copy',
  '  --root and --jobs can be repeated. In a --jobs file every line naming <old> is a reference.',
  '  Exit 0 pass, 1 fail, 2 bad usage.',
].join('\n');

class Usage extends Error {}
const sha = (b) => createHash('sha256').update(b).digest('hex');
const SAVED = 'references/merged/';

function parse(argv) {
  const [cmd, ...rest] = argv;
  const o = { cmd, root: [], jobs: [], removed: false, min: 0.2, questions: 12, session: 0 };
  for (let i = 0; i < rest.length; i++) {
    const k = rest[i];
    if (k === '--removed') { o.removed = true; continue; }
    const v = rest[++i];
    if (!['--dir', '--skill', '--into', '--root', '--jobs', '--min', '--ref', '--same-as', '--questions', '--session', '--price-in', '--price-out'].includes(k) || v === undefined) throw new Usage('unknown or incomplete option ' + k);
    if (k === '--root' || k === '--jobs') o[k.slice(2)].push(realpathSync(v));
    else if (['--min', '--questions', '--session', '--price-in', '--price-out'].includes(k)) { if (!(Number(v) >= 0)) throw new Usage(k + ' needs a number'); o[k.slice(2)] = Number(v); }
    else o[k.slice(2)] = v;
  }
  if (!o.dir) throw new Usage('--dir is required');
  o.dir = realpathSync(resolve(o.dir));
  for (const k of ['skill', 'into', 'same-as']) if (o[k] !== undefined && !/^[a-z0-9][a-z0-9_-]*$/i.test(o[k])) throw new Usage('bad skill name: ' + o[k]);
  if (o.into && o['same-as']) throw new Usage('--into or --same-as, not both');
  if (o.skill && [o.into, o['same-as']].includes(o.skill)) throw new Usage('--skill needs another skill than --into or --same-as');
  if (!(o.min >= 0 && o.min <= 1)) throw new Usage('--min must be from 0 to 1');
  if (o.ref && (!o.removed || o.ref.startsWith('-'))) throw new Usage('--ref needs a branch name and --removed');
  return o;
}

function git(o, args, { input, ok = [0] } = {}) {
  const r = spawnSync('git', ['-C', o.dir, ...args], { input, maxBuffer: 1 << 30 });
  if (r.error || !ok.includes(r.status)) throw new Error('git ' + args[0] + ' failed: ' + (r.error?.message ?? r.stderr.toString().trim()));
  return r.stdout;
}
const list = (b) => b.toString('utf8').split('\0').filter(Boolean);
const tree = (o, ref, name) => list(git(o, ['ls-tree', '-r', '-z', '--name-only', ref, '--', name + '/']));

const there = (p) => lstatSync(p, { throwIfNoEntry: false });
const skills = (dir) => readdirSync(dir).sort().filter((n) => !n.startsWith('.') && existsSync(join(dir, n, 'SKILL.md')));

// The folders of skills that a gskills install put in place, by its own record.
function installed(o) {
  const homes = new Set([process.env.GSKILLS_HOME, join(homedir(), '.gskills'), join(homedir(), '.gskills-openclaw')].filter(Boolean));
  for (const n of skills(o.dir)) for (let p = dirname(realpathSync(join(o.dir, n))); !homes.has(p) && p !== dirname(p); p = dirname(p)) if (existsSync(join(p, 'state.json'))) homes.add(p);
  const out = new Set(), add = (...p) => { try { out.add(realpathSync(join(...p))); } catch {} };
  for (const home of homes) {
    let s;
    try { s = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')); } catch { continue; }
    if (!s?.gskills_version) continue;
    const { openclaw, 'grok-bot': grok } = s.harnesses ?? {};
    for (const n of Object.keys(s.skills ?? {})) { add(home, 'skills', n); add(home, 'claude-marketplace/plugins/gsk/skills', n); }
    if (openclaw?.standalone_workspace) for (const n of openclaw.workspace_skills ?? []) add(openclaw.standalone_workspace, 'skills', n);
    if (grok?.workflows_dir) for (const n of Object.keys(grok.installed ?? {})) add(grok.workflows_dir, n);
  }
  return (n) => existsSync(join(o.dir, n)) && out.has(realpathSync(join(o.dir, n)));
}

const OFF = 'gskills installed it, and its next update would bring it back. Turn it off with: gskills skills off ';
function own(o) {
  const theirs = installed(o);
  for (const n of [o.skill, o.into, o['same-as']]) if (n && theirs(n)) throw new Error(n + ' is not merged here. ' + OFF + n);
}

// Every file of a folder with its bytes, for finding exact copies.
function bytes(p, base = p) {
  const st = lstatSync(p), rel = relative(base, p);
  if (st.isSymbolicLink()) return rel + '>' + readlinkSync(p) + '\n';
  if (st.isDirectory()) return rel + '/\n' + readdirSync(p).sort().map((n) => bytes(join(p, n), base)).join('');
  return st.isFile() ? rel + ':' + (st.mode & 0o111 ? 'x' : '') + sha(readFileSync(p)) + '\n' : rel + '?' + p + '\n';
}

function shingles(text) {
  const w = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const s = new Set();
  for (let i = 0; i + 3 <= w.length; i++) s.add(w.slice(i, i + 3).join(' '));
  return s;
}

function scan(o) {
  const theirs = installed(o);
  const all = skills(o.dir).map((name) => {
    const b = readFileSync(join(o.dir, name, 'SKILL.md'));
    return { name, sha: sha(b), set: shingles(b.toString('utf8')) };
  });
  // Wording that many skills share is a template, not a sign of a duplicate.
  const seen = new Map();
  for (const s of all) for (const x of s.set) seen.set(x, (seen.get(x) ?? 0) + 1);
  const common = Math.max(5, Math.floor(all.length * 0.05));
  for (const s of all) s.own = new Set([...s.set].filter((x) => seen.get(x) <= common));
  const pairs = [];
  for (let i = 0; i < all.length; i++) for (let j = i + 1; j < all.length; j++) {
    const [a, b] = [all[i], all[j]];
    const [small, big] = a.own.size < b.own.size ? [a.own, b.own] : [b.own, a.own];
    let n = 0;
    for (const x of small) if (big.has(x)) n++;
    const overlap = small.size ? n / small.size : 0;
    const identical = a.sha === b.sha && bytes(realpathSync(join(o.dir, a.name))) === bytes(realpathSync(join(o.dir, b.name)));
    if (a.sha === b.sha || overlap >= o.min) pairs.push({ a: a.name, b: b.name, identical, overlap: Number(overlap.toFixed(3)) });
  }
  pairs.sort((x, y) => y.identical - x.identical || y.overlap - x.overlap);
  const gskills = all.map((s) => s.name).filter(theirs);
  return { skills: all.length, pairs, ...(gskills.length && { installed_by_gskills: gskills, note: 'Skills under installed_by_gskills are never merged. Turn one off with: gskills skills off <name>' }) };
}

// Files whose changes git was told not to report.
const unwatched = (o, name) => list(git(o, ['ls-files', '-v', '-z', '--', name])).filter((l) => /^[a-zS] /.test(l)).map((l) => l.slice(2));

// Everything in the old folder, split into what can be saved and what can't.
function contents(o) {
  const from = join(o.dir, o.skill), blocked = [], found = [], empty = [];
  // The exact spelling: on a Mac, Notes and notes can be one folder.
  if (!readdirSync(o.dir).includes(o.skill) || !existsSync(join(from, 'SKILL.md'))) throw new Error('no such skill: ' + o.skill);
  if (lstatSync(from).isSymbolicLink()) throw new Error(o.skill + ' is a link to ' + realpathSync(from) + '; clean it up where it really lives');
  git(o, ['rev-parse', '--verify', 'HEAD']);
  const ask = (...a) => list(git(o, ['ls-files', '-z', ...a, '--', o.skill])).map((p) => relative(o.skill, p));
  const ignored = new Set(ask('-o', '-i', '--exclude-standard'));
  const ignoredDirs = ask('-o', '-i', '--exclude-standard', '--directory').filter((p) => p && !ignored.has(p));
  const inIgnored = (rel) => ignored.has(rel) || ignoredDirs.some((d) => rel === d || rel.startsWith(d + '/'));
  const walk = (p) => {
    const rel = relative(from, p), st = lstatSync(p);
    if (rel.split('/').at(-1) === '.git') { blocked.push({ path: rel, why: 'its own git repository' }); return; }
    if (rel && inIgnored(rel)) { if (st.isDirectory()) ignored.add(rel + '/'); else ignored.add(rel); return; }
    if (st.isSymbolicLink()) blocked.push({ path: rel, why: 'a symbolic link' });
    else if (st.isDirectory()) { const c = readdirSync(p).sort(); if (!c.length) empty.push(rel); for (const n of c) walk(join(p, n)); }
    else if (st.isFile()) found.push(rel);
    else blocked.push({ path: rel, why: 'not an ordinary file' });
  };
  walk(from);
  const committed = new Set(tree(o, 'HEAD', o.skill).map((p) => relative(o.skill, p)));
  const changed = new Set(list(git(o, ['diff', '--name-only', '--relative', '-z', 'HEAD', '--', o.skill])).map((p) => relative(o.skill, p)));
  const hidden = new Set(unwatched(o, o.skill).map((p) => relative(o.skill, p)));
  for (const rel of found) {
    if (!committed.has(rel)) blocked.push({ path: rel, why: 'not committed' });
    else if (changed.has(rel)) blocked.push({ path: rel, why: 'has uncommitted changes' });
    else if (hidden.has(rel)) blocked.push({ path: rel, why: 'git is told not to look at its changes' });
  }
  for (const rel of committed) if (!found.includes(rel) && !blocked.some((b) => b.path === rel || rel.startsWith(b.path + '/'))) blocked.push({ path: rel, why: 'committed, but not a file in the folder' });
  // Name an ignored folder once, not every file inside it.
  const dirs = [...ignored].filter((p) => p.endsWith('/'));
  const left = [...ignored].filter((p) => !dirs.some((d) => p !== d && p.startsWith(d))).sort();
  return { from, found, blocked, ignored: left, empty };
}

// Rough on purpose. Three bytes a token and the answer lengths come from a small real run.
function cost(o) {
  own(o);
  const text = (p) => (p.endsWith('/' + SAVED.slice(0, -1)) ? 0 : lstatSync(p).isDirectory() ? readdirSync(p).reduce((n, f) => n + text(join(p, f)), 0) : p.endsWith('.md') ? lstatSync(p).size / 3 : 0);
  for (const n of [o.skill, o.into]) if (!existsSync(join(o.dir, n, 'SKILL.md'))) throw new Error('no such skill: ' + n);
  const q = o.questions, both = text(realpathSync(join(o.dir, o.skill))) + text(realpathSync(join(o.dir, o.into))), answer = 900;
  const calls = { write_questions: 1, answers: 9 * q, grade_answers: q, check_merged_text: 1 };
  const total = 2 + 10 * q;
  const input = Math.round(both * (3 + 7 * q) + 9 * q * 150 + q * 9 * answer + total * o.session), output = Math.round(300 * q + 9 * q * answer + 3400 * q + 500);
  const priced = o['price-in'] !== undefined && o['price-out'] !== undefined;
  return { questions: q, model_calls: total, calls, input_tokens: input, output_tokens: output, usd: priced ? Number(((input * o['price-in'] + output * o['price-out']) / 1e6).toFixed(2)) : null, note: (priced ? '' : 'Look up the price of the model and pass --price-in and --price-out. ') + 'A rough estimate: it can be twice as much or half. A corrected merge needs a new test at the same price.' };
}

const say = (l) => l.map((b) => b.path + ' (' + b.why + ')').join(', ');

const home = (o) => join(o.dir, o.into, 'references', 'merged', o.skill);

function links(o) {
  const N = '(?<![A-Za-z0-9_-])' + o.skill.replace(/[-_]/g, '[-_]') + '(?![A-Za-z0-9_-])';
  const any = new RegExp(N);
  const sure = [
    [new RegExp('(?:skills|\\.{1,2})/' + N + '|/' + N + '/|' + N + '/(?:SKILL\\.md|scripts|references|templates|assets|evals)'), 'path'],
    [new RegExp('(?:^|[\\s"\'(])/' + N + '(?![/.])'), 'command'],
    [new RegExp('\\x60' + N + '\\x60'), 'code marks'],
    [new RegExp('["\']' + N + '["\']'), 'quoted name'],
    [new RegExp('^\\s*(?:-\\s+|[\\w.-]+\\s*[:=]\\s*)?' + N + '\\s*,?\\s*(?:#.*)?$'), 'list entry or value'],
    [new RegExp('\\[(?:[^\\]]*,)?\\s*' + N + '\\s*(?:,[^\\]]*)?\\](?!\\()'), 'list entry or value'],
    [new RegExp('\\|\\s*' + N + '\\s*\\|'), 'table cell'],
    [new RegExp('^\\s*composes:.*' + N), 'composes'],
  ];
  const old = join(o.dir, o.skill), references = [], mentions = [], skipped = [], done = new Set();
  const read = (f, job) => {
    if (done.has(f)) return;
    done.add(f);
    readFileSync(f, 'utf8').split('\n').forEach((line, i) => {
      // The survivor's own pointer to the saved copy is expected.
      const rest = line.replaceAll(SAVED + o.skill, '');
      if (!any.test(rest)) return;
      const why = job ? 'job list' : sure.find(([re]) => re.test(rest))?.[1];
      (why ? references : mentions).push({ file: f, line: i + 1, ...(why && { why }), text: line.trim().slice(0, 160) });
    });
  };
  const walk = (p, job) => {
    const st = lstatSync(p);
    if (p === old || p.includes('/' + SAVED.slice(0, -1) + '/')) return;
    if (st.isSymbolicLink()) {
      const to = resolve(dirname(p), readlinkSync(p));
      if (to === old || to.startsWith(old + '/') || (existsSync(p) && (realpathSync(p) + '/').startsWith(old + '/'))) references.push({ file: p, line: 0, why: 'a link into the old folder', text: to });
      else skipped.push(p);
    }
    else if (st.isDirectory()) { for (const n of readdirSync(p).sort()) if (n !== '.git' && n !== 'node_modules') walk(join(p, n), job); }
    else if (st.isFile()) read(p, job);
  };
  for (const j of o.jobs) walk(j, true);
  for (const r of [o.dir, ...o.root]) walk(r, false);
  return { references, mentions, skipped_links: skipped };
}

// Writes a whole folder, or nothing under its real name. After a stop the same
// command goes on, and a file that isn't the start of our own copy is never touched.
function place(to, files, folders = []) {
  const work = join(dirname(to), '.' + basename(to) + '.unfinished');
  const walk = (p) => {
    const st = there(p), rel = relative(work, p);
    if (!st) return;
    if (st.isDirectory()) { for (const n of readdirSync(p)) walk(join(p, n)); return; }
    if (!st.isFile() || !files.get(rel)?.data.subarray(0, st.size).equals(readFileSync(p))) throw new Error('nothing changed. This is in the way and differs from what is being copied. Look at it and move it: ' + p);
  };
  walk(work);
  mkdirSync(work, { recursive: true });
  for (const d of folders) mkdirSync(join(work, d), { recursive: true });
  // SKILL.md comes last, so a half-written folder is never loaded as a skill.
  for (const [rel, f] of [...files].sort(([a], [b]) => (a === 'SKILL.md') - (b === 'SKILL.md'))) {
    const p = join(work, rel);
    mkdirSync(dirname(p), { recursive: true });
    if (!there(p) || !readFileSync(p).equals(f.data)) writeFileSync(p, f.data);
    chmodSync(p, f.mode);
    if (!readFileSync(p).equals(f.data)) throw new Error('nothing changed. The copy differs from the original: ' + p);
  }
  if (there(to)) throw new Error('nothing changed, this already exists: ' + to);
  renameSync(work, to);
}

function save(o) {
  own(o);
  const c = contents(o), to = home(o);
  if (!readdirSync(o.dir).includes(o.into) || !existsSync(join(o.dir, o.into, 'SKILL.md'))) throw new Error('no such skill: ' + o.into);
  for (let p = to; p !== o.dir; p = dirname(p)) if (there(p)?.isSymbolicLink()) throw new Error('nothing saved. ' + p + ' is a link; use the folder it points to');
  if (c.blocked.length) throw new Error('nothing saved. Move, commit or replace these first: ' + say(c.blocked));
  // The merge rewrites this one next, and a failed test brings back what git has.
  const edits = [...list(git(o, ['status', '--porcelain', '-uall', '-z', '--', o.into, ':(exclude)' + o.into + '/references/merged'])).map((l) => l.slice(3)), ...unwatched(o, o.into)];
  if (edits.length) throw new Error('nothing saved. Commit these edits first: ' + edits.join(', '));
  const manifest = { skill: o.skill, commit: git(o, ['rev-parse', 'HEAD']).toString().trim(), files: {}, empty_folders: c.empty, not_saved: c.ignored };
  const files = new Map();
  for (const rel of c.found) {
    // A nested file called SKILL.md could be loaded as a live skill.
    const at = 'files/' + rel.split('/').map((p) => (p === 'SKILL.md' ? 'ORIGINAL-SKILL.md' : p)).join('/');
    if (files.has(at)) throw new Error('nothing saved. Two files would share one saved name: ' + rel);
    const data = readFileSync(join(c.from, rel)), mode = lstatSync(join(c.from, rel)).mode & 0o777;
    files.set(at, { data, mode });
    manifest.files[rel] = { saved_as: at, sha256: sha(data), mode };
  }
  // Git would silently leave these out of the commit.
  const base = relative(o.dir, to), all = [...files.keys(), 'manifest.json'].map((p) => join(base, p));
  const lost = list(git(o, ['check-ignore', '-z', '--stdin'], { input: all.join('\0') + '\0', ok: [0, 1] }));
  if (lost.length) throw new Error('nothing saved. Git ignores the place these would go, so they would never be committed: ' + lost.join(', '));
  const before = there(to) ? saved(o) : null;
  if (before?.m && !before.problems.length && JSON.stringify(before.m.files) === JSON.stringify(manifest.files)) return { saved: 0, to, before_merge: manifest.commit, note: 'Already saved, and the old skill has not changed since.' };
  files.set('manifest.json', { data: Buffer.from(JSON.stringify(manifest, null, 2) + '\n'), mode: 0o644 });
  // An earlier copy is kept beside the new one.
  let aside;
  if (before) { let n = 1; while (there(to + '.earlier-' + n)) n++; aside = to + '.earlier-' + n; renameSync(to, aside); }
  place(to, files);
  return { saved: files.size - 1, to, before_merge: manifest.commit, ...(aside && { earlier_copy: aside }), not_saved: c.ignored, ...(c.ignored.length && { note: 'Git ignores the not_saved items, so they may be private. Move or delete them yourself; check fails while they are in the old folder.' }) };
}

function saved(o) {
  const to = home(o), problems = [];
  if (!existsSync(join(to, 'manifest.json'))) return { to, m: null, problems: ['no saved copy in ' + to] };
  let m;
  try { m = JSON.parse(readFileSync(join(to, 'manifest.json'), 'utf8')); } catch { return { to, m: null, problems: ['the saved copy has an unreadable manifest: ' + to] }; }
  for (const [rel, e] of Object.entries(m.files)) {
    const p = join(to, e.saved_as);
    if (!existsSync(p) || sha(readFileSync(p)) !== e.sha256) problems.push('saved copy missing or changed: ' + rel);
  }
  return { to, m, problems };
}

function check(o) {
  own(o);
  const from = join(o.dir, o.skill), problems = [], s = o.into ? saved(o) : null, out = {}, copy = o['same-as'];
  if (s) problems.push(...s.problems);
  if (s && !s.m) return { pass: false, problems };
  const id = (at, name) => git(o, ['rev-parse', '--verify', '-q', at + ':./' + name], { ok: [0, 1, 128] }).toString().trim() || null;
  if (o.ref) git(o, ['rev-parse', '--verify', o.ref + '^{commit}']);
  if (o.removed) {
    if (there(from)) problems.push('old folder still exists. Look at what is in it before anyone removes it: ' + (there(from).isDirectory() ? readdirSync(from).join(', ') || 'nothing' : 'a file or link'));
    // The commit that took the folder away; its parent has the last version.
    const at = o.ref ?? 'HEAD', gone = git(o, ['log', '-1', '--format=%H', at, '--', o.skill]).toString().trim();
    if (gone && !id(at, o.skill)) out.restore_from = git(o, ['rev-parse', gone + '^']).toString().trim();
    if (copy && out.restore_from && id(out.restore_from, o.skill) !== id(at, copy)) problems.push(at + ': ' + copy + ' is not the same as the last version of ' + o.skill);
  } else if (!there(from)) problems.push('old folder is already gone; use --removed');
  else {
    const c = contents(o);
    for (const b of c.blocked) problems.push('would be lost: ' + b.path + ' (' + b.why + ')');
    for (const p of c.ignored) problems.push('would be lost: ' + p + ' (git ignores it, so no copy exists; move or delete it yourself)');
    if (s) {
      for (const rel of c.found) if (s.m.files[rel]?.sha256 !== sha(readFileSync(join(from, rel)))) problems.push('changed or added since it was saved: ' + rel);
      for (const rel of Object.keys(s.m.files)) if (!c.found.includes(rel)) problems.push('deleted since it was saved: ' + rel);
    } else out.restore_from = git(o, ['rev-parse', 'HEAD']).toString().trim();
    if (copy) {
      for (const b of contents({ ...o, skill: copy }).blocked) problems.push('in ' + copy + ': ' + b.path + ' (' + b.why + ')');
      if (id('HEAD', o.skill) !== id('HEAD', copy)) problems.push(o.skill + ' and ' + copy + ' are not the same byte for byte');
    }
  }
  if (s) {
    // What git holds is what counts: first what is staged, then the branch.
    const at = o.ref ?? '', where = o.ref ?? 'git', pointer = SAVED + o.skill, base = relative(o.dir, s.to);
    const held = (p) => { const r = spawnSync('git', ['-C', o.dir, 'show', at + ':./' + p], { maxBuffer: 1 << 30 }); return r.status === 0 ? r.stdout : null; };
    const same = (p, h) => { const b = held(p); return b !== null && sha(b) === h; };
    const add = o.ref ? '' : '. Run: git add ' + join(o.dir, o.into);
    for (const [rel, e] of Object.entries(s.m.files)) if (!same(join(base, e.saved_as), e.sha256)) problems.push(where + ' has no exact saved copy of ' + rel + add);
    if (!same(join(base, 'manifest.json'), sha(readFileSync(join(s.to, 'manifest.json'))))) problems.push(where + ' has no exact saved manifest' + add);
    if (!held(o.into + '/SKILL.md')?.toString().includes(pointer)) problems.push(where + ': ' + o.into + '/SKILL.md does not say when to open ' + pointer + add);
    // An edit someone committed between the save and the removal.
    const known = id(s.m.commit, o.skill);
    if (!known) out.not_checked = 'this clone does not have the commit it was saved from, so later edits to ' + o.skill + ' were not looked for';
    else for (const c of git(o, ['log', '--full-history', '--format=%H', s.m.commit + '..' + (o.ref ?? 'HEAD'), '--', o.skill]).toString().split('\n').filter(Boolean)) {
      const now = id(c, o.skill);
      if (o.removed && now && now !== known) problems.push(o.skill + ' was changed in commit ' + c + ', after it was saved. Read that change; to get it back: git checkout ' + c + ' -- ' + from);
    }
  }
  if (o.ref && tree(o, o.ref, o.skill).length) problems.push(o.ref + ' still has ' + o.skill);
  const l = links(o);
  for (const h of l.references) problems.push('still named in ' + h.file + ':' + h.line + ' (' + h.why + ')');
  return { pass: problems.length === 0, problems, ...out, mentions_to_read: l.mentions, skipped_links: l.skipped_links };
}

function restore(o) {
  const to = join(o.dir, o.skill), s = saved(o);
  if (s.problems.length) throw new Error('nothing restored: ' + s.problems.join('; ') + (s.m ? '. Git has the original too: git checkout ' + s.m.commit + ' -- ' + to : ''));
  if (there(to)) throw new Error('nothing restored, this already exists: ' + to);
  const files = new Map(), folders = s.m.empty_folders ?? [];
  for (const rel of [...Object.keys(s.m.files), ...folders]) if (!join(to, rel).startsWith(to + '/')) throw new Error('nothing restored, bad path in the manifest: ' + rel);
  for (const [rel, e] of Object.entries(s.m.files)) files.set(rel, { data: readFileSync(join(s.to, e.saved_as)), mode: e.mode });
  place(to, files, folders);
  return { restored: files.size, to, never_saved: s.m.not_saved ?? [] };
}

try {
  const argv = process.argv.slice(2);
  if (!argv.length || argv.includes('--help')) { console.log(HELP); process.exit(argv.length ? 0 : 2); }
  if (process.platform === 'win32') throw new Usage('this runs on macOS, Linux and WSL, not on Windows itself');
  const o = parse(argv);
  const run = { scan, links, cost, save, check, restore }[o.cmd];
  if (!run) throw new Usage('unknown command ' + o.cmd);
  if (o.cmd !== 'scan' && !o.skill) throw new Usage('--skill is required');
  if (['cost', 'save', 'restore'].includes(o.cmd) && !o.into) throw new Usage('--into is required');
  const r = run(o);
  console.log(JSON.stringify(r, null, 2));
  if (r.pass === false) process.exitCode = 1;
} catch (e) {
  console.error((e instanceof Usage ? 'usage: ' : 'error: ') + e.message);
  process.exitCode = e instanceof Usage ? 2 : 1;
}
