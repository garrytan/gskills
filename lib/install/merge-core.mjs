#!/usr/bin/env node
// Deterministic 3-way merge core, validation, base discovery, and conflict
// materialization for gskills. Always installed as part of lib/install/.
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { auditLayer1, formatFindingSummary, loadSkillPath } from '../gate/safety-diff.mjs';
import { JUNK, repoSkillCopyFilter } from './util.mjs';

const SKILL_SLUG_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const USAGE =
  'usage: merge-core.mjs find <skill> [--checkout <checkout>] | merge <yours> <base|--no-base> <new> <out> | check <folder> | digest <folder> | sidecar <merged> <new>';

const gitRun = (args, encoding = 'utf8') => spawnSync('git', args, { encoding, maxBuffer: 1 << 28 });
const defaultHome = () => process.env.GSKILLS_HOME?.trim() || join(homedir(), '.gskills');
const toPosix = (p) => p.split(sep).join('/');
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

export function validSkillName(name) {
  return typeof name === 'string' && SKILL_SLUG_RE.test(name);
}

function assertInside(root, target) {
  const base = resolve(root);
  const full = resolve(target);
  return full === base || full.startsWith(base + sep);
}

export function scanSkillFiles(root, withModes = false) {
  const out = new Map();
  if (!root || !existsSync(root)) return out;
  const walk = (d) => {
    for (const name of readdirSync(d).sort()) {
      if (name === '.git') continue;
      const p = join(d, name);
      const s = lstatSync(p);
      if (s.isFile() && JUNK.has(name)) continue;
      const key = toPosix(relative(root, p));
      if (s.isSymbolicLink()) out.set(key, 'link:' + readlinkSync(p));
      else if (s.isDirectory()) walk(p);
      else if (s.isFile()) {
        out.set(
          key,
          sha256(readFileSync(p)) + (withModes ? ' m' + (s.mode & 0o777).toString(8) : '') + (s.mode & 0o111 ? ' x' : ''),
        );
      }
    }
  };
  walk(root);
  return out;
}

export const folderDigest = (d, withModes = true) =>
  sha256([...scanSkillFiles(d, withModes)].sort().map((e) => e.join(' ')).join('\n'));

export function gskillsTreeDigest(dir) {
  const out = {};
  const walk = (d, rel) => {
    for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (e.name === '.git') continue;
      const full = join(d, e.name);
      const r = rel ? rel + '/' + e.name : e.name;
      let st = null;
      try { st = lstatSync(full); } catch {}
      if (!st) continue;
      if (st.isSymbolicLink()) {
        out['\0link:' + r] = readlinkSync(full);
        continue;
      }
      if (st.isFile() && JUNK.has(e.name)) continue;
      if (st.isFile()) { out[r] = sha256(readFileSync(full)); continue; }
      if (st.isDirectory()) walk(full, r);
    }
  };
  const rootSt = lstatSync(dir, { throwIfNoEntry: false });
  if (rootSt && !rootSt.isSymbolicLink() && rootSt.isDirectory()) walk(dir, '');
  return sha256(JSON.stringify(Object.entries(out).sort()));
}

const linksOf = (m) => [...m].filter(([, v]) => v.startsWith('link:')).map(([k]) => k);
const isText = (p) => !readFileSync(p).subarray(0, 8000).includes(0);
const executable = (sig) => Boolean(sig && sig.endsWith(' x'));

function lineDistance(a, b) {
  const A = scanSkillFiles(a);
  const B = scanSkillFiles(b);
  let n = 0;
  for (const rel of new Set([...A.keys(), ...B.keys()])) {
    const x = A.get(rel);
    const y = B.get(rel);
    if (x === y) continue;
    if (x?.startsWith('link:') || y?.startsWith('link:')) { n++; continue; }
    const lines = (d, sig) => (sig ? readFileSync(join(d, rel), 'utf8').split(/\r?\n/) : []);
    const left = new Map();
    for (const l of lines(a, x)) left.set(l, (left.get(l) || 0) + 1);
    for (const l of lines(b, y)) { const c = left.get(l) || 0; if (c) left.set(l, c - 1); else n++; }
    for (const c of left.values()) n += c;
    if (x && y && x.split(' ')[0] === y.split(' ')[0]) n++;
  }
  return n;
}

export const sidecarPath = (out) => out.replace(/[\\/]+$/, '') + '.gskills-merge.json';

export function writeSidecar(merged, theirs) {
  if (!merged || !existsSync(join(merged, 'SKILL.md'))) return { ok: false, error: 'merged folder (' + merged + ') is missing or has no SKILL.md' };
  if (!theirs || !existsSync(join(theirs, 'SKILL.md'))) return { ok: false, error: 'new version folder (' + theirs + ') is missing or has no SKILL.md' };
  const note = sidecarPath(merged);
  const toward = folderDigest(theirs, false);
  const treeDig = gskillsTreeDigest(theirs);
  const tmp = note + '.new-' + process.pid + '-' + randomBytes(6).toString('hex');
  let createdTmp = false;
  try {
    writeFileSync(tmp, JSON.stringify({ theirs: toward, tree_digest: treeDig }) + '\n', { mode: 0o600, flag: 'wx' });
    createdTmp = true;
    renameSync(tmp, note);
    createdTmp = false;
    return { ok: true, sidecar: note, toward, tree_digest: treeDig };
  } catch (e) {
    if (createdTmp) rmSync(tmp, { force: true });
    return { ok: false, error: e?.message || String(e) };
  }
}

export function mergeSkill(mine, base, theirs, out, { git = gitRun, strictBase = false } = {}) {
  if (existsSync(out)) return { ok: false, error: 'the output folder ' + out + ' already exists; pick a new one' };
  if (!mine || !existsSync(join(mine, 'SKILL.md'))) return { ok: false, error: 'your copy (' + mine + ') is missing or has no SKILL.md' };
  if (!theirs || !existsSync(join(theirs, 'SKILL.md'))) return { ok: false, error: 'the new version (' + theirs + ') is missing or has no SKILL.md' };
  const explicitNoBase = !base || base === '--no-base';
  const hasRealBase = !explicitNoBase && existsSync(join(base, 'SKILL.md'));
  if (!explicitNoBase && !hasRealBase && strictBase) {
    return { ok: false, error: 'base folder (' + base + ') does not exist or has no SKILL.md; pass --no-base explicitly when no common base exists' };
  }
  const noBaseMode = explicitNoBase || !hasRealBase;
  const M = scanSkillFiles(mine);
  const B = noBaseMode ? new Map() : scanSkillFiles(base);
  const T = scanSkillFiles(theirs);
  const linked = [['your copy', M], ['the base', B], ['the new version', T]].flatMap(([who, m]) => linksOf(m).map((rel) => rel + ' in ' + who));
  if (linked.length) return { ok: false, error: 'symlinks are not merged: ' + linked.join(', ') + '. Replace each with the file it points to, or merge this skill by hand.' };
  const names = [...new Set([...M.keys(), ...B.keys(), ...T.keys()])].sort();
  const kind = (m, p) => (m.has(p) ? 'a file' : [...m.keys()].some((q) => q.startsWith(p + '/')) ? 'a folder' : 'absent');
  const clashes = names
    .filter((p) => names.some((q) => q.startsWith(p + '/')))
    .map((p) => p + ' (' + [['yours', M], ['base', B], ['new', T]].map(([who, m]) => who + ': ' + kind(m, p)).join(', ') + ')');
  if (clashes.length) {
    return { ok: false, error: 'a path is a file in one copy and a folder in another, so no merged folder was written; decide each by hand: ' + clashes.join('; '), conflicts: clashes };
  }
  const result = {
    ok: true,
    out,
    yours_digest: folderDigest(mine),
    yours_tree_digest: gskillsTreeDigest(mine),
    toward: folderDigest(theirs, false),
    tree_digest: gskillsTreeDigest(theirs),
    kept_mine: [],
    took_new: [],
    merged: [],
    conflicts: [],
    deleted: [],
    same: [],
  };
  const put = (rel, from, preserveModeFrom = null) => {
    const dest = join(out, rel);
    mkdirSync(dirname(dest), { recursive: true });
    cpSync(from, dest);
    if (preserveModeFrom && existsSync(preserveModeFrom)) {
      const own = lstatSync(preserveModeFrom).mode & 0o666;
      const srcExec = Boolean(lstatSync(from).mode & 0o111);
      chmodSync(dest, srcExec ? own | ((own & 0o444) >> 2) : own);
    }
  };
  const note = sidecarPath(out);
  if (lstatSync(note, { throwIfNoEntry: false })) return { ok: false, error: note + ' already exists; remove it or pick a new output folder' };
  mkdirSync(dirname(resolve(out)), { recursive: true });
  let createdOut = false;
  let createdTmp = false;
  let createdNote = false;
  try {
    mkdirSync(out, { mode: 0o700 });
    createdOut = true;
  } catch (e) {
    if (e?.code === 'EEXIST') return { ok: false, error: 'the output folder ' + out + ' already exists; pick a new one' };
    return { ok: false, error: e?.message || String(e) };
  }
  const tmp = note + '.new-' + process.pid + '-' + randomBytes(6).toString('hex');
  const cleanupFailure = () => {
    if (createdTmp) rmSync(tmp, { force: true });
    if (createdNote) rmSync(note, { force: true });
    if (createdOut) rmSync(out, { recursive: true, force: true });
  };
  try {
    for (const rel of names) {
      const m = M.get(rel);
      const b = B.get(rel);
      const t = T.get(rel);
      if (m === t) {
        if (m) { put(rel, join(mine, rel)); result.same.push(rel); }
        continue;
      }
      if (!noBaseMode && m === b) {
        if (t) {
          put(rel, join(theirs, rel), m ? join(mine, rel) : null);
          result.took_new.push(rel);
        } else {
          result.deleted.push(rel + ' (removed in the new version)');
        }
        continue;
      }
      if (!noBaseMode && t === b) {
        if (m) { put(rel, join(mine, rel)); result.kept_mine.push(rel); }
        else result.deleted.push(rel + ' (you removed it)');
        continue;
      }
      if (noBaseMode && !m && t) {
        mkdirSync(dirname(join(out, rel)), { recursive: true });
        writeFileSync(join(out, rel + '.new'), readFileSync(join(theirs, rel)));
        result.conflicts.push(rel + ' (no common base: only in the new version, saved as .new for review)');
        continue;
      }
      if (noBaseMode && m && !t) {
        put(rel, join(mine, rel));
        result.kept_mine.push(rel);
        continue;
      }
      if (!m || !t) {
        put(rel, join(m ? mine : theirs, rel));
        writeFileSync(
          join(out, rel + '.removed'),
          (m ? 'The new version removes ' : 'You removed ') +
            basename(rel) +
            (m ? ', and you changed it.' : ', and the new version changed it.') +
            ' Keep the file or delete it, then delete this note.\n',
        );
        result.conflicts.push(
          rel +
            (m
              ? ' (the new version removed a file you changed; your copy kept, with a .removed note beside it)'
              : ' (you removed a file the new version changed; the new copy kept, with a .removed note beside it)'),
        );
        continue;
      }
      if (!b || !isText(join(mine, rel)) || !isText(join(theirs, rel))) {
        put(rel, join(mine, rel));
        writeFileSync(join(out, rel + '.new'), readFileSync(join(theirs, rel)));
        result.conflicts.push(rel + ' (no common base or not text: yours kept, the new one beside it as .new)');
        continue;
      }
      const r = git(['merge-file', '-p', '-L', 'yours', '-L', 'base', '-L', 'new', join(mine, rel), join(base, rel), join(theirs, rel)], 'buffer');
      if (r.status < 0 || r.status === null || r.status > 127) {
        cleanupFailure();
        return { ok: false, error: 'git merge-file failed on ' + rel };
      }
      mkdirSync(dirname(join(out, rel)), { recursive: true });
      writeFileSync(join(out, rel), r.stdout);
      const own = lstatSync(join(mine, rel)).mode & 0o666;
      chmodSync(join(out, rel), (executable(m) === executable(b) ? executable(t) : executable(m)) ? own | ((own & 0o444) >> 2) : own);
      (r.status === 0 ? result.merged : result.conflicts).push(
        rel + (r.status === 0 ? '' : ' (' + r.status + ' conflict block' + (r.status > 1 ? 's' : '') + ' marked <<<<<<< yours / >>>>>>> new)'),
      );
    }
    result.clean = result.conflicts.length === 0;
    writeFileSync(
      tmp,
      JSON.stringify({ theirs: result.toward, tree_digest: result.tree_digest, conflicted_files: result.conflicts.map((c) => c.split(' ')[0]) }) + '\n',
      { mode: 0o600, flag: 'wx' },
    );
    createdTmp = true;
    try {
      linkSync(tmp, note);
      createdNote = true;
      rmSync(tmp, { force: true });
      createdTmp = false;
    } catch (e) {
      if (e?.code === 'EEXIST') throw new Error(note + ' already exists; remove it or pick a new output folder');
      renameSync(tmp, note);
      createdNote = true;
      createdTmp = false;
    }
    return result;
  } catch (e) {
    cleanupFailure();
    return { ok: false, error: e?.message || String(e) };
  }
}

function gitVersion(repo, rev, prefix, name, git, temp) {
  const ls = git([...repo, 'ls-tree', '-r', '-z', rev, ...(prefix ? ['--', prefix] : [])]);
  const entries = ls.status === 0 ? ls.stdout.split('\0').filter(Boolean).map((l) => /^(100644|100755) blob (\w+)\t(.+)$/s.exec(l)) : [];
  if (!entries.length || entries.some((e) => !e) || !entries.some((e) => e[3] === prefix + 'SKILL.md')) return null;
  const dir = mkdtempSync(join(tmpdir(), name + '-' + rev.slice(0, 12) + '-'));
  temp.push(dir);
  for (const [, mode, blob, relPath] of entries) {
    const p = join(dir, relPath.slice(prefix.length));
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, git([...repo, 'cat-file', 'blob', blob], 'buffer').stdout);
    chmodSync(p, mode === '100755' ? 0o755 : 0o644);
  }
  return dir;
}

const mineRepo = (gskills) => ['--git-dir=' + join(gskills, 'mine', '.git')];

function checkGitRef(gskills, refSpec, git) {
  const r = git([...mineRepo(gskills), 'show-ref', '--verify', '--hash', refSpec]);
  if (r.status === 0) return { state: 'present', sha: r.stdout.trim() };
  const err = String(r.stderr || '').trim();
  if (r.status === 1 || /not a valid ref/i.test(err)) return { state: 'absent' };
  return { state: 'error', error: err || 'git show-ref exited ' + r.status };
}

function recordedBase(gskills, name, git, temp) {
  if (!existsSync(join(gskills, 'mine', '.git'))) return { state: 'absent' };
  const ref = checkGitRef(gskills, 'refs/gskills/base/' + name, git);
  if (ref.state !== 'present') return ref;
  const recs = git([...mineRepo(gskills), 'cat-file', 'blob', 'refs/gskills/records:records.json']);
  if (recs.status !== 0) return { state: 'absent' };
  let rec = null;
  try { rec = JSON.parse(recs.stdout).skills?.[name]; } catch {}
  if (rec?.base_ref?.commit !== ref.sha) return { state: 'absent' };
  const dir = gitVersion(mineRepo(gskills), ref.sha, '', name, git, temp);
  return dir ? { state: 'present', dir, sha: ref.sha } : { state: 'absent' };
}

export function findCopies(name, { gskills = defaultHome(), checkout = null, git = gitRun, env = process.env } = {}) {
  if (!validSkillName(name)) return { ok: false, error: 'invalid skill name (expected lowercase slug like my-skill): ' + String(name) };
  const skillsRoot = join(gskills, 'skills');
  const appSkillsRoot = join(gskills, 'app', 'skills');
  const mine = join(skillsRoot, name);
  const theirs = join(appSkillsRoot, name);
  if (!assertInside(skillsRoot, mine) || !assertInside(appSkillsRoot, theirs)) return { ok: false, error: 'skill path escapes expected install root' };
  const safetyAuditModelSet = Boolean((env === process.env ? process.env.GSKILLS_SAFETY_AUDIT_MODEL : env?.GSKILLS_SAFETY_AUDIT_MODEL)?.trim());
  const found = { mine: existsSync(mine) ? mine : null, new: existsSync(theirs) ? theirs : null, base: null, base_temporary: false, base_source: null, safety_audit_model_set: safetyAuditModelSet };
  if (!found.mine || !found.new) return { ok: false, ...found, error: 'need both your copy (' + mine + ') and the new one (' + theirs + ')' };
  const cands = [];
  const temp = [];
  let best = null;
  const recorded = recordedBase(gskills, name, git, temp);
  if (recorded.state === 'error') return { ok: false, ...found, error: 'could not inspect mine repo refs: ' + recorded.error };
  if (recorded.state === 'present') {
    return {
      ok: true,
      ...found,
      base: recorded.dir,
      base_temporary: true,
      base_source: 'recorded',
      why: 'gskills recorded the version your copy started from: commit ' + recorded.sha.slice(0, 12) + ' (refs/gskills/base/' + name + ') in ' + join(gskills, 'mine') + '.',
      candidates: [{ from: 'the version gskills recorded', dir: recorded.dir, changed_lines: lineDistance(mine, recorded.dir) }],
    };
  }
  try {
    const jdir = join(gskills, 'journal');
    if (existsSync(jdir)) {
      for (const id of readdirSync(jdir)) {
        const bdir = join(jdir, id, 'backup');
        if (!existsSync(bdir)) continue;
        const when = Date.parse(id.replace(/T(\d\d)-(\d\d)-(\d\d)-(\d+)Z$/, 'T$1:$2:$3.$4Z')) || 0;
        for (const n of readdirSync(bdir)) {
          const dir = join(bdir, n, 'skills', name);
          if (existsSync(join(dir, 'SKILL.md')) && existsSync(join(bdir, n, 'install.mjs'))) cands.push({ dir, from: 'the gskills runtime backed up by install ' + id, when });
        }
      }
    }
    const gensDir = join(gskills, 'app-generations');
    if (existsSync(gensDir)) {
      for (const g of readdirSync(gensDir)) {
        const dir = join(gensDir, g, 'skills', name);
        if (existsSync(join(dir, 'SKILL.md'))) {
          let when = 0;
          try { when = statSync(join(gensDir, g)).mtimeMs; } catch {}
          cands.push({ dir, from: 'generation ' + g, when });
        }
      }
    }
    if (checkout) {
      const log = git(['-C', checkout, 'log', '--format=%H %cI', '--', 'skills/' + name]);
      if (log.status !== 0) return { ok: false, ...found, error: 'git log failed in ' + checkout + ': ' + String(log.stderr).trim() };
      for (const line of log.stdout.split('\n').filter(Boolean)) {
        const [sha, when] = line.split(' ');
        const dir = gitVersion(['-C', checkout], sha, 'skills/' + name + '/', name, git, temp);
        if (dir) cands.push({ dir, from: 'commit ' + sha.slice(0, 12) + ' in ' + checkout, when: Date.parse(when) });
      }
    }
    const seen = new Set([folderDigest(theirs, false)]);
    const scored = cands
      .sort((a, b) => a.when - b.when)
      .filter((c) => { const d = folderDigest(c.dir, false); if (seen.has(d)) return false; seen.add(d); return true; })
      .map((c) => ({ ...c, changed_lines: lineDistance(mine, c.dir) }));
    if (!scored.length) {
      return { ok: false, ...found, error: 'no earlier upstream version of ' + name + ' was found, so a three-way merge is not possible' };
    }
    best = [...scored].sort((a, b) => a.changed_lines - b.changed_lines || a.when - b.when)[0];
    return {
      ok: true,
      ...found,
      base: best.dir,
      base_temporary: temp.includes(best.dir),
      base_source: 'heuristic',
      why: 'heuristic match: closest to your copy is ' + best.from + ', ' + best.changed_lines + ' changed lines.',
      candidates: scored.map((c) => ({ from: c.from, dir: c === best || !temp.includes(c.dir) ? c.dir : null, changed_lines: c.changed_lines })),
    };
  } finally {
    for (const d of temp) if (d !== best?.dir) rmSync(d, { recursive: true, force: true });
  }
}

export function hasConflictMarkers(text) {
  return /^(<{7}|>{7})( |$)/m.test(text);
}

function stripFencedCodeBlocks(md) {
  const out = [];
  let fence = null;
  for (const line of md.split(/\r?\n/)) {
    const m = /^\s*(`{3,}|~{3,})/.exec(line);
    if (m) {
      if (!fence) fence = { ch: m[1][0], len: m[1].length };
      else if (m[1][0] === fence.ch && m[1].length >= fence.len && /^\s*(?:`{3,}|~{3,})\s*$/.test(line)) fence = null;
      continue;
    }
    if (!fence) out.push(line);
  }
  return out.join('\n');
}

export function checkSkill(dir) {
  const problems = [];
  const md = join(dir, 'SKILL.md');
  const mdLst = lstatSync(md, { throwIfNoEntry: false });
  if (!mdLst) return { ok: false, problems: ['no SKILL.md'] };
  if (mdLst.isSymbolicLink() || !mdLst.isFile()) return { ok: false, problems: ['SKILL.md must be a regular file'] };
  const text = readFileSync(md, 'utf8');
  if (hasConflictMarkers(text)) problems.push('SKILL.md still has conflict markers');
  const fm = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (!fm) problems.push('SKILL.md has no frontmatter block');
  else {
    if (!/^name:\s*\S/m.test(fm[1])) problems.push('frontmatter has no name');
    if (!/^description:/m.test(fm[1])) problems.push('frontmatter has no description');
  }
  const prose = stripFencedCodeBlocks(text);
  for (const m of prose.matchAll(/\((scripts\/[^)\s]+|references\/[^)\s]+)\)|`((?:scripts|references)\/[^`\s]+)`/g)) {
    const rawRef = m[1] || m[2];
    const cleanRef = rawRef.split(/[?#]/)[0];
    if (!cleanRef || /[<>*]|\.\.\./.test(cleanRef)) continue;
    const target = join(dir, cleanRef);
    if (!assertInside(dir, target)) {
      problems.push('SKILL.md reference ' + cleanRef + ' escapes the skill folder');
    } else if (!existsSync(target)) {
      problems.push('SKILL.md names ' + cleanRef + ', which is not in the folder');
    }
  }
  const findGitEntries = (d, rel = '') => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      const r = rel ? rel + '/' + name : name;
      if (name === '.git') {
        problems.push(r + ' is not allowed inside a skill folder');
        continue;
      }
      const s = lstatSync(p, { throwIfNoEntry: false });
      if (s && !s.isSymbolicLink() && s.isDirectory()) findGitEntries(p, r);
    }
  };
  findGitEntries(dir);
  const all = scanSkillFiles(dir);
  for (const rel of linksOf(all)) problems.push(rel + ' is a symlink; replace it with the file it points to');
  for (const [rel] of all) if (rel.endsWith('.new')) problems.push(rel + ' is a conflict sidecar: fold what you want into ' + rel.slice(0, -4) + ' and delete it');
  for (const [rel] of all) if (rel.endsWith('.removed')) problems.push(rel + ' marks a file one side removed and the other changed: keep or delete ' + rel.slice(0, -8) + ', then delete the note');
  for (const [rel, sig] of all) {
    if (rel !== 'SKILL.md' && !sig.startsWith('link:') && isText(join(dir, rel)) && hasConflictMarkers(readFileSync(join(dir, rel), 'utf8'))) {
      problems.push(rel + ' still has conflict markers');
    }
  }
  return { ok: problems.length === 0, problems };
}

export function digestSkill(dir) {
  if (!dir || !existsSync(join(dir, 'SKILL.md'))) return { ok: false, error: 'no skill folder with SKILL.md at ' + dir };
  return { ok: true, yours_digest: folderDigest(dir), tree_digest: gskillsTreeDigest(dir) };
}

export function auditCandidateLayer1(liveDir, candidateDir) {
  const baseInput = loadSkillPath(liveDir);
  const candInput = loadSkillPath(candidateDir);
  const l1 = auditLayer1(baseInput, candInput);
  return {
    safe: l1.safe,
    findings: l1.findings ?? [],
    rules: [...new Set((l1.findings ?? []).map((f) => f.rule).filter(Boolean))].slice(0, 8),
    summary: l1.safe ? null : formatFindingSummary({ safe: false, layer_decided: 'layer1', findings: l1.findings ?? [] }),
  };
}

export function validateMergedCandidate({ liveDir, mergedDir, expectedYoursTreeDigest = null, expectedYoursModeDigest = null }) {
  if (!liveDir || !existsSync(join(liveDir, 'SKILL.md'))) {
    return { ok: false, code: 'GSKILLS_SYNC_APPLY_STALE', error: 'live installed skill is missing at ' + liveDir };
  }
  if (lstatSync(liveDir).isSymbolicLink()) {
    return { ok: false, code: 'GSKILLS_USAGE', error: 'live installed skill is a symlink at ' + liveDir };
  }
  const mergedLst = mergedDir ? lstatSync(mergedDir, { throwIfNoEntry: false }) : null;
  if (!mergedLst || mergedLst.isSymbolicLink() || !mergedLst.isDirectory()) {
    return { ok: false, code: 'GSKILLS_USAGE', error: 'merged candidate must be a regular directory (not a symlink) at ' + mergedDir };
  }
  const liveTree = gskillsTreeDigest(liveDir);
  const liveMode = folderDigest(liveDir);
  if (expectedYoursTreeDigest && liveTree !== expectedYoursTreeDigest) {
    return { ok: false, code: 'GSKILLS_SYNC_APPLY_STALE', error: 'live skill changed since merge was prepared', expected: expectedYoursTreeDigest, actual: liveTree };
  }
  if (expectedYoursModeDigest && liveMode !== expectedYoursModeDigest) {
    return { ok: false, code: 'GSKILLS_SYNC_APPLY_STALE', error: 'live skill changed since merge was prepared', expected: expectedYoursModeDigest, actual: liveMode };
  }
  const check = checkSkill(mergedDir);
  if (!check.ok) {
    return { ok: false, code: 'GSKILLS_SYNC_VERIFY_FAILED', error: 'merged skill failed checkSkill', problems: check.problems };
  }
  const safety = auditCandidateLayer1(liveDir, mergedDir);
  if (!safety.safe) {
    return { ok: false, code: 'GSKILLS_MINE_SAFETY_BLOCKED', error: 'merged skill blocked by Layer-1 safety check: ' + safety.summary, safety };
  }
  return {
    ok: true,
    code: null,
    yours_tree_digest: liveTree,
    yours_digest: liveMode,
    merged_tree_digest: gskillsTreeDigest(mergedDir),
    merged_mode_digest: folderDigest(mergedDir),
    safety,
  };
}

// Pre-materializes immutable evidence (<evidenceDir>/{base,yours,theirs,evidence.json})
// and disposable Stage-2 workdir (<workDir>/<skill>/{base,yours,theirs,merged}/)
// BEFORE temporary upstream trees are cleaned up.
export function materializeConflictWorkdir({ workDir, evidenceDir, skill, mineDir, baseDir = null, theirsDir, git = gitRun }) {
  if (!validSkillName(skill)) throw new Error('invalid skill name: ' + skill);
  const skillWork = join(workDir, skill);
  mkdirSync(skillWork, { recursive: true, mode: 0o700 });
  try { chmodSync(workDir, 0o700); chmodSync(skillWork, 0o700); } catch {}

  const copyTree = (src, dest, isRepoTree = false) => {
    rmSync(dest, { recursive: true, force: true });
    if (!src || !existsSync(src)) return false;
    mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
    cpSync(src, dest, {
      recursive: true,
      dereference: false,
      ...(isRepoTree ? { filter: repoSkillCopyFilter(src) } : {}),
    });
    return true;
  };

  const workYours = join(skillWork, 'yours');
  const workBase = join(skillWork, 'base');
  const workTheirs = join(skillWork, 'theirs');
  const workMerged = join(skillWork, 'merged');
  rmSync(workMerged, { recursive: true, force: true });
  rmSync(sidecarPath(workMerged), { force: true });

  copyTree(mineDir, workYours, false);
  const hasBase = copyTree(baseDir, workBase, false);
  copyTree(theirsDir, workTheirs, true);

  const mergeResult = mergeSkill(workYours, hasBase ? workBase : '--no-base', workTheirs, workMerged, { git });

  const yoursTreeDigest = existsSync(join(workYours, 'SKILL.md')) ? gskillsTreeDigest(workYours) : null;
  const baseTreeDigest = hasBase && existsSync(join(workBase, 'SKILL.md')) ? gskillsTreeDigest(workBase) : null;
  const theirsTreeDigest = existsSync(join(workTheirs, 'SKILL.md')) ? gskillsTreeDigest(workTheirs) : null;

  let writtenEvidenceDir = null;
  if (evidenceDir) {
    writtenEvidenceDir = evidenceDir;
    if (!existsSync(join(evidenceDir, 'evidence.json'))) {
      mkdirSync(evidenceDir, { recursive: true, mode: 0o700 });
      try { chmodSync(evidenceDir, 0o700); } catch {}
      copyTree(workYours, join(evidenceDir, 'yours'), false);
      if (hasBase) copyTree(workBase, join(evidenceDir, 'base'), false);
      copyTree(workTheirs, join(evidenceDir, 'theirs'), false);
      writeFileSync(
        join(evidenceDir, 'evidence.json'),
        JSON.stringify(
          {
            schema_version: 1,
            skill,
            yours_sha256: yoursTreeDigest,
            yours_mode_sha256: existsSync(join(workYours, 'SKILL.md')) ? folderDigest(workYours) : null,
            base_sha256: baseTreeDigest,
            theirs_sha256: theirsTreeDigest,
            theirs_mode_sha256: existsSync(join(workTheirs, 'SKILL.md')) ? folderDigest(workTheirs, true) : null,
            theirs_sidecar_sha256: existsSync(join(workTheirs, 'SKILL.md')) ? folderDigest(workTheirs, false) : null,
            has_base: hasBase,
            conflicts: mergeResult.conflicts ?? [],
            created_at: new Date().toISOString(),
          },
          null,
          2,
        ) + '\n',
        { mode: 0o600 },
      );
    }
  }

  return {
    ok: true,
    skill,
    work_dir: skillWork,
    evidence_dir: writtenEvidenceDir,
    has_base: hasBase,
    yours_sha256: yoursTreeDigest,
    yours_mode_sha256: existsSync(join(workYours, 'SKILL.md')) ? folderDigest(workYours) : null,
    base_sha256: baseTreeDigest,
    theirs_sha256: theirsTreeDigest,
    merge: mergeResult,
  };
}

export const COPY_STATES = Object.freeze([
  'identical_shadow',
  'local_ahead',
  'upstream_ahead',
  'diverged',
  'local_only',
  'locked_upstream',
]);

export const LOCKED_UPSTREAM_FALLBACK = Object.freeze([
  'academic-verify',
  'archive-crawler',
  'article-enrichment',
  'ask-user',
  'blog-ingest',
  'brain-pdf',
  'briefing',
  'bulk-ingestion',
  'citation-graph-ingest',
  'cold-start',
  'company-brainify',
  'conversation-archive',
  'cron-scheduler',
  'cross-modal-review',
  'daily-task-manager',
  'daily-task-prep',
  'fact-check',
  'meeting-ingestion',
  'perplexity-research',
  'reports',
  'research-compendium',
  'strategic-reading',
  'two-tier-extraction',
  'voice-note-ingest',
  'webhook-transforms',
]);

function parseLockedRegistryDoc(doc, filePath) {
  if (Array.isArray(doc)) {
    if (!doc.every((s) => typeof s === 'string' && validSkillName(s))) {
      return { ok: false, error: 'invalid skill list in ' + filePath };
    }
    return { ok: true, skills: new Set(doc) };
  }
  if (!doc || typeof doc !== 'object') {
    return { ok: false, error: 'expected JSON array or object in ' + filePath };
  }
  for (const key of ['locked', 'locked_skills', 'skills']) {
    const val = doc[key];
    if (Array.isArray(val)) {
      if (!val.every((s) => typeof s === 'string' && validSkillName(s))) {
        return { ok: false, error: 'invalid ' + key + ' array in ' + filePath };
      }
      return { ok: true, skills: new Set(val) };
    }
    if (key === 'skills' && val && typeof val === 'object') {
      const out = new Set();
      for (const [slug, entry] of Object.entries(val)) {
        if (!validSkillName(slug)) continue;
        if (entry === true || entry?.locked === true || (entry?.disposition === 'move' && entry?.maintained_in !== 'gskills')) {
          out.add(slug);
        }
      }
      return { ok: true, skills: out };
    }
  }
  return { ok: false, error: 'unrecognized locked-upstream registry shape in ' + filePath };
}

// Read-only loader for locked upstream GBrain-origin skills. Consumes the
// optional locked-upstream-skills.json registry under config/ when present
// (failing closed if invalid), falls back to coverage/gbrain-skills.json in a
// checkout, and falls back to the built-in list on standalone installs.
export function loadLockedUpstreamSkills({ gskills = null, lockedSkillsFile = null, repoRoot = null } = {}) {
  const selfRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const registryCandidates = [];
  if (lockedSkillsFile) registryCandidates.push({ path: lockedSkillsFile, strict: true, source: 'explicit' });
  if (gskills) {
    registryCandidates.push({ path: join(gskills, 'config', 'locked-upstream-skills.json'), strict: true, source: 'home-config' });
    registryCandidates.push({ path: join(gskills, 'app', 'config', 'locked-upstream-skills.json'), strict: true, source: 'app-config' });
  }
  const baseRoot = repoRoot ? resolve(repoRoot) : selfRoot;
  registryCandidates.push({ path: join(baseRoot, 'config', 'locked-upstream-skills.json'), strict: true, source: 'repo-config' });
  registryCandidates.push({ path: join(baseRoot, 'coverage', 'gbrain-skills.json'), strict: false, source: 'coverage' });

  for (const cand of registryCandidates) {
    const lst = lstatSync(cand.path, { throwIfNoEntry: false });
    if (!lst) continue;
    if (lst.isSymbolicLink() || !lst.isFile()) {
      if (cand.strict) return { ok: false, error: 'locked upstream registry is not a regular file: ' + cand.path, skills: new Set(), source: cand.source, path: cand.path };
      continue;
    }
    let raw;
    try { raw = readFileSync(cand.path, 'utf8'); } catch (e) {
      if (cand.strict) return { ok: false, error: 'could not read locked upstream registry ' + cand.path + ': ' + (e?.message ?? String(e)), skills: new Set(), source: cand.source, path: cand.path };
      continue;
    }
    let doc;
    try { doc = JSON.parse(raw); } catch (e) {
      if (cand.strict) return { ok: false, error: 'invalid JSON in locked upstream registry ' + cand.path + ': ' + (e?.message ?? String(e)), skills: new Set(), source: cand.source, path: cand.path };
      continue;
    }
    const parsed = parseLockedRegistryDoc(doc, cand.path);
    if (!parsed.ok) {
      if (cand.strict) return { ok: false, error: parsed.error, skills: new Set(), source: cand.source, path: cand.path };
      continue;
    }
    return { ok: true, skills: parsed.skills, source: cand.source, path: cand.path };
  }
  return { ok: true, skills: new Set(LOCKED_UPSTREAM_FALLBACK), source: 'builtin-fallback', path: null };
}

// Computes gskillsTreeDigest for a git tree purely in memory (zero temp files,
// zero filesystem writes) so read-only reconcile status never touches disk.
function gitTreeDigestReadOnly(repoArgs, rev, git) {
  const ls = git([...repoArgs, 'ls-tree', '-r', '-z', rev]);
  if (ls.status !== 0) return null;
  const entries = ls.stdout.split('\0').filter(Boolean);
  if (!entries.length) return null;
  const out = {};
  let hasSkillMd = false;
  for (const line of entries) {
    const m = /^(100644|100755|120000) blob (\w+)\t(.+)$/s.exec(line);
    if (!m) return null;
    const [, mode, blob, relPath] = m;
    const base = basename(relPath);
    if (mode !== '120000' && JUNK.has(base)) continue;
    const data = git([...repoArgs, 'cat-file', 'blob', blob], 'buffer');
    if (data.status !== 0) return null;
    if (mode === '120000') {
      out['\0link:' + relPath] = data.stdout.toString('utf8');
    } else {
      if (relPath === 'SKILL.md') hasSkillMd = true;
      out[relPath] = sha256(data.stdout);
    }
  }
  if (!hasSkillMd) return null;
  return sha256(JSON.stringify(Object.entries(out).sort()));
}

function recordedBaseDigestReadOnly(gskills, name, git) {
  if (!existsSync(join(gskills, 'mine', '.git'))) return { state: 'absent', digest: null, sha: null };
  const ref = checkGitRef(gskills, 'refs/gskills/base/' + name, git);
  if (ref.state !== 'present') return { state: ref.state, digest: null, sha: null, error: ref.error };
  const recs = git([...mineRepo(gskills), 'cat-file', 'blob', 'refs/gskills/records:records.json']);
  if (recs.status !== 0) return { state: 'absent', digest: null, sha: null };
  let rec = null;
  try { rec = JSON.parse(recs.stdout).skills?.[name]; } catch {}
  if (rec?.base_ref?.commit !== ref.sha) return { state: 'absent', digest: null, sha: null };
  const digest = gitTreeDigestReadOnly(mineRepo(gskills), ref.sha, git);
  return digest ? { state: 'present', digest, sha: ref.sha } : { state: 'absent', digest: null, sha: null };
}

function dirHasSkill(dir) {
  if (!dir) return false;
  const st = lstatSync(dir, { throwIfNoEntry: false });
  if (!st || !st.isDirectory()) return false;
  const sm = lstatSync(join(dir, 'SKILL.md'), { throwIfNoEntry: false });
  return Boolean(sm && !sm.isSymbolicLink() && sm.isFile());
}

function readJsonReadOnly(p) {
  try {
    const lst = lstatSync(p, { throwIfNoEntry: false });
    if (!lst || lst.isSymbolicLink() || !lst.isFile()) return null;
    return JSON.parse(readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
}

// Strictly write-free 3-root copy classifier extending findCopies().
// Classifies copies across Root 1 (workshop), Root 2 ($GSKILLS_HOME/skills +
// external host/workspace copies), and Root 3 ($GSKILLS_HOME/app/skills) into:
//   identical_shadow | local_ahead | upstream_ahead | diverged | local_only | locked_upstream
// (plus 'clean' for an unedited Root 2 primary copy matching Root 3).
// NEVER classifies $GSKILLS_HOME/skills/<slug> itself as identical_shadow.
export function classifyCopies(
  name,
  {
    gskills = defaultHome(),
    git = gitRun,
    externalCopies = [],
    state = undefined,
    manifest = undefined,
    lockedSkills = null,
    repoRoot = null,
  } = {},
) {
  if (!validSkillName(name)) {
    return { ok: false, error: 'invalid skill name (expected lowercase slug like my-skill): ' + String(name) };
  }
  const skillsRoot = join(gskills, 'skills');
  const appSkillsRoot = join(gskills, 'app', 'skills');
  const workshopRoot = join(gskills, 'workshop');
  const installedDir = join(skillsRoot, name);
  const upstreamDir = join(appSkillsRoot, name);
  const workshopDir = join(workshopRoot, name);
  if (
    !assertInside(skillsRoot, installedDir) ||
    !assertInside(appSkillsRoot, upstreamDir) ||
    !assertInside(workshopRoot, workshopDir)
  ) {
    return { ok: false, error: 'skill path escapes expected install root' };
  }

  let lockedSet = lockedSkills;
  if (!(lockedSet instanceof Set)) {
    const loaded = loadLockedUpstreamSkills({ gskills, repoRoot });
    if (!loaded.ok) return { ok: false, error: loaded.error };
    lockedSet = loaded.skills;
  }
  const isLocked = lockedSet.has(name);

  const hasInstalled = dirHasSkill(installedDir);
  const hasUpstream = dirHasSkill(upstreamDir);
  const hasWorkshop = dirHasSkill(workshopDir);

  const installedDigest = hasInstalled ? gskillsTreeDigest(installedDir) : null;
  const upstreamDigest = hasUpstream ? gskillsTreeDigest(upstreamDir) : null;
  const workshopDigest = hasWorkshop ? gskillsTreeDigest(workshopDir) : null;

  const loadedState = state !== undefined ? state : readJsonReadOnly(join(gskills, 'state.json'));
  const loadedManifest = manifest !== undefined
    ? manifest
    : (readJsonReadOnly(join(gskills, 'release-manifest.json')) ?? readJsonReadOnly(join(gskills, 'app', 'gskills-manifest.json')));

  const manifestEntry = Array.isArray(loadedManifest?.skills)
    ? loadedManifest.skills.find((s) => s?.name === name) ?? null
    : null;
  const manifestDigest = typeof manifestEntry?.distribution_digest === 'string' ? manifestEntry.distribution_digest : null;
  const stateSkillEntry = loadedState?.skills?.[name];
  const hasExplicitBase = Boolean(
    stateSkillEntry &&
    typeof stateSkillEntry === 'object' &&
    Object.prototype.hasOwnProperty.call(stateSkillEntry, 'base'),
  );
  const stateExplicitBase = hasExplicitBase
    ? (typeof stateSkillEntry.base === 'string' && stateSkillEntry.base ? stateSkillEntry.base : null)
    : undefined;
  const stateSkillDigest = typeof stateSkillEntry === 'string'
    ? stateSkillEntry
    : (typeof stateSkillEntry?.digest === 'string' ? stateSkillEntry.digest : null);

  const recBase = recordedBaseDigestReadOnly(gskills, name, git);
  let baseDigest = null;
  let baseSource = null;
  if (recBase.state === 'present' && recBase.digest) {
    baseDigest = recBase.digest;
    baseSource = 'recorded';
  } else if (hasExplicitBase) {
    if (stateExplicitBase) {
      baseDigest = stateExplicitBase;
      baseSource = 'state-base';
    }
  } else if (stateSkillDigest) {
    baseDigest = stateSkillDigest;
    baseSource = 'state';
  } else if (manifestDigest && upstreamDigest && manifestDigest === upstreamDigest) {
    baseDigest = manifestDigest;
    baseSource = 'manifest';
  }

  const classifyAgainstUpstream = (copyDigest, { isPrimary, winnerDigest }) => {
    // External copies matching the installed winner are always identical shadows.
    // $GSKILLS_HOME/skills/<slug> itself is NEVER an identical shadow.
    if (!isPrimary && winnerDigest && copyDigest === winnerDigest) {
      return { state: 'identical_shadow', reason: 'matches installed winner byte-for-byte', proposable: false };
    }
    if (!hasUpstream) {
      return { state: 'local_only', reason: 'no Root 3 upstream release copy exists in app/skills', proposable: false };
    }
    if (copyDigest === upstreamDigest) {
      if (isPrimary) {
        return { state: 'clean', reason: 'matches verified Root 3 release reference', proposable: false };
      }
      return { state: 'identical_shadow', reason: 'matches Root 3 release reference byte-for-byte', proposable: false };
    }
    if (isLocked) {
      return { state: 'locked_upstream', reason: 'upstream-locked GBrain skill; edit upstream in GBrain instead of proposing locally', proposable: false };
    }
    if (baseDigest) {
      if (copyDigest !== baseDigest && upstreamDigest === baseDigest) {
        return { state: 'local_ahead', reason: 'local edits ahead of Root 3 release base', proposable: true };
      }
      if (copyDigest === baseDigest && upstreamDigest !== baseDigest) {
        return { state: 'upstream_ahead', reason: 'Root 3 release moved ahead while local copy matches installed base', proposable: false };
      }
      return { state: 'diverged', reason: 'both local copy and Root 3 release changed since common base', proposable: true };
    }
    return { state: 'diverged', reason: 'differs from Root 3 release without a verified common base', proposable: true };
  };

  // Winner used for external shadow comparison: primary installed Root 2 copy
  // if present, otherwise Root 3 upstream copy.
  const winnerDigest = installedDigest ?? upstreamDigest;
  const winnerDir = hasInstalled ? installedDir : (hasUpstream ? upstreamDir : null);

  const copies = [];
  let primaryState = hasInstalled ? 'clean' : (hasUpstream ? 'upstream_only' : 'absent');

  if (hasInstalled) {
    const cls = classifyAgainstUpstream(installedDigest, { isPrimary: true, winnerDigest });
    primaryState = cls.state;
    copies.push({
      skill: name,
      root_tier: 'root2_installed',
      root_kind: 'installed',
      dir: installedDir,
      digest: installedDigest,
      state: cls.state,
      reason: cls.reason,
      is_primary: true,
      is_locked_upstream: isLocked,
      is_openclaw: false,
      proposable: cls.proposable,
    });
  }

  if (hasWorkshop) {
    const cls = classifyAgainstUpstream(workshopDigest, { isPrimary: false, winnerDigest });
    copies.push({
      skill: name,
      root_tier: 'root1_workshop',
      root_kind: 'workshop',
      dir: workshopDir,
      digest: workshopDigest,
      state: cls.state,
      reason: cls.reason,
      is_primary: false,
      is_locked_upstream: isLocked,
      is_openclaw: false,
      proposable: cls.proposable,
    });
  }

  const seenDirs = new Set();
  for (const p of [installedDir, upstreamDir, workshopDir]) {
    try { seenDirs.add(realpathSync(p)); } catch { seenDirs.add(resolve(p)); }
  }

  for (const ext of externalCopies ?? []) {
    if (!ext?.dir) continue;
    let real;
    try { real = realpathSync(ext.dir); } catch { continue; }
    if (!dirHasSkill(real)) continue;
    if (seenDirs.has(real)) continue;
    seenDirs.add(real);
    const extDigest = gskillsTreeDigest(real);
    const cls = classifyAgainstUpstream(extDigest, { isPrimary: false, winnerDigest });
    copies.push({
      skill: name,
      root_tier: 'root2_external',
      root_kind: ext.kind ?? 'external',
      label: ext.label ?? null,
      dir: ext.dir,
      resolved_dir: real,
      digest: extDigest,
      state: cls.state,
      reason: cls.reason,
      is_primary: false,
      is_locked_upstream: isLocked,
      is_openclaw: Boolean(ext.openclaw || ext.kind === 'openclaw'),
      proposable: cls.proposable,
    });
  }

  const counts = {
    identical_shadow: 0,
    local_ahead: 0,
    upstream_ahead: 0,
    diverged: 0,
    local_only: 0,
    locked_upstream: 0,
    clean: 0,
  };
  for (const c of copies) {
    if (c.state in counts) counts[c.state]++;
  }

  return {
    ok: true,
    skill: name,
    is_locked_upstream: isLocked,
    primary_state: primaryState,
    winner_dir: winnerDir,
    winner_digest: winnerDigest,
    base_digest: baseDigest,
    base_source: baseSource,
    roots: {
      root1_workshop: hasWorkshop ? { dir: workshopDir, digest: workshopDigest } : null,
      root2_installed: hasInstalled ? { dir: installedDir, digest: installedDigest } : null,
      root3_upstream: hasUpstream ? { dir: upstreamDir, digest: upstreamDigest, manifest_digest: manifestDigest } : null,
    },
    copies,
    counts,
  };
}

export function main(argv = process.argv.slice(2)) {
  if (argv.includes('-h') || argv.includes('--help')) {
    console.log(USAGE);
    return 0;
  }
  const [cmd, ...rest] = argv;
  let checkout = null;
  const pos = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--checkout') {
      if (cmd !== 'find') { console.error('--checkout is only valid with find'); return 2; }
      const val = rest[++i];
      if (!val || val.startsWith('-')) { console.error('missing value for --checkout'); return 2; }
      checkout = val;
    } else if (a === '--no-base' && cmd === 'merge' && pos.length === 1) {
      pos.push(a);
    } else if (a.startsWith('-')) {
      console.error('unknown option: ' + a + '\n' + USAGE);
      return 2;
    } else {
      pos.push(a);
    }
  }
  try {
    let out;
    if (cmd === 'merge' && pos.length === 4) out = mergeSkill(pos[0], pos[1], pos[2], pos[3], { strictBase: true });
    else if (cmd === 'check' && pos.length === 1) out = checkSkill(pos[0]);
    else if (cmd === 'digest' && pos.length === 1) out = digestSkill(pos[0]);
    else if (cmd === 'sidecar' && pos.length === 2) out = writeSidecar(pos[0], pos[1]);
    else if (cmd === 'find' && pos.length === 1) out = findCopies(pos[0], { checkout });
    else { console.error(USAGE); return 2; }
    console.log(JSON.stringify(out, null, 2));
    return out.ok ? 0 : 1;
  } catch (e) {
    console.log(JSON.stringify({ ok: false, error: e?.message || String(e) }, null, 2));
    return 1;
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
