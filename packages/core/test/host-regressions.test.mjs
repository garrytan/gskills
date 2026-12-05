import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import test from 'node:test';
import { skillResolverOwner, startLaneWorker } from '@gskills/core/hook-lane';
import { assessSkillSafetyDiff } from '@gskills/core/safety';
import { loadLine } from '../dist/resolver/block.js';
import { validateSkillDirs } from '../dist/resolver/config.js';
import { claudePluginRoots } from '../dist/resolver/sources.js';
import { takeLaneWorker, laneWorkerReady, laneWorkerFailed } from '../dist/resolver/lane-worker.js';
import { runtime } from './runtime.mjs';

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'core-host-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('the first enabled foreign hook uses its host config, with inherited HOME and inline overrides', async t => {
  const home = temp(t), host = runtime(home), foreign = join(home, '.gskills');
  mkdirSync(foreign);
  const config = join(foreign, 'settings.json');
  writeFileSync(config, JSON.stringify({ skills: { resolver: { enabled: true, harnesses: ['claude-code'] } } }));
  const command = 'GSKILLS_HOOK_LANE=skill-resolver gskills hook user-prompt';
  const wire = entry => writeFileSync(host.paths.claudeUserSettings, JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [entry] }] } }));
  wire({ command });
  const owner = (adapters, env = { HOME: home }) => skillResolverOwner('claude-code', 'user-prompt', home, host, adapters, env);
  assert.equal(await owner(), undefined);
  assert.equal(await owner({ resolveForeignConfigFile(root, vars) {
    assert.equal(root, foreign);
    assert.equal(vars.GSKILLS_HOOK_LANE, 'skill-resolver');
    return config;
  } }), foreign);
  wire({ _gskills: 'skill-resolver-v1', command: "GSKILLS_HOME='" + foreign + "' gskills hook user-prompt" });
  assert.equal(await owner({ resolveForeignConfigFile: root => join(root, 'settings.json') }, { HOME: home, GSKILLS_HOME: home }), foreign);
  writeFileSync(join(foreign, 'config.json'), JSON.stringify({ skills: { resolver: { enabled: true, harnesses: ['claude-code'] } } }));
  assert.equal(await owner(), foreign);
});

test('outbound statements inspect every host, in order, regardless of spacing', () => {
  const a = 'https://one.example', b = 'https://two.example', c = 'https://three.example';
  for (const urls of [[a, b, c], [c, b, a]]) {
    const r = assessSkillSafetyDiff('Fetch ' + b, 'Fetch ' + urls.join(' '.repeat(90)));
    assert.equal(r.safe, false);
    assert.deepEqual(r.findings.map(f => f.detail).sort(), ['new outbound host: one.example', 'new outbound host: three.example']);
  }
});

test('one-shot workers are not reused and an earlier exit cannot poison the next turn', async t => {
  const dir = temp(t), entry = join(dir, 'worker.mjs');
  writeFileSync(entry, "import {parentPort} from 'node:worker_threads'; parentPort.on('message', () => {}); parentPort.postMessage({ ready:true });");
  const first = startLaneWorker(entry);
  assert.equal(takeLaneWorker(entry, {}), first);
  const next = takeLaneWorker(entry, {});
  try {
    assert.notEqual(next, first);
    assert.ok(await laneWorkerReady(first));
    assert.ok(await laneWorkerReady(next));
    await first.terminate();
    assert.equal(laneWorkerFailed(next), false);
  } finally { await next.terminate(); }
  const stopped = startLaneWorker(entry);
  await laneWorkerReady(stopped);
  const exited = once(stopped, 'exit');
  await stopped.terminate();
  await exited;
  const fresh = startLaneWorker(entry);
  try { assert.notEqual(fresh, stopped); assert.ok(await laneWorkerReady(fresh)); }
  finally { await fresh.terminate(); }
});

test('directory validation, plugin discovery and OpenClaw hints use native paths', t => {
  const root = temp(t);
  assert.deepEqual(validateSkillDirs([root], 'dirs'), [root]);
  assert.throws(() => validateSkillDirs(['relative'], 'dirs'));
  assert.throws(() => validateSkillDirs([root + sep + '..' + sep + 'elsewhere'], 'dirs'));
  const line = path => loadLine('openclaw', undefined, { readRoot: root, paths: [path] });
  assert.equal(line(join(root, 'one')), line(root));
  assert.notEqual(line(root + '-other'), line(root));
  assert.notEqual(line(root + sep + '..' + sep + 'outside'), line(root));
  const plugins = join(root, 'plugins');
  mkdirSync(plugins);
  writeFileSync(join(root, 'settings.json'), JSON.stringify({ enabledPlugins: { books: true, other: true } }));
  writeFileSync(join(plugins, 'installed_plugins.json'), JSON.stringify({ plugins: { books: [{ installPath: plugins }], other: [{ installPath: '.' }] } }));
  assert.deepEqual(claudePluginRoots(root).roots, [plugins]);
});
test('a destination before the outbound verb is still a destination', () => {
  const result = assessSkillSafetyDiff('', 'At https://one.example send to https://two.example');
  assert.deepEqual(result.findings.filter(f => f.detail.startsWith('new outbound host:')).map(f => f.detail),
    ['new outbound host: one.example', 'new outbound host: two.example']);
});
