#!/usr/bin/env node
// One ranking, published only when every gate passes, plus a readable results page per team.
// Every score row is checked again against the packets on disk; a row bound to bytes that changed counts for nothing.
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadRoster } from "../../../lib/models.mjs";
import { AXES, InputError, findLeaks, readJson, readJsonl, rosterTerms, sha256, teamText, validateEligibility, validateEvent, validateSubmissions, writeJson } from "./common.mjs";
import { checkRepoUrl } from "./evidence.mjs";
import { configSha, findSplits, freshRows, judgesFor, readPacket } from "./judge.mjs";

export const GATES = ["two_labs", "eligibility_decided", "evidence_ok", "commit_matches", "blinded", "flags_cleared", "fully_scored", "splits_settled"];

export function rank({ event, submissions, eligibility, out, rows, roster, env = process.env }) {
  const ev = validateEvent(event);
  validateSubmissions(submissions);
  const elig = validateEligibility(eligibility, submissions);
  const gates = Object.fromEntries(GATES.map((g) => [g, []]));
  const j = judgesFor(ev, roster || loadRoster({ env }));
  if (j.error) gates.two_labs.push(j.error);
  const terms = rosterTerms(submissions);
  const packets = new Map();
  const included = [];
  const notRanked = [];
  for (const s of submissions) {
    const e = elig.get(s.team_id);
    if (!e || e.decision === "pending") { gates.eligibility_decided.push(s.team_id + ": " + (e ? "decision is pending" : "no row in the eligibility list")); continue; }
    if (e.decision === "ineligible") { notRanked.push(s.team_id); continue; }
    included.push(s);
    const badUrl = /^[a-z][a-z0-9+.-]*:/i.test(s.repo_url) && checkRepoUrl(s.repo_url);
    if (badUrl) gates.evidence_ok.push(s.team_id + ": the repository URL is refused (" + badUrl + "), so it is never published");
    const orgFile = join(out, s.team_id, "evidence.json");
    if (!existsSync(orgFile)) { gates.evidence_ok.push(s.team_id + ": no evidence; run evidence.mjs"); continue; }
    const org = readJson(orgFile);
    if (!badUrl && org.repo_url !== s.repo_url) gates.evidence_ok.push(s.team_id + ": the repository URL is not the one evidence.mjs checked and collected; collect again");
    const p = readPacket(out, s.team_id);
    if (org.status !== "ok") gates.evidence_ok.push(s.team_id + ": repository " + org.status + (org.error ? " (" + org.error + ")" : ""));
    if (p.error) { gates.evidence_ok.push(s.team_id + ": " + p.error); continue; }
    if (p.sha256 !== org.judge_sha256) gates.evidence_ok.push(s.team_id + ": the judge packet changed after collection; collect again");
    if (org.commit !== e.accepted_sha) gates.commit_matches.push(s.team_id + ": evidence is from " + org.commit + " but the accepted commit is " + e.accepted_sha);
    const leaks = findLeaks(teamText(p.packet), terms);
    if (leaks.length) gates.blinded.push(s.team_id + ": the judge packet names " + leaks.join(", "));
    for (const flag of org.flags || []) if (!(e.cleared_flags || []).includes(flag)) gates.flags_cleared.push(s.team_id + ": " + flag + " needs an organiser decision (add it to cleared_flags, or rule the team ineligible)");
    packets.set(s.team_id, p.sha256);
  }
  const fresh = freshRows(rows, packets, configSha());
  const ids = included.map((s) => s.team_id);
  for (const id of ids) for (const judge of ev.judges) if (!fresh.scores.has(id + "|" + judge)) gates.fully_scored.push(id + ": no current score from " + judge);
  const splits = findSplits(ids, ev.judges, fresh, ev.split);
  for (const sp of splits.filter((x) => !x.settled)) gates.splits_settled.push(sp.team_id + " " + sp.axis + ": judges gave " + sp.scores.join(" and "));
  const failing = GATES.filter((g) => gates[g].length);
  const ignored = [...fresh.adjudications.values()].filter((adj) => ids.includes(adj.team_id) && !splits.some((sp) => sp.team_id === adj.team_id && sp.axis === adj.axis))
    .map((adj) => adj.team_id + " " + adj.axis + ": ruled " + adj.score + " by " + adj.by + ", but the judges did not split on that axis, so their mean stands");
  const summary = { stale_rows: fresh.stale, invalid_rows: fresh.invalid, ...(ignored.length ? { ignored_rulings: ignored } : {}) };
  if (failing.length) return { ok: false, publishable: false, failing, gates: Object.fromEntries(failing.map((g) => [g, gates[g]])), ...summary };

  const weightSum = AXES.reduce((n, a) => n + ev.weights[a], 0);
  const teams = included.map((s) => {
    const judgeRows = ev.judges.map((jid) => fresh.scores.get(s.team_id + "|" + jid));
    const axes = Object.fromEntries(AXES.map((a) => {
      const scores = judgeRows.map((r) => r.scores[a].score);
      const adj = Math.abs(scores[0] - scores[1]) >= ev.split ? fresh.adjudications.get(s.team_id + "|" + a) : undefined;
      const final = adj ? adj.score : (scores[0] + scores[1]) / 2;
      return [a, { final, judges: judgeRows.map((r) => ({ judge: r.judge, ...r.scores[a] })), ...(adj ? { adjudication: { by: adj.by, authority: adj.authority, score: adj.score, rationale: adj.rationale, cites: adj.cites, ...(adj.caveat ? { caveat: adj.caveat } : {}) } } : {}) }];
    }));
    const total = Number((AXES.reduce((n, a) => n + ev.weights[a] * axes[a].final, 0) / weightSum).toFixed(2));
    return { team_id: s.team_id, team_name: s.team_name, repo_url: s.repo_url, commit: elig.get(s.team_id).accepted_sha, total, axes, questions: judgeRows.flatMap((r) => r.questions || []) };
  });
  teams.sort((a, b) => b.total - a.total || b.axes.technical.final - a.axes.technical.final || a.team_id.localeCompare(b.team_id));
  teams.forEach((t, i) => { t.rank = i > 0 && teams[i - 1].total === t.total ? teams[i - 1].rank : i + 1; });
  return {
    ok: true, publishable: true, event: ev.event, title: ev.title, judges: ev.judges, weights: ev.weights, split: ev.split,
    inputs: { config_sha256: configSha(), packets: Object.fromEntries(packets), eligibility_sha256: sha256(JSON.stringify(eligibility)) },
    ranking: teams, not_ranked: notRanked, ...summary,
  };
}

const fmt = (n) => (Number.isInteger(n) ? String(n) : n.toFixed(1));
const cell = (s) => String(s).replace(/\|/g, "\\|").replace(/\n/g, " ");

export function renderPages(board) {
  const pages = {};
  const index = ["# " + board.title + ": results", "", "| Rank | Team | Score | " + AXES.join(" | ") + " |", "|---|---|---|" + AXES.map(() => "---|").join("")];
  for (const t of board.ranking) index.push("| " + t.rank + " | [" + cell(t.team_name) + "](teams/" + t.team_id + ".md) | " + t.total.toFixed(2) + " | " + AXES.map((a) => fmt(t.axes[a].final)).join(" | ") + " |");
  if (board.not_ranked.length) index.push("", "Not ranked (organiser decision): " + board.not_ranked.length + " team" + (board.not_ranked.length === 1 ? "" : "s") + ".");
  index.push("", "## How this was judged", "",
    "- Each team was judged on its repository at one accepted commit and on its demo video, by two models from different labs: " + board.judges.join(" and ") + ".",
    "- Names, links and email addresses were removed from the text judges saw. Demo frames were shown as recorded, after the organiser looked through them. Judges scored " + AXES.join(", ") + " from 1 to 5 against a fixed rubric, citing a file, frame or transcript line for each score.",
    "- Where the two judges differed by " + board.split + " or more on an axis, a third model or a person settled it. Otherwise the axis score is the mean of the two.",
    "- The overall score is the weighted mean of the axes (weights: " + AXES.map((a) => a + " " + board.weights[a]).join(", ") + "). Equal scores share a rank.",
    "- Judging config hash: " + board.inputs.config_sha256.slice(0, 16) + ".");
  pages["index.md"] = index.join("\n") + "\n";
  for (const t of board.ranking) {
    const p = ["# " + t.team_name, "", "Rank " + t.rank + " of " + board.ranking.length + ", overall " + t.total.toFixed(2) + " out of 5.", "", "Judged at commit " + t.commit + " of " + t.repo_url + ".", ""];
    for (const a of AXES) {
      const x = t.axes[a];
      p.push("## " + a[0].toUpperCase() + a.slice(1) + ": " + fmt(x.final), "");
      for (const r of x.judges) p.push("- **" + r.judge + "** gave " + r.score + " (" + r.confidence + " confidence): " + r.rationale + (r.cites.length ? " Evidence: " + r.cites.map((c) => "§" + c + "§").join(", ") + "." : ""));
      if (x.adjudication) p.push("- **Settled by " + x.adjudication.by + "** (" + (x.adjudication.authority === "human" ? "a person" : "a third model" + (x.adjudication.caveat ? ", which " + x.adjudication.caveat : "")) + ") at " + x.adjudication.score + ": " + x.adjudication.rationale);
      p.push("");
    }
    if (t.questions.length) p.push("## Questions from the judges", "", ...t.questions.map((q) => "- " + q), "");
    pages["teams/" + t.team_id + ".md"] = p.join("\n").replace(/§/g, String.fromCharCode(96));
  }
  return pages;
}

export function publish(board, dir) {
  if (!board?.publishable) throw new Error("refusing to publish: the ranking has failing gates");
  writeJson(join(dir, "leaderboard.json"), board);
  for (const [name, text] of Object.entries(renderPages(board))) {
    mkdirSync(join(dir, name, ".."), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
}

async function main() {
  const a = process.argv.slice(2);
  const get = (n) => { const i = a.indexOf("--" + n); return i < 0 ? undefined : a[i + 1]; };
  try {
    if (!get("event") || !get("submissions") || !get("eligibility") || !get("out") || !get("results")) throw new InputError("usage: rank.mjs --event e.json --submissions s.jsonl --eligibility l.jsonl --out work/ --results results/ [--scores work/scores.jsonl]");
    const board = rank({ event: readJson(get("event")), submissions: readJsonl(get("submissions")), eligibility: readJsonl(get("eligibility")), out: get("out"), rows: readJsonl(get("scores") || join(get("out"), "scores.jsonl"), { optional: true }) });
    if (!board.publishable) { console.log(JSON.stringify(board, null, 2)); process.exit(3); }
    publish(board, get("results"));
    console.log(JSON.stringify({ ok: true, published: get("results"), teams: board.ranking.length, not_ranked: board.not_ranked.length, ...(board.ignored_rulings ? { ignored_rulings: board.ignored_rulings } : {}) }, null, 2));
  } catch (err) {
    console.error(err.message);
    process.exit(err instanceof InputError ? 4 : 1);
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main();
