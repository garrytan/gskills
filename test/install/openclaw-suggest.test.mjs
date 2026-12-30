import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { closeness, suggestSkill } from '../../hooks/openclaw-suggest.mjs';
import { gskillsPaths, writeJson } from '../../lib/install/util.mjs';
import { REPO, testDir } from './helpers.mjs';

setDefaultTimeout(60_000);

const QUESTIONS = {
  'What is filling up your context?': 'context-usage',
  'Where is my agent wasting money?': 'cost-audit',
  'Which of my scheduled jobs are failing?': 'cron-doctor',
  'Did my jobs do what they were for?': 'outcome-audit',
};
const NOW = Date.parse('2026-12-29T12:00:00Z');

function home(name, { level = 1, ...agent } = {}) {
  const root = testDir(name);
  const paths = gskillsPaths({ GSKILLS_HOME: path.join(root, 'home') });
  fs.mkdirSync(paths.skills, { recursive: true });
  fs.symlinkSync(REPO, paths.app);
  for (const skill of ['context-usage', 'cost-audit', 'cron-doctor', 'outcome-audit', 'task-keeper', 'qr-codes', 'proofread', 'meeting-prep', 'recall']) {
    if (fs.existsSync(path.join(REPO, 'skills', skill))) fs.cpSync(path.join(REPO, 'skills', skill), path.join(paths.skills, skill), { recursive: true });
  }
  writeJson(paths.state, { schema_version: 1, level });
  const gbrainState = path.join(root, 'gbrain', 'openclaw-skill-resolver.json');
  writeJson(gbrainState, { agents: { main: { mode: 'live', owner_sender_ids: ['42'], ...agent } } });
  const log = path.join(root, 'gbrain', 'skill-index', 'logs', 'openclaw-2026-12-29.jsonl');
  fs.mkdirSync(path.dirname(log), { recursive: true });
  const ask = (event, ctx, opts) => suggestSkill(paths.gskills, { event, ctx: { agentId: 'main', ...ctx }, config: {}, gbrainState, env: {}, nowMs: NOW, ...opts });
  return {
    paths, log,
    job: (text, opts) => ask({ prompt: `[cron:3b359bac-6ed3 my [daily] job] ${text}\nCurrent time: Tuesday\nReference UTC: 2026-12-29 12:00 UTC\n\nThis is an unattended scheduled run. What is filling up your context?` }, { trigger: 'cron', sessionKey: 'agent:main:cron:3b359bac-6ed3:run:1' }, opts),
    chat: (text, { gbrain = 'no_match', sender = '42', messages = [], ...opts } = {}) => {
      fs.writeFileSync(log, gbrain ? JSON.stringify({ at: new Date(NOW + 100).toISOString(), agent: 'main', session_class: 'owner', outcome: gbrain }) + '\n' : '');
      return ask({ prompt: text, messages }, { trigger: 'user', sessionKey: 'agent:main:telegram:direct:' + sender, messageProvider: 'telegram', senderId: sender }, opts);
    },
  };
}
const named = (text) => text && /The skill (\S+) fits this request/.exec(text)?.[1];

describe('a gskills skill named beside GBrain on OpenClaw', () => {
  test('plain questions get their skill in a timed job and in the owner\'s chat, in one line', async () => {
    const h = home('oc-suggest');
    for (const [question, skill] of Object.entries(QUESTIONS)) {
      for (const text of [await h.job(question), await h.chat(question)]) {
        expect(named(text)).toBe(skill);
        expect(text).toContain(path.join(h.paths.skills, skill, 'SKILL.md'));
        expect(text.split('\n')).toHaveLength(3);
      }
    }
  });

  test('ordinary requests get nothing', async () => {
    const h = home('oc-suggest-other');
    for (const text of ['Remind me on Thursday to call the plumber', 'Which of my job applications failed?', 'How do I save money on groceries?', 'What is filling up my basement?', 'Did the kids do what they were supposed to do?', 'Send me the weather for tomorrow.', 'Where am I wasting money in my household budget?']) {
      expect([text, await h.job(text), await h.chat(text)]).toEqual([text, null, null]);
    }
    expect(await h.job('What is filling up your context? ' + 'Look at every file. '.repeat(40))).toBeNull();
  });

  test('it never doubles what GBrain said, and stays out where it has no place', async () => {
    const q = 'What is filling up your context?';
    const h = home('oc-suggest-quiet');
    for (const gbrain of ['suggested', 'skipped_mode', null]) expect(await h.chat(q, { gbrain })).toBeNull();
    expect(await h.chat(q, { sender: '55' })).toBeNull();
    expect(await h.chat(q, { messages: [{ role: 'user', content: 'Read ' + path.join(h.paths.skills, 'context-usage', 'SKILL.md') }] })).toBeNull();
    expect(await h.job(q, { env: { GSKILLS_RESOLVER: 'off' } })).toBeNull();
    expect(named(await h.job(q, { config: { skills: { entries: { 'context-usage': { enabled: false } } } } }))).not.toBe('context-usage');
    expect(named(await h.job(q, { config: { agents: { list: [{ id: 'main', skills: ['recall'] }] } } }))).not.toBe('context-usage');
    for (const [name, options] of Object.entries({ level0: { level: 0 }, cron: { suggest_classes: ['owner', 'cron'] }, shadow: { mode: 'shadow' }, excluded: { exclude_ids: ['context-usage'] }, pinned: { pinned_ids: ['context-usage'] } })) {
      expect([name, await home('oc-suggest-' + name, options).job(q)]).toEqual([name, null]);
    }
  });

  test('no file these hooks import reads a file beside itself: OpenClaw runs copies of the imported files alone', () => {
    const seen = new Set();
    const walk = (file) => {
      if (seen.has(file) || file.includes(path.join('lib', 'core'))) return;
      seen.add(file);
      const source = fs.readFileSync(file, 'utf8');
      if (!file.endsWith('.json')) expect([file, source.includes('import.meta')]).toEqual([file, false]);
      for (const [, to] of source.matchAll(/^import [^'"]*['"](\.[^'"]+)['"]/gm)) walk(path.resolve(path.dirname(file), to));
    };
    for (const hook of ['openclaw-paused.mjs', 'openclaw-suggest.mjs']) walk(path.join(REPO, 'hooks', hook));
    expect(seen.has(path.join(REPO, 'lib', 'install', 'telemetry-lists.json'))).toBe(true);
  });

  test('closeness is about shared words, not their order', () => {
    expect(closeness('Where is my agent wasting money?', ['where is my agent wasting money'])).toBe(1);
    expect(closeness('Bake bread', ['where is my agent wasting money'])).toBe(0);
  });
});
