import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { writeHooks } from '../../lib/install/codex.mjs';
import { codexLoads, configError, headerLine, keyLine, quoteKey, readModel, tokenize } from '../../lib/install/guard-codex.mjs';
import { guardError, guardStatus, loadTable, newlyLines, syncGuard, tableNames, TESTED } from '../../lib/install/guard.mjs';
import { Journal, rollback } from '../../lib/install/journal.mjs';
import { gskillsPaths, readJson, sha256, shellQuote, writeJson } from '../../lib/install/util.mjs';
import { install, jsonError, makeEnv, makeLinkedEnv, makeSource, REPO, run, shimBin, testDir } from './helpers.mjs';

setDefaultTimeout(600_000);

const STAND_INS = path.join(REPO, 'test', 'install', 'stand-ins');
const NAMES = tableNames(loadTable(REPO));
const SECRET = 'marker-' + 'only-in-the-file-' + 'q7z';

// A gskills home for Codex at level 2 at the tested version, with config.toml
// written straight to disk and the stand-in codex first on PATH: no install.
function home(label, { config, level = 2, guard, harnesses = { codex: { version: TESTED.codex } }, extra = {} } = {}) {
  const root = testDir(label);
  const shim = shimBin(root, { codex: 'exec ' + shellQuote(process.execPath) + ' ' + shellQuote(path.join(STAND_INS, 'codex.mjs')) + ' "$@"' });
  const env = makeEnv(root, { PATH: shim + ':' + process.env.PATH, ...extra });
  const paths = { ...gskillsPaths(env), claudeManagedSettings: path.join(root, 'no-managed-settings.json') };
  fs.mkdirSync(paths.gskills, { recursive: true });
  writeJson(paths.state, { schema_version: 1, level, harnesses, skills: {}, ...(guard ? { guard } : {}) });
  if (config !== undefined) { fs.mkdirSync(paths.codex, { recursive: true }); fs.writeFileSync(paths.codexConfig, config); }
  return { root, env, paths };
}
const sync = (h, opts = {}) => syncGuard(h.paths, { tableDir: REPO, env: h.env, ...opts });
const text = (h) => fs.readFileSync(h.paths.codexConfig, 'utf8');
const parsed = (h) => Bun.TOML.parse(text(h));
const guardOf = (h) => readJson(h.paths.state).guard;
const modeOf = (h, server, tool) => parsed(h).mcp_servers?.[server]?.tools?.[tool]?.approval_mode;
const setState = (h, f) => writeJson(h.paths.state, f(readJson(h.paths.state)));

const TWO = '# my servers\n[mcp_servers.gmail]\ncommand = "npx"\nargs = [\n  "-y", # pinned\n  "gmail-mcp",\n]\n\n# second server, with a dot and a space in its name\n[mcp_servers."team mail.v2"]\nurl = "https://mail.example.invalid/mcp"\n\n[profiles.fast]\nmodel = "x"\n';

describe('the Codex lock', () => {
  test('at level 2 it adds one marked approval_mode = "prompt" table per table tool under each defined server, leaves every other line as it was, and a second sync changes nothing', () => {
    const h = home('cx-write', { config: TWO });
    const out = sync(h).harnesses.codex;
    expect(out.result, out.reason).toBe('committed');
    for (const s of ['gmail', 'team mail.v2']) for (const t of NAMES) expect(modeOf(h, s, t)).toBe('prompt');
    const kept = text(h).split('\n').filter((l) => !l.includes('# gskills guard'));
    expect(kept.join('\n')).toBe(TWO);
    expect(text(h)).toContain(headerLine('team mail.v2', NAMES[0]));
    expect(text(h)).toContain('[mcp_servers."team mail.v2".tools.');
    const g = guardOf(h);
    expect(g.entries.codex.file).toBe(h.paths.codexConfig);
    expect(g.entries.codex.home).toBe(h.paths.codex);
    expect(g.entries.codex.keys.length).toBe(NAMES.length * 2);
    expect(out.guarded.length).toBe(NAMES.length * 2);
    const { profiles } = parsed(h);
    expect(profiles).toEqual({ fast: { model: 'x' } });
    const again = sync(h).harnesses.codex;
    expect(again.result).toBe('unchanged');
  });

  test('it never writes under a server config.toml does not define, and declines servers in shapes it does not edit', () => {
    const config = [
      '[profiles.p.mcp_servers.elsewhere]', 'command = "x"',
      '[mcp_servers]', 'inline = { command = "x" }',
      "[mcp_servers.'lit']", 'command = "x"',
      '[mcp_servers.dotted]', 'command = "x"', 'tools.send_email.approval_mode = "approve"',
      '[mcp_servers.multi]', 'command = "x"', 'note = """', 'two', 'lines"""',
      '[mcp_servers.ok]', 'command = "x"', '',
    ].join('\n');
    const h = home('cx-shapes', { config });
    const out = sync(h).harnesses.codex;
    const doc = parsed(h);
    expect(out.result, out.reason).toBe('committed');
    expect(doc.mcp_servers.elsewhere).toBeUndefined();
    expect(doc.profiles.p.mcp_servers.elsewhere.tools).toBeUndefined();
    expect(doc.mcp_servers.inline.tools).toBeUndefined();
    expect(doc.mcp_servers.lit.tools).toBeUndefined();
    expect(doc.mcp_servers.dotted.tools).toEqual({ send_email: { approval_mode: 'approve' } });
    expect(doc.mcp_servers.multi.tools).toBeUndefined();
    expect(Object.keys(doc.mcp_servers.ok.tools).sort()).toEqual([...NAMES].sort());
    expect(out.gaps.map((g) => g.server).sort()).toEqual(['dotted', 'inline', 'lit', 'multi']);
  });

  test('a setting of the person\'s is honoured and listed, a server-wide approve is overridden and named, and lock takes a setting over and reset gives it back', () => {
    const config = '[mcp_servers.gmail]\ncommand = "x"\ndefault_tools_approval_mode = "approve"\n[mcp_servers.gmail.tools.send_email]\napproval_mode = "approve" # mine\nlabel = "kept"\n';
    const h = home('cx-person', { config });
    let out = sync(h).harnesses.codex;
    expect(modeOf(h, 'gmail', 'send_email')).toBe('approve');
    expect(out.honoured).toEqual([{ server: 'gmail', tool: 'send_email', value: 'approve' }]);
    expect(out.blanket).toEqual(['gmail (default_tools_approval_mode = "approve")']);
    expect(modeOf(h, 'gmail', NAMES.find((n) => n !== 'send_email'))).toBe('prompt');
    const st = guardStatus(h.paths, readJson(h.paths.state), { tableDir: REPO }).harnesses.codex;
    expect(st.gaps).toContainEqual({ reason: 'your setting: approve; gskills guard lock codex:gmail/send_email guards it', tool: 'codex:gmail/send_email' });
    setState(h, (s) => ({ ...s, guard: { ...s.guard, codex: { allow: [], lock: [{ server: 'gmail', tool: 'send_email' }] } } }));
    out = sync(h).harnesses.codex;
    expect(modeOf(h, 'gmail', 'send_email')).toBe('prompt');
    expect(parsed(h).mcp_servers.gmail.tools.send_email.label).toBe('kept');
    expect(guardOf(h).entries.codex.keys.find((k) => k.tool === 'send_email').prior).toBe('approval_mode = "approve" # mine');
    setState(h, (s) => ({ ...s, guard: { ...s.guard, codex: { allow: [], lock: [] } } }));
    sync(h);
    expect(text(h)).toContain('approval_mode = "approve" # mine');
    expect(guardOf(h).entries.codex.keys.some((k) => k.tool === 'send_email')).toBe(false);
  });

  test('a person\'s edit to a taken-over line is kept on reset, and the entry is reported removed, not confirmed', () => {
    const config = '[mcp_servers.gmail]\ncommand = "x"\n[mcp_servers.gmail.tools.send_email]\napproval_mode = "approve"\n';
    const h = home('cx-person-edit', { config, guard: { codex: { allow: [], lock: [{ server: 'gmail', tool: 'send_email' }] } } });
    sync(h);
    fs.writeFileSync(h.paths.codexConfig, text(h).replace(keyLine('gmail', 'send_email'), 'approval_mode = "writes"'));
    setState(h, (s) => ({ ...s, guard: { ...s.guard, codex: { allow: [], lock: [] } } }));
    const out = sync(h).harnesses.codex;
    expect(modeOf(h, 'gmail', 'send_email')).toBe('writes');
    expect(out.vanished).toEqual(['gmail/send_email']);
  });

  test('a tool table of the person\'s with other fields gets only the key, and removal takes only the key out', () => {
    const config = '[mcp_servers.gmail]\ncommand = "x"\n[mcp_servers.gmail.tools.send_email]\ntimeout = 5\n';
    const h = home('cx-sibling', { config });
    sync(h);
    expect(parsed(h).mcp_servers.gmail.tools.send_email).toEqual({ timeout: 5, approval_mode: 'prompt' });
    sync(h, { off: true });
    expect(text(h)).toBe(config);
  });

  test('a sibling field the person adds to gskills\' table keeps the table header on removal', () => {
    const h = home('cx-sibling-later', { config: '[mcp_servers.gmail]\ncommand = "x"\n' });
    sync(h);
    fs.writeFileSync(h.paths.codexConfig, text(h).replace(keyLine('gmail', 'send_email'), keyLine('gmail', 'send_email') + '\ntimeout = 9'));
    sync(h, { off: true });
    expect(parsed(h).mcp_servers.gmail.tools).toEqual({ send_email: { timeout: 9 } });
  });

  test('codex:<server>/<tool> allow clears that one server\'s entry; other servers and Claude Code keep asking', () => {
    const h = home('cx-allow', { config: TWO, harnesses: { codex: { version: TESTED.codex }, 'claude-code': { version: TESTED['claude-code'] } } });
    writeJson(h.paths.claudeSettings, {});
    sync(h);
    setState(h, (s) => ({ ...s, guard: { ...s.guard, codex: { allow: [{ server: 'gmail', tool: 'send_email' }], lock: [] } } }));
    const out = sync(h, { settled: ['codex:gmail/send_email'] });
    expect(out.harnesses.codex.remove).toEqual(['gmail/send_email']);
    expect(modeOf(h, 'gmail', 'send_email')).toBeUndefined();
    expect(modeOf(h, 'team mail.v2', 'send_email')).toBe('prompt');
    expect(readJson(h.paths.claudeSettings).permissions.ask).toContain('mcp__*__send_email');
    expect(guardOf(h).removed_unconfirmed).toEqual([]);
  });

  test('a bare allow clears the tool on every Codex server, and level 1, level 0, guard off and an older Codex take every entry out', () => {
    const h = home('cx-levels', { config: TWO });
    sync(h);
    setState(h, (s) => ({ ...s, guard: { ...s.guard, allow: { send_email: { by: 'command' } } } }));
    sync(h);
    expect(modeOf(h, 'gmail', 'send_email')).toBeUndefined();
    expect(modeOf(h, 'team mail.v2', 'send_email')).toBeUndefined();
    for (const opts of [{ level: 1 }, { level: 0 }, { off: true }, { versions: { codex: '0.171.0' } }]) {
      sync(h, { level: 2, versions: { codex: TESTED.codex } });
      expect(text(h)).toContain('# gskills guard');
      const out = sync(h, opts).harnesses.codex;
      expect(text(h), JSON.stringify(opts)).toBe(TWO);
      if (opts.versions) expect(out.reason).toContain('older than ' + TESTED.codex);
    }
  });

  test('an entry deleted by hand is removed, not confirmed; a server removed with its tools is only dropped, and guarded again when it comes back', () => {
    const h = home('cx-removed', { config: TWO });
    sync(h);
    const lines = text(h).split('\n');
    const i = lines.indexOf(headerLine('gmail', 'send_email'));
    lines.splice(i, 2);
    fs.writeFileSync(h.paths.codexConfig, lines.join('\n'));
    let out = sync(h).harnesses.codex;
    expect(out.vanished).toEqual(['gmail/send_email']);
    expect(modeOf(h, 'gmail', 'send_email')).toBeUndefined();
    expect(guardOf(h).removed_unconfirmed).toEqual([{ harness: 'codex', server: 'gmail', tool: 'send_email' }]);
    expect(guardOf(h).allow).toEqual({});
    const noGmail = text(h).split('\n').filter((l) => !l.startsWith('[mcp_servers."gmail"') && !/^\[mcp_servers\.gmail\]/.test(l)).join('\n');
    const removed = text(h).replace(/\[mcp_servers\.gmail\][\s\S]*?(?=\n# second)/, '');
    fs.writeFileSync(h.paths.codexConfig, removed);
    expect(noGmail).toBeDefined();
    out = sync(h).harnesses.codex;
    expect(out.vanished).toEqual([]);
    const g = guardOf(h);
    expect(g.entries.codex.keys.some((k) => k.server === 'gmail')).toBe(false);
    expect(g.removed_unconfirmed).toEqual([]);
    fs.writeFileSync(h.paths.codexConfig, text(h) + '\n[mcp_servers.gmail]\ncommand = "npx"\n');
    sync(h);
    for (const t of NAMES) expect(modeOf(h, 'gmail', t)).toBe('prompt');
  });

  test('gskills\' own table left under a server that is gone is taken out before anything else; any other such table is refused and named by line', () => {
    const h = home('cx-orphan', { config: '[mcp_servers.gmail]\ncommand = "x"\n\n[mcp_servers.other]\ncommand = "y"\n' });
    sync(h);
    fs.writeFileSync(h.paths.codexConfig, text(h).replace('[mcp_servers.gmail]\ncommand = "x"\n', ''));
    expect(codexLoads(text(h), { env: h.env, bin: path.join(h.root, 'shim-codex', 'codex') }).config.kind).toBe('invalid transport');
    const out = sync(h).harnesses.codex;
    expect(out.swept.length).toBe(NAMES.length);
    expect(Object.keys(parsed(h).mcp_servers)).toEqual(['other']);
    fs.writeFileSync(h.paths.codexConfig, text(h) + '[mcp_servers.gone.tools.send_email]\napproval_mode = "prompt"\n');
    const before = text(h);
    const refused = sync(h);
    expect(refused.harnesses.codex.code).toBe('GSKILLS_GUARD_ORPHAN');
    const n = before.split('\n').indexOf('[mcp_servers.gone.tools.send_email]') + 1;
    expect(refused.harnesses.codex.reason).toContain('gone/send_email at lines ' + n + ', ' + (n + 1));
    expect(text(h)).toBe(before);
    expect(guardError(refused).code).toBe('GSKILLS_GUARD_ORPHAN');
  });

  test('a server GBrain\'s setup owns is left to GBrain and named as a gap', () => {
    const h = home('cx-gbrain', { config: '# gbrain setup (gbrain): owned by fingerprint; `gbrain setup codex --remove` deletes it while unchanged\n[mcp_servers.gbrain]\ncommand = "gbrain"\n\n[mcp_servers.gmail]\ncommand = "x"\n' });
    const out = sync(h).harnesses.codex;
    expect(parsed(h).mcp_servers.gbrain.tools).toBeUndefined();
    expect(modeOf(h, 'gmail', 'send_email')).toBe('prompt');
    expect(out.gaps).toEqual([{ reason: expect.stringContaining('GBrain\'s setup owns its table'), server: 'gbrain' }]);
  });

  test('keys are quoted and escaped, and a tool name with a dot is one key', () => {
    const h = home('cx-quote', { config: '[mcp_servers."we\\"ird"]\ncommand = "x"\n', guard: { lock: ['post.v2'] } });
    sync(h);
    expect(modeOf(h, 'we"ird', 'post.v2')).toBe('prompt');
    expect(text(h)).toContain('[mcp_servers."we\\"ird".tools."post.v2"] # gskills guard');
    expect(quoteKey('a\nb')).toBe('"a\\u000ab"');
    expect(tokenize('[a."b.c"]\nx = 1\n')[0].path).toEqual(['a', 'b.c']);
  });

  test('a Windows-style file keeps its line endings', () => {
    const config = '[mcp_servers.gmail]\r\ncommand = "x"\r\n';
    const h = home('cx-crlf', { config });
    sync(h);
    expect(text(h).split('\n').every((l, i, a) => i === a.length - 1 || l.endsWith('\r'))).toBe(true);
    sync(h, { off: true });
    expect(text(h)).toBe(config);
  });

  test('a server table followed by gskills\' trust block survives guard sync and the next hook write, and Codex still loads the file', () => {
    const h = home('cx-trust', { config: '[mcp_servers.gmail]\ncommand = "x"\n' });
    fs.mkdirSync(path.join(h.root, 'bunbin'), { recursive: true });
    writeHooks(h.paths, process.execPath);
    expect(parsed(h).hooks?.state).toBeUndefined();
    const key = h.paths.codexHooks + ':session_start:0:0';
    fs.appendFileSync(h.paths.codexConfig, '\n[hooks.state.' + JSON.stringify(key) + ']\ntrusted_hash = "existing-user-entry"\n');
    sync(h);
    writeHooks(h.paths, process.execPath);
    const doc = parsed(h);
    for (const t of NAMES) expect(doc.mcp_servers.gmail.tools[t].approval_mode).toBe('prompt');
    expect(doc.hooks.state).toEqual({ [key]: { trusted_hash: 'existing-user-entry' } });
    expect(readJson(h.paths.codexHooks).hooks.UserPromptSubmit).toHaveLength(1);
    expect(codexLoads(text(h), { env: h.env, bin: path.join(h.root, 'shim-codex', 'codex') }).ok).toBe(true);
    expect(sync(h).harnesses.codex.result).toBe('unchanged');
  });

  test('no config.toml, or one with no servers, writes nothing and reads as partly, never as guarded', () => {
    const h = home('cx-empty');
    expect(sync(h).harnesses.codex.result).toBe('unchanged');
    expect(fs.existsSync(h.paths.codexConfig)).toBe(false);
    const st = guardStatus(h.paths, readJson(h.paths.state), { tableDir: REPO }).harnesses.codex;
    expect(st.state).toBe('partly');
    expect(st.gaps.map((g) => g.reason).join(' ')).toContain('no MCP servers');
  });

  test('status names ChatGPT apps, plugins, the auto-reviewer, a profile and a trusted project that overrides a guarded tool, and features.apps = false takes the apps gap away', () => {
    const root = testDir('cx-project');
    fs.mkdirSync(path.join(root, '.codex'), { recursive: true });
    fs.writeFileSync(path.join(root, '.codex', 'config.toml'), '[mcp_servers.gmail]\ncommand = "x"\n[mcp_servers.gmail.tools.send_email]\napproval_mode = "approve"\n[mcp_servers.projonly]\ncommand = "y"\n');
    const config = '[mcp_servers.gmail]\ncommand = "x"\n[plugins."mail-pack"]\nenabled = true\n[profiles.p1.mcp_servers.gmail.tools.send_email]\napproval_mode = "approve"\n[projects.' + quoteKey(root) + ']\ntrust_level = "trusted"\n';
    const h = home('cx-surround', { config: 'approvals_reviewer = "auto_review"\n' + config });
    sync(h);
    const st = guardStatus(h.paths, readJson(h.paths.state), { tableDir: REPO }).harnesses.codex;
    const reasons = st.gaps.map((g) => g.reason).join('\n');
    expect(st.state).toBe('partly');
    expect(reasons).toContain('ChatGPT apps: not guarded');
    expect(reasons).toContain('mail-pack');
    expect(reasons).toContain('Codex\'s reviewer, not you');
    expect(reasons).toContain('profile p1');
    expect(reasons).toContain('partly locked: overridden in ' + path.join(root, '.codex', 'config.toml'));
    expect(reasons).toContain('projonly');
    expect(st.unverified).toContain('ChatGPT apps');
    const h2 = home('cx-apps-off', { config: '[features]\napps = false\n[mcp_servers.gmail]\ncommand = "x"\n' });
    sync(h2);
    const st2 = guardStatus(h2.paths, readJson(h2.paths.state), { tableDir: REPO }).harnesses.codex;
    expect(st2.state, JSON.stringify(st2.gaps)).toBe('asks_first');
    expect(st2.configured.length).toBe(NAMES.length);
  });
});

describe('checking with Codex before the write', () => {
  const bin = (h) => path.join(h.root, 'shim-codex', 'codex');

  test('Codex reads the candidate in a private folder that holds only config.toml, with that folder as its home and working folder, and the folder is gone after', () => {
    const h = home('cx-private', { config: '[mcp_servers.gmail]\ncommand = "x"\n' });
    fs.writeFileSync(path.join(h.paths.codex, 'auth.json'), '{"token":"' + SECRET + '"}');
    const log = path.join(h.root, 'codex-log.jsonl');
    const out = syncGuard(h.paths, { tableDir: REPO, env: { ...h.env, FAKE_CODEX_LOG: log } }).harnesses.codex;
    expect(out.result).toBe('committed');
    const calls = fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(calls.length).toBe(1);
    for (const c of calls) {
      expect(c.files).toEqual(['config.toml']);
      expect(c.cwd).toBe(c.home);
      expect(c.mode).toBe('700');
      expect(fs.existsSync(c.home)).toBe(false);
    }
  });

  test('a timeout, a signal, a missing codex and output it does not recognise each give no answer, and nothing is written', () => {
    const h = home('cx-unavailable', { config: 'x = 1\n' });
    const t = '[mcp_servers.gmail]\ncommand = "x"\n';
    expect(codexLoads(t, { env: { ...h.env, FAKE_CODEX_MODE: 'hang' }, bin: bin(h), timeout: 1500 }).unavailable.kind).toContain('timed out');
    expect(codexLoads(t, { env: { ...h.env, FAKE_CODEX_MODE: 'signal' }, bin: bin(h) }).unavailable.kind).toBe('stopped by SIGKILL');
    expect(codexLoads(t, { env: h.env, bin: path.join(h.root, 'no-such-codex') }).unavailable.kind).toContain('not on PATH');
    expect(codexLoads(t, { env: { ...h.env, FAKE_CODEX_MODE: 'garbage' }, bin: bin(h) }).unavailable.kind).toContain('does not recognise');
    expect(codexLoads(t, { env: { ...h.env, FAKE_CODEX_MODE: 'missing-output' }, bin: bin(h) }).unavailable.kind).toContain('does not recognise');
    const g = home('cx-unavailable-sync', { config: t, extra: { FAKE_CODEX_MODE: 'garbage' } });
    const out = sync(g);
    expect(out.harnesses.codex.code).toBe('GSKILLS_GUARD_CODEX_UNAVAILABLE');
    expect(fs.readFileSync(g.paths.codexConfig, 'utf8')).toBe(t);
    const e = guardError(out);
    expect(e.code).toBe('GSKILLS_GUARD_CODEX_UNAVAILABLE');
    expect(e.context.version).toBe(TESTED.codex);
  });

  test('a removal needs no answer from Codex, so guard off works with Codex gone', () => {
    const h = home('cx-off-no-codex', { config: '[mcp_servers.gmail]\ncommand = "x"\n' });
    sync(h);
    const out = syncGuard(h.paths, { tableDir: REPO, env: { ...h.env, PATH: '/usr/bin:/bin' }, off: true });
    expect(out.failed).toEqual([]);
    expect(text(h)).toBe('[mcp_servers.gmail]\ncommand = "x"\n');
  });

  test('a server Codex refuses is left as it was and the others are written; the refused lines are printed for adding by hand', () => {
    const h = home('cx-refused', { config: '[mcp_servers.bad]\ncommand = "x"\n[mcp_servers.good]\ncommand = "y"\n', extra: { FAKE_CODEX_REFUSE: 'bad' } });
    const out = sync(h);
    const r = out.harnesses.codex;
    expect(r.code).toBe('GSKILLS_GUARD_CODEX_REFUSED');
    expect(r.refused_servers).toEqual(['bad']);
    expect(parsed(h).mcp_servers.bad.tools).toBeUndefined();
    expect(modeOf(h, 'good', 'send_email')).toBe('prompt');
    const e = guardError(out);
    expect(e.code).toBe('GSKILLS_GUARD_CODEX_REFUSED');
    expect(e.recovery).toContain(headerLine('bad', NAMES[0]));
    expect(guardError(out, { partial: true, applied: 'Level 2 is set.' }).code).toBe('GSKILLS_GUARD_PARTIAL');
  });

  test('a server check that gets no answer after a refusal reports Codex unavailable, not refused, and adds nothing', () => {
    const config = '[mcp_servers.bad]\ncommand = "x"\n[mcp_servers.good]\ncommand = "y"\n';
    const h = home('cx-refused-then-unavailable', { config });
    const calls = [];
    const codexLoads = (t) => {
      calls.push(t);
      if (calls.length === 1) return { ok: false, config: { kind: 'unknown field', line: 3, column: 1, key: null } };
      if (t === config) return { ok: true };
      return { ok: false, unavailable: { kind: 'timed out after 30 seconds', codex: 'codex', elapsed_ms: 30000 } };
    };
    const out = sync(h, { hooks: { codexLoads } });
    expect(out.harnesses.codex.code).toBe('GSKILLS_GUARD_CODEX_UNAVAILABLE');
    expect(out.harnesses.codex.refused_servers).toBeUndefined();
    expect(calls.length).toBe(3);
    expect(text(h)).toBe(config);
    expect(guardError(out).code).toBe('GSKILLS_GUARD_CODEX_UNAVAILABLE');
  });

  test('entries codex mcp add wrote back without their comments and quotes are still gskills\', so a sync keeps them and guard off takes them out', () => {
    const config = '[mcp_servers.gmail]\ncommand = "npx"\n';
    const h = home('cx-reserialised', { config });
    sync(h);
    const rewritten = text(h).split('\n').map((l) => l.replace(/ # gskills guard.*$/, '').replace(/^\[mcp_servers\."gmail"\.tools\."([^"]+)"\]$/, (m, t) => (/^[A-Za-z0-9_-]+$/.test(t) ? '[mcp_servers.gmail.tools.' + t + ']' : m))).join('\n') + '\n[mcp_servers.other]\ncommand = "node"\n';
    expect(rewritten).not.toContain('# gskills guard');
    fs.writeFileSync(h.paths.codexConfig, rewritten);
    const out = sync(h).harnesses.codex;
    expect(out.vanished).toEqual([]);
    expect(guardOf(h).removed_unconfirmed).toEqual([]);
    for (const t of NAMES) expect(modeOf(h, 'gmail', t)).toBe('prompt');
    for (const t of NAMES) expect(modeOf(h, 'other', t)).toBe('prompt');
    const status = guardStatus(h.paths, readJson(h.paths.state), { tableDir: REPO }).harnesses.codex;
    expect(status.removed_unconfirmed).toEqual([]);
    expect(status.configured.length).toBe(NAMES.length * 2);
    sync(h, { off: true });
    expect(parsed(h).mcp_servers.gmail.tools).toBeUndefined();
    expect(parsed(h).mcp_servers.other.tools).toBeUndefined();
    expect(text(h)).not.toContain('approval_mode');
  });

  test('a guarded tool\'s approval_mode of the person\'s that Codex would not accept is never printed', () => {
    const config = '[mcp_servers.gmail]\ncommand = "x"\n[mcp_servers.gmail.tools.send_email]\napproval_mode = "' + SECRET + '"\n';
    const h = home('cx-honoured-unknown', { config });
    const status = guardStatus(h.paths, readJson(h.paths.state), { tableDir: REPO }).harnesses.codex;
    expect(JSON.stringify(status)).not.toContain(SECRET);
    expect(status.honoured).toEqual([{ tool: 'codex:gmail/send_email', value: 'a value Codex does not accept' }]);
  });

  test('a gskills line the person put a comment of their own on is theirs: it reads as removed, not confirmed, and guard off leaves it', () => {
    const h = home('cx-adopted', { config: '[mcp_servers.gmail]\ncommand = "npx"\n' });
    sync(h);
    const mine = 'approval_mode = "prompt" # keep this one';
    const lines = text(h).split('\n');
    lines[lines.indexOf(headerLine('gmail', 'send_email')) + 1] = mine;
    fs.writeFileSync(h.paths.codexConfig, lines.join('\n'));
    expect(sync(h).harnesses.codex.vanished).toEqual(['gmail/send_email']);
    sync(h, { off: true });
    expect(text(h)).toContain(mine);
    expect(modeOf(h, 'gmail', 'delete_email')).toBeUndefined();
  });

  test('a sync with no server to guard reports Codex as partly, not as asking first', () => {
    const h = home('cx-no-servers-state', { config: 'model = "x"\n' });
    const out = sync(h).harnesses.codex;
    expect(out.guarded).toEqual([]);
    expect(out.state).toBe('partly');
  });

  test('state.json is written mode 0600 from the first pending write onward when taking over a Codex line, and non-enum approval_mode values are never copied into state.json', () => {
    const config = '[mcp_servers.gmail]\ncommand = "x"\n[mcp_servers.gmail.tools.send_email]\napproval_mode = "approve" # private-note\n';
    const h = home('cx-state-0600', { config, guard: { codex: { allow: [], lock: [{ server: 'gmail', tool: 'send_email' }] } } });
    fs.chmodSync(h.paths.codexConfig, 0o600);
    fs.chmodSync(h.paths.state, 0o644);
    let pendingMode = null;
    sync(h, { hooks: { beforeCheck: () => { pendingMode = fs.statSync(h.paths.state).mode & 0o777; } } });
    expect(pendingMode).toBe(0o600);
    expect(fs.statSync(h.paths.state).mode & 0o777).toBe(0o600);
    const bad = home('cx-state-no-secret', {
      config: '[mcp_servers.gmail]\ncommand = "x"\n[mcp_servers.gmail.tools.send_email]\napproval_mode = "' + SECRET + '"\n',
      guard: { codex: { allow: [], lock: [{ server: 'gmail', tool: 'send_email' }] } },
    });
    sync(bad, { hooks: { codexLoads: () => ({ ok: true }) } });
    expect(fs.readFileSync(bad.paths.state, 'utf8')).not.toContain(SECRET);
    expect(fs.statSync(bad.paths.state).mode & 0o777).toBe(0o600);
  });

  test('unknown approval_mode values in profiles and trusted project configs are redacted in status output', () => {
    const root = testDir('cx-prof-proj-secret');
    fs.mkdirSync(path.join(root, '.codex'), { recursive: true });
    fs.writeFileSync(
      path.join(root, '.codex', 'config.toml'),
      '[mcp_servers.gmail]\ncommand = "x"\n[mcp_servers.gmail.tools.delete_email]\napproval_mode = "' + SECRET + '-proj"\n[mcp_servers.gmail.tools.send_email]\napproval_mode = "approve"\n',
    );
    const config = '[features]\napps = false\n[mcp_servers.gmail]\ncommand = "x"\n[profiles.p1.mcp_servers.gmail.tools.send_email]\napproval_mode = "' + SECRET + '-prof"\n[projects.' + quoteKey(root) + ']\ntrust_level = "trusted"\n';
    const h = home('cx-prof-proj-secret-home', { config });
    sync(h);
    const st = guardStatus(h.paths, readJson(h.paths.state), { tableDir: REPO }).harnesses.codex;
    const raw = JSON.stringify(st);
    expect(raw).not.toContain(SECRET);
    const reasons = st.gaps.map((g) => g.reason).join('\n');
    expect(reasons).toContain('gmail/send_email = a value Codex does not accept');
    expect(reasons).toContain('gmail/delete_email = a value Codex does not accept');
    expect(reasons).toContain('gmail/send_email = approve');
  });

  test('a mixed Codex config with one guarded server and one skipped server reports partly from sync as well as status, and asks_first only with no gaps', () => {
    const mixed = 'mcp_servers.inline = { command = "y" }\n[features]\napps = false\n[mcp_servers.ok]\ncommand = "x"\n';
    const h = home('cx-mixed-status', { config: mixed });
    const dry = sync(h, { check: true }).harnesses.codex;
    expect(dry.state).toBe('partly');
    const first = sync(h).harnesses.codex;
    expect(first.result).toBe('committed');
    expect(first.guarded.length).toBe(NAMES.length);
    expect(first.state).toBe('partly');
    const second = sync(h).harnesses.codex;
    expect(second.result).toBe('unchanged');
    expect(second.state).toBe('partly');
    expect(guardStatus(h.paths, readJson(h.paths.state), { tableDir: REPO }).harnesses.codex.state).toBe('partly');
    const clean = home('cx-clean-status', { config: '[features]\napps = false\n[mcp_servers.ok]\ncommand = "x"\n' });
    expect(sync(clean).harnesses.codex.state).toBe('asks_first');
    expect(sync(clean).harnesses.codex.state).toBe('asks_first');
    expect(guardStatus(clean.paths, readJson(clean.paths.state), { tableDir: REPO }).harnesses.codex.state).toBe('asks_first');
  });

  test('Codex TOML cleanup handles indented and single-quoted approval_mode entries and taken-over prior lines', () => {
    const config = '[mcp_servers.gmail]\ncommand = "x"\n[mcp_servers.gmail.tools.send_email]\n  approval_mode = \'approve\' # mine\n';
    const h = home('cx-indent-single', { config, guard: { codex: { allow: [], lock: [{ server: 'gmail', tool: 'send_email' }] } } });
    sync(h);
    expect(modeOf(h, 'gmail', 'send_email')).toBe('prompt');
    const rewritten = text(h).replace(keyLine('gmail', 'delete_email'), "  approval_mode = 'prompt'").replace(headerLine('gmail', 'delete_email'), '[mcp_servers.gmail.tools.delete_email]');
    fs.writeFileSync(h.paths.codexConfig, rewritten);
    expect(sync(h).harnesses.codex.vanished).toEqual([]);
    sync(h, { off: true });
    expect(modeOf(h, 'gmail', 'delete_email')).toBeUndefined();
    expect(text(h)).toContain("  approval_mode = 'approve' # mine");
  });

  test('guard lock decodes TOML escapes in approval_mode, reset reports partly, bare lock profile overrides report partly, and non-enum mode does not suggest lock', () => {
    const escaped = '[features]\napps = false\n[mcp_servers.gmail]\ncommand = "x"\n[mcp_servers.gmail.tools.send_email]\napproval_mode = "\\u0061pprove"\n';
    const h = home('cx-escape-reset', { config: escaped, guard: { codex: { allow: [], lock: [{ server: 'gmail', tool: 'send_email' }] } } });
    let out = sync(h).harnesses.codex;
    expect(modeOf(h, 'gmail', 'send_email')).toBe('prompt');
    expect(out.state).toBe('asks_first');
    setState(h, (s) => ({ ...s, guard: { ...s.guard, codex: { allow: [], lock: [] } } }));
    const checkReset = sync(h, { check: true }).harnesses.codex;
    expect(checkReset.state).toBe('partly');
    out = sync(h).harnesses.codex;
    expect(out.state).toBe('partly');
    expect(text(h)).toContain('approval_mode = "\\u0061pprove"');
    expect(guardStatus(h.paths, readJson(h.paths.state), { tableDir: REPO }).harnesses.codex.state).toBe('partly');

    const bareCfg = '[features]\napps = false\n[mcp_servers.gmail]\ncommand = "x"\n[profiles.fast.mcp_servers.gmail.tools.custom_send]\napproval_mode = "approve"\n';
    const b = home('cx-bare-profile', { config: bareCfg, guard: { lock: ['custom_send'] } });
    expect(sync(b, { check: true }).harnesses.codex.state).toBe('partly');
    expect(sync(b).harnesses.codex.state).toBe('partly');
    expect(guardStatus(b.paths, readJson(b.paths.state), { tableDir: REPO }).harnesses.codex.state).toBe('partly');

    const dotCfg = '[features]\napps = false\n[mcp_servers.gmail]\ncommand = "x"\n[profiles.fast.mcp_servers.gmail.tools."send.email"]\napproval_mode = "approve"\n';
    const d = home('cx-dot-profile', { config: dotCfg, guard: { codex: { allow: [], lock: [{ server: 'gmail', tool: 'send.email' }] } } });
    expect(sync(d, { check: true }).harnesses.codex.state).toBe('partly');
    expect(sync(d).harnesses.codex.state).toBe('partly');
    expect(guardStatus(d.paths, readJson(d.paths.state), { tableDir: REPO }).harnesses.codex.state).toBe('partly');

    const bogusCfg = '[mcp_servers.gmail]\ncommand = "x"\n[mcp_servers.gmail.tools.send_email]\napproval_mode = "bogus"\n';
    const u = home('cx-bogus-advice', { config: bogusCfg, guard: { codex: { allow: [], lock: [{ server: 'gmail', tool: 'send_email' }] } } });
    const uSync = sync(u, { check: true });
    const uStatus = guardStatus(u.paths, readJson(u.paths.state), { tableDir: REPO }).harnesses.codex;
    expect(uStatus.gaps.find((g) => g.tool === 'codex:gmail/send_email')?.reason).not.toContain('gskills guard lock');
    expect(uStatus.gaps.find((g) => g.tool === 'codex:gmail/send_email')?.reason).toContain('by hand');
    expect(newlyLines(uSync).join('\n')).not.toContain('gskills guard lock codex:gmail/send_email');
    expect(newlyLines(uSync).join('\n')).toContain('by hand');
  });

  test('Codex pre-validation refusal returns the inspected digest so rollback protects a concurrent live fix', () => {
    const initial = '[mcp_servers.gmail]\ncommand = "x"\n';
    const h = home('cx-refusal-digest', { config: initial });
    const j = Journal.open(h.paths);
    j.touch(h.paths.codexConfig);
    let mutated = false;
    const out = sync(h, {
      hooks: {
        codexLoads: () => {
          if (!mutated) { mutated = true; fs.writeFileSync(h.paths.codexConfig, '[mcp_servers.gmail]\ncommand = "fixed"\n'); }
          return { ok: false, config: { kind: 'parse error', line: 1, column: 1, key: null } };
        },
      },
    }).harnesses.codex;
    expect(out.code).toBe('GSKILLS_GUARD_CONFIG_UNREADABLE');
    expect(out.digest).toBe(sha256(Buffer.from(initial)));
    j.stamp(h.paths.codexConfig, out.digest);
    j.finish();
    let err;
    try { rollback(h.paths); } catch (e) { err = e; }
    expect(err?.code).toBe('GSKILLS_ROLLBACK_BLOCKED');
    expect(text(h)).toContain('command = "fixed"');
  });

  test('a long bare key reads, an inline mcp_servers defines only its own members, and a trusted project file that is not a regular file is skipped', () => {
    expect(readModel('[mcp_servers.gmail]\ncommand = "x"\nenv = { ' + 'K'.repeat(300) + ' = "v" }\n').error).toBeUndefined();
    const inline = readModel('mcp_servers = { mail = { command = "x" } }\n');
    expect(inline.defined('mail')).toBe(true);
    expect(inline.defined('no-such-server')).toBe(false);
    const root = testDir('cx-fifo');
    fs.mkdirSync(path.join(root, '.codex', 'config.toml'), { recursive: true });
    const config = '[mcp_servers.gmail]\ncommand = "x"\n[projects.' + quoteKey(root) + ']\ntrust_level = "trusted"\n';
    const h = home('cx-fifo-home', { config });
    expect(guardStatus(h.paths, readJson(h.paths.state), { tableDir: REPO }).harnesses.codex.state).toBe('partly');
  });

  test('a file Codex already refuses is reported with its line and column and never with its text, wherever the result goes', () => {
    const config = '[mcp_servers.gmail]\ncommand = "x"\n[mcp_servers.gmail.tools.list]\napproval_mode = "' + SECRET + '"\n';
    const h = home('cx-secret', { config });
    const out = sync(h);
    expect(out.harnesses.codex.code).toBe('GSKILLS_GUARD_CONFIG_UNREADABLE');
    expect(text(h)).toBe(config);
    const e = guardError(out);
    const all = JSON.stringify(out) + JSON.stringify({ message: e.message, fix: e.fix, recovery: e.recovery, context: e.context }) + JSON.stringify(guardStatus(h.paths, readJson(h.paths.state), { tableDir: REPO })) + fs.readFileSync(h.paths.state, 'utf8');
    expect(all).not.toContain(SECRET);
    expect(all).toContain('unknown variant');
    expect(configError('Caused by:\n    0: /x/config.toml:4:17: unknown variant \x60' + SECRET + '\x60\n')).toEqual({ kind: 'unknown variant', line: 4, column: 17, key: null });
  });

  test('a file gskills cannot read as TOML is named by line and column, and nothing is written', () => {
    const h = home('cx-unreadable', { config: '[mcp_servers.gmail]\ncommand = "x\n' });
    const out = sync(h).harnesses.codex;
    expect(out.code).toBe('GSKILLS_GUARD_CONFIG_UNREADABLE');
    expect(out.reason).toContain(h.paths.codexConfig + ':2:');
    expect(readModel('a = [1,\n2\n').error.kind).toBe('unterminated array');
  });
});

describe('the Codex commit boundary', () => {
  test('an edit before the last check makes it plan again and keeps the edit; edits on every try end as busy with nothing written', () => {
    const h = home('cx-busy', { config: '[mcp_servers.gmail]\ncommand = "x"\n' });
    let n = 0;
    const out = sync(h, { hooks: { beforeCheck: (file) => { if (n++ === 0) fs.appendFileSync(file, '# edit\n'); } } }).harnesses.codex;
    expect(out.result).toBe('committed');
    expect(text(h)).toContain('# edit');
    const b = home('cx-busy-always', { config: '[mcp_servers.gmail]\ncommand = "x"\n' });
    const busy = sync(b, { hooks: { beforeCheck: (file) => fs.appendFileSync(file, '# edit\n') } }).harnesses.codex;
    expect(busy.result).toBe('busy');
    expect(text(b)).not.toContain('gskills guard');
    expect(guardOf(b).pending.codex).toBeUndefined();
  });

  test('an edit after the last check is kept in the displaced copy, mode 0600', () => {
    const h = home('cx-displaced', { config: '[mcp_servers.gmail]\ncommand = "x"\n' });
    sync(h, { hooks: { afterCheck: (file) => fs.appendFileSync(file, '# late edit\n') } });
    const copy = path.join(h.paths.gskills, 'guard', 'codex-config.displaced.toml');
    expect(fs.readFileSync(copy, 'utf8')).toContain('# late edit');
    expect(fs.statSync(copy).mode & 0o777).toBe(0o600);
  });

  test('a crash between the pending record and the rename writes nothing, and the next run settles the record from the file', () => {
    const h = home('cx-crash', { config: '[mcp_servers.gmail]\ncommand = "x"\n' });
    expect(() => sync(h, { hooks: { afterCheck: () => { throw new Error('crash'); } } })).toThrow('crash');
    expect(guardOf(h).pending.codex.set.length).toBe(NAMES.length);
    expect(text(h)).not.toContain('gskills guard');
    sync(h, { check: true });
    const out = sync(h).harnesses.codex;
    expect(out.result).toBe('committed');
    expect(guardOf(h).pending.codex).toBeUndefined();
    expect(guardOf(h).entries.codex.keys.length).toBe(NAMES.length);
  });

  test('two homes: each record is bound to the config.toml that got the write, and one recorded elsewhere is refused', () => {
    const h = home('cx-homes', { config: '[mcp_servers.gmail]\ncommand = "x"\n' });
    sync(h);
    const other = path.join(h.root, 'other-codex');
    fs.mkdirSync(other);
    fs.writeFileSync(path.join(other, 'config.toml'), '[mcp_servers.gmail]\ncommand = "x"\n');
    const moved = { ...h.paths, codex: other, codexConfig: path.join(other, 'config.toml') };
    const out = syncGuard(moved, { tableDir: REPO, env: h.env }).harnesses.codex;
    expect(out.result).toBe('refused');
    expect(out.reason).toContain('CODEX_HOME');
    expect(fs.readFileSync(moved.codexConfig, 'utf8')).not.toContain('gskills guard');
  });
});

const standIn = (name) => 'exec ' + shellQuote(process.execPath) + ' ' + shellQuote(path.join(STAND_INS, name + '.mjs')) + ' "$@"';
const MAIL = '# mine\n[mcp_servers.gmail]\ncommand = "npx"\nargs = ["gmail-mcp"]\n\n[mcp_servers.outlook]\ncommand = "npx"\n';
function machine(label, { config = MAIL, extra = {} } = {}) {
  const root = testDir(label);
  const shim = shimBin(root, { claude: standIn('claude'), codex: standIn('codex') });
  const env = makeLinkedEnv(root, { PATH: shim + ':' + process.env.PATH, FAKE_CLAUDE_VERSION: TESTED['claude-code'], ...extra });
  const paths = gskillsPaths(env);
  if (config !== null) { fs.mkdirSync(paths.codex, { recursive: true }); fs.writeFileSync(paths.codexConfig, config); }
  return { root, env, paths, src: makeSource(root, 'skills-v1'), text: () => fs.readFileSync(paths.codexConfig, 'utf8'), doc: () => Bun.TOML.parse(fs.readFileSync(paths.codexConfig, 'utf8')) };
}
const cli = (m, args) => run(process.execPath, [path.join(m.paths.app, 'lib', 'install', 'cli.mjs'), ...args], m.env);
const both = ['--yes', '--harness', 'claude-code,codex'];
const modeIn = (m, s, t) => m.doc().mcp_servers?.[s]?.tools?.[t]?.approval_mode;
const ours = (m) => m.text().split('\n').filter((l) => l.includes('# gskills guard'));

describe('install, commands, doctor, uninstall and rollback with Codex', () => {
  test('an install for both harnesses guards each Codex server, says so, and uninstall takes out only gskills\' entries', () => {
    const m = machine('cx-install');
    const r = install(m.src, [...both, '--json'], m.env);
    expect(r.status, r.out).toBe(0);
    const servers = ['gmail', 'outlook'];
    expect(Object.keys(m.doc().mcp_servers).sort()).toEqual(['gbrain', 'gmail', 'outlook']);
    expect(m.doc().mcp_servers.gbrain.tools).toBeUndefined();
    expect(r.stdout).toContain('Not guarded in Codex: server gbrain, because GBrain\'s setup owns its table');
    const n = NAMES.length * servers.length;
    expect(r.stdout).toContain('Newly guarded in Codex: these tools now ask you before they run (' + n + ' entries in ' + m.paths.codexConfig + ')');
    expect(r.stdout).toContain('Not guarded in Codex: ChatGPT apps');
    const json = JSON.parse(r.stdout.trim().split('\n').find((l) => l.startsWith('{"guard"')));
    expect(json.guard.table).toEqual({ from: null, to: 1, added: NAMES, removed: [] });
    expect(json.guard.harnesses.codex.added.length).toBe(n);
    expect(json.guard.harnesses['claude-code'].added).toEqual(NAMES);
    for (const s of ['gmail', 'outlook']) for (const t of NAMES) expect(modeIn(m, s, t)).toBe('prompt');
    const status = JSON.parse(cli(m, ['status', '--json']).stdout);
    expect(status.harnesses.codex.guard.state).toBe('partly');
    expect(status.harnesses.codex.guard.configured.length).toBe(n);
    expect(status.harnesses.codex.guard.gaps.map((g) => g.reason).join(' ')).toContain('ChatGPT apps: not guarded');
    const text = cli(m, ['status']).stdout;
    expect(text).toContain('guard partly (' + n + ' entries on ' + servers.length + ' servers');
    const shown = cli(m, ['guard']).stdout;
    expect(shown).toContain('asks first, in ' + m.paths.codexConfig);
    expect(shown).toContain('--dangerously-bypass-approvals-and-sandbox');
    const d = JSON.parse(cli(m, ['doctor', '--json']).stdout).doctor;
    expect(d.status, JSON.stringify(d.guard)).toBe('ok');
    for (const dir of ['.claude', '.agents']) {
      fs.mkdirSync(path.join(m.env.HOME, dir, 'skills', 'my-notes'), { recursive: true });
      fs.writeFileSync(path.join(m.env.HOME, dir, 'skills', 'my-notes', 'SKILL.md'), '---\nname: my-notes\ndescription: Use when the user asks to file a note.\n---\n\nFile the note.\n');
    }
    const u = cli(m, ['uninstall', '--yes']);
    expect(u.out).toContain('approval_mode entries gskills guard wrote');
    expect(u.status, u.out.split('\n').slice(-6).join('\n')).toBe(0);
    expect(m.text()).not.toContain('# gskills');
    expect(m.text()).toContain('# mine\n[mcp_servers.gmail]\ncommand = "npx"\nargs = ["gmail-mcp"]\n\n[mcp_servers.outlook]\ncommand = "npx"\n');
  });

  test('codex:<server>/<tool> allow, lock and reset change one Codex server, survive a level change and a reinstall, and bad targets change nothing', () => {
    const m = machine('cx-targets');
    expect(install(m.src, both, m.env).status).toBe(0);
    let r = cli(m, ['guard', 'allow', 'codex:gmail/send_email']);
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('no longer asks first in Codex, on that server only');
    expect(modeIn(m, 'gmail', 'send_email')).toBeUndefined();
    expect(modeIn(m, 'outlook', 'send_email')).toBe('prompt');
    expect(readJson(m.paths.claudeSettings).permissions.ask).toContain('mcp__*__send_email');
    r = cli(m, ['guard', 'lock', 'codex:outlook/my_send', '--dry-run', '--json']);
    expect(JSON.parse(r.stdout).guard.harnesses.codex.add).toEqual(['outlook/my_send']);
    expect(modeIn(m, 'outlook', 'my_send')).toBeUndefined();
    expect(cli(m, ['guard', 'lock', 'codex:outlook/my_send']).status).toBe(0);
    expect(modeIn(m, 'outlook', 'my_send')).toBe('prompt');
    expect(modeIn(m, 'gmail', 'my_send')).toBeUndefined();
    expect(cli(m, ['level', '3']).status).toBe(0);
    r = install(m.src, both, m.env);
    expect(r.status, r.out).toBe(0);
    expect(modeIn(m, 'gmail', 'send_email')).toBeUndefined();
    expect(modeIn(m, 'outlook', 'my_send')).toBe('prompt');
    expect(cli(m, ['guard', 'reset', 'codex:gmail/send_email']).status).toBe(0);
    expect(modeIn(m, 'gmail', 'send_email')).toBe('prompt');
    expect(cli(m, ['guard', 'allow', 'post_tweet']).status).toBe(0);
    expect(modeIn(m, 'gmail', 'post_tweet')).toBeUndefined();
    expect(modeIn(m, 'outlook', 'post_tweet')).toBeUndefined();
    expect(readJson(m.paths.claudeSettings).permissions.ask).not.toContain('mcp__*__post_tweet');
    for (const target of ['codex:gmail', 'codex:nosuch/send_email', 'codex:gmail/no_such_tool', 'codex:/send_email']) {
      const before = m.text();
      r = cli(m, ['guard', 'allow', target, '--json']);
      expect(r.status, target).toBe(2);
      expect(jsonError(r).code).toBe('GSKILLS_USAGE');
      expect(m.text()).toBe(before);
    }
    expect(cli(m, ['level', '1']).status).toBe(0);
    expect(ours(m)).toEqual([]);
    expect(cli(m, ['level', '2']).status).toBe(0);
    expect(modeIn(m, 'outlook', 'my_send')).toBe('prompt');
  });

  test('doctor fails on a gskills table left under a server the file no longer defines, naming its lines, and guard sync takes it out', () => {
    const m = machine('cx-doctor');
    expect(install(m.src, both, m.env).status).toBe(0);
    fs.writeFileSync(m.paths.codexConfig, m.text().replace('[mcp_servers.gmail]\ncommand = "npx"\nargs = ["gmail-mcp"]\n', ''));
    const lines = m.text().split('\n');
    const at = lines.findIndex((l) => l.startsWith('[mcp_servers."gmail".tools.')) + 1;
    const d = JSON.parse(cli(m, ['doctor', '--json']).stdout).doctor;
    expect(d.code).toBe('GSKILLS_DOCTOR_GUARD');
    const p = d.guard.problems.find((x) => x.code === 'GSKILLS_GUARD_ORPHAN');
    expect(p.message).toContain('Codex will not start');
    expect(p.message).toContain('gmail/' + NAMES[0] + ' at lines ' + at + ', ' + (at + 1));
    expect(cli(m, ['guard', 'sync']).status).toBe(0);
    expect(m.text()).not.toContain('"gmail"');
    expect(JSON.parse(cli(m, ['doctor', '--json']).stdout).doctor.status).toBe('ok');
  });

  test('rollback: a guard write after the install keeps rollback working; after a person\'s edit to config.toml it blocks and keeps the edit', () => {
    const m = machine('cx-rollback');
    expect(install(m.src, both, m.env).status).toBe(0);
    expect(cli(m, ['guard', 'allow', 'codex:gmail/send_email']).status).toBe(0);
    let r = cli(m, ['rollback']);
    expect(r.status, r.out).toBe(0);
    expect(m.text()).toBe(MAIL);
    const n = machine('cx-rollback-edit');
    expect(install(n.src, both, n.env).status).toBe(0);
    fs.writeFileSync(n.paths.codexConfig, n.text() + '\n# my own edit\n');
    expect(cli(n, ['guard', 'allow', 'codex:gmail/send_email']).status).toBe(0);
    r = cli(n, ['rollback', '--json']);
    expect(r.status).toBe(1);
    expect(jsonError(r).code).toBe('GSKILLS_ROLLBACK_BLOCKED');
    expect(jsonError(r).message).toContain(n.paths.codexConfig);
    expect(n.text()).toContain('# my own edit');
  });

  test('a Codex-only install guards Codex and leaves Claude Code\'s settings alone; a Codex older than the tested version gets the reminder only, and says so', () => {
    const m = machine('cx-only');
    const r = install(m.src, ['--yes', '--harness', 'codex'], m.env);
    expect(r.status, r.out).toBe(0);
    expect(modeIn(m, 'gmail', 'send_email')).toBe('prompt');
    expect(fs.existsSync(m.paths.claudeSettings)).toBe(false);
    const old = machine('cx-old', { extra: { FAKE_CODEX_VERSION: '0.171.0' } });
    const o = install(old.src, ['--yes', '--harness', 'codex'], old.env);
    expect(o.status, o.out).toBe(0);
    expect(o.out).toContain('Guard in Codex: reminder only (Codex 0.171.0 is older than ' + TESTED.codex);
    expect(old.text()).not.toContain('gskills guard');
  });

  test('an install whose Codex check cannot answer is applied and reports the guard as partial, with Codex unchanged', () => {
    const m = machine('cx-install-unavailable', { extra: { FAKE_CODEX_MODE: 'garbage' } });
    const r = install(m.src, [...both, '--json'], m.env);
    expect(r.status, r.out).toBe(3);
    const e = jsonError(r);
    expect(e.code).toBe('GSKILLS_GUARD_PARTIAL');
    expect(e.context.harnesses.codex).toBe('GSKILLS_GUARD_CODEX_UNAVAILABLE');
    expect(m.text()).not.toContain('gskills guard');
    expect(readJson(m.paths.claudeSettings).permissions.ask.length).toBe(NAMES.length);
  });

  test('uninstall keeps state.json (0600) and guard backups when Codex cleanup fails, reports indented/single-quoted and pending priors, and succeeds on retry', () => {
    const config = '[mcp_servers.gmail]\ncommand = "npx"\n[mcp_servers.gmail.tools.send_email]\n  approval_mode = \'approve\' # mine\n';
    const m = machine('cx-uninstall-fail', { config });
    expect(install(m.src, ['--yes', '--harness', 'codex'], m.env).status).toBe(0);
    expect(fs.statSync(m.paths.state).mode & 0o777).toBe(0o600);
    expect(cli(m, ['guard', 'lock', 'codex:gmail/send_email']).status).toBe(0);
    expect(modeIn(m, 'gmail', 'send_email')).toBe('prompt');
    const displaced = path.join(m.paths.gskills, 'guard', 'codex-config.displaced.toml');
    expect(fs.existsSync(displaced)).toBe(true);
    const st = readJson(m.paths.state);
    st.guard.pending = { codex: { file: m.paths.codexConfig, set: [{ server: 'gmail', tool: 'delete_email', shape: 'key', header: null, line: keyLine('gmail', 'delete_email'), prior: "  approval_mode = 'writes'" }], clear: [] } };
    writeJson(m.paths.state, st, 0o600);
    const good = m.text();
    fs.writeFileSync(m.paths.codexConfig, good + '\n[broken\n');
    const failed = cli(m, ['uninstall', '--yes']);
    expect(failed.status).toBe(1);
    expect(failed.out).toContain('gmail/send_email back to approval_mode = "approve"');
    expect(failed.out).toContain('gmail/delete_email back to approval_mode = "writes"');
    expect(failed.out).not.toContain('did not write');
    expect(fs.existsSync(m.paths.state)).toBe(true);
    expect(fs.statSync(m.paths.state).mode & 0o777).toBe(0o600);
    expect(readJson(m.paths.state).guard.entries.codex.keys.find((k) => k.tool === 'send_email')?.prior).toBe("  approval_mode = 'approve' # mine");
    expect(fs.existsSync(displaced)).toBe(true);
    fs.writeFileSync(m.paths.codexConfig, good);
    const retry = run(path.join(m.paths.bunBin, 'gskills'), ['uninstall', '--yes'], m.env);
    expect(retry.status, retry.out).toBe(0);
    expect(m.text()).toContain("  approval_mode = 'approve' # mine");
    expect(m.text()).not.toContain('# gskills guard');
    expect(fs.existsSync(m.paths.state)).toBe(false);
    expect(fs.existsSync(displaced)).toBe(false);
    expect(fs.existsSync(path.join(m.paths.bunBin, 'gskills'))).toBe(false);
  });

  test('uninstall defers Codex hook cleanup when config.toml is a non-regular file (FIFO) and finishes cleanly on retry', () => {
    const m = machine('cx-uninstall-fifo');
    expect(install(m.src, ['--yes', '--harness', 'codex'], m.env).status).toBe(0);
    fs.mkdirSync(path.join(m.env.HOME, '.agents', 'skills', 'my-notes'), { recursive: true });
    fs.writeFileSync(path.join(m.env.HOME, '.agents', 'skills', 'my-notes', 'SKILL.md'), '---\nname: my-notes\ndescription: Use when the user asks to file a note.\n---\n\nFile the note.\n');
    const saved = m.text();
    fs.rmSync(m.paths.codexConfig);
    expect(run('mkfifo', [m.paths.codexConfig], m.env).status).toBe(0);
    const failed = cli(m, ['uninstall', '--yes']);
    expect(failed.status).toBe(1);
    expect(failed.out).toContain('gskills is partly uninstalled.');
    expect(failed.out).toContain('remove gskills\' hooks from ' + m.paths.codexHooks);
    expect(fs.lstatSync(m.paths.codexConfig).isFIFO()).toBe(true);
    const stAfter = readJson(m.paths.state);
    expect(stAfter.gbrain_pins?.['codex-user']?.length).toBeGreaterThan(0);
    expect(stAfter.harnesses?.codex).toBeTruthy();
    fs.rmSync(m.paths.codexConfig);
    fs.writeFileSync(m.paths.codexConfig, saved);
    const retry = run(path.join(m.paths.bunBin, 'gskills'), ['uninstall', '--yes'], m.env);
    expect(retry.status, retry.out).toBe(0);
    expect(m.text()).not.toContain('# gskills');
    expect(fs.existsSync(m.paths.state)).toBe(false);
    const pinsAfter = run('gbrain', ['skills', 'pin', 'list', '--catalog', 'codex-user'], m.env);
    expect(pinsAfter.status).toBe(0);
    for (const id of stAfter.gbrain_pins['codex-user']) expect(pinsAfter.stdout).not.toContain(id);
  });
});
