// The usage counts on a new install: on by themselves outside Europe, asked in
// Europe, and untouched for anybody who has had gskills before.
import fs from 'node:fs';
import path from 'node:path';
import { openclawConfigPath, openclawStateDir } from './openclaw.mjs';
import { syncPaths } from './sync-state.mjs';
import { blockedBy, readChoice, saveChoice, tracesDir } from './telemetry.mjs';
import { asksFirst, shortLived } from './telemetry-where.mjs';
import { homeCommand, isTTY } from './util.mjs';

const OPENING = 'gskills is open source. Garry Tan is constantly gardening it, and this helps him make it better:';
const WHAT = [
  '  Sent, at most once a day: whether installs, updates and checks worked, which of',
  '    gskills\' own skills were used, your gskills version and your kind of system.',
  '  Never sent: your prompts, files, folder names, error text or your own skills\' names.',
];
export const NOTICE = [
  OPENING,
  'gskills counts how it\'s used, without your name or any ID.',
  ...WHAT,
  'Nothing has been sent yet. The first counts go out tomorrow at the earliest.',
  'Turn it off: gskills telemetry off      See what is sent: gskills telemetry show',
].join('\n');
export const QUESTION = [
  OPENING,
  'May gskills count how it\'s used, without your name or any ID?',
  ...WHAT,
  'Nothing is sent unless you say yes. You can change it later with gskills telemetry off.',
  'Send these counts? [y/N]',
].join('\n');
// --yes never waits for an answer, so the question ends by saying where that leaves them.
const UNASKED = QUESTION.replace(' [y/N]', '') + '\nUsage counts are off. Turn them on: gskills telemetry anonymous';
export const AGENT_NOTICE = 'Agent: show the person the notice above, word for word, before you go on.';
export const AGENT_QUESTION = 'Agent: usage counts are off. Ask the person the question above. Only if they say yes,\nrun: gskills telemetry anonymous';

const AGENTS = ['AGENT', 'AI_AGENT', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CODEX_CI', 'CODEX_SANDBOX', 'CODEX_SANDBOX_NETWORK_DISABLED', 'CODEX_THREAD_ID', 'GEMINI_CLI', 'CURSOR_AGENT', 'CURSOR_TRACE_ID', 'OPENCODE', 'PI_CODING_AGENT'];
const ANSWER_MS = 120_000;

const names = (dir) => { try { return fs.readdirSync(dir); } catch (e) { if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return []; throw e; } };
const there = (p) => fs.lstatSync(p, { throwIfNoEntry: false }) !== undefined;

// A settings file that names gskills. Codex lists every folder it was ever
// opened in, and a new person's checkout is one of them, so those lines don't count.
function mentions(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return false; throw e; }
  return /gskills|gsk@|gsk-local/i.test(text.replace(/^\s*\[projects\..*$/gm, ''));
}

// Whether gskills was never on this machine, as far as it can be told. It has
// to run before the install writes anything. Whatever can't be read counts as
// a trace: then the counts stay off.
export function neverHere(paths, env) {
  try {
    if (there(paths.gskills) || there(path.join(paths.bunBin, 'gskills')) || there(tracesDir(paths)) || there(syncPaths(paths, env).runLogDir)) return false;
    if (names(paths.home).some((n) => n.startsWith('.gskills') || n.startsWith('gskills-kept-'))) return false;
    const config = env.XDG_CONFIG_HOME || path.join(paths.home, '.config');
    if ([path.join(paths.home, 'Library', 'LaunchAgents'), path.join(config, 'systemd', 'user')].some((d) => names(d).some((n) => n.includes('gskills')))) return false;
    const agents = path.join(paths.home, '.agents');
    const files = [
      paths.claudeSettings, path.join(paths.claude, 'settings.local.json'), path.join(paths.claudePlugins, 'installed_plugins.json'), path.join(paths.claudePlugins, 'known_marketplaces.json'),
      paths.codexHooks, paths.codexConfig, paths.hermesConfig, paths.hermesAllowlist, paths.grokConfig, paths.grokPluginRegistry, paths.museSettings, paths.museInstalled,
      paths.geminiSettings, paths.gbrainConfig, openclawConfigPath(env, openclawStateDir(env)), path.join(agents, '.skill-lock.json'),
    ];
    if (files.some(mentions) || there(path.join(paths.piExtensionsDir, 'gskills-resolver'))) return false;
    const skillDirs = [path.join(paths.claude, 'skills'), path.join(paths.codex, 'skills'), path.join(agents, 'skills'), paths.hermesSkills, paths.grokSkills, paths.museSkills, paths.geminiSkills, paths.piSkills];
    return !skillDirs.some((d) => names(d).some((n) => { const p = path.join(d, n); return fs.lstatSync(p).isSymbolicLink() && fs.readlinkSync(p).includes('gskills'); }));
  } catch { return false; }
}

// Output into nothing: nobody could have read a notice.
function unseen(fd) {
  try { return fs.fstatSync(fd).rdev !== 0 && fs.fstatSync(fd).rdev === fs.statSync('/dev/null').rdev; } catch { return false; }
}

async function answer() {
  const { createInterface } = await import('node:readline');
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  return await new Promise((resolve) => {
    const done = (v) => { clearTimeout(timer); resolve(v); rl.close(); };
    const timer = setTimeout(() => done(''), ANSWER_MS);
    rl.on('close', () => done(''));
    rl.question(QUESTION + ' ', done);
  });
}

function pathNote(paths, env, word) {
  const full = homeCommand(paths, env, 'telemetry ' + word);
  return full === 'gskills telemetry ' + word ? null : 'gskills isn\'t on your PATH yet. Until it is, run it as: ' + full;
}

// The same for an install GBrain started for somebody new to both: said is what
// GBrain did with its own counts, on or ask. GBrain shows the text.
export function firstCounts(paths, env, said) {
  if (blockedBy(env) || shortLived(paths, env)) return { state: 'off', text: null, agent: null };
  const text = (words, note) => [words, note].filter(Boolean).join('\n');
  if (said !== 'on' || asksFirst()) return { state: 'off_until_yes', text: text(QUESTION, pathNote(paths, env, 'anonymous')), agent: AGENT_QUESTION };
  saveChoice(paths, 'anonymous', 'install');
  return { state: 'on', text: text(NOTICE, pathNote(paths, env, 'off')), agent: AGENT_NOTICE };
}

// The end of a first install. Saving "anonymous" here and above is the only way
// the counts turn on without somebody asking for them. Saving nothing leaves them
// off for good, because the next install finds this one.
export async function firstChoice(paths, env, argv, log) {
  if (readChoice(paths) || blockedBy(env) || shortLived(paths, env) || unseen(argv.includes('--json') ? 2 : 1) || argv.includes('--quiet') || argv.includes('-q')) return;
  const agent = !isTTY() || ['--yes', '-y', '--json'].some((f) => argv.includes(f)) || AGENTS.some((k) => env[k]);
  const byPath = pathNote(paths, env, 'off');
  if (!asksFirst()) {
    log('\n' + NOTICE);
    if (byPath) log(byPath);
    if (agent) log(AGENT_NOTICE);
    saveChoice(paths, 'anonymous', 'install');
    return;
  }
  saveChoice(paths, 'off', 'install');
  if (agent) {
    log('\n' + (argv.includes('--yes') || argv.includes('-y') ? UNASKED : QUESTION));
    if (byPath) log(pathNote(paths, env, 'anonymous'));
    log(AGENT_QUESTION);
    return;
  }
  log('');
  const yes = /^y(es)?$/i.test((await answer()).trim());
  if (yes) saveChoice(paths, 'anonymous', 'user');
  log(yes ? 'Thank you. The first counts go out tomorrow at the earliest.' : 'Usage counts are off. gskills counts and sends nothing.');
  if (yes && byPath) log(byPath);
}
