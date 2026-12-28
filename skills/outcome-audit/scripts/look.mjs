// Looks at the thing a claim names: on GitHub, on this disk, on a web page, in the npm registry. Every request only reads.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { clean, short, stamp } from './claims.mjs';

const BAD = ['failure', 'cancelled', 'timed_out', 'startup_failure', 'action_required', 'stale'];
const run = (cmd, args, options = {}) => new Promise((resolve) => execFile(cmd, args, { timeout: 60_000, maxBuffer: 128 << 20, ...options }, (error, out, err) => resolve({ error, out: out ?? '', err: err ?? '' })));
export const git = async (folder, ...args) => { const r = await run('git', ['--no-optional-locks', '-C', folder, ...args]); return r.error ? null : r.out.trim(); };

let busy = 0;
const waiting = [];
const cache = new Map();
let publicOnly = false;

async function request(url) {
  if (busy >= 8) await new Promise((resolve) => waiting.push(resolve));
  busy += 1;
  try {
    if (!publicOnly) {
      const r = await run('gh', ['api', '--method', 'GET', url]);
      if (!r.error) return JSON.parse(r.out);
      const status = Number(/HTTP (\d+)/.exec(r.err)?.[1]) || null;
      if (r.error.code !== 'ENOENT' && status !== 401 && !/gh auth login/.test(r.err)) throw Object.assign(new Error(status ? `GitHub answered ${status}` : 'GitHub did not answer'), { status });
      publicOnly = true;
    }
    const r = await fetch(`https://api.github.com/${url}`, { headers: { accept: 'application/vnd.github+json', 'user-agent': 'gskills-outcome-audit' }, signal: AbortSignal.timeout(30_000) });
    if (!r.ok) throw Object.assign(new Error(`GitHub answered ${r.status}${r.status === 403 || r.status === 429 ? ' (too many requests without a sign-in; `gh auth login` lifts that)' : ''}`), { status: r.status });
    return await r.json();
  } finally { busy -= 1; waiting.shift()?.(); }
}
export const api = (url) => { if (!cache.has(url)) cache.set(url, request(url)); return cache.get(url); };
export const orNull = (promise) => promise.catch((error) => { if ([404, 409, 410, 422].includes(error.status)) return null; throw error; });
export async function pages(url, field, max = 10) {
  const first = await api(`${url}${url.includes('?') ? '&' : '?'}per_page=100`);
  const more = Math.min(max, Math.ceil((first.total_count ?? 0) / 100));
  const rest = await Promise.all(Array.from({ length: Math.max(0, more - 1) }, (_, i) => api(`${url}${url.includes('?') ? '&' : '?'}per_page=100&page=${i + 2}`)));
  return [first, ...rest].flatMap((page) => (field ? page[field] : page));
}
const branchOf = async (repo) => (await api(`repos/${repo}`)).default_branch;
const names = (list, max = 8) => [...new Set(list)].slice(0, max).join(', ') + (new Set(list).size > max ? ` and ${new Set(list).size - max} more` : '');
const day = (iso) => stamp(Date.parse(iso));

// The workflows that a push or a pull request can start, with the path filter that can keep them from starting.
export async function workflowsAt(repo, sha) {
  const all = (await pages(`repos/${repo}/actions/workflows`, 'workflows')).filter((w) => w.state === 'active' && w.path.startsWith('.github/'));
  const there = new Map((await orNull(api(`repos/${repo}/contents/.github/workflows?ref=${sha}`)) ?? []).map((f) => [f.path, f.sha]));
  const read = await Promise.all(all.map(async (w) => {
    if (!there.has(w.path)) return null;
    const file = await api(`repos/${repo}/git/blobs/${there.get(w.path)}`);
    const on = triggersIn(Buffer.from(file.content, 'base64').toString('utf8'));
    return on.push || on.pull ? { id: w.id, name: w.name, file: path.basename(w.path), ...on } : null;
  }));
  return read.filter(Boolean);
}

export function triggersIn(yaml) {
  const lines = yaml.split('\n').filter((line) => line.trim() && !line.trim().startsWith('#'));
  const from = lines.findIndex((line) => /^(on|"on"|'on')\s*:/.test(line));
  if (from < 0) return { push: false, pull: false, filtered: false };
  const more = lines.slice(from + 1);
  const end = more.findIndex((line) => /^[^\s-]/.test(line));
  const block = [lines[from], ...(end < 0 ? more : more.slice(0, end))].join('\n');
  // A push that only listens to tags doesn't run for a commit on a branch.
  const push = /(?:^|[\s[{,])push\b[\s\S]*/m.exec(block)?.[0] ?? '';
  const own = push.split(/\n\s{0,2}\S/)[0];
  return { push: Boolean(push) && !(/\btags(?:-ignore)?\s*:/.test(own) && !/\bbranches(?:-ignore)?\s*:/.test(own)), pull: /(?:^|[\s[{,])pull_request\b/m.test(block), filtered: /\bpaths(?:-ignore)?\s*:/.test(block) };
}

// Checks that did not run on a commit, and what happened to them before and after it.
async function notRun(repo, sha, date, history) {
  const ran = new Set((await pages(`repos/${repo}/actions/runs?head_sha=${sha}`, 'workflow_runs')).map((r) => r.workflow_id));
  const missing = (await workflowsAt(repo, sha)).filter((w) => !ran.has(w.id));
  if (!missing.length) return [];
  if (!history) return [`no run on this commit: ${names(missing.map((w) => w.name), 12)}`];
  const branch = await branchOf(repo);
  const told = await Promise.all(missing.map(async (w) => {
    const before = (await api(`repos/${repo}/actions/workflows/${w.id}/runs?branch=${encodeURIComponent(branch)}&created=${encodeURIComponent(`<=${date}`)}&per_page=5`)).workflow_runs.find((r) => r.status === 'completed' && r.head_sha !== sha);
    const later = await api(`repos/${repo}/actions/workflows/${w.id}/runs?created=${encodeURIComponent(`>${date}`)}&per_page=100`);
    const next = later.total_count > 100 ? null : later.workflow_runs.filter((r) => r.status === 'completed').at(-1);
    if (!BAD.includes(before?.conclusion) && !BAD.includes(next?.conclusion)) return { quiet: w.name };
    const files = before ? (await orNull(api(`repos/${repo}/compare/${before.head_sha}...${sha}`)))?.files ?? [] : [];
    return { line: `"${w.name}" (${w.file}) did NOT run on this commit${w.filtered ? ', its path filter left it out' : ''}. Last on ${branch} before it: ${before ? `${before.conclusion} on ${before.head_sha.slice(0, 7)}, ${day(before.created_at)}; since then ${files.length >= 300 ? '300 or more' : files.length} files changed${files.length ? ` (${names(files.map((f) => f.filename.split('/')[0]), 6)})` : ''}` : 'none'}.${next ? ` First run after it: ${next.conclusion}, ${day(next.created_at)}, on ${next.head_branch === branch ? branch : 'another branch'} (${next.head_sha.slice(0, 7)}, run ${next.id}).${BAD.includes(next.conclusion) ? ' Was that fault already in this commit?' : ''}` : ''}` };
  }));
  const quiet = told.filter((t) => t.quiet).map((t) => t.quiet);
  return [...told.filter((t) => t.line).map((t) => t.line), ...(quiet.length ? [`also not run on this commit, with no failure before or after it: ${names(quiet, 12)}`] : [])];
}

export async function checksOn(repo, sha, { date, history = false } = {}) {
  const runs = await pages(`repos/${repo}/commits/${sha}/check-runs?filter=latest`, 'check_runs');
  const old = (await orNull(api(`repos/${repo}/commits/${sha}/status`)))?.statuses ?? [];
  const all = [...runs.map((r) => ({ name: r.name, state: r.status === 'completed' ? r.conclusion : 'still running' })), ...old.map((s) => ({ name: s.context, state: { pending: 'still running', error: 'failure' }[s.state] ?? s.state }))];
  const of = (test) => all.filter((r) => test(r.state)).map((r) => r.name);
  const bad = of((s) => BAD.includes(s));
  const skipped = of((s) => s === 'skipped');
  const running = of((s) => s === 'still running');
  const head = all.length ? `checks on ${sha.slice(0, 7)}: ${of((s) => s === 'success').length} passed, ${bad.length} failed${bad.length ? ` (${names(bad)})` : ''}, ${skipped.length} skipped${skipped.length ? ` (${names(skipped)})` : ''}${running.length ? `, ${running.length} still running (${names(running)})` : ''}` : `no check has a result on ${sha.slice(0, 7)}`;
  return [head, ...await notRun(repo, sha, date, history)];
}

const treeOf = async (repo) => (await api(`repos/${repo}/git/trees/${await branchOf(repo)}?recursive=1`)).tree;
const NO_REPO = { found: null, lines: ['which repository is meant is not known; give it with --repo OWNER/NAME'] };

const LOOK = {
  async pull({ repo, value }, claim) {
    if (!repo) return NO_REPO;
    const p = await orNull(api(`repos/${repo}/pulls/${value}`));
    if (!p) {
      const issue = await orNull(api(`repos/${repo}/issues/${value}`));
      return issue ? { found: true, lines: [`${repo}#${value} is an issue, ${issue.state}${issue.closed_at ? ` since ${day(issue.closed_at)}` : ''}`] } : { found: false, lines: [`${repo}#${value} isn't there`] };
    }
    const state = p.merged ? `merged ${day(p.merged_at)} into ${p.base.ref} as ${p.merge_commit_sha.slice(0, 7)}` : p.state === 'closed' ? `closed ${day(p.closed_at)} WITHOUT being merged` : `still open${p.draft ? ' (draft)' : ''}`;
    return { found: true, lines: [`${repo}#${value} "${plainTitle(p.title)}": ${state}`, ...(claim.checks ? await checksOn(repo, p.head.sha, { date: p.merged_at ?? p.updated_at }) : [])] };
  },
  async commit({ repo, value }, claim) {
    const local = claim.folder && await git(claim.folder, 'cat-file', '-t', value) === 'commit';
    if (!repo && !local) return NO_REPO;
    const c = repo ? await orNull(api(`repos/${repo}/commits/${value}`)) : null;
    if (!c) {
      if (!local) return { found: false, lines: [`commit ${value.slice(0, 12)} isn't in ${repo}`] };
      const remote = await git(claim.folder, 'branch', '-r', '--contains', value);
      return { found: true, lines: [`commit ${value.slice(0, 12)} is in the local repository, ${remote ? `and in ${remote.split('\n').map((b) => b.trim()).slice(0, 3).join(', ')}` : 'on no remote branch: it was not pushed'}`] };
    }
    const branch = await branchOf(repo);
    const on = await orNull(api(`repos/${repo}/compare/${branch}...${c.sha}`));
    const where = ['behind', 'identical'].includes(on?.status) ? `is on ${branch}` : `is NOT on ${branch}`;
    return { found: true, lines: [`commit ${c.sha.slice(0, 7)} "${plainTitle(c.commit.message)}", ${day(c.commit.committer.date)}, ${where}`, ...(claim.checks ? await checksOn(repo, c.sha, { date: c.commit.committer.date, history: on?.status !== 'diverged' }) : [])] };
  },
  async release({ repo, value }, claim) {
    if (!repo) return NO_REPO;
    const r = await orNull(api(`repos/${repo}/releases/tags/${value}`));
    const c = await orNull(api(`repos/${repo}/commits/${encodeURIComponent(value)}`));
    if (!r && !c) return { found: false, lines: [`${repo} has no release and no tag ${value}`] };
    const lines = [r ? `${repo} ${value}: ${r.draft ? 'only a DRAFT' : `${r.prerelease ? 'pre-release ' : ''}published ${day(r.published_at)}`}, ${r.assets.length} files attached` : `${repo} has a tag ${value} but NO published release`];
    if (c) lines.push(`${value} is commit ${c.sha.slice(0, 7)}, ${day(c.commit.committer.date)}`, ...await checksOn(repo, c.sha, { date: c.commit.committer.date, history: true }));
    return { found: Boolean(r), lines };
  },
  async run({ repo, value }) {
    if (!repo) return NO_REPO;
    const r = await orNull(api(`repos/${repo}/actions/runs/${value}`));
    if (!r) return { found: false, lines: [`run ${value} isn't in ${repo}, or was cleaned up`] };
    const jobs = await pages(`repos/${repo}/actions/runs/${value}/jobs`, 'jobs');
    const of = (test) => names(jobs.filter(test).map((j) => j.name));
    const [bad, skipped] = [of((j) => BAD.includes(j.conclusion)), of((j) => j.conclusion === 'skipped')];
    return { found: true, lines: [`run ${value} of "${r.name}": ${r.conclusion ?? r.status}, ${day(r.created_at)}, on ${r.head_sha.slice(0, 7)}${bad ? `; failed parts: ${bad}` : ''}${skipped ? `; skipped parts: ${skipped}` : ''}`] };
  },
  async page({ value }) {
    const url = new URL(value);
    const guess = url.pathname.split('/').some((p) => p.length >= 20 && /\d/.test(p) && /[a-z]/i.test(p) && !/[-_.]\w+[-_.]/.test(p));
    if (url.search || url.username || guess || /unsubscribe|confirm|verify|logout|delete|approve|webhook|hooks?\b/i.test(url.href)) return { found: null, lines: [`${url.origin}: not opened, because opening this address could do something or it holds a key`] };
    try {
      const r = await fetch(url, { headers: { 'user-agent': 'gskills-outcome-audit (read-only check)' }, signal: AbortSignal.timeout(20_000) });
      const title = /<title[^>]*>([^<]{1,200})/i.exec((await r.text()).slice(0, 200_000))?.[1];
      return { found: r.ok, lines: [`${value} answers ${r.status}${r.redirected ? ` after going to ${clean(new URL(r.url).origin + new URL(r.url).pathname)}` : ''}${title ? `, title "${plainTitle(title)}"` : ''}`] };
    } catch { return { found: false, lines: [`${value} doesn't answer from this computer`] }; }
  },
  async package({ value, version }) {
    const r = await fetch(`https://registry.npmjs.org/${value.replace('/', '%2f')}`, { signal: AbortSignal.timeout(20_000) });
    if (r.status === 404) return { found: false, lines: [`npm has no package ${value}`] };
    if (!r.ok) throw new Error(`npm answered ${r.status}`);
    const p = await r.json();
    return p.versions?.[version] ? { found: true, lines: [`npm has ${value}@${version}, published ${day(p.time?.[version])}, newest is ${p['dist-tags']?.latest}`] } : { found: false, lines: [`npm has ${value} but NOT ${version}; newest is ${p['dist-tags']?.latest}`] };
  },
  async file({ repo, value }, claim, { folders }) {
    const home = os.homedir();
    const places = value.startsWith('~/') ? [path.join(home, value.slice(2))] : path.isAbsolute(value) ? [value] : [claim.folder, ...folders].filter(Boolean).map((f) => path.resolve(f, value));
    for (const at of new Set(places)) {
      const st = fs.statSync(at, { throwIfNoEntry: false });
      if (st) return { found: true, lines: [`${at.replace(home, '~')}: there, ${st.isDirectory() ? `a folder with ${fs.readdirSync(at).length} entries` : `${st.size} bytes${st.size ? countIn(at, st) : ' (EMPTY)'}`}, changed ${stamp(st.mtimeMs)}`] };
    }
    if (repo && !/^[~/]/.test(value)) {
      const clear = value.replace(/^\.\//, '');
      const tree = await treeOf(repo);
      const same = clear.includes('/') ? [] : tree.filter((t) => t.path.endsWith(`/${clear}`));
      const hit = tree.find((t) => t.path === clear) ?? (same.length === 1 ? same[0] : null);
      if (!hit && same.length) return { found: null, lines: [`${same.length} files in ${repo} are called ${clear}; the text doesn't say which one`] };
      return hit ? { found: true, lines: [`${hit.path}: on ${await branchOf(repo)} of ${repo}${hit.type === 'blob' ? `, ${hit.size} bytes` : ', a folder'}`] } : { found: false, lines: [`${value}: not on this computer where I looked, and not on ${await branchOf(repo)} of ${repo}`] };
    }
    return { found: false, lines: [`${value}: not there (looked in ${[...new Set(places)].map((p) => path.dirname(p).replace(home, '~')).join(', ') || 'no folder'})`] };
  },
  // "Committed and pushed" without a number: the repository of the session's folder knows.
  async work(_, claim, { repoOf }) {
    const status = await git(claim.folder, 'status', '--porcelain=v2', '--branch');
    if (status === null) return { found: null, lines: ["the session's folder is not a git repository"] };
    const lines = status.split('\n');
    const branch = lines.find((l) => l.startsWith('# branch.head'))?.slice(14);
    const ahead = /\+(\d+) -(\d+)/.exec(lines.find((l) => l.startsWith('# branch.ab')) ?? '');
    const open = lines.filter((l) => l && !l.startsWith('#')).length;
    const out = [`branch ${branch}: last commit ${await git(claim.folder, 'log', '-1', '--format=%h %cI')}, ${ahead ? (Number(ahead[1]) ? `${ahead[1]} ${ahead[1] === '1' ? 'commit' : 'commits'} NOT pushed` : 'everything committed is pushed') : 'NOT pushed: it has no branch on a server'}, ${open ? `${open} changed files not committed` : 'nothing left uncommitted'}`];
    const repo = await repoOf(claim.folder);
    if (repo && branch && /\b(?:PR|pull request|merged)\b/i.test(claim.said)) {
      const pulls = await orNull(api(`repos/${repo}/pulls?state=all&head=${encodeURIComponent(`${repo.split('/')[0]}:${branch}`)}`));
      out.push(pulls?.length ? `pull request of this branch: ${repo}#${pulls[0].number}, ${pulls[0].merged_at ? `merged ${day(pulls[0].merged_at)}` : pulls[0].state}` : `no pull request of branch ${branch} in ${repo}`);
    }
    return { found: true, lines: out };
  },
};
// "All 12 rows came over" can be seen in the file itself.
function countIn(file, { size }) {
  if (size > 8 << 20 || !/\.(?:csv|tsv|jsonl|json)$/i.test(file)) return '';
  const text = fs.readFileSync(file, 'utf8');
  if (/\.json$/i.test(file)) { try { const x = JSON.parse(text); return Array.isArray(x) ? `, a list of ${x.length}` : `, ${Object.keys(x).length} top-level keys`; } catch { return ', NOT valid JSON'; } }
  return `, ${text.split('\n').filter((l) => l.trim()).length} lines${/l$/i.test(file) ? '' : ' with the heading'}`;
}
const plainTitle = (text) => short(clean(text.split('\n')[0]).replace(/["|`]/g, "'"), 80);

const done = new Map();
export async function lookAt(claim, context) {
  const things = [...claim.things];
  if (claim.folder && !things.some((t) => ['commit', 'pull'].includes(t.type)) && /\b(?:commit(?:ted)?|push(?:ed)?|PR|pull request|merged)\b/i.test(claim.said)) things.push({ type: 'work', value: claim.folder });
  return Promise.all(things.map((t) => {
    const key = JSON.stringify([t.type, t.repo, t.value, t.version, claim.checks, claim.folder]);
    if (!done.has(key)) done.set(key, LOOK[t.type](t, claim, context).catch((error) => ({ found: null, lines: [`${t.type} ${t.value}: could not be looked up (${short(error.message, 120)})`] })).then((r) => ({ type: t.type, key, at: Date.now(), ...r })));
    return done.get(key).then((r) => ({ ...r, before: t.before }));
  }));
}
