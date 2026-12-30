// Beside GBrain's OpenClaw plugin, names one of gskills' own skills when the
// request clearly asks for it and GBrain said nothing: in a timed job, where
// GBrain suggests only if its owner turned that on, and in the owner's own chat.
// The agent gets one line and decides; nothing is asked or held up.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildSkillIndexOffThread, openCatalog, scheduledJobRequest } from '../lib/core/resolver.js';
import { gskillsPaths, readJson } from '../lib/install/util.mjs';
import { isOwnerChat } from './openclaw-paused.mjs';

const CATALOG = 'gskills-own';
const MAX_CHARS = 600;
// How much of the request one of the skill's trigger phrases has to share.
const CLEAR = 0.45;
const COMMON = new Set('a an and any are at be been by did do does for had has have how i in is it me my of on or our that the these this those to was we were what when where which who with you your'.split(' '));

const wordsOf = (text) => new Set((text.toLowerCase().match(/[\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*/gu) ?? []).map((w) => w.replace(/['’]s$/, '')));
const telling = (words) => new Set([...words].filter((w) => !COMMON.has(w)).map((w) => w.replace(/(?:ing|ed|es|s)$/, '')));
const shared = (a, b) => (a.size + b.size ? (2 * [...a].filter((w) => b.has(w)).length) / (a.size + b.size) : 0);

// 1 when the request is one of the phrases, 0 when it has no word in common with any.
export function closeness(text, phrases) {
  const words = wordsOf(text);
  return Math.max(0, ...phrases.map((phrase) => {
    const other = wordsOf(phrase);
    return (shared(words, other) + shared(telling(words), telling(other))) / 2;
  }));
}

// The phrases under "triggers:" in a SKILL.md, one to a line.
const triggersOf = (file) => (/^triggers:[^\S\n]*\n((?:[^\S\n]+- .*\n)+)/m.exec(fs.readFileSync(file, 'utf8').split('\n---')[0] + '\n')?.[1] ?? '')
  .split('\n').map((l) => l.replace(/^\s+- /, '').replace(/^(["'])(.*)\1$/, '$2')).filter(Boolean);

// True once GBrain wrote down that it looked at this message and named no skill.
async function gbrainSaidNothing(gbrainState, agentId, nowMs) {
  const file = path.join(path.dirname(gbrainState), 'skill-index', 'logs', 'openclaw-' + new Date(nowMs).toISOString().slice(0, 10) + '.jsonl');
  for (let i = 0; i < 12; i++) {
    let line;
    try {
      const fd = fs.openSync(file, 'r');
      try {
        const size = fs.fstatSync(fd).size;
        const buf = Buffer.alloc(Math.min(size, 16_384));
        fs.readSync(fd, buf, 0, buf.length, size - buf.length);
        line = buf.toString('utf8').split('\n').reverse().map((l) => { try { return JSON.parse(l); } catch { return null; } })
          .find((l) => l && l.agent === agentId && l.session_class === 'owner' && l.outcome !== 'read' && Math.abs(nowMs - Date.parse(l.at)) < 2000);
      } finally { fs.closeSync(fd); }
    } catch {}
    if (line) return ['no_match', 'ack', 'domain_abstained', 'deduped', 'timeout', 'error'].includes(line.outcome);
    await new Promise((r) => setTimeout(r, 25));
  }
  return false;
}

let open = null;
async function catalogFor(paths) {
  const key = [paths.gskills, fs.statSync(paths.state).mtimeMs, fs.statSync(paths.skills).mtimeMs].join('\n');
  if (open?.key !== key) {
    open?.catalog.then((c) => c.close(), () => {});
    const dir = path.join(paths.plugins, 'openclaw', 'gskills-suggest');
    const runtime = { hostVersion: 'gskills', rebuildCommandPrefix: ['gskills'], paths: { stateRoot: dir, configFile: path.join(dir, 'config.json') } };
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    // By its full path: OpenClaw runs a copy of this module, which has none of the files it doesn't import.
    const workerEntryUrl = pathToFileURL(path.join(paths.app, 'lib', 'core', 'build-entry.js'));
    const catalog = buildSkillIndexOffThread({ catalog: CATALOG, dirs: [paths.skills], harness: 'openclaw' }, { runtime, workerEntryUrl })
      .then(() => openCatalog([CATALOG], { runtime, offline: true, router: false }));
    open = { key, catalog };
    catalog.catch(() => { if (open?.catalog === catalog) open = null; });
  }
  return open.catalog;
}

// The skills OpenClaw or GBrain keeps from this agent, and those it has in every prompt.
function leftOut(names, config, agent, agentId) {
  const own = config?.agents?.list?.find?.((a) => a?.id === agentId)?.skills ?? config?.agents?.defaults?.skills;
  const without = new Set([...(agent.exclude_ids ?? []), ...(agent.pinned_ids ?? [])]);
  return names.filter((n) => without.has(n) || config?.skills?.entries?.[n]?.enabled === false || (Array.isArray(own) && !own.includes(n)));
}

// The line to add to this prompt, or null.
export async function suggestSkill(home, { event, ctx, config, gbrainState = null, env = process.env, nowMs = Date.now() }) {
  if (!gbrainState || String(env.GSKILLS_RESOLVER ?? '').trim().toLowerCase() === 'off') return null;
  const agentId = ctx?.agentId || 'main';
  const agent = readJson(gbrainState, null)?.agents?.[agentId];
  if (agent?.mode !== 'live') return null;
  const job = ctx?.trigger === 'cron' && /^agent:[^:]+:cron:/i.test(String(ctx?.sessionKey ?? ''));
  if (job ? agent.suggest_classes?.includes('cron') : !isOwnerChat(event, ctx, [...(config?.commands?.ownerAllowFrom ?? []), ...(agent.owner_sender_ids ?? [])])) return null;
  const prompt = String(event?.prompt ?? '');
  const text = job ? scheduledJobRequest(prompt) : prompt.trim();
  if (!text || text.length > MAX_CHARS) return null;
  const paths = gskillsPaths({ ...env, GSKILLS_HOME: home });
  if (!(readJson(paths.state, {}).level >= 1)) return null;
  const names = fs.readdirSync(paths.skills);
  const { output } = await (await catalogFor(paths)).resolve(
    { message: text, harness: 'openclaw', top_k: 1, exclude: leftOut(names, config, agent, agentId) },
    { audience: job ? 'others' : 'owner' });
  const [skill] = output.suggestions;
  if (!skill?.path) return null;
  if (closeness(text, triggersOf(skill.path)) < CLEAR) return null;
  if (!job && (JSON.stringify(event?.messages ?? []).includes(skill.path) || !(await gbrainSaidNothing(gbrainState, agentId, nowMs)))) return null;
  return '<gskills_suggestion>\nThe skill ' + skill.id + ' fits this request. Read ' + skill.path + ' before you start, and leave it aside if it doesn\'t fit. ' + skill.summary + '\n</gskills_suggestion>';
}
