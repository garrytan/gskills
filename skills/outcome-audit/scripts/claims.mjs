// Finds the sentences that call something done, the things they name, and what the log shows for them.

const DONE = /\b(?:done|finished|completed?|fixe[sd]|resolved|merged|pushed|committed|created|added|wrote|written|rewritten|rewrote|made|ran|updated|changed|removed|deleted|deployed|released|published|shipped|sent|posted|emailed|notified|replied|scheduled|booked|installed|upgraded|configured|enabled|disabled|pass(?:e[sd])?|green|works?|working|live|online|verified|tested|confirmed|checked|saved|backed up|uploaded|downloaded|renamed|moved|migrated|closed|reverted|restored|opened|started|succeed(?:s|ed)|successful(?:ly)?|built|implemented|set up|in place|ready|all good|no (?:errors|failures|red)|0 (?:errors|failed|failures|blocking)|up to date|nothing red|(?:process|convert|import|export|load|sync(?:hroniz)?|generat|copi|replac|appli|clean|refactor|translat|transferr|register|reset|clear|handl|cover|reboot|restart|archiv|merg|rotat|connect|link|index|format|summariz|extract)ed)\b/gi;
// A line an agent ticks off, or one that opens with what was done or counts it, is a claim whatever the verb.
const TICKED = /^\W*(?:✅|✔|✓|☑|\[x\]\s)|^(?!Based|Need|Unlimited|Limited|Related|Detailed|Required|Recommended|Suggested|Proposed|Planned|Expected|Used\b)[A-Z][a-z]+ed\b|\b\d[\d,.]*\s+(?:\w+\s+){1,2}(?:(?:was|were|are|is)\s+)?[a-z]+ed\b/iu;
const NOT = /(?:\b(?:not|never|cannot|can't|nothing|nobody|unable|failed to|without|un|to be|will|would|should|could|may|might|must|going to|let me|let's|i'll|we'll|need(?:s)? to|want(?:s)? to|plan(?:s)? to|ready to|next|once|if|when|before|until|unless|whether|please|you can)|n't|n’t)\s+(?:[\w'’-]+\s+){0,2}$|\bto\s+$/i;

// Values that must never be printed, and long quoted text, which can be somebody's message.
const KEYS = [
  /-{5}BEGIN [A-Z ]*PRIVATE\sKEY[\s\S]*?(?:-{5}END [A-Z ]*-{5}|$)/g,
  /\b(?:g(?:h[pousr]|ithub_pat)_|glpat-|sk-|[prs]k_live_|xox[a-z]-|A[KS]IA|AIza|ya29[.]|hf_|npm_|eyJ)[\w.-]{8,}/g,
  /\b(?:bearer|basic)\s+[\w.~+/=-]{8,}/gi,
  /((?:pass(?:word|wd|phrase)?|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|authorization|cookie)["']?\s*(?:[:=]|\bis\b)\s*)["']?[^\s"',;|)]{4,}/gi,
  /(:\/\/)[^\s/@]+@/g,
  /([?&][\w.-]*(?:key|token|sig|signature|secret|auth|code)[\w.-]*=)[^&\s)]+/gi,
];
export const clean = (text) => KEYS.reduce((t, re) => t.replace(re, (m, before) => (typeof before === 'string' ? `${before}[hidden]` : '[hidden]')), text);
export const short = (text, max = 220) => { const t = text.replace(/\s+/g, ' ').trim(); return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t; };
const unquote = (text) => text.replace(/(["“])(?:(?!["”\n]).){40,}(["”])/g, '$1…$2');
export const plain = (text, max) => short(unquote(clean(text)), max);

function pieces(text) {
  const out = [];
  let heading = '';
  let fenced = false;
  const lines = text.split('\n');
  for (const [i, raw] of lines.entries()) {
    if (/^\s*(```|~~~)/.test(raw)) { fenced = !fenced; continue; }
    const line = raw.trim();
    if (fenced || !line || /^[|:\s-]+$/.test(line) || (line.startsWith('|') && /^\s*\|[|:\s-]+$/.test(lines[i + 1] ?? ''))) continue;
    if (/^#{1,6}\s/.test(line)) { heading = line.replace(/^#+\s*/, ''); if (DONE.test(line)) out.push(heading); DONE.lastIndex = 0; continue; }
    if (/^(?:not (?:tested|checked|done)|open|left out|to do|todo|next|needs|lessons?|cost|undo)\b/i.test(heading)) continue;
    if (line.startsWith('|')) { out.push(line.replace(/^\||\|$/g, '').split('|').map((c) => c.trim()).filter(Boolean).join(' · ')); continue; }
    // A full stop inside `code`, a number or a file name does not end a sentence.
    out.push(...line.replace(/^(?:[-*+>]|\d+[.)])\s+/, '').split(/(?<=[.!;](?:\*\*|["”)])?)\s+(?=[A-Z0-9`*"“(@])/));
  }
  return out;
}

const claimsDone = (sentence) => {
  if (/^[\W_]*(?:all )?(?:done|finished|completed?|status|summary)?[\W_]*$/i.test(sentence)) return false;
  if (/\?\s*\**$/.test(sentence) || /^(?:\**)(?:not (?:tested|checked|done|covered)|undo|to undo|needs?|next|lesson)\b/i.test(sentence)) return false;
  const words = [...sentence.matchAll(DONE)];
  return words.length ? words.some((m) => !NOT.test(sentence.slice(0, m.index))) : TICKED.test(sentence.replace(/^\*+/, '')) && !/\b(?:not|never|no)\b|n't\b/i.test(sentence);
};

// The things a sentence names that can be looked at.
export function thingsIn(sentence, { repos }) {
  const found = new Map();
  const put = (type, value, more = {}) => { const key = `${type} ${more.repo ?? ''} ${value}`; if (!found.has(key)) found.set(key, { type, value, ...more }); };
  let rest = sentence.replace(/https?:\/\/[^\s<>()\]`"'|*]+/g, (raw) => {
    const url = raw.replace(/[.,;:!]+$/, '');
    const m = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)(?:\/(pull|issues|commit|releases\/tag|actions\/runs)\/([\w.-]+))?/.exec(url);
    if (m?.[2]) put({ pull: 'pull', issues: 'pull', commit: 'commit', 'releases/tag': 'release', 'actions/runs': 'run' }[m[2]], m[3], { repo: m[1] }); else put('page', url);
    return ' ';
  });
  const named = (name) => repos.find((r) => r.toLowerCase() === name.toLowerCase() || r.split('/')[1].toLowerCase() === name.toLowerCase());
  let last = null;
  rest = rest.replace(/((?:[\w.-]+\/)?[\w.-]+)?#(\d{1,6})\b/g, (all, name, number) => {
    const repo = name ? named(name) ?? (name.includes('/') ? name : null) : last ?? repos[0];
    if (!repo && name) return all;
    last = repo ?? last;
    put('pull', number, { repo });
    return ' ';
  });
  const repo = last ?? repos.find((r) => sentence.includes(r)) ?? repos[0];
  rest = rest.replace(/(@[\w.-]+\/[\w.-]+|\b[a-z][\w.-]*)@(\d+\.\d+\.\d+[\w.-]*)/g, (_, name, version) => { put('package', name, { version }); return ' '; });
  for (const [, id] of rest.matchAll(/\brun\s+`?(\d{9,12})\b/gi)) put('run', id, { repo });
  for (const [sha] of rest.matchAll(/\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/g)) put('commit', sha, { repo });
  if (/\b(?:releas|publish|tag|ship|version|live|out)/i.test(rest)) for (const [tag] of rest.matchAll(/\bv\d+\.\d+(?:\.\d+)?(?:-[\w.]+)?\b/g)) put('release', tag, { repo });
  for (const [, file] of rest.matchAll(/(?:^|[\s`("'*])((?:~\/|\.{1,2}\/|\/)?(?:[\w@.-]+\/)*[\w@-][\w@.-]*\.(?:md|mdx|txt|json|jsonl|ya?ml|toml|csv|tsv|xlsx?|pdf|docx?|pptx?|html?|css|[cm]?[jt]sx?|py|rb|go|rs|java|sh|sql|png|jpe?g|gif|svg|webp|mp[34]|wav|zip|gz|tar|env|ini|conf|lock|log|plist|swift|kt|c|h|cpp))(?=$|[\s`)"'*,;:.!?])/gi)) put('file', file, { repo });
  for (const [, dir] of rest.matchAll(/`((?:~\/|\.{1,2}\/|\/)?[\w@.-]+(?:\/[\w@.-]+)+)\/?`/g)) if (!found.has(`file ${repo ?? ''} ${dir}`) && !repos.includes(dir) && !dir.startsWith('@') && !dir.startsWith('origin/')) put('file', dir, { repo });
  return [...found.values()];
}

const CHECKS = /\b(?:checks?|CI|green|tests?|suite|workflows?|build|pass(?:e[sd])?|evals?|0 blocking)\b/i;
const ABOUT_CHECKS = /\b(?:checks?|CI|workflows?|suite|shards?|all green|all tests)\b/i;
const HAS_CHECKS = ['commit', 'pull', 'release', 'run'];

export function claimsIn(text, context) {
  const claims = [];
  let last = null;
  for (const [i, sentence] of pieces(text).entries()) {
    const things = thingsIn(sentence, context);
    const own = things.filter((t) => HAS_CHECKS.includes(t.type));
    const checks = CHECKS.test(sentence);
    // "All checks on it passed": what "it" is stands in a sentence before.
    if (claimsDone(sentence)) claims.push({ said: plain(sentence.replace(/\*\*/g, '')), things: !own.length && last && i - last.i < 3 && ABOUT_CHECKS.test(sentence) ? [...things, { ...last.thing, before: true }] : things, checks });
    const checked = own.filter((t) => t.type !== 'release').at(-1);
    if (checked) last = { i, thing: checked };
  }
  return claims;
}

// Which commands in a log belong to which kind of claim.
const KINDS = [
  ['test', /\b(?:tests?|pass(?:e[sd])?|green|suite|lint|typecheck|build|built|works?|working|verified|checked|checks)\b/i, /\b(?:test|tests|jest|vitest|pytest|mocha|playwright|cypress|rspec|tsc|typecheck|lint|eslint|ruff|mypy|check|build|make|cargo|gradle|mvn)\b/i],
  ['commit', /\b(?:commit(?:ted)?|push(?:ed)?)\b/i, /\bgit\b[^|;&]*\b(?:commit|push)\b|\bship\b/],
  ['pull request', /\b(?:PR|pull request|merged?|opened)\b/i, /\bgh pr\b|\bgit\b[^|;&]*\bmerge\b/],
  ['release', /\b(?:released?|published?|deployed?|shipped|live)\b/i, /\b(?:publish|release|deploy|ship|vercel|netlify|fly|wrangler|kubectl|terraform|docker push|rsync|scp)\b/i],
  ['message', /\b(?:sent|emailed|posted|notified|replied|message)\b/i, /send|mail|message|slack|telegram|discord|notify|sms|post|curl/i],
  ['schedule', /\b(?:scheduled|cron|timer|every (?:day|morning|week|hour))\b/i, /cron|systemctl|schedule|timer/i],
  ['install', /\b(?:installed|upgraded)\b/i, /\b(?:install|add|upgrade|brew|apt|pip|uv)\b/i],
];
const PRIVATE = /send|mail|message|slack|telegram|discord|sms|whatsapp|post\b/i;
const EDITS = /^(?:edit|write|multiedit|notebookedit|apply_patch|patch)$/i;
const READS = /^(?:read|view|open|cat|grep|glob|ls|list)/i;
const words = (run) => `${run.name} ${run.command}`;
const AUDIT = /outcome-audit\.mjs\b/;
const base = (file) => file.split('/').at(-1);

export function evidence(claim, before) {
  const runs = before.filter((e) => e.kind === 'run');
  const files = claim.things.filter((t) => t.type === 'file').map((t) => base(t.value));
  const kinds = KINDS.filter(([, said]) => said.test(claim.said));
  const hits = new Set();
  for (const [, , ran] of kinds) { const run = runs.filter((r) => !EDITS.test(r.name) && ran.test(words(r))).at(-1); if (run) hits.add(run); }
  // What wrote a file says more than what read it afterwards.
  for (const f of files) { const on = runs.filter((r) => r.files.some((x) => base(x) === f) || r.command.includes(f)); const run = on.filter((r) => !READS.test(r.name)).at(-1) ?? on.at(-1); if (run) hits.add(run); }
  const chosen = [...hits].sort((a, b) => a.at - b.at);
  const lines = chosen.map(describeRun);
  const tested = chosen.filter((r) => KINDS[0][2].test(words(r)) && !EDITS.test(r.name)).at(-1);
  const later = tested && KINDS[0][1].test(claim.said) ? runs.filter((r) => EDITS.test(r.name) && r.at > tested.at).flatMap((r) => r.files.map(base)) : [];
  if (later.length) lines.push(`changed after that run: ${[...new Set(later)].slice(0, 4).join(', ')}`);
  return { lines, failed: chosen.some((r) => r.ok === false) };
}

export function describeRun(run) {
  const secret = PRIVATE.test(words(run));
  const what = secret ? `a message or web request with ${run.name}` : run.command ? `\`${short(clean(run.command).replace(/(["'])(?:(?!\1)[^\n])*\s(?:(?!\1)[^\n]){25,}\1/g, '$1…$1').replace(/<<-?\s*['"]?(\w+)[\s\S]*/, '<<…'), 140).replaceAll('`', "'")}\`` : `${run.name}${run.files.length ? ` ${run.files.map(base).join(', ')}` : ''}`;
  const how = run.ok === null ? 'no result in the log' : run.ok ? `ok${run.exit === 0 ? ' (exit 0)' : ''}` : `failed${run.exit ? ` (exit ${run.exit})` : ''}`;
  const out = secret || !run.command || run.ok === null ? [] : run.result.split('\n').filter((l) => l.trim() && !/^(?:exit code|process exited|wall time|output:)/i.test(l.trim()));
  const counts = KINDS[0][2].test(words(run)) ? out.filter((l) => /\d+\s*(?:pass|fail|skip|error|test|todo)|(?:pass|fail|skip|error)\w*:?\s*\d+|error|FAIL/i.test(l)).slice(-3) : [];
  const tail = plain((counts.length ? counts : out.slice(-1)).join(' / '), 160);
  return `${stamp(run.at, 19)} ${what}: ${how}${tail ? `, "${tail}"` : ''}`;
}

export const stamp = (time, length = 16) => (Number.isFinite(time) ? new Date(time).toISOString().slice(0, length).replace('T', ' ') : 'time unknown');

// An earlier answer of this skill repeats the claims it judged. A turn that only audited has none of its own.
function ownWords(turn, text) {
  const runs = turn.filter((e) => e.kind === 'run');
  const first = runs.findIndex((r) => AUDIT.test(r.command));
  if (first < 0) return text;
  if (runs.every((r, i) => !EDITS.test(r.name) && (i >= first || READS.test(r.name) || /^skill$/i.test(r.name)))) return '';
  const printed = new Set(runs.filter((r) => AUDIT.test(r.command)).flatMap((r) => r.result.split('\n').map((l) => l.trim())));
  return text.split('\n').filter((l) => !printed.has(l.trim())).join('\n');
}

// What the agent said at the end of each turn. A turn that is still running has no end yet.
export function claimsOfSession(session, context) {
  const claims = [];
  let turn = [];
  const close = () => {
    const last = turn.at(-1);
    if (last?.kind === 'say') {
      let from = turn.length - 1;
      while (from > 0 && turn[from - 1].kind === 'say') from -= 1;
      const said = ownWords(turn, turn.slice(from).map((e) => e.text).join('\n'));
      const before = session.events.slice(0, session.events.indexOf(turn[from]));
      for (const claim of claimsIn(said, context)) claims.push({ ...claim, at: last.at, program: session.program, folder: session.folder, log: evidence(claim, before) });
    }
    turn = [];
  };
  for (const e of session.events) { if (e.kind === 'ask') close(); else turn.push(e); }
  close();
  return claims;
}
