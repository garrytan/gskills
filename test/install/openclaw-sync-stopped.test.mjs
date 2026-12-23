import { expect, setDefaultTimeout, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { gskillsPaths, readJson, shellQuote } from '../../lib/install/util.mjs';
import { git, gskills, install, makeEnv, makeSource, publish, shimBin, testDir } from './helpers.mjs';

setDefaultTimeout(180_000);

// The new release changes gskills' own code, as most do, so sync runs its installer
// as a separate process. The last case keeps the code the same, so it runs in-process.
const STOPS = [
  ['openclaw-launcher', 'start', true],
  ['openclaw-standalone-workspace', 'start', true],
  ['openclaw-standalone-workspace', 'touch', true],
  ['openclaw-standalone-workspace', 'start', false],
];

const withModes = (dir) => {
  const names = fs.readdirSync(path.join(dir, 'skills')).filter((n) => fs.existsSync(path.join(dir, 'skills', n, 'SKILL.md')));
  fs.writeFileSync(path.join(dir, 'brain-modes.json'), JSON.stringify({ skills: Object.fromEntries(names.map((n) => [n, { brain_mode: 'none' }])) }) + '\n');
  fs.writeFileSync(path.join(dir, 'sets.json'), JSON.stringify({ schema_version: 1, sets: { default: { description: 'Default skills.', skills: [] } } }) + '\n');
};

for (const [step, at, newCode] of STOPS) test('gskills sync keeps and names OpenClaw workspace edits made after an update stopped in ' + step + ' (' + at + (newCode ? ', new code)' : ', same code)'), () => {
  const root = testDir('openclaw-sync-stopped');
  const workspace = path.join(root, 'workspace');
  const stateDir = path.join(root, 'openclaw');
  fs.mkdirSync(path.join(workspace, 'skills'), { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  const agents = { list: [{ id: 'main', workspace }] };
  fs.writeFileSync(path.join(stateDir, 'openclaw.json'), JSON.stringify({ agents }));
  const bin = shimBin(root, {
    openclaw: 'case "$1 $2 $3" in "--version  ") echo "openclaw 2026.12.18";; "config get agents") printf "%s\\n" ' + shellQuote(JSON.stringify(agents)) + ';; *) echo null;; esac',
  });
  const env = makeEnv(root, { GSKILLS_HOME: path.join(root, 'gskills-home'), OPENCLAW_STATE_DIR: stateDir });
  env.PATH = bin + path.delimiter + env.PATH;
  const paths = gskillsPaths(env);
  const release = (tag, fixture, changeCode = false) => {
    const edit = (dir) => { withModes(dir); if (changeCode) fs.appendFileSync(path.join(dir, 'lib', 'install', 'util.mjs'), '\n// ' + tag + '\n'); };
    const r = publish(root, tag, fixture, { edit });
    git(r.origin, 'tag', '-f', 'stable', tag + '^{}');
    return r;
  };

  const v1 = release('v1.0.0', 'skills-v1');
  const src = makeSource(root);
  withModes(src);
  const first = install(src, ['--release', 'v1.0.0', '--origin', v1.origin, '--harness', 'openclaw', '--no-resolver-only', '--no-schedule', '--yes'], env);
  expect(first.status, first.out).toBe(0);
  const copy = (...p) => path.join(workspace, 'skills', ...p);
  expect(fs.existsSync(copy('fixture-plain-helper', 'SKILL.md'))).toBe(true);

  const v2 = release('v1.1.0', 'skills-v2', newCode);
  const stopped = gskills(['sync'], { ...env, BUN_OPTIONS: '--preload=' + path.join(import.meta.dir, 'interrupt.mjs'), GSKILLS_TEST_INTERRUPT_STEP: step, GSKILLS_TEST_INTERRUPT_AT: at });
  expect(stopped.status, stopped.out).not.toBe(0);
  expect(readJson(paths.journal)).toMatchObject({ status: 'running', current_step: step });

  // One skill the release changes, one it doesn't, a new file in a third, and a new skill.
  const edits = {
    [copy('fixture-plain-helper', 'SKILL.md')]: 'EDIT-CHANGED',
    [copy('fixture-meeting-prep', 'SKILL.md')]: 'EDIT-UNCHANGED',
    [copy('fixture-recall-first', 'my-notes.md')]: 'EDIT-NOTE',
    [copy('my-later', 'SKILL.md')]: 'EDIT-OWN',
  };
  fs.mkdirSync(copy('my-later'));
  fs.writeFileSync(copy('my-later', 'SKILL.md'), '---\nname: my-later\ndescription: "Mine."\n---\n');
  for (const [file, text] of Object.entries(edits)) fs.appendFileSync(file, '\n' + text + '\n');

  const again = gskills(['sync'], env);
  expect([0, 4, 6], again.out).toContain(again.status);
  expect(again.out).toContain(newCode ? 'via verified child installer' : 'via in-process');
  expect(readJson(paths.receipt).source.commit).toBe(v2.commit);
  expect(readJson(paths.journal).status).toBe('complete');
  const replaced = Object.entries(edits).filter(([file, text]) => !fs.existsSync(file) || !fs.readFileSync(file, 'utf8').includes(text)).map(([, text]) => text);
  expect(replaced, again.out).toEqual([]);
  expect(again.out).toContain('Kept locally modified OpenClaw workspace skill(s) instead of overwriting them: fixture-meeting-prep, fixture-plain-helper, fixture-recall-first.');
});
