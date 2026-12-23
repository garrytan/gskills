import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { refuseRule } from '../../lib/install/levels.mjs';
import { dmSessions, PINS_GBRAIN, refuseLevelUnpinning, RESOLVER_GBRAIN, resolverHome } from '../../lib/install/openclaw.mjs';
import { gskills, install, jsonError, makeEnv, makeSource, manifestPath, publish, readJson, REPO, run, shimBin, snapshot, testDir } from './helpers.mjs';

setDefaultTimeout(120_000);

const FLOOR = String(readJson(manifestPath()).requires.gbrain.version);
// v, or the floor gskills.json names when that is newer.
const atLeastFloor = (v) => {
  const [a, b] = [v, FLOOR].map((x) => x.split('.').map(Number));
  const i = a.findIndex((n, j) => n !== b[j]);
  return i >= 0 && a[i] < b[i] ? FLOOR : v;
};

// OpenClaw's skills.load.extraDirs for the stand-in, kept in extra-dirs.json
// beside the state folder (absent: not set). set honours OpenClaw's two
// expectation flags; a file named config-fail makes set and unset fail, and a
// file named config-race holds a list someone else writes just before a set.
const CONFIG_SHIM = `import fs from 'node:fs';
const [root, , verb, , value, ...flags] = process.argv.slice(2);
const file = root + '/extra-dirs.json';
const read = () => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : undefined);
if (verb === 'get') {
  const cur = read();
  if (cur === undefined) { console.log(JSON.stringify({ ok: false, error: { type: 'cli_error', message: 'Config path is valid but unset: skills.load.extraDirs. The runtime default applies.' } })); process.exit(1); }
  console.log(JSON.stringify(cur)); process.exit(0);
}
if (fs.existsSync(root + '/config-fail')) { console.error('Config write failed (test).'); process.exit(1); }
if (fs.existsSync(root + '/config-race')) { fs.renameSync(root + '/config-race', file); }
if (verb === 'unset') { fs.rmSync(file, { force: true }); process.exit(0); }
const cur = read();
const i = flags.indexOf('--expect-current-json');
const ok = flags.includes('--expect-current-absent') ? cur === undefined : i < 0 || JSON.stringify(JSON.parse(flags[i + 1])) === JSON.stringify(cur);
if (!ok) { console.error('Config change declined (conditional config set expectation did not match the authored config). No settings were saved.'); process.exit(1); }
fs.writeFileSync(file, JSON.stringify(JSON.parse(value)));
if (fs.existsSync(root + '/config-flood')) process.stdout.write('x'.repeat(4 * 1024 * 1024));
console.log('Updated skills.load.extraDirs. No gateway restart needed.');
`;

// `openclaw config get <key> --json` for the stand-in's other settings (session.dmScope,
// bindings): config-values/<key>.json beside the state folder, absent: not
// set; a file named config-get-fail makes OpenClaw answer nothing it can read.
const CONFIG_GET_SHIM = `import fs from 'node:fs';
const [root, , , key] = process.argv.slice(2);
if (fs.existsSync(root + '/config-get-fail')) { console.error('gateway is restarting (test)'); process.exit(1); }
const file = root + '/config-values/' + key + '.json';
if (!fs.existsSync(file)) { console.log(JSON.stringify({ ok: false, error: { type: 'cli_error', message: 'Config path is valid but unset: ' + key + '. The runtime default applies.' } })); process.exit(1); }
console.log(fs.readFileSync(file, 'utf8')); process.exit(0);
`;

// `openclaw skills list|info --json [--agent <id>]` for the stand-in. With
// listing on it looks where OpenClaw would, highest first: the agent's
// workspace skills/, the managed <state>/skills, bundled.json beside the state
// folder, then each folder in skills.load.extraDirs. With listing off it lists
// nothing.
const SKILLS_SHIM = `import fs from 'node:fs';
import path from 'node:path';
const [root, state, listing, , verb, ...rest] = process.argv.slice(2);
const i = rest.indexOf('--agent');
const agent = i >= 0 ? rest[i + 1] : null;
const roots = [];
if (agent) roots.push([path.join(root, 'ws-' + agent, 'skills'), 'openclaw-workspace']);
roots.push([path.join(state, 'skills'), 'openclaw-managed']);
const extra = fs.existsSync(root + '/extra-dirs.json') ? JSON.parse(fs.readFileSync(root + '/extra-dirs.json', 'utf8')) : [];
const found = new Map();
if (listing === 'on') {
  for (const [dir, source] of roots) for (const n of fs.existsSync(dir) ? fs.readdirSync(dir) : []) if (!found.has(n) && fs.existsSync(path.join(dir, n, 'SKILL.md'))) found.set(n, { name: n, source, baseDir: path.join(dir, n) });
  for (const n of fs.existsSync(root + '/bundled.json') ? JSON.parse(fs.readFileSync(root + '/bundled.json', 'utf8')) : []) if (!found.has(n)) found.set(n, { name: n, source: 'openclaw-bundled', baseDir: path.join(root, 'bundled', n) });
  for (const d of extra) for (const n of fs.existsSync(d) ? fs.readdirSync(d) : []) if (!found.has(n) && fs.existsSync(path.join(d, n, 'SKILL.md'))) found.set(n, { name: n, source: 'openclaw-extra', baseDir: path.join(d, n) });
  for (const row of fs.existsSync(root + '/extra-skills.json') ? JSON.parse(fs.readFileSync(root + '/extra-skills.json', 'utf8')) : []) if (!found.has(row.name)) found.set(row.name, row);
}
if (fs.existsSync(root + '/list-fail')) { console.error('gateway unreachable (test)'); process.exit(1); }
if (verb === 'list') { console.log(JSON.stringify({ skills: [...found.values()].map(({ name, source }) => ({ name, source })) })); process.exit(0); }
const s = found.get(rest[0]);
if (!s) { console.error('Skill not found'); process.exit(1); }
console.log(JSON.stringify({ ...s, filePath: path.join(s.baseDir, 'SKILL.md') }));
`;

// `openclaw agents list --json` for the stand-in: the agents agents.json
// configures, else OpenClaw's own default agent, main.
const AGENTS_SHIM = `import fs from 'node:fs';
const roster = process.argv[2].replace(/agents\\.json$/, 'agents-roster.json');
if (fs.existsSync(roster)) { console.log(fs.readFileSync(roster, 'utf8')); process.exit(0); }
let doc = null;
try { doc = JSON.parse(fs.readFileSync(process.argv[2], 'utf8')); } catch { console.error('gateway is restarting'); process.exit(1); }
const ids = Array.isArray(doc?.list) ? doc.list.map((a) => a.id) : Object.keys(doc?.entries ?? {});
console.log(JSON.stringify((ids.length ? ids : ['main']).map((id, i) => ({ id, isDefault: !ids.length || i === 0 }))));
`;

// A host whose levels.json has not verified delivery on OpenClaw, as before
// the real-gateway run.
function unverified(h) {
  const file = path.join(h.src, 'levels.json');
  const levels = readJson(file);
  levels.delivery_verified.openclaw = false;
  fs.writeFileSync(file, JSON.stringify(levels, null, 2));
  return h;
}

// Stand-ins for openclaw and gbrain that answer --version and record every
// command they are asked to run, so a test can show what never ran. A
// gateway-status.json beside the state folder is the running gateway's
// skills.status answer; without it no gateway answers. An oc-version file
// there is what openclaw --version prints instead of 2026.11.4.
function host(label, { gbrain = true, plugin = null, bunShim = false, extraDirs, gbrainVersion = FLOOR, listing = false, floor = null } = {}) {
  const root = testDir('openclaw-' + label);
  const state = path.join(root, 'oc-state');
  fs.mkdirSync(path.join(state, 'skills', 'fixture-recall-first'), { recursive: true });
  fs.writeFileSync(path.join(state, 'skills', 'fixture-recall-first', 'SKILL.md'), '---\nname: fixture-recall-first\ndescription: The host\'s own copy.\n---\nHost body.\n');
  const agents = { ownership: 'explicit', entries: { scout: { workspace: path.join(root, 'ws-scout') }, ledger: { workspace: path.join(root, 'ws-ledger'), skills: ['ledger-close'] } } };
  fs.writeFileSync(path.join(state, 'openclaw.json'), JSON.stringify({ agents }, null, 2));
  for (const ws of ['ws-scout', 'ws-ledger']) fs.mkdirSync(path.join(root, ws, 'skills'), { recursive: true });
  fs.writeFileSync(path.join(root, 'agents.json'), JSON.stringify(agents));
  if (plugin !== null) {
    fs.mkdirSync(path.join(state, 'gbrain', 'gbrain-skill-resolver'), { recursive: true });
    fs.writeFileSync(path.join(state, 'gbrain', 'gbrain-skill-resolver', 'index.js'), plugin);
  }
  const logs = { openclaw: path.join(root, 'openclaw.log'), gbrain: path.join(root, 'gbrain.log'), bun: path.join(root, 'bun.log') };
  fs.writeFileSync(path.join(root, 'config-shim.mjs'), CONFIG_SHIM);
  fs.writeFileSync(path.join(root, 'skills-shim.mjs'), SKILLS_SHIM);
  fs.writeFileSync(path.join(root, 'agents-shim.mjs'), AGENTS_SHIM);
  fs.writeFileSync(path.join(root, 'config-get-shim.mjs'), CONFIG_GET_SHIM);
  if (extraDirs !== undefined) fs.writeFileSync(path.join(root, 'extra-dirs.json'), JSON.stringify(extraDirs));
  const scripts = {
    openclaw: 'echo "$*" >> ' + JSON.stringify(logs.openclaw) + '\n[ "$1" = --version ] && { cat ' + JSON.stringify(path.join(root, 'oc-version')) + ' 2>/dev/null || echo "OpenClaw 2026.11.4 (test)"; exit 0; }\ncase "$1 $3" in "config skills.load.extraDirs") exec ' + JSON.stringify(process.execPath) + ' ' + JSON.stringify(path.join(root, 'config-shim.mjs')) + ' ' + JSON.stringify(root) + ' "$@";; esac\n[ "$1" = skills ] && exec ' + JSON.stringify(process.execPath) + ' ' + JSON.stringify(path.join(root, 'skills-shim.mjs')) + ' ' + JSON.stringify(root) + ' ' + JSON.stringify(state) + ' ' + (listing ? 'on' : 'off') + ' "$@"\n[ "$1 $2 $3" = "config get agents" ] && cat ' + JSON.stringify(path.join(root, 'agents.json')) + '\n[ "$1 $2" = "config get" ] && [ "$3" != agents ] && exec ' + JSON.stringify(process.execPath) + ' ' + JSON.stringify(path.join(root, 'config-get-shim.mjs')) + ' ' + JSON.stringify(root) + ' "$@"\n[ "$1 $2" = "agents list" ] && exec ' + JSON.stringify(process.execPath) + ' ' + JSON.stringify(path.join(root, 'agents-shim.mjs')) + ' ' + JSON.stringify(path.join(root, 'agents.json')) + '\n[ "$1 $2" = "gateway call" ] && { [ -e ' + JSON.stringify(path.join(root, 'gateway-status.json')) + ' ] && cat ' + JSON.stringify(path.join(root, 'gateway-status.json')) + ' && exit 0; echo "gateway not reachable (test)" >&2; exit 1; }\nexit 0',
  };
  if (bunShim) scripts.bun = 'echo "$*" >> ' + JSON.stringify(logs.bun) + '\nexit 1';
  if (gbrain) scripts.gbrain = 'echo "$*" >> ' + JSON.stringify(logs.gbrain) + '\n[ "$1" = --version ] && echo "gbrain ' + gbrainVersion + '"\n[ "$1" = config ] && [ "$2" = get ] && exit 1\n[ "$1" = setup ] && [ -e ' + JSON.stringify(path.join(root, 'index-fail')) + ' ] && { echo "index build failed (test)" >&2; exit 1; }\nexit 0';
  const bunOnly = path.join(root, 'bun-only');
  fs.mkdirSync(bunOnly);
  fs.symlinkSync(process.execPath, path.join(bunOnly, 'bun'));
  const env = makeEnv(root, { PATH: shimBin(root, scripts) + ':' + bunOnly + ':/usr/bin:/bin', OPENCLAW_STATE_DIR: state, GSKILLS_HOME: path.join(root, 'gskills-home'), GSKILLS_ALLOW_GBRAIN_BELOW_FLOOR: '' });
  const ran = (name) => (fs.existsSync(logs[name]) ? fs.readFileSync(logs[name], 'utf8').trim().split('\n') : []);
  const extra = () => (fs.existsSync(path.join(root, 'extra-dirs.json')) ? readJson(path.join(root, 'extra-dirs.json')) : undefined);
  const src = makeSource(root, 'skills-v1');
  if (floor) {
    const manifest = readJson(path.join(src, 'gskills.json'));
    manifest.requires.gbrain = { ...manifest.requires.gbrain, version: floor, tag: 'v' + floor };
    fs.writeFileSync(path.join(src, 'gskills.json'), JSON.stringify(manifest, null, 2) + '\n');
  }
  return { root, state, env, bunOnly, src, ran, extra };
}

const pluginWithHome = (home) => 'import fs from "node:fs";\nconst HOME = ' + JSON.stringify(home) + ';\nconst STATE_PATH = ' + JSON.stringify(home + '/openclaw-skill-resolver.json') + ';\nexport default {};\n';

describe('--harness openclaw', () => {
  test('copies the sets into $GSKILLS_HOME at level 0, and never creates a brain or turns the resolver on', () => {
    const h = host('basic');
    const before = snapshot(h.state);
    const r = install(h.src, ['--harness', 'openclaw', '--yes'], h.env);
    expect(r.status).toBe(0);
    const st = readJson(path.join(h.env.GSKILLS_HOME, 'state.json'));
    expect(st.level).toBe(0);
    expect(Object.keys(st.harnesses)).toEqual(['openclaw']);
    expect(st.harnesses.openclaw.state_dir).toBe(h.state);
    expect(fs.existsSync(path.join(h.env.GSKILLS_HOME, 'skills', 'fixture-recall-first', 'SKILL.md'))).toBe(true);
    expect(snapshot(h.state)).toEqual(before);
    expect(h.ran('gbrain').filter((l) => /^init\b/.test(l) || l.includes('--skill-loading') || /^(config|skills|setup)\b/.test(l))).toEqual([]);
    const skills = path.join(h.env.GSKILLS_HOME, 'skills');
    // gskills asks each question once before it changes OpenClaw's config and once after, some at the same time.
    const asks = ['agents list --json', 'config get agents --json', 'config get skills.load.extraDirs --json', 'skills list --json --agent ledger', 'skills list --json --agent scout'];
    const ran = h.ran('openclaw');
    const set = ran.indexOf('config set skills.load.extraDirs ' + JSON.stringify([skills]) + ' --strict-json --expect-current-absent');
    expect(ran.slice(0, set).sort()).toEqual(['--version', ...asks]);
    expect(ran.slice(set + 1).sort()).toEqual(asks);
    expect(h.extra()).toEqual([skills]);
    expect(fs.existsSync(h.env.GBRAIN_HOME)).toBe(false);
    expect(r.stdout).toContain('Set GSKILLS_HOME=' + h.env.GSKILLS_HOME + ' in the OpenClaw gateway\'s environment');
    const journal = readJson(path.join(h.env.GSKILLS_HOME, 'install-journal.json'));
    expect(journal.touched.map((t) => t.path).filter((p) => p.startsWith(h.env.GBRAIN_HOME) || p.startsWith(h.state))).toEqual([]);
    expect(journal.steps).not.toContain('session-budget');
  });

  test('a level above 0 is refused before anything is written, on install and afterwards', () => {
    const h = unverified(host('level'));
    const r = install(h.src, ['--harness', 'openclaw', '--level', '2', '--json'], h.env);
    expect(r.status).toBe(2);
    expect(jsonError(r).code).toBe('GSKILLS_LEVEL_INVALID');
    expect(jsonError(r).side_effects).toBe('none');
    expect(fs.existsSync(h.env.GSKILLS_HOME)).toBe(false);
    expect(install(h.src, ['--harness', 'openclaw'], h.env).status).toBe(0);
    const lvl = gskills(['level', '1', '--json'], h.env);
    expect(jsonError(lvl).code).toBe('GSKILLS_LEVEL_INVALID');
    expect(readJson(path.join(h.env.GSKILLS_HOME, 'state.json')).level).toBe(0);
    expect(h.ran('gbrain').filter((l) => /^skills pin/.test(l))).toEqual([]);
  });

  test('refuses when the resolver plugin reads a different GBrain home, changing nothing', () => {
    const h = host('mismatch', { plugin: pluginWithHome('/srv/other-volume/.gbrain') });
    const before = snapshot(h.state);
    const r = install(h.src, ['--harness', 'openclaw', '--yes', '--json'], h.env);
    const e = jsonError(r);
    expect(r.status).toBe(1);
    expect(e.code).toBe('GSKILLS_GBRAIN_HOME_MISMATCH');
    expect(e.fix).toContain('GBRAIN_HOME=/srv/other-volume');
    expect(e.side_effects).toBe('none');
    expect(e.docs).toEndWith('#gskills_gbrain_home_mismatch');
    expect(fs.existsSync(h.env.GSKILLS_HOME)).toBe(false);
    expect(snapshot(h.state)).toEqual(before);
    expect(h.ran('gbrain')).toEqual([]);
  });

  test('refuses when the resolver plugin\'s GBrain home cannot be read', () => {
    for (const plugin of ['export default {};\n', 'const HOME = process.env.X;\n', 'const HOME = "/a/.gbrain";\nconst HOME = "/b/.gbrain";\n', 'const HOME = "relative/.gbrain";\n']) {
      const h = host('unreadable', { plugin });
      const e = jsonError(install(h.src, ['--harness', 'openclaw', '--yes', '--json'], h.env));
      expect(e.code).toBe('GSKILLS_GBRAIN_HOME_MISMATCH');
      expect(e.message).toContain('cannot read');
      expect(fs.existsSync(h.env.GSKILLS_HOME)).toBe(false);
    }
  });

  test('installs when the resolver plugin reads the same GBrain home', () => {
    const root = testDir('openclaw-home-parse');
    expect(resolverHome(root)).toBeNull();
    const h = host('match', { plugin: pluginWithHome('placeholder'), gbrainVersion: atLeastFloor(RESOLVER_GBRAIN) });
    fs.writeFileSync(path.join(h.state, 'gbrain', 'gbrain-skill-resolver', 'index.js'), pluginWithHome(path.join(h.env.GBRAIN_HOME, '.gbrain')));
    expect(resolverHome(h.state).home).toBe(path.join(h.env.GBRAIN_HOME, '.gbrain'));
    const r = install(h.src, ['--harness', 'openclaw', '--yes'], h.env);
    expect(r.status).toBe(0);
    expect(r.stdout).not.toContain('resolver is not installed');
    expect(h.ran('gbrain').filter((l) => /^init\b/.test(l) || l.includes('--skill-loading'))).toEqual([]);
  });

  test('no openclaw, or no state folder, is GSKILLS_OPENCLAW_NOT_FOUND', () => {
    const h = host('missing');
    const bare = { ...h.env, PATH: h.bunOnly + ':/usr/bin:/bin' };
    const e = jsonError(install(h.src, ['--harness', 'openclaw', '--json'], bare));
    expect(e.code).toBe('GSKILLS_OPENCLAW_NOT_FOUND');
    expect(e.docs).toEndWith('#gskills_openclaw_not_found');
    const e2 = jsonError(install(h.src, ['--harness', 'openclaw', '--json'], { ...h.env, OPENCLAW_STATE_DIR: path.join(h.root, 'nowhere') }));
    expect(e2.code).toBe('GSKILLS_OPENCLAW_NOT_FOUND');
    expect(e2.context.state_dir).toBe(path.join(h.root, 'nowhere'));
    expect(fs.existsSync(h.env.GSKILLS_HOME)).toBe(false);
  });

  test('never installs GBrain, even with --yes', () => {
    const h = host('no-gbrain', { gbrain: false, bunShim: true });
    const e = jsonError(install(h.src, ['--harness', 'openclaw', '--yes', '--json'], h.env));
    expect(e.code).toBe('GSKILLS_GBRAIN_MISSING');
    expect(e.fix).not.toContain('gbrain init');
    expect(h.ran('bun')).toEqual([]);
  });

  test('installs on its own, into a gskills home of its own', () => {
    const h = host('mixed');
    expect(jsonError(install(h.src, ['--harness', 'openclaw,codex', '--json'], h.env)).code).toBe('GSKILLS_USAGE');
    fs.mkdirSync(h.env.GSKILLS_HOME, { recursive: true });
    fs.writeFileSync(path.join(h.env.GSKILLS_HOME, 'state.json'), JSON.stringify({ schema_version: 1, level: 2, skills: {}, harnesses: { 'claude-code': { version: '2.1.0' } } }));
    const e = jsonError(install(h.src, ['--harness', 'openclaw', '--json'], h.env));
    expect(e.code).toBe('GSKILLS_USAGE');
    expect(e.fix).toContain('GSKILLS_HOME=');
  });

  test('gskills status works with only OpenClaw installed, and a rerun with no --harness stays on OpenClaw', () => {
    const h = host('status');
    expect(install(h.src, ['--harness', 'openclaw'], h.env).status).toBe(0);
    const s = gskills(['status', '--json'], h.env);
    expect(s.status).toBe(0);
    const out = JSON.parse(s.stdout);
    expect(out.level).toBe(0);
    expect(out.home).toBe(h.env.GSKILLS_HOME);
    expect(out.harnesses).toEqual({ openclaw: { hooks: 'none', state_dir: h.state, resolver_index: { resolver: 'not installed' }, rule: null, agents: {}, left_out: [], pinned: 0, session_start: 0, delivery_verified: true, no_longer_qualify: [], guard: expect.objectContaining({ state: 'off', reason: 'level 0 has no reminder and no lock' }) } });
    const text = gskills(['status'], h.env);
    expect(text.stdout).toContain('openclaw: skills in ' + path.join(h.env.GSKILLS_HOME, 'skills'));
    expect(text.stdout).not.toContain('Warning');
    const again = install(h.src, [], h.env);
    expect(again.status).toBe(0);
    expect(again.stdout).toContain('for openclaw');
  });

  test('uninstall on an OpenClaw-only install removes only gskills\' own files', () => {
    const h = host('uninstall');
    const before = snapshot(h.state);
    expect(install(h.src, ['--harness', 'openclaw'], h.env).status).toBe(0);
    fs.mkdirSync(path.join(h.env.HOME, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(h.env.HOME, '.claude', 'settings.json'), JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'echo theirs', _gskills: 'gskills-hooks-v1' }] }] } }));
    const claudeBefore = fs.readFileSync(path.join(h.env.HOME, '.claude', 'settings.json'), 'utf8');
    const u = gskills(['uninstall', '--yes'], h.env);
    expect(u.status).toBe(0);
    expect(snapshot(h.state)).toEqual(before);
    expect(fs.readFileSync(path.join(h.env.HOME, '.claude', 'settings.json'), 'utf8')).toBe(claudeBefore);
    expect(h.ran('gbrain').filter((l) => /^(setup|config|skills|init)\b/.test(l))).toEqual([]);
    expect(fs.existsSync(path.join(h.env.GSKILLS_HOME, 'skills'))).toBe(false);
    expect(fs.existsSync(path.join(h.env.HOME, '.bun', 'bin', 'gskills'))).toBe(false);
  });


  test('a gskills home that is, holds or sits inside an OpenClaw folder is refused before anything is written, links followed', () => {
    const h = host('overlap');
    const owned = () => ['oc-state', 'ws-scout', 'ws-ledger'].map((d) => snapshot(path.join(h.root, d)));
    const before = owned();
    const link = path.join(h.root, 'innocent-looking');
    fs.symlinkSync(path.join(h.root, 'ws-scout'), link);
    const cases = [[h.state, 'is OpenClaw\'s state folder'], [path.join(h.state, 'gskills'), 'is inside OpenClaw\'s state folder'], [path.join(link, 'gskills'), 'is inside agent scout\'s workspace'], [h.root, 'holds OpenClaw\'s state folder'], [path.join(h.root, 'ws-ledger', 'skills', '..', 'g'), 'is inside agent ledger\'s workspace']];
    for (const [home, how] of cases) {
      const e = jsonError(install(h.src, ['--harness', 'openclaw', '--yes', '--json'], { ...h.env, GSKILLS_HOME: home }));
      expect(e.code).toBe('GSKILLS_USAGE');
      expect(e.message).toContain(how);
      expect(e.side_effects).toBe('none');
    }
    expect(owned()).toEqual(before);
    expect(fs.existsSync(path.join(link, 'gskills'))).toBe(false);
  });

  test('uninstall refuses a gskills home that ended up inside OpenClaw\'s state folder, keeping the host\'s skills', () => {
    const h = host('uninstall-overlap');
    expect(install(h.src, ['--harness', 'openclaw'], h.env).status).toBe(0);
    fs.cpSync(h.env.GSKILLS_HOME, h.state, { recursive: true, force: false, errorOnExist: false });
    const cli = path.join(h.env.GSKILLS_HOME, 'app', 'lib', 'install', 'cli.mjs');
    const r = run(process.execPath, [cli, 'uninstall', '--yes', '--json'], { ...h.env, GSKILLS_HOME: h.state });
    expect(jsonError(r).code).toBe('GSKILLS_USAGE');
    expect(jsonError(r).message).toContain('is OpenClaw\'s state folder');
    expect(fs.readFileSync(path.join(h.state, 'skills', 'fixture-recall-first', 'SKILL.md'), 'utf8')).toContain('Host body.');
    expect(fs.existsSync(path.join(h.state, 'install.lock'))).toBe(false);
  });

  test('a rerun whose OpenClaw settings point at another state folder is refused, naming both', () => {
    const h = host('other-state');
    expect(install(h.src, ['--harness', 'openclaw'], h.env).status).toBe(0);
    const other = path.join(h.root, 'oc-state-2');
    fs.mkdirSync(other);
    const e = jsonError(install(h.src, ['--harness', 'openclaw', '--json'], { ...h.env, OPENCLAW_STATE_DIR: other }));
    expect(e.code).toBe('GSKILLS_USAGE');
    expect(e.message).toContain(h.state + ' (recorded when it was installed)');
    expect(e.message).toContain('point at the state folder ' + other);
    expect(readJson(path.join(h.env.GSKILLS_HOME, 'state.json')).harnesses.openclaw.state_dir).toBe(h.state);
  });

  test('the mismatch fix quotes the GBrain home for the shell', () => {
    const h = host('quote', { plugin: pluginWithHome("/srv/vol one/it's/.gbrain") });
    const e = jsonError(install(h.src, ['--harness', 'openclaw', '--json'], h.env));
    expect(e.fix).toStartWith("GBRAIN_HOME='/srv/vol one/it'\\''s' install.mjs");
  });

  test('the gskills command of another gskills home is left in place, and each home keeps its own', () => {
    const h = host('two-homes');
    const wrapper = path.join(h.env.HOME, '.bun', 'bin', 'gskills');
    const theirs = '#!/bin/sh\nexec bun ' + path.join(h.env.HOME, '.gskills', 'app', 'lib', 'install', 'cli.mjs') + ' "$@"\n';
    fs.mkdirSync(path.dirname(wrapper), { recursive: true });
    fs.writeFileSync(wrapper, theirs, { mode: 0o755 });
    const r = install(h.src, ['--harness', 'openclaw'], h.env);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('Leaving the gskills command at ' + wrapper + ' alone');
    expect(fs.readFileSync(wrapper, 'utf8')).toBe(theirs);
    const cli = path.join(h.env.GSKILLS_HOME, 'app', 'lib', 'install', 'cli.mjs');
    const s = run(process.execPath, [cli, 'status', '--json'], h.env);
    expect(JSON.parse(s.stdout).home).toBe(h.env.GSKILLS_HOME);
    expect(run(process.execPath, [cli, 'uninstall', '--yes'], h.env).status).toBe(0);
    expect(fs.readFileSync(wrapper, 'utf8')).toBe(theirs);
  });

  test('the gskills command an OpenClaw install writes keeps its own home', () => {
    const h = host('own-home');
    expect(install(h.src, ['--harness', 'openclaw'], h.env).status).toBe(0);
    const { GSKILLS_HOME: _h, ...plain } = h.env;
    const s = gskills(['status', '--json'], plain);
    expect(s.status).toBe(0);
    expect(JSON.parse(s.stdout).home).toBe(h.env.GSKILLS_HOME);
    expect(JSON.parse(s.stdout).harnesses.openclaw.state_dir).toBe(h.state);
  });

  test('uninstall asks OpenClaw where the agents work now, and refuses when one moved into the gskills home', () => {
    const h = host('uninstall-live');
    expect(install(h.src, ['--harness', 'openclaw'], h.env).status).toBe(0);
    const moved = path.join(h.env.GSKILLS_HOME, 'scout-work');
    fs.mkdirSync(path.join(moved, 'skills', 'scout-trailmap'), { recursive: true });
    fs.writeFileSync(path.join(moved, 'skills', 'scout-trailmap', 'SKILL.md'), 'Host skill.\n');
    const agents = readJson(path.join(h.root, 'agents.json'));
    agents.entries.scout.workspace = moved;
    fs.writeFileSync(path.join(h.root, 'agents.json'), JSON.stringify(agents));
    const e = jsonError(gskills(['uninstall', '--yes', '--json'], h.env));
    expect(e.code).toBe('GSKILLS_USAGE');
    expect(e.message).toContain('holds agent scout\'s workspace');
    expect(fs.readFileSync(path.join(moved, 'skills', 'scout-trailmap', 'SKILL.md'), 'utf8')).toBe('Host skill.\n');
    expect(fs.existsSync(path.join(h.env.GSKILLS_HOME, 'state.json'))).toBe(true);
  });

  test('uninstall refuses when OpenClaw cannot say where the agents work, and removes nothing', () => {
    const h = host('uninstall-blind');
    expect(install(h.src, ['--harness', 'openclaw'], h.env).status).toBe(0);
    fs.writeFileSync(path.join(h.root, 'agents.json'), 'gateway is restarting');
    const e = jsonError(gskills(['uninstall', '--yes', '--json'], h.env));
    expect(e.code).toBe('GSKILLS_OPENCLAW_NOT_FOUND');
    expect(e.fix).toContain(path.join(h.env.GSKILLS_HOME, 'app', 'lib', 'install', 'cli.mjs') + ' uninstall again');
    expect(fs.existsSync(path.join(h.env.GSKILLS_HOME, 'skills', 'fixture-recall-first'))).toBe(true);
  });

  test('a bare --resume of an interrupted first install checks the agents\' workspaces too', () => {
    const h = host('resume-guard');
    const killed = run(process.execPath, ['--preload', path.join(import.meta.dir, 'interrupt.mjs'), path.join(h.src, 'install.mjs'), '--harness', 'openclaw', '--yes'], { ...h.env, GSKILLS_TEST_INTERRUPT_STEP: 'skills', GSKILLS_TEST_INTERRUPT_AT: 'touch' });
    expect(killed.status).not.toBe(0);
    expect(fs.existsSync(path.join(h.env.GSKILLS_HOME, 'state.json'))).toBe(false);
    const agents = readJson(path.join(h.root, 'agents.json'));
    agents.entries.scout.workspace = path.join(h.env.GSKILLS_HOME, 'skills');
    fs.writeFileSync(path.join(h.root, 'agents.json'), JSON.stringify(agents));
    const e = jsonError(install(h.src, ['--resume', '--yes', '--json'], h.env));
    expect(e.code).toBe('GSKILLS_USAGE');
    expect(e.message).toContain('agent scout\'s workspace');
  });

  test('the gskills command is not written inside an OpenClaw folder', () => {
    const h = host('bin-inside');
    const bunInstall = path.join(h.root, 'ws-ledger', 'tools');
    const e = jsonError(install(h.src, ['--harness', 'openclaw', '--json'], { ...h.env, BUN_INSTALL: bunInstall }));
    expect(e.code).toBe('GSKILLS_USAGE');
    expect(e.message).toContain('The gskills command would be written to ' + path.join(bunInstall, 'bin', 'gskills') + ', which is inside agent ledger\'s workspace');
    expect(fs.existsSync(path.join(bunInstall, 'bin'))).toBe(false);
    expect(fs.existsSync(h.env.GSKILLS_HOME)).toBe(false);
  });

  test('a rollback works when OpenClaw cannot answer, but --force needs its answer', () => {
    const h = host('rollback-blind');
    expect(install(h.src, ['--harness', 'openclaw'], h.env).status).toBe(0);
    fs.writeFileSync(path.join(h.root, 'agents.json'), 'gateway is restarting');
    const forced = jsonError(install(h.src, ['--rollback', '--force', '--json'], h.env));
    expect(forced.code).toBe('GSKILLS_OPENCLAW_NOT_FOUND');
    const r = install(h.src, ['--rollback'], h.env);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('this rollback checks the folders recorded at install and the workspaces ' + path.join(h.state, 'openclaw.json') + ' names (read, not changed) instead');
    expect(fs.existsSync(path.join(h.env.GSKILLS_HOME, 'skills', 'fixture-recall-first'))).toBe(false);
    expect(fs.readFileSync(path.join(h.state, 'skills', 'fixture-recall-first', 'SKILL.md'), 'utf8')).toContain('Host body.');
  });

  test('a blind rollback reads the agents\' workspaces from OpenClaw\'s config file, and refuses one it cannot read as JSON', () => {
    const h = host('rollback-blind-config');
    expect(install(h.src, ['--harness', 'openclaw'], h.env).status).toBe(0);
    const skills = path.join(h.env.GSKILLS_HOME, 'skills');
    const cfg = path.join(h.state, 'openclaw.json');
    const doc = readJson(cfg);
    doc.agents.entries.ledger.workspace = skills;
    fs.writeFileSync(cfg, JSON.stringify(doc));
    fs.writeFileSync(path.join(h.root, 'agents.json'), 'gateway is restarting');
    const before = snapshot(skills);
    const e = jsonError(install(h.src, ['--rollback', '--json'], h.env));
    expect(e.code).toBe('GSKILLS_USAGE');
    expect(e.message).toContain('agent ledger\'s workspace');
    expect(snapshot(skills)).toEqual(before);
    fs.writeFileSync(cfg, '// hand-edited\n' + JSON.stringify({ agents: {} }));
    expect(jsonError(install(h.src, ['--rollback', '--json'], h.env)).code).toBe('GSKILLS_OPENCLAW_NOT_FOUND');
    expect(snapshot(skills)).toEqual(before);
  });

  test('every gskills command for another home runs that home\'s own copy, and its fix lines name that home', () => {
    const a = host('handoff-all-a');
    const b = host('handoff-all-b');
    expect(install(a.src, ['--harness', 'openclaw'], a.env).status).toBe(0);
    expect(install(b.src, ['--harness', 'openclaw'], b.env).status).toBe(0);
    const ownCli = path.join(b.env.GSKILLS_HOME, 'app', 'lib', 'install', 'cli.mjs');
    const real = fs.readFileSync(ownCli, 'utf8');
    fs.writeFileSync(ownCli, 'console.log(\"home b ran: \" + process.argv.slice(2).join(\" \"));\n');
    for (const cmd of [['rollback'], ['uninstall', '--yes'], ['status'], ['level', '0']]) {
      const r = run(process.execPath, [path.join(a.env.GSKILLS_HOME, 'app', 'lib', 'install', 'cli.mjs'), ...cmd], b.env);
      expect(r.stdout).toContain('home b ran: ' + cmd.join(' '));
    }
    fs.writeFileSync(ownCli, real);
    const uninstall = jsonError(run(process.execPath, [ownCli, 'uninstall', '--json'], b.env));
    expect(uninstall.fix).toMatch(new RegExp('^GSKILLS_HOME=' + b.env.GSKILLS_HOME + ' \\S+ --no-env-file --config=/dev/null --tsconfig-override=/dev/null --env-file=/dev/null ' + path.join(b.env.GSKILLS_HOME, 'app', 'lib', 'install', 'cli.mjs') + ' uninstall --yes$'));
  });

  test('a set change through another home\'s command runs that home\'s own copy of gskills', () => {
    const a = host('handoff-a');
    const b = host('handoff-b');
    expect(install(a.src, ['--harness', 'openclaw'], a.env).status).toBe(0);
    expect(install(b.src, ['--harness', 'openclaw'], b.env).status).toBe(0);
    fs.writeFileSync(path.join(b.env.GSKILLS_HOME, 'app', 'lib', 'install', 'cli.mjs'), 'console.log("home b ran: " + process.argv.slice(2).join(" "));\n');
    const r = run(process.execPath, [path.join(a.env.GSKILLS_HOME, 'app', 'lib', 'install', 'cli.mjs'), 'add', 'fixture-extra'], b.env);
    expect(r.stdout).toContain('home b ran: add fixture-extra');
  });

  test('a home whose path ends like another home\'s path leaves that home\'s command alone', () => {
    const h = host('suffix');
    const mine = path.join(h.root, 'gs');
    const theirs = path.join(h.root, 'srv') + mine;
    const wrapper = path.join(h.env.HOME, '.bun', 'bin', 'gskills');
    const text = '#!/bin/sh\nexec bun ' + path.join(theirs, 'app', 'lib', 'install', 'cli.mjs') + ' "$@"\n';
    fs.mkdirSync(path.dirname(wrapper), { recursive: true });
    fs.writeFileSync(wrapper, text, { mode: 0o755 });
    const env = { ...h.env, GSKILLS_HOME: mine };
    const r = install(h.src, ['--harness', 'openclaw'], env);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('Leaving the gskills command at ' + wrapper + ' alone');
    expect(run(process.execPath, [path.join(mine, 'app', 'lib', 'install', 'cli.mjs'), 'uninstall', '--yes'], env).status).toBe(0);
    expect(fs.readFileSync(wrapper, 'utf8')).toBe(text);
  });

  test('a gskills command that cannot be read counts as another home\'s', () => {
    const h = host('unreadable-command');
    const wrapper = path.join(h.env.HOME, '.bun', 'bin', 'gskills');
    fs.mkdirSync(path.join(wrapper, 'not-a-file'), { recursive: true });
    const r = install(h.src, ['--harness', 'openclaw'], h.env);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('Leaving the gskills command at ' + wrapper + ' alone');
    expect(fs.existsSync(path.join(wrapper, 'not-a-file'))).toBe(true);
  });

  test('the workspace OpenClaw gives an agent with none of its own is guarded too', () => {
    const h = host('implicit-workspace');
    const dflt = path.join(h.root, 'default-work');
    const e = jsonError(install(h.src, ['--harness', 'openclaw', '--json'], { ...h.env, OPENCLAW_WORKSPACE_DIR: dflt, GSKILLS_HOME: path.join(dflt, 'gskills') }));
    expect(e.code).toBe('GSKILLS_USAGE');
    expect(e.message).toContain('is inside the default agent workspace (OPENCLAW_WORKSPACE_DIR)');
  });

  test('a link followed by .. is resolved the way the filesystem opens it', () => {
    const h = host('link-dotdot');
    fs.symlinkSync(path.join(h.root, 'ws-scout', 'skills'), path.join(h.root, 'into-scout'));
    const home = path.join(h.root, 'into-scout') + '/../gskills';
    const e = jsonError(install(h.src, ['--harness', 'openclaw', '--json'], { ...h.env, GSKILLS_HOME: home }));
    expect(e.code).toBe('GSKILLS_USAGE');
    expect(e.message).toContain('is inside agent scout\'s workspace');
    expect(fs.existsSync(path.join(h.root, 'ws-scout', 'gskills'))).toBe(false);
  });

  test('a rerun is refused when a link on the recorded state folder now leads elsewhere, naming both folders', () => {
    const h = host('state-link');
    const link = path.join(h.root, 'oc-link');
    fs.symlinkSync(h.state, link);
    const env = { ...h.env, OPENCLAW_STATE_DIR: link };
    expect(install(h.src, ['--harness', 'openclaw'], env).status).toBe(0);
    const other = path.join(h.root, 'oc-state-2');
    fs.cpSync(h.state, other, { recursive: true });
    fs.rmSync(link);
    fs.symlinkSync(other, link);
    const e = jsonError(install(h.src, ['--harness', 'openclaw', '--json'], env));
    expect(e.code).toBe('GSKILLS_USAGE');
    expect(e.message).toContain('which was the folder ' + h.state + ' when it was installed. That path now leads to ' + other);
  });

  test('a home whose name sits inside a workspace is refused even when a link and .. would lead out of it', () => {
    const h = host('dotdot-out');
    const out = path.join(h.root, 'elsewhere', 'deep');
    fs.mkdirSync(out, { recursive: true });
    fs.symlinkSync(out, path.join(h.root, 'ws-scout', 'out'));
    const e = jsonError(install(h.src, ['--harness', 'openclaw', '--json'], { ...h.env, GSKILLS_HOME: path.join(h.root, 'ws-scout') + '/out/..' }));
    expect(e.code).toBe('GSKILLS_USAGE');
    expect(fs.readdirSync(path.join(h.root, 'ws-scout')).sort()).toEqual(['out', 'skills']);
  });

  test('uninstall and rollback refuse when the shell points at another OpenClaw setup', () => {
    const h = host('other-setup');
    expect(install(h.src, ['--harness', 'openclaw'], h.env).status).toBe(0);
    const other = path.join(h.root, 'oc-state-2');
    fs.mkdirSync(other);
    const env = { ...h.env, OPENCLAW_STATE_DIR: other };
    for (const r of [gskills(['uninstall', '--yes', '--json'], env), gskills(['rollback', '--json'], env), install(h.src, ['--rollback', '--json'], env)]) {
      const e = jsonError(r);
      expect(e.code).toBe('GSKILLS_USAGE');
      expect(e.message).toContain(h.state + ' (recorded when it was installed)');
    }
    expect(fs.existsSync(path.join(h.env.GSKILLS_HOME, 'skills', 'fixture-recall-first'))).toBe(true);
  });

  test('a rollback of an interrupted first install checks the agents\' workspaces, and needs OpenClaw\'s answer', () => {
    const h = host('rollback-interrupted');
    const killed = run(process.execPath, ['--preload', path.join(import.meta.dir, 'interrupt.mjs'), path.join(h.src, 'install.mjs'), '--harness', 'openclaw', '--yes'], { ...h.env, GSKILLS_TEST_INTERRUPT_STEP: 'skills', GSKILLS_TEST_INTERRUPT_AT: 'touch' });
    expect(killed.status).not.toBe(0);
    const good = fs.readFileSync(path.join(h.root, 'agents.json'), 'utf8');
    fs.writeFileSync(path.join(h.root, 'agents.json'), 'gateway is restarting');
    expect(jsonError(install(h.src, ['--rollback', '--json'], h.env)).code).toBe('GSKILLS_OPENCLAW_NOT_FOUND');
    const agents = JSON.parse(good);
    agents.entries.scout.workspace = path.join(h.env.GSKILLS_HOME, 'skills');
    fs.writeFileSync(path.join(h.root, 'agents.json'), JSON.stringify(agents));
    const e = jsonError(install(h.src, ['--rollback', '--json'], h.env));
    expect(e.code).toBe('GSKILLS_USAGE');
    expect(e.message).toContain('agent scout\'s workspace');
  });

  test('a rollback refuses to touch a recorded path that is now inside an agent workspace', () => {
    const h = host('rollback-target');
    const bunInstall = path.join(h.root, 'tools');
    expect(install(h.src, ['--harness', 'openclaw'], { ...h.env, BUN_INSTALL: bunInstall }).status).toBe(0);
    const agents = readJson(path.join(h.root, 'agents.json'));
    agents.entries.ledger.workspace = path.join(bunInstall, 'bin');
    fs.writeFileSync(path.join(h.root, 'agents.json'), JSON.stringify(agents));
    const e = jsonError(install(h.src, ['--rollback', '--force', '--json'], h.env));
    expect(e.code).toBe('GSKILLS_USAGE');
    expect(e.message).toContain('This rollback would restore or remove ' + path.join(bunInstall, 'bin', 'gskills') + ', which is inside agent ledger\'s workspace');
    expect(fs.existsSync(path.join(bunInstall, 'bin', 'gskills'))).toBe(true);
  });

  test('a gskills command entry inside a workspace is refused even when it links outside', () => {
    const h = host('bin-link');
    const bunInstall = path.join(h.root, 'ws-ledger', 'tools');
    const outside = path.join(h.root, 'outside-gskills');
    fs.writeFileSync(outside, '#!/bin/sh\n');
    fs.mkdirSync(path.join(bunInstall, 'bin'), { recursive: true });
    fs.symlinkSync(outside, path.join(bunInstall, 'bin', 'gskills'));
    const e = jsonError(install(h.src, ['--harness', 'openclaw', '--json'], { ...h.env, BUN_INSTALL: bunInstall }));
    expect(e.code).toBe('GSKILLS_USAGE');
    expect(fs.lstatSync(path.join(bunInstall, 'bin', 'gskills')).isSymbolicLink()).toBe(true);
  });

  test('a set change through another home\'s command is refused when the chosen home has no copy of gskills', () => {
    const a = host('handoff-missing-a');
    const b = host('handoff-missing-b');
    expect(install(a.src, ['--harness', 'openclaw'], a.env).status).toBe(0);
    expect(install(b.src, ['--harness', 'openclaw'], b.env).status).toBe(0);
    fs.rmSync(path.join(b.env.GSKILLS_HOME, 'app'), { recursive: true });
    const before = fs.readFileSync(path.join(b.env.GSKILLS_HOME, 'state.json'), 'utf8');
    const e = jsonError(run(process.execPath, [path.join(a.env.GSKILLS_HOME, 'app', 'lib', 'install', 'cli.mjs'), 'add', 'fixture-extra', '--json'], b.env));
    expect(e.code).toBe('GSKILLS_NOT_INSTALLED');
    expect(fs.readFileSync(path.join(b.env.GSKILLS_HOME, 'state.json'), 'utf8')).toBe(before);
  });

  test('gskills rollback works when OpenClaw cannot answer, and uninstall says how to finish when it never will', () => {
    const h = host('cli-rollback-blind');
    expect(install(h.src, ['--harness', 'openclaw'], h.env).status).toBe(0);
    fs.writeFileSync(path.join(h.root, 'agents.json'), 'gateway is restarting');
    expect(jsonError(gskills(['uninstall', '--yes', '--json'], h.env)).fix).toContain('If OpenClaw is gone from this host for good');
    expect(jsonError(gskills(['rollback', '--force', '--json'], h.env)).code).toBe('GSKILLS_OPENCLAW_NOT_FOUND');
    const r = gskills(['rollback'], h.env);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('this rollback checks the folders recorded at install and the workspaces ' + path.join(h.state, 'openclaw.json') + ' names (read, not changed) instead');
  });

  test('uninstall leaves the gskills command alone once its folder is an agent workspace', () => {
    const h = host('uninstall-bin');
    const bunInstall = path.join(h.root, 'tools');
    const env = { ...h.env, BUN_INSTALL: bunInstall };
    expect(install(h.src, ['--harness', 'openclaw'], env).status).toBe(0);
    const agents = readJson(path.join(h.root, 'agents.json'));
    agents.entries.ledger.workspace = path.join(bunInstall, 'bin');
    fs.writeFileSync(path.join(h.root, 'agents.json'), JSON.stringify(agents));
    const e = jsonError(run(process.execPath, [path.join(h.env.GSKILLS_HOME, 'app', 'lib', 'install', 'cli.mjs'), 'uninstall', '--yes', '--json'], env));
    expect(e.code).toBe('GSKILLS_USAGE');
    expect(fs.existsSync(path.join(bunInstall, 'bin', 'gskills'))).toBe(true);
  });

  test('a forced rollback refuses to remove a recorded folder that now holds an agent workspace', () => {
    const h = host('rollback-holds');
    expect(install(h.src, ['--harness', 'openclaw'], h.env).status).toBe(0);
    const outside = path.join(h.root, 'elsewhere', 'marketplace');
    fs.mkdirSync(outside, { recursive: true });
    const jf = path.join(h.env.GSKILLS_HOME, 'install-journal.json');
    const j = readJson(jf);
    j.touched.push({ path: outside, existed: false, after: 'x' });
    fs.writeFileSync(jf, JSON.stringify(j));
    const agents = readJson(path.join(h.root, 'agents.json'));
    agents.entries.ledger.workspace = path.join(outside, 'ws');
    fs.mkdirSync(path.join(outside, 'ws', 'skills', 'ledger-close'), { recursive: true });
    fs.writeFileSync(path.join(h.root, 'agents.json'), JSON.stringify(agents));
    const e = jsonError(install(h.src, ['--rollback', '--force', '--json'], h.env));
    expect(e.code).toBe('GSKILLS_USAGE');
    expect(e.message).toContain('This rollback would restore or remove ' + outside + ' as a whole, and agent ledger\'s workspace');
    expect(fs.existsSync(path.join(outside, 'ws', 'skills', 'ledger-close'))).toBe(true);
  });

  test('a rollback that cannot ask OpenClaw still checks OPENCLAW_WORKSPACE_DIR', () => {
    const h = host('rollback-blind-default');
    expect(install(h.src, ['--harness', 'openclaw'], h.env).status).toBe(0);
    fs.writeFileSync(path.join(h.root, 'agents.json'), 'gateway is restarting');
    const env = { ...h.env, OPENCLAW_WORKSPACE_DIR: path.join(h.env.GSKILLS_HOME, 'skills') };
    const e = jsonError(install(h.src, ['--rollback', '--json'], env));
    expect(e.code).toBe('GSKILLS_USAGE');
    expect(e.message).toContain('OPENCLAW_WORKSPACE_DIR');
    expect(fs.existsSync(path.join(h.env.GSKILLS_HOME, 'skills', 'fixture-recall-first'))).toBe(true);
  });

  test('uninstall after a rolled-back first install asks OpenClaw for the workspaces, and changes nothing when it cannot', () => {
    const h = host('uninstall-rolled-back');
    expect(install(h.src, ['--harness', 'openclaw'], h.env).status).toBe(0);
    expect(install(h.src, ['--rollback'], h.env).status).toBe(0);
    expect(fs.existsSync(path.join(h.env.GSKILLS_HOME, 'state.json'))).toBe(false);
    const work = path.join(h.env.GSKILLS_HOME, 'scout-work');
    fs.mkdirSync(path.join(work, 'skills', 'scout-trailmap'), { recursive: true });
    const agents = readJson(path.join(h.root, 'agents.json'));
    agents.entries.scout.workspace = work;
    fs.writeFileSync(path.join(h.root, 'agents.json'), JSON.stringify(agents));
    const cli = [path.join(h.src, 'lib', 'install', 'cli.mjs'), 'uninstall', '--yes', '--json'];
    const e = jsonError(run(process.execPath, cli, h.env));
    expect(e.code).toBe('GSKILLS_USAGE');
    expect(e.message).toContain('agent scout\'s workspace');
    fs.writeFileSync(path.join(h.root, 'agents.json'), 'gateway is restarting');
    expect(jsonError(run(process.execPath, cli, h.env)).code).toBe('GSKILLS_OPENCLAW_NOT_FOUND');
    expect(fs.existsSync(path.join(work, 'skills', 'scout-trailmap'))).toBe(true);
  });

  test('uninstall and rollback refuse a shell that would have OpenClaw read another config file', () => {
    const h = host('config-path');
    const custom = path.join(h.root, 'gateway.json');
    fs.copyFileSync(path.join(h.state, 'openclaw.json'), custom);
    const env = { ...h.env, OPENCLAW_CONFIG_PATH: custom };
    expect(install(h.src, ['--harness', 'openclaw'], env).status).toBe(0);
    expect(readJson(path.join(h.env.GSKILLS_HOME, 'state.json')).harnesses.openclaw.config_path).toBe(custom);
    for (const r of [gskills(['uninstall', '--yes', '--json'], h.env), gskills(['rollback', '--json'], h.env), install(h.src, ['--rollback', '--json'], h.env)]) {
      const e = jsonError(r);
      expect(e.code).toBe('GSKILLS_USAGE');
      expect(e.message).toContain('config file is ' + custom);
      expect(e.fix).toContain('OPENCLAW_CONFIG_PATH=');
    }
    expect(fs.existsSync(path.join(h.env.GSKILLS_HOME, 'skills', 'fixture-recall-first'))).toBe(true);
  });

  test('uninstall of a home whose only install was a rolled-back OpenClaw one leaves Claude Code and Codex wiring alone', () => {
    const h = host('uninstall-rolled-back-wiring');
    expect(install(h.src, ['--harness', 'openclaw'], h.env).status).toBe(0);
    expect(install(h.src, ['--rollback'], h.env).status).toBe(0);
    fs.mkdirSync(path.join(h.env.HOME, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(h.env.HOME, '.claude', 'settings.json'), JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'echo other-home', _gskills: 'gskills-hooks-v1' }] }] } }));
    const before = fs.readFileSync(path.join(h.env.HOME, '.claude', 'settings.json'), 'utf8');
    const r = run(process.execPath, [path.join(h.src, 'lib', 'install', 'cli.mjs'), 'uninstall', '--yes'], h.env);
    expect(r.status).toBe(0);
    expect(fs.readFileSync(path.join(h.env.HOME, '.claude', 'settings.json'), 'utf8')).toBe(before);
  });

  test('the by-hand advice for a host without OpenClaw keeps edited skills and another home\'s command', () => {
    const h = host('uninstall-advice');
    expect(install(h.src, ['--harness', 'openclaw'], h.env).status).toBe(0);
    fs.writeFileSync(path.join(h.root, 'agents.json'), 'gateway is restarting');
    const e = jsonError(gskills(['uninstall', '--yes', '--json'], h.env));
    expect(e.fix).toContain('copy any skill you edited out of ' + path.join(h.env.GSKILLS_HOME, 'skills'));
    expect(e.fix).toContain('only if its exec line runs ' + path.join(h.env.GSKILLS_HOME, 'app', 'lib', 'install', 'cli.mjs'));
    expect(e.fix).not.toContain('then delete it and');
  });

  test('uninstall after a bare upgrade still checks the agents\' workspaces when state.json is lost', () => {
    const h = host('upgrade-lost-state');
    expect(install(h.src, ['--harness', 'openclaw'], h.env).status).toBe(0);
    expect(install(h.src, [], h.env).status).toBe(0);
    expect(readJson(path.join(h.env.GSKILLS_HOME, 'install-journal.json')).argv).toEqual([]);
    fs.rmSync(path.join(h.env.GSKILLS_HOME, 'state.json'));
    const work = path.join(h.env.GSKILLS_HOME, 'scout-work');
    fs.mkdirSync(path.join(work, 'skills', 'scout-trailmap'), { recursive: true });
    const agents = readJson(path.join(h.root, 'agents.json'));
    agents.entries.scout.workspace = work;
    fs.writeFileSync(path.join(h.root, 'agents.json'), JSON.stringify(agents));
    const e = jsonError(run(process.execPath, [path.join(h.src, 'lib', 'install', 'cli.mjs'), 'uninstall', '--yes', '--json'], h.env));
    expect(e.code).toBe('GSKILLS_USAGE');
    expect(e.message).toContain('agent scout\'s workspace');
    expect(fs.existsSync(path.join(work, 'skills', 'scout-trailmap'))).toBe(true);
  });

  test('a rollback refuses when another command replaced the journal while it was checking', async () => {
    const h = host('rollback-race');
    expect(install(h.src, ['--harness', 'openclaw'], h.env).status).toBe(0);
    const { rollback } = await import(path.join(h.src, 'lib', 'install', 'journal.mjs'));
    const { gskillsPaths } = await import(path.join(h.src, 'lib', 'install', 'util.mjs'));
    const e = (() => { try { rollback(gskillsPaths(h.env), { checked: 'an-older-install' }); } catch (x) { return x; } })();
    expect(e?.code).toBe('GSKILLS_USAGE');
    expect(fs.existsSync(path.join(h.env.GSKILLS_HOME, 'skills', 'fixture-recall-first'))).toBe(true);
  });

  test('a rollback restores only gskills\' own files', () => {
    const h = host('rollback');
    const before = snapshot(h.state);
    expect(install(h.src, ['--harness', 'openclaw'], h.env).status).toBe(0);
    const r = run(process.execPath, [path.join(h.src, 'install.mjs'), '--rollback'], h.env);
    expect(r.status).toBe(0);
    expect(fs.existsSync(path.join(h.env.GSKILLS_HOME, 'skills'))).toBe(false);
    expect(snapshot(h.state)).toEqual(before);
    expect(fs.existsSync(h.env.GBRAIN_HOME)).toBe(false);
  });
});

describe('registering the gskills folder with OpenClaw', () => {
  const skillsOf = (h) => path.join(h.env.GSKILLS_HOME, 'skills');
  const sets = (h) => h.ran('openclaw').filter((l) => /^config (set|unset) /.test(l));

  test('an install appends its folder to the end of skills.load.extraDirs, and journals the command that undoes it', () => {
    const h = host('register', { extraDirs: ['/opt/host-extra'] });
    const r = install(h.src, ['--harness', 'openclaw'], h.env);
    expect(r.status).toBe(0);
    expect(h.extra()).toEqual(['/opt/host-extra', skillsOf(h)]);
    expect(sets(h)).toEqual(['config set skills.load.extraDirs ' + JSON.stringify(['/opt/host-extra', skillsOf(h)]) + ' --strict-json --expect-current-json ' + JSON.stringify(['/opt/host-extra'])]);
    const j = readJson(path.join(h.env.GSKILLS_HOME, 'install-journal.json'));
    expect(j.openclaw_config.before).toEqual(['/opt/host-extra']);
    expect(j.openclaw_config.inverse).toContain('--expect-current-json');
    expect(r.stdout).toContain('A skill name any agent already has, in any of its folders, was left out, so that agent keeps the host\'s own copy.');
    expect(r.stdout).not.toContain('does not register');
  });

  test('a rerun, or a list that already names the folder through a link or ~, changes nothing', () => {
    const h = host('register-again');
    expect(install(h.src, ['--harness', 'openclaw'], h.env).status).toBe(0);
    expect(install(h.src, ['--harness', 'openclaw'], h.env).status).toBe(0);
    expect(sets(h).length).toBe(1);
    expect(h.extra()).toEqual([skillsOf(h)]);
    const g = host('register-tilde');
    fs.mkdirSync(g.env.GSKILLS_HOME, { recursive: true });
    fs.symlinkSync(g.env.GSKILLS_HOME, path.join(g.env.HOME, 'gs-link'));
    fs.writeFileSync(path.join(g.root, 'extra-dirs.json'), JSON.stringify(['~/gs-link/skills']));
    expect(install(g.src, ['--harness', 'openclaw'], g.env).status).toBe(0);
    expect(sets(g)).toEqual([]);
    expect(g.extra()).toEqual(['~/gs-link/skills']);
  });

  test('--config-plan prints the change as JSON and leaves OpenClaw\'s config alone', () => {
    const h = host('config-plan', { extraDirs: ['/opt/host-extra'] });
    const r = install(h.src, ['--harness', 'openclaw', '--config-plan'], h.env);
    expect(r.status).toBe(0);
    const plan = JSON.parse(r.stdout.split('\n').find((l) => l.startsWith('{')));
    expect(plan).toMatchObject({ setting: 'skills.load.extraDirs', before: ['/opt/host-extra'], after: ['/opt/host-extra', skillsOf(h)] });
    expect(plan.command).toStartWith('openclaw config set skills.load.extraDirs ');
    expect(r.stdout).toContain('OpenClaw does not load them until you run: ' + plan.command);
    expect(sets(h)).toEqual([]);
    expect(h.extra()).toEqual(['/opt/host-extra']);
    expect(jsonError(install(h.src, ['--harness', 'claude-code', '--config-plan', '--json'], { ...h.env, GSKILLS_HOME: path.join(h.root, 'claude-home'), PATH: h.env.PATH.replace(/^[^:]*:/, shimBin(testDir('cp-claude'), { claude: 'echo 2.1.0' }) + ':') })).code).toBe('GSKILLS_USAGE');
  });

  test('a failed config write is a partial install that --resume finishes', () => {
    const h = host('register-fail');
    fs.writeFileSync(path.join(h.root, 'config-fail'), '');
    const e = jsonError(install(h.src, ['--harness', 'openclaw', '--json'], h.env));
    expect(e.code).toBe('GSKILLS_OPENCLAW_CONFIG_WRITE_FAILED');
    expect(e.side_effects).toBe('partial');
    expect(e.fix).toBe('install.mjs --resume');
    expect(e.docs).toEndWith('#gskills_openclaw_config_write_failed');
    expect(fs.existsSync(path.join(skillsOf(h), 'fixture-recall-first'))).toBe(true);
    expect(h.extra()).toBeUndefined();
    fs.rmSync(path.join(h.root, 'config-fail'));
    expect(install(h.src, ['--resume'], h.env).status).toBe(0);
    expect(h.extra()).toEqual([skillsOf(h)]);
  });

  test('a list someone changes between the read and the write is never overwritten', () => {
    const h = host('register-race');
    fs.writeFileSync(path.join(h.root, 'config-race'), JSON.stringify(['/opt/added-meanwhile']));
    const e = jsonError(install(h.src, ['--harness', 'openclaw', '--json'], h.env));
    expect(e.code).toBe('GSKILLS_OPENCLAW_CONFIG_WRITE_FAILED');
    expect(h.extra()).toEqual(['/opt/added-meanwhile']);
    expect(install(h.src, ['--resume'], h.env).status).toBe(0);
    expect(h.extra()).toEqual(['/opt/added-meanwhile', skillsOf(h)]);
  });

  test('a rollback takes the folder out again with the same expectation check, leaving other entries or an empty list', () => {
    const a = host('unregister-absent');
    expect(install(a.src, ['--harness', 'openclaw'], a.env).status).toBe(0);
    expect(install(a.src, ['--rollback'], a.env).status).toBe(0);
    expect(a.extra()).toEqual([]);
    expect(sets(a).at(-1)).toBe('config set skills.load.extraDirs [] --strict-json --expect-current-json ' + JSON.stringify([skillsOf(a)]));
    expect(sets(a).some((l) => l.startsWith('config unset'))).toBe(false);
    const b = host('unregister-kept', { extraDirs: ['/opt/host-extra'] });
    expect(install(b.src, ['--harness', 'openclaw'], b.env).status).toBe(0);
    fs.writeFileSync(path.join(b.root, 'extra-dirs.json'), JSON.stringify(['/opt/host-extra', skillsOf(b), '/opt/later']));
    expect(gskills(['rollback'], b.env).status).toBe(0);
    expect(b.extra()).toEqual(['/opt/host-extra', '/opt/later']);
  });

  test('a rollback that cannot change OpenClaw\'s config restores nothing', () => {
    const h = host('unregister-fail');
    expect(install(h.src, ['--harness', 'openclaw'], h.env).status).toBe(0);
    fs.writeFileSync(path.join(h.root, 'config-fail'), '');
    const e = jsonError(install(h.src, ['--rollback', '--json'], h.env));
    expect(e.code).toBe('GSKILLS_OPENCLAW_CONFIG_WRITE_FAILED');
    expect(e.side_effects).toBe('none');
    expect(fs.existsSync(path.join(skillsOf(h), 'fixture-recall-first'))).toBe(true);
    expect(readJson(path.join(h.env.GSKILLS_HOME, 'install-journal.json')).status).toBe('complete');
    expect(h.extra()).toEqual([skillsOf(h)]);
  });

  test('uninstall takes out only gskills\' folder, and removes nothing when it cannot', () => {
    const h = host('unregister-uninstall', { extraDirs: ['/opt/host-extra'] });
    expect(install(h.src, ['--harness', 'openclaw'], h.env).status).toBe(0);
    fs.writeFileSync(path.join(h.root, 'config-fail'), '');
    const e = jsonError(gskills(['uninstall', '--yes', '--json'], h.env));
    expect(e.code).toBe('GSKILLS_OPENCLAW_CONFIG_WRITE_FAILED');
    expect(e.side_effects).toBe('none');
    expect(fs.existsSync(path.join(skillsOf(h), 'fixture-recall-first'))).toBe(true);
    fs.rmSync(path.join(h.root, 'config-fail'));
    expect(gskills(['uninstall', '--yes'], h.env).status).toBe(0);
    expect(h.extra()).toEqual(['/opt/host-extra']);
    const g = host('unregister-upgraded');
    expect(install(g.src, ['--harness', 'openclaw'], g.env).status).toBe(0);
    expect(install(g.src, ['--harness', 'openclaw'], g.env).status).toBe(0);
    expect(gskills(['uninstall', '--yes'], g.env).status).toBe(0);
    expect(g.extra()).toEqual([]);
  });
});

describe('GBrain\'s OpenClaw skill resolver', () => {
  const NEW = atLeastFloor(RESOLVER_GBRAIN);
  const withResolver = (label, opts = {}) => {
    const h = host(label, { plugin: pluginWithHome('placeholder'), gbrainVersion: NEW, ...opts });
    fs.writeFileSync(path.join(h.state, 'gbrain', 'gbrain-skill-resolver', 'index.js'), pluginWithHome(path.join(h.env.GBRAIN_HOME, '.gbrain')));
    return h;
  };
  const indexRuns = (h) => h.ran('gbrain').filter((l) => /^setup openclaw/.test(l));

  test('a GBrain whose resolver does not index skills.load.extraDirs stops the install before anything is written', () => {
    const h = withResolver('resolver-old', { gbrainVersion: '0.60.773.0', floor: '0.60.773.0' });
    const e = jsonError(install(h.src, ['--harness', 'openclaw', '--json'], h.env));
    expect(e.code).toBe('GSKILLS_GBRAIN_TOO_OLD');
    expect(e.message).toContain(RESOLVER_GBRAIN);
    expect(e.message).toContain('skills.load.extraDirs');
    expect(e.side_effects).toBe('none');
    expect(fs.existsSync(h.env.GSKILLS_HOME)).toBe(false);
    expect(h.extra()).toBeUndefined();
  });

  test('without the resolver the general GBrain floor still applies, and no index is refreshed', () => {
    const h = host('resolver-none');
    expect(install(h.src, ['--harness', 'openclaw'], h.env).status).toBe(0);
    expect(indexRuns(h)).toEqual([]);
  });

  test('the install ends by refreshing the resolver index, never turning the resolver on or restarting anything', () => {
    const h = withResolver('resolver-index');
    const r = install(h.src, ['--harness', 'openclaw'], h.env);
    expect(r.status).toBe(0);
    expect(indexRuns(h)).toEqual(['setup openclaw --skills-index-only --json']);
    expect(h.ran('gbrain').filter((l) => /^init\b/.test(l) || l.includes('--skill-loading'))).toEqual([]);
    expect(h.ran('openclaw').filter((l) => /gateway|restart/.test(l))).toEqual([]);
    expect(readJson(path.join(h.env.GSKILLS_HOME, 'install-journal.json')).steps.at(-1)).toBe('openclaw-index');
    expect(r.stdout).toContain('GBrain\'s OpenClaw skill resolver has indexed them.');
    const stale = JSON.parse(gskills(['status', '--json'], h.env).stdout).harnesses.openclaw.resolver_index;
    expect(stale).toMatchObject({ resolver: 'installed', fresh: false, fix: 'gbrain setup openclaw --skills-index-only' });
    fs.mkdirSync(path.join(h.env.GBRAIN_HOME, '.gbrain'), { recursive: true });
    const ours = path.join(h.env.GSKILLS_HOME, 'skills');
    const files = Object.fromEntries(fs.readdirSync(ours).filter((n) => n !== 'conventions').map((n) => [n, path.join(ours, n, 'SKILL.md')]));
    const writeState = (skillFiles) => fs.writeFileSync(path.join(h.env.GBRAIN_HOME, '.gbrain', 'openclaw-skill-resolver.json'), JSON.stringify({ v: 1, gbrain_version: NEW, agents: { scout: { skill_dirs: [ours], skill_files: skillFiles }, ledger: { skill_dirs: [path.join(h.root, 'ws-ledger', 'skills')] } } }));
    writeState(files);
    expect(gskills(['status'], h.env).stdout).toContain('resolver index: current; it can suggest gskills\' skills to scout\n');
    const { 'fixture-recall-first': _gone, ...fewer } = files;
    writeState(fewer);
    expect(gskills(['status'], h.env).stdout).toContain('resolver index: behind the last install');
  });

  test('a failed index refresh is a partial install that --resume finishes', () => {
    const h = withResolver('resolver-fail');
    fs.writeFileSync(path.join(h.root, 'index-fail'), '');
    const e = jsonError(install(h.src, ['--harness', 'openclaw', '--json'], h.env));
    expect(e.code).toBe('GSKILLS_OPENCLAW_INDEX_PENDING');
    expect(e.side_effects).toBe('partial');
    expect(e.fix).toStartWith('install.mjs --resume');
    expect(e.docs).toEndWith('#gskills_openclaw_index_pending');
    expect(h.extra()).toEqual([path.join(h.env.GSKILLS_HOME, 'skills')]);
    fs.rmSync(path.join(h.root, 'index-fail'));
    expect(install(h.src, ['--resume'], h.env).status).toBe(0);
    expect(indexRuns(h).length).toBe(2);
  });

  test('--config-plan prints the index command for afterwards instead of running it', () => {
    const h = withResolver('resolver-plan');
    const r = install(h.src, ['--harness', 'openclaw', '--config-plan'], h.env);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('and then: gbrain setup openclaw --skills-index-only');
    expect(indexRuns(h)).toEqual([]);
  });

  test('a rollback and an uninstall refresh the index after taking the folder out', () => {
    const a = withResolver('resolver-rollback');
    expect(install(a.src, ['--harness', 'openclaw'], a.env).status).toBe(0);
    expect(gskills(['rollback'], a.env).status).toBe(0);
    expect(indexRuns(a).length).toBe(2);
    const b = withResolver('resolver-uninstall');
    expect(install(b.src, ['--harness', 'openclaw'], b.env).status).toBe(0);
    expect(gskills(['uninstall', '--yes'], b.env).status).toBe(0);
    expect(indexRuns(b).length).toBe(2);
  });

  test('the GBrain home comes from the resolver\'s own gbrain_home when GBrain records it, else from the plugin', () => {
    const h = host('resolver-home', { plugin: pluginWithHome('placeholder'), gbrainVersion: NEW });
    const pluginHome = path.join(h.root, 'plugin-home', '.gbrain');
    fs.writeFileSync(path.join(h.state, 'gbrain', 'gbrain-skill-resolver', 'index.js'), pluginWithHome(pluginHome));
    fs.mkdirSync(pluginHome, { recursive: true });
    const write = (v) => fs.writeFileSync(path.join(pluginHome, 'openclaw-skill-resolver.json'), JSON.stringify({ v: 1, gbrain_version: v, gbrain_home: path.join(h.env.GBRAIN_HOME, '.gbrain'), agents: {} }));
    write('0.60.766.0');
    const e = jsonError(install(h.src, ['--harness', 'openclaw', '--json'], h.env));
    expect(e.code).toBe('GSKILLS_GBRAIN_HOME_MISMATCH');
    expect(e.message).toContain(pluginHome);
    write(NEW);
    expect(resolverHome(h.state).home).toBe(path.join(h.env.GBRAIN_HOME, '.gbrain'));
    expect(install(h.src, ['--harness', 'openclaw'], h.env).status).toBe(0);
  });
});

describe('skills the OpenClaw host already has', () => {
  const skillsOf = (h) => path.join(h.env.GSKILLS_HOME, 'skills');
  const clashHost = (label) => {
    const h = host(label, { listing: true });
    fs.writeFileSync(path.join(h.root, 'bundled.json'), JSON.stringify(['fixture-meeting-prep']));
    fs.mkdirSync(path.join(h.root, 'ws-scout', 'skills', 'fixture-plain-helper'), { recursive: true });
    fs.writeFileSync(path.join(h.root, 'ws-scout', 'skills', 'fixture-plain-helper', 'SKILL.md'), '---\nname: fixture-plain-helper\ndescription: The scout workspace copy.\n---\nScout body.\n');
    return h;
  };

  test('a skill any agent already has is left out, with a diff against the host\'s copy, and the host\'s files stay as they were', () => {
    const h = clashHost('clash');
    const before = [snapshot(h.state), snapshot(path.join(h.root, 'ws-scout'))];
    const r = install(h.src, ['--harness', 'openclaw'], h.env);
    expect(r.status).toBe(0);
    for (const n of ['fixture-recall-first', 'fixture-plain-helper', 'fixture-meeting-prep']) expect(fs.existsSync(path.join(skillsOf(h), n))).toBe(false);
    for (const n of ['fixture-follow-up-chaser', 'fixture-save-learnings', 'fixture-since-last-time']) expect(fs.existsSync(path.join(skillsOf(h), n, 'SKILL.md'))).toBe(true);
    const diff = fs.readFileSync(path.join(h.env.GSKILLS_HOME, 'diffs', 'fixture-recall-first.patch'), 'utf8');
    expect(diff).toContain('Host body.');
    expect(fs.readFileSync(path.join(h.env.GSKILLS_HOME, 'diffs', 'fixture-plain-helper.patch'), 'utf8')).toContain('Scout body.');
    expect(fs.existsSync(path.join(h.env.GSKILLS_HOME, 'diffs', 'fixture-meeting-prep.patch'))).toBe(false);
    expect([snapshot(h.state), snapshot(path.join(h.root, 'ws-scout'))]).toEqual(before);
    expect(r.stdout).toContain('Skills this host does not have yet, by set: default 3; left out because the host already has them: 3');
    expect(r.stdout).toContain('Agents that gain skills they did not have: scout (3).');
    expect(r.stdout).toContain('Agent ledger gains none: its skill allowlist names none of them.');
    expect(r.stdout).toContain('agent scout (openclaw-workspace)');
  });

  test('a rerun counts gskills\' own registered folder as gskills\', and a skill the host adds later moves gskills\' copy aside', () => {
    const h = clashHost('clash-again');
    expect(install(h.src, ['--harness', 'openclaw'], h.env).status).toBe(0);
    const again = install(h.src, ['--harness', 'openclaw'], h.env);
    expect(again.status).toBe(0);
    expect(again.stdout).toContain('left out because the host already has them: 3');
    expect(fs.existsSync(path.join(skillsOf(h), 'fixture-save-learnings', 'SKILL.md'))).toBe(true);
    fs.cpSync(path.join(skillsOf(h), 'fixture-save-learnings'), path.join(h.state, 'skills', 'fixture-save-learnings'), { recursive: true });
    expect(install(h.src, ['--harness', 'openclaw'], h.env).status).toBe(0);
    expect(fs.existsSync(path.join(skillsOf(h), 'fixture-save-learnings'))).toBe(false);
    expect(fs.existsSync(path.join(h.env.GSKILLS_HOME, 'set-aside', 'fixture-save-learnings', 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(h.state, 'skills', 'fixture-save-learnings', 'SKILL.md'))).toBe(true);
  });

  test('a ~ extra folder is read under OPENCLAW_HOME, expanded the way OpenClaw expands it', () => {
    const h = clashHost('tilde-openclaw-home');
    const env = { ...h.env, OPENCLAW_HOME: '~/oc' };
    const hostExtra = path.join(h.env.HOME, 'oc', 'host-extra');
    fs.writeFileSync(path.join(h.root, 'extra-dirs.json'), JSON.stringify(['~/host-extra']));
    expect(install(h.src, ['--harness', 'openclaw'], env).status).toBe(0);
    fs.mkdirSync(path.join(hostExtra, 'fixture-save-learnings'), { recursive: true });
    fs.writeFileSync(path.join(hostExtra, 'fixture-save-learnings', 'SKILL.md'), '---\nname: fixture-save-learnings\ndescription: The host extra copy.\n---\nExtra body.\n');
    const r = install(h.src, ['--harness', 'openclaw'], env);
    expect(r.status, r.out).toBe(0);
    expect(r.stdout).toContain('openclaw-extra, in ' + hostExtra);
    expect(fs.existsSync(path.join(h.env.GSKILLS_HOME, 'set-aside', 'fixture-save-learnings', 'SKILL.md'))).toBe(true);
  });

  test('a skill a host adds later to another extra folder under a gskills name moves gskills\' copy aside on the next install', () => {
    const h = clashHost('clash-extra');
    const hostExtra = path.join(h.root, 'host-extra');
    fs.writeFileSync(path.join(h.root, 'extra-dirs.json'), JSON.stringify([hostExtra]));
    expect(install(h.src, ['--harness', 'openclaw'], h.env).status).toBe(0);
    expect(h.extra()).toEqual([hostExtra, skillsOf(h)]);
    fs.mkdirSync(path.join(hostExtra, 'fixture-save-learnings'), { recursive: true });
    fs.writeFileSync(path.join(hostExtra, 'fixture-save-learnings', 'SKILL.md'), '---\nname: fixture-save-learnings\ndescription: The host extra copy.\n---\nExtra body.\n');
    const before = snapshot(hostExtra);
    const r = install(h.src, ['--harness', 'openclaw'], h.env);
    expect(r.status).toBe(0);
    expect(fs.existsSync(path.join(skillsOf(h), 'fixture-save-learnings'))).toBe(false);
    expect(fs.existsSync(path.join(h.env.GSKILLS_HOME, 'set-aside', 'fixture-save-learnings', 'SKILL.md'))).toBe(true);
    expect(r.stdout).toContain('openclaw-extra, in ' + hostExtra);
    expect(fs.readFileSync(path.join(h.env.GSKILLS_HOME, 'diffs', 'fixture-save-learnings.patch'), 'utf8')).toContain('Extra body.');
    expect(snapshot(hostExtra)).toEqual(before);
    expect(fs.existsSync(path.join(skillsOf(h), 'fixture-follow-up-chaser', 'SKILL.md'))).toBe(true);
  });

  test('a host skill in another extra folder counts by the name its SKILL.md declares, not by its folder name', () => {
    const h = clashHost('clash-declared');
    const hostExtra = path.join(h.root, 'host-extra');
    fs.writeFileSync(path.join(h.root, 'extra-dirs.json'), JSON.stringify([hostExtra]));
    expect(install(h.src, ['--harness', 'openclaw'], h.env).status).toBe(0);
    fs.mkdirSync(path.join(hostExtra, 'fixture-save-learnings'), { recursive: true });
    fs.writeFileSync(path.join(hostExtra, 'fixture-save-learnings', 'SKILL.md'), '---\nname: host-notes\ndescription: Another skill in a folder with a gskills name.\n---\nNotes body.\n');
    fs.mkdirSync(path.join(hostExtra, 'chaser-copy'), { recursive: true });
    fs.writeFileSync(path.join(hostExtra, 'chaser-copy', 'SKILL.md'), '---\nname: fixture-follow-up-chaser\ndescription: The host copy, in a folder of another name.\n---\nChaser body.\n');
    const r = install(h.src, ['--harness', 'openclaw'], h.env);
    expect(r.status).toBe(0);
    expect(fs.existsSync(path.join(skillsOf(h), 'fixture-save-learnings', 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(skillsOf(h), 'fixture-follow-up-chaser'))).toBe(false);
    expect(fs.readFileSync(path.join(h.env.GSKILLS_HOME, 'diffs', 'fixture-follow-up-chaser.patch'), 'utf8')).toContain('Chaser body.');
  });

  test('log lines OpenClaw prints before the agent list are skipped', () => {
    const h = clashHost('roster-log');
    fs.writeFileSync(path.join(h.root, 'agents-roster.json'), '[plugins] loaded 2 plugins\n' + JSON.stringify([{ id: 'scout', isDefault: true }, { id: 'ledger' }]));
    expect(install(h.src, ['--harness', 'openclaw'], h.env).status).toBe(0);
    expect(h.ran('openclaw')).toContain('skills list --json --agent ledger');
  });

  test('the default agent OpenClaw names is asked for its skills even when the config does not list it', () => {
    const h = clashHost('clash-default');
    fs.writeFileSync(path.join(h.root, 'agents-roster.json'), JSON.stringify([{ id: 'main', isDefault: true }, { id: 'scout' }, { id: 'ledger' }]));
    fs.mkdirSync(path.join(h.root, 'ws-main', 'skills', 'fixture-save-learnings'), { recursive: true });
    fs.writeFileSync(path.join(h.root, 'ws-main', 'skills', 'fixture-save-learnings', 'SKILL.md'), '---\nname: fixture-save-learnings\ndescription: The default agent\'s copy.\n---\nMain body.\n');
    const r = install(h.src, ['--harness', 'openclaw'], h.env);
    expect(r.status).toBe(0);
    expect(h.ran('openclaw')).toContain('skills list --json --agent main');
    expect(fs.existsSync(path.join(skillsOf(h), 'fixture-save-learnings'))).toBe(false);
    expect(r.stdout).toContain('agent main (openclaw-workspace)');
  });

  test('a dry run prints the same summary and writes nothing', () => {
    const h = clashHost('clash-dry');
    const r = install(h.src, ['--harness', 'openclaw', '--dry-run'], h.env);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('Skills this host does not have yet, by set: default 3');
    expect(fs.existsSync(h.env.GSKILLS_HOME)).toBe(false);
  });

  test('when OpenClaw cannot list an agent\'s skills the install stops before anything is written', () => {
    const h = clashHost('clash-list-fail');
    fs.writeFileSync(path.join(h.root, 'list-fail'), '');
    const e = jsonError(install(h.src, ['--harness', 'openclaw', '--json'], h.env));
    expect(e.code).toBe('GSKILLS_OPENCLAW_SKILLS_LIST_FAILED');
    expect(e.side_effects).toBe('none');
    expect(e.fix).toStartWith('openclaw skills list --json --agent scout');
    expect(fs.existsSync(h.env.GSKILLS_HOME)).toBe(false);
    expect(h.extra()).toBeUndefined();
  });
});

describe('an OpenClaw install killed in a registration step', () => {
  for (const [step, opts] of [['openclaw-register', {}], ['openclaw-index', { resolver: true }]]) {
    test('killed at the start of ' + step + ': --resume finishes it, and a rollback takes the folder out again', () => {
      const h = host('killed-' + step, opts.resolver ? { plugin: pluginWithHome('placeholder'), gbrainVersion: atLeastFloor(RESOLVER_GBRAIN) } : {});
      if (opts.resolver) fs.writeFileSync(path.join(h.state, 'gbrain', 'gbrain-skill-resolver', 'index.js'), pluginWithHome(path.join(h.env.GBRAIN_HOME, '.gbrain')));
      const killed = run(process.execPath, ['--preload', path.join(import.meta.dir, 'interrupt.mjs'), path.join(h.src, 'install.mjs'), '--harness', 'openclaw', '--yes'], { ...h.env, GSKILLS_TEST_INTERRUPT_STEP: step, GSKILLS_TEST_INTERRUPT_AT: 'start' });
      expect(killed.status).not.toBe(0);
      expect(readJson(path.join(h.env.GSKILLS_HOME, 'install-journal.json')).current_step).toBe(step);
      expect(install(h.src, ['--resume'], h.env).status).toBe(0);
      expect(h.extra()).toEqual([path.join(h.env.GSKILLS_HOME, 'skills')]);
      expect(h.ran('openclaw').filter((l) => l.startsWith('config set ')).length).toBe(1);
      expect(install(h.src, ['--rollback'], h.env).status).toBe(0);
      expect(h.extra()).toEqual([]);
    });
  }
});

describe('undoing an OpenClaw install, and the cases around it', () => {
  const skillsOf = (h) => path.join(h.env.GSKILLS_HOME, 'skills');
  const sets = (h) => h.ran('openclaw').filter((l) => /^config (set|unset) /.test(l));
  const NEW = atLeastFloor(RESOLVER_GBRAIN);
  const withResolver = (label, opts = {}) => {
    const h = host(label, { plugin: pluginWithHome('placeholder'), gbrainVersion: NEW, ...opts });
    fs.writeFileSync(path.join(h.state, 'gbrain', 'gbrain-skill-resolver', 'index.js'), pluginWithHome(path.join(h.env.GBRAIN_HOME, '.gbrain')));
    return h;
  };
  const indexRuns = (h) => h.ran('gbrain').filter((l) => /^setup openclaw/.test(l));

  test('clash diffs are private to the user, and uninstall removes only the ones it wrote', () => {
    const h = host('diffs-private', { listing: true });
    const r = install(h.src, ['--harness', 'openclaw'], h.env);
    expect(r.status).toBe(0);
    const dir = path.join(h.env.GSKILLS_HOME, 'diffs');
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.join(dir, 'fixture-recall-first.patch')).mode & 0o777).toBe(0o600);
    fs.writeFileSync(path.join(dir, 'my-notes.txt'), 'mine\n');
    expect(gskills(['uninstall', '--yes'], h.env).status).toBe(0);
    expect(fs.existsSync(path.join(dir, 'fixture-recall-first.patch'))).toBe(false);
    expect(fs.readFileSync(path.join(dir, 'my-notes.txt'), 'utf8')).toBe('mine\n');
  });

  test('uninstall and rollback refuse when the OpenClaw config link now leads to another file', () => {
    const h = host('config-link');
    for (const f of ['a.json', 'b.json']) fs.writeFileSync(path.join(h.root, f), '{}');
    const link = path.join(h.root, 'openclaw-config.json');
    fs.symlinkSync(path.join(h.root, 'a.json'), link);
    const env = { ...h.env, OPENCLAW_CONFIG_PATH: link };
    expect(install(h.src, ['--harness', 'openclaw'], env).status).toBe(0);
    fs.rmSync(link);
    fs.symlinkSync(path.join(h.root, 'b.json'), link);
    for (const r of [install(h.src, ['--rollback', '--json'], env), gskills(['uninstall', '--yes', '--json'], env)]) {
      const e = jsonError(r);
      expect(e.code).toBe('GSKILLS_USAGE');
      expect(e.message).toContain('a link on it was changed');
    }
    expect(h.extra()).toEqual([skillsOf(h)]);
    expect(fs.existsSync(path.join(skillsOf(h), 'fixture-recall-first'))).toBe(true);
  });

  test('a rollback or uninstall in a shell with another GBRAIN_HOME runs no index rebuild and prints the one to run', () => {
    for (const how of ['rollback', 'uninstall']) {
      const h = withResolver('index-home-' + how);
      expect(install(h.src, ['--harness', 'openclaw'], h.env).status).toBe(0);
      const env = { ...h.env, GBRAIN_HOME: path.join(h.root, 'other-gbrain') };
      const r = how === 'rollback' ? gskills(['rollback'], env) : gskills(['uninstall', '--yes'], env);
      expect(r.stdout + r.stderr).toContain('GBRAIN_HOME=' + h.env.GBRAIN_HOME + ' gbrain setup openclaw --skills-index-only');
      expect(indexRuns(h).length).toBe(1);
      expect(h.extra()).toEqual([]);
    }
  });

  test('a rollback of a rerun that changed no registration still rebuilds the resolver index', () => {
    const h = withResolver('index-upgrade');
    expect(install(h.src, ['--harness', 'openclaw'], h.env).status).toBe(0);
    expect(install(h.src, ['--harness', 'openclaw'], h.env).status).toBe(0);
    expect(indexRuns(h).length).toBe(2);
    expect(gskills(['rollback'], h.env).status).toBe(0);
    expect(indexRuns(h).length).toBe(3);
    expect(h.extra()).toEqual([skillsOf(h)]);
  });

  test('after --config-plan, a rollback takes out the entry the operator added from the plan', () => {
    const h = host('plan-rollback', { extraDirs: ['/opt/host-extra'] });
    const r = install(h.src, ['--harness', 'openclaw', '--config-plan'], h.env);
    expect(r.status).toBe(0);
    const plan = JSON.parse(r.stdout.split('\n').find((l) => l.startsWith('{')));
    fs.writeFileSync(path.join(h.root, 'extra-dirs.json'), JSON.stringify(plan.after));
    expect(install(h.src, ['--rollback'], h.env).status).toBe(0);
    expect(h.extra()).toEqual(['/opt/host-extra']);
  });

  for (const [step, at] of [['skills', 'start'], ['openclaw-register', 'start'], ['level', 'start']]) {
    test('a --config-plan run killed at the ' + at + ' of ' + step + ' still only prints the plan on --resume', () => {
      const h = withResolver('plan-killed-' + step + '-' + at);
      const killed = run(process.execPath, ['--preload', path.join(import.meta.dir, 'interrupt.mjs'), path.join(h.src, 'install.mjs'), '--harness', 'openclaw', '--config-plan', '--yes'], { ...h.env, GSKILLS_TEST_INTERRUPT_STEP: step, GSKILLS_TEST_INTERRUPT_AT: at });
      expect(killed.status).not.toBe(0);
      const r = install(h.src, ['--resume'], h.env);
      expect(r.status).toBe(0);
      expect(sets(h)).toEqual([]);
      expect(h.extra()).toBeUndefined();
      expect(indexRuns(h)).toEqual([]);
      expect(r.stdout).toContain('OpenClaw does not load them until you run: openclaw config set skills.load.extraDirs ');
    });
  }

  test('a refused write leaves an entry someone else added meanwhile in place on rollback', () => {
    const h = host('refused-kept');
    fs.writeFileSync(path.join(h.root, 'config-race'), JSON.stringify([path.join(h.env.GSKILLS_HOME, 'skills')]));
    expect(jsonError(install(h.src, ['--harness', 'openclaw', '--json'], h.env)).code).toBe('GSKILLS_OPENCLAW_CONFIG_WRITE_FAILED');
    const e = jsonError(install(h.src, ['--rollback', '--json'], h.env));
    expect(e.code).toBe('GSKILLS_ROLLBACK_BLOCKED');
    expect(e.fix).toContain('openclaw config set skills.load.extraDirs');
    expect(h.extra()).toEqual([skillsOf(h)]);
    expect(sets(h).length).toBe(1);
  });

  test('a diffs folder that is a link is refused before anything is written, and uninstall does not follow one', () => {
    const h = host('diffs-link', { listing: true });
    fs.mkdirSync(h.env.GSKILLS_HOME, { recursive: true });
    fs.mkdirSync(path.join(h.state, 'notes'));
    fs.symlinkSync(path.join(h.state, 'notes'), path.join(h.env.GSKILLS_HOME, 'diffs'));
    const before = snapshot(h.state);
    const e = jsonError(install(h.src, ['--harness', 'openclaw', '--json'], h.env));
    expect(e.code).toBe('GSKILLS_USAGE');
    expect(e.message).toContain('is a symbolic link');
    expect(e.side_effects).toBe('none');
    expect(snapshot(h.state)).toEqual(before);
    expect(fs.existsSync(path.join(h.env.GSKILLS_HOME, 'skills'))).toBe(false);
    expect(h.extra()).toBeUndefined();
    const diffs = path.join(h.env.GSKILLS_HOME, 'diffs');
    expect(run('/bin/sh', ['-c', e.fix.match(/: (\[ .*?) {3}then/)[1]], h.env).status).toBe(0);
    expect(fs.lstatSync(diffs).isSymbolicLink()).toBe(false);
    expect(fs.statSync(diffs).mode & 0o777).toBe(0o700);
    expect(fs.readdirSync(diffs)).toEqual([]);
    expect(fs.readlinkSync(diffs + '.link')).toBe(path.join(h.state, 'notes'));
    expect(snapshot(h.state)).toEqual(before);
    expect(install(h.src, ['--harness', 'openclaw'], h.env).status).toBe(0);
    const g = host('diffs-link-uninstall', { listing: true });
    expect(install(g.src, ['--harness', 'openclaw'], g.env).status).toBe(0);
    const elsewhere = path.join(g.root, 'elsewhere');
    fs.mkdirSync(elsewhere);
    fs.writeFileSync(path.join(elsewhere, 'fixture-recall-first.patch'), 'not gskills\' file\n');
    fs.rmSync(path.join(g.env.GSKILLS_HOME, 'diffs'), { recursive: true });
    fs.symlinkSync(elsewhere, path.join(g.env.GSKILLS_HOME, 'diffs'));
    expect(gskills(['uninstall', '--yes'], g.env).status).toBe(0);
    expect(fs.readFileSync(path.join(elsewhere, 'fixture-recall-first.patch'), 'utf8')).toBe('not gskills\' file\n');
  });

  test('after --config-plan, a rollback refuses while OpenClaw names the folder in a list the plan did not make, and prints the command', () => {
    const h = host('plan-not-applied', { extraDirs: ['/opt/host-extra'] });
    expect(install(h.src, ['--harness', 'openclaw', '--config-plan'], h.env).status).toBe(0);
    fs.writeFileSync(path.join(h.root, 'extra-dirs.json'), JSON.stringify(['/opt/host-extra', '/opt/later', skillsOf(h)]));
    const before = snapshot(h.env.GSKILLS_HOME);
    const e = jsonError(install(h.src, ['--rollback', '--json'], h.env));
    expect(e.code).toBe('GSKILLS_ROLLBACK_BLOCKED');
    expect(e.side_effects).toBe('none');
    expect(e.fix).toContain('openclaw config set skills.load.extraDirs ' + "'" + JSON.stringify(['/opt/host-extra', '/opt/later']) + "'");
    expect(h.extra()).toEqual(['/opt/host-extra', '/opt/later', skillsOf(h)]);
    expect(sets(h)).toEqual([]);
    expect(snapshot(h.env.GSKILLS_HOME)).toEqual(before);
    expect(run('/bin/sh', ['-c', e.fix.split('   ')[0]], h.env).status).toBe(0);
    expect(install(h.src, ['--rollback'], h.env).status).toBe(0);
    expect(h.extra()).toEqual(['/opt/host-extra', '/opt/later']);
    expect(fs.existsSync(skillsOf(h))).toBe(false);
  });

  test('a dry-run rollback after --config-plan says the entry goes only if the list is still the planned one', () => {
    const h = host('plan-dry-run', { extraDirs: ['/opt/host-extra'] });
    expect(install(h.src, ['--harness', 'openclaw', '--config-plan'], h.env).status).toBe(0);
    const r = install(h.src, ['--rollback', '--dry-run'], h.env);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('would remove ' + skillsOf(h) + ' from OpenClaw\'s skills.load.extraDirs only if the list is still exactly the one the printed command makes');
    expect(r.stdout).not.toContain('if it is still there');
  });
});

describe('installing and upgrading OpenClaw from a release tag', () => {
  const skillsOf = (h) => path.join(h.env.GSKILLS_HOME, 'skills');
  const sets = (h) => h.ran('openclaw').filter((l) => /^config (set|unset) /.test(l));

  test('a release installs with --expect-commit, upgrades to the next one and rolls back, keeping the registration and the host\'s files', () => {
    const h = host('release', { listing: true });
    const runner = makeSource(h.root, 'skills-v1', { name: 'runner' });
    const v1 = publish(h.root, 'v1.0.0', 'skills-v1');
    const v2 = publish(h.root, 'v2.0.0', 'skills-v2');
    const before = [snapshot(h.state), snapshot(path.join(h.root, 'ws-scout')), snapshot(path.join(h.root, 'ws-ledger'))];
    const go = (tag, rel, extra = []) => {
      const r = install(runner, ['--release', tag, '--origin', v1.origin, '--expect-commit', rel.commit, ...extra], h.env);
      expect(r.status, r.out).toBe(0);
      expect(r.stdout).toContain('Release ' + tag + ' verified');
      expect(readJson(path.join(h.env.GSKILLS_HOME, 'install-receipt.json')).source).toMatchObject({ kind: 'release', tag, commit: rel.commit, release_commit: rel.commit });
      return r;
    };
    go('v1.0.0', v1, ['--harness', 'openclaw']);
    expect(h.extra()).toEqual([skillsOf(h)]);
    expect(fs.existsSync(path.join(skillsOf(h), 'fixture-recall-first'))).toBe(false);
    expect(fs.existsSync(path.join(skillsOf(h), 'fixture-save-learnings', 'SKILL.md'))).toBe(true);
    go('v2.0.0', v2);
    expect(Object.keys(readJson(path.join(h.env.GSKILLS_HOME, 'state.json')).harnesses)).toEqual(['openclaw']);
    expect(fs.existsSync(path.join(skillsOf(h), 'fixture-new-in-v2', 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(skillsOf(h), 'fixture-recall-first'))).toBe(false);
    expect(sets(h).length).toBe(1);
    expect(gskills(['rollback'], h.env).status).toBe(0);
    expect(fs.existsSync(path.join(skillsOf(h), 'fixture-new-in-v2'))).toBe(false);
    expect(readJson(path.join(h.env.GSKILLS_HOME, 'install-receipt.json')).source.tag).toBe('v1.0.0');
    expect(h.extra()).toEqual([skillsOf(h)]);
    expect([snapshot(h.state), snapshot(path.join(h.root, 'ws-scout')), snapshot(path.join(h.root, 'ws-ledger'))]).toEqual(before);
  });

  test('a tag that does not point at the --expect-commit commit is refused before anything is written, OpenClaw\'s config included', () => {
    const h = host('release-moved');
    const runner = makeSource(h.root, 'skills-v1', { name: 'runner' });
    const v1 = publish(h.root, 'v1.0.0', 'skills-v1');
    const e = jsonError(install(runner, ['--release', 'v1.0.0', '--origin', v1.origin, '--expect-commit', 'a'.repeat(40), '--harness', 'openclaw', '--json'], h.env));
    expect(e.code).toStartWith('GSKILLS_RELEASE_');
    expect(e.side_effects).toBe('none');
    expect(fs.existsSync(h.env.GSKILLS_HOME)).toBe(false);
    expect(h.extra()).toBeUndefined();
    expect(sets(h)).toEqual([]);
  });
});

describe('an OpenClaw registration whose write was never recorded as landed', () => {
  const skillsOf = (h) => path.join(h.env.GSKILLS_HOME, 'skills');
  const unmark = (h) => {
    const file = path.join(h.env.GSKILLS_HOME, 'install-journal.json');
    const j = readJson(file);
    delete j.openclaw_config.applied;
    j.status = 'failed';
    j.failed_step = 'openclaw-register';
    j.steps = j.steps.filter((s) => !['openclaw-register', 'level', 'verify', 'receipt', 'openclaw-index'].includes(s));
    for (const t of j.touched) delete t.after;
    fs.writeFileSync(file, JSON.stringify(j));
  };

  test('a rollback takes the entry out while the list is exactly the one the write makes', () => {
    const h = host('unmarked', { extraDirs: ['/opt/host-extra'] });
    expect(install(h.src, ['--harness', 'openclaw'], h.env).status).toBe(0);
    unmark(h);
    expect(install(h.src, ['--rollback'], h.env).status).toBe(0);
    expect(h.extra()).toEqual(['/opt/host-extra']);
    expect(fs.existsSync(skillsOf(h))).toBe(false);
  });

  test('a rollback refuses, changing nothing, while the list names the folder in any other way', () => {
    const h = host('unmarked-moved', { extraDirs: ['/opt/host-extra'] });
    expect(install(h.src, ['--harness', 'openclaw'], h.env).status).toBe(0);
    unmark(h);
    fs.writeFileSync(path.join(h.root, 'extra-dirs.json'), JSON.stringify(['/opt/host-extra', skillsOf(h), '/opt/later']));
    const e = jsonError(install(h.src, ['--rollback', '--json'], h.env));
    expect(e.code).toBe('GSKILLS_ROLLBACK_BLOCKED');
    expect(e.side_effects).toBe('none');
    expect(h.extra()).toEqual(['/opt/host-extra', skillsOf(h), '/opt/later']);
    expect(fs.existsSync(path.join(skillsOf(h), 'fixture-save-learnings', 'SKILL.md'))).toBe(true);
  });

  test('a write OpenClaw declined is never taken as gskills\' own, on --resume or on rollback', () => {
    const h = host('declined-resume');
    fs.writeFileSync(path.join(h.root, 'config-race'), JSON.stringify([skillsOf(h)]));
    expect(jsonError(install(h.src, ['--harness', 'openclaw', '--json'], h.env)).code).toBe('GSKILLS_OPENCLAW_CONFIG_WRITE_FAILED');
    expect(readJson(path.join(h.env.GSKILLS_HOME, 'install-journal.json')).openclaw_config.declined).toBe(true);
    expect(install(h.src, ['--resume'], h.env).status).toBe(0);
    expect(readJson(path.join(h.env.GSKILLS_HOME, 'install-journal.json')).openclaw_config.applied).toBeUndefined();
    const e = jsonError(gskills(['rollback', '--json'], h.env));
    expect(e.code).toBe('GSKILLS_ROLLBACK_BLOCKED');
    expect(e.side_effects).toBe('none');
    expect(h.extra()).toEqual([skillsOf(h)]);
    expect(fs.existsSync(path.join(skillsOf(h), 'fixture-save-learnings', 'SKILL.md'))).toBe(true);
  });

  test('a write OpenClaw made but never answered is not taken as declined, so the rollback takes its entry out', () => {
    const h = host('unanswered-write');
    fs.writeFileSync(path.join(h.root, 'config-flood'), '');
    expect(jsonError(install(h.src, ['--harness', 'openclaw', '--json'], h.env)).code).toBe('GSKILLS_OPENCLAW_CONFIG_WRITE_FAILED');
    expect(h.extra()).toEqual([skillsOf(h)]);
    expect(readJson(path.join(h.env.GSKILLS_HOME, 'install-journal.json')).openclaw_config.declined).toBeUndefined();
    fs.rmSync(path.join(h.root, 'config-flood'));
    expect(gskills(['rollback'], h.env).status).toBe(0);
    expect(h.extra()).toEqual([]);
  });

  test('another home\'s copy stopped by a signal part way is reported as maybe having changed that home', () => {
    const a = host('handoff-killed-a');
    const b = host('handoff-killed-b');
    expect(install(a.src, ['--harness', 'openclaw'], a.env).status).toBe(0);
    expect(install(b.src, ['--harness', 'openclaw'], b.env).status).toBe(0);
    fs.writeFileSync(path.join(b.env.GSKILLS_HOME, 'app', 'lib', 'install', 'cli.mjs'), 'process.kill(process.pid, "SIGKILL");\n');
    const e = jsonError(run(process.execPath, [path.join(a.env.GSKILLS_HOME, 'app', 'lib', 'install', 'cli.mjs'), 'rollback', '--json'], b.env));
    expect(e.message).toContain('was stopped by SIGKILL part way');
    expect(e.message).not.toContain('Nothing was changed');
    expect(e.side_effects).toBe('unknown');
    expect(e.fix).toContain(path.join(b.env.GSKILLS_HOME, 'app', 'lib', 'install', 'cli.mjs') + ' status');
  });

  test('a rollback that removes a folder the list already named before the install says so, with the command that takes it out', () => {
    const h = host('prelisted-rollback', { extraDirs: ['/opt/host-extra'] });
    fs.writeFileSync(path.join(h.root, 'extra-dirs.json'), JSON.stringify(['/opt/host-extra', skillsOf(h)]));
    expect(install(h.src, ['--harness', 'openclaw'], h.env).status).toBe(0);
    const r = install(h.src, ['--rollback'], h.env);
    expect(r.status).toBe(0);
    expect(fs.existsSync(skillsOf(h))).toBe(false);
    expect(h.extra()).toEqual(['/opt/host-extra', skillsOf(h)]);
    expect(r.stdout).toContain('named ' + skillsOf(h) + ' before this install and still does');
    expect(r.stdout).toContain("openclaw config set skills.load.extraDirs '" + JSON.stringify(['/opt/host-extra']) + "' --strict-json --expect-current-json");
  });

  test('a rollback that takes its own entry out prints no such line', () => {
    const h = host('own-entry-rollback');
    expect(install(h.src, ['--harness', 'openclaw'], h.env).status).toBe(0);
    const r = install(h.src, ['--rollback'], h.env);
    expect(r.status).toBe(0);
    expect(r.stdout).not.toContain('before this install and still does');
  });

  test('a relative extra folder is placed where the running gateway loads it, and refused when no gateway answers', () => {
    const h = host('relative-extra');
    fs.writeFileSync(path.join(h.root, 'extra-dirs.json'), JSON.stringify(['host-extra']));
    const e = jsonError(install(h.src, ['--harness', 'openclaw', '--json'], h.env));
    expect(e.code).toBe('GSKILLS_OPENCLAW_SKILLS_LIST_FAILED');
    expect(e.side_effects).toBe('none');
    expect(e.message).toContain('lists host-extra as a relative folder');
    expect(e.message).toContain('No running gateway answered');
    expect(e.fix).toContain('with host-extra written in full');
    expect(h.extra()).toEqual(['host-extra']);
    expect(fs.existsSync(skillsOf(h))).toBe(false);
    const gw = (...dirs) => fs.writeFileSync(path.join(h.root, 'gateway-status.json'), JSON.stringify({ skills: dirs.map((d, i) => ({ name: 'host-' + i, source: 'openclaw-extra', filePath: path.join(d, 'host-' + i, 'SKILL.md') })) }));
    gw(path.join(h.root, 'a', 'host-extra'), path.join(h.root, 'b', 'host-extra'));
    expect(jsonError(install(h.src, ['--harness', 'openclaw', '--json'], h.env)).message).toContain('loads skills from 2 folders that end in host-extra');
    gw();
    expect(jsonError(install(h.src, ['--harness', 'openclaw', '--json'], h.env)).message).toContain('loads no skill from a folder that ends in host-extra');
    const placed = path.join(h.root, 'gw-cwd', 'host-extra');
    fs.mkdirSync(path.dirname(placed));
    fs.symlinkSync(placed, placed);
    gw(placed);
    const unreadable = jsonError(install(h.src, ['--harness', 'openclaw', '--json'], h.env));
    expect(unreadable.code).toBe('GSKILLS_OPENCLAW_SKILLS_LIST_FAILED');
    expect(unreadable.message).toContain('gskills cannot read ' + placed);
    fs.rmSync(placed);
    fs.mkdirSync(path.join(placed, 'host-0'), { recursive: true });
    fs.writeFileSync(path.join(placed, 'host-0', 'SKILL.md'), '---\nname: host-0\ndescription: Host skill.\n---\nBody.\n');
    const r = install(h.src, ['--harness', 'openclaw'], h.env);
    expect(r.status, r.out).toBe(0);
    expect(h.extra()).toEqual(['host-extra', skillsOf(h)]);
  });

  test('a relative extra folder is never placed on a folder an absolute entry names, and . or .. is refused with its own reason', () => {
    const h = host('relative-extra-absolute');
    const abs = path.join(h.root, 'a', 'host-extra');
    fs.writeFileSync(path.join(h.root, 'gateway-status.json'), JSON.stringify({ skills: [{ name: 'host-0', source: 'openclaw-extra', filePath: path.join(abs, 'host-0', 'SKILL.md') }] }));
    fs.writeFileSync(path.join(h.root, 'extra-dirs.json'), JSON.stringify([abs, 'host-extra']));
    expect(jsonError(install(h.src, ['--harness', 'openclaw', '--json'], h.env)).message).toContain('loads no skill from a folder that ends in host-extra');
    for (const d of ['.', './', '..', '../host-extra']) {
      fs.writeFileSync(path.join(h.root, 'extra-dirs.json'), JSON.stringify([d]));
      const e = jsonError(install(h.src, ['--harness', 'openclaw', '--json'], h.env));
      expect(e.code).toBe('GSKILLS_OPENCLAW_SKILLS_LIST_FAILED');
      expect(e.message).toContain('lists ' + d + ' as a relative folder');
      expect(e.message).toContain('climbs out of or stays in the working folder');
    }
    expect(fs.existsSync(skillsOf(h))).toBe(false);
  });

  test('a relative entry is never taken for gskills\' folder: the install still adds its folder, and uninstall leaves the entry and prints the command', () => {
    const h = host('relative-not-ours');
    const placed = path.join(h.root, 'gw-cwd', 'gskills-home', 'skills');
    fs.mkdirSync(path.join(placed, 'host-0'), { recursive: true });
    fs.writeFileSync(path.join(placed, 'host-0', 'SKILL.md'), '---\nname: host-0\ndescription: Host skill.\n---\nBody.\n');
    fs.writeFileSync(path.join(h.root, 'gateway-status.json'), JSON.stringify({ skills: [{ name: 'host-0', source: 'openclaw-extra', filePath: path.join(placed, 'host-0', 'SKILL.md') }] }));
    fs.writeFileSync(path.join(h.root, 'extra-dirs.json'), JSON.stringify(['gskills-home/skills']));
    const r = install(h.src, ['--harness', 'openclaw'], h.env, { cwd: h.root });
    expect(r.status, r.out).toBe(0);
    expect(h.extra()).toEqual(['gskills-home/skills', skillsOf(h)]);
    const rel = path.relative(h.env.HOME, skillsOf(h));
    fs.writeFileSync(path.join(h.root, 'extra-dirs.json'), JSON.stringify([skillsOf(h), rel]));
    const u = gskills(['uninstall', '--yes'], h.env);
    expect(u.status, u.out).toBe(0);
    expect(h.extra()).toEqual([rel]);
    expect(u.stdout).toContain('also lists ' + rel + ', a relative folder that names ' + skillsOf(h) + " from this shell's working folder. gskills leaves it");
    expect(u.stdout).toContain('take it out: openclaw config set skills.load.extraDirs');
  });

  test('a rollback leaves relative entries that name gskills\' folder and prints one command that takes them all out', () => {
    const h = host('relative-rollback');
    const rel = path.relative(h.root, skillsOf(h));
    const placed = path.join(h.root, 'gw-cwd', rel);
    fs.mkdirSync(path.join(placed, 'host-0'), { recursive: true });
    fs.writeFileSync(path.join(placed, 'host-0', 'SKILL.md'), '---\nname: host-0\ndescription: Host skill.\n---\nBody.\n');
    fs.writeFileSync(path.join(h.root, 'gateway-status.json'), JSON.stringify({ skills: [{ name: 'host-0', source: 'openclaw-extra', filePath: path.join(placed, 'host-0', 'SKILL.md') }] }));
    fs.writeFileSync(path.join(h.root, 'extra-dirs.json'), JSON.stringify([rel, './' + rel]));
    const r = install(h.src, ['--harness', 'openclaw'], h.env, { cwd: h.root });
    expect(r.status, r.out).toBe(0);
    expect(h.extra()).toEqual([rel, './' + rel, skillsOf(h)]);
    const b = run(path.join(h.env.HOME, '.bun', 'bin', 'gskills'), ['rollback'], h.env, { cwd: h.root });
    expect(b.status, b.out).toBe(0);
    expect(h.extra()).toEqual([rel, './' + rel]);
    expect(b.stdout).toContain('also lists ' + rel + ', ./' + rel + ', relative folders that name ' + skillsOf(h) + " from this shell's working folder. gskills leaves them");
    expect(b.stdout.split('take them out: openclaw config set skills.load.extraDirs').length).toBe(2);
    expect(b.stdout).toContain("skills.load.extraDirs '[]' --strict-json --expect-current-json");
  });

  test('another extra folder gskills cannot read stops the install instead of counting as empty', () => {
    const h = host('unreadable-extra');
    const loop = path.join(h.root, 'host-loop');
    fs.symlinkSync(loop, loop);
    fs.writeFileSync(path.join(h.root, 'extra-dirs.json'), JSON.stringify([loop]));
    const e = jsonError(install(h.src, ['--harness', 'openclaw', '--json'], h.env));
    expect(e.code).toBe('GSKILLS_OPENCLAW_SKILLS_LIST_FAILED');
    expect(e.side_effects).toBe('none');
    expect(e.message).toContain('cannot tell whether the host has its own copy');
    expect(h.extra()).toEqual([loop]);
    expect(fs.existsSync(skillsOf(h))).toBe(false);
  });

  test('a skill file gskills cannot read in another extra folder stops the install, and a folder that does not exist is passed over', () => {
    const h = host('unreadable-extra-skill');
    const extra = path.join(h.root, 'host-extra');
    fs.mkdirSync(path.join(extra, 'odd'), { recursive: true });
    fs.symlinkSync(path.join(extra, 'odd', 'SKILL.md'), path.join(extra, 'odd', 'SKILL.md'));
    fs.writeFileSync(path.join(h.root, 'extra-dirs.json'), JSON.stringify([path.join(h.root, 'missing'), extra]));
    const e = jsonError(install(h.src, ['--harness', 'openclaw', '--json'], h.env));
    expect(e.code).toBe('GSKILLS_OPENCLAW_SKILLS_LIST_FAILED');
    expect(e.message).toContain(path.join(extra, 'odd'));
    fs.rmSync(path.join(extra, 'odd'), { recursive: true });
    expect(install(h.src, ['--harness', 'openclaw'], h.env).status).toBe(0);
  });
});

// GBrain's `skills pin` for the stand-in, like GBrain's own: pins kept per
// catalog in pins-<catalog>.json in the GBrain home GBRAIN_HOME names; add checks the id
// against the catalog (the resolver state's skill_files), keeps the classes of
// a pin it replaces unless --class is given, stores --class owner alone as no
// classes, and puts the pin at the end. Names in cut.json come back as over
// the token cap; a file pin-fail-<catalog> makes writes to that catalog fail,
// and list-fail-<catalog> every command on it. Once each: a list writes the
// pins in edit-after-list-<catalog> just after it answers, as a host editing
// them meanwhile would, and an add stops the gskills process that ran it
// right after it lands when die-after-add-<catalog> exists.
const PIN_SHIM = `import fs from 'node:fs';
const [root, , , , verb, ...rest] = process.argv.slice(2);
const home = process.env.GBRAIN_HOME + '/.gbrain';
const stateFile = home + '/openclaw-skill-resolver.json';
const flag = (f) => { const i = rest.indexOf(f); return i >= 0 ? rest[i + 1] : undefined; };
const catalog = flag('--catalog');
if (fs.existsSync(root + '/list-fail-' + catalog)) { console.error('skill_index_missing (test)'); process.exit(1); }
const file = home + '/pins-' + catalog + '.json';
let pins = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];
if (verb !== 'list' && fs.existsSync(root + '/pin-fail-' + catalog)) { console.error('pin write failed (test)'); process.exit(1); }
if (verb === 'add') {
  const name = rest[0];
  const known = Object.values(JSON.parse(fs.readFileSync(stateFile, 'utf8')).agents).find((a) => a.catalog === catalog)?.skill_files ?? {};
  if (!known[name]) { console.error('skill_resolver_pin_unknown (test)'); process.exit(1); }
  const cls = flag('--class');
  const line = flag('--line');
  const was = pins.find((p) => p.name === name);
  const classes = cls === undefined ? was?.classes : cls === 'owner' ? undefined : cls.split(',');
  const brief = rest.includes('--brief') || (!rest.includes('--every-turn') && was?.brief === true);
  pins = [...pins.filter((p) => p.name !== name), { name, ...(line !== undefined ? { line } : {}), ...(classes ? { classes } : {}), ...(brief ? { brief: true } : {}) }];
}
if (verb === 'remove') pins = pins.filter((p) => p.name !== rest[0]);
if (verb !== 'list') fs.writeFileSync(file, JSON.stringify(pins));
const cut = fs.existsSync(root + '/cut.json') ? JSON.parse(fs.readFileSync(root + '/cut.json', 'utf8')) : [];
console.log(JSON.stringify({ catalog, pins, rendered: pins.map((p) => p.name).filter((n) => !cut.includes(n)), unknown: [], cut: pins.map((p) => p.name).filter((n) => cut.includes(n)), block_tokens: 40 }));
const edit = root + '/edit-after-list-' + catalog;
if (verb === 'list' && fs.existsSync(edit)) { fs.writeFileSync(file, fs.readFileSync(edit)); fs.rmSync(edit); }
const die = root + '/die-after-add-' + catalog;
if (verb === 'add' && fs.existsSync(die)) { fs.rmSync(die); process.kill(process.ppid, 'SIGKILL'); }
`;

const SAVE_LINE = 'Save what was learned this turn with its source.';

// An OpenClaw host whose GBrain (PINS_GBRAIN, or the floor when that is newer, unless set, with resolver plugin
// code 6 unless pluginCode says otherwise) runs the skill
// resolver for agents scout and ledger, from a source whose levels.json counts
// OpenClaw as verified, so levels above 0 can be tried. scout is live with an
// owner sender id; ledger is live with none, unless agents says otherwise.
function pinHost(label, { agents = {}, version = atLeastFloor(PINS_GBRAIN), pluginCode = 6, verified = true, dmScope = 'per-channel-peer', bindings, ...rest } = {}) {
  const h = host(label, { plugin: pluginWithHome('placeholder'), gbrainVersion: version, ...rest });
  fs.mkdirSync(path.join(h.root, 'config-values'));
  if (dmScope !== null) fs.writeFileSync(path.join(h.root, 'config-values', 'session.dmScope.json'), JSON.stringify(dmScope));
  if (bindings !== undefined) fs.writeFileSync(path.join(h.root, 'config-values', 'bindings.json'), JSON.stringify(bindings));
  const home = path.join(h.env.GBRAIN_HOME, '.gbrain');
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(h.state, 'gbrain', 'gbrain-skill-resolver', 'index.js'), pluginWithHome(home) + (pluginCode === null ? '' : 'const PLUGIN_VERSION = "' + pluginCode + '";\n'));
  const ours = path.join(h.env.GSKILLS_HOME, 'skills');
  const files = { 'fixture-recall-first': path.join(h.state, 'skills', 'fixture-recall-first', 'SKILL.md'), ...Object.fromEntries(['fixture-save-learnings', 'fixture-follow-up-chaser', 'fixture-meeting-prep', 'fixture-plain-helper', 'fixture-since-last-time'].map((n) => [n, path.join(ours, n, 'SKILL.md')])), 'host-skill': path.join(h.root, 'ws-scout', 'skills', 'host-skill', 'SKILL.md') };
  const agent = (id, extra) => ({ mode: 'live', catalog: 'openclaw-' + id, skill_dirs: [ours], skill_files: files, pins_route: 'system', host_hidden: [], owner_sender_ids: [], ...extra });
  const state = { v: 1, gbrain_version: version, library_sha256: 'test', agents: { scout: agent('scout', { owner_sender_ids: ['owner-test-1'] }), ledger: agent('ledger') } };
  for (const [id, extra] of Object.entries(agents)) {
    if (extra === null) delete state.agents[id];
    else state.agents[id] = { ...(state.agents[id] ?? agent(id)), ...extra };
  }
  const stateFile = path.join(home, 'openclaw-skill-resolver.json');
  fs.writeFileSync(stateFile, JSON.stringify(state));
  fs.writeFileSync(path.join(h.root, 'pin-shim.mjs'), PIN_SHIM);
  const shim = path.join(h.root, 'shim-openclaw-gbrain', 'gbrain');
  fs.writeFileSync(shim, '#!/bin/sh\necho "$*" >> ' + JSON.stringify(path.join(h.root, 'gbrain.log')) + '\n[ "$1" = --version ] && echo "gbrain ' + version + '"\n[ "$1 $2" = "skills pin" ] && exec ' + JSON.stringify(process.execPath) + ' ' + JSON.stringify(path.join(h.root, 'pin-shim.mjs')) + ' ' + JSON.stringify(h.root) + ' ' + JSON.stringify(stateFile) + ' "$@"\n[ "$1" = config ] && [ "$2" = get ] && exit 1\nexit 0\n', { mode: 0o755 });
  const levelsFile = path.join(h.src, 'levels.json');
  const levels = readJson(levelsFile);
  levels.delivery_verified.openclaw = verified;
  fs.writeFileSync(levelsFile, JSON.stringify(levels, null, 2));
  const pins = (catalog = 'openclaw-scout', at = home) => { const f = path.join(at, 'pins-' + catalog + '.json'); return fs.existsSync(f) ? readJson(f) : []; };
  const setPins = (list, catalog = 'openclaw-scout', at = home) => fs.writeFileSync(path.join(at, 'pins-' + catalog + '.json'), JSON.stringify(list));
  const pinCalls = () => h.ran('gbrain').filter((l) => /^skills pin (add|remove)/.test(l));
  const st = () => readJson(path.join(h.env.GSKILLS_HOME, 'state.json'));
  return { ...h, home, stateFile, pins, setPins, pinCalls, st };
}

// Every GBrain and OpenClaw command an install may run on an OpenClaw host:
// reads, the extraDirs write, the index refresh and gskills' own pins.
function onlyAllowedCommands(h) {
  const gbrain = h.ran('gbrain').filter((l) => !/^(--version|skills pin (list|add|remove) \S+( --catalog openclaw-\w+)?|setup openclaw --skills-index-only --json)\b/.test(l));
  expect(gbrain).toEqual([]);
  expect(h.ran('gbrain').filter((l) => /^(init|config set|setup)\b/.test(l) && l !== 'setup openclaw --skills-index-only --json')).toEqual([]);
  expect(h.ran('openclaw').filter((l) => /gateway|restart/.test(l) || (/^config set/.test(l) && !/^config set skills\.load\.extraDirs /.test(l)))).toEqual([]);
}

describe('levels above 0 on OpenClaw', () => {
  test('level 1 with --rule host pins the always-on skills as the owner\'s for each agent that can take them, and names the rest', () => {
    const h = pinHost('pins-basic');
    const before = snapshot(h.state);
    const r = install(h.src, ['--harness', 'openclaw', '--level', '1', '--rule', 'host'], h.env);
    expect(r.status, r.out).toBe(0);
    expect(h.pins()).toEqual([{ name: 'fixture-save-learnings', line: SAVE_LINE }]);
    expect(h.pins('openclaw-ledger')).toEqual([]);
    expect(h.pinCalls()).toEqual(['skills pin add fixture-save-learnings --catalog openclaw-scout --class owner --line ' + SAVE_LINE]);
    const st = h.st();
    expect(st.level).toBe(1);
    expect(st.rule).toBe('host');
    expect(st.openclaw_pins).toEqual({ scout: { catalog: 'openclaw-scout', home: h.home, pins: [{ name: 'fixture-save-learnings', line: SAVE_LINE }] } });
    expect(st.session_start.openclaw).toEqual([]);
    expect(r.stdout).toContain('OpenClaw agent scout: gskills pins fixture-save-learnings on every turn of the owner\'s sessions.');
    expect(r.stdout).toContain('OpenClaw agent ledger gets no gskills pins: GBrain does not know its owner\'s sender id');
    expect(r.stdout).toContain('gbrain setup openclaw --skills-index-only --agent ledger --owner-sender <the owner\'s sender id>');
    expect(r.stdout).toContain('  gskills\' ask-first line ("Ask the user before you send, spend, delete or publish anything.") is left out there: the host\'s own send policy stands in for it (--rule host).');
    expect(r.stdout).not.toContain('Or let the host\'s own send policy stand in');
    expect(r.stdout).not.toContain('level 1 behaviour');
    expect(snapshot(h.state)).toEqual(before);
    onlyAllowedCommands(h);
    const s = JSON.parse(gskills(['status', '--json'], h.env).stdout);
    expect(s.harnesses.openclaw).toMatchObject({ rule: 'host', pinned: 1, session_start: 0, agents: { scout: { catalog: 'openclaw-scout', pins: ['fixture-save-learnings'], brief: [], rule: 'host' } } });
    expect(s.harnesses.openclaw.left_out.map((l) => l.id)).toEqual(['ledger']);
    const text = gskills(['status'], h.env).stdout;
    expect(text).toContain('OpenClaw agent ledger gets no gskills pins');
    expect(text).toContain('the host\'s own send policy stands in for it');
  });

  test('level 2 pins the session-start skills once per owner session beside the every-turn pins, and names pins over the token cap', () => {
    const h = pinHost('pins-level2', { agents: { ledger: null } });
    fs.writeFileSync(path.join(h.root, 'cut.json'), JSON.stringify(['fixture-save-learnings']));
    const r = install(h.src, ['--harness', 'openclaw', '--level', '2', '--rule', 'host'], h.env);
    expect(r.status, r.out).toBe(0);
    expect(h.pins().map((p) => [p.name, p.brief === true])).toEqual([['fixture-save-learnings', false], ['fixture-since-last-time', true]]);
    expect(h.pinCalls().filter((l) => l.includes(' --brief')).map((l) => l.split(' ')[3])).toEqual(['fixture-since-last-time']);
    expect(r.stdout).toContain('OpenClaw agent scout: gskills pins fixture-save-learnings on every turn of the owner\'s sessions; and fixture-since-last-time once per owner\'s session (at its start, after a compaction or reset, and when the list changes).');
    expect(r.stdout).not.toContain('level 1 behaviour');
    expect(r.stdout).toContain('GBrain leaves fixture-save-learnings out of the pinned block, which is over its token cap.');
    expect(r.stdout).toContain('OpenClaw agent ledger gets no gskills pins: GBrain\'s skill resolver does not serve it; and GBrain does not know its owner\'s sender id, so none of its sessions counts as the owner\'s and an owner\'s pin reaches no one. To change that, run as the gateway\'s user: gbrain setup openclaw --skill-loading resolve --agent ledger; then gbrain setup openclaw --skills-index-only --agent ledger --owner-sender <the owner\'s sender id>.');
    expect(h.st().openclaw_pins.scout.pins.filter((p) => p.brief).map((p) => p.name)).toEqual(['fixture-since-last-time']);
    expect(gskills(['level', '3'], h.env).status).toBe(0);
    expect(h.pins().filter((p) => p.brief).map((p) => p.name)).toEqual(['fixture-since-last-time', 'fixture-follow-up-chaser']);
    expect(h.st().session_start.openclaw).toEqual([]);
    expect(gskills(['level', '1'], h.env).status).toBe(0);
    expect(h.pins().map((p) => p.name)).toEqual(['fixture-save-learnings']);
  });

  test('an agent GBrain sends gskills\' ask-first line as its operator rule takes pins without --rule host, and a pin moved off the brief is the host\'s', () => {
    const rule = readJson(path.join(REPO, 'levels.json')).rule;
    const h = pinHost('pins-operator-rule', { agents: { ledger: null, scout: { operator_rule: rule } } });
    const r = install(h.src, ['--harness', 'openclaw', '--level', '2'], h.env);
    expect(r.status, r.out).toBe(0);
    expect(h.st().rule ?? null).toBe(null);
    expect(r.stdout).toContain('  GBrain sends it gskills\' ask-first line ("' + rule + '") as its operator rule.');
    expect(r.stdout).not.toContain('the host\'s own send policy stands in for it (--rule host)');
    expect(JSON.parse(gskills(['status', '--json'], h.env).stdout).harnesses.openclaw.agents.scout.rule).toBe('gbrain');
    h.setPins(h.pins().map((p) => (p.name === 'fixture-since-last-time' ? { name: p.name, line: p.line } : p)));
    const again = gskills(['level', '2'], h.env);
    expect(again.status, again.out).toBe(0);
    expect(again.stdout).toContain('fixture-since-last-time changed after gskills pinned it');
    expect(h.pins().find((p) => p.name === 'fixture-since-last-time').brief).toBeUndefined();
    expect(h.st().openclaw_pins.scout.pins.map((p) => p.name)).toEqual(['fixture-save-learnings']);
  });

  test('a level above 0 without --rule host, on an old GBrain, without the resolver or with no agent that qualifies is refused and changes nothing', () => {
    const cases = [
      ['no-rule', {}, ['--level', '1'], 'GSKILLS_OPENCLAW_NO_PIN_AGENT', "--agent scout --operator-rule 'Ask the user before you send, spend, delete or publish anything.'"],
      ['no-rule-host', {}, ['--level', '1'], 'GSKILLS_OPENCLAW_NO_PIN_AGENT', 'install.mjs --harness openclaw --level 1 --rule host'],
      ['host-rule', { agents: { scout: { operator_rule: 'Check with me before anything leaves this box.' } } }, ['--level', '1'], 'GSKILLS_OPENCLAW_NO_PIN_AGENT', 'scout: GBrain already sends it the host\'s own operator rule'],
      ['host-rule-fix', { agents: { scout: { operator_rule: 'Check with me before anything leaves this box.' } } }, ['--level', '1'], 'GSKILLS_OPENCLAW_NO_PIN_AGENT', 'then install.mjs --harness openclaw --level 1\n                 or, to let the host\'s own send policy stand in for the ask-first line: install.mjs --harness openclaw --level 1 --rule host'],
      ['old-plugin', { pluginCode: 5 }, ['--level', '1', '--rule', 'host'], 'GSKILLS_OPENCLAW_NO_PIN_AGENT', 'is code version 5, older than 6'],
      ['no-plugin-code', { pluginCode: null }, ['--level', '1', '--rule', 'host'], 'GSKILLS_OPENCLAW_NO_PIN_AGENT', 'has no code version'],
      ['old-gbrain', { version: '0.60.776.0', floor: '0.60.776.0' }, ['--level', '1', '--rule', 'host'], 'GSKILLS_GBRAIN_TOO_OLD', PINS_GBRAIN], // pregate-literal: PINS_GBRAIN=0.60.776.0 the release just below the floor, on purpose
      ['no-agent', { agents: { scout: { mode: 'shadow', owner_sender_ids: ['owner-test-1'] } } }, ['--level', '1', '--rule', 'host'], 'GSKILLS_OPENCLAW_NO_PIN_AGENT', 'scout: GBrain\'s skill resolver runs it in shadow mode'],
    ];
    for (const [label, opts, args, code, text] of cases) {
      const h = pinHost('refuse-' + label, opts);
      const e = jsonError(install(h.src, ['--harness', 'openclaw', ...args, '--json'], h.env));
      expect(e.code).toBe(code);
      expect(e.side_effects).toBe('none');
      expect(e.message + ' ' + e.fix).toContain(text);
      expect(fs.existsSync(h.env.GSKILLS_HOME)).toBe(false);
      expect(h.pinCalls()).toEqual([]);
    }
    const h = host('refuse-no-resolver', { gbrainVersion: atLeastFloor(PINS_GBRAIN) });
    const levelsFile = path.join(h.src, 'levels.json');
    fs.writeFileSync(levelsFile, JSON.stringify({ ...readJson(levelsFile), delivery_verified: { openclaw: true } }));
    const e = jsonError(install(h.src, ['--harness', 'openclaw', '--level', '1', '--rule', 'host', '--json'], h.env));
    expect(e.code).toBe('GSKILLS_OPENCLAW_NO_PIN_AGENT');
    expect(e.fix).toContain('gbrain setup openclaw --skill-loading resolve');
    expect(fs.existsSync(h.env.GSKILLS_HOME)).toBe(false);
    const p = pinHost('refuse-plan');
    expect(jsonError(install(p.src, ['--harness', 'openclaw', '--level', '1', '--rule', 'host', '--config-plan', '--json'], p.env)).code).toBe('GSKILLS_USAGE');
    expect(jsonError(install(p.src, ['--harness', 'openclaw', '--rule', 'other', '--json'], p.env)).code).toBe('GSKILLS_USAGE');
    expect(fs.existsSync(p.env.GSKILLS_HOME)).toBe(false);
  });

  test('an agent whose direct messages share one main session gets no pins, and a setting OpenClaw cannot report gives no agent pins', () => {
    const cases = [
      ['dm-unset', { dmScope: null }, 'its direct messages share one main session (session.dmScope is unset, so main)', 'openclaw config set session.dmScope per-channel-peer'],
      ['dm-main', { dmScope: 'main' }, 'its direct messages share one main session (session.dmScope main)', 'openclaw config set session.dmScope per-channel-peer'],
      ['dm-binding', { bindings: [{ agentId: 'ledger', match: { channel: 'telegram' } }, { agentId: 'scout', match: { channel: 'telegram', accountId: 'default' }, session: { dmScope: 'main' } }] }, 'its binding bindings[1] puts its direct messages on one main session', "openclaw config set 'bindings[1].session.dmScope' per-channel-peer"],
      ['dm-unknown', { failGet: true }, 'OpenClaw did not answer whether its direct messages share one main session', 'openclaw config get session.dmScope --json'],
    ];
    for (const [label, { failGet, ...opts }, why, fix] of cases) {
      const h = pinHost('refuse-' + label, opts);
      if (failGet) fs.writeFileSync(path.join(h.root, 'config-get-fail'), '');
      const e = jsonError(install(h.src, ['--harness', 'openclaw', '--level', '1', '--rule', 'host', '--json'], h.env));
      expect(e.code, label).toBe('GSKILLS_OPENCLAW_NO_PIN_AGENT');
      expect(e.message, label).toContain('scout: ' + why);
      if (!failGet) expect(e.message, label).toContain('where OpenClaw keeps the owner\'s pins in force for the next person who messages it');
      expect(e.fix, label).toContain(fix);
      expect(e.side_effects).toBe('none');
      expect(fs.existsSync(h.env.GSKILLS_HOME)).toBe(false);
      expect(h.pinCalls()).toEqual([]);
      expect(h.ran('openclaw').filter((l) => /^config (set|unset) /.test(l))).toEqual([]);
    }
  });

  test('an agent whose binding moves its direct messages onto one main session loses its pins at the next sync, and the other agent keeps its own', () => {
    const h = pinHost('dm-moves-to-main', { agents: { ledger: { owner_sender_ids: ['owner-test-1'] } } });
    expect(install(h.src, ['--harness', 'openclaw', '--level', '1', '--rule', 'host'], h.env).status).toBe(0);
    expect(h.pins().map((p) => p.name)).toEqual(['fixture-save-learnings']);
    expect(h.pins('openclaw-ledger').map((p) => p.name)).toEqual(['fixture-save-learnings']);
    fs.writeFileSync(path.join(h.root, 'config-values', 'bindings.json'), JSON.stringify([{ agentId: 'scout', match: { channel: 'telegram' }, session: { dmScope: 'main' } }]));
    const r = gskills(['level', '1'], h.env);
    expect(r.status, r.out).toBe(0);
    expect(r.stdout).toContain("OpenClaw agent scout gets no gskills pins: its binding bindings[0] puts its direct messages on one main session (session.dmScope main), where OpenClaw keeps the owner's pins in force for the next person who messages it. To change that, run as the gateway's user: openclaw config set 'bindings[0].session.dmScope' per-channel-peer   (restart the gateway after it if its config reload is off).");
    expect(h.pins()).toEqual([]);
    expect(h.pins('openclaw-ledger').map((p) => p.name)).toEqual(['fixture-save-learnings']);
    expect(h.ran('openclaw').filter((l) => /^config (set|unset) (session|bindings)/.test(l))).toEqual([]);
  });

  test('when the only agent with pins stops qualifying, status names it and the refused level change takes its pins out', () => {
    const h = pinHost('dm-only-agent-to-main');
    expect(install(h.src, ['--harness', 'openclaw', '--level', '1', '--rule', 'host'], h.env).status).toBe(0);
    expect(h.pins().map((p) => p.name)).toEqual(['fixture-save-learnings']);
    fs.writeFileSync(path.join(h.root, 'config-values', 'session.dmScope.json'), JSON.stringify('main'));
    const status = gskills(['status'], h.env);
    expect(status.status).toBe(0);
    expect(status.stdout).toContain('OpenClaw agent scout still holds gskills pins (fixture-save-learnings) but no longer qualifies: its direct messages share one main session (session.dmScope main)');
    expect(status.stdout).toMatch(/To take them out, run: .* level 1 --rule host\n/);
    expect(JSON.parse(gskills(['status', '--json'], h.env).stdout).harnesses.openclaw.no_longer_qualify.map((s) => s.id)).toEqual(['scout']);
    expect(h.pins().map((p) => p.name)).toEqual(['fixture-save-learnings']);
    const e = jsonError(gskills(['level', '1', '--json'], h.env));
    expect(e.code).toBe('GSKILLS_OPENCLAW_NO_PIN_AGENT');
    expect(e.side_effects).toBe('partial');
    expect(e.message).toContain('gskills took its pins out of scout (fixture-save-learnings), because those agents no longer qualify. It changed nothing else.');
    expect(e.message).not.toContain('Nothing was changed');
    expect(e.fix).toContain('openclaw config set session.dmScope per-channel-peer');
    expect(h.pins()).toEqual([]);
    expect(h.st().openclaw_pins ?? {}).toEqual({});
    expect(h.st().level).toBe(1);
    expect(JSON.parse(gskills(['status', '--json'], h.env).stdout).harnesses.openclaw.no_longer_qualify).toEqual([]);
  });

  test('an OpenClaw older than the oldest one checked gets no pins and loses the ones gskills added, and one with no version keeps them', () => {
    const fresh = pinHost('openclaw-too-old-install');
    fs.writeFileSync(path.join(fresh.root, 'oc-version'), 'OpenClaw 2026.11.3 (test)\n');
    const refused = jsonError(install(fresh.src, ['--harness', 'openclaw', '--level', '1', '--rule', 'host', '--json'], fresh.env));
    expect(refused.code).toBe('GSKILLS_OPENCLAW_NO_PIN_AGENT');
    expect(refused.side_effects).toBe('none');
    expect(refused.message).toContain('scout: it runs on OpenClaw 2026.11.3, older than 2026.11.4');
    expect(refused.fix).toContain('npm install -g openclaw@latest, then restart the gateway');
    expect(fresh.pins()).toEqual([]);
    const h = pinHost('openclaw-too-old');
    expect(install(h.src, ['--harness', 'openclaw', '--level', '1', '--rule', 'host'], h.env).status).toBe(0);
    expect(h.pins().map((p) => p.name)).toEqual(['fixture-save-learnings']);
    fs.writeFileSync(path.join(h.root, 'oc-version'), 'OpenClaw (test build)\n');
    const kept = jsonError(gskills(['level', '1', '--json'], h.env));
    expect(kept.code).toBe('GSKILLS_OPENCLAW_NO_PIN_AGENT');
    expect(kept.message).toContain('openclaw --version did not answer with a version');
    expect(h.pins().map((p) => p.name)).toEqual(['fixture-save-learnings']);
    fs.writeFileSync(path.join(h.root, 'oc-version'), 'OpenClaw 2026.11.3 (test)\n');
    expect(JSON.parse(gskills(['status', '--json'], h.env).stdout).harnesses.openclaw.no_longer_qualify.map((s) => s.id)).toEqual(['scout']);
    const e = jsonError(gskills(['level', '1', '--json'], h.env));
    expect(e.code).toBe('GSKILLS_OPENCLAW_NO_PIN_AGENT');
    expect(e.message).toContain('gskills took its pins out of scout (fixture-save-learnings), because those agents no longer qualify.');
    expect(h.pins()).toEqual([]);
  });

  test('a dry run that would be refused for no qualifying agent leaves gskills pins and state alone', () => {
    const h = pinHost('dry-run-no-unpin');
    expect(install(h.src, ['--harness', 'openclaw', '--level', '1', '--rule', 'host'], h.env).status).toBe(0);
    fs.writeFileSync(path.join(h.root, 'config-values', 'session.dmScope.json'), JSON.stringify('main'));
    const state = path.join(h.env.GSKILLS_HOME, 'state.json');
    const before = fs.readFileSync(state, 'utf8');
    const e = jsonError(install(h.src, ['--harness', 'openclaw', '--level', '1', '--rule', 'host', '--dry-run', '--json'], h.env));
    expect(e.code).toBe('GSKILLS_OPENCLAW_NO_PIN_AGENT');
    expect(e.message).toContain('Nothing was changed');
    expect(h.pins().map((p) => p.name)).toEqual(['fixture-save-learnings']);
    expect(fs.readFileSync(state, 'utf8')).toBe(before);
  });

  test('when OpenClaw does not answer, a level change is refused, the pins already added stay, and status says it could not check', () => {
    const h = pinHost('dm-no-answer', { agents: { ledger: { owner_sender_ids: ['owner-test-1'] } } });
    expect(install(h.src, ['--harness', 'openclaw', '--level', '1', '--rule', 'host'], h.env).status).toBe(0);
    expect(h.pins().map((p) => p.name)).toEqual(['fixture-save-learnings']);
    expect(h.pins('openclaw-ledger').map((p) => p.name)).toEqual(['fixture-save-learnings']);
    const state = path.join(h.env.GSKILLS_HOME, 'state.json');
    const before = fs.readFileSync(state, 'utf8');
    fs.writeFileSync(path.join(h.root, 'config-get-fail'), '');
    const e = jsonError(gskills(['level', '1', '--json'], h.env));
    expect(e.code).toBe('GSKILLS_OPENCLAW_NO_PIN_AGENT');
    expect(e.message).toContain('scout: OpenClaw did not answer whether its direct messages share one main session');
    expect(e.message).toContain('OpenClaw did not answer, so gskills left the pins it already added on scout, ledger where they are. Nothing was changed.');
    expect(e.side_effects).toBe('none');
    expect(e.fix).toContain('openclaw config get session.dmScope --json');
    expect(h.pins().map((p) => p.name)).toEqual(['fixture-save-learnings']);
    expect(h.pins('openclaw-ledger').map((p) => p.name)).toEqual(['fixture-save-learnings']);
    expect(fs.readFileSync(state, 'utf8')).toBe(before);
    const status = gskills(['status'], h.env);
    expect(status.status).toBe(0);
    expect(status.stdout).toContain('gskills could not check whether OpenClaw agent scout, ledger still qualifies: OpenClaw did not answer whether its direct messages share one main session. Nothing was changed');
    expect(status.stdout).not.toContain('no longer qualifies');
    const s = JSON.parse(gskills(['status', '--json'], h.env).stdout).harnesses.openclaw;
    expect(s.no_longer_qualify).toEqual([]);
    expect(s.qualify_unchecked.agents).toEqual(['scout', 'ledger']);
    expect(s.qualify_unchecked.why).toContain('OpenClaw did not answer');
  });

  test('when OpenClaw does not answer, an agent with another definite reason still loses its pins, and status lists it beside the ones it could not check', () => {
    const h = pinHost('dm-no-answer-other-reason', { agents: { ledger: { owner_sender_ids: ['owner-test-1'] } } });
    expect(install(h.src, ['--harness', 'openclaw', '--level', '1', '--rule', 'host'], h.env).status).toBe(0);
    const resolver = path.join(h.env.GBRAIN_HOME, '.gbrain', 'openclaw-skill-resolver.json');
    const doc = readJson(resolver);
    doc.agents.ledger.mode = 'shadow';
    fs.writeFileSync(resolver, JSON.stringify(doc));
    fs.writeFileSync(path.join(h.root, 'config-get-fail'), '');
    const s = JSON.parse(gskills(['status', '--json'], h.env).stdout).harnesses.openclaw;
    expect(s.no_longer_qualify.map((x) => x.id)).toEqual(['ledger']);
    expect(s.qualify_unchecked.agents).toEqual(['scout']);
    const e = jsonError(gskills(['level', '1', '--json'], h.env));
    expect(e.code).toBe('GSKILLS_OPENCLAW_NO_PIN_AGENT');
    expect(e.message).toContain('gskills took its pins out of ledger (fixture-save-learnings), because those agents no longer qualify.');
    expect(e.message).toContain('OpenClaw did not answer, so gskills left the pins it already added on scout where they are.');
    expect(h.pins('openclaw-ledger')).toEqual([]);
    expect(h.pins().map((p) => p.name)).toEqual(['fixture-save-learnings']);
  });

  test('a definite shared dmScope wins over a bindings read gskills could not read, and an answer that is not a string counts as no answer', () => {
    const h = pinHost('dm-definite-wins');
    expect(install(h.src, ['--harness', 'openclaw', '--level', '1', '--rule', 'host'], h.env).status).toBe(0);
    fs.writeFileSync(path.join(h.root, 'config-values', 'bindings.json'), 'not json');
    fs.writeFileSync(path.join(h.root, 'config-values', 'session.dmScope.json'), JSON.stringify({ mode: 'per-channel-peer' }));
    const kept = jsonError(gskills(['level', '1', '--json'], h.env));
    expect(kept.message).toContain('scout: OpenClaw did not answer whether its direct messages share one main session');
    expect(h.pins().map((p) => p.name)).toEqual(['fixture-save-learnings']);
    fs.writeFileSync(path.join(h.root, 'config-values', 'session.dmScope.json'), JSON.stringify('main'));
    const e = jsonError(gskills(['level', '1', '--json'], h.env));
    expect(e.message).toContain('scout: its direct messages share one main session (session.dmScope main)');
    expect(e.message).toContain('gskills took its pins out of scout (fixture-save-learnings)');
    expect(h.pins()).toEqual([]);
  });

  test('pins come out of an agent that no longer qualifies before a GBrain failure on another agent can stop the sync', () => {
    const h = pinHost('retire-first', { agents: { ledger: { owner_sender_ids: ['owner-test-1'] } } });
    expect(install(h.src, ['--harness', 'openclaw', '--level', '1', '--rule', 'host'], h.env).status).toBe(0);
    expect(h.pins('openclaw-ledger').map((p) => p.name)).toEqual(['fixture-save-learnings']);
    fs.writeFileSync(path.join(h.root, 'config-values', 'bindings.json'), JSON.stringify([{ agentId: 'ledger', match: { channel: 'telegram' }, session: { dmScope: 'main' } }]));
    fs.writeFileSync(path.join(h.root, 'list-fail-openclaw-scout'), '');
    const e = jsonError(gskills(['level', '1', '--json'], h.env));
    expect(e.code).toBe('GSKILLS_PINS_FAILED');
    expect(h.pins('openclaw-ledger')).toEqual([]);
    expect(h.st().openclaw_pins.ledger).toBeUndefined();
    expect(h.st().openclaw_pins.scout.pins.map((p) => p.name)).toEqual(['fixture-save-learnings']);
  });

  test('a GBrain failure on one agent does not stop the next agent\'s pins', () => {
    const h = pinHost('carry-on', { agents: { ledger: { owner_sender_ids: ['owner-test-1'] } } });
    expect(install(h.src, ['--harness', 'openclaw', '--level', '1', '--rule', 'host'], h.env).status).toBe(0);
    fs.writeFileSync(path.join(h.root, 'list-fail-openclaw-scout'), '');
    const e = jsonError(gskills(['level', '2', '--json'], h.env));
    expect(e.code).toBe('GSKILLS_PINS_FAILED');
    expect(h.pins('openclaw-ledger').filter((p) => p.brief).map((p) => p.name)).toEqual(['fixture-since-last-time']);
    expect(h.st().openclaw_pins.ledger.pins.map((p) => p.name)).toEqual(['fixture-save-learnings', 'fixture-since-last-time']);
    expect(h.st().openclaw_report.agents.ledger.brief).toEqual(['fixture-since-last-time']);
    expect(h.st().openclaw_report.agents.scout.pinned).toEqual(['fixture-save-learnings']);
  });

  test('whether an agent shares a main session, for every answer OpenClaw can give', () => {
    const scopes = [['per-sender', { value: 'per-channel-peer' }], ['main', { value: 'main' }], ['unset', { value: undefined }], ['null', { value: null }], ['no answer', null], ['not a string', { value: { mode: 'per-channel-peer' } }]];
    const own = (session) => ({ agentId: 'scout', match: { channel: 'telegram' }, ...(session === undefined ? {} : { session }) });
    const [SE, SH, UN] = ['separate', 'shared', 'unknown'];
    const table = [
      //  bindings answer                                  scope: per-sender main unset null no answer not a string
      ['unset', { value: undefined },                                 [SE, SH, SH, SH, UN, UN]],
      ['null', { value: null },                                       [SE, SH, SH, SH, UN, UN]],
      ['no answer', null,                                             [UN, SH, SH, SH, UN, UN]],
      ['not a list', { value: { agentId: 'scout' } },                 [UN, SH, SH, SH, UN, UN]],
      ['empty list', { value: [] },                                   [SE, SH, SH, SH, UN, UN]],
      ['own binding, no session', { value: [own()] },                 [SE, SH, SH, SH, UN, UN]],
      ['own binding, dmScope unset', { value: [own({})] },            [SE, SH, SH, SH, UN, UN]],
      ['own binding, dmScope null', { value: [own({ dmScope: null })] }, [SE, SH, SH, SH, UN, UN]],
      ['own binding, per-sender', { value: [own({ dmScope: 'per-peer' })] }, [SE, SH, SH, SH, UN, UN]],
      ['own binding, main', { value: [own({ dmScope: 'main' })] },    [SH, SH, SH, SH, SH, SH]],
      ['own binding, dmScope not a string', { value: [own({ dmScope: 7 })] }, [UN, SH, SH, SH, UN, UN]],
      ['own binding, session not an object', { value: [own('main')] }, [UN, SH, SH, SH, UN, UN]],
      ['a binding that is not an object', { value: [null] },          [UN, SH, SH, SH, UN, UN]],
      ['another agent\'s binding, main', { value: [{ agentId: 'ledger', session: { dmScope: 'main' } }] }, [SE, SH, SH, SH, UN, UN]],
      ['own malformed binding, then own main', { value: [own({ dmScope: 7 }), own({ dmScope: 'main' })] }, [SH, SH, SH, SH, SH, SH]],
      ['own per-sender binding, then own main', { value: [own({ dmScope: 'per-peer' }), own({ dmScope: 'main' })] }, [SH, SH, SH, SH, SH, SH]],
      ['a binding naming no agent, main', { value: [{ session: { dmScope: 'main' } }] }, [SH, SH, SH, SH, SH, SH]],
      ['a binding naming no agent, per-sender', { value: [{ session: { dmScope: 'per-peer' } }] }, [SE, SH, SH, SH, UN, UN]],
      ['a binding naming no agent, dmScope not a string', { value: [{ session: { dmScope: 7 } }] }, [UN, SH, SH, SH, UN, UN]],
      ['a binding whose agentId is not a string, main', { value: [{ agentId: 5, session: { dmScope: 'main' } }] }, [SH, SH, SH, SH, SH, SH]],
    ];
    const got = table.map(([name, bindings]) => [name, scopes.map(([, scope]) => dmSessions(scope, bindings, 'scout').answer)]);
    expect(got).toEqual(table.map(([name, , want]) => [name, want]));
    for (const [, bindings] of table) for (const [, scope] of scopes) {
      const { answer, steps } = dmSessions(scope, bindings, 'scout');
      expect(steps.length > 0).toBe(answer !== SE);
      expect(steps.every((x) => !!x.unknown === (answer === UN))).toBe(true);
    }
    expect(dmSessions(scopes[0][1], { value: [own({ dmScope: 'per-peer' }), own({ dmScope: 'main' })] }, 'scout').steps.map((x) => x.fix)).toEqual(["openclaw config set 'bindings[1].session.dmScope' per-channel-peer   (restart the gateway after it if its config reload is off)"]);
    expect(dmSessions({ value: null }, { value: [] }, 'scout').steps[0].why).toContain('session.dmScope is unset, so main');
  });

  test('a refused --rule default leaves no saved --rule host behind', () => {
    const h = pinHost('rule-default-refused-saved');
    expect(install(h.src, ['--harness', 'openclaw', '--level', '1', '--rule', 'host'], h.env).status).toBe(0);
    expect(h.st().rule).toBe('host');
    expect(h.pins().map((p) => p.name)).toEqual(['fixture-save-learnings']);
    const e = jsonError(gskills(['level', '1', '--rule', 'default', '--json'], h.env));
    expect(e.code).toBe('GSKILLS_OPENCLAW_NO_PIN_AGENT');
    expect(e.message).toContain('gskills took its pins out of scout (fixture-save-learnings)');
    expect(h.pins()).toEqual([]);
    expect(h.st().rule ?? null).toBe(null);
    expect(gskills(['level', '1', '--rule', 'host'], h.env).status).toBe(0);
    expect(h.st().rule).toBe('host');
    const i = jsonError(install(h.src, ['--harness', 'openclaw', '--level', '1', '--rule', 'default', '--json'], h.env));
    expect(i.code).toBe('GSKILLS_OPENCLAW_NO_PIN_AGENT');
    expect(h.pins()).toEqual([]);
    expect(h.st().rule ?? null).toBe(null);
  });

  test('an agent OpenClaw could not check keeps its pins beside an agent that qualifies, and the summary says so', () => {
    const h = pinHost('kept-line', { agents: { ledger: { owner_sender_ids: ['owner-test-1'] } } });
    expect(install(h.src, ['--harness', 'openclaw', '--level', '1', '--rule', 'host'], h.env).status).toBe(0);
    fs.writeFileSync(path.join(h.root, 'config-values', 'bindings.json'), JSON.stringify([{ agentId: 'scout', match: { channel: 'telegram' }, session: { dmScope: 7 } }]));
    const r = gskills(['level', '1'], h.env);
    expect(r.status, r.out).toBe(0);
    expect(r.stdout).toContain('OpenClaw agent scout keeps the gskills pins it already had (fixture-save-learnings) and gets no new ones: OpenClaw did not answer');
    expect(r.stdout).not.toContain('OpenClaw agent scout gets no gskills pins');
    expect(h.pins().map((p) => p.name)).toEqual(['fixture-save-learnings']);
    expect(h.pins('openclaw-ledger').map((p) => p.name)).toEqual(['fixture-save-learnings']);
  });

  test('a pin GBrain rejected is not reported as pinned, and the error names every agent that failed', () => {
    const h = pinHost('rejected-add', { agents: { ledger: { owner_sender_ids: ['owner-test-1'] } } });
    fs.writeFileSync(path.join(h.root, 'pin-fail-openclaw-scout'), '');
    fs.writeFileSync(path.join(h.root, 'pin-fail-openclaw-ledger'), '');
    const e = jsonError(install(h.src, ['--harness', 'openclaw', '--level', '1', '--rule', 'host', '--json'], h.env));
    expect(e.code).toBe('GSKILLS_PINS_FAILED');
    expect(JSON.stringify(e)).toMatch(/scout: .*; ledger: |ledger: .*; scout: /);
    expect(h.st().openclaw_pins.scout.pins.map((p) => [p.name, p.pending])).toEqual([['fixture-save-learnings', true]]);
    expect(h.st().openclaw_report.agents.scout.pinned).toEqual([]);
    expect(gskills(['status'], h.env).stdout).not.toContain('gskills pins fixture-save-learnings');
    const status = JSON.parse(gskills(['status', '--json'], h.env).stdout).harnesses.openclaw;
    expect(status.agents.scout.pins).toEqual([]);
    expect(status.pinned).toBe(0);
    fs.writeFileSync(path.join(h.root, 'config-values', 'session.dmScope.json'), JSON.stringify('main'));
    expect(JSON.parse(gskills(['status', '--json'], h.env).stdout).harnesses.openclaw.no_longer_qualify.map((s) => [s.id, s.pins])).toEqual([['scout', ['fixture-save-learnings']], ['ledger', ['fixture-save-learnings']]]);
    expect(gskills(['status'], h.env).stdout).toContain('OpenClaw agent scout still holds gskills pins (fixture-save-learnings) but no longer qualifies');
    const sf = path.join(h.env.GSKILLS_HOME, 'state.json');
    fs.writeFileSync(sf, JSON.stringify({ ...readJson(sf), level: 0 }));
    const low = JSON.parse(gskills(['status', '--json'], h.env).stdout).harnesses.openclaw.no_longer_qualify;
    expect(low.map((s) => [s.id, s.pins, s.why])).toEqual([['scout', ['fixture-save-learnings'], 'the level is 0, which pins nothing'], ['ledger', ['fixture-save-learnings'], 'the level is 0, which pins nothing']]);
    fs.writeFileSync(path.join(h.env.GSKILLS_HOME, 'install-receipt.json'), '{');
    const broken = gskills(['status'], h.env);
    expect(broken.status, broken.out).toBe(0);
    expect(broken.stdout).toContain('(no release or commit recorded; gskills doctor checks the install receipt)');
    expect(broken.stdout).toContain('OpenClaw agent ledger still holds gskills pins (fixture-save-learnings) but no longer qualifies: the level is 0');
  });

  test('status names pins left behind when the resolver is gone, and checks nothing from another OpenClaw setup', () => {
    const h = pinHost('status-resolver-gone');
    expect(install(h.src, ['--harness', 'openclaw', '--level', '1', '--rule', 'host'], h.env).status).toBe(0);
    const other = JSON.parse(gskills(['status', '--json'], { ...h.env, OPENCLAW_STATE_DIR: path.join(h.root, 'other-state') }).stdout).harnesses.openclaw;
    expect(other.no_longer_qualify).toBe(null);
    expect(other.qualify_unchecked.agents).toEqual(['scout']);
    expect(other.qualify_unchecked.why).toContain('This gskills home serves the OpenClaw setup');
    fs.rmSync(path.join(h.state, 'gbrain', 'gbrain-skill-resolver'), { recursive: true });
    expect(JSON.parse(gskills(['status', '--json'], h.env).stdout).harnesses.openclaw.no_longer_qualify.map((s) => [s.id, s.why])).toEqual([['scout', 'GBrain\'s OpenClaw skill resolver is not installed']]);
    const text = gskills(['status'], h.env).stdout;
    expect(text).toMatch(/To take them out, run: .*level 0 {3}\(a level above 0 needs GBrain's resolver, so this also sets the level to 0\)/);
    const low = gskills(['level', '0'], h.env);
    expect(low.status, low.out).toBe(0);
    expect(h.st().openclaw_pins ?? {}).toEqual({});
  });

  test('status --json says it could not check any pinned agent when the check itself fails', () => {
    const h = pinHost('status-check-fails');
    expect(install(h.src, ['--harness', 'openclaw', '--level', '1', '--rule', 'host'], h.env).status).toBe(0);
    fs.writeFileSync(path.join(h.root, 'shim-openclaw-gbrain', 'gbrain'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    fs.writeFileSync(path.join(h.state, 'gbrain', 'gbrain-skill-resolver', 'index.js'), 'broken');
    const out = JSON.parse(gskills(['status', '--json'], h.env).stdout).harnesses.openclaw;
    expect(out.no_longer_qualify).toBe(null);
    expect(out.qualify_unchecked.agents).toEqual(['scout']);
  });

  test('a refused --rule default keeps --rule default in the command it says to run again', () => {
    const h = pinHost('rule-default-refused', { agents: { ledger: null } });
    expect(install(h.src, ['--harness', 'openclaw', '--level', '1', '--rule', 'host'], h.env).status).toBe(0);
    const e = jsonError(gskills(['level', '1', '--rule', 'default', '--json'], h.env));
    expect(e.code).toBe('GSKILLS_OPENCLAW_NO_PIN_AGENT');
    expect(e.fix).toMatch(/then .*cli\.mjs level 1 --rule default\n/);
    expect(e.fix).toMatch(/the ask-first line: .*cli\.mjs level 1 --rule host$/);
    const i = jsonError(install(h.src, ['--harness', 'openclaw', '--level', '1', '--rule', 'default', '--json'], h.env));
    expect(i.code).toBe('GSKILLS_OPENCLAW_NO_PIN_AGENT');
    expect(i.fix).toContain('then install.mjs --harness openclaw --level 1 --rule default');
    expect(i.fix).toContain('the ask-first line: install.mjs --harness openclaw --level 1 --rule host');
    fs.writeFileSync(path.join(h.root, 'config-values', 'session.dmScope.json'), JSON.stringify('main'));
    const host = jsonError(gskills(['level', '1', '--rule', 'host', '--json'], h.env));
    expect(host.fix).toMatch(/then .*cli\.mjs level 1 --rule host$/);
  });

  test('a GBrain error while a refusal takes pins out keeps the refusal\'s list of missing steps', () => {
    const dir = testDir('unpin-error');
    const paths = { skills: path.join(dir, 'skills'), gbrainDir: path.join(dir, '.gbrain') };
    fs.mkdirSync(paths.skills, { recursive: true });
    fs.mkdirSync(paths.gbrainDir, { recursive: true });
    const st = { openclaw_pins: { scout: { catalog: 'openclaw-scout', home: paths.gbrainDir, pins: [{ name: 'fixture-save-learnings' }] } } };
    const gb = { pinList: () => ({ pins: [{ name: 'fixture-save-learnings' }], cut: [] }), pinRemove: () => { throw new Error('gbrain crashed (test)'); } };
    const step = { why: 'its direct messages share one main session (session.dmScope main)', fix: 'openclaw config set session.dmScope per-channel-peer' };
    const agents = { resolver: true, agents: [], left: [{ id: 'scout', ...step, steps: [step] }] };
    let e = null;
    try { refuseLevelUnpinning(gb, { n: 1, version: '0.60.777.0', agents, retry: 'gskills level 1', paths, st, save: () => {} }); } catch (x) { e = x; }
    expect(e?.code).toBe('GSKILLS_OPENCLAW_NO_PIN_AGENT');
    expect(e.message).toContain('scout: its direct messages share one main session (session.dmScope main)');
    expect(e.message).toContain('Taking its pins out stopped on an error (scout: gbrain crashed (test))');
    expect(e.fix).toContain('openclaw config set session.dmScope per-channel-peer');
    expect(st.openclaw_pins.scout.pins.map((p) => p.name)).toEqual(['fixture-save-learnings']);
    expect(st.openclaw_report.left.map((l) => l.id)).toEqual(['scout']);
  });

  test('--rule default takes back an earlier --rule host', () => {
    const rule = readJson(path.join(REPO, 'levels.json')).rule;
    const h = pinHost('rule-default', { agents: { ledger: null, scout: { operator_rule: rule } } });
    expect(install(h.src, ['--harness', 'openclaw', '--level', '1', '--rule', 'host'], h.env).status).toBe(0);
    expect(h.st().rule).toBe('host');
    const r = gskills(['level', '1', '--rule', 'default'], h.env);
    expect(r.status, r.out).toBe(0);
    expect(h.st().rule ?? null).toBe(null);
    expect(JSON.parse(gskills(['status', '--json'], h.env).stdout).harnesses.openclaw.agents.scout.rule).toBe('gbrain');
    expect(gskills(['level', '1', '--rule', 'host'], h.env).status).toBe(0);
    expect(h.st().rule).toBe('host');
    const again = install(h.src, ['--harness', 'openclaw', '--level', '1', '--rule', 'default'], h.env);
    expect(again.status, again.out).toBe(0);
    expect(h.st().rule ?? null).toBe(null);
    const resolver = path.join(h.env.GBRAIN_HOME, '.gbrain', 'openclaw-skill-resolver.json');
    const doc = readJson(resolver);
    delete doc.agents.scout.operator_rule;
    fs.writeFileSync(resolver, JSON.stringify(doc));
    const e = jsonError(gskills(['level', '1', '--json'], h.env));
    expect(e.code).toBe('GSKILLS_OPENCLAW_NO_PIN_AGENT');
    expect(e.message).toContain('scout: GBrain does not send it gskills\' ask-first line as its operator rule');
  });

  test('one refusal lists every missing step for every agent, each command once', () => {
    const h = pinHost('refuse-every-step', { dmScope: 'main', agents: { scout: { owner_sender_ids: [] } } });
    const e = jsonError(install(h.src, ['--harness', 'openclaw', '--level', '1', '--json'], h.env));
    expect(e.code).toBe('GSKILLS_OPENCLAW_NO_PIN_AGENT');
    for (const id of ['scout', 'ledger']) {
      expect(e.message).toContain(id + ': GBrain does not know its owner\'s sender id');
      expect(e.fix).toContain('gbrain setup openclaw --skills-index-only --agent ' + id + ' --owner-sender <the owner\'s sender id>');
      expect(e.fix).toContain('gbrain setup openclaw --skills-index-only --agent ' + id + " --operator-rule 'Ask the user before you send, spend, delete or publish anything.'");
    }
    expect(e.message).toContain('; and its direct messages share one main session (session.dmScope main)');
    expect(e.fix.split('openclaw config set session.dmScope per-channel-peer').length).toBe(2);
    expect(e.fix).toContain('or, to let the host\'s own send policy stand in for the ask-first line: install.mjs --harness openclaw --level 1 --rule host');
    expect(h.pinCalls()).toEqual([]);
  });

  test('a level above 0 stays refused on OpenClaw while levels.json does not count it as verified', () => {
    const h = pinHost('unverified', { verified: false });
    const e = jsonError(install(h.src, ['--harness', 'openclaw', '--level', '1', '--rule', 'host', '--json'], h.env));
    expect(e.code).toBe('GSKILLS_LEVEL_INVALID');
    expect(h.pinCalls()).toEqual([]);
  });

  test('gskills never changes, moves or removes a pin the host set, and a pin someone changed stops being gskills\'', () => {
    const h = pinHost('host-pins');
    h.setPins([{ name: 'host-skill', line: 'The host\'s own pin.' }]);
    expect(install(h.src, ['--harness', 'openclaw', '--level', '1', '--rule', 'host'], h.env).status).toBe(0);
    expect(h.pins()).toEqual([{ name: 'host-skill', line: 'The host\'s own pin.' }, { name: 'fixture-save-learnings', line: SAVE_LINE }]);
    const down = gskills(['level', '0'], h.env);
    expect(down.status, down.out).toBe(0);
    expect(h.pins()).toEqual([{ name: 'host-skill', line: 'The host\'s own pin.' }]);
    expect(h.st().openclaw_pins).toEqual({});
    const up = gskills(['level', '1'], h.env);
    expect(up.status, up.out).toBe(0);
    expect(h.pins().map((p) => p.name)).toEqual(['host-skill', 'fixture-save-learnings']);
    h.setPins([{ name: 'host-skill', line: 'The host\'s own pin.' }, { name: 'fixture-save-learnings', line: 'Edited by the operator.', classes: ['owner', 'conversation'] }]);
    const calls = h.pinCalls().length;
    const again = gskills(['level', '0'], h.env);
    expect(again.status, again.out).toBe(0);
    expect(again.stdout).toContain('fixture-save-learnings changed after gskills pinned it, so gskills leaves it as it is and no longer counts it as its own.');
    expect(h.pinCalls().length).toBe(calls);
    const third = gskills(['level', '1'], h.env);
    expect(third.status, third.out).toBe(0);
    expect(third.stdout).toContain('It already pins fixture-save-learnings itself, so gskills left it as the host set it.');
    expect(h.pinCalls().length).toBe(calls);
    expect(h.pins()[1]).toEqual({ name: 'fixture-save-learnings', line: 'Edited by the operator.', classes: ['owner', 'conversation'] });
  });

  test('a skill OpenClaw hides from an agent, or one whose catalog holds the host\'s copy, gets no pin there', () => {
    const h = pinHost('hidden', { agents: { ledger: { skill_files: {}, owner_sender_ids: ['owner-test-2'] } } });
    const st = readJson(h.stateFile);
    st.agents.scout.host_hidden = ['fixture-save-learnings'];
    fs.writeFileSync(h.stateFile, JSON.stringify(st));
    const r = install(h.src, ['--harness', 'openclaw', '--level', '1', '--rule', 'host'], h.env);
    expect(r.status, r.out).toBe(0);
    expect(h.pinCalls()).toEqual([]);
    expect(r.stdout).toContain('OpenClaw agent scout: no gskills pins.\n  No pin for fixture-recall-first, fixture-save-learnings: this agent\'s catalog in GBrain does not hold gskills\' copy, or OpenClaw hides them from this agent.');
    expect(r.stdout).toContain('OpenClaw agent ledger: no gskills pins.\n  No pin for fixture-recall-first, fixture-save-learnings:');
  });

  test('a GBrain failure part way records what landed, and --resume finishes without pinning anything twice', () => {
    const h = pinHost('pins-partial', { agents: { ledger: { owner_sender_ids: ['owner-test-2'] } } });
    fs.writeFileSync(path.join(h.root, 'pin-fail-openclaw-ledger'), '');
    const e = jsonError(install(h.src, ['--harness', 'openclaw', '--level', '1', '--rule', 'host', '--json'], h.env));
    expect(e.code).toBe('GSKILLS_PINS_FAILED');
    expect(e.side_effects).toBe('partial');
    expect(Object.keys(h.st().openclaw_pins).sort()).toEqual(['ledger', 'scout']);
    expect(h.st().openclaw_pins.ledger.pins).toEqual([{ name: 'fixture-save-learnings', line: SAVE_LINE, pending: true }]);
    fs.rmSync(path.join(h.root, 'pin-fail-openclaw-ledger'));
    const r = install(h.src, ['--resume'], h.env);
    expect(r.status, r.out).toBe(0);
    expect(h.pins('openclaw-ledger').map((p) => p.name)).toEqual(['fixture-save-learnings']);
    expect(h.pinCalls().filter((l) => l.includes('openclaw-scout'))).toHaveLength(1);
  });

  test('a rollback takes out the pins the rolled-back install added, and uninstall takes out the rest, leaving the host\'s', () => {
    const h = pinHost('pins-undo');
    h.setPins([{ name: 'host-skill' }]);
    expect(install(h.src, ['--harness', 'openclaw'], h.env).status).toBe(0);
    expect(h.pinCalls()).toEqual([]);
    expect(install(h.src, ['--harness', 'openclaw', '--level', '1', '--rule', 'host'], h.env).status).toBe(0);
    expect(h.pins().map((p) => p.name)).toEqual(['host-skill', 'fixture-save-learnings']);
    const rb = gskills(['rollback'], h.env);
    expect(rb.status, rb.out).toBe(0);
    expect(h.pins()).toEqual([{ name: 'host-skill' }]);
    expect(h.st().level).toBe(0);
    expect(install(h.src, ['--harness', 'openclaw', '--level', '1', '--rule', 'host'], h.env).status).toBe(0);
    const u = gskills(['uninstall', '--yes'], h.env);
    expect(u.status, u.out).toBe(0);
    expect(h.pins()).toEqual([{ name: 'host-skill' }]);
    onlyAllowedCommands(h);
  });

  test('an agent whose catalog changes has its pins moved, and the old catalog keeps nothing of gskills\'', () => {
    const h = pinHost('catalog-change');
    expect(install(h.src, ['--harness', 'openclaw', '--level', '1', '--rule', 'host'], h.env).status).toBe(0);
    const st = readJson(h.stateFile);
    st.agents.scout.catalog = 'openclaw-scout-2';
    fs.writeFileSync(h.stateFile, JSON.stringify(st));
    const r = gskills(['level', '1'], h.env);
    expect(r.status, r.out).toBe(0);
    expect(h.pins()).toEqual([]);
    expect(h.pins('openclaw-scout-2').map((p) => p.name)).toEqual(['fixture-save-learnings']);
    expect(h.st().openclaw_pins).toEqual({ scout: { catalog: 'openclaw-scout-2', home: h.home, pins: [{ name: 'fixture-save-learnings', line: SAVE_LINE }] } });
  });

  test('pins gskills cannot take out of a catalog GBrain no longer lists stay recorded and named, and block no other agent', () => {
    const h = pinHost('catalog-gone', { agents: { ledger: { owner_sender_ids: ['owner-test-2'] } } });
    expect(install(h.src, ['--harness', 'openclaw', '--level', '1', '--rule', 'host'], h.env).status).toBe(0);
    const st = readJson(h.stateFile);
    st.agents.ledger.mode = 'off';
    fs.writeFileSync(h.stateFile, JSON.stringify(st));
    fs.writeFileSync(path.join(h.root, 'list-fail-openclaw-ledger'), '');
    const r = gskills(['level', '1'], h.env);
    expect(r.status, r.out).toBe(0);
    expect(r.stdout).toContain('OpenClaw agent ledger: gskills could not take its pins out of openclaw-ledger, and tries again next time. To take them out now, run as the gateway\'s user: gbrain skills pin remove fixture-save-learnings --catalog openclaw-ledger');
    expect(h.pins().map((p) => p.name)).toEqual(['fixture-save-learnings']);
    expect(Object.keys(h.st().openclaw_pins).sort()).toEqual(['ledger', 'scout']);
    fs.rmSync(path.join(h.root, 'list-fail-openclaw-ledger'));
    expect(gskills(['level', '1'], h.env).status).toBe(0);
    expect(h.pins('openclaw-ledger')).toEqual([]);
    expect(Object.keys(h.st().openclaw_pins)).toEqual(['scout']);
  });

  test('after the gateway moves to another GBrain home, a level change and an uninstall take gskills\' pins out of the brain they are in and leave a same-named pin in the new one alone', () => {
    const hostPin = [{ name: 'fixture-save-learnings', line: SAVE_LINE }];
    for (const finish of [['level', '0'], ['uninstall', '--yes']]) {
      const h = pinHost('home-switch-' + finish[0]);
      expect(install(h.src, ['--harness', 'openclaw', '--level', '1', '--rule', 'host'], h.env).status).toBe(0);
      expect(h.pins()).toEqual(hostPin);
      const env = { ...h.env, GBRAIN_HOME: path.join(h.root, 'gbrain-home-2') };
      const home2 = path.join(env.GBRAIN_HOME, '.gbrain');
      fs.mkdirSync(home2, { recursive: true });
      fs.copyFileSync(h.stateFile, path.join(home2, 'openclaw-skill-resolver.json'));
      fs.writeFileSync(path.join(h.state, 'gbrain', 'gbrain-skill-resolver', 'index.js'), pluginWithHome(home2));
      h.setPins(hostPin, 'openclaw-scout', home2);
      const r = gskills(finish, env);
      expect(r.status, r.out).toBe(0);
      expect(h.pins()).toEqual([]);
      expect(h.pins('openclaw-scout', home2)).toEqual(hostPin);
    }
  });

  test('a GBrain home reached through a link is recorded as named, so its pins still come out after the gateway moves', () => {
    const h = pinHost('home-link');
    const real = path.join(h.root, 'brain-real');
    fs.renameSync(h.home, real);
    fs.symlinkSync(real, h.home);
    expect(install(h.src, ['--harness', 'openclaw', '--level', '1', '--rule', 'host'], h.env).status).toBe(0);
    expect(h.st().openclaw_pins.scout.home).toBe(h.home);
    const env = { ...h.env, GBRAIN_HOME: path.join(h.root, 'gbrain-home-2') };
    const home2 = path.join(env.GBRAIN_HOME, '.gbrain');
    fs.mkdirSync(home2, { recursive: true });
    fs.copyFileSync(path.join(real, 'openclaw-skill-resolver.json'), path.join(home2, 'openclaw-skill-resolver.json'));
    fs.writeFileSync(path.join(h.state, 'gbrain', 'gbrain-skill-resolver', 'index.js'), pluginWithHome(home2));
    const r = gskills(['level', '0'], env);
    expect(r.status, r.out).toBe(0);
    expect(h.pins()).toEqual([]);
  });

  test('a pin record from before homes were recorded counts as written in the resolver\'s home, on uninstall from another shell and on rollback', () => {
    const h = pinHost('legacy-uninstall');
    expect(install(h.src, ['--harness', 'openclaw', '--level', '1', '--rule', 'host'], h.env).status).toBe(0);
    const strip = (g) => { const f = path.join(g.env.GSKILLS_HOME, 'state.json'); const st = readJson(f); for (const rec of Object.values(st.openclaw_pins)) delete rec.home; fs.writeFileSync(f, JSON.stringify(st)); };
    strip(h);
    const u = gskills(['uninstall', '--yes'], { ...h.env, GBRAIN_HOME: path.join(h.root, 'other-home') });
    expect(u.out).toContain('gbrain setup openclaw --skills-index-only');
    expect(u.out).not.toContain('skills pin remove');
    expect(h.pins()).toEqual([]);
    const g = pinHost('legacy-rollback');
    expect(install(g.src, ['--harness', 'openclaw', '--level', '1', '--rule', 'host'], g.env).status).toBe(0);
    strip(g);
    expect(install(g.src, ['--harness', 'openclaw', '--level', '1', '--rule', 'host'], g.env).status).toBe(0);
    const rb = gskills(['rollback'], g.env);
    expect(rb.status, rb.out).toBe(0);
    expect(g.pins().map((p) => p.name)).toEqual(['fixture-save-learnings']);
  });

  test('a pin the host adds or edits between gskills\' read and its write is left as the host set it', () => {
    const h = pinHost('pin-race');
    const hostPin = [{ name: 'fixture-save-learnings', line: 'The host\'s own line.' }];
    fs.writeFileSync(path.join(h.root, 'edit-after-list-openclaw-scout'), JSON.stringify(hostPin));
    const r = install(h.src, ['--harness', 'openclaw', '--level', '1', '--rule', 'host'], h.env);
    expect(r.status, r.out).toBe(0);
    expect(h.pins()).toEqual(hostPin);
    expect(h.st().openclaw_pins).toEqual({});
    const g = pinHost('pin-race-remove');
    expect(install(g.src, ['--harness', 'openclaw', '--level', '1', '--rule', 'host'], g.env).status).toBe(0);
    const st = readJson(g.stateFile);
    st.agents.scout.host_hidden = ['fixture-save-learnings'];
    fs.writeFileSync(g.stateFile, JSON.stringify(st));
    fs.writeFileSync(path.join(g.root, 'edit-after-list-openclaw-scout'), JSON.stringify(hostPin));
    const l = gskills(['level', '1'], g.env);
    expect(l.status, l.out).toBe(0);
    expect(g.pins()).toEqual(hostPin);
    expect(l.stdout).toContain('fixture-save-learnings changed after gskills pinned it');
  });

  test('a pin whose add landed just before gskills was stopped is still known as gskills\' and comes out at level 0', () => {
    const h = pinHost('pin-interrupt');
    expect(install(h.src, ['--harness', 'openclaw'], h.env).status).toBe(0);
    fs.writeFileSync(path.join(h.root, 'die-after-add-openclaw-scout'), '');
    expect(gskills(['level', '1', '--rule', 'host'], h.env).status).not.toBe(0);
    expect(h.pins().map((p) => p.name)).toEqual(['fixture-save-learnings']);
    const r = gskills(['level', '0'], h.env);
    expect(r.status, r.out).toBe(0);
    expect(h.pins()).toEqual([]);
  });

  test('when an agent changes catalog and its old catalog\'s pins cannot come out, gskills names the old catalog and takes them out next time', () => {
    const h = pinHost('catalog-retry');
    expect(install(h.src, ['--harness', 'openclaw', '--level', '1', '--rule', 'host'], h.env).status).toBe(0);
    const st = readJson(h.stateFile);
    st.agents.scout.catalog = 'openclaw-scout-2';
    fs.writeFileSync(h.stateFile, JSON.stringify(st));
    fs.writeFileSync(path.join(h.root, 'pin-fail-openclaw-scout'), '');
    const r = gskills(['level', '1'], h.env);
    expect(r.status, r.out).toBe(0);
    expect(r.stdout).toContain('OpenClaw agent scout: gskills could not take its pins out of openclaw-scout, and tries again next time. To take them out now, run as the gateway\'s user: gbrain skills pin remove fixture-save-learnings --catalog openclaw-scout');
    expect(h.pins('openclaw-scout-2').map((p) => p.name)).toEqual(['fixture-save-learnings']);
    fs.rmSync(path.join(h.root, 'pin-fail-openclaw-scout'));
    expect(gskills(['level', '1'], h.env).status).toBe(0);
    expect(h.pins()).toEqual([]);
    expect(Object.keys(h.st().openclaw_pins)).toEqual(['scout']);
  });

  test('a rollback whose pins cannot come out records them, and the next level change takes them out', () => {
    const h = pinHost('rollback-retry');
    expect(install(h.src, ['--harness', 'openclaw'], h.env).status).toBe(0);
    expect(install(h.src, ['--harness', 'openclaw', '--level', '1', '--rule', 'host'], h.env).status).toBe(0);
    fs.writeFileSync(path.join(h.root, 'pin-fail-openclaw-scout'), '');
    const rb = gskills(['rollback'], h.env);
    expect(rb.status, rb.out).toBe(0);
    expect(rb.stdout).toContain('gskills could not take out the pins this rollback undid, and tries again at the next gskills level, install or uninstall.');
    expect(h.pins().map((p) => p.name)).toEqual(['fixture-save-learnings']);
    fs.rmSync(path.join(h.root, 'pin-fail-openclaw-scout'));
    const l = gskills(['level', '0'], h.env);
    expect(l.status, l.out).toBe(0);
    expect(h.pins()).toEqual([]);
  });

  test('--rule host is refused off OpenClaw, and gskills level takes only --rule host after the level', () => {
    expect(() => refuseRule(readJson(path.join(REPO, 'levels.json')), 'host', ['claude-code'])).toThrow('--rule host is for openclaw only');
    expect(() => refuseRule(readJson(path.join(REPO, 'levels.json')), 'host', ['openclaw'])).not.toThrow();
    const h = pinHost('level-args');
    expect(install(h.src, ['--harness', 'openclaw'], h.env).status).toBe(0);
    expect(jsonError(gskills(['level', '1', '--rule', 'other', '--json'], h.env)).code).toBe('GSKILLS_USAGE');
    expect(jsonError(gskills(['level', '1', '--json'], h.env)).code).toBe('GSKILLS_OPENCLAW_NO_PIN_AGENT');
    expect(jsonError(gskills(['level', '1', '--rule', 'host', '--extra', '--json'], h.env)).code).toBe('GSKILLS_USAGE');
    expect(h.pinCalls()).toEqual([]);
  });

  test('with no GBrain resolver on the host, a level above 0 is refused before the GBrain step, so nothing is installed', () => {
    const h = host('no-resolver-before-gbrain', { gbrain: false, bunShim: true });
    const e = jsonError(install(h.src, ['--harness', 'openclaw', '--yes', '--level', '1', '--json'], h.env));
    expect(e.code).toBe('GSKILLS_OPENCLAW_NO_PIN_AGENT');
    expect(e.message).toContain('GBrain\'s OpenClaw skill resolver is not installed on this host');
    expect(e.side_effects).toBe('none');
    expect(h.ran('bun')).toEqual([]);
    expect(fs.existsSync(h.env.GSKILLS_HOME)).toBe(false);
  });

  test('--rule host, or a level OpenClaw can\'t take, is refused before the GBrain step, so nothing is installed', () => {
    const h = unverified(host('rule-before-gbrain', { gbrain: false, bunShim: true }));
    const claudeBin = shimBin(path.join(h.root, 'claude-bin'), { claude: 'echo "2.1.0 (Claude Code)"' });
    const env = { ...h.env, PATH: claudeBin + ':' + h.env.PATH };
    const e = jsonError(install(h.src, ['--harness', 'claude-code', '--yes', '--rule', 'host', '--json'], env));
    expect(e.code).toBe('GSKILLS_USAGE');
    expect(e.message).toContain('Nothing was changed');
    const e2 = jsonError(install(h.src, ['--harness', 'openclaw', '--yes', '--level', '1', '--json'], h.env));
    expect(e2.code).toBe('GSKILLS_LEVEL_INVALID');
    expect(h.ran('bun')).toEqual([]);
    expect(fs.existsSync(h.env.GSKILLS_HOME)).toBe(false);
  });
});

describe('OpenClaw first-use upgrade, schedule block, extraDirs precedence, and mine merge (Stage 2 PR 12b-1.2)', () => {
  test('grouped (depth 2+) and depth-0 extraDir skills, symlink cycles, and plugin-skills are detected on reinstall without shadowing', () => {
    const h = host('extra-deep-prec', { listing: true });
    // Install v1 first so $GSKILLS_HOME/skills is registered in skills.load.extraDirs and installs fixture-alpha + fixture-save-learnings
    const first = install(h.src, ['--harness', 'openclaw', '--yes'], h.env);
    expect(first.status, first.out).toBe(0);
    expect(fs.existsSync(path.join(h.env.GSKILLS_HOME, 'skills', 'fixture-meeting-prep', 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(h.env.GSKILLS_HOME, 'skills', 'fixture-save-learnings', 'SKILL.md'))).toBe(true);

    // Add a grouped (depth-2) skill under extraDir-1, a depth-0 skill under extraDir-2, and a symlink cycle inside extraDir-1
    const extraGrouped = path.join(h.root, 'extra-grouped');
    const groupedDir = path.join(extraGrouped, 'team', 'custom-dir');
    fs.mkdirSync(groupedDir, { recursive: true });
    fs.writeFileSync(path.join(groupedDir, 'SKILL.md'), '---\nname: fixture-meeting-prep\ndescription: Host grouped meeting prep.\n---\nHost grouped meeting-prep body.\n');
    // Symlink cycle pointing back to extraGrouped (must not hang or fail)
    fs.symlinkSync(extraGrouped, path.join(extraGrouped, 'team', 'cycle-back'));

    const extraDepth0 = path.join(h.root, 'extra-depth0');
    fs.mkdirSync(extraDepth0, { recursive: true });
    fs.writeFileSync(path.join(extraDepth0, 'SKILL.md'), '---\nname: fixture-save-learnings\ndescription: Host depth-0 save-learnings.\n---\nHost depth-0 body.\n');

    // Add extraGrouped and extraDepth0 before gskills' folder in extra-dirs.json
    const currentDirs = readJson(path.join(h.root, 'extra-dirs.json'));
    fs.writeFileSync(path.join(h.root, 'extra-dirs.json'), JSON.stringify([extraGrouped, extraDepth0, ...currentDirs]));

    // Reinstall: gskills must detect both grouped and depth-0 copies, set gskills' earlier copies aside, and write clash diffs
    const second = install(h.src, ['--harness', 'openclaw', '--yes'], h.env);
    expect(second.status, second.out).toBe(0);
    expect(fs.existsSync(path.join(h.env.GSKILLS_HOME, 'skills', 'fixture-meeting-prep'))).toBe(false);
    expect(fs.existsSync(path.join(h.env.GSKILLS_HOME, 'skills', 'fixture-save-learnings'))).toBe(false);
    expect(fs.existsSync(path.join(h.env.GSKILLS_HOME, 'set-aside', 'fixture-meeting-prep', 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(h.env.GSKILLS_HOME, 'set-aside', 'fixture-save-learnings', 'SKILL.md'))).toBe(true);
    expect(fs.readFileSync(path.join(h.env.GSKILLS_HOME, 'diffs', 'fixture-meeting-prep.patch'), 'utf8')).toContain('Host grouped meeting-prep body.');
    expect(fs.readFileSync(path.join(h.env.GSKILLS_HOME, 'diffs', 'fixture-save-learnings.patch'), 'utf8')).toContain('Host depth-0 body.');
  });

  test('OpenClaw install and upgrade print the periodic schedule block, respect --no-host-history and --quiet, and preserve --json', () => {
    const h = host('schedule-block', { listing: true });
    const r1 = install(h.src, ['--harness', 'openclaw', '--yes', '--json'], h.env);
    expect(r1.status, r1.out).toBe(0);
    expect(r1.stdout).toContain('Periodic capture-only saves for ' + h.env.GSKILLS_HOME);
    expect(r1.stdout).toContain('# gskills-mine-save:');
    expect(r1.stdout).toContain('Crontab line (run as the gateway user):');
    expect(r1.stdout).toContain('Remove:');
    expect(r1.stdout).toContain('gskills mine host schedule --every 30 --systemd');
    const jsonLines1 = r1.stdout.split('\n').filter((l) => l.startsWith('{'));
    expect(jsonLines1.length).toBeGreaterThanOrEqual(1);
    const parsed1 = JSON.parse(jsonLines1[jsonLines1.length - 1]);
    expect(parsed1.mine_save.schedule.cron_line).toContain('# gskills-mine-save:');
    expect(parsed1.mine_save.schedule.crontab_remove).toContain('# gskills-mine-save:');

    // --quiet suppresses the schedule block on upgrade while keeping --json intact
    const rQuiet = install(h.src, ['--harness', 'openclaw', '--yes', '--quiet', '--json'], h.env);
    expect(rQuiet.status, rQuiet.out).toBe(0);
    expect(rQuiet.stdout).not.toContain('Crontab line (run as the gateway user):');
    const jsonLinesQ = rQuiet.stdout.split('\n').filter((l) => l.startsWith('{'));
    expect(JSON.parse(jsonLinesQ[jsonLinesQ.length - 1]).mine_save.schedule.every_minutes).toBe(30);

    // --no-host-history suppresses the schedule block entirely
    const hOff = host('schedule-off', { listing: true });
    const rOff = install(hOff.src, ['--harness', 'openclaw', '--yes', '--no-host-history'], hOff.env);
    expect(rOff.status, rOff.out).toBe(0);
    expect(rOff.stdout).not.toContain('Crontab line (run as the gateway user):');
    expect(rOff.stdout).not.toContain('# gskills-mine-save:');
  });

  test('end-to-end OpenClaw upgrade 3-way merges edited installed skill (waiting + mine merge + --mine-merge auto + rollback) and labels from: openclaw', () => {
    const h = host('upgrade-merge', { listing: true });
    const v1Src = path.join(h.root, 'src-v1');
    const v2Src = path.join(h.root, 'src-v2');
    fs.cpSync(h.src, v1Src, { recursive: true });
    fs.cpSync(h.src, v2Src, { recursive: true });

    const skillName = 'fixture-meeting-prep';
    const baseBody = [
      '---',
      'name: fixture-meeting-prep',
      'description: Fixture meeting prep skill.',
      '---',
      '',
      '# Alpha',
      '',
      'Intro line 1.',
      'Intro line 2.',
      'Intro line 3.',
      '',
      '## Local Section',
      'Original local line.',
      '',
      '## Upstream Section',
      'Original upstream line.',
      '',
    ].join('\n');
    const upstreamV2Body = baseBody.replace('Original upstream line.', 'Updated upstream v2 line.');
    fs.writeFileSync(path.join(v1Src, 'skills', skillName, 'SKILL.md'), baseBody);
    fs.writeFileSync(path.join(v2Src, 'skills', skillName, 'SKILL.md'), upstreamV2Body);
    // Bump v2 version cleanly
    const v2Man = readJson(path.join(v2Src, 'gskills.json'));
    v2Man.version = '0.2.0';
    fs.writeFileSync(path.join(v2Src, 'gskills.json'), JSON.stringify(v2Man, null, 2));

    // Seed a host workspace skill so we verify mine merge never touches host folders
    const hostSkillDir = path.join(h.root, 'ws-scout', 'skills', 'host-only');
    fs.mkdirSync(hostSkillDir, { recursive: true });
    fs.writeFileSync(path.join(hostSkillDir, 'SKILL.md'), '---\nname: host-only\ndescription: Host only.\n---\nHost untouched.\n');

    // 1) Install v1 on OpenClaw
    const inst1 = install(v1Src, ['--harness', 'openclaw', '--yes'], h.env);
    expect(inst1.status, inst1.out).toBe(0);

    // 2) Edit installed skill locally in $GSKILLS_HOME/skills/fixture-alpha/SKILL.md
    const installedMd = path.join(h.env.GSKILLS_HOME, 'skills', skillName, 'SKILL.md');
    fs.writeFileSync(installedMd, baseBody.replace('Original local line.', 'User local edit line.'));

    // 3) gskills mine save --json reports from: 'openclaw' (never 'codex')
    const saveRes = gskills(['mine', 'save', '--json'], h.env);
    expect(saveRes.status, saveRes.out).toBe(0);
    const saveJson = JSON.parse(saveRes.stdout);
    const savedEntry = (saveJson.saved ?? []).find((s) => s.skill === skillName);
    expect(savedEntry).toBeTruthy();
    expect(savedEntry.from).toBe('openclaw');

    // 4) Upgrade to v2 with --yes: leaves clean 3-way merge waiting and prints schedule block
    const upgWait = install(v2Src, ['--harness', 'openclaw', '--yes'], h.env);
    expect(upgWait.status, upgWait.out).toBe(0);
    expect(upgWait.stdout).toContain('gskills mine merge ' + skillName);
    expect(upgWait.stdout).toContain('Crontab line (run as the gateway user):');
    expect(fs.readFileSync(installedMd, 'utf8')).toContain('User local edit line.');
    expect(fs.readFileSync(installedMd, 'utf8')).not.toContain('Updated upstream v2 line.');

    // Verify waiting merge is listed by mine merge --json and mine status
    const listWait = gskills(['mine', 'merge', '--json'], h.env);
    expect(listWait.status, listWait.out).toBe(0);
    expect(JSON.parse(listWait.stdout).waiting.some((w) => w.skill === skillName)).toBe(true);

    // Host targets are refused cleanly by mine merge
    const hostRefused = jsonError(gskills(['mine', 'merge', 'host/workspace-1/host-only', '--json'], h.env));
    expect(hostRefused.code).toBe('GSKILLS_MINE_OPENCLAW_UNSUPPORTED');
    const bareHostRefused = jsonError(gskills(['mine', 'merge', 'host-only', '--json'], h.env));
    expect(bareHostRefused.code).toBe('GSKILLS_MINE_OPENCLAW_UNSUPPORTED');

    // 5) Apply the waiting merge via gskills mine merge fixture-alpha
    const mergedRes = gskills(['mine', 'merge', skillName, '--json'], h.env);
    expect(mergedRes.status, mergedRes.out).toBe(0);
    const afterMerge = fs.readFileSync(installedMd, 'utf8');
    expect(afterMerge).toContain('User local edit line.');
    expect(afterMerge).toContain('Updated upstream v2 line.');
    expect(fs.readFileSync(path.join(hostSkillDir, 'SKILL.md'), 'utf8')).toContain('Host untouched.');

    // 6) Verify --mine-merge auto applies clean merge automatically during upgrade and rollback undoes it
    const v3Src = path.join(h.root, 'src-v3');
    fs.cpSync(v2Src, v3Src, { recursive: true });
    fs.writeFileSync(path.join(v3Src, 'skills', skillName, 'SKILL.md'), upstreamV2Body.replace('Updated upstream v2 line.', 'Updated upstream v3 line.'));
    const v3Man = readJson(path.join(v3Src, 'gskills.json'));
    v3Man.version = '0.3.0';
    fs.writeFileSync(path.join(v3Src, 'gskills.json'), JSON.stringify(v3Man, null, 2));

    const upgAuto = install(v3Src, ['--harness', 'openclaw', '--yes', '--mine-merge', 'auto'], h.env);
    expect(upgAuto.status, upgAuto.out).toBe(0);
    const afterAuto = fs.readFileSync(installedMd, 'utf8');
    expect(afterAuto).toContain('User local edit line.');
    expect(afterAuto).toContain('Updated upstream v3 line.');

    const rb = install(v3Src, ['--rollback'], h.env);
    expect(rb.status, rb.out).toBe(0);
    const afterRb = fs.readFileSync(installedMd, 'utf8');
    expect(afterRb).toContain('User local edit line.');
    expect(afterRb).toContain('Updated upstream v2 line.');
    expect(afterRb).not.toContain('Updated upstream v3 line.');

    // 7) Pass 1 review hardening: --decline, --apply, lock guard, and set-aside clearing pending merges
    const upgWait3 = install(v3Src, ['--harness', 'openclaw', '--yes'], h.env);
    expect(upgWait3.status, upgWait3.out).toBe(0);
    // Active install lock returns GSKILLS_MINE_BUSY on OpenClaw mine merge
    const lockPath = path.join(h.env.GSKILLS_HOME, 'install.lock');
    fs.writeFileSync(lockPath, String(process.pid) + '\n');
    const busyMerge = jsonError(gskills(['mine', 'merge', skillName, '--json'], h.env));
    fs.rmSync(lockPath, { force: true });
    expect(busyMerge.code).toBe('GSKILLS_MINE_BUSY');

    // --decline clears waiting update and keeps user's installed copy without touching host workspace
    const decRes = gskills(['mine', 'merge', skillName, '--decline', '--json'], h.env);
    expect(decRes.status, decRes.out).toBe(0);
    expect(JSON.parse(decRes.stdout).declined.skill).toBe(skillName);
    expect(fs.readFileSync(installedMd, 'utf8')).toContain('User local edit line.');
    expect(fs.readFileSync(path.join(hostSkillDir, 'SKILL.md'), 'utf8')).toContain('Host untouched.');

    // Re-upgrade to v4 so a fresh merge waits, then settle it with --apply <folder>
    const v4Src = path.join(h.root, 'src-v4');
    fs.cpSync(v3Src, v4Src, { recursive: true });
    fs.writeFileSync(path.join(v4Src, 'skills', skillName, 'SKILL.md'), upstreamV2Body.replace('Updated upstream v2 line.', 'Updated upstream v4 line.'));
    const v4Man = readJson(path.join(v4Src, 'gskills.json'));
    v4Man.version = '0.4.0';
    fs.writeFileSync(path.join(v4Src, 'gskills.json'), JSON.stringify(v4Man, null, 2));
    expect(install(v4Src, ['--harness', 'openclaw', '--yes'], h.env).status).toBe(0);
    const wait4 = JSON.parse(gskills(['mine', 'merge', '--json'], h.env).stdout).waiting.find((w) => w.skill === skillName);
    expect(wait4?.digest).toBeTruthy();
    const applyDir = path.join(h.root, 'hand-merged');
    fs.mkdirSync(applyDir, { recursive: true });
    fs.writeFileSync(path.join(applyDir, 'SKILL.md'), baseBody.replace('Original local line.', 'User local edit line.').replace('Original upstream line.', 'Hand-merged v4 line.'));
    const applyRes = gskills(['mine', 'merge', skillName, '--apply', applyDir, '--toward', wait4.digest, '--json'], h.env);
    expect(applyRes.status, applyRes.out).toBe(0);
    expect(fs.readFileSync(installedMd, 'utf8')).toContain('Hand-merged v4 line.');
    expect(fs.readFileSync(path.join(hostSkillDir, 'SKILL.md'), 'utf8')).toContain('Host untouched.');

    // If host adds skillName on next upgrade (moving gskills' copy to set-aside), pending merge is cleared and mine merge refuses to recreate it
    const v5Src = path.join(h.root, 'src-v5');
    fs.cpSync(v4Src, v5Src, { recursive: true });
    fs.writeFileSync(path.join(v5Src, 'skills', skillName, 'SKILL.md'), upstreamV2Body.replace('Updated upstream v2 line.', 'Updated upstream v5 line.'));
    const v5Man = readJson(path.join(v5Src, 'gskills.json'));
    v5Man.version = '0.5.0';
    fs.writeFileSync(path.join(v5Src, 'gskills.json'), JSON.stringify(v5Man, null, 2));
    expect(install(v5Src, ['--harness', 'openclaw', '--yes'], h.env).status).toBe(0);
    const hostShadow = path.join(h.root, 'ws-scout', 'skills', skillName);
    fs.mkdirSync(hostShadow, { recursive: true });
    fs.writeFileSync(path.join(hostShadow, 'SKILL.md'), '---\nname: ' + skillName + '\ndescription: Host owns it.\n---\nHost copy.\n');
    expect(install(v5Src, ['--harness', 'openclaw', '--yes'], h.env).status).toBe(0);
    expect(fs.existsSync(installedMd)).toBe(false);
    const resurrect = jsonError(gskills(['mine', 'merge', skillName, '--json'], h.env));
    expect(resurrect.code).toBe('GSKILLS_MINE_OPENCLAW_UNSUPPORTED');
    expect(fs.existsSync(installedMd)).toBe(false);
  });

  test('Pass 1 hardening: grouped absolute extraDir does not make relative extraDir ambiguous, unreadable plugin-skills fails closed, and % in GSKILLS_HOME keeps install exit 0', () => {
    // 1) Grouped skill inside absolute extraDir /opt/shared/group/team/a does not collide with genuine relative 'team' at /gw/team/b
    const hRel = host('abs-grouped-vs-rel', { listing: true });
    const absShared = path.join(hRel.root, 'shared-abs');
    const groupedInAbs = path.join(absShared, 'group', 'team', 'skill-a');
    fs.mkdirSync(groupedInAbs, { recursive: true });
    fs.writeFileSync(path.join(groupedInAbs, 'SKILL.md'), '---\nname: skill-a\ndescription: In abs.\n---\nBody A.\n');
    const realRelTeam = path.join(hRel.root, 'gw-cwd', 'team');
    const relSkillB = path.join(realRelTeam, 'skill-b');
    fs.mkdirSync(relSkillB, { recursive: true });
    fs.writeFileSync(path.join(relSkillB, 'SKILL.md'), '---\nname: skill-b\ndescription: In rel.\n---\nBody B.\n');
    fs.writeFileSync(path.join(hRel.root, 'extra-dirs.json'), JSON.stringify([absShared, 'team']));
    fs.writeFileSync(path.join(hRel.root, 'gateway-status.json'), JSON.stringify({
      skills: [
        { name: 'skill-a', source: 'openclaw-extra', filePath: path.join(groupedInAbs, 'SKILL.md') },
        { name: 'skill-b', source: 'openclaw-extra', filePath: path.join(relSkillB, 'SKILL.md') },
      ],
    }));
    const rRel = install(hRel.src, ['--harness', 'openclaw', '--yes'], hRel.env);
    expect(rRel.status, rRel.out).toBe(0);

    // 2) Unreadable entry inside <stateDir>/plugin-skills fails closed with GSKILLS_OPENCLAW_SKILLS_LIST_FAILED
    const hPlug = host('unreadable-plugin-skills', { listing: true });
    const badPlug = path.join(hPlug.state, 'plugin-skills', 'broken');
    fs.mkdirSync(badPlug, { recursive: true });
    fs.symlinkSync(path.join(badPlug, 'SKILL.md'), path.join(badPlug, 'SKILL.md'));
    const ePlug = jsonError(install(hPlug.src, ['--harness', 'openclaw', '--yes', '--json'], hPlug.env));
    expect(ePlug.code).toBe('GSKILLS_OPENCLAW_SKILLS_LIST_FAILED');

    // 3) Legal GSKILLS_HOME containing '%' still succeeds (exit 0) and logs a non-fatal schedule warning
    const hPct = host('pct-home', { listing: true });
    const pctHome = path.join(hPct.root, 'gskills-100%home');
    const pctEnv = { ...hPct.env, GSKILLS_HOME: pctHome };
    const rPct = install(hPct.src, ['--harness', 'openclaw', '--yes', '--json'], pctEnv);
    expect(rPct.status, rPct.out).toBe(0);
    expect(rPct.stdout).toContain('Periodic capture-only schedule not printed');
    const pctJsonLines = rPct.stdout.split('\n').filter((l) => l.startsWith('{'));
    expect(JSON.parse(pctJsonLines[pctJsonLines.length - 1]).mine_save.schedule_error.code).toBe('GSKILLS_USAGE');
    // Quiet non-JSON skips schedule completely without warning
    const rPctQ = install(hPct.src, ['--harness', 'openclaw', '--yes', '--quiet'], pctEnv);
    expect(rPctQ.status, rPctQ.out).toBe(0);
    expect(rPctQ.stdout).not.toContain('Periodic capture-only schedule not printed');
  });

  test('Pass 2 hardening: bounded non-blocking SKILL.md read, depth-order-independent scan, nested relative extraDir, setAside pending_merge clear, and uninstalled/set-aside --decline', () => {
    // 1) FIFO SKILL.md does not block scan, oversized SKILL.md is bounded-read, and deep symlink before shallow alias still discovers depth-2 skill on reinstall
    const skillsDirOf = (h) => path.join(h.env.GSKILLS_HOME, 'skills');
    const hScan = host('p2-scan-hardening', { listing: true });
    expect(install(hScan.src, ['--harness', 'openclaw', '--yes'], hScan.env).status).toBe(0);
    expect(fs.existsSync(path.join(skillsDirOf(hScan), 'fixture-meeting-prep'))).toBe(true);
    expect(fs.existsSync(path.join(skillsDirOf(hScan), 'fixture-save-learnings'))).toBe(true);
    const extraScan = path.join(hScan.root, 'extra-scan');
    const fifoDir = path.join(extraScan, 'pipe-dir');
    fs.mkdirSync(fifoDir, { recursive: true });
    const mk = run('mkfifo', [path.join(fifoDir, 'SKILL.md')], hScan.env);
    expect(mk.status).toBe(0);
    const bigDir = path.join(extraScan, 'big-dir');
    fs.mkdirSync(bigDir, { recursive: true });
    fs.writeFileSync(path.join(bigDir, 'SKILL.md'), '---\nname: fixture-meeting-prep\ndescription: Oversized host copy.\n---\n' + 'x'.repeat(140 * 1024) + '\n');
    const targetReal = path.join(hScan.root, 'shared-target');
    const nestedSkill = path.join(targetReal, 'nested-sl');
    fs.mkdirSync(nestedSkill, { recursive: true });
    fs.writeFileSync(path.join(nestedSkill, 'SKILL.md'), '---\nname: fixture-save-learnings\ndescription: Depth-2 host copy.\n---\nHost body.\n');
    const deepParent = path.join(extraScan, 'a', 'b', 'c', 'd', 'e');
    fs.mkdirSync(deepParent, { recursive: true });
    fs.symlinkSync(targetReal, path.join(deepParent, 'f-link'));
    fs.symlinkSync(targetReal, path.join(extraScan, 'z-shallow'));
    fs.writeFileSync(path.join(hScan.root, 'extra-dirs.json'), JSON.stringify([extraScan, skillsDirOf(hScan)]));
    const rScan = install(hScan.src, ['--harness', 'openclaw', '--yes'], hScan.env);
    expect(rScan.status, rScan.out).toBe(0);
    expect(fs.existsSync(path.join(skillsDirOf(hScan), 'fixture-meeting-prep'))).toBe(false);
    expect(fs.existsSync(path.join(skillsDirOf(hScan), 'fixture-save-learnings'))).toBe(false);

    // 2) Relative extraDir nested inside a listed absolute extraDir places cleanly without throwing
    const hNest = host('p2-nested-rel', { listing: true });
    const absParent = path.join(hNest.root, 'abs-parent');
    const nestedRel = path.join(absParent, 'sub', 'skills');
    fs.mkdirSync(path.join(absParent, 'top-sk'), { recursive: true });
    fs.writeFileSync(path.join(absParent, 'top-sk', 'SKILL.md'), '---\nname: top-sk\ndescription: Top.\n---\nTop.\n');
    fs.mkdirSync(path.join(nestedRel, 'sub-sk'), { recursive: true });
    fs.writeFileSync(path.join(nestedRel, 'sub-sk', 'SKILL.md'), '---\nname: sub-sk\ndescription: Sub.\n---\nSub.\n');
    fs.writeFileSync(path.join(hNest.root, 'extra-dirs.json'), JSON.stringify([absParent, 'sub/skills']));
    fs.writeFileSync(path.join(hNest.root, 'gateway-status.json'), JSON.stringify({
      skills: [
        { name: 'top-sk', source: 'openclaw-extra', filePath: path.join(absParent, 'top-sk', 'SKILL.md') },
        { name: 'sub-sk', source: 'openclaw-extra', filePath: path.join(nestedRel, 'sub-sk', 'SKILL.md') },
      ],
    }));
    const rNest = install(hNest.src, ['--harness', 'openclaw', '--yes'], hNest.env);
    expect(rNest.status, rNest.out).toBe(0);

    // 3) Upgrade setAside clears existing pending_merge; uninstalled/set-aside pending_merge hides from bare list, refuses apply, and allows --decline even with same-named host skill
    const hDec = host('p2-decline-setaside', { listing: true });
    const src1 = path.join(hDec.root, 'src-v1');
    const src2 = path.join(hDec.root, 'src-v2');
    fs.cpSync(hDec.src, src1, { recursive: true });
    fs.cpSync(hDec.src, src2, { recursive: true });
    expect(install(src1, ['--harness', 'openclaw', '--yes'], hDec.env).status).toBe(0);
    const mpPath = path.join(skillsDirOf(hDec), 'fixture-meeting-prep', 'SKILL.md');
    fs.writeFileSync(mpPath, fs.readFileSync(mpPath, 'utf8') + '\nUser conflicted edit.\n');
    expect(gskills(['mine', 'save'], hDec.env).status).toBe(0);
    const s2Md = path.join(src2, 'skills', 'fixture-meeting-prep', 'SKILL.md');
    fs.writeFileSync(s2Md, fs.readFileSync(s2Md, 'utf8') + '\nUpstream conflicting body.\n');
    const s2Man = readJson(path.join(src2, 'gskills.json'));
    s2Man.version = '0.2.0';
    fs.writeFileSync(path.join(src2, 'gskills.json'), JSON.stringify(s2Man, null, 2));
    expect(install(src2, ['--harness', 'openclaw', '--yes'], hDec.env).status).toBe(0);
    const listBefore = JSON.parse(gskills(['mine', 'merge', '--json'], hDec.env).stdout);
    expect(listBefore.waiting.some((w) => w.skill === 'fixture-meeting-prep')).toBe(true);

    fs.rmSync(path.join(skillsDirOf(hDec), 'fixture-meeting-prep'), { recursive: true, force: true });
    const listUninst = JSON.parse(gskills(['mine', 'merge', '--json'], hDec.env).stdout);
    expect(listUninst.waiting.some((w) => w.skill === 'fixture-meeting-prep')).toBe(false);
    const applyUninst = jsonError(gskills(['mine', 'merge', 'fixture-meeting-prep', '--json'], hDec.env));
    expect(applyUninst.code).toBe('GSKILLS_USAGE');
    const decUninst = gskills(['mine', 'merge', 'fixture-meeting-prep', '--decline', '--json'], hDec.env);
    expect(decUninst.status, decUninst.out).toBe(0);

    const hSa = host('p2-setaside-clear', { listing: true });
    expect(install(src1, ['--harness', 'openclaw', '--yes'], hSa.env).status).toBe(0);
    const saMp = path.join(skillsDirOf(hSa), 'fixture-meeting-prep', 'SKILL.md');
    fs.writeFileSync(saMp, fs.readFileSync(saMp, 'utf8') + '\nLocal edit before set-aside.\n');
    expect(gskills(['mine', 'save'], hSa.env).status).toBe(0);
    expect(install(src2, ['--harness', 'openclaw', '--yes'], hSa.env).status).toBe(0);
    expect(JSON.parse(gskills(['mine', 'merge', '--json'], hSa.env).stdout).waiting.some((w) => w.skill === 'fixture-meeting-prep')).toBe(true);
    const hostExtraSa = path.join(hSa.root, 'host-sa-extra');
    fs.mkdirSync(path.join(hostExtraSa, 'fixture-meeting-prep'), { recursive: true });
    fs.writeFileSync(path.join(hostExtraSa, 'fixture-meeting-prep', 'SKILL.md'), '---\nname: fixture-meeting-prep\ndescription: Host owns it now.\n---\nHost body.\n');
    fs.writeFileSync(path.join(hSa.root, 'extra-dirs.json'), JSON.stringify([hostExtraSa, skillsDirOf(hSa)]));
    const rSaUpg = install(src2, ['--harness', 'openclaw', '--yes'], hSa.env);
    expect(rSaUpg.status, rSaUpg.out).toBe(0);
    expect(fs.existsSync(path.join(skillsDirOf(hSa), 'fixture-meeting-prep'))).toBe(false);
    expect(JSON.parse(gskills(['mine', 'merge', '--json'], hSa.env).stdout).waiting.some((w) => w.skill === 'fixture-meeting-prep')).toBe(false);

    const hSaDec = host('p2-setaside-decline', { listing: true });
    expect(install(src1, ['--harness', 'openclaw', '--yes'], hSaDec.env).status).toBe(0);
    const sdMp = path.join(skillsDirOf(hSaDec), 'fixture-meeting-prep', 'SKILL.md');
    fs.writeFileSync(sdMp, fs.readFileSync(sdMp, 'utf8') + '\nLocal edit before manual set-aside.\n');
    expect(gskills(['mine', 'save'], hSaDec.env).status).toBe(0);
    expect(install(src2, ['--harness', 'openclaw', '--yes'], hSaDec.env).status).toBe(0);
    fs.rmSync(path.join(skillsDirOf(hSaDec), 'fixture-meeting-prep'), { recursive: true, force: true });
    const hostWsSkill = path.join(hSaDec.root, 'ws-scout', 'skills', 'fixture-meeting-prep');
    fs.mkdirSync(hostWsSkill, { recursive: true });
    fs.writeFileSync(path.join(hostWsSkill, 'SKILL.md'), '---\nname: fixture-meeting-prep\ndescription: Host skill.\n---\nHost.\n');
    expect(gskills(['mine', 'save'], hSaDec.env).status).toBe(0);
    expect(jsonError(gskills(['mine', 'merge', 'fixture-meeting-prep', '--json'], hSaDec.env)).code).toBe('GSKILLS_MINE_OPENCLAW_UNSUPPORTED');
    const rSdDecline = gskills(['mine', 'merge', 'fixture-meeting-prep', '--decline', '--json'], hSaDec.env);
    expect(rSdDecline.status, rSdDecline.out).toBe(0);
  });

  test('Stage 2 PR 12b-1.3: custom or symlinked launcher suppresses periodic schedule on OpenClaw install and upgrade', () => {
    const hCustom = host('p12b13-custom-launcher', { listing: true });
    // First install with live launcher prints the schedule normally
    const rLive = install(hCustom.src, ['--harness', 'openclaw', '--yes'], hCustom.env);
    expect(rLive.status, rLive.out).toBe(0);
    expect(rLive.stdout).toContain('Periodic capture-only saves for ' + hCustom.env.GSKILLS_HOME);

    // Replace launcher with a user-written custom file and upgrade: custom file untouched, schedule suppressed
    const launcherPath = path.join(hCustom.env.GSKILLS_HOME, 'bin', 'gskills-mine-save');
    const customBody = '#!/bin/sh\n# operator custom script\nexit 0\n';
    fs.writeFileSync(launcherPath, customBody, { mode: 0o700 });
    const rCust = install(hCustom.src, ['--harness', 'openclaw', '--yes'], hCustom.env);
    expect(rCust.status, rCust.out).toBe(0);
    expect(fs.readFileSync(launcherPath, 'utf8')).toBe(customBody);
    expect(rCust.stdout).not.toContain('Periodic capture-only saves for ');
    expect(rCust.stdout).not.toContain('Crontab line');
    expect(rCust.stdout).toContain('Periodic capture-only schedule not printed:');
    expect(rCust.stdout).toContain('(custom)');

    // --json reports schedule_skipped instead of schedule
    const rCustJson = install(hCustom.src, ['--harness', 'openclaw', '--yes', '--json'], hCustom.env);
    expect(rCustJson.status, rCustJson.out).toBe(0);
    const custJsonLines = rCustJson.stdout.trim().split('\n').filter((l) => l.startsWith('{'));
    const custMineSave = JSON.parse(custJsonLines[custJsonLines.length - 1]).mine_save;
    expect(custMineSave.schedule).toBeUndefined();
    expect(custMineSave.schedule_skipped?.reason).toBe('custom');

    // --quiet suppresses the note
    const rCustQuiet = install(hCustom.src, ['--harness', 'openclaw', '--yes', '--quiet'], hCustom.env);
    expect(rCustQuiet.status, rCustQuiet.out).toBe(0);
    expect(rCustQuiet.stdout).not.toContain('Periodic capture-only schedule not printed');

    // Pre-existing symlink at launcher path on fresh install also suppresses the schedule
    const hSym = host('p12b13-sym-launcher', { listing: true });
    const symLauncher = path.join(hSym.env.GSKILLS_HOME, 'bin', 'gskills-mine-save');
    const symTarget = path.join(hSym.root, 'external-script.sh');
    fs.mkdirSync(path.dirname(symLauncher), { recursive: true });
    fs.writeFileSync(symTarget, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
    fs.symlinkSync(symTarget, symLauncher);
    const rSym = install(hSym.src, ['--harness', 'openclaw', '--yes'], hSym.env);
    expect(rSym.status, rSym.out).toBe(0);
    expect(fs.lstatSync(symLauncher).isSymbolicLink()).toBe(true);
    expect(rSym.stdout).not.toContain('Periodic capture-only saves for ');
    expect(rSym.stdout).toContain('Periodic capture-only schedule not printed:');
    expect(rSym.stdout).toContain('(symlink)');
  });
});
