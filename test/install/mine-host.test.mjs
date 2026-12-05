import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import cp from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { CODES } from '../../lib/install/errors.mjs';
import { saveHost } from '../../lib/install/mine.mjs';
import { checkpointPath, writeBatch } from '../../lib/install/mine-batch.mjs';
import {
  CAPTURE_POLICY_GEN,
  checkHostOwnership,
  checkHostRootsStale,
  classifyOverlappingPaths,
  HOST_RECORDS,
  HOST_REF,
  hostCacheFile,
  hostGuardFolders,
  hostRootsFile,
  hostStatus,
  readGitRefDirect,
  readHostRoots,
  refreshHostRoots,
  writeHostRoots,
} from '../../lib/install/mine-host.mjs';
import { harnessRoots } from '../../lib/install/mine-track.mjs';
import { gskillsPaths, sha256 } from '../../lib/install/util.mjs';
import { bun, git, makeEnv, REPO, run, shimBin, testDir } from './helpers.mjs';

setDefaultTimeout(120_000);

const CLI = path.join(REPO, 'lib', 'install', 'cli.mjs');

function writeSkill(dir, name, body = 'Clean synthetic skill body.\n', extraFiles = {}) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\nname: ' + name + '\ndescription: Synthetic test skill.\n---\n' + body);
  for (const [rel, content] of Object.entries(extraFiles)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
}

// Captures file list, bytes, modes, and mtimes (ms) for strict byte-identical
// before/after verification of OpenClaw folders.
function strictSnapshot(dir) {
  const out = {};
  const walk = (d) => {
    let entries;
    try { entries = fs.readdirSync(d).sort(); } catch { return; }
    for (const name of entries) {
      const full = path.join(d, name);
      const rel = path.relative(dir, full);
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink()) {
        out[rel] = { type: 'link', target: fs.readlinkSync(full), mtimeMs: Math.floor(st.mtimeMs) };
      } else if (st.isDirectory()) {
        out[rel] = { type: 'dir', mode: st.mode & 0o777 };
        walk(full);
      } else if (st.isFile()) {
        out[rel] = { type: 'file', mode: st.mode & 0o777, mtimeMs: Math.floor(st.mtimeMs), sha256: sha256(fs.readFileSync(full)) };
      }
    }
  };
  walk(dir);
  return out;
}

// Creates an in-process OpenClaw stand-in with shimmed openclaw CLI that logs
// every invocation so tests verify only read commands ran.
function makeOpenclawHost(label, {
  defaultState = false,
  profile = null,
  withAgents = null,
  extraDirs = [],
  listedSkills = [],
  failOpenclaw = false,
} = {}) {
  const root = testDir('oc-host-' + label);
  const homeDir = path.join(root, 'home');
  fs.mkdirSync(homeDir, { recursive: true });
  const gskillsHome = path.join(root, 'gskills-oc');
  fs.mkdirSync(path.join(gskillsHome, 'skills'), { recursive: true });

  const stateDir = defaultState
    ? path.join(homeDir, '.openclaw')
    : profile
      ? path.join(homeDir, '.openclaw-' + profile)
      : path.join(root, 'oc-state');
  fs.mkdirSync(path.join(stateDir, 'skills'), { recursive: true });

  const wsExplicit = path.join(root, 'ws-alpha');
  fs.mkdirSync(path.join(wsExplicit, 'skills'), { recursive: true });
  fs.mkdirSync(path.join(wsExplicit, '.agents', 'skills'), { recursive: true });

  const wsImplicit = path.join(stateDir, 'workspace');
  fs.mkdirSync(path.join(wsImplicit, 'skills'), { recursive: true });

  const agentsCfg = withAgents ?? {
    entries: {
      alpha: { workspace: wsExplicit },
      main: {},
    },
  };
  const roster = Object.keys(agentsCfg.entries ?? {}).map((id, i) => ({ id, isDefault: id === 'main' || i === 0 }));
  const configPath = path.join(stateDir, 'openclaw.json');
  fs.writeFileSync(configPath, JSON.stringify({ agents: agentsCfg, skills: { load: { extraDirs, watch: true } } }, null, 2));

  const ocLog = path.join(root, 'openclaw.log');
  const ocData = path.join(root, 'oc-shim-data.json');
  fs.writeFileSync(ocData, JSON.stringify({ agents: agentsCfg, roster, extraDirs, listedSkills, fail: failOpenclaw }));

  const ocScript = `import fs from 'node:fs';
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(ocLog)}, JSON.stringify(args) + '\\n');
const data = JSON.parse(fs.readFileSync(${JSON.stringify(ocData)}, 'utf8'));
if (data.fail) { console.error('openclaw offline (test)'); process.exit(1); }
if (args[0] === '--version') { console.log('2026.11.4'); process.exit(0); }
if (args[0] === 'agents' && args[1] === 'list') { console.log(JSON.stringify(data.roster)); process.exit(0); }
if (args[0] === 'config' && args[1] === 'get' && args[2] === 'agents') { console.log(JSON.stringify(data.agents)); process.exit(0); }
if (args[0] === 'config' && args[1] === 'get' && args[2] === 'skills.load.extraDirs') { console.log(JSON.stringify(data.extraDirs)); process.exit(0); }
if (args[0] === 'skills' && args[1] === 'list') { console.log(JSON.stringify({ skills: data.listedSkills })); process.exit(0); }
console.error('unexpected openclaw command: ' + args.join(' '));
process.exit(1);
`;
  const ocScriptPath = path.join(root, 'oc-shim.mjs');
  fs.writeFileSync(ocScriptPath, ocScript);
  const binDir = shimBin(root, {
    openclaw: `exec ${JSON.stringify(bun())} ${JSON.stringify(ocScriptPath)} "$@"`,
  });

  const envExtra = {
    HOME: homeDir,
    GSKILLS_HOME: gskillsHome,
    PATH: binDir + ':' + process.env.PATH,
  };
  if (!defaultState && !profile) envExtra.OPENCLAW_STATE_DIR = stateDir;
  if (profile) envExtra.OPENCLAW_PROFILE = profile;

  const env = makeEnv(root, envExtra);
  // Seed installed OpenClaw gskills state.json
  fs.writeFileSync(path.join(gskillsHome, 'state.json'), JSON.stringify({
    schema: 1,
    harnesses: { openclaw: { state_dir: stateDir, state_dir_real: fs.realpathSync(stateDir), config_path: configPath, config_real: fs.realpathSync(configPath) } },
    skills: {},
  }, null, 2));

  const paths = gskillsPaths(env);
  const readOcLog = () => fs.existsSync(ocLog) ? fs.readFileSync(ocLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  const updateShim = (patch) => {
    const cur = JSON.parse(fs.readFileSync(ocData, 'utf8'));
    fs.writeFileSync(ocData, JSON.stringify({ ...cur, ...patch }));
  };

  return { root, homeDir, gskillsHome, stateDir, configPath, wsExplicit, wsImplicit, env, paths, readOcLog, updateShim };
}

function mineCli(env, ...args) {
  return run(bun(), [CLI, 'mine', ...args], env);
}

function mineCliJson(env, ...args) {
  const r = run(bun(), [CLI, 'mine', ...args, '--json'], env);
  const out = r.stdout.trim();
  const errLine = r.stderr.trim().split('\n').reverse().find((l) => l.startsWith('{"error"'));
  return {
    ...r,
    json: out ? JSON.parse(out) : null,
    error: errLine ? JSON.parse(errLine).error : null,
  };
}

function allGitText(repoDir) {
  const revs = git(repoDir, 'rev-list', '--all', '--objects').trim().split('\n').filter(Boolean);
  let text = '';
  for (const line of revs) {
    const oid = line.split(' ')[0];
    text += git(repoDir, 'cat-file', '-p', oid) + '\n';
  }
  return text;
}

describe('OpenClaw host capture core (Stage 2 PR 12a-1)', () => {
  test('captures all root kinds, leaves OpenClaw folders byte-identical, runs only read commands, and keeps Stage 0 main/index/worktree untouched', () => {
    const extraDir = testDir('oc-extra');
    const h = makeOpenclawHost('full', {
      defaultState: true,
      extraDirs: [extraDir],
      listedSkills: [
        { name: 'ws-learned', source: 'openclaw-workshop' },
        { name: 'lib-shared', source: 'openclaw-personal-library' },
        { name: 'core-bundled', source: 'openclaw-bundled', bundled: true },
        { name: 'plug-tool', source: 'openclaw-plugin' },
      ],
    });

    // Workshop folder that must stay untouched
    const workshopDir = path.join(h.stateDir, 'workshop-skills', 'ws-learned');
    writeSkill(workshopDir, 'ws-learned', 'Workshop managed skill.\n');

    // Ancestor git repo wrapping wsExplicit (root inside ancestor git MUST be captured per 2A/S3)
    fs.mkdirSync(path.join(h.wsExplicit, '.git'), { recursive: true });

    // Workspace skills, project skills, managed skills, personal-agents skills, extra dir skills
    writeSkill(path.join(h.wsExplicit, 'skills', 'shared-name'), 'shared-name', 'Workspace copy.\n');
    writeSkill(path.join(h.wsExplicit, '.agents', 'skills', 'proj-skill'), 'proj-skill', 'Project copy.\n');
    writeSkill(path.join(h.wsImplicit, 'skills', 'implicit-skill'), 'implicit-skill', 'Implicit default workspace skill.\n');
    writeSkill(path.join(h.stateDir, 'skills', 'shared-name'), 'shared-name', 'Managed copy with same name.\n');
    const personalAgents = path.join(h.homeDir, '.agents', 'skills');
    writeSkill(path.join(personalAgents, 'personal-skill'), 'personal-skill', 'Personal agents skill.\n');
    writeSkill(path.join(extraDir, 'extra-skill'), 'extra-skill', 'Extra dir skill.\n');

    // Grouped depth 6 (found) vs depth 7 (NOT found)
    writeSkill(path.join(h.wsExplicit, 'skills', 'a', 'b', 'c', 'd', 'e', 'd6-skill'), 'd6-skill', 'Depth 6 skill.\n');
    writeSkill(path.join(h.wsExplicit, 'skills', 'a', 'b', 'c', 'd', 'e', 'f', 'd7-skill'), 'd7-skill', 'Depth 7 ignored.\n');

    // Dependency folder inside a skill (skipped & counted, not captured)
    writeSkill(path.join(h.wsExplicit, 'skills', 'with-deps'), 'with-deps', 'Has node_modules.\n', {
      'node_modules/pkg/index.js': 'module.exports = 1;\n',
    });

    // Symlinked skill folder (_HOST_LINKED)
    const linkTarget = path.join(h.root, 'external-link-target');
    writeSkill(linkTarget, 'linked-skill', 'External target.\n');
    fs.symlinkSync(linkTarget, path.join(h.wsExplicit, 'skills', 'linked-skill'));

    // Nested .git skill folder (_HOST_OWN_GIT)
    const ownGitDir = path.join(h.wsExplicit, 'skills', 'own-git-skill');
    writeSkill(ownGitDir, 'own-git-skill', 'Has own git.\n');
    fs.mkdirSync(path.join(ownGitDir, '.git'), { recursive: true });

    // Oversized skill (5,000 files -> _HOST_TOO_LARGE)
    const hugeDir = path.join(h.wsExplicit, 'skills', 'huge-skill');
    writeSkill(hugeDir, 'huge-skill', 'Too many files.\n');
    for (let i = 0; i < 205; i++) {
      fs.writeFileSync(path.join(hugeDir, 'f-' + i + '.txt'), 'x');
    }

    // Planted email in file content AND in folder name (2D no-copy rule)
    const plantedBodyEmail = ['alice', 'acme-corp.org'].join('@');
    const plantedNameEmail = ['bob', 'acme-corp.org'].join('@');
    writeSkill(path.join(h.wsExplicit, 'skills', 'private-body'), 'private-body', 'Contact ' + plantedBodyEmail + ' for help.\n');
    writeSkill(path.join(h.wsExplicit, 'skills', plantedNameEmail), 'bob-skill', 'Clean body but email in folder name.\n');

    // Stage 0 skill in $GSKILLS_HOME/skills to verify main/index/worktree stay untouched by host capture
    writeSkill(path.join(h.gskillsHome, 'skills', 'my-installed-skill'), 'my-installed-skill', 'Installed custom skill.\n');

    // Take strict before-snapshots of every OpenClaw folder
    const beforeState = strictSnapshot(h.stateDir);
    const beforeWs = strictSnapshot(h.wsExplicit);
    const beforePersonal = strictSnapshot(personalAgents);
    const beforeExtra = strictSnapshot(extraDir);

    const res = mineCliJson(h.env, 'save');
    expect(res.status, res.out).toBe(0);
    expect(res.json.openclaw).toBe(true);
    const host = res.json.host;
    expect(host.exit_code).toBe(0);
    expect(host.batch.fastImportCalls).toBe(1);
    expect(host.batch.updateRefCalls).toBe(1);

    // Every OpenClaw folder and config is byte-identical (file list, modes, mtimes)
    expect(strictSnapshot(h.stateDir)).toEqual(beforeState);
    expect(strictSnapshot(h.wsExplicit)).toEqual(beforeWs);
    expect(strictSnapshot(personalAgents)).toEqual(beforePersonal);
    expect(strictSnapshot(extraDir)).toEqual(beforeExtra);

    // Only read-only openclaw commands ran
    const ocCalls = h.readOcLog();
    expect(ocCalls.length).toBeGreaterThan(0);
    for (const call of ocCalls) {
      expect(['agents', 'config', 'skills'].includes(call[0])).toBe(true);
      if (call[0] === 'config') expect(call[1]).toBe('get');
    }

    // Verify captured keys
    const savedKeys = host.saved.map((s) => s.key);
    expect(savedKeys.filter((k) => k.endsWith('/shared-name')).length).toBe(2); // same name in 2 roots -> 2 captures
    expect(savedKeys.some((k) => k.endsWith('/implicit-skill'))).toBe(true); // implicit default workspace
    expect(savedKeys.some((k) => k.endsWith('/proj-skill'))).toBe(true);
    expect(savedKeys.some((k) => k.endsWith('/personal-skill'))).toBe(true);
    expect(savedKeys.some((k) => k.endsWith('/extra-skill'))).toBe(true);
    expect(savedKeys.some((k) => k.endsWith('/a/b/c/d/e/d6-skill'))).toBe(true); // depth 6 found
    expect(savedKeys.some((k) => k.includes('d7-skill'))).toBe(false); // depth 7 NOT found
    expect(savedKeys.some((k) => k.endsWith('/with-deps'))).toBe(true);

    // Skipped with typed codes
    expect(host.skipped.some((s) => s.key.endsWith('/linked-skill') && s.code === 'GSKILLS_MINE_HOST_LINKED')).toBe(true);
    expect(host.skipped.some((s) => s.key.endsWith('/own-git-skill') && s.code === 'GSKILLS_MINE_HOST_OWN_GIT')).toBe(true);
    expect(host.skipped.some((s) => s.key.endsWith('/huge-skill') && s.code === 'GSKILLS_MINE_HOST_TOO_LARGE')).toBe(true);

    // 2D privacy no-copy rule: planted emails appear in NO git object, NO held/ folder, and NO output
    expect(host.held_privacy.length).toBe(2);
    expect(res.out).not.toContain(plantedBodyEmail);
    expect(res.out).not.toContain(plantedNameEmail);
    expect(fs.existsSync(h.paths.held)).toBe(false);
    const repoText = allGitText(h.paths.mine);
    expect(repoText).not.toContain(plantedBodyEmail);
    expect(repoText).not.toContain(plantedNameEmail);
    // 2J: No git object or host record holds the stand-in's home path or agent id
    expect(repoText).not.toContain(h.homeDir);
    expect(repoText).not.toContain(h.wsExplicit);
    expect(repoText).not.toContain('alpha');
    // Dependency folder was not captured into git tree
    expect(git(h.paths.mine, 'ls-tree', '-r', '--name-only', HOST_REF)).not.toContain('node_modules');

    // Stage 0 main, index, and working folder hold only my-installed-skill (not host/...)
    const mainHeadBefore = git(h.paths.mine, 'rev-parse', 'refs/heads/main').trim();
    const statusBefore = git(h.paths.mine, 'status', '--porcelain');
    expect(git(h.paths.mine, 'ls-tree', '-r', '--name-only', 'refs/heads/main')).not.toContain('host/');

    // Unchanged save: wait 15ms so mtime < cache written_at_ns, then verify ZERO bytes read & ZERO git processes!
    const past = new Date(Date.now() - 5000);
    const touchPast = (d) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) touchPast(p);
        else if (e.isFile()) fs.utimesSync(p, past, past);
      }
    };
    touchPast(h.wsExplicit);
    touchPast(h.wsImplicit);
    touchPast(path.join(h.stateDir, 'skills'));
    touchPast(personalAgents);
    touchPast(extraDir);
    // Remove the 2 flagged skills (flagged skills intentionally re-check per 2K)
    // and wait past the 50ms racy-clean ctime margin since utimesSync advances ctime.
    fs.rmSync(path.join(h.wsExplicit, 'skills', 'private-body'), { recursive: true, force: true });
    fs.rmSync(path.join(h.wsExplicit, 'skills', plantedNameEmail), { recursive: true, force: true });
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 80);
    const r2 = saveHost(h.paths, h.env);
    expect(r2.exit_code).toBe(0);
    const ocCallsBeforeUnchanged = h.readOcLog().length;
    const r3 = saveHost(h.paths, h.env);
    expect(r3.exit_code).toBe(0);
    expect(r3.saved.length).toBe(0);
    expect(r3.stats.bytesRead).toBe(0);
    expect(r3.stats.gitProcesses).toBe(0);
    expect(h.readOcLog().length).toBe(ocCallsBeforeUnchanged); // no openclaw calls on unchanged save

    // Stage 0 main and worktree remained completely untouched
    expect(git(h.paths.mine, 'rev-parse', 'refs/heads/main').trim()).toBe(mainHeadBefore);
    expect(git(h.paths.mine, 'status', '--porcelain')).toBe(statusBefore);

    // host-roots.json is 0600 and hostGuardFolders builds guard list without openclaw
    expect(fs.statSync(hostRootsFile(h.paths)).mode & 0o777).toBe(0o600);
    const rootsDoc = readHostRoots(h.paths).doc;
    expect(hostGuardFolders(rootsDoc).length).toBeGreaterThanOrEqual(2);
    expect(rootsDoc.roots.find((r) => r.kind === 'workspace' && r.real === fs.realpathSync(path.join(h.wsExplicit, 'skills'))).in_git_repo).toBe(true);

    // Overlapping-path classification (2E): ~/.agents/skills is classified as host-owned
    const hRoots = harnessRoots(h.paths);
    expect(hRoots.some((r) => r.harness === 'agents')).toBe(false);
    const cls = classifyOverlappingPaths(h.paths, [personalAgents, path.join(h.homeDir, '.claude', 'skills')]);
    expect(cls.hostOwned).toEqual([personalAgents]);
  });

  test('catches both same-size rewrite with mtime restored (ctime change) and edit within the same second (racy-clean)', () => {
    const h = makeOpenclawHost('racy');
    const skDir = path.join(h.wsExplicit, 'skills', 'racy-skill');
    writeSkill(skDir, 'racy-skill', 'Version AAAA.\n');
    const mdPath = path.join(skDir, 'SKILL.md');
    const oldTime = new Date(Date.now() - 10_000);
    fs.utimesSync(mdPath, oldTime, oldTime);

    const r1 = saveHost(h.paths, h.env);
    expect(r1.saved.length).toBe(1);
    const origMtime = fs.statSync(mdPath).mtime;

    // 1) Same-size rewrite with mtime restored to exact original timestamp -> ctime changes -> caught!
    fs.writeFileSync(mdPath, '---\nname: racy-skill\ndescription: Synthetic test skill.\n---\nVersion BBBB.\n');
    fs.utimesSync(mdPath, origMtime, origMtime);
    const r2 = saveHost(h.paths, h.env);
    expect(r2.saved.length).toBe(1);
    expect(r2.saved[0].key).toContain('racy-skill');

    // 2) Edit within the same second as cache write (racy-clean: mtime >= cache written_at_ns) -> caught!
    fs.writeFileSync(mdPath, '---\nname: racy-skill\ndescription: Synthetic test skill.\n---\nVersion CCCC.\n');
    const r3 = saveHost(h.paths, h.env);
    expect(r3.saved.length).toBe(1);
    const blobText = git(h.paths.mine, 'show', HOST_REF + ':' + r3.saved[0].key + '/SKILL.md');
    expect(blobText).toContain('Version CCCC.');
  });

  test('handles changing skill during read, 2-absent deletion, unreadable root (partial exit 1), and zero roots walked (exit 4)', () => {
    const h = makeOpenclawHost('edge');
    const sk1 = path.join(h.wsExplicit, 'skills', 'steady-skill');
    const sk2 = path.join(h.wsExplicit, 'skills', 'changing-skill');
    const sk3 = path.join(h.wsImplicit, 'skills', 'other-root-skill');
    writeSkill(sk1, 'steady-skill', 'Steady.\n');
    writeSkill(sk2, 'changing-skill', 'Initial.\n');
    writeSkill(sk3, 'other-root-skill', 'Implicit.\n');

    // Skill changing during read -> skipped whole with GSKILLS_MINE_HOST_CHANGING
    let mutations = 0;
    const rChanging = saveHost(h.paths, h.env, {
      hooks: {
        onDuringSkillRead(key, dir) {
          if (key.endsWith('/changing-skill')) {
            mutations++;
            fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\nname: changing-skill\ndescription: Synthetic test skill.\n---\nMutated ' + 'x'.repeat(mutations * 5) + '.\n');
          }
        },
      },
    });
    expect(rChanging.exit_code).toBe(0);
    expect(rChanging.changing.some((c) => c.key.endsWith('/changing-skill') && c.code === 'GSKILLS_MINE_HOST_CHANGING')).toBe(true);
    expect(rChanging.saved.some((s) => s.key.endsWith('/steady-skill'))).toBe(true);
    expect(rChanging.saved.some((s) => s.key.endsWith('/changing-skill'))).toBe(false);

    // 2-absent deletion: remove steady-skill -> 1st save keeps it, 2nd save deletes it
    fs.rmSync(sk1, { recursive: true, force: true });
    const abs1 = saveHost(h.paths, h.env);
    expect(abs1.deleted.length).toBe(0);
    const abs2 = saveHost(h.paths, h.env);
    expect(abs2.deleted.some((k) => k.endsWith('/steady-skill'))).toBe(true);

    // Unreadable root -> other roots still save and exit is 1 (GSKILLS_MINE_HOST_PARTIAL)
    writeSkill(path.join(h.wsImplicit, 'skills', 'new-implicit'), 'new-implicit', 'New skill.\n');
    const wsSkillsDir = path.join(h.wsExplicit, 'skills');
    fs.chmodSync(wsSkillsDir, 0o000);
    try {
      const rPartial = saveHost(h.paths, h.env);
      expect(rPartial.exit_code).toBe(1);
      expect(rPartial.code).toBe('GSKILLS_MINE_HOST_PARTIAL');
      expect(rPartial.unreadable_roots.length).toBe(1);
      expect(rPartial.saved.some((s) => s.key.endsWith('/new-implicit'))).toBe(true);
    } finally {
      fs.chmodSync(wsSkillsDir, 0o755);
    }
  });

  test('resumes killed save mid-stream and post-fast-import, and restarts when skip/quarantine changes binding', () => {
    const h = makeOpenclawHost('resume');
    writeSkill(path.join(h.wsExplicit, 'skills', 's1'), 's1', 'Skill one.\n');
    writeSkill(path.join(h.wsExplicit, 'skills', 's2'), 's2', 'Skill two.\n');

    // 1) Simulate kill right after fast-import before update-ref
    expect(() => saveHost(h.paths, h.env, {
      hooks: {
        onAfterFastImport() { throw new Error('SIMULATED_KILL_POST_FI'); },
      },
    })).toThrow('SIMULATED_KILL_POST_FI');
    // Refs must be completely unmoved!
    expect(() => git(h.paths.mine, 'rev-parse', '-q', '--verify', HOST_REF)).toThrow();
    expect(() => git(h.paths.mine, 'rev-parse', '-q', '--verify', HOST_RECORDS)).toThrow();

    // Next run resumes without re-running fast-import!
    const resumed1 = saveHost(h.paths, h.env);
    expect(resumed1.exit_code).toBe(0);
    expect(resumed1.batch.resumed).toBe(true);
    expect(resumed1.batch.fastImportCalls).toBe(0);
    expect(git(h.paths.mine, 'rev-parse', '-q', '--verify', HOST_REF).trim()).toMatch(/^[0-9a-f]{40}$/);

    // 2) Simulate kill mid-stream (after chunk 0)
    writeSkill(path.join(h.wsExplicit, 'skills', 's3'), 's3', 'Skill three ' + 'x'.repeat(200) + '\n');
    writeSkill(path.join(h.wsExplicit, 'skills', 's4'), 's4', 'Skill four ' + 'y'.repeat(200) + '\n');
    const headBefore = git(h.paths.mine, 'rev-parse', HOST_REF).trim();
    expect(() => saveHost(h.paths, h.env, {
      checkpointBytes: 100,
      hooks: {
        onAfterChunk({ chunkIndex }) { if (chunkIndex === 0) throw new Error('SIMULATED_KILL_MID_STREAM'); },
      },
    })).toThrow('SIMULATED_KILL_MID_STREAM');
    expect(git(h.paths.mine, 'rev-parse', HOST_REF).trim()).toBe(headBefore);

    // Resume mid-stream completes and publishes ONE commit parented directly on headBefore!
    const resumed2 = saveHost(h.paths, h.env);
    expect(resumed2.exit_code).toBe(0);
    expect(resumed2.batch.resumed).toBe(true);
    expect(git(h.paths.mine, 'rev-parse', HOST_REF + '^').trim()).toBe(headBefore);

    // 3) Simulate kill then change skip list before resume -> binding changed -> must restart!
    writeSkill(path.join(h.wsExplicit, 'skills', 's5'), 's5', 'Skill five.\n');
    expect(() => saveHost(h.paths, h.env, {
      hooks: {
        onAfterFastImport() { throw new Error('SIMULATED_KILL_BEFORE_SKIP'); },
      },
    })).toThrow('SIMULATED_KILL_BEFORE_SKIP');
    const doc = readHostRoots(h.paths).doc;
    doc.skips = { roots: [], skills: ['host/workspace-1/s1'] };
    writeHostRoots(h.paths, doc);
    const restarted = saveHost(h.paths, h.env);
    expect(restarted.exit_code).toBe(0);
    expect(restarted.batch.restarted).toBe(true);
    expect(restarted.batch.resumed).toBe(false);
  });

  test('quarantines removed/changed roots, detects stale setup/config/env, refuses wrong user, and rebuilds lost host-roots.json with identical labels', () => {
    const h = makeOpenclawHost('stale');
    writeSkill(path.join(h.wsExplicit, 'skills', 'keep-me'), 'keep-me', 'Keep this version.\n');
    const r1 = saveHost(h.paths, h.env);
    expect(r1.exit_code).toBe(0);
    const origLabels = Object.fromEntries(readHostRoots(h.paths).doc.roots.map((r) => [r.real, r.label]));

    // 1) Wrong user check (2K)
    expect(() => saveHost(h.paths, h.env, { currentUid: 999999 })).toThrow();
    try { saveHost(h.paths, h.env, { currentUid: 999999 }); } catch (e) {
      expect(e.code).toBe('GSKILLS_MINE_HOST_WRONG_USER');
    }

    // 2) Lost host-roots.json rebuilds the exact same neutral labels from refs/gskills/host-records!
    fs.rmSync(hostRootsFile(h.paths));
    const rRebuilt = saveHost(h.paths, h.env);
    expect(rRebuilt.exit_code).toBe(0);
    expect(rRebuilt.roots_refreshed).toBe(true);
    const rebuiltLabels = Object.fromEntries(readHostRoots(h.paths).doc.roots.map((r) => [r.real, r.label]));
    expect(rebuiltLabels).toEqual(origLabels);

    // 3) Stale checks: different state dir, changed config selector, env-only root change (OPENCLAW_WORKSPACE_DIR)
    // setupMismatch must NOT permanently quarantine host-roots.json: returning to the gateway env recovers cleanly!
    const otherState = path.join(h.root, 'other-state');
    fs.mkdirSync(otherState, { recursive: true });
    const rOtherState = saveHost(h.paths, { ...h.env, OPENCLAW_STATE_DIR: otherState });
    expect(rOtherState.exit_code).toBe(4);
    expect(rOtherState.code).toBe('GSKILLS_MINE_HOST_NOTHING_SAVED');
    expect(rOtherState.stale.setupMismatch).toBe(true);
    // Immediately re-running with the original gateway env recovers without manual refreshHostRoots!
    const rRecovered1 = saveHost(h.paths, h.env);
    expect(rRecovered1.exit_code).toBe(0);
    expect(rRecovered1.roots_walked).toBeGreaterThan(0);

    const rOtherCfg = saveHost(h.paths, { ...h.env, OPENCLAW_CONFIG_PATH: path.join(h.root, 'other.json') });
    expect(rOtherCfg.exit_code).toBe(4);
    expect(rOtherCfg.stale.setupMismatch).toBe(true);
    expect(saveHost(h.paths, h.env).exit_code).toBe(0);

    const rEnvWs = saveHost(h.paths, { ...h.env, OPENCLAW_WORKSPACE_DIR: path.join(h.root, 'env-ws') });
    expect(rEnvWs.exit_code).toBe(4);
    expect(rEnvWs.stale.setupMismatch).toBe(true);
    expect(saveHost(h.paths, h.env).exit_code).toBe(0);

    // 4) Removed root is quarantined and its skills are NOT deleted!
    refreshHostRoots(h.paths, h.env);
    fs.rmSync(path.join(h.wsExplicit, 'skills'), { recursive: true, force: true });
    const rRemoved = saveHost(h.paths, h.env);
    expect(rRemoved.exit_code).toBe(1);
    expect(rRemoved.code).toBe('GSKILLS_MINE_HOST_PARTIAL');
    expect(rRemoved.quarantined_roots.length).toBeGreaterThanOrEqual(1);
    expect(rRemoved.deleted.length).toBe(0);
    // Even on a second save, quarantined root skills are STILL not deleted!
    const rRemoved2 = saveHost(h.paths, h.env);
    expect(rRemoved2.deleted.length).toBe(0);
  });

  test('bootstraps mine/.git on an OpenClaw home with no repo yet, refuses Stage 0 write commands, and scales cleanly to 500 synthetic skills', () => {
    const h = makeOpenclawHost('scale');
    expect(fs.existsSync(h.paths.mine)).toBe(false);

    // Refuses Stage 0 write commands on OpenClaw until PR 12c (2M)
    for (const cmd of ['undo', 'restore', 'drop', 'add']) {
      const r = mineCliJson(h.env, cmd, 'any-skill');
      expect(r.status, cmd).toBe(2);
      expect(r.error.code, cmd).toBe('GSKILLS_MINE_OPENCLAW_UNSUPPORTED');
    }

    // Create 500 synthetic skills (same order of magnitude as a large host)
    const past = new Date(Date.now() - 10_000);
    for (let i = 0; i < 500; i++) {
      const d = path.join(h.wsExplicit, 'skills', 'synth-' + String(i).padStart(3, '0'));
      writeSkill(d, 'synth-' + String(i).padStart(3, '0'), 'Synthetic skill #' + i + '.\n');
      fs.utimesSync(path.join(d, 'SKILL.md'), past, past);
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 80);

    const r1 = saveHost(h.paths, h.env);
    expect(r1.exit_code).toBe(0);
    expect(r1.repo_created).toBe(true);
    expect(r1.saved.length).toBe(500);
    expect(r1.batch.fastImportCalls).toBe(1);
    expect(r1.batch.updateRefCalls).toBe(1);

    // Unchanged save across 500 skills reads 0 bytes and starts 0 git processes
    const r2 = saveHost(h.paths, h.env);
    expect(r2.exit_code).toBe(0);
    expect(r2.saved.length).toBe(0);
    expect(r2.unchanged.length).toBe(500);
    expect(r2.stats.bytesRead).toBe(0);
    expect(r2.stats.gitProcesses).toBe(0);

    // Verify all new host error codes have dedicated recovery text
    for (const code of [
      'GSKILLS_MINE_HOST_ROOTS_STALE',
      'GSKILLS_MINE_HOST_ROOTS_UNREADABLE',
      'GSKILLS_MINE_HOST_NO_ROOTS',
      'GSKILLS_MINE_HOST_UNREADABLE',
      'GSKILLS_MINE_HOST_CHANGING',
      'GSKILLS_MINE_HOST_LINKED',
      'GSKILLS_MINE_HOST_OWN_GIT',
      'GSKILLS_MINE_HOST_TOO_LARGE',
      'GSKILLS_MINE_HOST_WRONG_USER',
      'GSKILLS_MINE_HOST_PARTIAL',
      'GSKILLS_MINE_HOST_NOTHING_SAVED',
    ]) {
      expect(CODES[code]).toBeTruthy();
      expect(CODES[code].recovery).toBeTruthy();
    }
  });

  test('Pass 1 review hardening: post-crash edit restarts batch, refactored parent deletion preserves child skill, unreadable file/subdir never crashes or deletes, multi-segment home-path and skipped-key redaction, root-owned parent ownership, and merge refusal', () => {
    const h = makeOpenclawHost('hardening');
    const wsSkills = path.join(h.wsExplicit, 'skills');
    writeSkill(path.join(wsSkills, 'editable'), 'editable', 'Version 1.\n');

    // 1) Post-crash edit invalidates resume binding -> restarts cleanly and commits Version 2 (never loses edit!)
    expect(() => saveHost(h.paths, h.env, {
      hooks: { onAfterFastImport() { throw new Error('CRASH_POST_FI'); } },
    })).toThrow('CRASH_POST_FI');
    writeSkill(path.join(wsSkills, 'editable'), 'editable', 'Version 2 MUST SURVIVE.\n');
    const rAfterEdit = saveHost(h.paths, h.env);
    expect(rAfterEdit.exit_code).toBe(0);
    expect(rAfterEdit.batch.restarted).toBe(true);
    expect(rAfterEdit.batch.resumed).toBe(false);
    expect(git(h.paths.mine, 'show', HOST_REF + ':host/workspace-1/editable/SKILL.md')).toContain('Version 2 MUST SURVIVE.');

    // 2) Refactoring parent skill foo -> foo/sub preserves foo/sub when foo hits 2-absent deletion!
    writeSkill(path.join(wsSkills, 'foo'), 'foo', 'Old parent.\n');
    expect(saveHost(h.paths, h.env).exit_code).toBe(0);
    fs.rmSync(path.join(wsSkills, 'foo', 'SKILL.md'));
    writeSkill(path.join(wsSkills, 'foo', 'sub'), 'sub', 'Surviving child.\n');
    expect(saveHost(h.paths, h.env).exit_code).toBe(0); // foo miss #1, foo/sub saved
    const rRefactored = saveHost(h.paths, h.env); // foo miss #2 -> deleted safely
    expect(rRefactored.exit_code).toBe(0);
    expect(rRefactored.deleted).toContain('host/workspace-1/foo');
    expect(git(h.paths.mine, 'show', HOST_REF + ':host/workspace-1/foo/sub/SKILL.md')).toContain('Surviving child.');

    // 3) Unreadable file inside a skill never throws raw EACCES; unreadable subdir never deletes skill after 2 runs
    writeSkill(path.join(wsSkills, 'grp', 'inner'), 'inner', 'Keep inner.\n', { 'secret.txt': 'data\n' });
    expect(saveHost(h.paths, h.env).exit_code).toBe(0);
    fs.chmodSync(path.join(wsSkills, 'grp', 'inner', 'secret.txt'), 0o000);
    try {
      const rUnrFile = saveHost(h.paths, h.env);
      expect(rUnrFile.exit_code).toBe(1);
      expect(rUnrFile.code).toBe('GSKILLS_MINE_HOST_PARTIAL');
      expect(rUnrFile.skipped.some((s) => s.code === 'GSKILLS_MINE_HOST_UNREADABLE')).toBe(true);
    } finally {
      fs.chmodSync(path.join(wsSkills, 'grp', 'inner', 'secret.txt'), 0o644);
    }
    fs.chmodSync(path.join(wsSkills, 'grp'), 0o000);
    try {
      const rSub1 = saveHost(h.paths, h.env);
      const rSub2 = saveHost(h.paths, h.env);
      expect(rSub1.exit_code).toBe(1);
      expect(rSub2.exit_code).toBe(1);
      expect(rSub2.deleted).not.toContain('host/workspace-1/grp/inner');
    } finally {
      fs.chmodSync(path.join(wsSkills, 'grp'), 0o755);
    }

    // 4) Multi-segment home path (/Users/<person>) is flagged & never committed; skipped symlink with email is redacted!
    const fakeUser = 'jdoe_priv';
    writeSkill(path.join(wsSkills, 'a', 'Users', fakeUser), 'home-path-skill', 'Clean body.\n');
    const privEmailLink = ['leak', 'acme-corp.org'].join('@');
    fs.symlinkSync(path.join(h.root, 'nowhere'), path.join(wsSkills, privEmailLink));
    const rPriv = saveHost(h.paths, h.env);
    expect(rPriv.held_privacy.some((p) => p.findings.some((f) => f.kind === 'home-path'))).toBe(true);
    expect(allGitText(h.paths.mine)).not.toContain(fakeUser);
    expect(JSON.stringify(rPriv)).not.toContain(privEmailLink);
    expect(fs.readFileSync(hostRootsFile(h.paths), 'utf8')).not.toContain(privEmailLink);

    // 5) Cache loss never re-deletes previously deleted skills
    fs.rmSync(path.join(h.paths.gskills, 'private', 'host-cache.json'), { force: true });
    const afterCacheLoss1 = saveHost(h.paths, h.env);
    const afterCacheLoss2 = saveHost(h.paths, h.env);
    expect(afterCacheLoss1.deleted).not.toContain('host/workspace-1/foo');
    expect(afterCacheLoss2.deleted).not.toContain('host/workspace-1/foo');

    // 6) mine autosave and forget remain refused on OpenClaw, and mine merge refuses host/ targets while working for Stage 0
    for (const cmd of ['autosave', 'forget']) {
      const r = mineCliJson(h.env, cmd);
      expect(r.status, cmd).toBe(2);
      expect(r.error.code, cmd).toBe('GSKILLS_MINE_OPENCLAW_UNSUPPORTED');
    }
    const rMergeHost = mineCliJson(h.env, 'merge', 'host/workspace-1/foo');
    expect(rMergeHost.status).toBe(2);
    expect(rMergeHost.error.code).toBe('GSKILLS_MINE_OPENCLAW_UNSUPPORTED');
    const rMergeList = mineCliJson(h.env, 'merge');
    expect(rMergeList.status).toBe(0);
    expect(rMergeList.json.waiting).toEqual([]);
  });

  test('depth-0 extra dir SKILL.md, non-default profile excludes personal-agents, $include config refresh, --quiet exit codes, BUSY lock mapping, offline NO_ROOTS, and gskills status', () => {
    // 1) Extra dir with SKILL.md directly at depth 0 + non-default profile excluding ~/.agents/skills
    const rootExtra = testDir('oc-depth0-extra');
    writeSkill(rootExtra, 'root-extra-skill', 'Skill directly at extra root.\n');
    const h = makeOpenclawHost('profile', { profile: 'work', extraDirs: [rootExtra] });
    const personalAgents = path.join(h.homeDir, '.agents', 'skills');
    writeSkill(path.join(personalAgents, 'should-not-capture'), 'should-not-capture', 'Non-default profile skips personal-agents.\n');

    // Add $include config file
    const incFile = path.join(h.stateDir, 'extra-inc.json');
    fs.writeFileSync(incFile, JSON.stringify({ note: 'v1' }));
    const cfg = JSON.parse(fs.readFileSync(h.configPath, 'utf8'));
    cfg.$include = './extra-inc.json';
    fs.writeFileSync(h.configPath, JSON.stringify(cfg, null, 2));

    const r1 = saveHost(h.paths, h.env);
    expect(r1.exit_code).toBe(0);
    expect(r1.saved.some((s) => s.key === 'host/extra-1/_root')).toBe(true);
    expect(r1.saved.some((s) => s.key.includes('personal-agents'))).toBe(false);

    // Editing $include file triggers automatic root refresh on next save
    fs.writeFileSync(incFile, JSON.stringify({ note: 'v2' }));
    const rInc = saveHost(h.paths, h.env);
    expect(rInc.exit_code).toBe(0);
    expect(rInc.roots_refreshed).toBe(true);

    // 2) gskills status on OpenClaw shows real host status (never bogus "git is not installed"!)
    const stCli = run(bun(), [CLI, 'status'], h.env);
    expect(stCli.status, stCli.out).toBe(0);
    expect(stCli.stdout).not.toContain('git is not installed');
    expect(stCli.stdout).toContain('host skill');

    // 3) --quiet suppresses stdout while preserving exit code 0 / 4
    const qOk = mineCli(h.env, 'save', '--quiet');
    expect(qOk.status).toBe(0);
    expect(qOk.stdout).toBe('');

    // 4) Install lock contention maps to GSKILLS_MINE_BUSY (never GSKILLS_USAGE)
    const lockPath = path.join(h.paths.gskills, 'install.lock');
    fs.writeFileSync(lockPath, String(process.pid) + '\n');
    try {
      const busy = mineCliJson(h.env, 'save');
      expect(busy.status).toBe(1);
      expect(busy.error.code).toBe('GSKILLS_MINE_BUSY');
    } finally {
      fs.rmSync(lockPath, { force: true });
    }

    // 5) Offline openclaw on first save returns exit 4 with GSKILLS_MINE_HOST_NO_ROOTS (also under --quiet)
    const hOff = makeOpenclawHost('offline', { failOpenclaw: true });
    const offQuiet = mineCli(hOff.env, 'save', '--quiet');
    expect(offQuiet.status).toBe(4);
    expect(offQuiet.stdout).toBe('');
    const offJson = mineCliJson(hOff.env, 'save');
    expect(offJson.status).toBe(4);
    expect(offJson.json.host.code).toBe('GSKILLS_MINE_HOST_NO_ROOTS');

    // 6) Corrupt host-roots.json when offline throws GSKILLS_MINE_HOST_ROOTS_UNREADABLE
    fs.mkdirSync(path.join(hOff.paths.gskills, 'private'), { recursive: true });
    fs.writeFileSync(hostRootsFile(hOff.paths), '{ corrupt json');
    expect(() => saveHost(hOff.paths, hOff.env)).toThrow();
    try { saveHost(hOff.paths, hOff.env); } catch (e) {
      expect(e.code).toBe('GSKILLS_MINE_HOST_ROOTS_UNREADABLE');
    }
  });

  test('Pass 2 hardening: child-under-parent deletion preserves parent files, post-stream-before-ready resume never deadlocks, quarantine holds across 4 saves + config edits, unreadable/symlink roots fail closed', () => {
    // 1) Child-under-parent absorption (foo/sub -> foo) preserves foo/sub/* files across 4 saves
    const hNest = makeOpenclawHost('nested-parent');
    const wsSkills = path.join(hNest.wsExplicit, 'skills');
    writeSkill(path.join(wsSkills, 'foo', 'sub'), 'sub', 'Original child.\n');
    expect(saveHost(hNest.paths, hNest.env).exit_code).toBe(0);
    writeSkill(path.join(wsSkills, 'foo'), 'foo', 'New parent.\n', { 'sub/notes.md': 'Keep these notes.\n' });
    expect(saveHost(hNest.paths, hNest.env).exit_code).toBe(0);
    const rNest3 = saveHost(hNest.paths, hNest.env);
    expect(rNest3.exit_code).toBe(0);
    expect(rNest3.deleted.some((k) => k.endsWith('/foo/sub'))).toBe(true);
    const parentKey = 'host/workspace-1/foo';
    expect(git(hNest.paths.mine, 'show', HOST_REF + ':' + parentKey + '/SKILL.md')).toContain('New parent.');
    expect(git(hNest.paths.mine, 'show', HOST_REF + ':' + parentKey + '/sub/SKILL.md')).toContain('Original child.');
    expect(git(hNest.paths.mine, 'show', HOST_REF + ':' + parentKey + '/sub/notes.md')).toContain('Keep these notes.');
    expect(saveHost(hNest.paths, hNest.env).exit_code).toBe(0);
    expect(git(hNest.paths.mine, 'show', HOST_REF + ':' + parentKey + '/sub/notes.md')).toContain('Keep these notes.');

    // 2) Crash after fast-import writes scratchRecordsRef before phase=ready (single-stream & chunked) resumes without deadlock, plus corrupt checkpoint recovery
    writeSkill(path.join(wsSkills, 'crash-single'), 'crash-single', 'Single stream body.\n');
    expect(() => saveHost(hNest.paths, hNest.env, {
      hooks: { onAfterStreamBeforeReady() { throw new Error('CRASH_PRE_READY_SINGLE'); } },
    })).toThrow('CRASH_PRE_READY_SINGLE');
    const rResumeSingle = saveHost(hNest.paths, hNest.env);
    expect(rResumeSingle.exit_code).toBe(0);
    expect(rResumeSingle.batch.resumed).toBe(true);
    expect(rResumeSingle.batch.fastImportCalls).toBe(0);
    expect(git(hNest.paths.mine, 'show', HOST_REF + ':host/workspace-1/crash-single/SKILL.md')).toContain('Single stream body.');

    writeSkill(path.join(wsSkills, 'crash-c1'), 'crash-c1', 'Chunk 1.\n');
    writeSkill(path.join(wsSkills, 'crash-c2'), 'crash-c2', 'Chunk 2.\n');
    expect(() => saveHost(hNest.paths, hNest.env, {
      checkpointBytes: 32,
      hooks: {
        onAfterChunk() {},
        onAfterStreamBeforeReady() { throw new Error('CRASH_PRE_READY_CHUNKED'); },
      },
    })).toThrow('CRASH_PRE_READY_CHUNKED');
    const rResumeChunked = saveHost(hNest.paths, hNest.env);
    expect(rResumeChunked.exit_code).toBe(0);
    expect(rResumeChunked.batch.resumed).toBe(true);
    expect(git(hNest.paths.mine, 'show', HOST_REF + ':host/workspace-1/crash-c2/SKILL.md')).toContain('Chunk 2.');

    // Corrupt checkpoint file restarts cleanly
    fs.writeFileSync(checkpointPath(path.join(hNest.paths.gskills, 'private')), '{corrupt');
    writeSkill(path.join(wsSkills, 'after-corrupt-cp'), 'after-corrupt-cp', 'Recovered.\n');
    const rCorruptCp = saveHost(hNest.paths, hNest.env);
    expect(rCorruptCp.exit_code).toBe(0);
    expect(rCorruptCp.batch.restarted).toBe(true);

    // 3) Removed root stays quarantined across 4 saves AND unrelated config edits without deleting skills
    const extraKeep = path.join(hNest.root, 'extra-keep');
    writeSkill(path.join(extraKeep, 'precious'), 'precious', 'Must survive 4 saves.\n');
    const ocDataPath = path.join(hNest.root, 'oc-shim-data.json');
    const ocData = JSON.parse(fs.readFileSync(ocDataPath, 'utf8'));
    ocData.extraDirs = [extraKeep];
    fs.writeFileSync(ocDataPath, JSON.stringify(ocData));
    const cfg = JSON.parse(fs.readFileSync(hNest.configPath, 'utf8'));
    cfg.skills.load.extraDirs = [extraKeep];
    fs.writeFileSync(hNest.configPath, JSON.stringify(cfg, null, 2));
    expect(saveHost(hNest.paths, hNest.env).exit_code).toBe(0);

    const oldExtraKeepIno = fs.statSync(extraKeep).ino;
    const extraKeepOld = extraKeep + '.old-inode';
    fs.renameSync(extraKeep, extraKeepOld);
    for (let i = 0; i < 4; i++) {
      if (i === 2) {
        // Unrelated OpenClaw config edit must NOT clear quarantine on the removed root
        cfg.skills.load.watch = !cfg.skills.load.watch;
        fs.writeFileSync(hNest.configPath, JSON.stringify(cfg, null, 2));
      }
      const rRem = saveHost(hNest.paths, hNest.env);
      expect(rRem.exit_code, 'removed save #' + (i + 1)).toBe(1);
      expect(rRem.quarantined_roots.some((q) => q.code === 'GSKILLS_MINE_HOST_ROOTS_STALE')).toBe(true);
      expect(rRem.deleted.length).toBe(0);
    }

    // Replaced root (new inode) also stays quarantined across 4 saves until explicit refreshHostRoots
    fs.mkdirSync(extraKeep, { recursive: true });
    expect(fs.statSync(extraKeep).ino).not.toBe(oldExtraKeepIno);
    fs.rmSync(extraKeepOld, { recursive: true, force: true });
    for (let i = 0; i < 4; i++) {
      const rRep = saveHost(hNest.paths, hNest.env);
      expect(rRep.exit_code, 'replaced save #' + (i + 1)).toBe(1);
      expect(rRep.quarantined_roots.length).toBeGreaterThanOrEqual(1);
      expect(rRep.deleted.length).toBe(0);
    }
    expect(refreshHostRoots(hNest.paths, hNest.env).ok).toBe(true);
    expect(saveHost(hNest.paths, hNest.env).exit_code).toBe(0);

    // 4) Unreadable parent of root during discovery & after capture fails closed (unreadable_roots, never deleted)
    const guardedParent = path.join(hNest.root, 'guarded-parent');
    const guardedRoot = path.join(guardedParent, 'extra-unreadable');
    writeSkill(path.join(guardedRoot, 'keep-unr'), 'keep-unr', 'Protected.\n');
    ocData.extraDirs = [extraKeep, guardedRoot];
    fs.writeFileSync(ocDataPath, JSON.stringify(ocData));
    cfg.skills.load.extraDirs = [extraKeep, guardedRoot];
    fs.writeFileSync(hNest.configPath, JSON.stringify(cfg, null, 2));
    expect(saveHost(hNest.paths, hNest.env).exit_code).toBe(0);
    fs.chmodSync(guardedParent, 0o000);
    try {
      const rUnr1 = saveHost(hNest.paths, hNest.env);
      const rUnr2 = saveHost(hNest.paths, hNest.env);
      expect(rUnr1.exit_code).toBe(1);
      expect(rUnr2.exit_code).toBe(1);
      expect(rUnr1.unreadable_roots.length).toBeGreaterThanOrEqual(1);
      expect(rUnr2.unreadable_roots.length).toBeGreaterThanOrEqual(1);
      expect(rUnr2.deleted.some((k) => k.endsWith('/keep-unr'))).toBe(false);
    } finally {
      fs.chmodSync(guardedParent, 0o755);
    }

    // 5) Replacing a captured root with a symlink preserves history across 2+ saves; symlink root never shadows real extraDir
    const symTarget = path.join(hNest.root, 'shared-real-skills');
    writeSkill(path.join(symTarget, 'shared-sk'), 'shared-sk', 'From shared target.\n');
    const hSym = makeOpenclawHost('sym-root', { extraDirs: [symTarget] });
    const realWsSkills = path.join(hSym.wsExplicit, 'skills');
    writeSkill(path.join(realWsSkills, 'orig-ws'), 'orig-ws', 'Original ws skill.\n');
    expect(saveHost(hSym.paths, hSym.env).exit_code).toBe(0);
    fs.rmSync(realWsSkills, { recursive: true, force: true });
    fs.symlinkSync(symTarget, realWsSkills);
    const rSym1 = saveHost(hSym.paths, hSym.env);
    const rSym2 = saveHost(hSym.paths, hSym.env);
    expect(rSym1.linked_roots.length).toBeGreaterThanOrEqual(1);
    expect(rSym2.deleted.some((k) => k.endsWith('/orig-ws'))).toBe(false);
    // Real extraDir pointing to symTarget is still captured even though wsExplicit/skills is a symlink to it
    expect([...rSym1.saved, ...rSym1.unchanged.map((k) => ({ key: k }))].some((s) => s.key.endsWith('/shared-sk'))).toBe(true);
  });

  test('Pass 2 hardening: refuseOverlap before writes, safeDetail + depDirs privacy redaction, non-UTF-8 + oversized SKILL.md + FIFO, checkHostOwnership negatives, missing roots with history, non-OpenClaw --quiet', () => {
    // 1) refuseOverlap blocks GSKILLS_HOME inside stateDir, equal to workspace, or enclosing workspace BEFORE writing any file
    const hOv = makeOpenclawHost('overlap');
    // Normal gskills install registers $GSKILLS_HOME/skills in extraDirs: must succeed and not overlap-refuse
    const ovOcPath = path.join(hOv.root, 'oc-shim-data.json');
    const ovOc = JSON.parse(fs.readFileSync(ovOcPath, 'utf8'));
    ovOc.extraDirs = [hOv.paths.skills];
    fs.writeFileSync(ovOcPath, JSON.stringify(ovOc));
    expect(saveHost(hOv.paths, hOv.env).exit_code).toBe(0);
    const insideState = path.join(hOv.stateDir, 'nested-gskills');
    const envInsideState = { ...hOv.env, GSKILLS_HOME: insideState };
    expect(() => saveHost(gskillsPaths(envInsideState), envInsideState)).toThrow();
    expect(fs.existsSync(insideState)).toBe(false);

    const envAtWs = { ...hOv.env, GSKILLS_HOME: hOv.wsExplicit };
    expect(() => saveHost(gskillsPaths(envAtWs), envAtWs)).toThrow();
    expect(fs.existsSync(path.join(hOv.wsExplicit, 'private'))).toBe(false);

    const enclosingWs = path.join(hOv.root, 'enclosing');
    const wsInsideEnclosing = path.join(enclosingWs, 'agent-ws');
    fs.mkdirSync(path.join(wsInsideEnclosing, 'skills'), { recursive: true });
    const hEnc = makeOpenclawHost('overlap-enc', { withAgents: { entries: { main: { workspace: wsInsideEnclosing } } } });
    const envEnc = { ...hEnc.env, GSKILLS_HOME: enclosingWs };
    expect(() => saveHost(gskillsPaths(envEnc), envEnc)).toThrow();
    expect(fs.existsSync(path.join(enclosingWs, 'private'))).toBe(false);

    // 2) safeDetail redacts relative Users/<name> symlink detail; depDirs private parent flags skill and never leaks
    const hPriv = makeOpenclawHost('priv-detail');
    const wsSkills = path.join(hPriv.wsExplicit, 'skills');
    fs.mkdirSync(path.join(wsSkills, 'Users'), { recursive: true });
    fs.symlinkSync('/nonexistent', path.join(wsSkills, 'Users', 'jdoe_priv'));
    const depEmail = ['bob', 'acme-corp.org'].join('@');
    writeSkill(path.join(wsSkills, 'dep-priv'), 'dep-priv', 'Clean body.\n');
    fs.mkdirSync(path.join(wsSkills, 'dep-priv', depEmail, 'node_modules'), { recursive: true });

    // Oversized SKILL.md > 256 KB
    writeSkill(path.join(wsSkills, 'huge-md'), 'huge-md', 'x'.repeat(260 * 1024));

    // Non-UTF-8 filename inside a skill
    const badUtfDir = path.join(wsSkills, 'bad-utf8');
    writeSkill(badUtfDir, 'bad-utf8', 'Clean.\n');
    fs.writeFileSync(Buffer.concat([Buffer.from(badUtfDir + '/'), Buffer.from([0x64, 0x61, 0x74, 0x61, 0x2d, 0xff, 0x2e, 0x74, 0x78, 0x74])]), 'bytes');

    // FIFO inside a skill (must not hang, reported as GSKILLS_MINE_ADMISSION)
    const fifoDir = path.join(wsSkills, 'fifo-sk');
    writeSkill(fifoDir, 'fifo-sk', 'Clean.\n');
    const mkfifoRes = run('mkfifo', [path.join(fifoDir, 'pipe.fifo')], hPriv.env);

    const rPriv = saveHost(hPriv.paths, hPriv.env);
    expect(JSON.stringify(rPriv.skipped)).not.toContain('jdoe_priv');
    expect(fs.readFileSync(hostRootsFile(hPriv.paths), 'utf8')).not.toContain('jdoe_priv');
    expect(rPriv.held_privacy.some((p) => p.key.endsWith('/dep-priv'))).toBe(true);
    expect(fs.readFileSync(hostRootsFile(hPriv.paths), 'utf8')).not.toContain(depEmail);
    expect(JSON.stringify(hostStatus(hPriv.paths, hPriv.env).dependency_dirs)).not.toContain(depEmail);
    expect(rPriv.skipped.some((s) => s.key.endsWith('/huge-md') && s.code === 'GSKILLS_MINE_HOST_TOO_LARGE')).toBe(true);
    expect(rPriv.skipped.some((s) => s.key.endsWith('/bad-utf8') && s.code === 'GSKILLS_MINE_ADMISSION')).toBe(true);
    if (mkfifoRes.status === 0) {
      expect(rPriv.skipped.some((s) => s.key.endsWith('/fifo-sk') && s.code === 'GSKILLS_MINE_ADMISSION')).toBe(true);
    }

    // 3) Missing host-roots.json with existing refs/gskills/host-records + offline openclaw throws GSKILLS_MINE_HOST_ROOTS_UNREADABLE
    writeSkill(path.join(wsSkills, 'recorded-ok'), 'recorded-ok', 'Recorded.\n');
    expect(saveHost(hPriv.paths, hPriv.env).exit_code).toBe(0);
    fs.rmSync(hostRootsFile(hPriv.paths));
    const privOcDataPath = path.join(hPriv.root, 'oc-shim-data.json');
    const privOcData = JSON.parse(fs.readFileSync(privOcDataPath, 'utf8'));
    privOcData.fail = true;
    fs.writeFileSync(privOcDataPath, JSON.stringify(privOcData));
    let missingWithHistErr = null;
    try { saveHost(hPriv.paths, hPriv.env); } catch (e) { missingWithHistErr = e; }
    expect(missingWithHistErr?.code).toBe('GSKILLS_MINE_HOST_ROOTS_UNREADABLE');

    // 4) checkHostOwnership negative paths: non-existent home under foreign parent, existing home under foreign parent, EACCES parent
    const ownDir = testDir('host-own');
    const nonExistentHome = path.join(ownDir, 'not-yet');
    expect(() => checkHostOwnership(gskillsPaths({ HOME: ownDir, GSKILLS_HOME: nonExistentHome }), { currentUid: 999_999 })).toThrow();
    const existingHome = path.join(ownDir, 'exists-mine');
    fs.mkdirSync(existingHome, { recursive: true });
    // Existing GSKILLS_HOME owned by current uid passes even if parent differs (checked via real uid vs existing dir)
    if (typeof process.getuid === 'function') {
      expect(() => checkHostOwnership(gskillsPaths({ HOME: ownDir, GSKILLS_HOME: existingHome }), { currentUid: process.getuid() })).not.toThrow();
      const lockedParent = path.join(ownDir, 'locked');
      fs.mkdirSync(lockedParent, { recursive: true });
      fs.chmodSync(lockedParent, 0o000);
      try {
        let eaccesErr = null;
        try { checkHostOwnership(gskillsPaths({ HOME: ownDir, GSKILLS_HOME: path.join(lockedParent, 'child') }), { currentUid: process.getuid() }); } catch (e) { eaccesErr = e; }
        expect(eaccesErr?.code).toBe('GSKILLS_MINE_HOST_WRONG_USER');
      } finally {
        fs.chmodSync(lockedParent, 0o755);
      }
    }

    // 5) Non-OpenClaw gskills mine save --quiet suppresses stdout
    const nonOcRoot = testDir('non-oc-quiet');
    const nonOcEnv = makeEnv(nonOcRoot);
    const nonOcPaths = gskillsPaths(nonOcEnv);
    fs.mkdirSync(path.join(nonOcPaths.gskills, 'skills'), { recursive: true });
    fs.writeFileSync(path.join(nonOcPaths.gskills, 'state.json'), JSON.stringify({ schema: 1, harnesses: { 'claude-code': { installed: true } } }));
    const qNonOc = mineCli(nonOcEnv, 'save', '--quiet');
    expect(qNonOc.status, qNonOc.out).toBe(0);
    expect(qNonOc.stdout).toBe('');
  });

  test('Pass 3 Option A hardening: pre-lock overlap & setupMismatch side-none, quarantine rebuild/offline/explicit refresh, fail-closed records, config staleness, JSON5/$include & null JSON', () => {
    // 1) Pre-lock overlap refusal against JSON5/$include config workspace and expectedSetup.folders leaves OpenClaw folder untouched (no mine.lock!)
    const hOv = makeOpenclawHost('p3-prelock');
    const json5Ws = path.join(hOv.root, 'json5-ws');
    fs.mkdirSync(path.join(json5Ws, 'skills'), { recursive: true });
    writeSkill(path.join(json5Ws, 'skills', 's1'), 's1', 'Keep untouched.\n');
    const incWsFile = path.join(hOv.stateDir, 'ws-inc.json5');
    fs.writeFileSync(incWsFile, '// included workspace\n{ agents: { entries: { extra: { workspace: ' + JSON.stringify(json5Ws) + ' } } } }\n');
    fs.writeFileSync(hOv.configPath, '/* JSON5 config with URL comment-like string */\n{\n  url: "https://example.com/a//b",\n  $include: ["./ws-inc.json5"],\n}\n');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30);
    const beforeWsSnap = strictSnapshot(json5Ws);
    const beforeWsDirMtime = fs.statSync(json5Ws).mtimeMs;
    const envOverlapJson5 = { ...hOv.env, GSKILLS_HOME: json5Ws };
    let ovErr = null;
    try { saveHost(gskillsPaths(envOverlapJson5), envOverlapJson5); } catch (e) { ovErr = e; }
    expect(ovErr?.code).toBe('GSKILLS_USAGE');
    expect(strictSnapshot(json5Ws)).toEqual(beforeWsSnap);
    expect(fs.statSync(json5Ws).mtimeMs).toBe(beforeWsDirMtime);

    const extraGuardDir = path.join(hOv.root, 'expected-guard-ws');
    fs.mkdirSync(extraGuardDir, { recursive: true });
    const beforeGuardMtime = fs.statSync(extraGuardDir).mtimeMs;
    const envOverlapExp = { ...hOv.env, GSKILLS_HOME: extraGuardDir };
    let expOvErr = null;
    try {
      saveHost(gskillsPaths(envOverlapExp), envOverlapExp, {
        expectedSetup: { state_dir: hOv.stateDir, folders: [{ role: 'OpenClaw agent workspace', path: extraGuardDir }] },
      });
    } catch (e) { expOvErr = e; }
    expect(expOvErr?.code).toBe('GSKILLS_USAGE');
    expect(fs.statSync(extraGuardDir).mtimeMs).toBe(beforeGuardMtime);

    // 2) setupMismatch returns exit 4 (side: 'none') even when host-roots.json does not exist yet OR a pending checkpoint exists
    const hMis = makeOpenclawHost('p3-mismatch');
    const otherState = path.join(hMis.root, 'other-oc-state');
    fs.mkdirSync(path.join(otherState, 'skills'), { recursive: true });
    fs.writeFileSync(path.join(otherState, 'openclaw.json'), JSON.stringify({ agents: { entries: {} } }));
    const misEnv = { ...hMis.env, OPENCLAW_STATE_DIR: otherState };
    const misCli = mineCliJson(misEnv, 'save');
    expect(misCli.status).toBe(4);
    expect(misCli.json.host.outcome).toBe('stale');
    expect(misCli.json.host.code).toBe('GSKILLS_MINE_HOST_NOTHING_SAVED');
    expect(fs.existsSync(hostRootsFile(hMis.paths))).toBe(false);
    expect(fs.existsSync(hostCacheFile(hMis.paths))).toBe(false);
    expect(fs.existsSync(hMis.paths.mine)).toBe(false);

    // Also verify setupMismatch with an existing pending checkpoint never consumes checkpoint or writes cache/roots
    writeSkill(path.join(hMis.wsExplicit, 'skills', 's-good'), 's-good', 'Good skill.\n');
    expect(saveHost(hMis.paths, hMis.env).exit_code).toBe(0);
    const ckptFile = checkpointPath(path.join(hMis.paths.gskills, 'private'));
    fs.writeFileSync(ckptFile, JSON.stringify({
      schema: 1,
      state: 'ready',
      staging_ref: 'refs/gskills/staging/host-fake',
      staging_records_ref: 'refs/gskills/staging/host-records-fake',
      binding: 'fake-binding',
    }));
    const rootsBeforeMis = fs.readFileSync(hostRootsFile(hMis.paths), 'utf8');
    const cacheBeforeMis = fs.existsSync(hostCacheFile(hMis.paths)) ? fs.readFileSync(hostCacheFile(hMis.paths), 'utf8') : null;
    const misWithCkpt = saveHost(hMis.paths, misEnv);
    expect(misWithCkpt.exit_code).toBe(4);
    expect(misWithCkpt.outcome).toBe('stale');
    expect(fs.existsSync(ckptFile)).toBe(true);
    expect(fs.readFileSync(hostRootsFile(hMis.paths), 'utf8')).toBe(rootsBeforeMis);
    expect(fs.existsSync(hostCacheFile(hMis.paths)) ? fs.readFileSync(hostCacheFile(hMis.paths), 'utf8') : null).toBe(cacheBeforeMis);
    fs.rmSync(ckptFile, { force: true });

    // 3) Quarantine semantics: lost host-roots.json rebuilt while root missing quarantines instead of 2-absent deleting;
    //    offline symlink transition clears once restored and online; explicit refreshHostRoots(preserveQuarantine: false) clears replaced root (#4)
    const hQ = makeOpenclawHost('p3-quarantine');
    const wsSkillsQ = path.join(hQ.wsExplicit, 'skills');
    writeSkill(path.join(wsSkillsQ, 'keep-me'), 'keep-me', 'Must survive rebuild.\n');
    expect(saveHost(hQ.paths, hQ.env).exit_code).toBe(0);
    const wsLabelQ = readHostRoots(hQ.paths).doc.roots.find((r) => r.path === wsSkillsQ).label;

    // 3a) Delete host-roots.json AND move wsSkillsQ away -> rebuild quarantines wsSkillsQ; 3 saves do NOT delete keep-me!
    const movedWsQ = path.join(hQ.root, 'ws-skills-moved');
    fs.renameSync(wsSkillsQ, movedWsQ);
    fs.rmSync(hostRootsFile(hQ.paths));
    for (let i = 0; i < 3; i++) {
      const rReb = saveHost(hQ.paths, hQ.env);
      expect(rReb.quarantined_roots.some((q) => q.label === wsLabelQ)).toBe(true);
      expect(rReb.deleted).toEqual([]);
    }
    expect(git(hQ.paths.mine, 'ls-tree', '-r', '--name-only', HOST_REF)).toContain('host/' + wsLabelQ + '/keep-me/SKILL.md');

    // Restore original directory -> quarantine clears automatically on next save (same dev/ino)
    fs.renameSync(movedWsQ, wsSkillsQ);
    const rRestored = saveHost(hQ.paths, hQ.env);
    expect(rRestored.exit_code).toBe(0);
    expect(rRestored.quarantined_roots.some((q) => q.label === wsLabelQ)).toBe(false);

    // 3b) Offline symlink quarantine clears cleanly once restored and openclaw is back online
    const symAside = path.join(hQ.root, 'ws-skills-sym-aside');
    fs.renameSync(wsSkillsQ, symAside);
    fs.symlinkSync(symAside, wsSkillsQ);
    hQ.updateShim({ fail: true });
    const rOffSym = saveHost(hQ.paths, hQ.env);
    expect(rOffSym.quarantined_roots.some((q) => q.label === wsLabelQ)).toBe(true);
    fs.rmSync(wsSkillsQ);
    fs.renameSync(symAside, wsSkillsQ);
    hQ.updateShim({ fail: false });
    const rBackOnline = saveHost(hQ.paths, hQ.env);
    expect(rBackOnline.exit_code).toBe(0);
    expect(rBackOnline.quarantined_roots.some((q) => q.label === wsLabelQ)).toBe(false);

    // 3c) Finding #4: replaced root (different inode) stays quarantined across automatic saves, and explicit refreshHostRoots({ preserveQuarantine: false }) clears it
    const oldBackup = path.join(hQ.root, 'ws-skills-old');
    fs.renameSync(wsSkillsQ, oldBackup);
    fs.mkdirSync(wsSkillsQ, { recursive: true });
    writeSkill(path.join(wsSkillsQ, 'replacement'), 'replacement', 'New root skill.\n');
    const rRepAuto = saveHost(hQ.paths, hQ.env);
    expect(rRepAuto.quarantined_roots.some((q) => q.label === wsLabelQ)).toBe(true);
    const refExplicit = refreshHostRoots(hQ.paths, hQ.env, { preserveQuarantine: false });
    expect(refExplicit.ok).toBe(true);
    expect(refExplicit.doc.roots.find((r) => r.label === wsLabelQ).quarantined).toBe(false);
    const rAfterExplicit = saveHost(hQ.paths, hQ.env);
    expect(rAfterExplicit.exit_code).toBe(0);
    expect(rAfterExplicit.saved.some((s) => s.key.endsWith('/replacement'))).toBe(true);

    // 4) Fail-closed readHostRecords on corrupt JSON in refs/gskills/host-records:records.json
    const hCor = makeOpenclawHost('p3-corrupt-recs');
    writeSkill(path.join(hCor.wsExplicit, 'skills', 's1'), 's1', 'Valid.\n');
    expect(saveHost(hCor.paths, hCor.env).exit_code).toBe(0);
    const badBlobFile = path.join(hCor.root, 'bad-records.json');
    fs.writeFileSync(badBlobFile, '{not-valid-json');
    const badBlob = git(hCor.paths.mine, 'hash-object', '-w', badBlobFile).trim();
    const badTreeRes = cp.spawnSync('git', ['-C', hCor.paths.mine, 'mktree'], {
      input: '100644 blob ' + badBlob + '\trecords.json\n',
      encoding: 'utf8',
    });
    expect(badTreeRes.status).toBe(0);
    const badTree = badTreeRes.stdout.trim();
    const badCommit = git(hCor.paths.mine, 'commit-tree', badTree, '-m', 'corrupt records').trim();
    git(hCor.paths.mine, 'update-ref', HOST_RECORDS, badCommit);
    writeSkill(path.join(hCor.wsExplicit, 'skills', 's2'), 's2', 'Triggers write.\n');
    let corErr = null;
    try { saveHost(hCor.paths, hCor.env); } catch (e) { corErr = e; }
    expect(corErr?.code).toBe('GSKILLS_MINE_COMMIT_FAILED');

    // 5) Config staleness catches same-length/ctime/racy-clean edits + previously unreadable/missing sha256
    const hCfg = makeOpenclawHost('p3-cfg-stale');
    const incA = path.join(hCfg.stateDir, 'inc-a.json');
    const incB = path.join(hCfg.stateDir, 'inc-b.json');
    fs.writeFileSync(incA, '{"a": 1}\n');
    fs.writeFileSync(incB, '{"b": 1}\n');
    // JSON5 comments, string containing "//", and array $include
    const cfgBody1 = '// header comment\n{\n  url: "https://example.com/x//y",\n  $include: ["./inc-a.json", "./inc-b.json"],\n  tag: "AAAA"\n}\n';
    const cfgBody2 = '// header comment\n{\n  url: "https://example.com/x//y",\n  $include: ["./inc-a.json", "./inc-b.json"],\n  tag: "BBBB"\n}\n';
    fs.writeFileSync(hCfg.configPath, cfgBody1);
    // Also test literal JSON null from openclaw config get skills.load.extraDirs --json (#8)
    hCfg.updateShim({ extraDirs: null });
    expect(saveHost(hCfg.paths, hCfg.env).exit_code).toBe(0);
    const cfgDoc = readHostRoots(hCfg.paths).doc;
    expect(cfgDoc.config_files.map((c) => path.basename(c.path))).toContain('inc-a.json');
    expect(cfgDoc.config_files.map((c) => path.basename(c.path))).toContain('inc-b.json');
    expect(cfgDoc.config_files[0].size).toBeGreaterThan(0);
    expect(typeof cfgDoc.config_files[0].ctime_ns).toBe('string');

    // Same-length rewrite with mtime restored (only ctime + content change) -> MUST detect stale!
    const origCfgStat = fs.statSync(hCfg.configPath);
    fs.writeFileSync(hCfg.configPath, cfgBody2);
    fs.utimesSync(hCfg.configPath, origCfgStat.atime, origCfgStat.mtime);
    expect(checkHostRootsStale(cfgDoc, hCfg.env).configChanged).toBe(true);

    // Editing second array $include file marks stale!
    fs.writeFileSync(hCfg.configPath, cfgBody1);
    fs.utimesSync(hCfg.configPath, origCfgStat.atime, origCfgStat.mtime);
    expect(saveHost(hCfg.paths, hCfg.env).exit_code).toBe(0);
    const cfgDoc2 = readHostRoots(hCfg.paths).doc;
    fs.writeFileSync(incB, '{"b": 2}\n');
    expect(checkHostRootsStale(cfgDoc2, hCfg.env).configChanged).toBe(true);

    // Previously unreadable or missing sha256 config file forces stale
    const fakeUnreadableDoc = structuredClone(cfgDoc2);
    fakeUnreadableDoc.config_files[0].unreadable = 'EACCES';
    expect(checkHostRootsStale(fakeUnreadableDoc, hCfg.env).configChanged).toBe(true);
    const fakeNoShaDoc = structuredClone(cfgDoc2);
    fakeNoShaDoc.config_files[0].sha256 = null;
    expect(checkHostRootsStale(fakeNoShaDoc, hCfg.env).configChanged).toBe(true);
  });

  test('Pass 3 Option A hardening: statWalkSkillDir & symlinked root overlap, combined-path & frontmatter privacy, safeDeletePaths & chunk resume, ctime racy-clean, readGitRefDirect & segment realPath', () => {
    // 1) Symlinked extraDir pointing at a subdir of a real captured root does NOT hide skills inside the real root,
    //    and unreadable subdir inside a skill yields GSKILLS_MINE_HOST_UNREADABLE (never silently skipped!)
    const hSym = makeOpenclawHost('p3-sym-real');
    const nestedDir = path.join(hSym.wsExplicit, 'skills', 'nested-group');
    writeSkill(path.join(nestedDir, 'visible-skill'), 'visible-skill', 'Must be captured.\n');
    const symExtra = path.join(hSym.root, 'sym-to-nested');
    fs.symlinkSync(nestedDir, symExtra);
    hSym.updateShim({ extraDirs: [symExtra] });
    const rSym = saveHost(hSym.paths, hSym.env);
    expect(rSym.exit_code).toBe(0);
    expect(rSym.linked_roots.length).toBe(1);
    expect(rSym.saved.some((s) => s.key.endsWith('/nested-group/visible-skill'))).toBe(true);

    // Unreadable subdir inside a skill must report GSKILLS_MINE_HOST_UNREADABLE (skipped), never captured as empty!
    if (typeof process.getuid === 'function' && process.getuid() !== 0) {
      const badSubSkill = path.join(hSym.wsExplicit, 'skills', 'unreadable-sub');
      writeSkill(badSubSkill, 'unreadable-sub', 'Has locked subdir.\n', { 'secret-dir/a.txt': 'x' });
      const lockedSub = path.join(badSubSkill, 'secret-dir');
      fs.chmodSync(lockedSub, 0o000);
      try {
        const rLocked = saveHost(hSym.paths, hSym.env);
        expect(rLocked.saved.some((s) => s.key.endsWith('/unreadable-sub'))).toBe(false);
        expect(rLocked.skipped.some((s) => s.key.endsWith('/unreadable-sub') && s.code === 'GSKILLS_MINE_HOST_UNREADABLE')).toBe(true);
      } finally {
        fs.chmodSync(lockedSub, 0o755);
      }
    }

    // 2) Combined skill-folder + file path privacy, frontmatter name privacy, policy_gen = 2, and skipped_openclaw sanitization
    const hPriv = makeOpenclawHost('p3-priv-combo', {
      listedSkills: [
        { name: 'user-' + ['alex', 'acme-corp.org'].join('@'), source: 'openclaw-workshop', agents: ['alpha', 'main'] },
      ],
    });
    const privSkills = path.join(hPriv.wsExplicit, 'skills');
    // Skill folder "Users" + relative nested path triggers combined-path home-folder privacy hold
    const privUserSeg = ['taylor', 'priv'].join('_');
    writeSkill(path.join(privSkills, 'Users'), 'clean-name', 'Clean body.\n', { [privUserSeg + '/notes.md']: 'Clean file.\n' });
    // Frontmatter name carrying a private email / home path
    const fmEmail = ['pat', 'private-co.org'].join('@');
    writeSkill(path.join(privSkills, 'fm-priv'), fmEmail, 'Clean body.\n');
    // Clean skill beside them
    writeSkill(path.join(privSkills, 'clean-one'), 'clean-one', 'Clean body.\n');

    const rPriv = saveHost(hPriv.paths, hPriv.env);
    expect(rPriv.exit_code).toBe(0);
    expect(rPriv.saved.length).toBe(1);
    expect(rPriv.saved[0].key).toMatch(/\/clean-one$/);
    expect(rPriv.held_privacy.length).toBe(2);
    expect(JSON.stringify(rPriv)).not.toContain(privUserSeg);
    expect(JSON.stringify(rPriv)).not.toContain(fmEmail);
    expect(JSON.stringify(rPriv)).not.toContain('acme-corp.org');
    expect(rPriv.skipped_openclaw[0].agents).toBeUndefined();
    expect(rPriv.skipped_openclaw[0].agents_count).toBe(2);
    const repoText = allGitText(hPriv.paths.mine);
    expect(repoText).not.toContain(privUserSeg);
    expect(repoText).not.toContain(fmEmail);

    // Policy gen 1 cache is invalidated by CAPTURE_POLICY_GEN = 2
    expect(CAPTURE_POLICY_GEN).toBe(2);
    const cacheDoc = JSON.parse(fs.readFileSync(hostCacheFile(hPriv.paths), 'utf8'));
    cacheDoc.policy_gen = 1;
    fs.writeFileSync(hostCacheFile(hPriv.paths), JSON.stringify(cacheDoc));
    const rGen = saveHost(hPriv.paths, hPriv.env);
    expect(rGen.stats.bytesRead).toBeGreaterThan(0);

    // 3) safeDeletePaths throws GSKILLS_MINE_COMMIT_FAILED when ls-tree fails (#11)
    const fakeGit = {
      git(args) {
        if (args[0] === 'ls-tree') return { status: 128, stdout: '', stderr: 'fatal: simulated ls-tree error' };
        return { status: 0, stdout: '', stderr: '' };
      },
      rev() { return 'a'.repeat(40); },
    };
    const fakePriv = testDir('p3-batch-err');
    let batchErr = null;
    try {
      writeBatch(fakeGit, {
        targetRef: HOST_REF,
        recordsRef: HOST_RECORDS,
        privateDir: fakePriv,
        baseTargetCommit: 'a'.repeat(40),
        baseRecordsCommit: 'b'.repeat(40),
        entries: [],
        deletions: ['host/r1/parent-skill'],
        survivingKeys: new Set(['host/r1/parent-skill/child-skill']),
        recordsJson: '{}',
        binding: { content_digest: 'test-binding' },
        checkpointBytes: 1024 * 1024,
      });
    } catch (e) { batchErr = e; }
    expect(batchErr?.code).toBe('GSKILLS_MINE_COMMIT_FAILED');

    // 4) Multi-chunk streaming resume after crash mid-chunk-2 succeeds without stale --import-marks (#12)
    const hChunk = makeOpenclawHost('p3-chunks');
    const cSkills = path.join(hChunk.wsExplicit, 'skills');
    writeSkill(path.join(cSkills, 'chunk-a'), 'chunk-a', 'A'.repeat(2048) + '\n');
    writeSkill(path.join(cSkills, 'chunk-b'), 'chunk-b', 'B'.repeat(2048) + '\n');
    writeSkill(path.join(cSkills, 'chunk-c'), 'chunk-c', 'C'.repeat(2048) + '\n');
    let chunkCount = 0;
    expect(() => saveHost(hChunk.paths, hChunk.env, {
      checkpointBytes: 1500,
      hooks: {
        onAfterChunk() {
          chunkCount++;
          if (chunkCount === 2) throw new Error('SIMULATED_MID_CHUNK_2_CRASH');
        },
      },
    })).toThrow('SIMULATED_MID_CHUNK_2_CRASH');
    expect(chunkCount).toBe(2);
    const rResumeChunks = saveHost(hChunk.paths, hChunk.env, { checkpointBytes: 1500 });
    expect(rResumeChunks.exit_code).toBe(0);
    expect(rResumeChunks.batch.resumed).toBe(true);
    const chunkTree = git(hChunk.paths.mine, 'ls-tree', '-r', '--name-only', HOST_REF);
    expect(chunkTree).toContain('/chunk-a/SKILL.md');
    expect(chunkTree).toContain('/chunk-b/SKILL.md');
    expect(chunkTree).toContain('/chunk-c/SKILL.md');

    // 5) ctimeNs racy-clean + per-skill verified_at_ns (#13):
    //    skill A is cached in the past (0 bytes read); skill B gets a same-size,
    //    mtime-restored rewrite right next to save 1 (ctime >= cutoff) -> save 2 STILL catches it!
    const hRacy = makeOpenclawHost('p3-ctime-racy');
    const racySkills = path.join(hRacy.wsExplicit, 'skills');
    const past = new Date(Date.now() - 10_000);
    writeSkill(path.join(racySkills, 'stable-a'), 'stable-a', 'Stable version 1.\n');
    fs.utimesSync(path.join(racySkills, 'stable-a', 'SKILL.md'), past, past);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 80);
    expect(saveHost(hRacy.paths, hRacy.env).exit_code).toBe(0);

    // Add skill B with mtime in the past, but its ctime is RIGHT NOW (within 50ms of saveHost!)
    const bMd = path.join(racySkills, 'racy-b', 'SKILL.md');
    writeSkill(path.join(racySkills, 'racy-b'), 'racy-b', 'Body_1111.\n');
    fs.utimesSync(bMd, past, past);
    const rRacy1 = saveHost(hRacy.paths, hRacy.env);
    expect(rRacy1.exit_code).toBe(0);
    // Immediately rewrite racy-b with same length and restored mtime (no sleep -> same ctime window!)
    writeSkill(path.join(racySkills, 'racy-b'), 'racy-b', 'Body_2222.\n');
    fs.utimesSync(bMd, past, past);
    const rRacy2 = saveHost(hRacy.paths, hRacy.env);
    expect(rRacy2.exit_code).toBe(0);
    expect(rRacy2.saved.some((s) => s.key.endsWith('/racy-b'))).toBe(true);
    expect(rRacy2.unchanged.some((k) => k.endsWith('/stable-a'))).toBe(true);
    const wsLabelRacy = readHostRoots(hRacy.paths).doc.roots.find((r) => r.path === racySkills).label;
    expect(git(hRacy.paths.mine, 'show', HOST_REF + ':host/' + wsLabelRacy + '/racy-b/SKILL.md')).toContain('Body_2222');

    // 6) readGitRefDirect returns undefined on symbolic or corrupt loose refs, and classifyOverlappingPaths resolves link/.. segment-by-segment (#14)
    const fakeRepo = testDir('p3-direct-ref');
    fs.mkdirSync(path.join(fakeRepo, '.git', 'refs', 'gskills'), { recursive: true });
    fs.writeFileSync(path.join(fakeRepo, '.git', 'refs', 'gskills', 'host'), 'ref: refs/heads/main\n');
    expect(readGitRefDirect(fakeRepo, HOST_REF)).toBeUndefined();
    fs.writeFileSync(path.join(fakeRepo, '.git', 'refs', 'gskills', 'host'), 'not-a-sha\n');
    expect(readGitRefDirect(fakeRepo, HOST_REF)).toBeUndefined();
    const goodSha = '0123456789abcdef0123456789abcdef01234567';
    fs.writeFileSync(path.join(fakeRepo, '.git', 'refs', 'gskills', 'host'), goodSha + '\n');
    expect(readGitRefDirect(fakeRepo, HOST_REF)).toBe(goodSha);

    const segRoot = testDir('p3-seg-realpath');
    const segPaths = gskillsPaths({ HOME: segRoot, GSKILLS_HOME: path.join(segRoot, 'gskills-home') });
    const targetParent = path.join(segRoot, 'target-parent');
    const targetChild = path.join(targetParent, 'child');
    const siblingHostMissing = path.join(targetParent, 'not-created-yet-skills');
    const outsideBase = path.join(segRoot, 'outside');
    fs.mkdirSync(targetChild, { recursive: true });
    fs.mkdirSync(outsideBase, { recursive: true });
    fs.symlinkSync(targetChild, path.join(outsideBase, 'link'));
    writeHostRoots(segPaths, {
      schema: 1,
      roots: [{ label: 'workspace-1', path: siblingHostMissing, real: fs.realpathSync(targetParent) + '/not-created-yet-skills', exists: false }],
    });
    // link/../not-created-yet-skills opens targetParent/not-created-yet-skills (segment-by-segment), NOT outside/not-created-yet-skills
    const candidateViaLinkDotDot = path.join(outsideBase, 'link') + '/..' + '/not-created-yet-skills';
    const ovCheck = classifyOverlappingPaths(segPaths, [candidateViaLinkDotDot]);
    expect(ovCheck.hostOwned).toEqual([candidateViaLinkDotDot]);
    expect(ovCheck.nonHost).toEqual([]);
  });
});
