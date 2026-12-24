import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { askAhead, askOpenclaw, OPENCLAW_AT_ONCE } from '../../lib/install/openclaw-ask.mjs';
import { shellQuote } from '../../lib/install/util.mjs';
import { git, gskills, install, makeEnv, makeSource, publish, shimBin, testDir } from './helpers.mjs';

setDefaultTimeout(180_000);

const AGENTS = ['config', 'get', 'agents', '--json'];
const ROSTER = ['agents', 'list', '--json'];
const DIRS = ['config', 'get', 'skills.load.extraDirs', '--json'];
const list = (id) => ['skills', 'list', '--json', '--agent', id];

// A stand-in openclaw that answers with the config file's content and logs
// when each command starts and ends. It fails while a file named fail exists.
// With a file named together, a command goes on once two have started. With a
// file named alone, the one about helper fails while the one about main runs,
// and the one about main runs until that has happened. Both waits end after a
// minute. With a file named slow it takes 20 seconds.
function host(label, config = '{"n":1}') {
  const root = testDir('oc-ask-' + label);
  const state = path.join(root, 'state');
  fs.mkdirSync(state, { recursive: true });
  const configPath = path.join(state, 'openclaw.json');
  fs.writeFileSync(configPath, config);
  const log = path.join(root, 'log');
  const q = (f) => JSON.stringify(path.join(root, f));
  const until = (cond) => 'n=0; until ' + cond + ' || [ $n -ge 600 ]; do sleep 0.1; n=$((n+1)); done';
  const bothStarted = until('[ "$(grep -c "^start " ' + JSON.stringify(log) + ')" -ge 2 ]');
  const env = makeEnv(root, {
    PATH: shimBin(root, { openclaw: [
      '[ -e ' + q('alone') + ' ] && [ "$5" = main ] && : > ' + q('busy'),
      'echo "start $*" >> ' + JSON.stringify(log),
      '[ -e ' + q('fail') + ' ] && { echo offline >&2; exit 1; }',
      '[ -e ' + q('slow') + ' ] && sleep 20',
      'if [ -e ' + q('together') + ' ]; then ' + bothStarted + '; fi',
      'if [ -e ' + q('alone') + ' ]; then',
      '  if [ "$5" = main ]; then ' + until('[ -e ' + q('refused') + ' ]') + '; sleep 0.5; rm ' + q('busy'),
      '  else ' + bothStarted + '; [ -e ' + q('busy') + ' ] && { : > ' + q('refused') + '; exit 1; }; fi',
      'fi',
      'if [ "$3" = skills.load.extraDirs ]; then echo \'{"ok":false,"error":{"message":"Config path is valid but unset: skills.load.extraDirs."}}\'; echo "end $*" >> ' + JSON.stringify(log) + '; exit 1; fi',
      'echo "$*"; cat ' + JSON.stringify(configPath),
      'echo "end $*" >> ' + JSON.stringify(log),
    ].join('\n') }) + ':/usr/bin:/bin',
    OPENCLAW_STATE_DIR: state,
  });
  const starts = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter((l) => l.startsWith('start ')).map((l) => l.slice(6)) : []);
  return { root, env, configPath, log, starts };
}

describe('questions to OpenClaw', () => {
  test('each question about its config runs one command, until the config file changes', () => {
    const h = host('once');
    const first = askOpenclaw(h.env, [AGENTS, ROSTER, DIRS]);
    expect(first.map((r) => r.status)).toEqual([0, 0, 1]);
    expect(first[0].stdout).toBe('config get agents --json\n{"n":1}');
    expect(first[1].stdout).toStartWith('agents list --json\n');
    expect(first[2].stdout).toContain('valid but unset');
    expect(askOpenclaw(h.env, [DIRS, AGENTS])).toEqual([first[2], first[0]]);
    expect(h.starts().sort()).toEqual([AGENTS, ROSTER, DIRS].map((a) => a.join(' ')).sort());

    fs.writeFileSync(h.configPath, '{"n":2}');
    expect(askOpenclaw(h.env, [AGENTS])[0].stdout).toBe('config get agents --json\n{"n":2}');
    expect(askOpenclaw({ ...h.env, OPENCLAW_PROFILE: 'other' }, [AGENTS])[0].status).toBe(0);
    expect(h.starts()).toHaveLength(5);
  });

  test('skill lists, failures and a config that includes other files are asked every time', () => {
    const h = host('again');
    askOpenclaw(h.env, [list('main'), list('helper')]);
    askOpenclaw(h.env, [list('main'), list('helper')]);
    expect(h.starts()).toHaveLength(4);

    fs.writeFileSync(path.join(h.root, 'fail'), '');
    expect(askOpenclaw(h.env, [AGENTS])[0]).toMatchObject({ status: 1, stderr: 'offline\n' });
    fs.rmSync(path.join(h.root, 'fail'));
    expect(askOpenclaw(h.env, [AGENTS])[0].status).toBe(0);
    expect(h.starts()).toHaveLength(6);

    const inc = host('include', '{"$include":"./more.json"}');
    askAhead(inc.env, [AGENTS, ROSTER]);
    expect(inc.starts()).toEqual([]);
    askOpenclaw(inc.env, [AGENTS]);
    askOpenclaw(inc.env, [AGENTS]);
    expect(inc.starts()).toHaveLength(2);
    expect(askOpenclaw({ ...h.env, PATH: '/nonexistent' }, [AGENTS])).toBe(null);
  });

  test.skipIf(OPENCLAW_AT_ONCE < 2)('several questions run at the same time, and one that fails next to another is asked again alone', () => {
    const h = host('together');
    fs.writeFileSync(path.join(h.root, 'together'), '');
    askOpenclaw(h.env, [AGENTS, ROSTER]);
    expect(fs.readFileSync(h.log, 'utf8').split('\n').slice(0, 2).every((l) => l.startsWith('start '))).toBe(true);

    const alone = host('alone');
    fs.writeFileSync(path.join(alone.root, 'alone'), '');
    expect(askOpenclaw(alone.env, [list('main'), list('helper')]).map((r) => [r.status, r.stdout.split('\n')[0]])).toEqual([[0, list('main').join(' ')], [0, list('helper').join(' ')]]);
    expect(alone.starts()).toHaveLength(3);

    // One that runs out of time is not asked again.
    const slow = host('slow');
    fs.writeFileSync(path.join(slow.root, 'slow'), '');
    const began = Date.now();
    expect(askOpenclaw(slow.env, [list('main'), list('helper')], { timeout: 3_000 }).map((r) => r.signal)).toEqual(['SIGTERM', 'SIGTERM']);
    expect(Date.now() - began).toBeLessThan(15_000);
    expect(slow.starts()).toHaveLength(2);
  });

  test('a sync with nothing new asks OpenClaw no question twice', () => {
    const root = testDir('oc-ask-sync');
    const workspace = path.join(root, 'workspace');
    const state = path.join(root, 'openclaw');
    const log = path.join(root, 'log');
    for (const dir of [state, path.join(workspace, 'skills')]) fs.mkdirSync(dir, { recursive: true });
    const agents = { list: [{ id: 'main', workspace }, { id: 'helper', workspace }] };
    fs.writeFileSync(path.join(state, 'openclaw.json'), JSON.stringify({ agents }));
    const env = makeEnv(root, { GSKILLS_HOME: path.join(root, 'gskills-home'), OPENCLAW_STATE_DIR: state });
    env.PATH = shimBin(root, { openclaw: [
      'echo "$*" >> ' + JSON.stringify(log),
      'case "$1 $2 $3" in "--version  ") echo "openclaw 2026.12.18";;',
      '"config get agents") echo ' + shellQuote(JSON.stringify(agents)) + ';;',
      '"agents list --json") echo ' + shellQuote(JSON.stringify([{ id: 'main', isDefault: true }, { id: 'helper' }])) + ';;',
      '"config get skills.load.extraDirs") echo "[]";;',
      '"skills list --json") echo \'{"skills":[{"name":"one","source":"openclaw-extra"},{"name":"two","source":"openclaw-extra"}]}\';;',
      '"skills info "*) echo "{}";;',
      '*) echo null;; esac',
    ].join('\n') }) + path.delimiter + env.PATH;
    // A release that needs no GBrain.
    const edit = (dir) => {
      const names = fs.readdirSync(path.join(dir, 'skills')).filter((n) => fs.existsSync(path.join(dir, 'skills', n, 'SKILL.md')));
      fs.writeFileSync(path.join(dir, 'brain-modes.json'), JSON.stringify({ skills: Object.fromEntries(names.map((n) => [n, { brain_mode: 'none' }])) }));
      fs.writeFileSync(path.join(dir, 'sets.json'), JSON.stringify({ schema_version: 1, sets: { default: { description: 'Default skills.', skills: [] } } }));
    };
    const { origin } = publish(root, 'v1.0.0', 'skills-v1', { edit });
    git(origin, 'tag', '-f', 'stable', 'v1.0.0^{}');
    const src = makeSource(root);
    edit(src);
    const first = install(src, ['--release', 'v1.0.0', '--origin', origin, '--harness', 'openclaw', '--no-resolver-only', '--no-schedule', '--yes'], env);
    expect(first.status, first.out).toBe(0);
    fs.rmSync(log);
    // gskills looks for the host's skill folders again when it has no list of them.
    fs.rmSync(path.join(root, 'gskills-home', 'private', 'host-roots.json'), { force: true });

    const idle = gskills(['sync'], env);
    expect(idle.out).toContain('already up to date');
    const asked = fs.readFileSync(log, 'utf8').trim().split('\n').sort();
    expect(asked).toEqual([
      'agents list --json',
      'config get agents --json',
      'config get skills.load.extraDirs --json',
      'skills info one --json --agent main',
      'skills info two --json --agent main',
      'skills list --json --agent helper',
      'skills list --json --agent main',
    ]);
  });
});
