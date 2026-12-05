// One whole-set run of a frozen candidate against a sealed set: validate the
// request, make the checks that come before any decryption, decrypt into a
// RAM folder, run the eval runner as a child process with its homes in that
// folder and its output captured there, seal everything it wrote, prove the
// folder is gone, and stage a verdict. The runner contract is in
// docs/custody.md ("The runner contract").
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ageCheck, decryptToRam, encrypt } from './age.mjs';
import { checkOpen, loadState, rebuild } from './counter.mjs';
import { keyedHex, loadSalt, setDigest } from './digest.mjs';
import { actorOf, append, BRIDGE_STOPS, ID, INCOMPLETE_REASONS, readLog, REFUSALS, requireCleanLog, RUNNER_STOP, verifyLines, withCustodyLock } from './log.mjs';
import { again, args, canonical, cli, CustodyError, custodyRoot, emit, ensureDir, fail, guardCustodyWrite, guardPlaintextWrite, inside, isMain, killGroup, layout, makeRunDir, ramBase, readJson, removeFile, removeRunDir, REPO_DIR, requirePrivate, SETSID, sha256, writeCustodyFile } from './paths.mjs';
import { extractSkill, NEW_SKILL, NEW_SKILL_ARMS, newSkillCommit, newSkillProblem } from './newskill.mjs';
import { checkModel, egressHosts, modelFamily, MODELS, PROVIDERS, providerKeys } from './providers.mjs';
import { buildVerdict } from './verdict.mjs';

export const INSTALL_PATHS = ['install.mjs', 'package.json', 'bin', 'hooks', 'lib/install'];
const MAX_OUTPUT = 512 * 1024 * 1024;
// The largest sealed outputs file a reading reads: MAX_OUTPUT of files as
// base64 in JSON, with room for their paths and age's own framing.
const MAX_SEALED_OUTPUT = 2 * MAX_OUTPUT;

function git(repo, argv) {
  const r = spawnSync('git', ['-C', repo, ...argv], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  return r.status === 0 ? r.stdout : null;
}

function filesUnder(dir) {
  const out = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) out.push(p);
    }
  };
  if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) walk(dir);
  else if (fs.existsSync(dir)) out.push(dir);
  return out;
}

export function installDigest(repo = REPO_DIR) {
  const parts = [];
  for (const rel of INSTALL_PATHS) for (const f of filesUnder(path.join(repo, rel))) parts.push(path.relative(repo, f), fs.readFileSync(f).toString('base64'));
  return sha256(parts.join('\0'));
}

function headCommit(repo) {
  const head = (git(repo, ['rev-parse', 'HEAD']) ?? '').trim();
  if (!/^[0-9a-f]{40}$/.test(head)) fail('CODE_NOT_PINNED');
  return head;
}

// git status trusts the index, so a file flagged assume-unchanged or
// skip-worktree could hide a change from it: any such flag is refused too.
function hiddenFromStatus(repo, rels) {
  const tags = git(repo, ['-c', 'core.fsmonitor=false', 'ls-files', '-v', '--', ...rels]);
  return tags === null || tags.split('\n').some((l) => l !== '' && (/^[a-z]/.test(l) || l.startsWith('S ')));
}

function cleanTree(repo, rels) {
  const status = git(repo, ['status', '--porcelain', '--untracked-files=all', '--', ...rels]);
  if (status === null || status.trim() !== '' || hiddenFromStatus(repo, rels)) fail('CODE_NOT_PINNED');
}

// The hosting service's Setup state, as the operator read it from the service
// (for example {"active_version": null, "snapshots": "disabled"}). The tools
// can't read it themselves, so it is an input, compared whole with the pin.
export function readSetupState(file) {
  const v = readJson(file, 'SETUP_STATE_MISSING', 'SETUP_STATE_BAD');
  if (!v || typeof v !== 'object' || Array.isArray(v) || canonical(v).length > 4096) fail('SETUP_STATE_BAD');
  return v;
}

export function pinSetup(root, setupState, repo = REPO_DIR) {
  cleanTree(repo, ['tools/custody', 'runner', ...INSTALL_PATHS]);
  const pin = { version: 1, setup_state: setupState, install_digest: installDigest(repo), commit: headCommit(repo), pinned_at: new Date().toISOString() };
  ensureDir(layout(root).state, root);
  writeCustodyFile(layout(root).setupPin, root, JSON.stringify(pin, null, 2) + '\n');
  return pin;
}

// The one runner a counted run accepts: custody's bridge to the pinned
// skill-eval runner. Until the bridge is in the tree, counted runs are refused.
export const BRIDGE = 'tools/custody/bridge.mjs';
export const RUNNER_PIN = 'runner/pin.json';

// The skill-eval checkout the runner uses, checked here against runner/pin.json
// rather than trusted from the runner's own fetch: the folder holds its own
// git checkout, fetched from the pinned repository, at the pinned commit and
// tree, with no tracked file changed, no untracked or ignored file other than
// its installed node_modules, and the pinned bun.lock. Returns its real path,
// which is the folder the runner is given.
export function checkRunnerDir(dir, repo = REPO_DIR) {
  const pin = readJson(path.join(repo, RUNNER_PIN), 'RUNNER_PIN', 'RUNNER_PIN');
  const real = fs.existsSync(dir) ? fs.realpathSync(dir) : fail('RUNNER_PIN');
  const rgit = (argv) => (git(real, ['-c', 'core.fsmonitor=false', ...argv]) ?? '').trim();
  if (!fs.lstatSync(path.join(real, '.git'), { throwIfNoEntry: false })?.isDirectory()) fail('RUNNER_PIN');
  if (rgit(['rev-parse', '--show-toplevel']) !== real || rgit(['rev-parse', '--absolute-git-dir']) !== path.join(real, '.git')) fail('RUNNER_PIN');
  if (rgit(['config', '--get', 'remote.origin.url']) !== pin.repo) fail('RUNNER_PIN');
  if (rgit(['rev-parse', 'HEAD']) !== pin.commit || rgit(['rev-parse', 'HEAD^{tree}']) !== pin.tree) fail('RUNNER_PIN');
  const status = git(real, ['-c', 'core.fsmonitor=false', 'status', '--porcelain', '--untracked-files=normal', '--ignored=matching']);
  if (status === null || status.split('\n').some((l) => l !== '' && l !== '!! node_modules/') || hiddenFromStatus(real, [])) fail('RUNNER_PIN');
  const lock = path.join(real, 'bun.lock');
  if (!fs.existsSync(lock) || sha256(fs.readFileSync(lock)) !== pin.bun_lock_sha256) fail('RUNNER_PIN');
  return real;
}

// The project's Setup version and install scripts match the pin, the custody
// code and the runner are the pinned commit with no local edits, a counted run
// names the bridge by its own path, with no link anywhere in it, and the
// skill-eval checkout matches runner/pin.json. The file that runs is the real
// path checked here.
export function checkPins(root, setupState, runner, runnerDir, dryRun, repo = REPO_DIR) {
  const pin = readJson(layout(root).setupPin, 'SETUP_UNPINNED');
  if (!pin.setup_state || canonical(setupState) !== canonical(pin.setup_state) || installDigest(repo) !== pin.install_digest) fail('SETUP_CHANGED');
  if (headCommit(repo) !== pin.commit) fail('CODE_NOT_PINNED');
  const top = fs.realpathSync(repo);
  const bridge = path.join(top, BRIDGE);
  if (!dryRun && (path.resolve(runner) !== bridge || !fs.existsSync(bridge) || fs.realpathSync(bridge) !== bridge)) fail('RUNNER_NOT_BOUND');
  const real = fs.existsSync(runner) ? fs.realpathSync(runner) : fail('RUNNER_MISSING');
  if (!inside(real, top)) fail('RUNNER_OUTSIDE_REPO');
  const rel = path.relative(top, real);
  if (git(repo, ['ls-files', '--error-unmatch', '--', rel]) === null) fail('RUNNER_NOT_TRACKED');
  cleanTree(repo, ['tools/custody', path.dirname(rel), 'runner', ...INSTALL_PATHS]);
  return { commit: pin.commit, runner: rel, runnerFile: real, runnerDir: checkRunnerDir(runnerDir, repo) };
}

const NAME = ID.name;
// An arm's kind follows from its name, because the kind decides which
// comparisons the opened-share codes apply to (verdict.mjs).
const KINDS = { before: 'target', after: 'target', told: 'target', absent: 'product', none: 'product' };
const REQUEST_KEYS = ['version', 'request_id', 'run', 'candidate_commit', 'base_commit', 'skill', 'set_id', 'family', 'purpose', 'arms', 'models', 'judge', 'tries', 'budget_usd', 'prereg', 'comparisons'];
const SUBSET_KEYS = ['cases', 'case_ids', 'subset', 'only', 'sample', 'categories'];

export function validateRequest(req) {
  if (!req || typeof req !== 'object' || Array.isArray(req)) fail('REQUEST_FIELD');
  for (const k of Object.keys(req)) {
    if (SUBSET_KEYS.includes(k)) fail('SUBSET_REFUSED');
    if (!REQUEST_KEYS.includes(k)) fail('REQUEST_FIELD', { field: /^[a-z_]{1,32}$/.test(k) ? k : 'unknown' });
  }
  const bad = (field) => fail('REQUEST_FIELD', { field });
  if (req.version !== 1) bad('version');
  if (!ID.request.test(req.request_id ?? '')) bad('request_id');
  if (!/^[0-9a-f]{40}$/.test(req.candidate_commit ?? '')) bad('candidate_commit');
  if (!/^[0-9a-f]{40}$/.test(req.base_commit ?? '')) bad('base_commit');
  if (!NAME.test(req.skill ?? '')) bad('skill');
  if (!ID.set.test(req.set_id ?? '')) bad('set_id');
  if (!NAME.test(req.family ?? '')) bad('family');
  if (!['run', 'confirmation'].includes(req.purpose)) bad('purpose');
  if (!/^[A-Za-z0-9_.\/-]{1,200}$/.test(req.prereg ?? '')) bad('prereg');
  if (!Number.isSafeInteger(req.tries) || req.tries < 1 || req.tries > 10) bad('tries');
  if (typeof req.budget_usd !== 'number' || !(req.budget_usd > 0) || req.budget_usd > 5000) bad('budget_usd');
  if (!Array.isArray(req.arms) || req.arms.length < 2 || req.arms.length > 8) bad('arms');
  for (const a of req.arms) if (!a || Object.keys(a).sort().join() !== 'kind,name' || !NAME.test(a.name ?? '') || !['product', 'target'].includes(a.kind) || (Object.hasOwn(KINDS, a.name) && KINDS[a.name] !== a.kind)) bad('arms');
  if (new Set(req.arms.map((a) => a.name)).size !== req.arms.length) bad('arms');
  if (req.run !== undefined && req.run !== NEW_SKILL) bad('run');
  const fresh = req.run === NEW_SKILL;
  // The arm named new is a new skill's copy, so no other run may hold one.
  if (!fresh && req.arms.some((a) => a.name === 'new')) bad('arms');
  // A new-skill run holds the candidate's copy of the skill and the two
  // controls, nothing else, and compares that copy with a control, so its
  // verdict can't be read as a before-and-after comparison of a skill.
  if (fresh && (req.arms.length !== Object.keys(NEW_SKILL_ARMS).length || req.arms.some((a) => !Object.hasOwn(NEW_SKILL_ARMS, a.name) || NEW_SKILL_ARMS[a.name] !== a.kind))) bad('arms');
  // With no cut-down arm nothing of a candidate runs, so the receipt may only
  // name the commit the before arm runs from. A new skill's copy comes from a
  // candidate that can't be the base, which lacks the skill.
  if (fresh ? req.candidate_commit === req.base_commit : (!req.arms.some((a) => a.name === 'after') && req.candidate_commit !== req.base_commit)) bad('candidate_commit');
  if (!Array.isArray(req.models) || !req.models.length || req.models.length > 4 || new Set(req.models).size !== req.models.length) bad('models');
  for (const m of req.models) {
    const confirm = req.purpose === 'confirmation' && MODELS[m]?.roles.includes('confirmation');
    checkModel(m, { role: confirm ? 'confirmation' : 'subject', sealed: true });
  }
  if (req.judge !== null && req.judge !== undefined) {
    checkModel(req.judge, { role: 'judge', sealed: true });
    if (req.models.some((m) => modelFamily(m) === modelFamily(req.judge))) bad('judge');
  }
  if (!Array.isArray(req.comparisons) || !req.comparisons.length || req.comparisons.length > 8) bad('comparisons');
  const arms = req.arms.map((a) => a.name);
  for (const c of req.comparisons) {
    if (!c || Object.keys(c).sort().join() !== 'control,margin_points,mdd_points,rule,treatment') bad('comparisons');
    if (!arms.includes(c.treatment) || !arms.includes(c.control) || c.treatment === c.control) bad('comparisons');
    if (!['superior', 'non_inferior'].includes(c.rule) || !(c.margin_points >= 0 && c.margin_points <= 100) || !(c.mdd_points > 0 && c.mdd_points <= 100)) bad('comparisons');
    if (fresh && c.treatment !== 'new') bad('comparisons');
  }
  return req;
}

// Every time a body may reach a model, counted before the set is opened, by
// the pinned runner's own planning rules: each subject model gets every arm
// (the bridge's absent arm included, which it adds when the request has none)
// and the rerun stage once more for every try, and the judge grades both
// rounds of every subject's sessions.
export function plannedSends(req, caseIds) {
  const arms = req.arms.length + (req.arms.some((a) => a.name === 'absent') ? 0 : 1);
  const out = {};
  for (const m of req.models) out[m] = Object.fromEntries(caseIds.map((c) => [c, 2 * arms * req.tries]));
  if (req.judge) out[req.judge] = Object.fromEntries(caseIds.map((c) => [c, 2 * arms * req.tries * req.models.length]));
  return out;
}

// The runner's spend ledger and approval record live on this machine's own
// disk, outside the custody root and the RAM folders, with a copy in the
// custody root after every run. The newest CLOSE or RESTORE line records the
// copy's hash, so a copy that no longer matches is refused before any run.
export const ledgerDir = (env = process.env) => path.resolve(env.GSKILLS_CUSTODY_LEDGER || path.join(os.homedir(), '.local', 'state', 'gskills-custody', 'ledger'));
const BRIDGE_MIN_MS = 10 * 60000;
const backupRoot = (root) => path.join(layout(root).state, 'ledger-backup');

// A file beside the live ledger naming this custody folder, the copy the
// ledger was last backed up to or restored from, and the copy the log named
// then. A replaced machine loses it with the ledger, and a ledger brought back
// from an older copy of the machine names an older copy, so either is refused
// instead of being backed up over the newest one. A run that died after its
// copy and before its CLOSE leaves a marker one copy ahead of the log, which
// is accepted while that copy is still there.
const markerOf = (dir) => dir.replace(/\/+$/, '') + '.custody';
const markLedger = (root, dir, hash, prev) => fs.writeFileSync(markerOf(dir), JSON.stringify({ custody: fs.realpathSync(root), ledger: hash, prev }) + '\n', { mode: 0o600 });
function marked(root, dir, newest) {
  try {
    const m = JSON.parse(fs.readFileSync(markerOf(dir), 'utf8'));
    if (m.custody !== fs.realpathSync(root)) return false;
    return m.ledger === newest || (m.prev === newest && typeof m.ledger === 'string' && /^[0-9a-f]{64}$/.test(m.ledger) && fs.existsSync(path.join(backupRoot(root), m.ledger)));
  } catch {
    return false;
  }
}

function treeHash(dir) {
  const files = Object.fromEntries(filesUnder(dir).map((f) => [path.relative(dir, f), sha256(fs.readFileSync(f))]));
  return sha256(canonical(files));
}

// The newest line that says where the ledger's copy is: a CLOSE of a run that
// used the ledger, a RESTORE or a BACKUP. A CLOSE whose copy failed carries
// ledger: null, so nothing passes on the older copy until backup-ledger takes a
// new one. good: true skips those, for the newest copy that exists.
const namesLedger = (l) => (l.kind === 'CLOSE' && l.ledger !== undefined) || l.kind === 'RESTORE' || l.kind === 'BACKUP';
const ledgerLineIn = (lines, good = false) => [...lines].reverse().find((l) => namesLedger(l) && (!good || l.ledger));
const ledgerLine = (root, good = false) => ledgerLineIn(readLog(root), good);

function checkBackup(root, good = false) {
  const last = ledgerLine(root, good);
  if (!last) return null;
  if (last.ledger === null) fail('LEDGER_BACKUP_FAILED');
  const dir = path.join(backupRoot(root), last.ledger);
  if (!fs.existsSync(dir) || !filesUnder(dir).length) fail('LEDGER_BACKUP_MISSING');
  if (treeHash(dir) !== last.ledger) fail('LEDGER_BACKUP_MISMATCH');
  return dir;
}

function liveLedger(root, env) {
  const dir = ledgerDir(env);
  const st = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!st) fail('LEDGER_MISSING');
  if (!st.isDirectory() || st.isSymbolicLink() || (st.mode & 0o077) !== 0) fail('LEDGER_PATH');
  const real = fs.realpathSync(dir);
  if (inside(real, fs.realpathSync(root)) || inside(real, fs.realpathSync(ramBase(env)))) fail('LEDGER_PATH');
  // An empty folder is a ledger that was never restored: a run would back it
  // up over the only good copy.
  if (!filesUnder(real).length) fail('LEDGER_MISSING');
  return real;
}

// The live ledger's hash for a resolve's CLOSE, or null when there is none or
// its marker doesn't name the newest good copy (a ledger brought back from an
// older snapshot), so backup-ledger refuses it and only --missing-spend is left.
export function liveLedgerHash(root, env = process.env) {
  try {
    const real = liveLedger(root, env);
    const newest = ledgerLine(root, true)?.ledger;
    if (newest && !marked(root, real, newest)) return null;
    return treeHash(real);
  } catch {
    return null;
  }
}

export function checkLedger(root, env = process.env) {
  const backup = checkBackup(root);
  const real = liveLedger(root, env);
  if (backup && !marked(root, real, path.basename(backup))) fail('LEDGER_NOT_RESTORED');
  return { dir: real, db: path.join(real, 'ledger.sqlite'), record: path.join(real, 'record') };
}

// Copies the live ledger into the custody root, in a folder named by its
// hash, and returns the hash for the CLOSE line. The copy goes straight into
// that folder with no rename (see writeCustodyFile) and is hashed again, so a
// copy a crash left short is copied over the next time. Older copies go only once a
// later line names the new one, so a crash before the CLOSE leaves the copy
// the log names where it was.
function backupLedger(root, dir, expect = null) {
  ensureDir(layout(root).state, root);
  const hash = treeHash(dir);
  if (expect && hash !== expect) fail('LEDGER_CHANGED');
  const copy = path.join(ensureDir(backupRoot(root), root), hash);
  if (!fs.existsSync(copy) || treeHash(copy) !== hash) {
    for (const f of filesUnder(dir)) {
      const to = guardCustodyWrite(path.join(ensureDir(path.join(copy, path.dirname(path.relative(dir, f))), root), path.basename(f)), root);
      again(() => {
        removeFile(to);
        fs.copyFileSync(f, to, fs.constants.COPYFILE_EXCL);
      });
    }
    if (treeHash(copy) !== hash) {
      try {
        fs.rmSync(copy, { recursive: true, force: true });
      } catch {}
      fail('LEDGER_CHANGED');
    }
  }
  markLedger(root, dir, hash, ledgerLine(root, true)?.ledger ?? null);
  return hash;
}

// Removes only copies an earlier line named, never the one this run kept or
// the one the log names now, with the log read again before each removal. A
// copy no line names yet (a later run's, before its CLOSE, one a crashed run
// left, or one still being written) is left alone.
export function pruneBackups(root, keep) {
  const base = backupRoot(root);
  try {
    for (const n of fs.existsSync(base) ? fs.readdirSync(base) : []) {
      const lines = readLog(root);
      if (n === keep || n === ledgerLineIn(lines, true)?.ledger || !lines.some((l) => namesLedger(l) && l.ledger === n)) continue;
      fs.rmSync(guardCustodyWrite(path.join(base, n), root), { recursive: true, force: true });
    }
  } catch {}
}

// After a run's copy failed: copies the live ledger, and keeps the copy only if
// it is exactly the ledger that run left (its CLOSE records the ledger's hash
// as live), then logs a BACKUP line naming the copy. Any other ledger, such as one brought back from
// a snapshot, may lack that run's spend: restore-ledger --missing-spend.
export function backupLedgerNow(root, env = process.env) {
  requireCleanLog(root);
  const failed = ledgerLine(root);
  if (failed?.ledger !== null) fail('LEDGER_BACKUP_CURRENT');
  const real = liveLedger(root, env);
  if (!failed.live) fail('LEDGER_CHANGED');
  const hash = backupLedger(root, real, failed.live);
  append(root, { kind: 'BACKUP', ledger: hash }, actorOf(env));
  pruneBackups(root, hash);
  return { ledger: 'backed-up', hash };
}

// After the machine was replaced: copies the checked backup to the live
// ledger folder, which must be missing or empty, and logs a RESTORE line.
// A run whose copy failed, or that log.mjs resolve closed, is missing from
// every copy, so a restore after one is refused unless the operator accepts
// that with --missing-spend, which names those runs on the RESTORE line.
export function restoreLedger(root, env = process.env, missingSpend = false) {
  requireCleanLog(root);
  const failed = failedSince(root);
  if (failed.length && !missingSpend) fail('LEDGER_BACKUP_FAILED');
  const from = checkBackup(root, missingSpend);
  if (!from) fail('LEDGER_BACKUP_MISSING');
  const dir = ledgerDir(env);
  if (fs.existsSync(dir) && fs.readdirSync(dir).length) fail('LEDGER_PRESENT');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  for (const f of filesUnder(from)) {
    const to = path.join(dir, path.relative(from, f));
    fs.mkdirSync(path.dirname(to), { recursive: true, mode: 0o700 });
    fs.copyFileSync(f, to);
  }
  const hash = treeHash(dir);
  if (hash !== path.basename(from)) fail('LEDGER_BACKUP_MISMATCH');
  markLedger(root, dir, hash, hash);
  append(root, { kind: 'RESTORE', ledger: hash, ...(failed.length ? { missing: failed } : {}) }, actorOf(env));
  pruneBackups(root, hash);
  return { ledger: 'restored', hash, ...(failed.length ? { missing: failed } : {}) };
}

// Counted runs since the last good copy whose spend no copy holds: a run whose
// copy failed (ledger: null) and a run log.mjs resolve closed (no ledger).
function failedSince(root) {
  const lines = readLog(root);
  const good = ledgerLineIn(lines, true);
  return lines.filter((l) => l.seq > (good?.seq ?? -1) && l.kind === 'CLOSE' && l.purpose === 'run' && !l.ledger).map((l) => l.request);
}

// The runner's own record of the trial image it built, from its state folder
// on this machine; the bridge puts it in the run's RAM state folder so the run
// uses that image instead of building one.
export function runnerImages(env = process.env) {
  const capy = path.join(os.homedir(), '.capy', 'work');
  const state = env.XDG_STATE_HOME ? path.join(env.XDG_STATE_HOME, 'gstack-evals') : fs.existsSync(capy) ? path.join(capy, 'gstack-evals') : path.join(os.homedir(), '.local', 'state', 'gstack-evals');
  const dir = path.join(state, 'images');
  const out = {};
  for (const f of fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []) if (/^trial-[0-9a-f]{64}\.json$/.test(f)) out[f] = fs.readFileSync(path.join(dir, f)).toString('base64');
  return out;
}

export const dockerEnv = (env) => Object.fromEntries(['GSTACK_EVALS_DOCKER_BIN', 'DOCKER_HOST'].filter((k) => env[k]).map((k) => [k, env[k]]));

// The bridge's first start, before OPEN and with no key: Docker, the runner's
// images and a budget that covers the runner's smallest spend cap. A refusal
// here opens nothing, so it costs nothing.
function bridgePreflight(pins, req, cases, images, dryRun, env) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gskills-custody-plan-'));
  try {
    const input = path.join(tmp, 'plan.json');
    fs.writeFileSync(input, JSON.stringify({ version: 1, runner_dir: pins.runnerDir, arms: req.arms, models: req.models, judge: req.judge ?? null, tries: req.tries, cases, budget_usd: req.budget_usd, runner_images: images, ram_dir: ramBase(env), dry_run: dryRun, ...(req.run ? { run: req.run } : {}) }), { mode: 0o600 });
    const r = spawnSync(process.execPath, [pins.runnerFile, '--preflight', '--input', input], { cwd: tmp, env: { PATH: env.PATH, LANG: 'C.UTF-8', HOME: env.HOME ?? os.homedir(), TMPDIR: tmp, ...dockerEnv(env) }, stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8', timeout: 5 * 60000, killSignal: 'SIGKILL' });
    if (r.error || r.status !== 0) {
      let code = null;
      try {
        code = JSON.parse(String(r.stdout).trim().split('\n').pop()).stop;
      } catch {}
      fail('BRIDGE_PREFLIGHT', { stop: /^[A-Z][A-Z0-9_]{1,40}$/.test(code ?? '') ? code : 'UNKNOWN' });
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// The runner's stop codes as the wrapper's status file can name them: a
// failure code (E_ or CALIBRATION_) or one of the record's findings that end a
// run incomplete (RECORD_STOPS), from gskills-eval's own list or the pinned
// runner's, or E_EXIT_<n>. Both lists are read before OPEN, right after the pin
// checks, with nothing decrypted and no key in the environment; one that can't
// be read adds nothing.
function runnerStops(runnerDir, env) {
  const script = 'const out = [];\n' +
    'try { out.push(...(await import(' + JSON.stringify(path.join(REPO_DIR, 'runner', 'src', 'custody.ts')) + ')).KNOWN_CODES); } catch {}\n' +
    'try { for (const [k, c] of Object.entries((await import(' + JSON.stringify(path.join(runnerDir, 'src', 'errors', 'codes.ts')) + ')).CODES)) if (c?.exit !== null) out.push(k); } catch {}\n' +
    'console.log(JSON.stringify(out));\n';
  const codes = new Set(['E_EXIT_1', 'E_EXIT_2', 'E_EXIT_3', 'E_EXIT_4']);
  const r = spawnSync('bun', ['-e', script], { cwd: runnerDir, env: { PATH: env.PATH, LANG: 'C.UTF-8', HOME: env.HOME }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 60000, killSignal: 'SIGKILL' });
  try {
    for (const c of JSON.parse(String(r.stdout).trim().split('\n').pop())) if (typeof c === 'string' && c !== 'UNKNOWN' && RUNNER_STOP.test(c)) codes.add(c);
  } catch {}
  return codes;
}

// Why a keyed start failed, from the bridge's last line, which is sealed with
// the outputs: its stop code and the runner's, each passed on only when it is
// on its fixed list and UNKNOWN otherwise, and the runner's two egress checks
// when they are booleans. Nothing else from the line is kept. Only the end of
// the file is read: the line is short, and the rest can be large.
const STOP_TAIL = 64 * 1024;
function tailLines(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const n = Math.min(size, STOP_TAIL);
    const buf = Buffer.alloc(n);
    fs.readSync(fd, buf, 0, n, size - n);
    return buf.toString('utf8').trim().split('\n');
  } finally {
    fs.closeSync(fd);
  }
}
function keyedStop(runDir, stops, withStop) {
  let line = null;
  try {
    line = JSON.parse(tailLines(path.join(runDir, 'runner.stdout')).at(-1));
  } catch {}
  return stopFields(line, stops, withStop);
}
function stopFields(line, stops, withStop) {
  if (!line || typeof line !== 'object' || Array.isArray(line)) line = {};
  const out = {};
  if (withStop) out.stop = BRIDGE_STOPS.includes(line.stop) ? line.stop : 'UNKNOWN';
  if (out.stop === 'RUN_INCOMPLETE' && INCOMPLETE_REASONS.includes(line.incomplete_reason)) out.incomplete_reason = line.incomplete_reason;
  if (line.runner_stop !== undefined) out.runner_stop = stops.has(line.runner_stop) ? line.runner_stop : 'UNKNOWN';
  for (const k of ['egress_network', 'egress_probe']) if (typeof line[k] === 'boolean') out[k] = line[k];
  return out;
}
const STOP_FIELDS = ['stop', 'incomplete_reason', 'runner_stop', 'egress_network', 'egress_probe'];
const EGRESS_FIELDS = ['egress_network', 'egress_probe'];
const KEYED_FAILURES = ['RUNNER_FAILED', 'RUNNER_TIMEOUT', 'RUNNER_NO_EGRESS'];

function sendsShape(v) {
  return v && typeof v === 'object' && !Array.isArray(v) && Object.entries(v).every(([m, per]) => ID.model.test(m) && per && typeof per === 'object' && !Array.isArray(per) && Object.entries(per).every(([c, n]) => ID.case.test(c) && Number.isSafeInteger(n) && n >= 0));
}

function readResults(file) {
  let r;
  try {
    r = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    fail('RESULTS_BAD');
  }
  return checkResults(r);
}

function checkResults(r) {
  if (!r || typeof r !== 'object' || Object.keys(r).sort().join() !== 'cost_usd,egress_enforced,fix_method,runs,sends,version') fail('RESULTS_BAD');
  if (r.version !== 1 || typeof r.egress_enforced !== 'boolean' || typeof r.fix_method !== 'boolean' || typeof r.cost_usd !== 'number' || !(r.cost_usd >= 0) || !sendsShape(r.sends)) fail('RESULTS_BAD');
  return r;
}

function overPlan(actual, planned) {
  const extra = {};
  for (const [m, per] of Object.entries(actual)) {
    for (const [c, n] of Object.entries(per)) {
      const over = n - (planned[m]?.[c] ?? 0);
      if (over > 0) (extra[m] ??= {})[c] = over;
    }
  }
  return extra;
}

// The decrypted bundle must be a version 2 set and the one the log sealed:
// same id, skill, cases and fixture caps, and the same keyed digest over the
// cases, caps and claims. A swapped ciphertext is refused before the runner
// sees it.
export function checkSealed(bytes, seal, salt) {
  let b;
  try {
    b = JSON.parse(bytes.toString('utf8'));
  } catch {
    fail('SET_MISMATCH');
  }
  if (!b || typeof b !== 'object') fail('SET_MISMATCH');
  if (b.version !== 2) fail('SET_VERSION');
  if (b.set_id !== seal.set || b.skill !== seal.skill || !Array.isArray(b.cases) || !Array.isArray(b.claims) || canonical(b.caps ?? null) !== canonical(seal.caps)) fail('SET_MISMATCH');
  const ids = b.cases.map((x) => x?.id).sort();
  if (canonical(ids) !== canonical([...seal.cases].sort()) || b.cases.some((c) => c.task?.id !== c.id) || setDigest(salt, b) !== seal.digest) fail('SET_MISMATCH');
  return b;
}

// Contract lines keyed the way the pinned runner's lock carries claims: the
// file and the sha256 of the line's normalized text, sorted.
const lineKeys = (lines) => lines.map((l) => l?.file + '\0' + l?.text_sha256).sort();

// The contract lines of the candidate's copy of a new skill, read with the
// pinned runner's own extractor before OPEN, from that folder alone as
// custody's own commit holds it: git archive applies the archived commit's
// .gitattributes, and the arms install from custody's commit, not the
// candidate, under a git config of the run's own (extractSkill).
function skillLines(repo, runnerDir, req, env) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gskills-custody-lines-'));
  try {
    const dir = path.join(tmp, 'skill');
    const commit = newSkillCommit(repo, req, tmp, env);
    if (!commit || !extractSkill(repo, commit, req.skill, dir, env)) fail('SKILL_MISSING');
    const script = path.join(tmp, 'lines.ts');
    fs.writeFileSync(script, 'import { createHash } from "node:crypto";\nimport { contractLines, readSkillFiles } from ' + JSON.stringify(path.join(runnerDir, 'src', 'skill-eval', 'lock', 'contract-lines.ts')) + ';\n' +
      'console.log(JSON.stringify(contractLines(readSkillFiles(process.argv[2])).map((l) => ({ file: l.file, text_sha256: createHash("sha256").update(l.norm).digest("hex") }))));\n', { mode: 0o600 });
    const r = spawnSync('bun', [script, dir], { cwd: runnerDir, env: { PATH: env.PATH, LANG: 'C.UTF-8', HOME: env.HOME ?? os.homedir(), TMPDIR: tmp }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 60000, killSignal: 'SIGKILL' });
    let lines = null;
    try {
      lines = JSON.parse(String(r.stdout).trim().split('\n').pop());
    } catch {}
    if (r.status !== 0 || !Array.isArray(lines) || !lines.every((l) => typeof l?.file === 'string' && ID.hex64.test(l.text_sha256 ?? ''))) fail('SKILL_LINES_FAILED');
    return lineKeys(lines);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

const OUTPUT_ROOTS = ['out', 'check.stdout', 'check.stderr', 'runner.stdout', 'runner.stderr'];

function sealOutputs(root, runDir, target, env) {
  const bundle = {};
  let size = 0;
  for (const f of OUTPUT_ROOTS.flatMap((n) => filesUnder(path.join(runDir, n)))) {
    const data = fs.readFileSync(f);
    size += data.length;
    if (size > MAX_OUTPUT) fail('OUTPUT_TOO_LARGE');
    bundle[path.relative(runDir, f)] = data.toString('base64');
  }
  encrypt(Buffer.from(canonical(bundle)), root, target, env);
}

// Stages a verdict, then logs its decision (none for a dry run).
function stageVerdict(root, verdict, line, actor) {
  const staged = writeCustodyFile(path.join(ensureDir(path.join(layout(root).outbox, 'verdicts'), root), verdict.request_id + '.json'), root, JSON.stringify(verdict, null, 2) + '\n');
  try {
    if (line) append(root, line, actor);
  } catch (e) {
    // An append can fail after its line is on disk (a lock that can't be
    // released), so the staged file goes only when the log has no VERDICT.
    // If the log can't be read again or the file can't be removed, the
    // verdict stays staged, export holds it back, and the first error is
    // the one reported.
    try {
      if (!readLog(root).some((l) => l.kind === 'VERDICT' && l.request === verdict.request_id)) removeFile(staged);
    } catch {}
    throw e;
  }
}

// A counted run starts only on the request file the project lead approved:
// the operator passes the sha256 the approval names (--approved), it must be
// the sha256 of the request file's bytes, and the OPEN line records it, so the
// log shows which approved request each run spent.
export function runSet({ root, request, requestSha256, approved, runner, runnerDir, setupState, dryRun = false, timeoutMs = 6 * 3600 * 1000, repo = REPO_DIR, env = process.env }) {
  ageCheck(env);
  requirePrivate(root);
  requireCleanLog(root);
  const pins = checkPins(root, setupState, runner, runnerDir, dryRun, repo);
  const req = validateRequest(request);
  if ((!dryRun || approved !== undefined) && (!ID.hex64.test(approved ?? '') || approved !== requestSha256)) fail('REQUEST_NOT_APPROVED');
  if (req.base_commit !== pins.commit) fail('BASE_NOT_PINNED');
  // A new-skill run's commits and the contract lines of the candidate's copy,
  // checked before anything is decrypted or logged.
  const fresh = req.run === NEW_SKILL;
  const problem = fresh && newSkillProblem(repo, req);
  if (problem) fail(problem);
  const lines = fresh ? skillLines(repo, pins.runnerDir, req, env) : null;
  const actor = actorOf(env);
  const { limits, state } = loadState(root);
  const set = state.sets[req.set_id];
  if (!set || set.skill !== req.skill) fail('SET_UNKNOWN');
  const limit = plannedSends(req, set.cases);
  const planned = dryRun ? {} : limit;
  checkOpen(state, limits, { set: req.set_id, sends: planned, family: dryRun ? undefined : req.family });
  if (!SETSID) fail('SETSID_MISSING');
  const ledger = dryRun ? null : checkLedger(root, env);
  const bridged = pins.runnerFile === path.join(fs.realpathSync(repo), BRIDGE);
  // The bridge keeps five minutes back for custody-clean, so a shorter run
  // would give the wrapper no time and still spend the query.
  if (bridged && timeoutMs <= BRIDGE_MIN_MS) fail('TIMEOUT_TOO_SHORT');
  // From the keyless preflight to the OPEN line the run holds the custody lock
  // authoring holds for its whole run, so authoring's Docker controls never
  // start in between; once the run is open, authoring refuses the open log.
  const { stops, cipher, runOut, salt, seal, models, purpose, runDir, images } = withCustodyLock(root, () => {
    const images = bridged ? runnerImages(env) : {};
    if (bridged) bridgePreflight(pins, req, set.cases.length, images, dryRun, env);
    const stops = runnerStops(pins.runnerDir, env);
    const L = layout(root);
    const cipher = path.join(L.sets, req.skill, req.set_id + '.set.age');
    if (!fs.existsSync(cipher)) fail('SET_FILE_MISSING');
    const runOut = path.join(ensureDir(L.runs, root), req.request_id);
    try {
      fs.mkdirSync(runOut, { mode: 0o700 });
    } catch {
      fail('REQUEST_EXISTS');
    }
    const salt = loadSalt(root);
    const seal = readLog(root).find((l) => l.kind === 'SEAL' && l.set === req.set_id);
    const models = [...req.models, ...(req.judge ? [req.judge] : [])];
    const purpose = dryRun ? 'dry-run' : 'run';

    const runDir = makeRunDir(env);
    try {
      append(root, { kind: 'OPEN', purpose, request: req.request_id, set: req.set_id, ...(dryRun ? {} : { family: req.family, request_sha256: requestSha256 }), commit: pins.commit, cases: set.cases, ram: runDir, sends: planned, pid: process.pid }, actor, (lines, v) => {
        if (v.open.length) fail('OPEN_WITHOUT_CLOSE', { seq: v.open[0] });
        if (!dryRun && ledgerLineIn(lines)?.ledger === null) fail('LEDGER_BACKUP_FAILED');
        checkOpen(rebuild(lines, limits), limits, { set: req.set_id, sends: planned, family: dryRun ? undefined : req.family });
      });
    } catch (e) {
      removeRunDir(runDir, env);
      throw e;
    }
    return { stops, cipher, runOut, salt, seal, models, purpose, runDir, images };
  });
  let results = null;
  let failure = null;
  let extra = {};
  let keyed = false;
  let egressChecks = {};
  let outputs = null;
  try {
    const dirs = {};
    for (const d of ['home', 'claude', 'codex', 'tmp', 'xdg', 'out']) {
      dirs[d] = guardPlaintextWrite(path.join(runDir, d), runDir, env);
      fs.mkdirSync(dirs[d], { mode: 0o700 });
    }
    const setFile = decryptToRam(cipher, root, runDir, 'set.json', env);
    const sealed = checkSealed(fs.readFileSync(setFile), seal, salt);
    // A set's claims name every contract line of the copy it was sealed
    // against, so a new skill whose copy differs from that copy in any line is
    // refused here, before the runner starts, whichever lines the set's jobs
    // cover.
    if (lines && canonical(lineKeys(sealed.claims)) !== canonical(lines)) fail('SKILL_TEXT_CHANGED');
    const input = guardPlaintextWrite(path.join(runDir, 'input.json'), runDir, env);
    const egress = egressHosts(models);
    const deadline = Date.now() + timeoutMs;
    fs.writeFileSync(input, JSON.stringify({ version: 1, deadline, set_file: setFile, out_dir: dirs.out, runner_dir: pins.runnerDir, skill: req.skill, candidate_commit: req.candidate_commit, base_commit: req.base_commit, arms: req.arms, models: req.models, judge: req.judge ?? null, tries: req.tries, budget_usd: req.budget_usd, max_sends: limit, egress_hosts: egress, dry_run: dryRun, item: req.request_id, ledger: ledger && { db: ledger.db, record: ledger.record }, runner_images: images, ...(fresh ? { run: NEW_SKILL } : {}) }), { mode: 0o600, flag: 'wx' });
    const childEnv = {
      PATH: env.PATH,
      LANG: 'C.UTF-8',
      HOME: dirs.home,
      CLAUDE_CONFIG_DIR: dirs.claude,
      CODEX_HOME: dirs.codex,
      TMPDIR: dirs.tmp,
      XDG_CONFIG_HOME: path.join(dirs.xdg, 'config'),
      XDG_CACHE_HOME: path.join(dirs.xdg, 'cache'),
      XDG_DATA_HOME: path.join(dirs.xdg, 'data'),
      XDG_STATE_HOME: path.join(dirs.xdg, 'state'),
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      DISABLE_TELEMETRY: '1',
      GSKILLS_CUSTODY_EGRESS: egress.join(','),
      GSKILLS_CUSTODY_PARENT: String(process.pid),
      ...dockerEnv(env),
    };
    checkRunnerDir(pins.runnerDir, repo);
    // The runner first checks its input with no provider key in its
    // environment, so a refusal there provably sent nothing. Only then is it
    // started again with the keys.
    const start = (name, argv, childEnvFor, ms) => {
      const outFd = fs.openSync(guardPlaintextWrite(path.join(runDir, name + '.stdout'), runDir, env), 'wx', 0o600);
      const errFd = fs.openSync(guardPlaintextWrite(path.join(runDir, name + '.stderr'), runDir, env), 'wx', 0o600);
      try {
        const r = spawnSync(SETSID, [process.execPath, pins.runnerFile, ...argv, '--input', input], { cwd: runDir, env: childEnvFor, stdio: ['ignore', outFd, errFd], timeout: ms, killSignal: 'SIGKILL' });
        // Nothing the runner started outlives its start: its own group, and
        // the wrapper's group it names in wrapper.pid.
        killGroup(r.pid);
        const wrapperPid = path.join(runDir, 'wrapper.pid');
        if (fs.existsSync(wrapperPid)) killGroup(Number(fs.readFileSync(wrapperPid, 'utf8').trim()));
        return r;
      } finally {
        fs.closeSync(outFd);
        fs.closeSync(errFd);
      }
    };
    try {
      const check = start('check', ['--check'], childEnv, Math.min(timeoutMs, 15 * 60000));
      if (check.error || check.status !== 0) fail('BRIDGE_REFUSED');
      if (!dryRun) for (const k of providerKeys(models)) if (env[k]) childEnv[k] = env[k];
      keyed = true;
      const child = start('runner', [], childEnv, Math.max(1000, deadline - Date.now()));
      if (child.error || child.status !== 0) fail(child.error?.code === 'ETIMEDOUT' ? 'RUNNER_TIMEOUT' : 'RUNNER_FAILED', keyedStop(runDir, stops, true));
      results = readResults(path.join(dirs.out, 'results.json'));
      // A counted run that succeeded records the runner's two egress checks
      // on its CLOSE line too, from the same last line a failure reads.
      if (!dryRun) {
        const line = keyedStop(runDir, stops, false);
        egressChecks = Object.fromEntries(EGRESS_FIELDS.filter((k) => line[k] !== undefined).map((k) => [k, line[k]]));
      }
      extra = overPlan(results.sends, limit);
      if (Object.keys(extra).length) fail('RUNNER_OVER_SENDS');
      if (!dryRun && !results.egress_enforced) fail('RUNNER_NO_EGRESS', keyedStop(runDir, stops, false));
      if (results.cost_usd > req.budget_usd) fail('RUNNER_OVER_BUDGET');
    } catch (e) {
      failure = e;
    }
    // Sealing the outputs can fail too; the run's own failure, such as a
    // refusal that proves nothing was sent, is the one that is kept.
    try {
      sealOutputs(root, runDir, path.join(runOut, 'outputs.age'), env);
      outputs = sha256(fs.readFileSync(path.join(runOut, 'outputs.age')));
    } catch (e) {
      failure ??= e;
    }
    if (failure) throw failure;
  } catch (e) {
    failure = e;
  }
  // Docker objects the wrapper made and couldn't remove are named in its out
  // folder. The run stays open with its RAM folder until the operator has run
  // gskills-eval custody-clean on that folder and closed the run with
  // log.mjs resolve.
  if (fs.existsSync(path.join(runDir, 'out', 'runner', 'gskills-docker-before.json'))) fail('RUNNER_ORPHANED', { ram: runDir });
  removeRunDir(runDir, env);
  // The decision is written while the OPEN still holds the set, so no other
  // run can open it between this run's result and the decision it counts. The
  // verdict is staged before the VERDICT line, so a logged decision always has
  // its verdict, and a VERDICT that isn't in the log takes its staged file back.
  let verdict = null;
  // A dry run through the bridge stops before the first session: it proves
  // the tasks, the lock and the arms, and leaves no runs to judge.
  const planOnly = dryRun && !failure && results.runs.length === 0;
  if (!failure && !planOnly) {
    try {
      const { seq, head } = verifyLines(readLog(root));
      verdict = buildVerdict({
        request: req,
        caseIds: set.cases,
        runs: results.runs,
        fixMethod: results.fix_method,
        seed: parseInt(keyedHex(salt, 'bootstrap', req.request_id).slice(0, 8), 16),
        dryRun,
        receipt: { candidate_commit: req.candidate_commit, custody_commit: pins.commit, runner: pins.runner, set_digest: seal.digest, log_head: head, log_seq: seq, cost_usd: results.cost_usd, ...(fresh ? { run: NEW_SKILL, skill_copy_commit: req.candidate_commit } : {}) },
      });
      stageVerdict(root, verdict, dryRun ? null : { kind: 'VERDICT', set: req.set_id, request: req.request_id, verdict: verdict.verdict }, actor);
    } catch (e) {
      failure = e;
    }
  }
  const refusal = !dryRun && !keyed && REFUSALS.includes(failure?.code) ? failure.code : null;
  const stop = keyed && KEYED_FAILURES.includes(failure?.code) ? Object.fromEntries(STOP_FIELDS.filter((k) => failure.extra?.[k] !== undefined).map((k) => [k, failure.extra[k]])) : failure ? {} : egressChecks;
  let backup = null;
  let live = null;
  if (ledger) {
    try {
      backup = backupLedger(root, ledger.dir);
    } catch (e) {
      failure ??= e;
      try {
        live = treeHash(ledger.dir);
      } catch {}
    }
  }
  append(root, { kind: 'CLOSE', purpose, request: req.request_id, set: req.set_id, ram: runDir, gone: true, ...(refusal ? { refusal } : {}), ...stop, ...(Object.keys(extra).length ? { sends: extra } : {}), ...(outputs ? { outputs } : {}), ...(ledger ? { ledger: backup } : {}), ...(live ? { live } : {}) }, actor);
  if (backup) pruneBackups(root, backup);
  if (failure) throw failure;
  return { request: req.request_id, verdict: planOnly ? null : verdict.verdict, dry_run: dryRun, cost_usd: results.cost_usd };
}

// The stored outputs go back into a fresh RAM folder at the paths sealOutputs
// took them from, and only there.
function restoreOutputs(file, runDir, env) {
  let bundle;
  try {
    bundle = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    fail('RUN_OUTPUTS_BAD');
  }
  if (!bundle || typeof bundle !== 'object' || Array.isArray(bundle)) fail('RUN_OUTPUTS_BAD');
  let size = 0;
  for (const [rel, data] of Object.entries(bundle)) {
    const parts = rel.split('/');
    const fits = parts[0] === 'out' ? parts.length > 1 : parts.length === 1 && OUTPUT_ROOTS.includes(parts[0]);
    if (!fits || typeof data !== 'string' || parts.some((p) => !p || p === '.' || p === '..' || p.includes('\0'))) fail('RUN_OUTPUTS_BAD');
    const bytes = Buffer.from(data, 'base64');
    size += bytes.length;
    if (size > MAX_OUTPUT) fail('OUTPUT_TOO_LARGE');
    const target = path.join(runDir, rel);
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
      fs.writeFileSync(guardPlaintextWrite(target, runDir, env), bytes, { mode: 0o600, flag: 'wx' });
    } catch (e) {
      if (e instanceof CustodyError) throw e;
      fail('RUN_OUTPUTS_BAD');
    }
  }
}

const jsonIn = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
};

// The wrapper's exit is not among the stored outputs, so a reading infers it.
// The wrapper prints SENT: <n> as its last line, right after it writes its
// status file for the last time, and the bridge's own line follows. When those
// two lines end runner.stdout and n is the status file's session count, the
// wrapper ended (wrapper_ended) and that file is the last one it wrote: its
// stop names the exit, none for 0 and E_EXIT_<n> for n, unless the wrapper
// printed E_INTERNAL: it does that when its last status write fails, which
// leaves an earlier write's stop in place. A finding of the
// record as the stop means the larger of skill-eval's own exit (0 to 3, in its
// verdict.json) and the record's: 3 for a method failure, whatever skill-eval's
// was, and 2 for an incomplete record. A bridge line that says the wrapper
// failed, timed out, lost its parent or left Docker objects is not an ending.
// Any other exit is unknown, read as a wrapper that didn't finish. Only
// whether the wrapper ended is logged: the exit, or which rule gave it, could
// tell the runner's own verdict or that a rerun round ran.
const WRAPPER_STOPS = ['WRAPPER_FAILED', 'WRAPPER_TIMEOUT', 'PARENT_GONE', 'CLEANUP_LEFT'];
function storedExit(runDir, status, record, runnerVerdict) {
  let tail = [];
  try {
    tail = tailLines(path.join(runDir, 'runner.stdout'));
  } catch {}
  const sent = /^SENT: (\d+)$/.exec(tail.at(-2) ?? '');
  let last = null;
  try {
    last = JSON.parse(tail.at(-1));
  } catch {}
  if (!sent || Number(sent[1]) !== status.sessions || !last || typeof last !== 'object' || Array.isArray(last) || WRAPPER_STOPS.includes(last.stop)) return { ended: false, status: null };
  const exit = /^E_EXIT_(\d)$/.exec(status.stop ?? '');
  if (status.stop === null || exit) {
    let stderr = '';
    try {
      stderr = fs.readFileSync(path.join(runDir, 'runner.stderr'), 'utf8');
    } catch {}
    if (/^E_INTERNAL\b/m.test(stderr)) return { ended: true, status: null };
    return { ended: true, status: exit ? Number(exit[1]) : 0 };
  }
  if (typeof status.stop !== 'string' || /^(?:E|CALIBRATION)_/.test(status.stop)) return { ended: true, status: null };
  if (record?.verdict === 'METHOD_FAILURE') return { ended: true, status: 3 };
  const own = runnerVerdict?.exit_code;
  if (record?.verdict === 'INCOMPLETE' && [0, 1, 2, 3].includes(own)) return { ended: true, status: Math.max(own, 2) };
  return { ended: true, status: null };
}

// Reads, once, the sealed outputs of a counted run that sent its sessions and
// closed without a verdict, and finishes it as the run would have: the
// bridge's results step on the stored files, every check that follows it, and
// the verdict with the run's own seed, staged and logged before the CLOSE.
// With sendsOnly it reads only the sends of a run that can never be read for
// a verdict (RUN_OUTPUTS_UNBOUND or RUN_SUPERSEDED), from the wrapper's status
// file, and logs those over the run's plan on its CLOSE, so the counters take
// them; it decrypts no set and stages no verdict. Either way it holds the
// custody lock throughout, sends nothing, refuses to start with a provider key
// in its environment and prints only codes.
export async function readRun({ root, request, requestSha256, approved, runner, runnerDir, setupState, sendsOnly = false, repo = REPO_DIR, env = process.env }) {
  ageCheck(env);
  requirePrivate(root);
  if (Object.values(PROVIDERS).some((p) => env[p.key])) fail('KEY_IN_ENV');
  const actor = actorOf(env);
  const bridge = await import('./bridge.mjs');
  return withCustodyLock(root, () => {
    const { lines } = requireCleanLog(root);
    const pins = checkPins(root, setupState, runner, runnerDir, false, repo);
    const req = validateRequest(request);
    if (!ID.hex64.test(approved ?? '') || approved !== requestSha256) fail('REQUEST_NOT_APPROVED');
    const open = lines.find((l) => l.kind === 'OPEN' && l.request === req.request_id && (l.purpose === 'run' || l.purpose === 'dry-run'));
    if (!open) fail('RUN_UNKNOWN');
    if (open.purpose === 'dry-run') fail('RUN_DRY');
    if (open.request_sha256 !== approved || open.set !== req.set_id) fail('REQUEST_NOT_APPROVED');
    const unread = (all) => {
      const mine = all.filter((l) => l.request === req.request_id);
      if (mine.some((l) => l.kind === 'VERDICT')) fail('RUN_DECIDED');
      if (mine.some((l) => l.kind === 'OPEN' && l.purpose === 'read')) fail('RUN_READ');
    };
    unread(lines);
    const close = lines.find((l) => l.kind === 'CLOSE' && l.purpose === 'run' && l.request === req.request_id);
    if (close.refusal) fail('RUN_NOT_SENT');
    // A run whose own checks found sends over its plan logged them on its
    // CLOSE; a reading would log them again.
    if (close.sends) fail('RUN_OVER_SENDS');
    // Only the outputs' digest, or the bridge's stop fields on the run's
    // CLOSE with a stop code the bridge names, tie a bundle to its run. A
    // CLOSE with neither, written by log.mjs resolve or by a run that failed
    // after the bridge's line was read, ties nothing, and nor does a stop or
    // runner stop logged as UNKNOWN, which any unreadable line would match.
    const bound = !!close.outputs || (BRIDGE_STOPS.includes(close.stop) && close.runner_stop !== 'UNKNOWN');
    const L = layout(root);
    // A run decides while its OPEN still holds the set, so decisions count in
    // the order runs opened it. Once a run that opened the set after this
    // run's CLOSE has decided, by a VERDICT line or a verdict staged in the
    // outbox, a reading's decision would count after that one's, out of
    // order. A later run that was refused or stopped without a decision
    // leaves the order as it is.
    const superseded = (all) => {
      const runs = new Set(all.filter((l) => l.seq > close.seq && l.kind === 'OPEN' && l.purpose === 'run' && l.set === req.set_id).map((l) => l.request));
      return all.some((l) => l.kind === 'VERDICT' && runs.has(l.request)) || [...runs].some((r) => fs.existsSync(path.join(L.outbox, 'verdicts', r + '.json')));
    };
    const later = (all) => {
      if (superseded(all)) fail('RUN_SUPERSEDED');
    };
    if (sendsOnly) {
      if (bound && !superseded(lines)) fail('RUN_READABLE');
    } else {
      if (!bound) fail('RUN_OUTPUTS_UNBOUND');
      later(lines);
    }
    if (fs.existsSync(path.join(L.outbox, 'verdicts', req.request_id + '.json'))) fail('RUN_DECIDED');
    const outputs = path.join(L.runs, req.request_id, 'outputs.age');
    const found = fs.statSync(outputs, { throwIfNoEntry: false });
    if (!found?.isFile()) fail('RUN_OUTPUTS_MISSING');
    if (found.size > MAX_SEALED_OUTPUT) fail('OUTPUT_TOO_LARGE');
    const set = loadState(root).state.sets[req.set_id];
    if (!set || set.skill !== req.skill) fail('SET_UNKNOWN');
    if (set.state === 'lost') fail('SET_LOST');
    if (set.state === 'spent' && !sendsOnly) fail('SET_SPENT');
    const stops = runnerStops(pins.runnerDir, env);
    const salt = loadSalt(root);
    const seal = lines.find((l) => l.kind === 'SEAL' && l.set === req.set_id);
    // The ciphertext is read once: its digest is checked here, before the
    // reading is used up, and those same bytes go to age on its stdin.
    // It is read from one open file that must still be a regular file of the
    // size checked above, and never past that size.
    let cipher;
    try {
      const fd = fs.openSync(outputs, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      try {
        const st = fs.fstatSync(fd);
        if (!st.isFile() || st.size !== found.size) fail('RUN_OUTPUTS_MISSING');
        cipher = Buffer.alloc(st.size + 1);
        let n = 0;
        for (let k; n < cipher.length && (k = fs.readSync(fd, cipher, n, cipher.length - n, null)) > 0; ) n += k;
        if (n !== st.size) fail('RUN_OUTPUTS_MISSING');
        cipher = cipher.subarray(0, n);
      } finally {
        fs.closeSync(fd);
      }
    } catch (e) {
      if (e instanceof CustodyError) throw e;
      fail('RUN_OUTPUTS_MISSING');
    }
    if (close.outputs && sha256(cipher) !== close.outputs) fail('RUN_OUTPUTS_MISMATCH');
    const runDir = makeRunDir(env);
    try {
      append(root, { kind: 'OPEN', purpose: 'read', request: req.request_id, set: req.set_id, request_sha256: approved, commit: pins.commit, ram: runDir, pid: process.pid }, actor, (all, v) => {
        if (v.open.length) fail('OPEN_WITHOUT_CLOSE', { seq: v.open[0] });
        unread(all);
        if (!sendsOnly) later(all);
      });
    } catch (e) {
      removeRunDir(runDir, env);
      throw e;
    }
    if (sendsOnly) {
      let extra = {};
      let failure = null;
      try {
        restoreOutputs(decryptToRam(cipher, root, runDir, 'outputs.json', env), runDir, env);
        const status = jsonIn(path.join(runDir, 'out', 'runner', 'gskills-status.json'));
        const sent = bridge.sendsOf({ models: req.models, judge: req.judge ?? null }, set.cases, status);
        if (!sent) fail('SENDS_UNKNOWN');
        extra = overPlan(sent, plannedSends(req, set.cases));
      } catch (e) {
        failure = e;
      }
      removeRunDir(runDir, env);
      append(root, { kind: 'CLOSE', purpose: 'read', request: req.request_id, set: req.set_id, ram: runDir, gone: true, ...(Object.keys(extra).length ? { sends: extra } : {}) }, actor);
      if (failure) throw failure;
      const over = Object.values(extra).reduce((n, per) => n + Object.values(per).reduce((a, b) => a + b, 0), 0);
      return { request: req.request_id, read: true, sends_only: true, sends_over_plan: over };
    }
    let results = null;
    let failure = null;
    let extra = {};
    let egressChecks = {};
    let ended;
    try {
      const bytes = fs.readFileSync(decryptToRam(path.join(L.sets, req.skill, req.set_id + '.set.age'), root, runDir, 'set.json', env));
      checkSealed(bytes, seal, salt);
      restoreOutputs(decryptToRam(cipher, root, runDir, 'outputs.json', env), runDir, env);
      // A run closed before CLOSE lines named the outputs' digest is bound by
      // its last line instead, which must be the one the CLOSE's stop fields
      // were read from. Both must name a stop code, never UNKNOWN on either
      // side: an unreadable line reads as UNKNOWN too. A runner stop the
      // reading's own stop lists can't name is compared as it was printed.
      if (!close.outputs) {
        let raw = null;
        try {
          raw = JSON.parse(tailLines(path.join(runDir, 'runner.stdout')).at(-1));
        } catch {}
        const line = stopFields(raw, stops, true);
        const sameRunner = close.runner_stop === line.runner_stop ? line.runner_stop !== 'UNKNOWN' : close.runner_stop !== undefined && raw?.runner_stop === close.runner_stop;
        if (line.stop === 'UNKNOWN' || !sameRunner || ['stop', ...EGRESS_FIELDS].some((k) => line[k] !== close[k])) fail('RUN_OUTPUTS_MISMATCH');
      }
      const out = path.join(runDir, 'out', 'runner');
      const status = jsonIn(path.join(out, 'gskills-status.json'));
      if (!Number.isSafeInteger(status?.sessions) || status.sessions < 1) fail('RUN_NOT_SENT');
      // Sends over the plan are counted from the status file first, so a
      // reading that stops later, on a missing record say, still logs them on
      // its CLOSE: the run has used its one reading.
      const sent = bridge.sendsOf({ models: req.models, judge: req.judge ?? null }, set.cases, status);
      if (sent) extra = overPlan(sent, plannedSends(req, set.cases));
      const exit = storedExit(runDir, status, jsonIn(path.join(out, 'record.json')), jsonIn(path.join(out, 'verdict.json')));
      ended = exit.ended;
      const line = (code, reason) => stopFields(JSON.parse(bridge.stopLine(code, out, reason)), stops, code !== undefined);
      let r;
      try {
        r = bridge.results({ skill: req.skill, arms: req.arms, models: req.models, judge: req.judge ?? null, tries: req.tries }, JSON.parse(bytes.toString('utf8')), out, exit.status === null ? { ok: false, status: null } : { ok: exit.status === 0, status: exit.status });
      } catch (e) {
        if (!(e instanceof CustodyError) && BRIDGE_STOPS.includes(e?.code)) fail('READ_STOPPED', line(e.code, e?.reason));
        throw e;
      }
      results = checkResults(r);
      const checks = line(undefined);
      egressChecks = Object.fromEntries(EGRESS_FIELDS.filter((k) => checks[k] !== undefined).map((k) => [k, checks[k]]));
      extra = overPlan(results.sends, plannedSends(req, set.cases));
      if (Object.keys(extra).length) fail('RUNNER_OVER_SENDS');
      if (!results.egress_enforced) fail('RUNNER_NO_EGRESS', checks);
      if (results.cost_usd > req.budget_usd) fail('RUNNER_OVER_BUDGET');
    } catch (e) {
      failure = e;
    }
    removeRunDir(runDir, env);
    let verdict = null;
    if (!failure) {
      try {
        const { seq, head } = verifyLines(readLog(root));
        verdict = buildVerdict({
          request: req,
          caseIds: set.cases,
          runs: results.runs,
          fixMethod: results.fix_method,
          seed: parseInt(keyedHex(salt, 'bootstrap', req.request_id).slice(0, 8), 16),
          receipt: { candidate_commit: req.candidate_commit, custody_commit: pins.commit, runner: pins.runner, set_digest: seal.digest, log_head: head, log_seq: seq, cost_usd: results.cost_usd, ...(req.run === NEW_SKILL ? { run: NEW_SKILL, skill_copy_commit: req.candidate_commit } : {}), read: { opened_under: open.commit ?? req.base_commit, read_by: pins.commit, wrapper_ended: ended } },
        });
        stageVerdict(root, verdict, { kind: 'VERDICT', purpose: 'read', set: req.set_id, request: req.request_id, verdict: verdict.verdict }, actor);
      } catch (e) {
        failure = e;
      }
    }
    const stop = ['READ_STOPPED', 'RUNNER_NO_EGRESS'].includes(failure?.code) ? Object.fromEntries(STOP_FIELDS.filter((k) => failure.extra?.[k] !== undefined).map((k) => [k, failure.extra[k]])) : failure ? {} : egressChecks;
    append(root, { kind: 'CLOSE', purpose: 'read', request: req.request_id, set: req.set_id, ram: runDir, gone: true, ...(ended === undefined ? {} : { wrapper_ended: ended }), ...stop, ...(Object.keys(extra).length ? { sends: extra } : {}) }, actor);
    if (failure) throw failure;
    return { request: req.request_id, verdict: verdict.verdict, read: true, cost_usd: results.cost_usd };
  });
}

async function main(argv) {
  const { command, flags } = args(argv, {
    pin: { 'setup-state': 'str' },
    'restore-ledger': { 'missing-spend': 'bool' },
    'backup-ledger': {},
    start: { request: 'str', approved: 'str', runner: 'str', 'runner-dir': 'str', 'setup-state': 'str', 'dry-run': 'bool', 'timeout-minutes': 'str' },
    read: { request: 'str', approved: 'str', runner: 'str', 'runner-dir': 'str', 'setup-state': 'str', 'sends-only': 'bool' },
  });
  const root = custodyRoot();
  if (command === 'restore-ledger') return emit(restoreLedger(root, process.env, !!flags['missing-spend']));
  if (command === 'backup-ledger') return emit(backupLedgerNow(root));
  if (command === 'pin') {
    if (!flags['setup-state']) fail('USAGE');
    const pin = pinSetup(root, readSetupState(flags['setup-state']));
    return emit({ setup: 'pinned', commit: pin.commit });
  }
  if (!flags.request || !flags.runner || !flags['runner-dir'] || !flags['setup-state']) fail('USAGE');
  const minutes = flags['timeout-minutes'] === undefined ? 360 : Number(flags['timeout-minutes']);
  if (!Number.isSafeInteger(minutes) || minutes < 1 || minutes > 360) fail('USAGE');
  if (command === 'read' && !flags.approved) fail('USAGE');
  let bytes;
  try {
    bytes = fs.readFileSync(flags.request);
  } catch {
    fail('REQUEST_MISSING');
  }
  let request;
  try {
    request = JSON.parse(bytes.toString('utf8'));
  } catch {
    fail('REQUEST_FIELD');
  }
  const pinned = { root, request, requestSha256: sha256(bytes), approved: flags.approved, runner: path.resolve(flags.runner), runnerDir: path.resolve(flags['runner-dir']), setupState: readSetupState(flags['setup-state']) };
  if (command === 'read') return emit(await readRun({ ...pinned, sendsOnly: !!flags['sends-only'] }));
  emit(runSet({ ...pinned, dryRun: !!flags['dry-run'], timeoutMs: minutes * 60000 }));
}

if (isMain(import.meta.url)) cli(main);
