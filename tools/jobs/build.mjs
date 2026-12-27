#!/usr/bin/env node
// Writes docs/jobs.md from tools/jobs/jobs.json, sets.json, docs/catalog.md and each
// listed skill's SKILL.md. A job appears only when its skill ships in this tree.
// --check exits 1 when the committed file differs.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { listFiles, parseFrontmatter } from "../check/lib.mjs";
import { CATALOG } from "../catalog/build.mjs";

export const JOBS = "docs/jobs.md";
export const SOURCE = "tools/jobs/jobs.json";
export const INSTALL = "git clone --sparse --branch stable https://github.com/garrytan/gskills.git ~/gskills && git -C ~/gskills sparse-checkout set --no-cone '/*' '!/bench/results/' && ~/gskills/install.mjs --yes --release stable";
export const UPGRADE = "git -C ~/gskills fetch origin refs/tags/stable && git -C ~/gskills merge --ff-only --no-overwrite-ignore FETCH_HEAD && ~/gskills/install.mjs --release stable";
export const EXTRACTION_OFF = "gbrain config set facts.extraction_enabled false";
export const CONNECTOR_OFF = "gbrain config set cycle.extract_atoms.connector_pages false";
const SAVING_TOOLS = ["put_page", "edit_page", "append_page", "add_timeline_entry"];
const CLI_WRITE = /\bgbrain\s+(?:sync|put|import|capture|append|timeline-add)\b/;

const json = (text) => { try { return JSON.parse(text); } catch { return null; } };
const flat = (s) => String(s ?? "").replace(/\s+/g, " ").trim();
const slug = (s) => s.toLowerCase().replace(/[^a-z0-9 -]/g, "").replace(/ /g, "-");
const TITLE = /^[A-Z][A-Za-z0-9 ,'-]*$/;

export function catalogRows(text) {
  const rows = new Map();
  for (const line of String(text ?? "").split("\n")) {
    const m = /^\| \[([a-z0-9][a-z0-9-]*)\]\(\.\.\/skills\/\1\/SKILL\.md\) \|/.exec(line);
    if (!m) continue;
    const cells = line.split(/(?<!\\)\|/).slice(1, -1).map((c) => c.trim());
    rows.set(m[1], { set: cells[1], what: cells[2], unasked: cells[3] });
  }
  return rows;
}

export function saves(meta, body = "") {
  if (String(meta.writes_pages) === "true") return "tools";
  if (Array.isArray(meta.tools) && meta.tools.some((t) => SAVING_TOOLS.includes(t))) return "tools";
  if (SAVING_TOOLS.some((t) => new RegExp("\\b" + t + "\\b").test(body))) return "tools";
  return CLI_WRITE.test(body) ? "cli" : false;
}

export function asksBeforeSaving(body) {
  const t = flat(body);
  return t.includes(EXTRACTION_OFF) && /\bask once\b/i.test(t);
}

export class JobsError extends Error {}

export function renderJobs({ files, text }) {
  const source = json(text(SOURCE) ?? "");
  if (!Array.isArray(source?.jobs)) throw new JobsError(SOURCE + " needs a jobs list");
  const sets = json(text("sets.json") ?? "")?.sets ?? {};
  const modes = json(text("brain-modes.json") ?? "")?.skills ?? null;
  const optInSkills = new Set(Object.values(sets).filter((s) => s?.opt_in_only === true).flatMap((s) => s?.skills ?? []));
  const standaloneCount = modes ? Object.entries(modes).filter(([name, m]) => m?.brain_mode !== "required" && !optInSkills.has(name)).length : null;
  const standalonePhrase = standaloneCount == null ? "all standalone skills" : "all " + standaloneCount + " standalone skills";
  const standaloneLabel = standaloneCount == null ? "standalone" : standaloneCount + "-skill standalone";
  const setOf = new Map();
  for (const [name, set] of Object.entries(sets)) for (const s of set?.skills ?? []) if (!setOf.has(s)) setOf.set(s, name);
  const catalog = catalogRows(text(CATALOG));
  const have = new Set(files);
  const slugs = new Set();
  const listed = [], left = [];
  for (const job of source.jobs) {
    for (const key of ["title", "say", "skill", "needs"]) if (typeof job?.[key] !== "string" || !flat(job[key])) throw new JobsError(SOURCE + ": every job needs a " + key + " (" + JSON.stringify(job?.title ?? job) + ")");
    if ("featured" in job && typeof job.featured !== "boolean") throw new JobsError(SOURCE + ": featured must be a boolean (" + JSON.stringify(job.title) + ")");
    if ("mode" in job && !["standalone", "linked"].includes(job.mode)) throw new JobsError(SOURCE + ": mode must be 'standalone' or 'linked' (" + JSON.stringify(job.title) + ")");
    if ("already_installed" in job && (typeof job.already_installed !== "string" || !flat(job.already_installed))) throw new JobsError(SOURCE + ": already_installed must be a non-empty string (" + JSON.stringify(job.title) + ")");
    if (!TITLE.test(job.title)) throw new JobsError(SOURCE + ": a job title may use only letters, digits, spaces, commas, apostrophes and dashes (" + JSON.stringify(job.title) + ")");
    if (slugs.has(slug(job.title))) throw new JobsError(SOURCE + ": two jobs have the same heading link as " + JSON.stringify(job.title));
    slugs.add(slug(job.title));
    const path = "skills/" + job.skill + "/SKILL.md";
    const row = catalog.get(job.skill);
    if (!have.has(path) || !setOf.has(job.skill) || !row) { left.push(job); continue; }
    let mode = job.mode ?? null;
    if (modes && modes[job.skill]?.brain_mode) {
      const expectedMode = modes[job.skill].brain_mode === "required" ? "linked" : "standalone";
      if (mode && mode !== expectedMode) throw new JobsError(SOURCE + ": job " + JSON.stringify(job.title) + " is marked " + mode + ", but brain-modes.json classifies " + job.skill + " as " + modes[job.skill].brain_mode);
      mode ??= expectedMode;
    }
    const skillText = text(path) ?? "";
    const meta = parseFrontmatter(skillText).data ?? {};
    const asks = asksBeforeSaving(skillText);
    const writes = saves(meta, skillText.slice(skillText.indexOf("\n---", 3)));
    if (writes === "tools" && !asks) throw new JobsError(path + " saves to the brain but does not tell the user about GBrain's paid fact extraction and ask once (" + EXTRACTION_OFF + "); the job " + JSON.stringify(job.title) + " can't be listed until it does");
    const when = typeof job.saves === "string" ? flat(job.saves) : "";
    if (writes === "cli" && !asks && !when) throw new JobsError(path + " runs a gbrain command that writes to the brain; say in " + SOURCE + " when the job " + JSON.stringify(job.title) + " saves (\"saves\")");
    if (when && (writes !== "cli" || asks)) throw new JobsError(SOURCE + ": the job " + JSON.stringify(job.title) + " gives \"saves\", but its skill " + (asks ? "already asks once before saving" : "runs no gbrain command that writes") + "; remove it");
    const label = asks ? "yes, after asking you once ([why](#before-your-first-save))." : when ? when + " ([why](#before-your-first-save))." : "no.";
    listed.push({ ...job, mode, set: setOf.get(job.skill), what: row.what, unasked: row.unasked, label });
  }
  const featured = listed.filter((j) => j.featured);
  const rest = listed.filter((j) => !j.featured);
  const ordered = [...featured, ...rest];
  const tocTag = (j) => (j.mode === "standalone" ? (optInSkills.has(j.skill) ? " — standalone (opt-in)" : " — standalone") : j.mode === "linked" ? " — requires linked GBrain" : "");
  const out = [
    "# Jobs gskills does today",
    "",
    "<!-- Generated by node tools/jobs/build.mjs from " + SOURCE + ", sets.json and " + CATALOG + ". Edit those, then run it again. -->",
    "",
    "Pick the job you want done. Each one says whether it works standalone (without GBrain) or requires a linked GBrain, what to ask for, which skill does it, what it needs from you and the command that installs it. Only jobs whose skill is in this release are listed; more arrive with later releases.",
    "",
    ...ordered.map((j) => "- [" + j.title + "](#" + slug(j.title) + ")" + tocTag(j)),
    "",
    "## Before your first save",
    "",
    "Some linked-GBrain jobs save what you paste or forward into your brain. Saving can cost money: GBrain's fact extraction is on by default, and when GBrain has a key for a chat model (Anthropic, OpenAI or a provider you set up), each page the agent writes or changes can start a paid model call that reads the new text. This turns it off for every page the agent saves:",
    "",
    "```bash",
    EXTRACTION_OFF,
    "```",
    "",
    "Mail and calendar you import have their own switch, which the one above doesn't cover. When GBrain syncs them, its atom extraction, also on by default, sends the text of each email thread and calendar event to the model GBrain uses for extraction. This turns that off:",
    "",
    "```bash",
    CONNECTOR_OFF,
    "```",
    "",
    "[Connect your mail and calendar](mail-and-calendar.md) says more.",
    "",
    "Each job says whether and when it saves. Skills that save as they work tell you this in the chat and ask once, before their first save in a session; after your yes they save without asking again. A job that saves only when you agree to a step, such as a sync of your mail, says so.",
    "",
    "## Install",
    "",
    "Without a configured GBrain, a plain `install.mjs --yes` installs " + standalonePhrase + " across the default-enabled sets, including every job marked **standalone** below (jobs marked **standalone (opt-in)** are excluded unless you pass `--set <set>` or run `gskills add <set>`). Passing `--set <set>` on a standalone install narrows that first install to just the standalone skills in `default` and `<set>`, rather than adding on top of " + (standaloneCount == null ? "the full standalone catalog" : String(standaloneCount)) + ". Jobs marked **requires linked GBrain** need a configured GBrain (or `gskills link-brain` after a standalone install); without GBrain, `install.mjs --yes` skips brain-backed skills.",
    "",
    "Each job shows the command for a new install. It installs for every harness it finds (Claude Code, Codex or both); add `--harness claude-code` or `--harness codex` to pick one. [Install and upgrade](install.md) says what it changes.",
    "",
    "If you already have gskills, upgrade first, then add the job's set if it has one:",
    "",
    "```bash",
    UPGRADE,
    "```",
    "",
    "The upgrade sets up every harness it finds, so if you installed for only one, add the same `--harness` to it again.",
    "",
    "Then start a new Claude Code or Codex session: skills load when a session starts.",
  ];
  const pushJob = (j) => {
    const optional = j.set !== "default";
    const optIn = optInSkills.has(j.skill);
    const worksLine = j.mode === "standalone"
      ? optIn
        ? ["- **Works:** standalone opt-in (no GBrain needed; excluded from a default " + standaloneLabel + " install — add with `--set " + j.set + "` or `gskills add " + j.set + "`)."]
        : ["- **Works:** standalone (no GBrain needed; included in a default " + standaloneLabel + " install)."]
      : j.mode === "linked"
        ? ["- **Works:** requires a linked [GBrain](install.md#install) (not installed by a standalone install until you configure GBrain and run `gskills link-brain`)."]
        : [];
    const alreadyLine = j.already_installed
      ? flat(j.already_installed)
      : j.mode === "standalone" && optIn
        ? "upgrade, then run `gskills add " + j.set + "`."
        : j.mode === "standalone" && optional
          ? "included in a full standalone install; if you narrowed sets or linked GBrain, upgrade then run `gskills add " + j.set + "`."
          : j.mode === "linked" && optional
            ? "upgrade, link GBrain (`gskills link-brain`), then run `gskills add " + j.set + "`."
            : j.mode === "linked"
              ? "upgrade; with a linked GBrain it is in the default set (on a standalone install, run `gskills link-brain`)."
              : optional
                ? "upgrade, then run `gskills add " + j.set + "`."
                : "upgrade; it is in every install.";
    const installBlock = j.mode === "standalone" && optIn
      ? [
          "# Opt-in standalone install (default + " + j.set + " standalone skills):",
          INSTALL + " --set " + j.set,
          "# Or add to an existing install:",
          "gskills add " + j.set,
        ]
      : j.mode === "standalone" && optional
        ? [
            "# Full standalone install (" + standalonePhrase + ", includes " + j.skill + "):",
            INSTALL,
            "# Or narrower standalone first install (only default + " + j.set + " standalone skills):",
            INSTALL + " --set " + j.set,
          ]
        : j.mode === "linked"
        ? [
            "# Requires a configured GBrain (on an existing standalone install, run: gskills link-brain" + (optional ? " && gskills add " + j.set : "") + "):",
            INSTALL + (optional ? " --set " + j.set : ""),
          ]
        : [INSTALL + (optional ? " --set " + j.set : "")];
    out.push(
      "",
      "### " + j.title,
      "",
      "Say something like: \"" + flat(j.say) + "\"",
      "",
      "- **Skill:** [" + j.skill + "](../skills/" + j.skill + "/SKILL.md), in the " + (optional ? j.set + " set. " : "default set. ") + j.what,
      ...worksLine,
      "- **It needs:** " + flat(j.needs),
      "- **Saves to your brain:** " + j.label,
      ...(j.unasked && j.unasked !== "no" ? ["- **Runs on its own:** " + j.unasked + "."] : []),
      "- **If the agent doesn't pick it:** say \"use " + j.skill + "\".",
      "- **Already installed:** " + alreadyLine,
      "",
      "```bash",
      ...installBlock,
      "```",
    );
  };
  if (featured.length) {
    const allDefault = featured.every((j) => j.set === "default");
    const allLinked = featured.every((j) => j.mode === "linked");
    const intro = allLinked
      ? (featured.length === 1
          ? (allDefault ? "A flagship linked-GBrain workflow that puts your brain's notes to work right away. Ships in the default set." : "A flagship linked-GBrain workflow that puts your brain's notes to work right away.")
          : (allDefault ? "Flagship linked-GBrain workflows that put your brain's notes to work right away. All ship in the default set." : "Flagship linked-GBrain workflows that put your brain's notes to work right away."))
      : (featured.length === 1
          ? (allDefault ? "A flagship workflow you can try right away. Ships in the default set." : "A flagship workflow you can try right away.")
          : (allDefault ? "Flagship workflows you can try right away. All ship in the default set." : "Flagship workflows you can try right away."));
    out.push("", "## Featured skills", "", intro);
    for (const j of featured) pushJob(j);
  }
  out.push("", "## The jobs");
  for (const j of rest) pushJob(j);
  out.push("");
  return { markdown: out.join("\n"), listed: listed.map((j) => j.skill), left: left.map((j) => j.skill) };
}

export function renderFromDisk(root) {
  return renderJobs({ files: listFiles(root), text: (rel) => (existsSync(join(root, rel)) ? readFileSync(join(root, rel), "utf8") : null) });
}

function main(argv) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
  let result;
  try { result = renderFromDisk(root); } catch (e) {
    if (!(e instanceof JobsError)) throw e;
    console.error("GSKILLS_JOBS_INVALID: " + e.message);
    return 1;
  }
  for (const s of result.left) console.error("not listed, its skill is not in this tree: " + s);
  const path = join(root, JOBS);
  if (argv.includes("--check")) {
    const have = existsSync(path) ? readFileSync(path, "utf8") : null;
    if (have === result.markdown) { console.error(JOBS + " matches the tree"); return 0; }
    console.error(JOBS + (have == null ? " is missing" : " is out of date") + "; run: node tools/jobs/build.mjs");
    return 1;
  }
  writeFileSync(path, result.markdown);
  console.error("wrote " + JOBS + " (" + result.listed.length + " jobs)");
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(main(process.argv.slice(2)));
