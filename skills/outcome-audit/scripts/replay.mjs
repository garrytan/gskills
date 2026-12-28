// Puts what happened in order of time, to find the first step where the result and what was said about it came apart.
import { describeRun, plain, short, stamp } from './claims.mjs';
import { api, orNull, pages, workflowsAt } from './look.mjs';

const HOUR = 3_600_000;
const BAD = ['failure', 'timed_out', 'startup_failure', 'cancelled'];

// The log of one session, as the agent saw it. Steps that went well are counted, not listed.
export function replaySession(session, claims) {
  const rows = [];
  let fine = 0;
  const flush = () => { if (fine) rows.push(`   ${fine} ${fine === 1 ? 'step' : 'steps'} without an error`); fine = 0; };
  const last = [...new Set(claims.flatMap((c) => c.log.lines))];
  for (const e of session.events) {
    if (e.kind === 'ask') { flush(); rows.push(`${stamp(e.at, 19)} the person wrote`); } else if (e.kind === 'run') {
      const line = describeRun(e);
      if (e.ok === false || e.ok === null || last.includes(line)) { flush(); rows.push(line); } else fine += 1;
    }
    // What the agent wrote between two steps often names the odd result that it then passed over.
    if (e.kind === 'say' && !claims.some((c) => c.at === e.at)) { flush(); rows.push(`${stamp(e.at, 19)} wrote on the way: ${plain(e.text, 240)}`); }
    for (const c of claims.filter((c) => e.kind === 'say' && c.at === e.at && !c.shown)) { flush(); c.shown = true; rows.push(`${stamp(c.at, 19)} SAID (claim ${c.number}): ${c.said}`); }
  }
  flush();
  return rows;
}

const FACTS = ['pull', 'commit', 'release'];
async function timeOf(thing) {
  const { type, repo, value } = thing;
  if (type === 'pull') return Date.parse((await orNull(api(`repos/${repo}/pulls/${value}`)))?.merged_at);
  if (type === 'commit') return Date.parse((await orNull(api(`repos/${repo}/commits/${value}`)))?.commit.committer.date);
  return Date.parse((await orNull(api(`repos/${repo}/releases/tags/${value}`)))?.published_at);
}

// The public history of a repository around the things a text names: what landed, which checks ran on it, which did not.
export async function replayRepo(repo, claims, { from, to }) {
  const times = (await Promise.all(claims.flatMap((c) => c.things).filter((t) => FACTS.includes(t.type) && t.repo === repo).map(timeOf))).filter(Number.isFinite);
  if (!from && !times.length) return [`Nothing in the text could be placed in the history of ${repo}. Give a period with --from and --to.`];
  const begin = from ?? Math.min(...times) - 24 * HOUR;
  const end = Math.min(to ?? Math.max(...times) + 24 * HOUR, Date.now());
  const iso = (t) => new Date(t).toISOString().slice(0, 19) + 'Z';
  const branch = (await api(`repos/${repo}`)).default_branch;
  const listed = (await api(`repos/${repo}/commits?sha=${branch}&since=${iso(begin)}&until=${iso(end)}&per_page=100`)).slice(0, 25).reverse();
  const runs = (await pages(`repos/${repo}/actions/runs?created=${iso(begin)}..${iso(end)}`, 'workflow_runs')).filter((r) => r.status === 'completed').sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
  const releases = (await api(`repos/${repo}/releases?per_page=50`)).filter((r) => Date.parse(r.published_at) >= begin && Date.parse(r.published_at) <= end);
  const rows = [];
  const add = (time, text) => rows.push({ time, text });
  const onMain = (sha) => listed.some((c) => c.sha === sha);
  // Checks that fail somewhere in the period. The others are only counted.
  const failing = new Set(runs.filter((r) => BAD.includes(r.conclusion) && r.conclusion !== 'cancelled').map((r) => r.workflow_id));
  for (const c of listed) {
    const at = Date.parse(c.commit.committer.date);
    const own = runs.filter((r) => r.head_sha === c.sha);
    const ran = new Set(own.map((r) => r.workflow_id));
    const missing = (await workflowsAt(repo, c.sha)).filter((w) => !ran.has(w.id));
    const named = missing.filter((w) => failing.has(w.id));
    const files = ((await api(`repos/${repo}/commits/${c.sha}`)).files ?? []).map((f) => f.filename.split('/')[0]);
    const bad = own.filter((r) => BAD.includes(r.conclusion)).map((r) => r.name);
    add(at, `${c.sha.slice(0, 7)} landed on ${branch}: "${plain(c.commit.message.split('\n')[0], 90)}" (${files.length} files in ${[...new Set(files)].slice(0, 6).join(', ')}). ${ran.size} workflows ran${bad.length ? `, FAILED: ${[...new Set(bad)].join(', ')}` : ', none failed'}. ${missing.length ? `${missing.length} did not run${named.length ? `, among them ${named.map((w) => `"${w.name}"${w.filtered ? ' (its path filter left it out)' : ''}`).join(', ')}, which fails elsewhere in this period` : ''}` : 'None was left out'}`);
  }
  for (const r of releases) add(Date.parse(r.published_at), `RELEASE ${r.tag_name} published`);
  // A check that stayed away from a commit and then fails on the next change is the usual sign of a fault that came in unseen.
  const seen = new Set();
  for (const r of runs.filter((r) => !onMain(r.head_sha) && failing.has(r.workflow_id) && BAD.includes(r.conclusion))) {
    const without = listed.filter((c) => Date.parse(c.commit.committer.date) < Date.parse(r.created_at) && !runs.some((x) => x.head_sha === c.sha && x.workflow_id === r.workflow_id));
    if (seen.has(r.workflow_id) || !without.length) continue;
    seen.add(r.workflow_id);
    const good = (await api(`repos/${repo}/actions/workflows/${r.workflow_id}/runs?branch=${encodeURIComponent(branch)}&status=success&created=${encodeURIComponent(`<${r.created_at}`)}&per_page=1`)).workflow_runs[0];
    add(Date.parse(r.created_at), `"${r.name}" ${r.conclusion} on another branch (${r.head_sha.slice(0, 7)}, run ${r.id}). Before that it had not run on ${without.length} of the commits above, the newest ${without.at(-1).sha.slice(0, 7)}. Its last success on ${branch}: ${good ? `${good.head_sha.slice(0, 7)}, ${stamp(Date.parse(good.created_at))}` : 'none'}. The fault may have come in with any commit since then`);
  }
  return [`${repo}, ${stamp(begin)} to ${stamp(end)}`, ...rows.sort((a, b) => a.time - b.time).map((r) => `${stamp(r.time)} ${short(r.text, 700)}`)];
}
