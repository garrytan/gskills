#!/usr/bin/env node
// What fills an agent's context before the first message, from the logs Claude Code, Codex and OpenClaw keep. Reads only, sends nothing, calls no model.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { readClaudeCode } from './claude-code.mjs';
import { readCodex } from './codex.mjs';
import { readOpenClaw } from './openclaw.mjs';
import { familyOf, repeated, tokensOf } from './shared.mjs';

const DAY = 86_400_000;
const LARGE = 500;
// Instructions are read for a reason, so only a long file gets a suggestion.
const LONG = 1500;
// Text that comes again with every message adds up.
const AGAIN = 200;
const REPEATED = 50;
// Below this share the parts found don't stand for the whole.
const MOST = 0.8;
const HELP = `context-usage [options]
  --days N            how far back "used" looks (default 30)
  --program NAME      claude-code, codex or openclaw only
  --folder DIR        the project whose newest session is measured (default: this folder, else the newest session)
  --agent NAME        the OpenClaw agent to measure (default: the one that talked last)
  --claude-dir DIR    Claude Code's folder (default $CLAUDE_CONFIG_DIR or ~/.claude)
  --codex-dir DIR     Codex's folder (default $CODEX_HOME or ~/.codex)
  --openclaw-dir DIR  OpenClaw's folder (default $OPENCLAW_STATE_DIR or ~/.openclaw)
  --all               every part, and every skill in the lists
  --no-names          only sizes and counts: no names of files, skills, servers or folders
  --json              the same figures as JSON`;

const sum = (list, of = (x) => x) => list.reduce((n, x) => n + of(x), 0);
const num = (n) => n.toLocaleString('en-US');
const about = (n) => `~${num(n)}`;
const plural = (n, one, many = `${one}s`) => `${num(n)} ${n === 1 ? one : many}`;
const clean = (s) => String(s).replace(/[\p{Cc}\p{Cf}]+/gu, ' ').replaceAll('|', '/').replaceAll('`', "'").trim().slice(0, 120);
const code = (s) => `\`${clean(s)}\``;
const cap = (s) => s[0].toUpperCase() + s.slice(1);

// The names an answer may show. With --no-names each thing gets a word for what it is and a number.
const OURS = new Set(['gsk', 'gskills', 'gstack', 'gbrain']);
function namer(hide, home) {
  const given = new Map();
  const counts = new Map();
  const short = (p) => (p === home || p.startsWith(home + path.sep) ? `~${p.slice(home.length)}` : p);
  return {
    hide,
    shell(p) { const s = short(p); const rest = s.startsWith('~/') ? s.slice(2) : s; return /^[\w./@:=+-]+$/.test(rest) ? s : `${s === rest ? '' : '~/'}'${rest.replaceAll("'", `'\\''`)}'`; },
    of(thing, word, name) {
      if (!hide || OURS.has(name)) return code(short(name));
      if (!given.has(thing)) { counts.set(word, (counts.get(word) ?? 0) + 1); given.set(thing, `${word} ${counts.get(word)}`); }
      return given.get(thing);
    },
    list(names, one) { return hide ? plural(names.length, one) : names.slice(0, 5).map((n) => code(short(n))).join(', ') + (names.length > 5 ? ` and ${names.length - 5} more` : ''); },
  };
}

function label(part, names) {
  const n = part.items?.length;
  switch (part.kind) {
    case 'program': return 'its own prompt and tools';
    case 'instructions': return `instructions: ${names.of(part, 'instruction file', part.name)}`;
    case 'memory': return `memory: ${names.of(part, 'memory file', part.name)}`;
    case 'server': return `connected server ${names.of(part, 'server', part.name)}${part.tools ? `, ${plural(part.tools, 'tool')}` : ''}`;
    case 'plugin': return `tools of ${part.source === 'program' ? 'the built-in' : 'the'} plugin ${names.of(part, 'plugin', part.name)}, ${plural(part.tools, 'tool')}`;
    case 'agents': return `your own helper agents, ${n}`;
    case 'skills': return part.source === 'program' ? `list of ${plural(n, 'built-in skill')}` : part.source === 'own' ? `list of ${plural(n, 'skill')} of your own` : `list of ${plural(n, 'skill')} from ${part.source} ${names.of(part, part.source, part.name)}`;
    default: {
      const from = part.from?.length ? ` (${names.hide ? plural(part.from.length, 'program') : part.from.map(code).join(', ')})` : '';
      return `${{ start: 'text that hooks add at the start', message: 'text that hooks add to each message', either: 'text that hooks add at the start and to each message', last: 'text that plugins added to the last message' }[part.when]}${from}`;
    }
  }
}

const used = (part) => {
  if (part.kind === 'program') return 'always';
  if (part.items) return `${num(part.items.filter((i) => i.uses).length)} of ${num(part.items.length)}`;
  if (part.uses !== undefined) return part.uses ? plural(part.uses, 'time') : 'not in these logs';
  return 'not known';
};

// What to do about a large part, and what the person would lose.
function advise(part, source) {
  if (part.kind === 'program') return 'Comes with the program. Nothing to do.';
  if (/(^|[\\/])BOOTSTRAP\.md$/.test(part.name ?? '')) return 'Meant for the first talk only. Finish that talk, or delete the file. You lose: its questions about who the agent should be.';
  if (part.tokens < (part.kind === 'hooks' && part.when !== 'start' ? AGAIN : LARGE)) return null;
  const unused = part.items ? part.items.filter((i) => !i.uses) : [];
  const { program } = source;
  if (part.kind === 'instructions' || part.kind === 'memory') {
    if (part.tokens < LONG) return null;
    if (part.kind === 'memory') return 'Remove what is out of date. You lose: whatever you remove is no longer remembered.';
    if (program === 'Claude Code') return 'Move the parts that only some work needs into a skill, or into a rule with `paths:`. You lose: Claude no longer sees them until that work starts.';
    if (program === 'Codex') return 'Move the parts that only some work needs into a skill, or into an `AGENTS.md` in the folder they are about. You lose: Codex no longer sees them everywhere.';
    return 'Move the parts that only some work needs into a skill. You lose: the agent no longer sees them in every conversation.';
  }
  if (part.kind === 'hooks') {
    if (part.when === 'start') return 'If you don\'t need it, switch the hook off in the program it belongs to. You lose: that text, and whatever else the hook does.';
    if (part.when === 'last') return 'Such text can come with every message. If you don\'t need it, switch it off in the plugin it belongs to. You lose: that text.';
    return 'It comes again with every message and stays in the conversation. If you don\'t need it, switch it off in the program it belongs to. You lose: that reminder.';
  }
  const nothing = part.items ? unused.length === 0 : part.uses > 0;
  if (nothing) return 'In use. Nothing to do.';
  if (!source.enough) return 'Too early to say, the logs are too short.';
  if (part.kind === 'server') {
    if (program === 'Claude Code') return `Disconnect it with \`/mcp\`. You lose: its ${part.tools ? plural(part.tools, 'tool') : 'tools'}, until you connect it again.`;
    return `Take it out of ${program === 'Codex' ? '`config.toml`' : 'OpenClaw\'s settings'}. You lose: its tools, until you put it back.`;
  }
  if (part.kind === 'plugin') return 'Switch it off with `openclaw plugins disable`. You lose: everything the plugin does, until you enable it again.';
  if (part.kind === 'agents') return 'Move the unused ones out of the `agents` folder. You lose: Claude can\'t hand work to them any more.';
  if (part.source === 'plugin' && part.name === 'gsk') return `Switch off the ones you don't need with \`gskills skills off NAME\`.${source.resolverFits ? ' Or run its installer with `--resolver-only`: then no list is sent, and a fitting skill is suggested per message.' : ''} You lose: your agent doesn't find that skill by itself any more, until \`gskills skills on NAME\`.`;
  if (part.source === 'plugin') return unused.length === part.items.length ? 'Disable the plugin with `/plugin`. You lose: everything it adds, also hooks and servers, until you enable it again.' : 'A plugin goes on or off as a whole (`/plugin`), so you would also lose the ones you use. Keep it, unless you can do without those.';
  if (part.source === 'program' && program === 'Claude Code') return 'Comes with the program. In `/skills` you can set single ones to name-only. You lose: Claude thinks of them less often by itself.';
  if (program === 'Claude Code') return 'Set the unused ones to name-only in `/skills`. You lose: Claude thinks of them less often by itself. `/name` keeps working.';
  if (program === 'Codex') return 'Switch the unused ones off with `[[skills.config]]` and `enabled = false` in `config.toml`. You lose: Codex doesn\'t use them, until you set it back.';
  return 'Set `skills.entries.NAME.enabled` to `false` for the unused ones. You lose: the agent doesn\'t find them, until you set it back.';
}

// Everything that stands out about a part, apart from its size.
function findings(part, source, names) {
  const out = [];
  const items = part.items ?? [];
  const unused = items.filter((i) => !i.uses).sort((a, b) => b.tokens - a.tokens);
  if (unused.length && source.enough && part.tokens >= LARGE && part.source !== 'program') out.push(`Not used in these logs: ${about(sum(unused, (i) => i.tokens))} tokens${names.hide ? '' : `, the largest ${names.list(unused.slice(0, 3).map((i) => i.name), 'skill')}`}.`);
  const dropped = items.filter((i) => i.dropped);
  if (dropped.length && part.source !== 'program') out.push(`The skill list is full, so ${source.program} left out the description of ${names.list(dropped.map((i) => i.name), 'skill')}. The agent can hardly tell when to use ${dropped.length === 1 ? 'it' : 'them'}.`);
  const cut = items.filter((i) => i.cut);
  if (cut.length) out.push(`The description is cut off in ${names.list(cut.map((i) => i.name), 'skill')}. Put what matters first, or shorten it.`);
  if (part.cutTo) out.push(`Too long: only ${num(part.cutTo[0])} of its ${num(part.cutTo[1])} characters are sent.`);
  if (part.absent) out.push('The file is not there. OpenClaw sends a note that it is missing.');
  if (part.missing?.length) out.push(`Points at ${part.missing.length === 1 ? 'something that isn\'t' : 'things that aren\'t'} there: ${names.list(part.missing, 'path')}.`);
  if (part.named?.length) out.push(`Names ${names.list(part.named, 'file')}, not there now. That is fine if the agent is to make ${part.named.length === 1 ? 'it' : 'them'}.`);
  for (const r of source.repeated.filter((x) => x.part === part)) out.push(`Repeats ${about(r.tokens)} tokens that are also in the ${label(r.other, names)}.`);
  const same = [...Map.groupBy(items.filter((i) => i.description?.length > 40), (i) => i.description).values()].filter((g) => g.length > 1);
  for (const g of same) out.push(`${names.list(g.map((i) => i.name), 'skill')} have the same description.`);
  return out;
}

// Links to skills that are gone, and what to do about them. The command finds only links whose target is missing, on Linux and macOS alike.
function deadLinks(files, names) {
  const one = files.length === 1;
  const folders = [...new Set(files.map((f) => path.dirname(f)))];
  const text = `${plural(files.length, 'skill link')} in your folders ${one ? 'leads' : 'lead'} nowhere${names.hide ? '' : `: ${names.list(files)}`}. ${one ? 'It loads' : 'They load'} nothing and ${one ? 'costs' : 'cost'} nothing, but what ${one ? 'it' : 'they'} pointed at is gone. If you still want ${one ? 'that skill' : 'those skills'}, install ${one ? 'it' : 'them'} again.`;
  if (names.hide) return `${text} If not, delete the ${one ? 'link' : 'links'}.`;
  return `${text} If not, this deletes ${one ? 'it' : 'them'} and no other file: \`find -L ${folders.map((f) => names.shell(f)).join(' ')} -maxdepth 1 -type l -exec rm {} +\``;
}

export function audit(sources, { hide = false, home, now, days = 30 }) {
  return sources.map((source) => {
    const names = namer(hide, home);
    if (source.empty) return { program: source.program, empty: source.empty, rows: [] };
    const family = familyOf(source.program === 'Codex' ? source.model ?? 'gpt' : source.model);
    source.days = Math.max(1, Math.ceil((now - source.history.first) / DAY));
    source.enough = source.history.sessions >= 10 && source.days >= Math.min(7, days);
    source.repeated = repeated(source.texts).map((r) => ({ ...r, tokens: tokensOf(r.chars, 'text', family) })).filter((r) => r.tokens >= REPEATED);
    const counted = sum(source.parts, (p) => p.tokens);
    const rows = [...source.parts].sort((a, b) => b.tokens - a.tokens).map((part) => {
      const found = findings(part, source, names);
      return { kind: part.kind, added: part.kind !== 'program' && part.source !== 'program', what: cap(label(part, names)), tokens: part.tokens, used: used(part), findings: found, advice: advise(part, source),
        items: (part.items ?? []).slice().sort((a, b) => b.tokens - a.tokens).map((i) => ({ name: names.of(i, part.kind === 'agents' ? 'helper agent' : part.source === 'program' ? 'built-in skill' : part.source === 'own' ? 'own skill' : 'skill', i.name), tokens: i.tokens, uses: i.uses })) };
    });
    const problems = source.problems.map((p) => (p.type === 'links' ? deadLinks(p.files, names) : `A hook names ${p.files.length === 1 ? 'a file that isn\'t' : 'files that aren\'t'} there: ${names.list(p.files, 'file')}.`));
    return { program: source.program, version: source.version ?? null, model: hide ? { claude: 'a Claude model', openai: 'an OpenAI model', other: 'another model' }[family] : source.model ?? null, measured_at: new Date(source.at).toISOString(), sizes_at: source.sizesAt && source.reported && Math.abs(source.sizesAt - source.at) > DAY ? new Date(source.sizesAt).toISOString() : null, folder: hide ? null : source.cwd,
      reported: source.reported || null, counted, explained_percent: source.reported ? Math.round(counted / source.reported * 100) : null, tools_logged: source.toolsLogged ?? null, rough: family === 'other', rows, problems, sessions: source.history.sessions, days: source.days, enough: source.enough, other_agents: source.others ?? 0 };
  });
}

const added = (r) => r.rows.filter((x) => x.added);

const mostly = (r) => r.reported && r.counted >= r.reported * MOST;

function headline(r) {
  const mine = added(r);
  const top = mine[0];
  const share = Math.round(sum(mine, (x) => x.tokens) / Math.max(1, r.counted) * 100);
  const first = mostly(r) ? `${r.program} reads ${num(r.reported)} tokens before your first message, on every request.`
    : r.reported ? `${r.program}: ${about(r.counted)} tokens of what it reads before your first message are explained here, ${r.explained_percent}% of what it reported. The rest is not known.`
      : `What ${r.program} reads in all before your first message is not known. The parts found here are ${about(r.counted)} tokens.`;
  if (!top) return `${first} All of ${mostly(r) ? 'it' : 'the part found'} comes with the program.`;
  return `${first} About ${share}% of ${mostly(r) ? 'that' : 'the part found'} was added to it. The largest added part: ${top.what[0].toLowerCase()}${top.what.slice(1)}, ${about(top.tokens)} tokens${/ of /.test(top.used) ? `, ${top.used} used in the logs we have` : ''}.`;
}

const minute = (iso) => iso.slice(0, 16).replace('T', ' ');

// Where the figures come from, and why the parts and the total can differ.
function origin(r) {
  const gap = r.reported ? (r.counted - r.reported) / r.reported : 0;
  const where = `${r.folder ? ` in ${code(r.folder)}` : ''}${r.model ? ` with ${clean(r.model)}` : ''}`;
  const out = [`${r.program}${r.version ? ` ${clean(r.version)}` : ''}: measured on the ${r.reported ? 'first request of a session' : 'latest request it kept a report of,'} from ${minute(r.measured_at)} UTC${where}.`];
  if (r.reported) out.push(`The program reported ${num(r.reported)} tokens; the parts here add up to ${about(r.counted)}${Math.abs(gap) > 0.1 ? `, ${Math.round(Math.abs(gap) * 100)}% ${gap > 0 ? 'more' : 'less'}. So part of it is not explained here, and the figures per part are only a rough guide` : ''}.`);
  else out.push('The total is not known: no log of this period goes back to the first request of a conversation. It may have been shortened or cleared since. A new conversation gives one.');
  if (r.sizes_at) out.push(`The sizes of the parts are from ${minute(r.sizes_at)} UTC, the latest request of the same conversation.`);
  if (gap < -0.1 && r.tools_logged === false) out.push(`This version of ${r.program} doesn't write its tools into its log, so they are missing here. For the full picture, update it, start a new session and measure again.`);
  if (r.other_agents) out.push(`${plural(r.other_agents, 'other agent')} not shown: choose one with --agent.`);
  return out.join(' ');
}

const nothingFound = (r) => !r.problems.length && added(r).every((x) => !x.findings.length && (!x.advice || /Nothing to do|Too early/.test(x.advice)));

function render(results, { days, all, absent }) {
  const out = [];
  const shown = results.filter((r) => !r.empty);
  if (!shown.length) out.push('**No first request of an agent was found to measure.**', '');
  for (const r of shown) out.push(`**${headline(r)}**`, '');
  for (const r of shown.filter(nothingFound)) out.push(`Nothing stands out in ${mostly(r) ? r.program : `the part of ${r.program} found here`}. Checked: size, use, repeated text, cut or missing descriptions, and pointers to files that aren't there.`, '');
  if (shown.length) {
    out.push(`| What is sent | Tokens, every request | Used in the last ${days} days | What stands out, and what to do |`, '|---|---|---|---|');
    for (const r of shown) {
      const small = [];
      for (const x of r.rows) {
        if (!all && !x.findings.length && x.kind !== 'program' && x.tokens < Math.max(LARGE / 2, r.counted * 0.01)) { small.push(x); continue; }
        out.push(`| ${r.program}: ${x.what} | ${about(x.tokens)} | ${x.used} | ${[...x.findings, x.advice].filter(Boolean).join(' ') || 'Small. Nothing to do.'} |`);
        if (all) for (const i of x.items) out.push(`| ${r.program}: · ${i.name} | ${about(i.tokens)} | ${i.uses ? plural(i.uses, 'time') : 'not in these logs'} | |`);
      }
      if (small.length) out.push(`| ${r.program}: ${plural(small.length, 'smaller part')} | ${about(sum(small, (x) => x.tokens))} | see \`--all\` | Nothing stands out. |`);
    }
    out.push('');
  }
  for (const r of shown) {
    out.push(`- ${origin(r)}`);
    out.push(`- ${r.program}: use was looked up in ${plural(r.sessions, 'session')} from the last ${plural(Math.min(r.days, days), 'day')}. "Not in these logs" doesn't mean useless.${r.enough ? '' : ' That is too little to call something unused.'}`);
    for (const p of r.problems) out.push(`- ${r.program}: ${p}`);
  }
  if (shown.length) {
    out.push('- Tokens with ~ are estimates: the characters in the log, divided by a measured number of characters per token. A total without ~ was reported by the program.');
    if (shown.some((r) => r.rough)) out.push('- For this model that number wasn\'t measured, so its figures are rough.');
    out.push('- Not known: whether an instruction, a memory or a hook text helped. No log says so.');
  }
  for (const r of results.filter((x) => x.empty)) out.push(`- ${r.program}: not measured, ${r.empty}.`);
  if (absent.length) out.push(`- Not found on this machine: ${absent.join(', ')}. Not measured, which isn't the same as 0.`);
  return out.join('\n');
}

export async function main(argv, { now = Date.now(), print = console.log } = {}) {
  const text = { type: 'string' };
  const flag = { type: 'boolean' };
  const { values: o } = parseArgs({ args: argv, options: { days: { type: 'string', default: '30' }, program: text, folder: text, agent: text, 'claude-dir': text, 'codex-dir': text, 'openclaw-dir': text, all: flag, 'no-names': flag, json: flag, help: { type: 'boolean', short: 'h' } } });
  if (o.help) { print(HELP); return 0; }
  const days = Number(o.days);
  if (!(days > 0)) throw new Error('--days needs a number above 0');
  if (o.program && !['claude-code', 'codex', 'openclaw'].includes(o.program)) throw new Error('--program is claude-code, codex or openclaw');
  const home = process.env.HOME || os.homedir();
  const common = { home, folder: path.resolve(o.folder ?? process.cwd()), pinned: Boolean(o.folder), agent: o.agent, since: now - days * DAY, now };
  const programs = [
    ['claude-code', 'Claude Code', o['claude-dir'] ?? (process.env.CLAUDE_CONFIG_DIR || path.join(home, '.claude')), readClaudeCode],
    ['codex', 'Codex', o['codex-dir'] ?? (process.env.CODEX_HOME || path.join(home, '.codex')), readCodex],
    ['openclaw', 'OpenClaw', o['openclaw-dir'] ?? (process.env.OPENCLAW_STATE_DIR || path.join(home, '.openclaw')), readOpenClaw],
  ];
  const sources = [];
  const absent = [];
  for (const [key, name, dir, read] of programs) {
    if (o.program && o.program !== key) continue;
    let found;
    // One program's log that can't be read must not hide the others.
    try { found = await read({ ...common, dir }); } catch (error) { found = { program: name, empty: o['no-names'] ? 'its logs could not be read' : `its logs could not be read (${clean(error.message)})` }; }
    if (found) sources.push(found); else absent.push(name);
  }
  const results = audit(sources, { hide: o['no-names'], home, now, days });
  if (o.json) print(JSON.stringify({ days, programs: results.map((r) => (r.empty ? { program: r.program, not_measured: r.empty } : { headline: headline(r), ...r })), not_found: absent }, null, 2));
  else print(render(results, { days, all: o.all, absent }));
  return 0;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((exit) => { process.exitCode = exit; }, (error) => { console.error(`context-usage: ${error.message}`); process.exitCode = 2; });
}
