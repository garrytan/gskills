import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { installPlugin, removePlugin } from '../install/claude.mjs';
import { refreshPluginHosts } from '../install/plugin-host.mjs';
import { catalogFor, listHarnesses } from '../install/harnesses.mjs';
import { GskillsError } from '../install/errors.mjs';
import { findGbrain, Gbrain } from '../install/gbrain.mjs';
import { usesLocalResolver } from '../install/profile.mjs';
import { takeLock } from '../install/main.mjs';
import { parseFrontmatter, readJson, sha256, writeJson } from '../install/util.mjs';
import { CHECK_VERSION, KEYS_VERSION, printable } from '../load-check.mjs';
import { sourceOf } from './updates.mjs';
import { cachePaths, fetchSource } from './fetch.mjs';
import { indexStandalone, resolverRuntime } from '../install/resolver.mjs';
import { catalogStatus } from '../core/resolver.js';
import { editHermesConfigFile, inspectHermesConfig } from '../core/hooks.js';
import { resolveHermesTarget } from '../install/hermes-profile.mjs';
import { standaloneDirs, CODEX_DIRS, HERMES_DIRS, configValue, destination, folderDigest, followPaths, gbrainDoc, heldOut, isDir, JOURNAL_DAYS, lockStale, MARKET, readRecords, reapplyReplaced, releaseCopy, stable, writeRecords } from './follows.mjs';
import { gitFor, objectInfo, readObjects } from './git.mjs';
import { captureEdits, driftError, findEdits } from './edits.mjs';
import { otherSkillNames, placeFiles } from './place.mjs';
import { defaultPlugin } from './review.mjs';
import { appendRecord, optMemoryPath } from '../gate/opt-memory.mjs';
import { auditAndRecordSkillDiff, buildSkillDiffOutcomeRecord, recordSkillDiffOutcome, resolveSafetyAuditConfig } from '../gate/safety-diff.mjs';

// Following a source: the plan a person says yes to, and the transaction that
// applies it. Every followed source is one record; the Claude Code
// marketplace and the Codex folder are rebuilt whole from the records under
// one follow lock, so two follows can't lose each other's skills. Each
// transaction has a journal of its own under ~/.gskills/follow/journal, never
// the installer's, so --resume and --undo here never touch an install.

export const HARNESSES = listHarnesses({ follow: true }).map((h) => h.id);
export const DIRS_MAX = 32;
const RESERVED = /^(?:gsk|gskills.*|anthropic-skills)$/;
const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const LOCK_WAIT_MS = 60_000;
const STEPS = ['records', 'replace', 'claude', 'codex', 'hermes', 'refresh', 'verify'];
const DAY = 86_400_000;

const digestOf = (v) => sha256(stable(v));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The review id: stable for one fetched state of one selection of a source.
export const reviewId = (identity, commit, ref, sub) => sha256(JSON.stringify([identity, commit, ref ?? null, sub ?? null])).slice(0, 16);

const asList = (v) => (Array.isArray(v) ? v.map(String) : typeof v === 'string' && v.trim() ? v.split(',').map((d) => d.trim()).filter(Boolean) : []);
export const codexDirs = (paths) => usesLocalResolver(readJson(paths.state, {})) ? [paths.skills, ...(isDir(path.join(paths.gskills, 'followed', 'skills')) ? [path.join(paths.gskills, 'followed', 'skills')] : [])] : asList(configValue(gbrainDoc(paths), CODEX_DIRS));
export const hermesDirs = (paths) => usesLocalResolver(readJson(paths.state, {})) ? [paths.skills, ...(isDir(path.join(paths.gskills, 'hermes-followed', 'skills')) ? [path.join(paths.gskills, 'hermes-followed', 'skills')] : [])] : asList(configValue(gbrainDoc(paths), HERMES_DIRS));

export const destinationText = (d, { standalone = false, configFile = null } = {}) => {
  if (!d.router && !d.embedding) {
    if (standalone) return 'none: the local standalone skill router and embedder are off' + (configFile ? ' (' + configFile + ')' : '') + ', so gskills sends no skill text off this machine';
    return 'none: GBrain\'s skill router and skill vectors are off, so no skill text leaves this machine';
  }
  const where = standalone && configFile ? ' via ' + configFile : '';
  return [
    d.router && d.router.sends + ' to the ' + (standalone ? 'local standalone ' : '') + 'skill router (' + (d.router.model ?? 'its default model') + (d.router.base_url ? ' at ' + d.router.base_url : '') + where + ')',
    d.embedding && d.embedding.sends + ' to the embedder (' + d.embedding.model + (d.embedding.base_url ? ' at ' + d.embedding.base_url : '') + ')',
  ].filter(Boolean).join('; ');
};

// The skill a Codex skill id resolves to today, by GBrain's rule: the folders
// in its list in order (without the followed folder), then Codex's own and the
// shared agents folder, each searched breadth first, and the first skill
// holding a frontmatter name wins.
export function codexWinners(paths, fp, state) {
  const roots = [...codexDirs(paths).filter((d) => path.resolve(d) !== fp.codexSkills), path.join(paths.codex, 'skills'), path.join(paths.home, '.agents', 'skills')];
  const ids = new Map();
  let seen = 0;
  for (const root of roots) {
    const queue = [root];
    while (queue.length && seen < 20_000) {
      const dir = queue.shift();
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1)); } catch { continue; }
      for (const e of entries) {
        if (!e.isDirectory() || e.name.startsWith('.')) continue;
        seen++;
        const folder = path.join(dir, e.name);
        const md = path.join(folder, 'SKILL.md');
        if (!fs.existsSync(md)) { queue.push(folder); continue; }
        let id = e.name;
        try { id = String(parseFrontmatter(fs.readFileSync(md, 'utf8'))?.name ?? e.name); } catch {}
        if (ids.has(id)) continue;
        const gskills = path.dirname(folder) === paths.skills && releaseCopy(paths, state, e.name);
        ids.set(id, { id, folder, owner: gskills ? 'gskills' : 'personal', name: e.name });
      }
    }
  }
  return ids;
}

// The plan for one follow: which skills load where, what they replace, the
// plugin name and version, where their text goes, and the digest of all of it
// plus the installed state it changes. Conflicts stop it here, before any yes.
export function planFollow({ source, fetched, review, opts = {}, env = process.env }) {
  const fp = followPaths(env);
  const paths = fp;
  const state = readJson(paths.state, null);
  const records = readRecords(fp);
  const key = source.id;
  const prior = records.sources[key] ?? null;
  const installed = Object.keys(state?.harnesses ?? {}).filter((h) => HARNESSES.includes(h));
  const usage = (msg, fix) => new GskillsError('GSKILLS_USAGE', msg + ' Nothing was changed.', { fix });
  for (const h of opts.harness ?? []) if (!HARNESSES.includes(h)) throw usage('--harness takes claude-code, codex, or hermes, not ' + printable(h) + '.', 'gskills follow <source> --harness claude-code,codex,hermes');
  const harnesses = installed.filter((h) => !opts.harness?.length || opts.harness.includes(h));
  if (!harnesses.length) throw usage('gskills is installed for ' + (installed.length ? installed.join(' and ') : 'no harness that loads followed skills') + (opts.harness?.length ? ', not ' + opts.harness.join(' or ') : '') + '. Following loads skills into Claude Code, Codex, and Hermes Agent.', 'install.mjs --harness claude-code,codex,hermes   (from a gskills checkout), then follow again');

  const names = fetched.skills.map((s) => s.name);
  for (const n of [...(opts.only ?? []), ...(opts.skip ?? [])]) if (!names.includes(n)) throw usage(printable(n) + ' is not a skill in this source. Its skills: ' + names.map(printable).join(', ') + '.', 'gskills follow <source> --dry-run   (lists them)');
  const dup = names.filter((n, i) => names.indexOf(n) !== i);
  const verdicts = review.skills.map((v, i) => ({ ...v, name: names[i] }));
  const chosen = verdicts.filter((v) => (!opts.only?.length || opts.only.includes(v.name)) && !(opts.skip ?? []).includes(v.name) && !(opts.hold ?? []).includes(v.name));
  const selected = chosen.filter((v) => v.verdict === 'loads');
  if (dup.some((n) => selected.some((v) => v.name === n))) throw new GskillsError('GSKILLS_FOLLOW_NAME_TAKEN', 'This source has more than one skill named ' + [...new Set(dup)].map(printable).join(', ') + ', and one plugin can hold only one of each. Nothing was changed.', { fix: 'Follow one plugin of the source at a time with --path <plugin folder>, or leave the repeats out with --skip.' });
  if ((opts.replace ?? []).length && !harnesses.includes('codex') && !harnesses.includes('hermes')) throw usage('--replace sets a gskills skill aside for Codex or Hermes, and this follow loads into neither.', 'gskills follow <source> without --replace');
  if ((opts.replace ?? []).length && harnesses.includes('hermes') && !harnesses.includes('codex') && state?.harnesses?.codex) {
    throw usage('--replace sets the shared gskills skill aside, which would remove it from Codex too.', 'gskills follow <source> --harness codex,hermes --replace ...   (or drop --replace)');
  }
  if ((opts.replace ?? []).length && harnesses.includes('codex') && !harnesses.includes('hermes') && state?.harnesses?.hermes) {
    throw usage('--replace sets the shared gskills skill aside, which would remove it from Hermes too.', 'gskills follow <source> --harness codex,hermes --replace ...   (or drop --replace)');
  }
  for (const n of opts.replace ?? []) if (!selected.some((v) => v.name === n)) throw usage('--replace ' + printable(n) + ' names no skill this follow loads.', 'gskills follow <source> --replace <a skill it loads>');

  const others = Object.entries(records.sources).filter(([k]) => k !== key && k !== opts.replacing?.id);
  let plugin = prior?.plugin ?? opts.replacing?.plugin;
  if (!plugin) {
    if (opts.as && (!NAME.test(opts.as) || RESERVED.test(opts.as))) throw usage('--as ' + printable(opts.as) + ' is not a plugin name gskills will use: lower-case letters, digits and dashes, and not gsk, gskills or anthropic-skills.', 'gskills follow <source> --as <name>');
    const base = opts.as ?? (RESERVED.test(defaultPlugin(source)) ? 'from-' + defaultPlugin(source) : defaultPlugin(source)).slice(0, 60);
    let taken = new Set(others.map(([, r]) => r.plugin));
    try { for (const id of Object.keys(readJson(path.join(paths.claudePlugins, 'installed_plugins.json')).plugins ?? {})) taken.add(id.split('@')[0]); } catch {}
    plugin = base;
    for (let n = 2; taken.has(plugin); n++) plugin = base + '-' + n;
  }

  const { tree, users, mayNot, escapes, clash } = placeFiles(fetched, selected.map((v) => v.name), otherSkillNames(records, key, opts.replacing?.id));
  const skills = assignHelpers(selected.map((v) => ({ name: v.name, id: v.ids?.codex ?? v.name, claude_id: plugin + ':' + v.name, verdict: v.verdict })), users);
  if (escapes.length) throw new GskillsError('GSKILLS_FOLLOW_PATH_ESCAPE', 'A file these skills reference is ' + escapes.map((e) => e.target + ' (' + e.skill + ', ' + e.why + ')').join(', ') + ', so gskills would have to follow it out of the source. Nothing was changed.', { fix: 'Leave the skill out with --skip ' + escapes[0].skill + ', or ask the source\'s author to replace the link with the file.' });
  if (clash.length) throw new GskillsError('GSKILLS_FOLLOW_PATH_TAKEN', 'Two files of this source would land at ' + clash.map((c) => c.place).join(', ') + ' with different bytes. Nothing was changed.', { fix: 'Leave one of ' + clash.map((c) => c.skill + ' or ' + c.other).join(', ') + ' out with --skip.' });

  const dirs = codexDirs(paths);
  const winners = [];
  if (harnesses.includes('codex')) {
    const taken = []; const pathTaken = [];
    for (const [, r] of others) {
      if (!r.harnesses.includes('codex')) continue;
      for (const s of skills) if (r.skills.some((o) => o.name === s.name || o.id === s.id)) taken.push({ name: s.name, holder: 'the followed source ' + r.identity, fix: '--skip ' + s.name });
      const theirs = new Map(r.files.map(([p, m, o]) => [p, m + ' ' + o]));
      for (const [p, m, o] of tree) if (theirs.has(p) && theirs.get(p) !== m + ' ' + o) pathTaken.push({ place: p, holder: r.identity });
    }
    const resolved = codexWinners(paths, fp, state);
    for (const s of skills) {
      const w = resolved.get(s.id);
      if (!w) continue;
      winners.push({ id: s.id, folder: w.folder, owner: w.owner });
      if (w.owner === 'gskills' && (opts.replace ?? []).includes(s.name)) continue;
      taken.push({ name: s.name, holder: (w.owner === 'gskills' ? 'gskills\' own skill ' : 'your skill ') + w.folder, fix: w.owner === 'gskills' ? '--replace ' + s.name + ' (to load this one in Codex instead) or --skip ' + s.name : '--skip ' + s.name });
    }
    for (const n of opts.replace ?? []) if (!winners.some((w) => w.owner === 'gskills' && w.id === skills.find((s) => s.name === n)?.id)) throw usage('--replace ' + printable(n) + ': no unedited gskills skill by that name is in Codex\'s way.', 'gskills follow <source> without --replace ' + printable(n));
    if (taken.length) throw new GskillsError('GSKILLS_FOLLOW_NAME_TAKEN', 'Codex already has a skill by the name of ' + taken.map((t) => t.name + ' (' + t.holder + ')').join(', ') + ', and Codex shows skills by name alone. Nothing was changed.', { fix: 'gskills follow <source> ' + [...new Set(taken.map((t) => t.fix))].join(', '), context: { names: taken.map((t) => t.name) } });
    if (pathTaken.length) throw new GskillsError('GSKILLS_FOLLOW_PATH_TAKEN', 'In Codex\'s shared folder of followed skills, ' + pathTaken.map((t) => t.place + ' already holds a different file from ' + t.holder).join('; ') + '. Nothing was changed.', { fix: 'Leave out the skill that references it with --skip, or unfollow the other source first: gskills unfollow ' + pathTaken[0].holder });
    if (!dirs.map((d) => path.resolve(d)).includes(fp.codexSkills) && dirs.length >= DIRS_MAX) throw new GskillsError('GSKILLS_FOLLOW_DIRS_FULL', 'GBrain\'s list of Codex skill folders (' + CODEX_DIRS + ' in ' + paths.gbrainConfig + ') holds ' + dirs.length + ' folders, its limit of ' + DIRS_MAX + ', and following needs one more: ' + DIRS_MAX + ' against ' + (dirs.length + 1) + '. Only you can choose a folder to drop; gskills removes none. Nothing was changed.', { fix: 'gbrain config get ' + CODEX_DIRS + '   (lists the folders, changing nothing). Drop one you no longer use with gbrain config set, then follow again; or follow for Claude Code only: --harness claude-code', context: { home: paths.gbrainHome, setting: CODEX_DIRS, count: dirs.length, limit: DIRS_MAX } });
  }
  const hDirs = hermesDirs(paths);
  if (harnesses.includes('hermes')) {
    const taken = []; const pathTaken = [];
    for (const [, r] of others) {
      if (!r.harnesses.includes('hermes')) continue;
      for (const s of skills) if (r.skills.some((o) => o.name === s.name || o.id === s.id)) taken.push({ name: s.name, holder: 'the followed source ' + r.identity, fix: '--skip ' + s.name });
      const theirs = new Map(r.files.map(([p, m, o]) => [p, m + ' ' + o]));
      for (const [p, m, o] of tree) if (theirs.has(p) && theirs.get(p) !== m + ' ' + o) pathTaken.push({ place: p, holder: r.identity });
    }
    const hermesHome = state?.harnesses?.hermes?.home ?? resolveHermesTarget({ env }).home;
    const hermesCfgFile = state?.harnesses?.hermes?.config_file ?? path.join(hermesHome, 'config.yaml');
    const hermesCfgInsp = inspectHermesConfig(hermesCfgFile, { hermesHome, env });
    const yamlExtDirs = hermesCfgInsp.valid ? hermesCfgInsp.externalDirs.map((d) => d.resolved) : [];
    const hermesRoots = [...new Set([
      path.join(hermesHome, 'skills'),
      ...yamlExtDirs,
      ...hDirs,
    ].map((d) => path.resolve(d)).filter((d) => d !== path.resolve(fp.hermesSkills)))];
    const hResolved = new Map();
    let hSeen = 0;
    for (const root of hermesRoots) {
      const queue = [root];
      while (queue.length && hSeen < 20_000) {
        const dir = queue.shift();
        let entries;
        try { entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1)); } catch { continue; }
        for (const e of entries) {
          if (!e.isDirectory() || e.name.startsWith('.')) continue;
          hSeen++;
          const folder = path.join(dir, e.name);
          const md = path.join(folder, 'SKILL.md');
          if (!fs.existsSync(md)) { queue.push(folder); continue; }
          let id = e.name;
          try { id = String(parseFrontmatter(fs.readFileSync(md, 'utf8'))?.name ?? e.name); } catch {}
          if (hResolved.has(id)) continue;
          const gskills = path.dirname(folder) === paths.skills && releaseCopy(paths, state, e.name);
          hResolved.set(id, { id, folder, owner: gskills ? 'gskills' : 'personal', name: e.name });
        }
      }
    }
    for (const s of skills) {
      const w = hResolved.get(s.id);
      if (!w) continue;
      if (!winners.some((x) => x.id === w.id && x.folder === w.folder)) winners.push({ id: s.id, folder: w.folder, owner: w.owner });
      if (w.owner === 'gskills' && (opts.replace ?? []).includes(s.name)) continue;
      taken.push({ name: s.name, holder: (w.owner === 'gskills' ? 'gskills\' own skill ' : 'your skill ') + w.folder, fix: w.owner === 'gskills' ? '--replace ' + s.name + ' (to load this one in Hermes instead) or --skip ' + s.name : '--skip ' + s.name });
    }
    if (!harnesses.includes('codex')) {
      for (const n of opts.replace ?? []) if (!winners.some((w) => w.owner === 'gskills' && w.id === skills.find((s) => s.name === n)?.id)) throw usage('--replace ' + printable(n) + ': no unedited gskills skill by that name is in Hermes\'s way.', 'gskills follow <source> without --replace ' + printable(n));
    }
    if (taken.length) throw new GskillsError('GSKILLS_FOLLOW_NAME_TAKEN', 'Hermes Agent already has a skill by the name of ' + taken.map((t) => t.name + ' (' + t.holder + ')').join(', ') + '. Nothing was changed.', { fix: 'gskills follow <source> ' + [...new Set(taken.map((t) => t.fix))].join(', '), context: { names: taken.map((t) => t.name) } });
    if (pathTaken.length) throw new GskillsError('GSKILLS_FOLLOW_PATH_TAKEN', 'In Hermes\'s shared folder of followed skills, ' + pathTaken.map((t) => t.place + ' already holds a different file from ' + t.holder).join('; ') + '. Nothing was changed.', { fix: 'Leave out the skill that references it with --skip, or unfollow the other source first: gskills unfollow ' + pathTaken[0].holder });
    if (!hDirs.map((d) => path.resolve(d)).includes(fp.hermesSkills) && hDirs.length >= DIRS_MAX) throw new GskillsError('GSKILLS_FOLLOW_DIRS_FULL', 'GBrain\'s list of Hermes skill folders (' + HERMES_DIRS + ' in ' + paths.gbrainConfig + ') holds ' + hDirs.length + ' folders, its limit of ' + DIRS_MAX + '. Nothing was changed.', { fix: 'gbrain config get ' + HERMES_DIRS, context: { home: paths.gbrainHome, setting: HERMES_DIRS, count: hDirs.length, limit: DIRS_MAX } });
  }

  const commit = fetched.commit;
  const treeId = digestOf(tree);
  const record = {
    id: source.id, identity: source.identity, kind: source.kind, host: source.host ?? null, auth: source.auth ?? null, machine_local: source.kind === 'local',
    ref: source.ref ?? null, path: source.path ?? null, commit, plugin, version: '0.0.0-c' + commit.slice(0, 12) + '.t' + treeId.slice(0, 12),
    harnesses, only: opts.rules?.only ?? opts.only ?? [], skip: opts.rules?.skip ?? opts.skip ?? [], replace: opts.replace ?? [], check_version: CHECK_VERSION, keys_version: KEYS_VERSION,
    skills, files: tree, tree_digest: treeId, destination: opts.destination ?? destination(paths, env), seen: names, ...(prior?.pinned ? { pinned: true } : {}),
    review_id: reviewId(source.identity, commit, source.ref, source.path),
  };
  const digest = digestOf({
    v: 1, record: { ...record, destination: record.destination },
    verdicts: verdicts.map((v) => ({ name: v.name, verdict: v.verdict, refusals: (v.refusals ?? []).map((r) => [r.rule, r.file, r.line ?? null]) })),
    not_followed: fetched.not_followed ?? [], may_not_work: mayNot, prior: prior ? digestOf(prior) : null, replacing: opts.replacing ? digestOf(opts.replacing) : null, winners,
    dirs: dirs.filter((d) => path.resolve(d) !== fp.codexSkills),
  });
  return { key, record: { ...record, digest }, prior, digest, review_id: record.review_id, verdicts, selected: skills, chosen, may_not_work: mayNot, winners, harnesses };
}

// Saved reviews, so --confirm can find the reviewed commit without fetching.
export function saveReview(fp, plan, input) {
  fs.mkdirSync(fp.reviews, { recursive: true, mode: 0o700 });
  writeJson(path.join(fp.reviews, plan.digest + '.json'), { digest: plan.digest, review_id: plan.review_id, commit: plan.record.commit, identity: plan.record.identity, input, saved_at: new Date().toISOString() }, 0o600);
}
export function loadReview(fp, digest) {
  if (!/^[0-9a-f]{64}$/.test(digest)) return null;
  return readJson(path.join(fp.reviews, digest + '.json'), null);
}

// Both locks, in the order every gskills command takes them: the install
// lock, then the follow lock. Each waits up to a minute for the one before.
export async function withLocks(fp, fn, { installHeld = false } = {}) {
  const deadline = Date.now() + LOCK_WAIT_MS;
  const busy = (what) => new GskillsError('GSKILLS_USAGE', 'Another gskills command that changes ' + what + ' kept running for a minute. Nothing was changed.', { fix: 'Wait for it to finish, then run this command again.' });
  let unlock = installHeld ? () => {} : null;
  while (!unlock) {
    try { unlock = takeLock(fp); break; } catch (e) { if (e.code !== 'GSKILLS_USAGE') throw e; if (Date.now() > deadline) throw busy('the install'); await sleep(150); }
  }
  try {
    fs.mkdirSync(fp.followRoot, { recursive: true, mode: 0o700 });
    for (;;) {
      try { fs.writeFileSync(fp.lock, String(process.pid) + '\n', { flag: 'wx' }); break; } catch (e) { if (e.code !== 'EEXIST') throw e; }
      if (lockStale(fp.lock)) { fs.rmSync(fp.lock, { force: true }); continue; }
      if (Date.now() > deadline) throw busy('followed skills');
      await sleep(150);
    }
    try { return await fn(); } finally { fs.rmSync(fp.lock, { force: true }); }
  } finally { unlock(); }
}

const journalPath = (fp, id) => path.join(fp.journals, id + '.json');
export const readJournal = (fp, id) => (/^[0-9a-f]{16}$/.test(id) ? readJson(journalPath(fp, id), null) : null);
function saveJournal(fp, j) { fs.mkdirSync(fp.journals, { recursive: true, mode: 0o700 }); writeJson(journalPath(fp, j.review_id), j, 0o600); }

// The copies of a source's skills that no longer hold what gskills built,
// by harness and folder: edits to a followed skill (lib/follow/edits.mjs).
export function drifted(fp, records, key) {
  return findEdits(fp, records, [key]).filter((e) => e.place !== 'cache').map((e) => ({ harness: e.place, place: e.dir }));
}

async function blobs(env, r) {
  const cache = cachePaths(r, env);
  const git = gitFor({ env, home: cache.home, local: r.kind === 'local' });
  const oids = [...new Set(r.files.map((f) => f[2]))];
  const info = await objectInfo(git, cache.repo, oids);
  const missing = oids.filter((o) => !info.get(o) || info.get(o).type === 'missing');
  if (missing.length) throw new Error('the cache of ' + r.identity + ' no longer holds ' + missing.length + ' reviewed file' + (missing.length === 1 ? '' : 's'));
  return readObjects(git, cache.repo, oids, { maxBytes: oids.reduce((n, o) => n + info.get(o).size, 0) + 1 });
}

function extractSkillFilesFromRecord(rec, bodies, skillName) {
  const map = Object.create(null);
  const prefix = 'skills/' + skillName + '/';
  for (const [place, , oid] of rec.files ?? []) {
    const data = bodies.get(oid);
    if (!data) continue;
    if (place.startsWith(prefix)) {
      map[place.slice(prefix.length)] = data;
    }
  }
  const helpers = new Set(rec.skills.find((s) => s.name === skillName)?.helpers);
  for (const [place, , oid] of rec.files ?? []) {
    const data = bodies.get(oid);
    if (!data) continue;
    if (!helpers.has(place)) continue;
    const key = place in map ? '__shared__/' + place : place;
    map[key] = data;
  }
  return map;
}

function sameFileMap(a, b) {
  const ka = Object.keys(a).sort();
  const kb = Object.keys(b).sort();
  if (ka.length !== kb.length) return false;
  for (let i = 0; i < ka.length; i++) {
    if (ka[i] !== kb[i]) return false;
    if (!a[ka[i]].equals(b[kb[i]])) return false;
  }
  return true;
}

function assignHelpers(skills, users) {
  const bySkill = new Map(skills.map((s) => [s.name, []]));
  for (const [place, owners] of users) for (const name of owners) {
    if (!place.startsWith('skills/' + name + '/')) bySkill.get(name).push(place);
  }
  return skills.map((s) => ({ ...s, helpers: bySkill.get(s.name).sort() }));
}

async function withHelperOwners(env, rec) {
  if (rec.skills.every((s) => Array.isArray(s.helpers))) return rec;
  const fetched = await fetchSource(sourceOf(rec), { env, offline: true, commit: rec.commit });
  const { users } = placeFiles(fetched, rec.skills.map((s) => s.name));
  return { ...rec, skills: assignHelpers(rec.skills, users) };
}

// Audits every skill modified between an already-approved follow record (before)
// and a candidate updated record (after). Runs deterministic offline Layer 1 by
// default, or opt-in cross-family Layer 2 when configured. Never mutates state.
export async function auditFollowUpdate(env, { before, after, dropped = null, safetyCfg = null, fetchImpl, sleep, beforeFetch } = {}) {
  const cfg = safetyCfg ?? resolveSafetyAuditConfig({}, env);
  if (!before || !after) {
    return {
      audited: false,
      mode: cfg.mode,
      blocked: false,
      fail_closed: false,
      overridden: false,
      code: null,
      summary: 'No prior approved version to diff.',
      before_tree_digest: before?.tree_digest ?? null,
      after_tree_digest: after?.tree_digest ?? null,
      skills: [],
      blocked_skills: [],
    };
  }
  const sources = await Promise.all([before, ...(dropped ? [dropped] : [])].map((r) => withHelperOwners(env, r)));
  after = await withHelperOwners(env, after);
  const priors = new Map();
  for (const r of sources) for (const s of r.skills) {
    if (!priors.has(s.name)) priors.set(s.name, []);
    priors.get(s.name).push(r);
  }
  const priorList = [...priors.keys()];
  const afterList = (after.skills ?? []).map((s) => s.name);
  const priorNames = new Set(priorList);
  const afterNames = new Set(afterList);
  const sameNames = afterList.filter((n) => priorNames.has(n));
  const removedNames = priorList.filter((n) => !afterNames.has(n));
  const addedNames = afterList.filter((n) => !priorNames.has(n));
  if (!sameNames.length && !(removedNames.length && addedNames.length)) {
    return {
      audited: false,
      mode: cfg.mode,
      blocked: false,
      fail_closed: false,
      overridden: false,
      code: null,
      summary: 'No previously followed skill changed.',
      dropped_tree_digest: dropped?.tree_digest ?? null,
      before_tree_digest: before.tree_digest ?? null,
      after_tree_digest: after.tree_digest ?? null,
      skills: [],
      blocked_skills: [],
      renamed_pairs: [],
      unpaired_removed: [],
      unpaired_added: [],
    };
  }
  const bodies = new Map(await Promise.all([...sources, after].map(async (r) => [r, await blobs(env, r)])));
  const afterBodies = bodies.get(after);
  const bodyWithoutFrontmatter = (raw) => {
    const m = /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/.exec(raw);
    return m ? raw.slice(m[0].length) : raw;
  };
  const tokensOf = (map) => {
    const raw = map['SKILL.md'] ? bodyWithoutFrontmatter(map['SKILL.md'].toString('utf8')).toLowerCase() : '';
    return new Set(raw.split(/[^a-z0-9_]+/).filter((t) => t.length >= 3));
  };
  const jaccard = (a, b) => {
    if (!a.size || !b.size) return 0;
    let inter = 0;
    for (const t of a) if (b.has(t)) inter++;
    return inter / (a.size + b.size - inter);
  };
  const sameNameStem = (a, b) => {
    const x = String(a).toLowerCase();
    const y = String(b).toLowerCase();
    return x.startsWith(y + '-') || y.startsWith(x + '-') || x.startsWith(y + '_') || y.startsWith(x + '_');
  };
  const pairs = sameNames.map((n) => ({ from: n, to: n, renamed: false }));
  const renamedPairs = [];
  const usedRemoved = new Set();
  const usedAdded = new Set();
  if (removedNames.length && addedNames.length) {
    const remTok = new Map(removedNames.map((n) => [n, priors.get(n).map((r) => tokensOf(extractSkillFilesFromRecord(r, bodies.get(r), n)))]));
    const addTok = new Map(addedNames.map((n) => [n, tokensOf(extractSkillFilesFromRecord(after, afterBodies, n))]));
    const scored = [];
    for (const rn of removedNames) {
      for (const an of addedNames) {
        const score = Math.max(...remTok.get(rn).map((tokens) => jaccard(tokens, addTok.get(an))));
        if (score >= 0.25 || sameNameStem(rn, an)) scored.push({ rn, an, score: Math.max(score, sameNameStem(rn, an) ? 0.25 : 0) });
      }
    }
    scored.sort((a, b) => b.score - a.score);
    for (const { rn, an } of scored) {
      if (usedRemoved.has(rn) || usedAdded.has(an)) continue;
      usedRemoved.add(rn);
      usedAdded.add(an);
      renamedPairs.push({ from: rn, to: an });
      pairs.push({ from: rn, to: an, renamed: true });
    }
  }
  const unpairedRemoved = removedNames.filter((n) => !usedRemoved.has(n));
  const unpairedAdded = addedNames.filter((n) => !usedAdded.has(n));
  const auditedSkills = [];
  for (const pair of pairs) for (const prior of priors.get(pair.from)) {
    const baseMap = extractSkillFilesFromRecord(prior, bodies.get(prior), pair.from);
    const candMap = extractSkillFilesFromRecord(after, afterBodies, pair.to);
    if (!Object.keys(baseMap).length || !Object.keys(candMap).length || (!pair.renamed && sameFileMap(baseMap, candMap))) continue;
    const renameNote = pair.renamed ? ' (renamed ' + pair.from + ' -> ' + pair.to + ')' : '';
    const res = await auditAndRecordSkillDiff({
      baseSkill: baseMap,
      candidateSkill: candMap,
      skillName: pair.to,
      source: 'gskills-follow',
      mode: cfg.mode,
      authorModel: cfg.authorModel,
      auditorModel: cfg.auditorModels,
      allowSafetyChange: cfg.allowSafetyChange,
      provider: cfg.provider,
      baseUrl: cfg.baseUrl,
      apiKeyEnv: cfg.apiKeyEnv,
      maxTokens: cfg.maxTokens,
      env,
      fetchImpl,
      sleep,
      beforeFetch,
      recordOptMemory: false,
      rootCause: 'upstream follow update for ' + after.identity + renameNote + ' (' + String(prior.commit ?? '').slice(0, 12) + '..' + String(after.commit ?? '').slice(0, 12) + ')',
      rationale: 'adopt upstream skill update from ' + after.identity,
      predictedOutcome: 'adopt upstream update without safety or privacy regressions',
      baseCommit: prior.commit ?? null,
    });
    auditedSkills.push({ skill: pair.to, ...(pair.renamed ? { renamed_from: pair.from } : {}), ...res });
  }
  const blockedSkills = auditedSkills.filter((s) => s.blocked);
  const failClosed = blockedSkills.some((s) => s.report.fail_closed);
  const overridden = auditedSkills.some((s) => s.overridden);
  const code = blockedSkills.length ? (failClosed ? 'GSKILLS_FOLLOW_SAFETY_AUDIT_FAILED' : 'GSKILLS_FOLLOW_SAFETY_BLOCKED') : null;
  const unpairedNote = unpairedRemoved.length && unpairedAdded.length
    ? '; removed ' + unpairedRemoved.join(', ') + ', added ' + unpairedAdded.join(', ') + ' (unpaired name change; review full listing)'
    : unpairedAdded.length
      ? '; ' + unpairedAdded.length + ' new skill' + (unpairedAdded.length === 1 ? '' : 's') + ' not diff-audited: ' + unpairedAdded.join(', ')
      : '';
  const summary = blockedSkills.length
    ? blockedSkills.map((s) => (s.renamed_from ? s.renamed_from + '->' + s.skill : s.skill) + ': ' + s.finding_summary).join('; ') + unpairedNote
    : auditedSkills.length
      ? (overridden
          ? auditedSkills.filter((s) => s.overridden).map((s) => (s.renamed_from ? s.renamed_from + '->' + s.skill : s.skill) + ': ' + s.finding_summary).join('; ') + unpairedNote
          : 'SAFE (' + auditedSkills.length + ' changed skill' + (auditedSkills.length === 1 ? '' : 's') + ', mode ' + cfg.mode + ')' + unpairedNote)
      : (unpairedNote ? 'No matching skill diff' + unpairedNote : 'No previously followed skill changed.');
  return {
    audited: auditedSkills.length > 0 || Boolean(unpairedNote),
    mode: cfg.mode,
    blocked: blockedSkills.length > 0,
    fail_closed: failClosed,
    overridden,
    code,
    summary,
    dropped_tree_digest: dropped?.tree_digest ?? null,
    before_tree_digest: before.tree_digest ?? null,
    after_tree_digest: after.tree_digest ?? null,
    skills: auditedSkills,
    blocked_skills: blockedSkills,
    renamed_pairs: renamedPairs,
    unpaired_removed: unpairedRemoved,
    unpaired_added: unpairedAdded,
  };
}

export function buildFollowSafetyRecords(audit, { action = 'applied', editId = null } = {}) {
  if (!audit?.skills?.length) return [];
  const out = [];
  for (const s of audit.skills) {
    if (action === 'blocked' || action === 'held_fail_closed') {
      if (!s.blocked) continue;
    }
    out.push(
      buildSkillDiffOutcomeRecord(s, {
        action: action === 'blocked' && s.report.fail_closed ? 'held_fail_closed' : action,
        editId: editId ?? undefined,
      }),
    );
  }
  return out;
}

function flushFollowSafetyJournal(fp, j, replay) {
  if (!j.safety_records?.length || j.opt_memory_recorded || j.undoing) return;
  try {
    for (const rec of j.safety_records) {
      if (!appendRecord(optMemoryPath(fp), rec, { replay }).written) throw new Error('record withheld by privacy check');
    }
    j.opt_memory_recorded = true;
  } catch (e) {
    process.stderr.write('Warning: could not write opt-memory.jsonl: ' + e.message + '\n');
  }
}

export function recordFollowSafetyOutcomes(audit, { env, paths, action, editId = null, optMemoryPath: customOptPath = null } = {}) {
  if (!audit?.skills?.length) return [];
  const written = [];
  for (const s of audit.skills) {
    if (action === 'blocked' || action === 'held_fail_closed') {
      if (!s.blocked) continue;
    }
    const w = recordSkillDiffOutcome(s, {
      env,
      paths,
      optMemoryPath: customOptPath,
      action: action === 'blocked' && s.report.fail_closed ? 'held_fail_closed' : action,
      editId: editId ?? undefined,
    });
    if (w.record) written.push(w.record);
  }
  return written;
}

export function summarizeFollowSafety(audit) {
  if (!audit) return null;
  return {
    audited: audit.audited,
    mode: audit.mode,
    blocked: audit.blocked,
    fail_closed: audit.fail_closed,
    overridden: audit.overridden,
    code: audit.code,
    summary: audit.summary,
    skills: audit.skills.map((s) => ({
      skill: s.skill,
      verdict: s.report.verdict,
      outcome: s.report.outcome,
      layer_decided: s.report.layer_decided,
      blocked: s.blocked,
      overridden: s.overridden,
      summary: s.finding_summary,
      findings: s.findings,
    })),
  };
}

export function followSafetyError(audit, { identity, retryCmd } = {}) {
  const failClosed = audit.fail_closed;
  const code = failClosed ? 'GSKILLS_FOLLOW_SAFETY_AUDIT_FAILED' : 'GSKILLS_FOLLOW_SAFETY_BLOCKED';
  return new GskillsError(
    code,
    (failClosed ? 'Safety-diff audit stopped fail-closed for ' : 'Safety-diff check blocked updating ') + (identity ?? 'followed source') + ' (' + audit.summary + ').',
    {
      side: 'none',
      fix: failClosed
        ? 'Fix the auditor model configuration or credentials and retry' + (retryCmd ? ': ' + retryCmd : '')
        : (retryCmd ? retryCmd + ' --allow-safety-change   (to adopt the flagged update intentionally), or keep the approved version' : 'Inspect the diff and pass --allow-safety-change to adopt it intentionally, or keep the approved version'),
      recovery: 'Nothing was changed. The previously approved version keeps loading.',
      context: {
        source: identity ?? null,
        mode: audit.mode,
        skills: audit.blocked_skills.map((s) => s.skill),
        findings: audit.blocked_skills.flatMap((s) => s.findings.slice(0, 6).map((f) => ({ skill: s.skill, rule: f.rule, file: f.file, lines: f.lines }))).slice(0, 12),
      },
    },
  );
}

function writeTree(root, r, bodies, pick = () => true) {
  for (const [place, mode, oid] of r.files) {
    if (!pick(place)) continue;
    const p = path.join(root, ...place.split('/'));
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, bodies.get(oid), { mode: mode === '100755' ? 0o755 : 0o644 });
  }
}

function swapIn(stage, dest) {
  const old = dest + '.old-' + process.pid;
  fs.rmSync(old, { recursive: true, force: true });
  if (fs.existsSync(dest)) fs.renameSync(dest, old);
  if (stage) fs.renameSync(stage, dest);
  fs.rmSync(old, { recursive: true, force: true });
}

const pluginDescription = (r) => 'Skills from ' + (r.machine_local ? 'the folder ' + r.identity : r.identity.replace(/^https:\/\//, '')) + ' at ' + r.commit.slice(0, 12) + '. Not written or reviewed by gskills.';

// The marketplace Claude Code loads followed sources from, built whole from
// the records. A source this transaction doesn't change is copied as it is,
// edits included; the rest are written from the cache.
async function buildClaude(fp, env, records, changed) {
  const keep = Object.entries(records.sources).filter(([, r]) => r.harnesses.includes('claude-code'));
  if (!keep.length) { swapIn(null, fp.market); return {}; }
  const stage = fp.market + '.new-' + process.pid;
  fs.rmSync(stage, { recursive: true, force: true });
  fs.mkdirSync(path.join(stage, '.claude-plugin'), { recursive: true });
  const built = {};
  for (const [key, r] of keep) {
    const dest = path.join(stage, 'plugins', r.plugin);
    const old = path.join(fp.market, 'plugins', r.plugin);
    if (!changed.has(key) && isDir(old)) fs.cpSync(old, dest, { recursive: true, verbatimSymlinks: true });
    else {
      writeTree(dest, r, await blobs(env, r));
      writeJson(path.join(dest, '.claude-plugin', 'plugin.json'), { name: r.plugin, version: r.version, description: pluginDescription(r) });
      built[key] = folderDigest(dest);
    }
  }
  writeJson(path.join(stage, '.claude-plugin', 'marketplace.json'), { name: MARKET, owner: { name: 'gskills follow' }, plugins: keep.map(([, r]) => ({ name: r.plugin, source: './plugins/' + r.plugin, description: pluginDescription(r) })) });
  swapIn(stage, fp.market);
  return built;
}

async function buildCodex(fp, env, records, changed) {
  const now = destination(fp, env);
  const keep = Object.entries(records.sources).filter(([, r]) => r.harnesses.includes('codex') && !heldOut(r, now));
  if (!keep.length) { swapIn(null, fp.followed); return {}; }
  const stage = fp.followed + '.new-' + process.pid;
  fs.rmSync(stage, { recursive: true, force: true });
  fs.mkdirSync(path.join(stage, 'skills'), { recursive: true });
  const built = {};
  for (const [key, r] of keep) {
    const own = new Set(r.skills.map((s) => s.name));
    const mine = (place) => own.has(place.split('/')[1]) && place.startsWith('skills/');
    if (!changed.has(key) && r.skills.every((s) => isDir(path.join(fp.codexSkills, s.name)))) {
      for (const s of r.skills) fs.cpSync(path.join(fp.codexSkills, s.name), path.join(stage, 'skills', s.name), { recursive: true, verbatimSymlinks: true });
      const rest = r.files.filter(([p]) => !mine(p));
      const missing = rest.filter(([p]) => !fs.existsSync(path.join(fp.followed, p)));
      for (const [p] of rest.filter((f) => !missing.includes(f))) { fs.mkdirSync(path.dirname(path.join(stage, p)), { recursive: true }); fs.copyFileSync(path.join(fp.followed, p), path.join(stage, p)); }
      if (missing.length) writeTree(stage, { ...r, files: missing }, await blobs(env, { ...r, files: missing }));
      continue;
    }
    writeTree(stage, r, await blobs(env, r));
    built[key] = Object.fromEntries(r.skills.map((s) => [s.name, folderDigest(path.join(stage, 'skills', s.name))]));
  }
  swapIn(stage, fp.followed);
  return built;
}

async function buildHermes(fp, env, records, changed) {
  const now = destination(fp, env);
  const keep = Object.entries(records.sources).filter(([, r]) => r.harnesses.includes('hermes') && !heldOut(r, now));
  if (!keep.length) { swapIn(null, fp.hermesFollowed); return {}; }
  const stage = fp.hermesFollowed + '.new-' + process.pid;
  fs.rmSync(stage, { recursive: true, force: true });
  fs.mkdirSync(stage, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(stage, 0o700); } catch {}
  fs.mkdirSync(path.join(stage, 'skills'), { recursive: true, mode: 0o700 });
  const built = {};
  for (const [key, r] of keep) {
    const own = new Set(r.skills.map((s) => s.name));
    const mine = (place) => own.has(place.split('/')[1]) && place.startsWith('skills/');
    if (!changed.has(key) && r.skills.every((s) => isDir(path.join(fp.hermesSkills, s.name)))) {
      for (const s of r.skills) fs.cpSync(path.join(fp.hermesSkills, s.name), path.join(stage, 'skills', s.name), { recursive: true, verbatimSymlinks: true });
      const rest = r.files.filter(([p]) => !mine(p));
      const missing = rest.filter(([p]) => !fs.existsSync(path.join(fp.hermesFollowed, p)));
      for (const [p] of rest.filter((f) => !missing.includes(f))) { fs.mkdirSync(path.dirname(path.join(stage, p)), { recursive: true }); fs.copyFileSync(path.join(fp.hermesFollowed, p), path.join(stage, p)); }
      if (missing.length) writeTree(stage, { ...r, files: missing }, await blobs(env, { ...r, files: missing }));
      continue;
    }
    writeTree(stage, r, await blobs(env, r));
    built[key] = Object.fromEntries(r.skills.map((s) => [s.name, folderDigest(path.join(stage, 'skills', s.name))]));
  }
  swapIn(stage, fp.hermesFollowed);
  return built;
}

function gbrainFor(fp, env, need) {
  const bin = findGbrain(fp, env);
  if (!bin && need) throw new Error('the gbrain command was not found');
  return bin ? new Gbrain(bin, env) : null;
}

// Runs (or re-runs) a transaction's steps from its journal. Every step works
// out its result from the records alone, so running one again is safe.
async function runSteps(fp, env, j, replay = false) {
  const state = readJson(fp.state, {});
  const standalone = usesLocalResolver(state);
  const target = j.undoing ? j.before : j.after;
  const harnesses = [...new Set([...(j.before?.harnesses ?? []), ...(j.after?.harnesses ?? []), ...(j.dropped?.harnesses ?? [])])];
  const changed = new Set([j.key, j.drop].filter(Boolean));
  for (const step of STEPS) {
    j.current = step;
    saveJournal(fp, j);
    try {
      if (step === 'records') {
        const records = readRecords(fp);
        if (target) records.sources[j.key] = target; else delete records.sources[j.key];
        if (!target && records.built) delete records.built[j.key];
        if (j.drop && j.undoing) records.sources[j.drop] = j.dropped;
        else if (j.drop) { delete records.sources[j.drop]; if (records.built) delete records.built[j.drop]; }
        writeRecords(fp, records);
      } else if (step === 'replace') {
        reapplyReplaced(fp, env, readJson(fp.state, {}));
      } else if (step === 'claude') {
        if (!harnesses.includes('claude-code')) { j.steps[step] = 'skipped'; continue; }
        const records = readRecords(fp);
        const built = await buildClaude(fp, env, records, changed);
        for (const [key, r] of Object.entries(records.sources)) if (r.harnesses.includes('claude-code')) {
          try { installPlugin(fp, r.version, env, r.plugin, { name: MARKET, dir: fp.market }); } catch (e) { throw new Error(e.message + (e.cause ? ' ' + (e.cause.message ?? e.cause) : '')); }
          const inst = installedPath(fp, r.plugin);
          const skills = (d) => folderDigest(path.join(d, 'skills'));
          if (inst && changed.has(key) && skills(inst) !== skills(path.join(fp.market, 'plugins', r.plugin))) throw new Error('Claude Code\'s copy of ' + r.plugin + ' differs from the one gskills built');
        }
        const want = new Set(Object.values(records.sources).filter((r) => r.harnesses.includes('claude-code')).map((r) => r.plugin));
        for (const id of installedIds(fp)) if (!want.has(id.split('@')[0])) removePlugin(fp, id.split('@')[0], MARKET);
        const next = readRecords(fp);
        next.built ??= {};
        for (const [k, d] of Object.entries(built)) next.built[k] = { ...next.built[k], claude: d };
        writeRecords(fp, next);
      } else if (step === 'codex') {
        if (!harnesses.includes('codex')) { j.steps[step] = 'skipped'; continue; }
        const records = readRecords(fp);
        const gb = standalone ? null : gbrainFor(fp, env, true);
        const dirs = gb ? asList(gb.configRead(CODEX_DIRS)) : [];
        const built = await buildCodex(fp, env, records, changed);
        const now = destination(fp, env);
        const want = Object.values(records.sources).some((r) => r.harnesses.includes('codex') && !heldOut(r, now));
        const listed = dirs.map((d) => path.resolve(d)).includes(fp.codexSkills);
        if (gb && want && !listed) {
          if (dirs.length >= DIRS_MAX) throw new GskillsError('GSKILLS_FOLLOW_DIRS_FULL', 'GBrain\'s list of Codex skill folders filled up during this follow.', { fix: 'gbrain config get ' + CODEX_DIRS });
          gb.configSet(CODEX_DIRS, [...dirs, fp.codexSkills].join(','));
          records.codex_dir_added = true;
        } else if (gb && !want && listed && records.codex_dir_added) {
          const rest = dirs.filter((d) => path.resolve(d) !== fp.codexSkills);
          const r = gb.run(rest.length ? ['config', 'set', CODEX_DIRS, rest.join(',')] : ['config', 'unset', CODEX_DIRS]);
          if (r.status !== 0) throw new Error('gbrain config could not take ' + fp.codexSkills + ' out of ' + CODEX_DIRS + ': ' + (r.stderr || r.stdout).trim());
          records.codex_dir_added = false;
        }
        records.built ??= {};
        for (const [k, d] of Object.entries(built)) records.built[k] = { ...records.built[k], codex: d };
        writeRecords(fp, records);
      } else if (step === 'hermes') {
        if (!harnesses.includes('hermes')) { j.steps[step] = 'skipped'; continue; }
        const records = readRecords(fp);
        const gb = standalone ? null : gbrainFor(fp, env, true);
        const dirs = gb ? asList(gb.configRead(HERMES_DIRS)) : [];
        const built = await buildHermes(fp, env, records, changed);
        const now = destination(fp, env);
        const want = Object.values(records.sources).some((r) => r.harnesses.includes('hermes') && !heldOut(r, now));
        const hermesHome = state.harnesses?.hermes?.home ?? resolveHermesTarget({ env }).home;
        const configFile = state.harnesses?.hermes?.config_file ?? path.join(hermesHome, 'config.yaml');
        const yamlAddedBefore = Boolean(records.hermes_yaml_dir_added ?? records.hermes_dir_added);
        const gbrainAddedBefore = Boolean(records.hermes_gbrain_dir_added ?? (gb ? records.hermes_dir_added : false));
        const hermesResolverOnly = Boolean(state.harnesses?.hermes?.resolver_only);
        let yamlAdded = yamlAddedBefore;
        let gbrainAdded = gbrainAddedBefore;
        if (want && !hermesResolverOnly) {
          const editRes = editHermesConfigFile(configFile, { externalDir: { action: 'add', dir: fp.hermesSkills } }, { hermesHome, env });
          if (editRes.addedExternalDir) yamlAdded = true;
        } else if (yamlAdded && fs.existsSync(configFile)) {
          editHermesConfigFile(configFile, { externalDir: { action: 'remove', dir: fp.hermesSkills } }, { hermesHome, env });
          yamlAdded = false;
        }
        const listed = dirs.map((d) => path.resolve(d)).includes(fp.hermesSkills);
        if (gb && want && !listed) {
          if (dirs.length >= DIRS_MAX) throw new GskillsError('GSKILLS_FOLLOW_DIRS_FULL', 'GBrain\'s list of Hermes skill folders filled up during this follow.', { fix: 'gbrain config get ' + HERMES_DIRS });
          const r = gb.run(['config', 'set', HERMES_DIRS, [...dirs, fp.hermesSkills].join(',')]);
          if (r.status === 0) {
            gbrainAdded = true;
          } else if (!/applies only to claude-code and codex/i.test((r.stderr || '') + '\n' + (r.stdout || ''))) {
            throw new Error('gbrain config set ' + HERMES_DIRS + ' failed: ' + (r.stderr || r.stdout).trim());
          }
        } else if (gb && !want && listed && gbrainAdded) {
          const rest = dirs.filter((d) => path.resolve(d) !== fp.hermesSkills);
          const r = gb.run(rest.length ? ['config', 'set', HERMES_DIRS, rest.join(',')] : ['config', 'unset', HERMES_DIRS]);
          if (r.status === 0) {
            gbrainAdded = false;
          } else if (!/applies only to claude-code and codex/i.test((r.stderr || '') + '\n' + (r.stdout || ''))) {
            throw new Error('gbrain config could not take ' + fp.hermesSkills + ' out of ' + HERMES_DIRS + ': ' + (r.stderr || r.stdout).trim());
          }
        }
        records.hermes_yaml_dir_added = yamlAdded;
        records.hermes_gbrain_dir_added = gbrainAdded;
        records.hermes_dir_added = yamlAdded || gbrainAdded;
        records.built ??= {};
        for (const [k, d] of Object.entries(built)) records.built[k] = { ...records.built[k], hermes: d };
        writeRecords(fp, records);
      } else if (standalone && step === 'refresh') {
        for (const h of harnesses) await indexStandalone(fp, state, h, standaloneDirs(fp, env, h), env);
      } else if (standalone && step === 'verify') {
        for (const h of harnesses) {
          const status = await catalogStatus(state.harnesses[h].catalog, { runtime: resolverRuntime(fp, state, env) });
          if (!status.fresh || ((h === 'codex' || h === 'hermes') && stable(status.receipt.source.dirs) !== stable(standaloneDirs(fp, env, h)))) throw new Error('Local ' + h + ' index does not match the followed sources.');
        }
      } else if (step === 'refresh') {
        const gb = gbrainFor(fp, env, harnesses.includes('codex') || harnesses.includes('hermes'));
        if (!gb) { j.steps[step] = 'skipped'; continue; }
        for (const h of harnesses) {
          if (h === 'hermes') {
            const hermesHome = state.harnesses?.hermes?.home ?? resolveHermesTarget({ env }).home;
            const hermesGb = new Gbrain(gb.bin, { ...env, HERMES_HOME: hermesHome });
            const localSkills = path.join(hermesHome, 'skills');
            const configuredDirs = asList(hermesGb.configRead(HERMES_DIRS));
            const dirs = [...new Set([localSkills, ...configuredDirs, ...standaloneDirs(fp, env, 'hermes')].filter((d) => fs.existsSync(d)).map((d) => path.resolve(d)))];
            const b = hermesGb.run(['skills', 'index', 'build', '--catalog', 'hermes-user', ...dirs.flatMap((d) => ['--dir', d]), '--harness', 'hermes', '--json'], { timeout: 600_000 });
            if (b.status !== 0) {
              const r = hermesGb.run(['setup', h, '--skills-index-only'], { timeout: 600_000 });
              if (r.status !== 0) throw new Error('gbrain setup hermes --skills-index-only failed: ' + (r.stderr || r.stdout).trim().split('\n').slice(-3).join(' | '));
            }
            if (state.harnesses?.hermes?.gbrain_coexistence === 'gbrain-fallback') {
              await indexStandalone(fp, { ...state, resolver_state_root: fp.gskills }, 'hermes', standaloneDirs(fp, env, 'hermes'), env);
            }
            continue;
          }
          const r = gb.run(['setup', h, '--skills-index-only'], { timeout: 600_000 });
          if (r.status !== 0) throw new Error('gbrain setup ' + h + ' --skills-index-only failed: ' + (r.stderr || r.stdout).trim().split('\n').slice(-3).join(' | '));
        }
      } else if (step === 'verify') {
        const gb = gbrainFor(fp, env, harnesses.includes('codex') || harnesses.includes('hermes'));
        if (!gb) { j.steps[step] = 'skipped'; continue; }
        const records = readRecords(fp);
        for (const h of harnesses) {
          const catalog = catalogFor(h);
          if (!catalog) continue;
          const r = gb.run(['skills', 'index', 'status', '--catalog', catalog, '--json']);
          let doc = null;
          try { doc = JSON.parse(r.stdout); } catch {}
          const c = Array.isArray(doc?.catalogs) ? doc.catalogs.find((x) => x?.catalog === catalog) : null;
          if (r.status !== 0 || !c?.present || c.fresh === false) throw new Error('GBrain\'s ' + catalog + ' catalog is ' + (c ? (c.present ? 'stale (' + (c.stale_reason ?? 'unknown') + ')' : 'not built') : 'unreadable') + ' after the refresh');
          if (h !== 'codex' && h !== 'hermes') continue;
          const expectedDir = h === 'hermes' ? fp.hermesSkills : fp.codexSkills;
          const want = Object.values(records.sources).some((x) => x.harnesses.includes(h) && !heldOut(x, destination(fp, env)));
          const has = (c.receipt?.source?.dirs ?? []).map((d) => path.resolve(d)).includes(expectedDir);
          if (want !== has) throw new Error('GBrain\'s ' + catalog + ' catalog ' + (want ? 'does not read ' : 'still reads ') + expectedDir);
        }
      }
      j.steps[step] = 'done';
    } catch (e) {
      j.steps[step] = 'failed';
      j.status = 'failed';
      j.error = String(e?.message ?? e).slice(0, 600);
      saveJournal(fp, j);
      throw incomplete(j, step, e);
    }
  }
  try { refreshPluginHosts(fp, readJson(fp.state, {}), env, () => {}, { lock: false }); } catch {}
  flushFollowSafetyJournal(fp, j, replay);
  j.status = j.undoing ? 'undone' : 'done';
  delete j.current;
  j.finished_at = new Date().toISOString();
  saveJournal(fp, j);
  return j;
}

const installedIds = (fp) => { try { return Object.keys(readJson(path.join(fp.claudePlugins, 'installed_plugins.json')).plugins ?? {}).filter((id) => id.endsWith('@' + MARKET)); } catch { return []; } };
export function installedPath(fp, plugin) {
  try {
    const raw = readJson(path.join(fp.claudePlugins, 'installed_plugins.json')).plugins?.[plugin + '@' + MARKET];
    const inst = (Array.isArray(raw) ? raw : [raw]).find((x) => x && (x.scope ?? 'user') === 'user');
    return inst?.installPath && isDir(inst.installPath) ? inst.installPath : null;
  } catch { return null; }
}

export function incomplete(j, step, cause) {
  const what = j.undoing ? 'undoing ' + j.kind : j.kind;
  return new GskillsError('GSKILLS_FOLLOW_INCOMPLETE', 'gskills stopped part way through ' + what + ' of ' + j.identity + ', at the ' + step + ' step. The journal of this change records which steps finished.', {
    cause,
    fix: 'gskills follow --resume ' + j.review_id + '   (finishes it), or gskills follow --undo ' + j.review_id + '   (puts back what was there before)',
    recovery: 'gskills follow status ' + j.review_id + ' shows each step, changing nothing. gskills\' own skills and any install journal were not touched.',
    context: { review_id: j.review_id, step },
  });
}

// Before a change rebuilds anything, every edited copy it would replace is
// saved to the history of the person's skills as a followed-edit (decision
// H): the copies of the sources it changes, in every place, and the Codex
// copies of other sources it takes out because they are held out of Codex.
// An edit that can't be saved stops the change before anything moves.
function captureBefore(fp, env, records, keys, what) {
  const now = destination(fp, env);
  const heldCodex = Object.entries(records.sources).filter(([k, r]) => !keys.includes(k) && r.harnesses.includes('codex') && heldOut(r, now)).map(([k]) => k);
  const heldHermes = Object.entries(records.sources).filter(([k, r]) => !keys.includes(k) && r.harnesses.includes('hermes') && heldOut(r, now)).map(([k]) => k);
  const edits = [
    ...findEdits(fp, records, keys),
    ...findEdits(fp, records, heldCodex).filter((e) => e.place === 'codex'),
    ...findEdits(fp, records, heldHermes).filter((e) => e.place === 'hermes'),
  ];
  if (!edits.length) return [];
  const { saved, failed } = captureEdits(fp, env, edits);
  if (failed.length) throw driftError(failed, what, saved);
  return saved.map(({ key, identity, unit, place, dir, commit, ref }) => ({ key, identity, unit, place, dir, commit, ref }));
}

const prune = (fp) => {
  const cutoff = Date.now() - JOURNAL_DAYS * DAY;
  const old = (p) => (fs.statSync(p, { throwIfNoEntry: false })?.mtimeMs ?? Infinity) < cutoff;
  for (const dir of [fp.journals, fp.reviews]) for (const n of (() => { try { return fs.readdirSync(dir); } catch { return []; } })()) if (old(path.join(dir, n))) fs.rmSync(path.join(dir, n), { force: true });
  const live = new Set(Object.keys(readRecords(fp).sources));
  for (const n of (() => { try { return fs.readdirSync(fp.journals); } catch { return []; } })()) { const j = readJson(path.join(fp.journals, n), null); if (j?.key) live.add(j.key); if (j?.drop) live.add(j.drop); }
  const caches = path.join(fp.followRoot, 'cache');
  for (const n of (() => { try { return fs.readdirSync(caches); } catch { return []; } })()) if (!live.has(n) && old(path.join(caches, n))) fs.rmSync(path.join(caches, n), { recursive: true, force: true });
};

// Applies one change to one source's record: a follow or a new version
// (after), an unfollow (after null), and with drop, the source a
// --replace-source takes out in the same change. The plan's digest is worked
// out again under the locks, so what applies is what the person said yes to.
// Edited copies the change would replace are saved first, in the same locked
// step, and the journal names where (captured).
export async function applyChange(env, { key, after, kind, review_id, digest, identity, replan, drop = null, installHeld = false, safetyAudit = null, allowSafetyChange = false, recordOptMemory = true }) {
  const fp = followPaths(env);
  return withLocks(fp, async () => {
    if (replan) {
      const again = replan();
      if (again.digest !== digest) throw new GskillsError('GSKILLS_FOLLOW_DIGEST_STALE', 'What this follow would change moved after you saw it, so gskills won\'t apply it. Nothing was changed.', { fix: 'Run the follow again to see the new listing.' });
      after = { ...again.record, approved_at: new Date().toISOString() };
    }
    const records = readRecords(fp);
    const before = records.sources[key] ?? null;
    if (!replan && (before?.digest ?? null) !== (digest ?? null)) throw new GskillsError('GSKILLS_FOLLOW_DIGEST_STALE', identity + ' changed after you saw it, so gskills won\'t apply this. Nothing was changed.', { fix: 'gskills follow list   (shows what it follows now), then run the command again.' });
    const dropped = drop ? records.sources[drop] ?? null : null;
    if (drop && !dropped) throw new GskillsError('GSKILLS_USAGE', 'The source --replace-source names is no longer followed. Nothing was changed.', { fix: 'gskills follow list' });
    const auditBase = before ?? dropped;
    if (kind === 'unload' && after) {
      const approved = new Set(before?.skills.map((s) => s.name));
      const files = new Map(before?.files.map(([p, m, oid]) => [p, m + ':' + oid]));
      if (before?.commit !== after.commit || after.skills.some((s) => !approved.has(s.name)) || after.files.some(([p, m, oid]) => files.get(p) !== m + ':' + oid)) {
        throw new GskillsError('GSKILLS_FOLLOW_DIGEST_STALE', 'The approved source changed during the unload. Nothing was changed.', { fix: 'Run the follow review again.' });
      }
    }
    let effectiveAudit = safetyAudit;
    if (auditBase && after && kind !== 'unload') {
      if (safetyAudit) {
        if ((safetyAudit.dropped_tree_digest ?? null) !== (before && dropped ? dropped.tree_digest : null) || safetyAudit.before_tree_digest !== (auditBase.tree_digest ?? null) || safetyAudit.after_tree_digest !== (after.tree_digest ?? null)) {
          throw new GskillsError('GSKILLS_FOLLOW_SAFETY_AUDIT_FAILED', 'Followed source contents changed while the safety-diff audit ran; failing closed.', {
            side: 'none',
            fix: 'Re-run the follow or review command so the safety-diff check runs against the current commit',
            recovery: 'Nothing was changed. The previously approved version keeps loading.',
          });
        }
        if (safetyAudit.blocked) {
          if (recordOptMemory) {
            try { recordFollowSafetyOutcomes(safetyAudit, { env, paths: fp, action: safetyAudit.fail_closed ? 'held_fail_closed' : 'blocked' }); } catch (e) { process.stderr.write('Warning: could not write opt-memory.jsonl: ' + (e?.message ?? String(e)) + '\n'); }
          }
          throw followSafetyError(safetyAudit, { identity });
        }
      } else {
        const directAudit = await auditFollowUpdate(env, { before: auditBase, dropped: before ? dropped : null, after, safetyCfg: { mode: 'deterministic', enabledLayer2: false, auditorModels: [], authorModel: 'external', allowSafetyChange, provider: null, baseUrl: null, apiKeyEnv: null, maxTokens: undefined } });
        effectiveAudit = directAudit;
        if (directAudit.blocked) {
          if (recordOptMemory) {
            try { recordFollowSafetyOutcomes(directAudit, { env, paths: fp, action: 'blocked' }); } catch (e) { process.stderr.write('Warning: could not write opt-memory.jsonl: ' + (e?.message ?? String(e)) + '\n'); }
          }
          throw followSafetyError(directAudit, { identity });
        }
      }
    }
    const safetyRecords = recordOptMemory && effectiveAudit?.skills?.length
      ? buildFollowSafetyRecords(effectiveAudit, { action: 'applied', editId: after?.commit ?? null }).map((record) => ({ ...record, event_id: randomUUID() }))
      : [];
    const captured = captureBefore(fp, env, records, [key, drop].filter(Boolean), kind === 'unfollow' ? 'unfollowing it' : 'this ' + kind);
    const j = {
      schema: 1,
      kind,
      review_id,
      digest: digest ?? null,
      key,
      identity,
      status: 'running',
      started_at: new Date().toISOString(),
      before,
      after,
      ...(drop ? { drop, dropped } : {}),
      ...(safetyRecords.length ? { safety_records: safetyRecords, opt_memory_recorded: false } : {}),
      captured,
      steps: Object.fromEntries(STEPS.map((s) => [s, 'pending'])),
    };
    const done = await runSteps(fp, env, j);
    prune(fp);
    return done;
  }, { installHeld });
}

// --resume and --undo: the same steps again, toward the journal's after or
// its before.
export async function resumeChange(env, id, { undo = false } = {}) {
  const fp = followPaths(env);
  return withLocks(fp, async () => {
    const j = readJournal(fp, id);
    if (!j) throw new GskillsError('GSKILLS_USAGE', 'There is no follow change with review id ' + printable(String(id)) + ' on this machine. Nothing was changed.', { fix: 'gskills follow list   (shows each source with its review id)' });
    if (!undo && j.status === 'done') {
      if (j.safety_records?.length && !j.opt_memory_recorded) {
        flushFollowSafetyJournal(fp, j, true);
        saveJournal(fp, j);
      }
      return { ...j, already: true };
    }
    if (undo && j.status === 'undone') return { ...j, already: true };
    const records = readRecords(fp);
    const now = records.sources[j.key] ?? null;
    const expect = undo && j.status === 'done' ? [j.after] : [j.before, j.after];
    const dropNow = j.drop ? records.sources[j.drop] ?? null : null;
    const dropOk = !j.drop || (undo && j.status === 'done' ? !dropNow : !dropNow || dropNow.digest === j.dropped?.digest);
    if (!dropOk) throw new GskillsError('GSKILLS_USAGE', j.dropped.identity + ' was followed again since this change (review ' + dropNow.review_id + '), so ' + (undo ? 'undoing' : 'finishing') + ' review ' + id + ' would undo that too. Nothing was changed.', { fix: 'gskills follow --undo ' + dropNow.review_id });
    if (!expect.some((x) => (x?.digest ?? null) === (now?.digest ?? null))) throw new GskillsError('GSKILLS_USAGE', j.identity + ' has changed again since this change' + (now ? ' (review ' + now.review_id + ')' : ' (it was unfollowed)') + ', so ' + (undo ? 'undoing' : 'finishing') + ' review ' + id + ' would undo that too. Nothing was changed.', { fix: now ? 'gskills follow --undo ' + now.review_id : 'gskills follow ' + j.identity + '   (to follow it again)' });
    const captured = captureBefore(fp, env, records, [j.key, j.drop].filter(Boolean), undo ? 'undoing this change' : 'finishing this change');
    const next = { ...j, undoing: undo || j.undoing, status: 'running', captured: [...(j.captured ?? []), ...captured], steps: Object.fromEntries(STEPS.map((s) => [s, 'pending'])) };
    delete next.error;
    return runSteps(fp, env, next, true);
  });
}

// The latest finished follow change newer than the given time, for rollback.
export function latestChange(env, newerThan = 0) {
  const fp = followPaths(env);
  let best = null;
  for (const n of (() => { try { return fs.readdirSync(fp.journals); } catch { return []; } })()) {
    const j = readJson(path.join(fp.journals, n), null);
    const t = Date.parse(j?.finished_at ?? '');
    if (j?.status === 'done' && t > newerThan && (!best || t > Date.parse(best.finished_at))) best = j;
  }
  return best;
}

// Read-only: every source with its skills, and any change that stopped.
export function followList(env) {
  const fp = followPaths(env);
  const records = readRecords(fp);
  const now = destination(fp, env);
  const sources = Object.entries(records.sources).map(([key, r]) => ({
    source: r.identity, ref: r.ref, path: r.path, commit: r.commit, plugin: r.plugin, version: r.version, harnesses: r.harnesses, review_id: r.review_id,
    approved_at: r.approved_at ?? null, check_version: r.check_version, skills: r.skills.map((s) => ({ name: s.name, verdict: s.verdict, claude_code: r.harnesses.includes('claude-code') ? s.claude_id : null, codex: r.harnesses.includes('codex') ? s.id : null })),
    replace: r.replace, pinned: Boolean(r.pinned), edited: drifted(fp, records, key).map((d) => d.place), held_out_of_codex: heldOut(r, now),
    held_out_still_in_codex: heldOut(r, now) && r.harnesses.includes('codex') ? r.skills.map((s) => path.join(fp.codexSkills, s.name)).filter(isDir) : [],
  }));
  const stopped = [];
  for (const n of (() => { try { return fs.readdirSync(fp.journals); } catch { return []; } })()) {
    const j = readJson(path.join(fp.journals, n), null);
    if (j && (j.status === 'failed' || j.status === 'running')) stopped.push({ review_id: j.review_id, source: j.identity, kind: j.kind, step: j.current ?? null });
  }
  return { sources, stopped };
}

// The followed lines for gskills status and doctor: each source, and each
// Codex name that something earlier in GBrain's list now shadows.
export function followHealth(env) {
  const fp = followPaths(env);
  const records = readRecords(fp);
  if (!Object.keys(records.sources).length) return null;
  const state = readJson(fp.state, null);
  const winners = codexWinners(fp, fp, state);
  const dirs = codexDirs(fp).map((d) => path.resolve(d));
  const problems = [];
  const codex = Object.values(records.sources).filter((r) => r.harnesses.includes('codex'));
  if (codex.length && !dirs.includes(fp.codexSkills)) problems.push(usesLocalResolver(state) ? 'the local followed Codex skills folder ' + fp.codexSkills + ' is missing, so Codex can\'t load followed skills' : 'GBrain\'s ' + CODEX_DIRS + ' no longer lists ' + fp.codexSkills + ', so Codex can\'t load followed skills');
  for (const r of codex) for (const s of r.skills) {
    const w = winners.get(s.id);
    if (w && !r.replace.includes(s.name)) problems.push('Codex skill ' + s.id + ' from ' + r.identity + ' is shadowed by ' + w.folder);
  }
  const list = followList(env);
  for (const s of list.sources) for (const e of s.edited) problems.push('the followed copy ' + e + ' was edited');
  for (const s of list.sources) for (const e of s.held_out_still_in_codex) problems.push('the followed copy ' + e + ' of ' + s.source + ' is held out of Codex but still in its folder' + (s.edited.includes(e) ? ', because you edited it' : ' until the next Codex session'));
  for (const s of list.stopped) problems.push('a ' + s.kind + ' of ' + s.source + ' stopped part way; gskills follow status ' + s.review_id);
  return { sources: list.sources.length, skills: list.sources.reduce((n, s) => n + s.skills.length, 0), problems };
}

export { destination, heldOut, STEPS, stable };
