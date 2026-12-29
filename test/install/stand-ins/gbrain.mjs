// A stand-in for the gbrain command, enough for gskills follow's tests: its
// configuration file, a skills-index-only setup that builds a catalog of the
// skill names it finds, and the catalog status. FAKE_GBRAIN_FAIL=setup makes
// setup fail, and FAKE_GBRAIN_FAIL=config-get makes config get fail.
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const dir = path.join(process.env.GBRAIN_HOME || process.env.HOME, '.gbrain');
const configFile = path.join(dir, 'config.json');
const read = (p, d) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return d; } };
const write = (p, v) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, JSON.stringify(v, null, 2) + '\n'); };
const config = () => read(configFile, {});
const get = (doc, key) => key.split('.').reduce((o, k) => (o && typeof o === 'object' ? o[k] : undefined), doc);
function set(doc, key, value) {
  const keys = key.split('.');
  let o = doc;
  for (const k of keys.slice(0, -1)) o = o[k] && typeof o[k] === 'object' ? o[k] : (o[k] = {});
  if (value === undefined) delete o[keys.at(-1)]; else o[keys.at(-1)] = value;
  return doc;
}
const CODEX_DIRS = 'skills.resolver.per_harness.codex.dirs';
const HERMES_DIRS = 'skills.resolver.per_harness.hermes.dirs';
const DIR_KEYS = new Set([CODEX_DIRS, HERMES_DIRS]);
const catalogOf = (h) => (h === 'codex' ? 'codex-user' : h === 'hermes' ? 'hermes-user' : 'claude-code-plugins');

function names(root) {
  const out = [];
  const queue = [root];
  while (queue.length) {
    const d = queue.shift();
    let entries = [];
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const md = path.join(d, e.name, 'SKILL.md');
      if (!fs.existsSync(md)) { queue.push(path.join(d, e.name)); continue; }
      out.push({ id: /\nname:\s*(\S+)/.exec(fs.readFileSync(md, 'utf8'))?.[1] ?? e.name, path: md });
    }
  }
  return out;
}

if (args[0] === '--version') console.log('0.40.0');
else if (args[0] === 'config' && args[1] === 'get') {
  if (process.env.FAKE_GBRAIN_FAIL === 'config-get') { process.stderr.write('stand-in: could not open the brain\n'); process.exit(1); }
  const v = get(config(), args[2]);
  if (v === undefined) { process.stderr.write('Config key not found: ' + args[2] + '\n'); process.exit(1); }
  console.log(JSON.stringify(v));
} else if (args[0] === 'config' && args[1] === 'set') {
  write(configFile, set(config(), args[2], DIR_KEYS.has(args[2]) ? args[3].split(',').filter(Boolean) : args[3]));
} else if (args[0] === 'config' && args[1] === 'unset') {
  write(configFile, set(config(), args[2], undefined));
} else if (args[0] === 'setup') {
  if (process.env.FAKE_GBRAIN_FAIL === 'setup') { process.stderr.write('stand-in: setup failed\n'); process.exit(1); }
  const h = args[1];
  const indexOnly = args.includes('--skills-index-only');
  if (indexOnly && args[args.indexOf('--skill-loading') + 1] === 'off') {
    const doc = config();
    set(doc, 'skills.resolver.harnesses', (get(doc, 'skills.resolver.harnesses') ?? []).filter((x) => x !== h));
    write(configFile, doc);
    fs.rmSync(path.join(dir, 'skill-index', catalogOf(h)), { recursive: true, force: true });
    process.exit(0);
  }
  if (args.includes('--skill-loading')) {
    const doc = config();
    set(doc, 'skills.resolver.enabled', true);
    const cur = get(doc, 'skills.resolver.harnesses');
    const next = Array.isArray(cur) ? [...new Set([...cur, h])] : [h];
    set(doc, 'skills.resolver.harnesses', next);
    write(configFile, doc);
  }
  let skills; let source;
  if (h === 'codex' || h === 'hermes') {
    const dirKey = h === 'hermes' ? HERMES_DIRS : CODEX_DIRS;
    const dirs = get(config(), dirKey) ?? [];
    skills = dirs.flatMap((d) => names(d));
    source = { kind: 'dir', dirs };
    if (h === 'hermes' && !indexOnly) {
      const hHome = process.env.HERMES_HOME || path.join(process.env.HOME, '.hermes');
      const cfgPath = path.join(hHome, 'config.yaml');
      fs.mkdirSync(hHome, { recursive: true });
      const prev = fs.existsSync(cfgPath) ? fs.readFileSync(cfgPath, 'utf8') : '';
      const stripped = prev.replace(/# gbrain:turn-rule:begin[\s\S]*?# gbrain:turn-rule:end\n?/g, '');
      if (/^hooks\s*:/m.test(stripped)) {
        process.stderr.write('config.yaml already has a top-level hooks: key outside gbrain markers\n');
        process.exit(1);
      }
      const block = '# gbrain:turn-rule:begin\nhooks:\n  pre_llm_call:\n    - command: "gbrain skills resolve --harness hermes"\n# gbrain:turn-rule:end\n';
      fs.writeFileSync(cfgPath, (stripped && !stripped.endsWith('\n') ? stripped + '\n' : stripped) + block);
    }
  } else {
    const ip = read(path.join(process.env.CLAUDE_CONFIG_DIR || path.join(process.env.HOME, '.claude'), 'plugins', 'installed_plugins.json'), { plugins: {} });
    skills = Object.entries(ip.plugins).flatMap(([id, list]) => names(path.join(list[0].installPath, 'skills')).map((s) => ({ ...s, id: id.split('@')[0] + ':' + s.id })));
    source = { kind: 'claude_plugins' };
  }
  if (indexOnly && !skills.length && process.env.FAKE_GBRAIN_FAIL === 'no-skills') {
    process.stderr.write('Error [skill_resolver_setup_incomplete]: The skill resolver was not turned on: no user-level skill directory exists (scanned nothing). Nothing was written.\n');
    process.exit(1);
  }
  write(path.join(dir, 'skill-index', catalogOf(h), 'receipt.json'), { catalog: { name: catalogOf(h), skill_count: skills.length, source }, skills });
  if (args.includes('--json')) console.log(JSON.stringify({ skill_resolver: { mode: 'on', status: 'ok', catalog: catalogOf(h), skill_count: skills.length } }));
} else if (args[0] === 'skills' && args[1] === 'pin') {
  const sub = args[2];
  const ci = args.indexOf('--catalog');
  const catalog = ci >= 0 ? args[ci + 1] : 'claude-code-plugins';
  const pinsFile = path.join(dir, 'pins-' + catalog + '.json');
  const pins = read(pinsFile, []);
  if (sub === 'list') {
    if (args.includes('--json')) console.log(JSON.stringify({ catalog, pins: pins.map((name) => ({ name })) }));
    else console.log(pins.join('\n'));
  } else if (sub === 'add') {
    const id = args[3];
    if (id && !pins.includes(id)) { pins.push(id); write(pinsFile, pins); }
  } else if (sub === 'remove') {
    const id = args[3];
    write(pinsFile, pins.filter((x) => x !== id));
  }
} else if (args[0] === 'skills' && args[1] === 'index' && args[2] === 'build') {
  const c = args[args.indexOf('--catalog') + 1];
  const dirs = [];
  for (let i = 0; i < args.length; i++) if (args[i] === '--dir' && args[i + 1]) dirs.push(args[i + 1]);
  const skills = dirs.flatMap((d) => names(d));
  const source = { kind: 'dir', dirs };
  write(path.join(dir, 'skill-index', c, 'receipt.json'), { catalog: { name: c, skill_count: skills.length, source }, skills });
  if (args.includes('--json')) console.log(JSON.stringify({ schema_version: 1, catalog: { catalog: c, skill_count: skills.length, source } }));
} else if (args[0] === 'skills' && args[1] === 'index' && args[2] === 'status') {
  const c = args[args.indexOf('--catalog') + 1];
  const r = read(path.join(dir, 'skill-index', c, 'receipt.json'), null);
  console.log(JSON.stringify({ schema_version: 1, catalogs: [r ? { catalog: c, present: true, fresh: true, receipt: { skill_count: r.catalog.skill_count, source: r.catalog.source } } : { catalog: c, present: false, fresh: null, stale_reason: 'never built' }] }));
} else { process.stderr.write('stand-in gbrain: unknown ' + args.join(' ') + '\n'); process.exit(2); }
