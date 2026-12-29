// context-usage on made-up Claude Code, Codex and OpenClaw logs, in the shape the programs write them.
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { REPO, run, tempDir } from '../../install/helpers.mjs';

const SCRIPT = path.join(REPO, 'skills/context-usage/scripts/context-usage.mjs');
const root = tempDir('context-usage');
const DAY = 86_400_000;
const SECRET = 'the made-up garden plan is private';
let home;
let work;
let n = 0;
beforeEach(() => { n += 1; home = path.join(root, `case-${n}`); work = path.join(home, 'secret-project'); fs.mkdirSync(work, { recursive: true }); });
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

const audit = (...args) => run(process.execPath, [SCRIPT, ...args], { PATH: process.env.PATH, HOME: home });
const shown = (...args) => { const r = audit(...args); expect(r.stderr).toBe(''); expect(r.status).toBe(0); return r.stdout; };
const program = (name, ...args) => JSON.parse(shown('--json', ...args)).programs.find((p) => p.program === name);
const iso = (daysAgo) => new Date(Date.now() - daysAgo * DAY).toISOString();
const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const jsonl = (file, lines) => write(file, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
const row = (p, start) => p.rows.find((r) => r.what.startsWith(start));
const says = (r) => [...r.findings, r.advice].filter(Boolean).join(' ');
const long = (word, chars) => `${word} `.repeat(Math.ceil(chars / (word.length + 1))).slice(0, chars);

function snapshot(dir) {
  return fs.readdirSync(dir, { recursive: true }).map(String).sort().map((f) => { const s = fs.lstatSync(path.join(dir, f)); return `${f} ${s.size} ${s.isDirectory() ? '' : s.mtimeMs}`; });
}

// ---- Claude Code ----

const attachment = (a, content) => ({ type: 'attachment', attachment: a, ...(content === undefined ? {} : { rendered: [{ content }] }) });
const skillLines = (skills) => skills.map(([name, text]) => (text ? `- ${name}: ${text}` : `- ${name}`)).join('\n');
const answer = (id, content = [{ type: 'text', text: SECRET }], tokens = 20_000) => ({ type: 'assistant', message: { id, model: 'claude-example-1', content, usage: { input_tokens: 10, cache_creation_input_tokens: tokens - 10, cache_read_input_tokens: 0 } } });

function claude({ files = [], skills = [['deploy-notes', 'Write the made-up deploy notes.']], calls = [], sessions = 1, spread = 0, reported = 20_000, hooks = [], extra = [] } = {}) {
  const stamp = (line, days) => ({ ...line, timestamp: iso(days), cwd: work, version: '2.1.0', uuid: Math.random().toString(36) });
  for (let i = 0; i < sessions; i += 1) {
    const days = sessions > 1 ? spread * (1 - i / (sessions - 1)) : 0;
    const content = skillLines(skills);
    const lines = [
      ...(files.length ? [attachment({ type: 'instructions', files }, files.map((f) => f.content).join('\n'))] : []),
      attachment({ type: 'skill_listing', content, names: skills.map(([name]) => name) }, content),
      ...hooks.map(([hookEvent, text]) => attachment({ type: 'hook_additional_context', hookEvent, content: [text] }, text)),
      ...extra,
      { type: 'user', message: { role: 'user', content: SECRET } },
      answer(`m-${i}`, calls.length && i === 0 ? calls.map((c, k) => ({ type: 'tool_use', id: `t-${k}`, ...c })) : undefined, reported),
      attachment({ type: 'prompt_snapshot', systemPrompt: [long('base', 32_000)], tools: [{ name: 'Bash', schema: { name: 'Bash', description: long('run', 20_000), input_schema: { type: 'object' } } }] }),
    ];
    jsonl(path.join(home, '.claude/projects', work.replace(/[^a-zA-Z0-9]/g, '-'), `s-${i}.jsonl`), lines.map((l) => stamp(l, days)));
  }
}

describe('Claude Code', () => {
  test('names each part, its tokens and its use, and tells the total the program reported', () => {
    claude({
      files: [{ type: 'Project', path: path.join(work, 'CLAUDE.md'), content: long('rule', 2900) }, { type: 'AutoMem', path: path.join(home, 'MEMORY.md'), content: long('note', 1450) }],
      skills: [['deploy-notes', long('text', 1400)], ['gsk:qr-code', long('codes', 1400)]],
      calls: [{ name: 'Skill', input: { skill: 'gsk:qr-code' } }, { name: 'mcp__tracker__find', input: {} }],
      extra: [attachment({ type: 'deferred_tools_delta', addedNames: ['mcp__tracker__find', 'WebFetch'], addedLines: ['mcp__tracker__find', 'WebFetch'] }, 'mcp__tracker__find\nWebFetch')],
    });
    const p = program('Claude Code');
    expect(p.reported).toBe(20_000);
    expect(row(p, 'Instructions: `~/secret-project/CLAUDE.md`')).toMatchObject({ tokens: 1000, used: 'not known' });
    expect(row(p, 'Memory: `~/MEMORY.md`').tokens).toBe(500);
    expect(row(p, 'List of 1 skill from plugin `gsk`').used).toBe('1 of 1');
    expect(row(p, 'Connected server `tracker`, 1 tool').used).toBe('1 time');
    expect(p.headline).toContain('Claude Code reads 20,000 tokens before your first message');
  });

  test('calls a skill unused only when the logs are long enough', () => {
    const skills = [['deploy-notes', long('text', 1000)], ['old-report', long('report', 1000)]];
    fs.mkdirSync(path.join(home, '.claude/skills'), { recursive: true });
    for (const [name] of skills) write(path.join(home, '.claude/skills', name, 'SKILL.md'), `---\nname: ${name}\n---\n`);
    claude({ skills, calls: [{ name: 'Skill', input: { skill: 'deploy-notes' } }], sessions: 3, spread: 2 });
    let list = row(program('Claude Code'), 'List of 2 skills of your own');
    expect(says(list)).toContain('Too early to say');
    expect(says(list)).not.toContain('old-report');
    claude({ skills, calls: [{ name: 'Skill', input: { skill: 'deploy-notes' } }], sessions: 12, spread: 20 });
    list = row(program('Claude Code'), 'List of 2 skills of your own');
    expect(list.used).toBe('1 of 2');
    expect(says(list)).toContain('the largest `old-report`');
    expect(says(list)).toContain('name-only in `/skills`. You lose:');
    // A use from before the period doesn't count.
    expect(row(program('Claude Code', '--days', '10'), 'List of 2').used).toBe('0 of 2');
  });

  test('says which descriptions were dropped or cut, and which skills say the same', () => {
    const same = 'Makes a made-up weekly overview of the garden and its plants.';
    for (const name of ['aa', 'bb', 'cc', 'dd']) write(path.join(home, '.claude/skills', name, 'SKILL.md'), `---\nname: ${name}\n---\n`);
    claude({ skills: [['aa', same], ['bb', same], ['cc', `${long('cut', 1500)}…`], ['dd', '']] });
    const text = says(row(program('Claude Code'), 'List of 4 skills of your own'));
    expect(text).toContain('left out the description of `dd`');
    expect(text).toContain('The description is cut off in `cc`');
    expect(text).toContain('`aa`, `bb` have the same description');
    write(path.join(home, '.claude/settings.json'), JSON.stringify({ skillOverrides: { dd: 'name-only' } }));
    expect(says(row(program('Claude Code'), 'List of 4'))).not.toContain('left out');
  });

  test('finds repeated text, pointers to files that are gone, broken links and hooks without their file', () => {
    const rule = 'Always write the made-up report in short sentences and check every single number twice before it is sent to anyone at all. ';
    const more = 'Never plant the made-up tomatoes before the last night of frost has passed, whatever the calendar on the wall may say about it.';
    write(path.join(work, 'there.md'), 'x');
    fs.mkdirSync(path.join(home, '.claude/skills'), { recursive: true });
    fs.symlinkSync(path.join(home, 'nowhere'), path.join(home, '.claude/skills/lost'));
    write(path.join(home, '.claude/settings.json'), JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: `node ${home}/gone-hook.mjs` }] }] } }));
    claude({
      files: [{ type: 'User', path: path.join(home, '.claude/CLAUDE.md'), content: rule + more }, { type: 'Project', path: path.join(work, 'CLAUDE.md'), content: `${rule + more}\nSee @there.md and @gone.md, and [the plan](plans/gone.md), and mail me@example.com.` }],
      hooks: [['UserPromptSubmit', long('hint', 900)]],
    });
    const p = program('Claude Code');
    const text = says(row(p, 'Instructions: `~/secret-project/CLAUDE.md`'));
    expect(text).toMatch(/Repeats ~\d+ tokens that are also in the instructions: `~\/\.claude\/CLAUDE\.md`/);
    expect(text).toContain("Points at things that aren't there: `gone.md`, `plans/gone.md`");
    expect(text).not.toContain('there.md`,');
    expect(says(row(p, 'Text that hooks add to each message (`gone-hook.mjs`)'))).toContain('comes again with every message');
    expect(p.problems.join(' ')).toContain('1 skill link in your folders leads nowhere: `~/.claude/skills/lost`. It loads nothing');
    expect(p.problems.join(' ')).toContain("A hook names a file that isn't there");
  });

  test('broken skill links are counted once, with a command that deletes them and nothing else', () => {
    const skills = path.join(home, '.claude/skills');
    write(path.join(skills, 'kept/SKILL.md'), '---\nname: kept\n---\n');
    write(path.join(home, 'pack/linked/SKILL.md'), '---\nname: linked\n---\n');
    fs.symlinkSync(path.join(home, 'pack/linked'), path.join(skills, 'linked'));
    for (let i = 0; i < 7; i += 1) fs.symlinkSync(path.join(home, 'pack', `gone-${i}`), path.join(skills, `lost-${i}`));
    claude({ files: [{ type: 'Project', path: path.join(work, 'CLAUDE.md'), content: 'Be brief.' }] });
    const said = program('Claude Code').problems.join(' ');
    expect(said).toStartWith('7 skill links in your folders lead nowhere: `~/.claude/skills/lost-0`');
    expect(said.match(/7 /g)).toHaveLength(1);
    const command = said.match(/`(find .+)`/)[1];
    expect(run('/bin/sh', ['-c', command], { PATH: '/usr/bin:/bin', HOME: home }).stderr).toBe('');
    expect(fs.readdirSync(skills).sort()).toEqual(['kept', 'linked']);
    expect(fs.existsSync(path.join(home, 'pack/linked/SKILL.md'))).toBe(true);
    expect(program('Claude Code').problems).toEqual([]);
  });

  test('says so when nothing stands out', () => {
    claude({ files: [{ type: 'Project', path: path.join(work, 'CLAUDE.md'), content: 'Be brief.' }], sessions: 12, spread: 20 });
    expect(shown()).toContain('Nothing stands out in Claude Code. Checked: size, use, repeated text');
  });

  test('says when its parts do not add up to the reported total', () => {
    claude({ reported: 40_000 });
    expect(shown()).toMatch(/\d+% less\. So part of it is not explained here/);
    claude({ reported: 17_400 });
    expect(shown()).not.toContain('not explained here');
  });

  test('below 80% explained, the first sentence says what is explained and states no total', () => {
    claude({ reported: 40_000 });
    const p = program('Claude Code');
    expect(p.explained_percent).toBeLessThan(80);
    expect(p.headline).toContain(`tokens of what it reads before your first message are explained here, ${p.explained_percent}% of what it reported. The rest is not known.`);
    expect(p.headline).not.toContain('40,000');
  });

  test('a session that goes on from a shortened one has no first request', () => {
    claude({ sessions: 2, spread: 1, reported: 17_400 });
    const [first, second] = [0, 1].map((i) => path.join(home, '.claude/projects', work.replace(/[^a-zA-Z0-9]/g, '-'), `s-${i}.jsonl`));
    const lines = fs.readFileSync(second, 'utf8').replaceAll('17390', '99990');
    fs.utimesSync(first, Date.now() / 1000 - 60, Date.now() / 1000 - 60);
    for (const start of [{ type: 'system', subtype: 'compact_boundary', parentUuid: null, uuid: 'x' }, { type: 'user', isCompactSummary: true, message: { role: 'user', content: SECRET } }, { type: 'user', parentUuid: 'gone', uuid: 'x', message: { role: 'user', content: SECRET } }]) {
      write(second, `${JSON.stringify({ ...start, timestamp: iso(0) })}\n${lines}`);
      expect(program('Claude Code').reported).toBe(17_400);
    }
  });
});

// ---- Codex ----

function codex({ kinds = true, sessions = 1, reported = 5100, meta = {}, extra = [] } = {}) {
  const agents = 'Use short words in the made-up reports.';
  write(path.join(work, 'AGENTS.md'), agents);
  fs.mkdirSync(path.join(work, '.git'), { recursive: true });
  const skills = '<skills_instructions>\n## Skills\n- `r0` = `/made/up/.codex/skills`\n- old-report: Writes the old made-up report. (file: r0/old-report/SKILL.md)\n- deploy-notes: Writes notes. (file: r0/deploy-notes/SKILL.md)\n</skills_instructions>';
  const texts = [['developer', [[skills, 'host_skills.instructions']]], ['user', [[`# AGENTS.md instructions for ${work}\n\n<INSTRUCTIONS>\n${agents}\n</INSTRUCTIONS>`, 'agents_md.instructions']]], ['user', [[SECRET, 'user.text']]]];
  for (let i = 0; i < sessions; i += 1) {
    const timestamp = iso(sessions - 1 - i);
    jsonl(path.join(home, `.codex/sessions/2026/12/0${i + 1}/rollout-${i}.jsonl`), [
      { type: 'session_meta', payload: { cwd: work, cli_version: '0.180.0', ...(i === sessions - 1 ? meta : {}), base_instructions: { text: long('base', 26_000) } } },
      { type: 'turn_context', payload: { model: 'gpt-example', cwd: work } },
      ...extra,
      ...texts.map(([role, content]) => ({ type: 'response_item', payload: { type: 'message', role, content: content.map(([text]) => ({ type: 'input_text', text })), ...(kinds ? { internal_chat_message_metadata_passthrough: { content_item_kinds: content.map(([, kind]) => kind) } } : {}) } })),
      { type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: reported } } } },
      ...(i ? [] : [{ type: 'response_item', payload: { type: 'custom_tool_call', name: 'exec', call_id: 'c1', input: 'cat /made/up/.codex/skills/deploy-notes/SKILL.md' } }]),
    ].map((l) => ({ ...l, timestamp })));
  }
}

for (const kinds of [true, false]) {
  test(`Codex: names instruction files and skills${kinds ? '' : ', also in logs that do not say what a text is'}`, () => {
    codex({ kinds, sessions: 2 });
    const p = program('Codex');
    expect(p).toMatchObject({ reported: 5100, sessions: 2 });
    expect(row(p, 'Instructions: `~/secret-project/AGENTS.md`').tokens).toBe(9);
    expect(row(p, 'List of 2 skills of your own').items.find((i) => i.name === '`deploy-notes`').uses).toBe(1);
    expect(p.counted).toBeGreaterThan(5000);
    expect(p.counted).toBeLessThan(5300);
  });
}

test('Codex: names the version, and says when it writes no tools into its log', () => {
  const extra = [{ type: 'response_item', payload: { type: 'additional_tools', role: 'developer', tools: [] } }];
  codex({ reported: 13_000 });
  expect(program('Codex').headline).toContain('is not known');
  expect(shown()).toMatch(/Codex 0\.180\.0: measured on .*This version of Codex doesn't write its tools into its log/);
  codex({ reported: 13_000, extra });
  expect(shown()).not.toContain("doesn't write its tools");
});

test('Codex: a session that goes on from another one has no first request', () => {
  codex({ sessions: 2, meta: { forked_from_id: 'x', cwd: '/made/up/fork' } });
  expect(program('Codex')).toMatchObject({ reported: 5100, folder: work });
  codex({ sessions: 1, extra: [{ type: 'compacted', payload: {} }] });
  fs.rmSync(path.join(home, '.codex/sessions/2026/12/02'), { recursive: true, force: true });
  expect(program('Codex').not_measured).toContain('no first request');
});

// ---- OpenClaw ----

const KEY = 'agent:main:main';
// The rows of a conversation, chained by id as OpenClaw writes them.
function chain(...events) { let last = null; return events.map((e, i) => { const event = { timestamp: iso(0), ...(e.type === 'session' ? {} : { id: `e${i}`, parentId: last }), ...e }; last = event.type === 'session' ? null : event.id; return event; }); }
const said = (role, extra = {}) => ({ type: 'message', message: { role, content: role === 'user' ? SECRET : [{ type: 'text', text: SECRET }], ...extra } });
const first = (cacheWrite, extra = {}) => said('assistant', { usage: { input: 10, cacheRead: 0, cacheWrite }, ...extra });
const HEAD = { type: 'session', id: 's1', cwd: '/made/up' };

// `others` are conversations with their own rows, `rows` replaces those of the newest one.
function openclaw(store, { rows, others = {}, old = [] } = {}) {
  const dir = path.join(home, '.openclaw');
  const space = path.join(dir, 'workspace');
  const soul = long('soul', 5600);
  write(path.join(space, 'SOUL.md'), `${soul}\nSee [the list](lists/gone.md).`);
  const file = (name, chars, extra = {}) => ({ name, path: path.join(space, name), missing: false, rawChars: chars, injectedChars: chars, truncated: false, ...extra });
  const report = { generatedAt: Date.now(), sessionId: 's1', provider: 'anthropic', model: 'claude-example-1', workspaceDir: space, systemPrompt: { chars: 40_000, projectContextChars: 8000, nonProjectContextChars: 32_000 },
    injectedWorkspaceFiles: [file('SOUL.md', 5630), file('USER.md', 2000, { rawChars: 30_000, truncated: true }), file('HEARTBEAT.md', 300, { missing: true })],
    skills: { promptChars: 2000, entries: [{ name: 'old-report', blockChars: 900 }, { name: 'weather', blockChars: 900 }] },
    tools: { listChars: 0, schemaChars: 9000, entries: [{ name: 'exec', summaryChars: 100, schemaChars: 4000 }, { name: 'find_issue', summaryChars: 100, schemaChars: 4000, source: 'mcp', serverName: 'tracker' }] } };
  const skills = { prompt: `<name>old-report</name><location>${space}/skills/old-report/SKILL.md</location><name>weather</name><location>/usr/lib/node_modules/openclaw/skills/weather/SKILL.md</location>` };
  const entry = { sessionId: 's1', systemPromptReport: report, skillsSnapshot: skills };
  const events = rows ?? chain(HEAD, said('user'), { type: 'message', message: { role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'read', arguments: { path: `${space}/skills/old-report/SKILL.md` } }], usage: { input: 10, cacheRead: 0, cacheWrite: 15_500 } } });
  if (store === 'file') {
    write(path.join(dir, 'agents/main/sessions/sessions.json'), JSON.stringify({ [KEY]: entry }));
    jsonl(path.join(dir, 'agents/main/sessions/s1.jsonl'), events);
    return;
  }
  fs.mkdirSync(path.join(dir, 'agents/main/agent'), { recursive: true });
  fs.rmSync(path.join(dir, 'agents/main/agent/openclaw-agent.sqlite'), { force: true });
  const db = new DatabaseSync(path.join(dir, 'agents/main/agent/openclaw-agent.sqlite'));
  db.exec('create table transcript_events (session_id text, seq integer, event_json text, event_zstd blob, created_at integer, primary key (session_id, seq)); create table transcript_event_identities (session_id text, event_id text, seq integer, event_type text)');
  for (const [id, list] of Object.entries({ s1: events, ...others })) list.forEach((e, i) => {
    const text = JSON.stringify(e);
    db.prepare('insert into transcript_events values (?,?,?,?,?)').run(id, i, i ? null : text, i ? zlib.zstdCompressSync(Buffer.from(text)) : null, Date.parse(e.timestamp));
    if (e.id && e.type !== 'session') db.prepare('insert into transcript_event_identities values (?,?,?,?)').run(id, e.id, i, e.type);
  });
  // Months of rows from before the period: reading one would fail.
  for (const [i, id] of old.entries()) db.prepare('insert into transcript_events values (?,?,?,?,?)').run(id, -1 - i, null, Buffer.from('broken'), Date.now() - 200 * DAY);
  if (store === 'snapshots') {
    db.exec('create table session_entry_snapshots (session_key text, field text, value_json text)');
    for (const field of ['systemPromptReport', 'skillsSnapshot']) db.prepare('insert into session_entry_snapshots values (?,?,?)').run(KEY, field, JSON.stringify(entry[field]));
    for (const id of Object.keys(others)) db.prepare('insert into session_entry_snapshots values (?,?,?)').run(`agent:main:group:${id}`, 'systemPromptReport', JSON.stringify({ ...report, sessionId: id, generatedAt: Date.now() - 3600_000 }));
    // A scheduled job's conversation isn't the one the person means.
    db.prepare('insert into session_entry_snapshots values (?,?,?)').run('agent:main:cron:job', 'systemPromptReport', JSON.stringify({ ...report, generatedAt: Date.now() + 1000, model: 'made-up-cron-model' }));
  } else {
    db.exec('create table session_entries (session_key text, entry_json text)');
    db.prepare('insert into session_entries values (?,?)').run(KEY, JSON.stringify(entry));
  }
  db.close();
}

for (const store of ['snapshots', 'entries', 'file']) {
  test(`OpenClaw: reads its own report of the first request (${store})`, () => {
    openclaw(store);
    const p = program('OpenClaw');
    expect(p).toMatchObject({ reported: 15_510, model: 'anthropic/claude-example-1', sessions: 1 });
    const soul = row(p, 'Instructions: `~/.openclaw/workspace/SOUL.md`');
    expect(soul.tokens).toBe(1941);
    expect(says(soul)).toContain('`lists/gone.md`');
    expect(says(soul)).toContain('into a skill. You lose:');
    expect(says(row(p, 'Instructions: `~/.openclaw/workspace/USER.md`'))).toContain('only 2,000 of its 30,000 characters are sent');
    expect(says(row(p, 'Instructions: `~/.openclaw/workspace/HEARTBEAT.md`'))).toContain('The file is not there');
    expect(row(p, 'List of 1 skill of your own').used).toBe('1 of 1');
    expect(row(p, 'List of 1 built-in skill').used).toBe('0 of 1');
    expect(row(p, 'Connected server `tracker`').used).toBe('not in these logs');
  });
}

describe('OpenClaw: the first request', () => {
  const summed = (extra) => first(90_000, { api: 'cli', provider: 'claude-cli', ...extra });
  const whole = chain(HEAD, said('user'), first(90_000));
  const UNPROVEN = {
    'the first rows are cleared': whole.slice(1),
    'rows after the first are cleared': [whole[0], ...chain(HEAD, said('user'), first(1), said('user'), first(90_000)).slice(3)],
    'it was shortened': chain(HEAD, { type: 'compaction', summary: SECRET }, said('user'), first(90_000)),
    'it goes on from another one': chain({ ...HEAD, parentSession: 's0' }, said('user'), first(90_000)),
    'a reset that kept messages': chain({ type: 'reset', firstKeptEntryId: 'e1' }, said('user'), first(90_000)),
    'a tool ran before': chain(HEAD, said('user'), said('toolResult'), first(90_000)),
    'the count is the sum of a whole turn': chain(HEAD, said('user'), summed()),
    'the count is known to be a sum': chain(HEAD, said('user'), first(90_000, { usage: { input: 10, cacheWrite: 90_000, contextUsage: { state: 'available', promptTokens: 15_000 } } })),
    'it is from before the period': whole.map((e) => ({ ...e, timestamp: iso(100) })),
  };
  for (const [name, rows] of Object.entries(UNPROVEN)) test(`not taken when ${name}`, () => {
    openclaw('snapshots', { rows, others: { s2: chain(HEAD, said('user'), first(15_000)) } });
    expect(program('OpenClaw').reported).toBe(15_010);
    openclaw('snapshots', { rows });
    const p = program('OpenClaw');
    expect(p.reported).toBeNull();
    expect(p.headline).toStartWith('What OpenClaw reads in all before your first message is not known. The parts found here are ~');
    expect(shown()).toContain('The total is not known: no log of this period goes back to the first request');
    expect(shown()).not.toContain('90,0');
  });

  test('a reset that kept nothing begins the conversation again, and the newest one counts', () => {
    openclaw('snapshots', { rows: chain(HEAD, said('user'), first(1000), { type: 'reset' }, said('user'), first(2000), { type: 'reset' }, said('user'), first(16_000), said('user'), first(30_000)) });
    expect(program('OpenClaw').reported).toBe(16_010);
  });

  test('a request of a program OpenClaw starts counts when its own size is known', () => {
    openclaw('snapshots', { rows: chain(HEAD, said('user'), first(16_000, { api: 'cli', usage: { input: 10, cacheWrite: 16_000, contextUsage: { state: 'available', promptTokens: 16_010 } } })) });
    expect(program('OpenClaw').reported).toBe(16_010);
  });

  test('says when the sizes are from a later request than the total', () => {
    openclaw('snapshots', { rows: chain({ ...HEAD, timestamp: iso(9) }, { ...said('user'), timestamp: iso(9) }, { ...first(16_000), timestamp: iso(9) }, said('user'), first(30_000)) });
    expect(program('OpenClaw').measured_at.slice(0, 10)).toBe(iso(9).slice(0, 10));
    expect(shown()).toContain('the latest request of the same conversation');
  });

  test('a large database that was not closed properly is not copied', () => {
    openclaw('snapshots');
    const db = path.join(home, '.openclaw/agents/main/agent/openclaw-agent.sqlite');
    fs.truncateSync(db, 1.2e9);
    write(`${db}-wal`, 'x');
    expect(program('OpenClaw').not_measured).toContain('1.2 GB and OpenClaw did not close it properly');
    expect(shown('--no-names')).toContain('OpenClaw: not measured, its logs could not be read.');
  });

  test('rows from before the period are not read', () => {
    openclaw('snapshots', { old: ['a', 'b', 's1', 's1', 's1'] });
    expect(program('OpenClaw').sessions).toBe(1);
  });
});

// ---- The rules that hold for all three ----

describe('all programs', () => {
  const everything = () => {
    write(path.join(home, '.claude/settings.json'), JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: `${home}/secret-hook.sh` }] }] } }));
    fs.mkdirSync(path.join(home, '.claude/skills'), { recursive: true });
    fs.symlinkSync(path.join(home, 'nowhere'), path.join(home, '.claude/skills/secret-link'));
    claude({ files: [{ type: 'Project', path: path.join(work, 'CLAUDE.md'), content: `${SECRET}\nSee @secret-pointer.md. ${long('rule', 5000)}` }], sessions: 12, spread: 20,
      skills: [['deploy-notes', long(SECRET, 1600)], ['secret-plugin:secret-skill', `${SECRET} and one more made-up sentence.`], ['gsk:qr-code', 'Makes codes.']],
      hooks: [['UserPromptSubmit', `${SECRET} ${long('hint', 900)}`]], extra: [attachment({ type: 'deferred_tools_delta', addedNames: ['mcp__tracker__find'], addedLines: ['mcp__tracker__find'] }, 'mcp__tracker__find')] });
    codex();
    openclaw('snapshots');
  };
  const MODES = [[], ['--all'], ['--json'], ['--json', '--all']];

  test('never shows text from the files, the skills or the conversations', () => {
    everything();
    for (const args of MODES) {
      const out = shown(...args);
      expect(out).not.toContain('garden plan');
      expect(out).toContain('secret-project');
    }
  });

  test('--no-names leaves only sizes and counts', () => {
    everything();
    for (const args of MODES) {
      const out = shown('--no-names', ...args);
      expect(out).not.toMatch(/secret|garden|deploy-notes|old-report|weather|tracker|example-1|gpt-example|CLAUDE\.md|SOUL|USER\.md|qr-code/);
      expect(out).not.toContain(home);
      expect(out).toContain('nstruction file 1');
      expect(out).toContain('1 skill link in your folders leads nowhere. It loads nothing');
      if (args.length) expect(out).toContain('`gsk`');
    }
  });

  test('changes nothing in the folders it reads', () => {
    everything();
    const folders = () => ['.claude', '.codex', '.openclaw', 'secret-project'].map((f) => snapshot(path.join(home, f)));
    const before = folders();
    for (const args of MODES) shown(...args);
    expect(folders()).toEqual(before);
  });

  test('names a program that is not there or cannot be read, instead of counting it as 0', () => {
    claude();
    write(path.join(home, '.openclaw/agents/main/agent/openclaw-agent.sqlite'), 'this is no database');
    const out = shown();
    expect(out).toContain("Not found on this machine: Codex. Not measured, which isn't the same as 0.");
    expect(out).toContain('OpenClaw: not measured, its logs could not be read');
    expect(out).toContain('| Claude Code: ');
  });

  test('says that there is nothing to measure on an empty machine', () => {
    const out = shown();
    expect(out).toContain('No first request of an agent was found to measure');
    expect(out).toContain('Not found on this machine: Claude Code, Codex, OpenClaw');
  });

  test('no advice names a weaker model, and every large added part says what would be lost', () => {
    everything();
    for (const p of JSON.parse(shown('--json')).programs) for (const r of p.rows) {
      expect(says(r)).not.toMatch(/(cheaper|smaller|weaker) model/i);
      if (r.added && r.advice && !/Nothing to do|Too early|Keep it/.test(r.advice)) expect(r.advice).toContain('You lose:');
    }
  });

  test('refuses a wrong option', () => {
    expect(audit('--days', '0').status).toBe(2);
    expect(audit('--program', 'other').status).toBe(2);
  });
});
