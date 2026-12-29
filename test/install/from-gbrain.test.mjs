// The install GBrain starts when it connects an agent for the first time. Each
// test unpacks the archive a release carries and calls it the way GBrain does.
import { describe, expect, onTestFinished, setDefaultTimeout, test } from 'bun:test';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { NOTICE, QUESTION } from '../../lib/install/telemetry-first.mjs';
import { fromGbrainFile } from '../../lib/install/telemetry.mjs';
import { gskillsPaths, shellQuote } from '../../lib/install/util.mjs';
import { git, hookEntries, readGbrainFloorVersion, readJson, REPO, run, shimBin, snapshot } from './helpers.mjs';
import { DAY, machine } from './telemetry-helpers.mjs';

setDefaultTimeout(300_000);
const TAG = 'v1.0.0';
const NEW = ['--from-gbrain', 'new', '--harness', 'claude-code', '--usage-counts', 'on'];
const UPGRADE = ['--from-gbrain', 'upgrade', '--harness', 'claude-code', '--usage-counts', 'on'];

// A person who set up GBrain a moment ago. FAKE_SETUP is shell code that the
// gbrain stand-in runs before it does the setup gskills asks for.
function person(label, { edit } = {}) {
  const m = machine(label);
  const calls = path.join(m.root, 'gbrain-calls');
  const bin = shimBin(m.root, { gbrain: [
    'if [ "$1" = "--version" ]; then echo "gbrain ' + readGbrainFloorVersion() + '"; exit 0; fi',
    'echo "$GSKILLS_INSTALLING $*" >> ' + shellQuote(calls),
    'if [ "$1" = setup ] && [ -n "$FAKE_SETUP" ]; then eval "$FAKE_SETUP"; fi',
    'exec ' + shellQuote(process.execPath) + ' ' + shellQuote(path.join(REPO, 'test/install/stand-ins/gbrain.mjs')) + ' "$@"',
  ].join('\n'), codex: 'exec ' + shellQuote(process.execPath) + ' ' + shellQuote(path.join(REPO, 'test/install/stand-ins/codex.mjs')) + ' "$@"' });
  const { GSKILLS_STATE_ROOT, ...rest } = m.env;
  const { origin, commit } = m.release(TAG, edit);
  const env = { ...rest, PATH: bin + ':' + m.env.PATH, GSKILLS_ORIGIN: origin };
  const paths = gskillsPaths(env);
  fs.mkdirSync(paths.gbrainDir, { recursive: true });
  fs.writeFileSync(paths.gbrainConfig, JSON.stringify({ engine: 'pglite', embedding_disabled: true }));
  const packed = run('node', [path.join(REPO, 'tools/release/archive.mjs'), '--manifest', path.join(m.root, TAG + '.manifest.json'), '--root', origin, '--out', path.join(m.root, 'out')], { ...env, PATH: process.env.PATH });
  expect(packed.status, packed.out).toBe(0);
  const src = path.join(m.root, 'gskills-install-' + TAG);
  const unpack = () => { fs.rmSync(src, { recursive: true, force: true }); expect(run('tar', ['xzf', path.join(m.root, 'out', 'gskills-install-' + TAG + '.tar.gz')], { ...env, PATH: process.env.PATH }, { cwd: m.root }).status).toBe(0); };
  unpack();
  const p = {
    ...m, env, paths, src, unpack, origin, commit,
    calls: () => (fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n') : []),
    setups: () => p.calls().filter((l) => / setup /.test(l)),
    // Standard input is closed and there is no terminal, as in an agent's shell.
    call: (args = NEW, e = env) => {
      const child = spawn(process.execPath, [path.join(src, 'install.mjs'), ...args], { env: e, cwd: env.HOME, stdio: ['ignore', 'pipe', 'pipe'] });
      onTestFinished(() => { child.kill('SIGKILL'); });
      let out = ''; let err = '';
      child.stdout.on('data', (d) => { out += d; });
      child.stderr.on('data', (d) => { err += d; });
      const done = new Promise((resolve) => child.on('close', (code) => {
        expect(out.endsWith('\n') && out.trimEnd().split('\n').length, 'one JSON document and nothing else: ' + out + err).toBe(1);
        resolve({ code, err, doc: JSON.parse(out) });
      }));
      return Object.assign(done, { child });
    },
    // What somebody does with the skills later, on a day a count could go out.
    later: async () => {
      await m.gskills(['doctor'], env);
      await m.use('gsk:qr-code', env);
      if (m.choice()?.send_after) m.tomorrow();
      await m.hook('session-start', { session_id: 's9' }, env);
    },
  };
  return p;
}
const until = async (ok) => { while (!ok()) await new Promise((r) => setTimeout(r, 50)); };
const settings = (p, doc) => { const f = path.join(p.paths.gbrainDir, 'telemetry', 'settings.json'); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(doc)); };
// PGlite dates the files of a new brain in seconds where milliseconds belong.
const made = (p, ms) => { const f = path.join(p.paths.gbrainDir, 'brain.pglite', 'PG_VERSION'); fs.mkdirSync(path.dirname(f)); fs.writeFileSync(f, '17'); fs.utimesSync(f, ms / 1e6, ms / 1e6); };
const age = (file, days = 2) => fs.utimesSync(file, new Date(Date.now() - days * DAY), new Date(Date.now() - days * DAY));
async function offForGood(p) {
  expect(p.choice()).toMatchObject({ choice: 'off', by: 'install' });
  await p.later();
  expect(await p.settled(), 'nothing may be sent').toBe(0);
  expect(p.events()).toEqual([]);
}
const alive = (pid) => { try { process.kill(pid, 0); return !/^State:\s+Z/m.test(fs.readFileSync('/proc/' + pid + '/status', 'utf8')); } catch (e) { return e.code !== 'ESRCH' && e.code !== 'ENOENT'; } };

describe('a first install', () => {
  test('puts the skills there at level 0 without a question, and starts the counts for somebody new', async () => {
    const p = person('fg-new');
    made(p, Date.now());
    const { code, doc } = await p.call();
    expect({ code, status: doc.status, reason: doc.reason, error: doc.error }).toEqual({ code: 0, status: 'installed', reason: null, error: null });
    expect(doc).toMatchObject({ schema_version: 1, product: 'gskills', version: '1.0.0', commit: p.commit, programs: ['claude-code'], usage_counts: { state: 'on' } });
    expect(doc.usage_counts.text.startsWith(NOTICE)).toBe(true);
    expect(doc.skills).toBe(Object.keys(readJson(p.paths.state).skills).length);
    expect(doc.message).toContain('Remove: ');
    expect(readJson(p.paths.state)).toMatchObject({ level: 0 });
    expect(fs.existsSync(fromGbrainFile(p.paths))).toBe(false);
    expect(p.choice().choice).toBe('anonymous');
    expect(await p.settled(), 'nothing leaves on the first day').toBe(0);
    await p.later();
    expect((await p.sent()).map((x) => JSON.parse(x.body).events.map((e) => e.event))).toEqual([['install', 'doctor', 'skills']]);
  });

  test('is no pinned release, so its updates go on as usual', async () => {
    const p = person('fg-updates');
    expect((await p.call()).code).toBe(0);
    expect(readJson(p.paths.receipt).source).toMatchObject({ kind: 'release', tag: TAG, commit: p.commit, commit_pinned: false });
    const { commit } = p.release('v1.1.0');
    const r = await p.gskills(['sync'], p.env);
    expect(r.status, r.out).toBe(0);
    expect(readJson(p.paths.receipt).source).toMatchObject({ tag: 'v1.1.0', commit });
  });

  test('works with no network at all', async () => {
    const p = person('fg-offline');
    const { code, doc } = await p.call(NEW, { ...p.env, GSKILLS_ORIGIN: path.join(p.root, 'gone') });
    expect([code, doc.status]).toEqual([0, 'installed']);
  });

  test('finds the gbrain that called it when that one is not on PATH', async () => {
    const p = person('fg-bin');
    const [shim, ...others] = p.env.PATH.split(':');
    const { code, doc } = await p.call(NEW, { ...p.env, PATH: others.join(':'), GBRAIN_BIN: path.join(shim, 'gbrain') });
    expect([code, doc.status, doc.error]).toEqual([0, 'installed', null]);
  });

  test('starts GBrain\'s setup once, with a mark that stops it from starting gskills again', async () => {
    const p = person('fg-loop');
    // What GBrain would do without the guard: install gskills from its own setup.
    const starts = path.join(p.root, 'starts');
    const again = shellQuote(process.execPath) + ' ' + shellQuote(path.join(p.src, 'install.mjs')) + ' ' + NEW.join(' ') + ' >> ' + shellQuote(starts);
    expect((await p.call(NEW, { ...p.env, FAKE_SETUP: again })).code).toBe(0);
    expect(p.setups()).toHaveLength(1);
    expect(p.setups()[0].startsWith('1 ')).toBe(true);
    expect(JSON.parse(fs.readFileSync(starts, 'utf8'))).toMatchObject({ status: 'skipped', reason: 'called_by_gskills' });
  });

  test('goes only into the programs GBrain named', async () => {
    const p = person('fg-named');
    const { doc } = await p.call(['--from-gbrain', 'new', '--harness', 'codex', '--usage-counts', 'off']);
    expect(doc).toMatchObject({ status: 'installed', programs: ['codex'] });
    expect(Object.keys(readJson(p.paths.state).harnesses)).toEqual(['codex']);
    expect(fs.existsSync(p.paths.claudeSettings)).toBe(false);
  });
});

describe('the counts stay off, and off is saved', () => {
  test('for somebody who only updated GBrain, in Los Angeles, whatever else GBrain passes', async () => {
    const p = person('fg-upgrade');
    const { code, doc } = await p.call(UPGRADE);
    expect([code, doc.status, doc.usage_counts]).toEqual([0, 'installed', { state: 'off', text: null, agent: null }]);
    await offForGood(p);
    // A later install by hand finds that answer.
    const again = await p.install(['--release', TAG, '--origin', p.origin, '--yes'], { ...p.env });
    expect(again.out).not.toContain(NOTICE);
    await offForGood(p);
  });

  for (const [who, prepare, extra] of [
    ['when GBrain says new but its folder has older files', (p) => age(p.paths.gbrainConfig)],
    ['when GBrain says new but its folder is older', (p) => age(p.paths.gbrainDir)],
    ['when its brain was made before today', (p) => made(p, Date.now() - 2 * DAY)],
    ['when this is a second brain, in another folder', (p) => { fs.mkdirSync(path.join(p.env.HOME, '.gbrain')); age(path.join(p.env.HOME, '.gbrain')); }],
    ['when GBrain\'s folder is a link to an older one', (p) => { const to = path.join(p.root, 'moved'); fs.renameSync(p.paths.gbrainDir, to); fs.symlinkSync(to, p.paths.gbrainDir); age(path.join(to, 'config.json')); }],
    ['when the clock was set back', (p) => age(p.paths.gbrainConfig, -2)],
    ['when GBrain\'s own counts are off', (p) => settings(p, { tier: 'off', default_on_at: null })],
    ['when somebody turned GBrain\'s counts on long ago', (p) => settings(p, { tier: 'anonymous', default_on_at: new Date(Date.now() - 2 * DAY).toISOString() })],
    ['when GBrain\'s counts were turned on by hand', (p) => settings(p, { tier: 'community' })],
    ['when GBrain\'s settings can\'t be read', (p) => { settings(p, {}); fs.writeFileSync(path.join(p.paths.gbrainDir, 'telemetry', 'settings.json'), '{'); }],
    ['with GBRAIN_TELEMETRY=off', () => {}, { GBRAIN_TELEMETRY: 'off' }],
    ['with DO_NOT_TRACK=1', () => {}, { DO_NOT_TRACK: '1' }],
    ['in CI', () => {}, { CI: '1' }],
  ]) {
    test(who, async () => {
      const p = person('fg-off');
      prepare(p);
      const { code, doc } = await p.call(NEW, { ...p.env, ...extra });
      expect([code, doc.status, doc.usage_counts.state, doc.usage_counts.text]).toEqual([0, 'installed', 'off', null]);
      await offForGood(p);
    });
  }

  test('when GBrain says nothing about counts, or off', async () => {
    for (const args of [NEW.slice(0, 4), [...NEW.slice(0, 5), 'off']]) {
      const p = person('fg-none');
      expect((await p.call(args)).doc.usage_counts.state).toBe('off');
      await offForGood(p);
    }
  });

  test('until they say yes in Europe, or when GBrain asked', async () => {
    for (const [args, extra] of [[NEW, { TZ: 'Europe/Berlin' }], [[...NEW.slice(0, 5), 'ask'], {}]]) {
      const p = person('fg-ask');
      const { doc } = await p.call(args, { ...p.env, ...extra });
      expect(doc.usage_counts.state).toBe('off_until_yes');
      expect(doc.usage_counts.text.startsWith(QUESTION)).toBe(true);
      expect(doc.usage_counts.agent).toContain('Only if they say yes');
      await offForGood(p);
    }
  });

  test('when another call or another install came first while this one waited for the network', async () => {
    const user = '{"schema":1,"choice":"off","by":"user","chosen_at":"2020-01-01T00:00:00.000Z"}';
    for (const [meanwhile, by] of [
      [() => 'mkdir -p "$HOME/.gskills/telemetry"; echo ' + shellQuote(user) + ' > "$HOME/.gskills/telemetry/choice.json"', 'user'],
      [(p) => [process.execPath, path.join(p.src, 'install.mjs'), ...UPGRADE].map(shellQuote).join(' ') + ' > /dev/null', 'install'],
    ]) {
      const p = person('fg-two');
      const git = path.join(p.env.PATH.split(':')[1], 'git');
      const slow = shimBin(path.join(p.root, 'slow'), { git: 'if [ -n "$MEANWHILE" ]; then do=$MEANWHILE; unset MEANWHILE; eval "$do"; fi; exec ' + shellQuote(git) + ' "$@"' });
      const { doc } = await p.call(NEW, { ...p.env, PATH: slow + ':' + p.env.PATH, MEANWHILE: meanwhile(p) });
      expect([doc.status, doc.usage_counts?.state]).toEqual(['installed', 'off']);
      expect(p.choice()).toMatchObject({ choice: 'off', by });
    }
  });

  test('when a call for somebody who updated GBrain comes while one for somebody new still installs', async () => {
    const p = person('fg-both');
    const other = 'if [ -n "$FIRST" ]; then env -u GSKILLS_INSTALLING -u FIRST ' + [process.execPath, path.join(p.src, 'install.mjs'), ...UPGRADE].map(shellQuote).join(' ') + ' > ' + shellQuote(path.join(p.root, 'other')) + '; fi';
    const { doc } = await p.call(NEW, { ...p.env, FIRST: '1', FAKE_SETUP: other });
    expect(readJson(path.join(p.root, 'other')).status).toBe('failed');
    expect([doc.status, doc.usage_counts.state]).toEqual(['installed', 'off']);
    await offForGood(p);
  });

  test('when somebody turns them off while it installs', async () => {
    const p = person('fg-race');
    const off = 'printf \'{"schema":1,"choice":"off","by":"user","chosen_at":"2020-01-01T00:00:00.000Z"}\' > ' + shellQuote(p.file('choice.json'));
    expect((await p.call(NEW, { ...p.env, FAKE_SETUP: off })).doc.usage_counts.state).toBe('off');
    expect(p.choice()).toMatchObject({ choice: 'off', by: 'user' });
  });
});

describe('when it can\'t finish', () => {
  // The gbrain stand-in hangs in its setup, with a child of its own.
  const hang = (p) => 'echo $$ >> ' + shellQuote(path.join(p.root, 'pids')) + '; sleep 600 & echo $! >> ' + shellQuote(path.join(p.root, 'pids')) + '; wait';
  const pids = (p) => fs.readFileSync(path.join(p.root, 'pids'), 'utf8').trim().split('\n').map(Number);
  const hanging = async (p) => { for (let i = 0; i < 300 && !(fs.existsSync(path.join(p.root, 'pids')) && pids(p).length === 2); i++) await Bun.sleep(100); };

  test('GBrain is killed while GSkills installs: nobody shows the notice, so the counts stay off', async () => {
    const p = person('fg-orphan');
    const command = [process.execPath, path.join(p.src, 'install.mjs'), ...NEW].map(shellQuote).join(' ');
    const gbrain = spawn('sh', ['-c', command + ' & wait'], { env: p.env, cwd: p.env.HOME, stdio: 'ignore' });
    await until(() => p.choice());
    gbrain.kill('SIGKILL');
    await until(() => fs.existsSync(p.paths.state) && !fs.existsSync(fromGbrainFile(p.paths)));
    await offForGood(p);
  }, 60_000);

  test('it stops at the time limit, leaves no process, and the next call finishes the job with the counts off', async () => {
    const p = person('fg-hang');
    const { code, doc } = await p.call([...NEW, '--time-limit', '15'], { ...p.env, FAKE_SETUP: hang(p) });
    expect([code, doc.status, doc.error.code]).toEqual([1, 'failed', 'GSKILLS_FROM_GBRAIN_STOPPED']);
    expect(doc.seconds).toBeLessThan(18);
    expect(pids(p)).toHaveLength(2);
    expect(pids(p).filter(alive)).toEqual([]);
    expect(p.choice().choice).toBe('off');
    expect(readJson(fromGbrainFile(p.paths))).toMatchObject({ schema_version: 1, tag: TAG });
    const second = await p.call(UPGRADE);
    expect([second.code, second.doc.status]).toEqual([0, 'installed']);
    expect(fs.existsSync(fromGbrainFile(p.paths))).toBe(false);
    await offForGood(p);
  });

  test('it stops with everything it started when GBrain tells it to', async () => {
    const p = person('fg-term');
    const call = p.call(NEW, { ...p.env, FAKE_SETUP: hang(p) });
    await hanging(p);
    call.child.kill('SIGTERM');
    const { code, doc } = await call;
    expect([code, doc.error.code]).toEqual([1, 'GSKILLS_FROM_GBRAIN_STOPPED']);
    expect(pids(p).filter(alive)).toEqual([]);
    await offForGood(p);
  });

  test('it says which step failed, saves off and sends nothing', async () => {
    const p = person('fg-fail');
    const { code, doc } = await p.call(NEW, { ...p.env, FAKE_GBRAIN_FAIL: 'setup' });
    expect([code, doc.status, doc.error.code]).toEqual([1, 'failed', 'GSKILLS_RESOLVER_SETUP_FAILED']);
    expect(p.choice().choice).toBe('off');
    expect(await p.settled()).toBe(0);
  });

  for (const [what, change] of [
    ['a changed byte', (src) => fs.appendFileSync(path.join(src, 'lib/install/util.mjs'), ' ')],
    ['a changed skill', (src) => fs.appendFileSync(path.join(src, 'skills/qr-code/SKILL.md'), 'x')],
    ['a missing file', (src) => fs.rmSync(path.join(src, 'levels.json'))],
    ['a file too many', (src) => fs.writeFileSync(path.join(src, 'skills', 'extra.md'), 'x')],
    ['a link in place of a file', (src) => { fs.renameSync(path.join(src, 'levels.json'), path.join(src, '..', 'levels.json')); fs.symlinkSync('../levels.json', path.join(src, 'levels.json')); }],
    ['a lost file mode', (src) => fs.chmodSync(path.join(src, 'install.mjs'), 0o644)],
    ['no manifest', (src) => fs.rmSync(path.join(src, 'gskills-manifest.json'))],
  ]) {
    test('it installs nothing from an archive with ' + what, async () => {
      const p = person('fg-bytes');
      change(p.src);
      const before = snapshot(p.root, { skip: ['/tmp/'] });
      const { code, doc } = await p.call();
      expect([code, doc.status, doc.error.code]).toEqual([1, 'failed', 'GSKILLS_RELEASE_DIGEST_MISMATCH']);
      expect(snapshot(p.root, { skip: ['/tmp/'] })).toEqual(before);
    });
  }

  test('a wrong call exits 2 and installs nothing', async () => {
    const p = person('fg-usage');
    for (const args of [
      ['--from-gbrain'], ['--from-gbrain', 'old', '--harness', 'codex'], ['--from-gbrain', 'new'], ['--from-gbrain', 'new', '--harness', 'openclaw'], ['--from-gbrain', 'new', '--harness', 'codex,'],
      [...NEW.slice(0, 5), 'yes'], [...NEW, '--time-limit', '4'], [...NEW, '--time-limit', '5s'], [...NEW, '--level', '2'], [...NEW, '--yes'],
    ]) {
      const { code, doc } = await p.call(args);
      expect([code, doc.status, doc.error.code], args.join(' ')).toEqual([2, 'failed', 'GSKILLS_USAGE']);
    }
    expect(fs.existsSync(p.paths.gskills)).toBe(false);
  });
});

describe('somebody who had gskills before', () => {
  test('keeps it byte for byte when it is installed', async () => {
    const p = person('fg-current');
    expect((await p.call(UPGRADE)).code).toBe(0);
    fs.appendFileSync(path.join(p.paths.gskills, 'skills', 'qr-code', 'SKILL.md'), '\nMy own line.\n');
    const before = snapshot(p.env.HOME);
    for (const args of [NEW, UPGRADE]) {
      const { code, doc } = await p.call(args);
      expect([code, doc.status, doc.version, doc.usage_counts]).toEqual([10, 'current', '1.0.0', null]);
    }
    const other = await p.call(['--from-gbrain', 'new', '--harness', 'claude-code,codex', '--usage-counts', 'on']);
    expect([other.code, other.doc.status, other.doc.reason]).toEqual([11, 'skipped', 'other_program']);
    expect(other.doc.message).toContain('--harness claude-code,codex');
    expect(snapshot(p.env.HOME)).toEqual(before);
  });

  test('is left alone after an uninstall', async () => {
    const p = person('fg-uninstalled');
    expect((await p.call(UPGRADE)).code).toBe(0);
    expect((await p.gskills(['uninstall', '--yes'], p.env)).status).toBe(0);
    const before = snapshot(p.env.HOME);
    const { code, doc } = await p.call();
    expect([code, doc.status, doc.reason]).toEqual([11, 'skipped', 'earlier_gskills']);
    expect(snapshot(p.env.HOME)).toEqual(before);
  });

  test('comes back after an uninstall when somebody asks for it, with their answer about the counts', async () => {
    const p = person('fg-asked-again');
    expect((await p.call()).doc.usage_counts.state).toBe('on');
    expect((await p.gskills(['uninstall', '--yes'], p.env)).status).toBe(0);
    const choice = p.choice();
    const { code, doc } = await p.call(['--from-gbrain', 'upgrade', '--harness', 'claude-code', '--usage-counts', 'off']);
    expect([code, doc.status, doc.usage_counts.text]).toEqual([0, 'installed', null]);
    expect(readJson(p.paths.state).level).toBe(0);
    expect(p.choice()).toEqual(choice);
  });

  test('is left alone after an uninstall that followed a stopped install', async () => {
    const p = person('fg-stopped-uninstalled');
    expect((await p.call(NEW, { ...p.env, FAKE_GBRAIN_FAIL: 'setup' })).code).toBe(1);
    const gone = run(process.execPath, [path.join(p.src, 'lib/install/cli.mjs'), 'uninstall', '--force', '--yes'], p.env);
    expect(gone.status, gone.out).toBe(0);
    expect(fs.existsSync(fromGbrainFile(p.paths))).toBe(false);
    expect((await p.call()).doc.reason).toBe('earlier_gskills');
  });

  test('is left alone when only a trace is there', async () => {
    const p = person('fg-trace');
    fs.mkdirSync(path.join(p.env.HOME, '.gskills-old'));
    expect(await p.call()).toMatchObject({ code: 11, doc: { status: 'skipped', reason: 'earlier_gskills' } });
    expect(fs.existsSync(p.paths.gskills)).toBe(false);
  });
});

describe('a second program, when somebody asks GBrain for it', () => {
  const CODEX = ['--from-gbrain', 'upgrade', '--harness', 'codex', '--usage-counts', 'off'];

  test('is added by the installed gskills, which keeps its version, its level, its choice and what is there', async () => {
    const p = person('fg-second');
    expect((await p.call()).doc.usage_counts.state).toBe('on');
    expect((await p.gskills(['level', '1'], p.env)).status).toBe(0);
    fs.appendFileSync(path.join(p.paths.gskills, 'skills', 'qr-code', 'SKILL.md'), '\nMy own line.\n');
    const [choice, source, mine] = [p.choice(), readJson(p.paths.receipt).source, fs.readFileSync(path.join(p.paths.gskills, 'skills', 'qr-code', 'SKILL.md'), 'utf8')];
    const { code, doc } = await p.call(CODEX);
    expect([code, doc.status, doc.programs, doc.usage_counts, doc.error]).toEqual([0, 'installed', ['codex'], null, null]);
    expect(doc.message).toContain('uninstall --harness codex');
    const state = readJson(p.paths.state);
    expect([state.level, Object.keys(state.harnesses).sort()]).toEqual([1, ['claude-code', 'codex']]);
    expect(p.choice()).toEqual(choice);
    expect(readJson(p.paths.receipt).source).toEqual(source);
    expect(fs.readFileSync(path.join(p.paths.gskills, 'skills', 'qr-code', 'SKILL.md'), 'utf8')).toBe(mine);
    expect((await p.call(CODEX)).doc.status).toBe('current');
  });

  test('is finished by the next call after one that was stopped', async () => {
    const p = person('fg-second-stopped');
    expect((await p.call(UPGRADE)).code).toBe(0);
    const { code, doc } = await p.call([...CODEX, '--time-limit', '8'], { ...p.env, FAKE_SETUP: 'sleep 600' });
    expect([code, doc.error.code]).toEqual([1, 'GSKILLS_FROM_GBRAIN_STOPPED']);
    expect(readJson(fromGbrainFile(p.paths)).adding).toEqual(['codex']);
    const again = await p.call(CODEX);
    expect([again.code, again.doc.status, again.doc.error]).toEqual([0, 'installed', null]);
    expect(fs.existsSync(fromGbrainFile(p.paths))).toBe(false);
    expect(Object.keys(readJson(p.paths.state).harnesses).sort()).toEqual(['claude-code', 'codex']);
    expect((await p.gskills(['doctor'], p.env)).status).toBe(0);
    await offForGood(p);
  });
});

describe('taking the skills away again', () => {
  const index = (p, name) => { const f = path.join(p.paths.gbrainDir, 'skill-index', name, 'receipt.json'); return fs.existsSync(f) ? readJson(f) : null; };
  const on = (p) => readJson(p.paths.gbrainConfig).skills.resolver.harnesses;
  const both = async (label) => {
    const p = person(label);
    expect((await p.call(['--from-gbrain', 'upgrade', '--harness', 'claude-code,codex'])).code).toBe(0);
    expect(index(p, 'codex-user').skills.length).toBeGreaterThan(0);
    return p;
  };

  test('ends well for somebody with no other skills, and GBrain stops suggesting them', async () => {
    const p = await both('fg-remove');
    const r = await p.gskills(['uninstall', '--yes'], { ...p.env, FAKE_GBRAIN_FAIL: 'no-skills' });
    expect(r.status, r.out).toBe(0);
    expect(r.out).not.toContain('finish them yourself');
    expect([on(p), index(p, 'claude-code-plugins'), index(p, 'codex-user')]).toEqual([[], null, null]);
  });

  test('from one program stops the suggestions there and nowhere else', async () => {
    const p = await both('fg-remove-one');
    const r = await p.gskills(['uninstall', '--harness', 'codex', '--yes'], { ...p.env, FAKE_GBRAIN_FAIL: 'no-skills' });
    expect(r.status, r.out).toBe(0);
    expect([on(p), index(p, 'codex-user')]).toEqual([['claude-code'], null]);
    expect(index(p, 'claude-code-plugins').skills.length).toBeGreaterThan(0);
  });

  test('keeps the suggestions for skills of the person\'s own', async () => {
    const p = await both('fg-remove-own');
    const own = path.join(p.root, 'own');
    fs.mkdirSync(path.join(own, 'mine'), { recursive: true });
    fs.writeFileSync(path.join(own, 'mine', 'SKILL.md'), '---\nname: mine\n---\n');
    const config = readJson(p.paths.gbrainConfig);
    config.skills.resolver.per_harness.codex.dirs.push(own);
    fs.writeFileSync(p.paths.gbrainConfig, JSON.stringify(config));
    expect((await p.gskills(['uninstall', '--harness', 'codex', '--yes'], { ...p.env, FAKE_GBRAIN_FAIL: 'no-skills' })).status).toBe(0);
    expect([on(p), index(p, 'codex-user').skills.map((s) => s.id)]).toEqual([['claude-code', 'codex'], ['mine']]);
  });
});

test('a release that was called back is not installed', async () => {
  const p = person('fg-withdrawn');
  git(p.origin, 'tag', 'withdrawn/' + TAG, TAG + '^{}');
  expect(await p.call()).toMatchObject({ code: 11, doc: { status: 'skipped', reason: 'withdrawn' } });
  expect(fs.existsSync(p.paths.gskills)).toBe(false);
});

describe('GBrain\'s own setup of the program', () => {
  const receipt = (p, more = {}) => fs.writeFileSync(path.join(p.env.HOME, '.gbrain-connection-claude-code-1a2b.json'), JSON.stringify({ schema_version: 1, harness: 'claude-code', connection: 'local-stdio', status: 'installed', scope: 'user', gbrain_home: p.paths.gbrainDir, hooks: 'none', ...more }));
  const asked = (p) => p.setups().map((l) => l.includes('--skills-index-only'));

  test('is not redone where it is there, so hooks declined with --no-hooks stay away, also in a later update', async () => {
    const p = person('fg-connected');
    receipt(p);
    expect((await p.call(UPGRADE)).code).toBe(0);
    expect(asked(p)).toEqual([true]);
    p.release('v1.1.0');
    const r = await p.gskills(['sync'], p.env);
    expect(r.status, r.out).toBe(0);
    expect(asked(p).length).toBeGreaterThan(1);
    expect(asked(p)).not.toContain(false);
  });

  test('is done in full where it is missing or belongs to another place', async () => {
    for (const more of [null, { status: 'removed' }, { scope: 'project' }, { connection: 'remote-http' }, { gbrain_home: '/elsewhere/.gbrain' }]) {
      const p = person('fg-unconnected');
      if (more) receipt(p, more);
      expect((await p.call(UPGRADE)).code).toBe(0);
      expect(asked(p), JSON.stringify(more)).toEqual([false]);
    }
  });
});
