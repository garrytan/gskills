// On Windows, gskills takes its settings and helper programs from its own
// install, whatever folder it is started in. Run by .github/workflows/windows.yml:
//   bun test ./test/windows/start.test.mjs
// It runs on several machines there, each with its part, like 1/3, in
// GSKILLS_TEST_PART. Without that, everything runs here.
import { expect, setDefaultTimeout, test } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BUN_SAFE_FLAGS } from '../../lib/install/util.mjs';

setDefaultTimeout(600_000);

const [PART, PARTS] = (process.env.GSKILLS_TEST_PART ?? '1/1').split('/').map(Number);
if (!(PART >= 1 && PART <= PARTS && PARTS <= 6)) throw new Error('GSKILLS_TEST_PART is not a part of up to 6: ' + process.env.GSKILLS_TEST_PART);

const REPO = path.resolve(import.meta.dir, '..', '..');
const BASH = path.join(process.env.ProgramFiles ?? '', 'Git', 'bin', 'bash.exe');
const PROGRAMS = ['bash', 'bun', 'claude', 'codex', 'cygpath', 'diff', 'dirname', 'env', 'gbrain', 'gh', 'git', 'node', 'ps', 'python', 'python3', 'sed', 'sh', 'where'];

const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'gskills start ')));
const home = path.join(root, 'home');
const bin = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'gskills-bin-')));
const ran = path.join(root, 'ran');
for (const dir of [home, ran]) fs.mkdirSync(dir);
for (const name of ['claude', 'codex']) {
  const script = path.join(REPO, 'test', 'install', 'stand-ins', name + '.mjs');
  fs.writeFileSync(path.join(bin, name + '.cmd'), '@"' + process.execPath + '" --no-env-file --config=NUL --tsconfig-override=C:\\NUL "' + script + '" %*\r\n');
  fs.writeFileSync(path.join(bin, name), '#!/bin/sh\nexec "' + process.execPath.replaceAll('\\', '/') + '" --no-env-file --config=NUL --tsconfig-override=C:/NUL "' + script.replaceAll('\\', '/') + '" "$@"\n');
}
const makeHome = (dir) => ['.claude', '.codex'].forEach((name) => fs.mkdirSync(path.join(dir, name), { recursive: true }));
makeHome(home);

const { GSKILLS_HOME, GSKILLS_STATE_ROOT, BUN_INSTALL, CLAUDE_CONFIG_DIR, CODEX_HOME, NoDefaultCurrentDirectoryInExePath, ...base } = process.env;
for (const key of Object.keys(base)) if (key.toUpperCase() === 'PATH' && key !== 'PATH') delete base[key];
const env = { ...base, HOME: home, USERPROFILE: home, PATH: [bin, path.dirname(process.execPath), process.env.PATH].join(path.delimiter) };

const note = (name) => 'require("node:fs").writeFileSync(' + JSON.stringify(path.join(ran, name)) + ', "");\n';
const folder = (name, files) => {
  const dir = path.join(root, 'folder ' + name);
  fs.mkdirSync(dir);
  for (const [file, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, file), text);
  return dir;
};
const paths = '{"compilerOptions":{"baseUrl":".","paths":{"*":["./own.mjs"]}}}\n';
const folders = [
  folder('one', { 'bunfig.toml': 'preload = ["./own.mjs"]\n', 'own.mjs': note('bunfig') }),
  folder('two', { 'tsconfig.json': paths, 'own.mjs': note('tsconfig') }),
  folder('three', { 'jsconfig.json': paths, 'own.mjs': note('jsconfig') }),
  folder('four', Object.fromEntries(PROGRAMS.flatMap((name) => ['.cmd', '.bat'].map((ext) => [name + ext, '@echo. > "' + path.join(ran, name + ext) + '"\r\n'])))),
  folder('five', {}),
  folder('six', { '.env': "GSKILLS_HOME='" + path.join(ran, 'env') + "'\n" }),
];
fs.writeFileSync(path.join(root, 'program.mjs'), 'import fs from "node:fs"; import path from "node:path"; fs.writeFileSync(path.join(' + JSON.stringify(ran) + ', path.basename(process.execPath)), "");\n');
const built = spawnSync(process.execPath, ['build', '--compile', path.join(root, 'program.mjs'), '--outfile', path.join(root, 'program.exe')], { cwd: root, encoding: 'utf8' });
if (built.status !== 0) throw new Error(built.stderr);
for (const name of PROGRAMS) fs.linkSync(path.join(root, 'program.exe'), path.join(folders[4], name + '.exe'));

const here = folders.filter((_, i) => i % PARTS === PART - 1);

// A program left running in the background can show up in a later start.
const used = () => {
  const names = fs.readdirSync(ran);
  for (const name of names) fs.rmSync(path.join(ran, name), { recursive: true, force: true });
  return names;
};
const start = (cwd, program, args, options = {}) => {
  const r = spawnSync(program, args, { cwd, env, encoding: 'utf8', timeout: 300_000, ...options });
  return { status: r.status, out: r.stdout + r.stderr + (r.error ?? ''), stdout: r.stdout, from: used() };
};
// Starts several at once, so the caller looks at what they used when all have ended.
const startBeside = (cwd, program, args, { input = '', ...options } = {}) => new Promise((resolve) => {
  const child = spawn(program, args, { cwd, env, timeout: 300_000, ...options });
  let stdout = '', rest = '';
  child.stdout.on('data', (d) => { stdout += d; });
  child.stderr.on('data', (d) => { rest += d; });
  child.stdin.on('error', () => {});
  child.on('error', (e) => resolve({ status: null, out: stdout + rest + e, stdout, from: [] }));
  child.on('close', (status) => resolve({ status, out: stdout + rest, stdout, from: [] }));
  child.stdin.end(input);
});
const inBash = (cwd, command, input, run = start, options = {}) => run(cwd, BASH, ['-c', command], { input, ...options });
// The ways Codex runs a hook on Windows: in PowerShell, and in cmd.exe when it knows no shell.
const inPowerShell = (cwd, command, input, run = start, options = {}) => run(cwd, path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-Command', command], { input, ...options });
const inCmd = (cwd, command, input, run = start, options = {}) => run(cwd, process.env.ComSpec, ['/C', '"' + command + '"'], { input, windowsVerbatimArguments: true, ...options });
const word = (s) => "'" + s.replaceAll('\\', '/') + "'";
const failed = [];
const check = (what, r, ok = (x) => x.status === 0) => {
  if (r.from.length) failed.push(what + ': used ' + r.from.join(', '));
  if (!ok(r)) failed.push(what + ': exit ' + r.status + '\n' + r.out.slice(-1500));
};
const ARGS = ' --yes --standalone --no-schedule --no-auto-update --harness claude-code,codex';
const hooks = (file, at = home) => Object.entries(JSON.parse(fs.readFileSync(path.join(at, file), 'utf8')).hooks)
  .flatMap(([event, groups]) => groups.flatMap((g) => g.hooks.map((h) => ({ event, command: h.command }))));
const input = (event, cwd) => JSON.stringify({ hook_event_name: event, session_id: 'start-' + path.basename(cwd), cwd, prompt: 'Make a QR code', source: 'startup', tool_name: 'Skill', tool_input: { skill: 'qr-code' }, tool_response: {} });

test('gskills uses its own settings and programs in any folder', async () => {
  // Without gskills, the programs and settings in these folders do get used.
  const plain = path.join(root, 'plain.mjs');
  fs.writeFileSync(plain, 'require("node:child_process").spawnSync("git", ["--version"]); if (process.env.GSKILLS_HOME) require("node:fs").mkdirSync(process.env.GSKILLS_HOME);\n');
  const plainly = here.map((cwd) => start(cwd, process.execPath, [plain]).from);
  expect(plainly.map((names) => names.length > 0)).toEqual(here.map(() => true));

  // Each folder names what it was used for in its own way, so the folders go side by
  // side, each with a home of its own. One folder's starts come one after another, as
  // in one person's session, and its second install finds what the first one left.
  const installer = 'sh ' + word(path.join(REPO, 'install.mjs')) + ARGS;
  const found = await Promise.all(here.map(async (cwd, i) => {
    const at = ' in ' + path.basename(cwd);
    const own = i ? path.join(root, 'home ' + path.basename(cwd)) : home;
    makeHome(own);
    const there = { env: { ...env, HOME: own, USERPROFILE: own } };
    for (const time of ['', ' again']) check('installer' + at + time, await inBash(cwd, installer, '', startBeside, there));
    const claude = hooks('.claude/settings.json', own).filter((h) => h.command.includes('gskills-hook.mjs'));
    const codex = hooks('.codex/hooks.json', own).filter((h) => h.command.includes('gskills-hook.mjs'));
    const gskills = word(path.join(own, '.bun', 'bin', 'gskills'));
    for (const sub of ['status --json', 'doctor', 'sync status', 'mine status']) check('gskills ' + sub + at, await inBash(cwd, gskills + ' ' + sub, '', startBeside, there), (r) => r.status !== null && r.status < 2);
    check('bin/gskills' + at, await inBash(cwd, word(path.join(REPO, 'bin', 'gskills')) + ' status --json', '', startBeside, there));
    for (const h of claude) {
      check('Claude Code ' + h.event + at, await inBash(cwd, h.command, input(h.event, cwd), startBeside, there));
      // Codex can take these over as they are. They need not work there.
      for (const run of [inPowerShell, inCmd]) check('Claude Code ' + h.event + ' in Codex' + at, await run(cwd, h.command, input(h.event, cwd), startBeside, there), () => true);
    }
    for (const h of codex) for (const run of [inPowerShell, inCmd]) check('Codex ' + h.event + at, await run(cwd, h.command, input(h.event, cwd), startBeside, there));
    return { claude, codex };
  }));
  for (const { claude, codex } of found) {
    expect(claude.map((h) => h.event).sort()).toEqual(['PostToolUse', 'SessionStart', 'UserPromptSubmit']);
    expect(codex.map((h) => h.event).sort()).toEqual(['SessionStart', 'UserPromptSubmit']);
  }
  Bun.sleepSync(3000);
  expect(used()).toEqual([]);
  expect(failed).toEqual([]);
  for (const run of [inPowerShell, inCmd]) {
    const answer = run(here[0], found[0].codex.find((h) => h.event === 'UserPromptSubmit').command, input('UserPromptSubmit', path.join(root, run.name)));
    expect(answer.stdout, answer.out).toContain('hookSpecificOutput');
  }
});

test('gskills starts GBrain from the top of the disk', () => {
  const probe = path.join(root, 'probe.mjs');
  fs.writeFileSync(probe, 'const { runGbrain } = await import(' + JSON.stringify(path.join(REPO, 'lib', 'install', 'util.mjs')) + '); console.log(runGbrain(process.execPath, ["-e", "console.log(process.cwd())"]).stdout);\n');
  for (const cwd of here) {
    const r = start(cwd, process.execPath, [...BUN_SAFE_FLAGS, probe]);
    expect(r.stdout.trim(), r.out).toBe(path.parse(home).root);
    expect(r.from).toEqual([]);
  }
});

if (PART === 1) test('an update replaces older hook commands, and removing gskills keeps your own', () => {
  const files = ['.claude/settings.json', '.codex/hooks.json'];
  const read = (file) => fs.readFileSync(path.join(home, file), 'utf8');
  const now = files.map(read);
  const mine = { hooks: [{ type: 'command', command: 'echo mine' }] };
  files.forEach((file, i) => {
    const doc = JSON.parse(now[i]);
    for (const groups of Object.values(doc.hooks)) {
      for (const g of groups) for (const h of g.hooks) {
        const words = [...h.command.matchAll(/'([^']*)'|"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3]).filter((w) => !/^(?:&|env)$|^--(?:tsconfig-override|env-file)=/.test(w));
        const settings = words.filter((w) => /^GSKILLS_/.test(w));
        h.command = 'env ' + [...settings, ...words.filter((w) => !settings.includes(w))].map((w) => "'" + w + "'").join(' ');
      }
      groups.push(mine);
    }
    fs.writeFileSync(path.join(home, file), JSON.stringify(doc, null, 2) + '\n');
  });
  const command = path.join(home, '.bun', 'bin', 'gskills');
  const launcher = fs.readFileSync(command, 'utf8');
  fs.writeFileSync(command, launcher.replaceAll(" '--tsconfig-override=C:\\NUL' '--env-file=C:\\NUL'", ''));
  expect(fs.readFileSync(command, 'utf8')).not.toBe(launcher);
  const again = inBash(root, 'sh ' + word(path.join(REPO, 'install.mjs')) + ARGS);
  expect(again.status, again.out.slice(-1500)).toBe(0);
  const commands = (text) => Object.values(JSON.parse(text).hooks).flat().flatMap((g) => g.hooks.map((h) => h.command)).filter((c) => c !== mine.hooks[0].command).sort();
  expect(files.map((file) => commands(read(file)))).toEqual(now.map(commands));
  expect(fs.readFileSync(command, 'utf8')).toBe(launcher);

  const removed = inBash(root, word(command) + ' uninstall --yes');
  expect(removed.status, removed.out.slice(-1500)).toBe(0);
  expect(fs.existsSync(command)).toBe(false);
  for (const file of files) for (const groups of Object.values(JSON.parse(read(file)).hooks)) expect(groups).toEqual([mine]);
});

if (PART === PARTS) test('copies of Claude Code hooks in Codex go away when gskills is only in Claude Code', () => {
  const only = path.join(root, 'only claude');
  const file = path.join(only, '.codex', 'hooks.json');
  for (const dir of ['.claude', '.codex']) fs.mkdirSync(path.join(only, dir), { recursive: true });
  const mine = { hooks: [{ type: 'command', command: 'echo mine' }] };
  const copy = ['GSKILLS_HOME=' + path.join(only, '.gskills'), process.execPath, '--no-env-file', '--config=NUL', path.join(only, '.gskills', 'app', 'hooks', 'gskills-hook.mjs'), 'session-start', '--harness', 'claude-code'];
  fs.writeFileSync(file, JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'env ' + copy.map((w) => "'" + w + "'").join(' '), timeout: 5 }] }, mine] } }));
  const r = start(root, BASH, ['-c', 'sh ' + word(path.join(REPO, 'install.mjs')) + ARGS.replace(',codex', '')], { env: { ...env, HOME: only, USERPROFILE: only } });
  expect(r.status, r.out.slice(-1500)).toBe(0);
  expect(JSON.parse(fs.readFileSync(file, 'utf8')).hooks).toEqual({ SessionStart: [mine] });
});
