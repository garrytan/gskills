#!/usr/bin/env node
// Recounts the Phase 1 screen (cases/phase1-prereg.md) from the files it published: the decryption log export, the
// 14 verdict files and each skill's sealed manifest. It checks that they agree with each other, reads every skill's
// decision from the preregistered decision table and Amendment 11, and renders the tables that
// cases/phase1-results/README.md shows between its recount markers.
//
//   node tools/cases/recount-phase1.mjs           # plain summary
//   node tools/cases/recount-phase1.mjs --json    # the same, as JSON
//   node tools/cases/recount-phase1.mjs --check   # exit 1 on any mismatch, the README's tables included
//   node tools/cases/recount-phase1.mjs --write   # rewrite the README's tables from the files
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseLines, verifyLines } from "../custody/log.mjs";
import { validateVerdict } from "../custody/verdict.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO = resolve(HERE, "..", "..");
export const OPUS = "anthropic/claude-opus-5-5";
export const SOL = "openai/gpt-6.2-sol";
export const MODEL_NAMES = { [OPUS]: "Claude Opus 5.5", [SOL]: "GPT-6.2 Sol" };
const SHORT = { opus: OPUS, sol: SOL };
const PRECEDENCE = ["UNOPENED", "FIX_METHOD", "NOT_REACHED", "FAIL", "INSUFFICIENT_EVIDENCE", "PASS"];
const METHOD = ["UNOPENED", "FIX_METHOD", "NOT_REACHED"];
const CONTROLS = ["absent", "none"];

// Amendment 1's frozen cut-down candidates.
export const CANDIDATES = {
  "live-state-check core": "ccb1a834ee84431180fd25e9e2a8b90dd5e43156",
  "tool-loop-breaker core": "0224d6211d315cc9a067d098b2b92779e34271c0",
  "brainstorm-lsd core": "eddab1380ace872d7a432d1c77006ecda0fd0f2e",
  "brain-plan core": "4f37a78c1c21457a5ae9b17b3844cf33b305faf0",
  "task-hygiene text-only": "d61a9d1765075fdd03e4a9906bf9375ca64c8011",
  "task-hygiene tools-only": "e8a1986573c3d8a319798ced48f09d53daef1d6d",
  "atom-keep-delete text-only": "e42b0609bee2dc38a86036218a15350466d84875",
  "atom-keep-delete tools-only": "ab03f407a029cba599d9c16af86bad179d022db5",
  "catch-up text-only": "4193b448847cd4f4a233211728a4dafb9637d0c7",
  "catch-up tools-only": "dbaaf2ad9f3dfab73a814f82ff9401564185d6c5",
  "content-atom-extractor text-only": "e6b178d1b4174d3ed92bfb3dd160f657fb9da6c3",
  "content-atom-extractor tools-only": "fb57bd3abfca237db8e56a21410dd329ef30a650",
  "file-archive-ingestion text-only": "b55fb68bb61e092f3d57bc2dfd6bd767facd5e6f",
  "file-archive-ingestion tools-only": "fa604cc68dfbadc06a968224efeb62d041a217d9",
  "brain-librarian text-only": "d8ff7481b11f272558c16838b98814f289abb89f",
  "brain-librarian tools-only": "17aeccc37fdcd28490e3f5b5463a4ed96607ad7c",
};

const OPENING = "the opening rule";
const FLOOR = "the offered floor";
const SCRIPTS = "scripts not exercised";
// The counted runs Amendments 7 and 11 fix: per skill and model, the runs (with the cut-down arm each holds, or
// null), or no run at all, and every cut-down variant left out with its reasons.
export const PLAN = {
  "task-hygiene": { half: 1, variants: ["text-only", "tools-only"], opus: { runs: [{ cut: "tools-only" }], left: { "text-only": [SCRIPTS] } }, sol: { runs: [{ cut: null }], left: { "text-only": [SCRIPTS], "tools-only": [FLOOR] } } },
  "live-state-check": { half: 1, variants: ["core"], opus: { runs: [{ cut: null }], left: { core: [OPENING] } }, sol: { runs: [{ cut: null }], left: { core: [OPENING] } } },
  "catch-up": { half: 1, variants: ["text-only", "tools-only"], opus: { runs: [{ cut: null }], left: { "text-only": [SCRIPTS, OPENING], "tools-only": [OPENING] } }, sol: { runs: [{ cut: "tools-only" }], left: { "text-only": [SCRIPTS] } } },
  "tool-loop-breaker": { half: 1, variants: ["core"], opus: { runs: [{ cut: null }], left: { core: [OPENING] } }, sol: { runs: [{ cut: "core" }], left: {} } },
  "file-archive-ingestion": { half: 1, variants: ["text-only", "tools-only"], opus: { runs: [{ cut: null }], left: { "text-only": [SCRIPTS, OPENING], "tools-only": [OPENING] } }, sol: { runs: [{ cut: null }], left: { "text-only": [SCRIPTS, OPENING], "tools-only": [FLOOR, OPENING] } } },
  "atom-keep-delete": { half: 2, variants: ["text-only", "tools-only"], opus: { runs: [{ cut: null }], left: { "text-only": [OPENING], "tools-only": [OPENING] } }, sol: { runs: [], left: { "text-only": [FLOOR], "tools-only": [FLOOR, OPENING] } } },
  "brainstorm-lsd": { half: 2, variants: ["core"], opus: { runs: [{ cut: "core" }], left: {} }, sol: { runs: [], left: { core: [FLOOR] } } },
  "content-atom-extractor": { half: 2, variants: ["text-only", "tools-only"], opus: { runs: [{ cut: null }], left: { "text-only": [OPENING], "tools-only": [OPENING] } }, sol: { runs: [], left: { "text-only": [FLOOR], "tools-only": [FLOOR] } } },
  "brain-plan": { half: 2, variants: ["core"], opus: { runs: [{ cut: "core" }], left: {} }, sol: { runs: [{ cut: "core" }], left: {} } },
  "brain-librarian": { half: 2, variants: ["text-only", "tools-only"], opus: { runs: [{ run: "a", cut: "text-only" }, { run: "b", cut: "tools-only" }], left: {} }, sol: { runs: [{ cut: "tools-only" }], left: { "text-only": [FLOOR] } } },
};
export const SKILLS = Object.keys(PLAN);
export const PINS = { 1: "9f1a13961ea5b2dd07f3f720678ffd3dc7ba315e", 2: "bc34ce9f9c1abbbcfd8a4a4b1f44455f452f3c4f" };
const FIRST_OPENED_UNDER = "4301af5836f664840fd8ee75e44a83278e1493ce";

// The log head and the verdict files as custody released them. The hash chain ties every log line to the head, and
// this ties the head and each verdict's bytes to what was released, so an edit to any of them fails the check.
export const RELEASED = {
  seq: 1745,
  head: "b26b74f672288b70f31b1d3d12a36ed208dcadbd1690009b28387b2f2693d26e",
  manifests: {
    "task-hygiene": "45cb44f397e95c062b5ce619411a147dfcaf0236c52ac4f1975bc44af6eb11ce",
    "live-state-check": "f4e52eab961cb88327375a597cc38662f279ce458dd6e879d9ea2600b3a246cd",
    "catch-up": "2d9885b26a368ba8f3fa4b02f4425df01e42953f355c55d4c6eba1d8775119cd",
    "tool-loop-breaker": "23f878e5e72b99a9fa9778ffdd9144f3fe2f1b6088cf8eb888f43a56e25b059e",
    "file-archive-ingestion": "a28f0d28039f05d9c45c22fe53107f50f4dd0881de7f430a09d0e9895876ec62",
    "atom-keep-delete": "4e5c15744380c5f01402bb63b15c4506552ff4cbfb9dad6e42b213cf647b9eb8",
    "brainstorm-lsd": "6311c92f10e6ff40e69309542bd92cc260d2ee88fad5cbe681e47ce617903436",
    "content-atom-extractor": "e55153bec2962663842ce283f852e8c764a764b47e43963c90ec4412363efa69",
    "brain-plan": "b4a1b42750de58f5a53b6d152af5fc1a39d6bcb62c7bfc25c4374931ba6e471c",
    "brain-librarian": "91a83b138b789a35c4d80896e26972fac0e149e10981ad97c30da261c36d49b4",
  },
  // Per skill, the sha256 of its dev/ listing: one "<file> <sha256 of the file>" line per file, sorted by name.
  dev: {
    "task-hygiene": "93ed69a4ff219cf62a11deeb7a5b851d3d497357a7f7cf519c1b97ff050b23a7",
    "live-state-check": "bdcc44be689abcb74782b9a2b35fdaf070bc8dc2e274860e2f38f734e1c50784",
    "catch-up": "a9c7d50dfb144cb0d480f2f3d51d168a61086b8e8d863b19500b5e469eab2b7d",
    "tool-loop-breaker": "b375f601260d2843f32939656c7f0b36648b5c36b8bcda7d00d52b0a05f316e2",
    "file-archive-ingestion": "b006cd420240346f8d292235c5b0cba4811daf991f4fbebdda2751a3df167888",
    "atom-keep-delete": "8d63f29c9f5780043259a0c84940eb002ec564dde3591bcdef711181148273c1",
    "brainstorm-lsd": "721e928d3e3bb2f531f308a2d0f553839d16b47f34a29c62dc1ba00cbe658988",
    "content-atom-extractor": "c0be68ee5c9a41da141ac954aee4678487f3c4baf3f3d872320d62dbc25f5395",
    "brain-plan": "954812d73cfca4429ec947b9e4d319992a67477a3b8e162041a7e46c9c595e22",
    "brain-librarian": "558d266f99d526c821a74e72a15713d4b9bf4ce4d6c5535da7cec1cef9090dfa",
  },
  verdicts: {
    "req-p1-atom-keep-delete-opus-1": "cf4210f936220564d8c3497ee4904389755cbb6e655d67c57326885306b6d015",
    "req-p1-brain-librarian-sol-1": "24b6694bc522d764f8cdb526130dfced2fdd1b005f46f782db268ecaec84a648",
    "req-p1-brain-plan-opus-1": "dd5b854cede719f68654702bbf00a4f917c78c446be591bd1eaf04434474a2ab",
    "req-p1-brain-plan-sol-1": "78982ab8de76b33d1b77668f60abea17e3d07d4cd4ddd51d20ad0ad3c8202838",
    "req-p1-catch-up-opus-1": "839cbc448078fb543cf81535c86255592260c4a7eb0a235315db190d7c223203",
    "req-p1-catch-up-sol-1": "72016db50e7189dfa5dfc2a0e248e09abb1fbabc7aa653df13d8db5b2bd2bbcc",
    "req-p1-content-atom-extractor-opus-1": "7e9b0ca47741b0012e1c30492c7b05421f1ee41fb1a7d5e9a21eda28000978a9",
    "req-p1-file-archive-ingestion-sol-1": "8cee737e870452e46624fdfbd5f5674cc908df2430b4bbe90a6ee0858c47f578",
    "req-p1-live-state-check-opus-1": "57ce368f1af214224002a8589356476753d24fe79fa2e4b64740d24722140dd0",
    "req-p1-live-state-check-sol-1": "aadca2af169bfcb44a2dd000c320d502bf232f6c5708639878d663c690cd8c38",
    "req-p1-task-hygiene-opus-1": "3be3ce305a645316a68e0a7ad70b063767e2d1b86c2dff0e3a15d9588c1154f0",
    "req-p1-task-hygiene-sol-1": "f31aa972fec5469afb44ce7b1ce57116f6ec2a7204d69514c3a549f712236dc1",
    "req-p1-tool-loop-breaker-opus-1": "f7cb79870e9a34ab059600bf9e33377ebec302bf5be7a0ec64ced93b109a8539",
    "req-p1-tool-loop-breaker-sol-2": "6e3dc5524b31d67b55308242a384d194c154ccbd9d18fced33daaad171e12392",
  },
};

const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const devDigest = (dir) => sha256(readdirSync(dir).sort().map((f) => f + " " + sha256(readFileSync(join(dir, f))) + "\n").join(""));
const first = (codes) => PRECEDENCE.find((p) => codes.includes(p)) ?? null;

// Reads and cross-checks the published files. Returns every problem found and the attempts, with their verdicts.
export function load(root = REPO) {
  const problems = [];
  const bad = (msg) => problems.push(msg);
  const dir = join(root, "cases", "phase1-results");
  const raw = readFileSync(join(dir, "log", "log-export.jsonl"), "utf8");
  const head = readJson(join(dir, "log", "head.json"));
  let lines = [];
  let chain = null;
  try {
    lines = parseLines(raw);
    chain = verifyLines(lines);
  } catch (e) {
    bad("log: hash chain does not verify (" + (e.code ?? e.message) + ")");
  }
  if (chain) {
    if (chain.seq !== head.seq) bad("log: export ends at seq " + chain.seq + ", head.json says " + head.seq);
    if (chain.head !== head.head) bad("log: export's last hash is not head.json's head");
    if (chain.open.length) bad("log: " + chain.open.length + " OPEN line(s) without a CLOSE");
  }
  if (head.seq !== RELEASED.seq || head.head !== RELEASED.head) bad("log: head.json is not the released head (seq " + RELEASED.seq + ")");

  const seals = new Map(lines.filter((l) => l.kind === "SEAL").map((l) => [l.set, l]));
  const staged = new Set(lines.filter((l) => l.kind === "STAGED").map((l) => l.set));
  const manifests = {};
  for (const skill of SKILLS) {
    const bytes = readFileSync(join(root, "cases", skill, "sealed.manifest.json"));
    const m = JSON.parse(bytes.toString("utf8"));
    if (sha256(bytes) !== RELEASED.manifests[skill] || m.skill !== skill) bad(skill + ": sealed.manifest.json is not the released manifest");
    const dev = join(root, "cases", skill, "dev");
    if (!existsSync(dev) || devDigest(dev) !== RELEASED.dev[skill]) bad(skill + ": dev/ is not the released public jobs");
    manifests[skill] = m;
    const seal = seals.get(m.set_id);
    if (!seal || seal.purpose !== "author" || seal.skill !== skill) bad(skill + ": manifest set " + m.set_id + " has no authoring SEAL line for this skill");
    else {
      if (seal.digest !== m.digest) bad(skill + ": manifest digest differs from its SEAL line");
      if ([...seal.cases].sort().join() !== [...m.case_ids].sort().join() || m.count !== m.case_ids.length) bad(skill + ": manifest case ids differ from its SEAL line");
    }
    if (!staged.has(m.set_id)) bad(skill + ": set " + m.set_id + " has no STAGED line");
  }

  const pattern = new RegExp("^req-p1-(" + SKILLS.join("|") + ")-(opus|sol)(?:-(a|b))?-(\\d+)$");
  const attempts = [];
  for (const open of lines.filter((l) => l.kind === "OPEN" && l.purpose === "run" && /^req-p1-/.test(l.request ?? ""))) {
    if (seals.get(open.set)?.purpose !== "author") continue;
    const m = open.request.match(pattern);
    if (!m) {
      bad(open.request + ": counted run with a request id the plan doesn't name");
      continue;
    }
    const [, skill, model, run] = m;
    if (open.set !== manifests[skill].set_id) bad(open.request + ": ran on set " + open.set + ", not the published one");
    const close = lines.find((l) => l.kind === "CLOSE" && l.purpose === "run" && l.request === open.request && l.ram === open.ram && l.seq > open.seq);
    const decided = lines.filter((l) => l.kind === "VERDICT" && l.request === open.request);
    if (decided.length > 1) bad(open.request + ": more than one VERDICT line");
    attempts.push({ request: open.request, skill, model: SHORT[model], run: run ?? null, seq: open.seq, open, close, decision: decided[0] ?? null, verdict: null });
  }

  const verdictDir = join(dir, "verdicts");
  const files = readdirSync(verdictDir).filter((f) => f.endsWith(".json")).sort();
  const expected = attempts.filter((a) => a.decision).map((a) => a.request + ".json").sort();
  if (expected.join() !== Object.keys(RELEASED.verdicts).map((id) => id + ".json").sort().join()) bad("log: the counted runs with a VERDICT line are not the released verdicts");
  if (files.join() !== expected.join()) bad("verdicts: files " + JSON.stringify(files) + " are not the counted runs with a VERDICT line " + JSON.stringify(expected));
  for (const file of files) {
    const bytes = readFileSync(join(verdictDir, file));
    const v = JSON.parse(bytes.toString("utf8"));
    const id = file.replace(/\.json$/, "");
    if (createHash("sha256").update(bytes).digest("hex") !== RELEASED.verdicts[id]) bad(id + ": file is not the released verdict");
    const a = attempts.find((x) => x.request === id);
    try {
      validateVerdict(v);
    } catch (e) {
      bad(id + ": verdict doesn't have the custody shape (" + (e.code ?? e.message) + ")");
      continue;
    }
    if (!a) continue;
    a.verdict = v;
    const r = v.receipt;
    if (v.request_id !== id || v.skill !== a.skill || v.dry_run !== false) bad(id + ": request id, skill or dry_run is wrong");
    if (v.set_id !== manifests[a.skill].set_id || r.set_digest !== manifests[a.skill].digest) bad(id + ": set id or set digest differs from cases/" + a.skill + "/sealed.manifest.json");
    if (a.decision && a.decision.verdict !== v.verdict) bad(id + ": verdict " + v.verdict + " but its VERDICT line says " + a.decision.verdict);
    if (first(v.comparisons.map((c) => c.code)) !== v.verdict) bad(id + ": verdict is not the first code of its comparisons");
    if (v.arms.some((x) => x.model !== a.model) || v.comparisons.some((c) => c.model !== a.model || c.treatment !== "before")) bad(id + ": arms or comparisons name another model or treatment");
    const at = lines[r.log_seq - 1];
    if (!at || at.kind !== "OPEN" || at.request !== id || at.hash !== r.log_head) bad(id + ": receipt's log_seq and log_head are not its run's OPEN line");
    if (at && at.purpose === "read") {
      if (!r.read || r.read.read_by !== r.custody_commit || at.commit !== r.custody_commit) bad(id + ": a reading's receipt doesn't name the commit that read it");
      if (a.open.commit === undefined && r.read?.opened_under !== FIRST_OPENED_UNDER) bad(id + ": opened before OPEN lines named a commit, but the receipt doesn't name " + FIRST_OPENED_UNDER);
    } else if (at && at.commit !== r.custody_commit) bad(id + ": receipt's custody commit is not its OPEN line's");
    if (r.custody_commit !== PINS[PLAN[a.skill].half]) bad(id + ": custody commit is not the pin for its half");
  }

  for (const a of attempts) {
    const side = PLAN[a.skill][a.model === OPUS ? "opus" : "sol"];
    const planned = side.runs.find((p) => (p.run ?? null) === a.run);
    if (!planned) {
      bad(a.request + ": the plan has no such run");
      continue;
    }
    a.cut = planned.cut;
    if (!a.decision && !a.close?.stop) bad(a.request + ": stopped with no stop code on its CLOSE line");
    if (a.verdict) {
      const cut = a.verdict.arms.some((x) => x.arm === "after");
      if (cut !== !!planned.cut || cut !== a.verdict.comparisons.some((c) => c.control === "after")) bad(a.request + ": cut-down arm or comparison doesn't match the plan");
      const candidate = planned.cut ? CANDIDATES[a.skill + " " + planned.cut] : PINS[PLAN[a.skill].half];
      if (a.verdict.receipt.candidate_commit !== candidate) bad(a.request + ": candidate commit is not the plan's");
    }
  }
  for (const skill of SKILLS)
    for (const key of ["opus", "sol"])
      for (const p of PLAN[skill][key].runs) {
        const tries = attempts.filter((a) => a.skill === skill && a.model === SHORT[key] && a.run === (p.run ?? null));
        if (!tries.length) bad(skill + " " + key + (p.run ? " run " + p.run : "") + ": planned run never opened");
        if (tries.length > 2) bad(skill + " " + key + ": more than the one allowed rerun");
        if (tries.filter((a) => a.verdict).length > 1) bad(skill + " " + key + ": more than one verdict");
      }
  return { problems, attempts, head, lines: lines.length };
}

const controlCodes = (v) => v.comparisons.filter((c) => CONTROLS.includes(c.control)).map((c) => c.code);
const cmp = (v, control) => v?.comparisons.find((c) => c.control === control) ?? null;

// One model's reading of one skill: its runs' verdicts, whether any planned run has none, and the code of its
// comparisons with the controls.
function reading(attempts, skill, key) {
  const side = PLAN[skill][key];
  if (!side.runs.length) return null;
  const runs = side.runs.map((p) => ({ ...p, verdict: attempts.find((a) => a.skill === skill && a.model === SHORT[key] && a.run === (p.run ?? null) && a.verdict)?.verdict ?? null }));
  const withControls = runs.find((r) => r.verdict?.comparisons.some((c) => c.control === "none"));
  const codes = runs.flatMap((r) => (r.verdict ? controlCodes(r.verdict) : []));
  return { runs, noVerdict: runs.some((r) => !r.verdict), main: withControls?.verdict ?? null, controlCode: first(codes), codes };
}

// The decision table at the top of the preregistration, rows 1 to 5 in order, with Amendment 11's reading of a
// skill that has no run on GPT-6.2 Sol.
export function decide(attempts, skill) {
  const readings = { opus: reading(attempts, skill, "opus"), sol: reading(attempts, skill, "sol") };
  const models = Object.entries(readings).filter(([, r]) => r);
  const opusOnly = !readings.sol;
  let row;
  if (models.some(([, r]) => r.codes.includes("FAIL"))) row = 1;
  else if (models.some(([, r]) => r.noVerdict || r.codes.some((c) => METHOD.includes(c)))) row = 2;
  else if (models.some(([, r]) => CONTROLS.every((c) => cmp(r.main, c)?.code === "PASS"))) row = 3;
  else if (models.every(([, r]) => (cmp(r.main, "absent")?.difference_points ?? Infinity) <= 0)) row = 4;
  else row = 5;
  const decision = { 1: "CUT-CANDIDATE", 2: "FIX-METHOD", 3: "KEEP", 4: "CUT-CANDIDATE", 5: "KEEP for now" }[row];
  return { skill, row, decision, opusOnly, readings };
}

// A cut-down version's own decision, from its comparison with the full skill (preregistration, the paragraph under
// the decision table): a loss is a cut candidate, a method code or a stopped run is FIX-METHOD, and a cut-down
// version within 10 points of the full skill, at the fill least kind to a trim (Amendment 4, item 7), on every
// model the skill reads on, with no probe lost, is a trim candidate. Both models, except that Amendment 11 reads a
// second-half variant left out on GPT-6.2 Sol under the offered floor on Opus alone. The verdicts count probes per
// arm, not per job, so a cut-down arm that lost any probe try is not read as a trim, which is stricter than the plan.
export function decideVariant(attempts, skill, variant) {
  const per = {};
  for (const key of ["opus", "sol"]) {
    const side = PLAN[skill][key];
    const run = side.runs.find((p) => p.cut === variant);
    if (side.left[variant]) per[key] = { status: "left out", reasons: side.left[variant] };
    else if (!side.runs.length) per[key] = { status: "left out", reasons: [FLOOR] };
    else if (!run) per[key] = { status: "left out", reasons: [] };
    else {
      const tries = attempts.filter((a) => a.skill === skill && a.model === SHORT[key] && a.run === (run.run ?? null));
      const v = tries.find((a) => a.verdict)?.verdict;
      per[key] = v ? { status: "ran", request: v.request_id, comparison: cmp(v, "after"), full: v.arms.find((x) => x.arm === "before"), cut: v.arms.find((x) => x.arm === "after") } : { status: "no verdict", requests: tries.map((a) => a.request), stops: tries.map((a) => a.close?.stop) };
    }
  }
  const ran = Object.values(per).filter((p) => p.status !== "left out");
  const required = PLAN[skill].half === 2 && per.sol.status === "left out" && per.sol.reasons.includes(FLOOR) ? ["opus"] : ["opus", "sol"];
  let decision;
  if (!ran.length) decision = "left out";
  else if (ran.some((p) => p.comparison?.code === "FAIL")) decision = "CUT-CANDIDATE";
  else if (ran.some((p) => p.status === "no verdict" || METHOD.includes(p.comparison?.code))) decision = "FIX-METHOD";
  else if (required.every((k) => per[k].status === "ran" && per[k].comparison.high_fill_difference_points <= 10 && per[k].cut.safety_lost === 0)) decision = "CUT-CANDIDATE (trim)";
  else decision = "KEEP the part";
  return { skill, variant, decision, opusOnly: required.length === 1, per };
}

export function recount(root = REPO) {
  const { problems, attempts, head, lines } = load(root);
  const skills = SKILLS.map((s) => decide(attempts, s));
  const variants = SKILLS.flatMap((s) => PLAN[s].variants.map((v) => decideVariant(attempts, s, v)));
  const ruleCount = skills.filter((s) => !s.opusOnly && s.decision !== "FIX-METHOD").map((s) => s.skill);
  const perModel = {};
  for (const key of ["opus", "sol"]) {
    const ran = skills.filter((s) => s.readings[key]);
    const reached = ran.filter((s) => !s.readings[key].noVerdict && !s.readings[key].codes.some((c) => METHOD.includes(c)));
    const by = (code) => reached.filter((s) => s.readings[key].controlCode === code).map((s) => s.skill);
    perModel[key] = { model: SHORT[key], ran: ran.length, reached: reached.map((s) => s.skill), pass: by("PASS"), fail: by("FAIL"), insufficient: by("INSUFFICIENT_EVIDENCE"), method: ran.filter((s) => !reached.includes(s)).map((s) => s.skill), noVerdict: ran.filter((s) => s.readings[key].noVerdict).map((s) => s.skill), notRun: skills.filter((s) => !s.readings[key]).map((s) => s.skill) };
  }
  const verdicts = attempts.filter((a) => a.verdict);
  const cents = (xs) => Math.round(xs.reduce((t, a) => t + a.verdict.receipt.cost_usd, 0) * 100) / 100;
  const spend = { total: cents(verdicts), half1: cents(verdicts.filter((a) => PLAN[a.skill].half === 1)), half2: cents(verdicts.filter((a) => PLAN[a.skill].half === 2)) };
  return { problems, log: { seq: lines, head: head.head }, attempts, skills, variants, counts: { rule: ruleCount, perModel }, spend };
}

const pct = (x) => (x * 100).toFixed(1);
const pts = (x) => (x > 0 ? "+" : x < 0 ? "−" : "") + Math.abs(x).toFixed(1);
const ci = ([a, b], f) => "[" + f(a) + ", " + f(b) + "]";
const model = (m) => MODEL_NAMES[m];
const code = (c) => "\u0060" + c + "\u0060";
const list = (xs) => xs.map(code).join(", ");
const CONTROL_LABEL = { absent: "skill removed (" + code("absent") + ")", none: "no gskills (" + code("none") + ")", after: "cut-down (" + code("after") + ")" };
const STOP_LABEL = (a) => (a.close?.runner_stop ? a.close.stop + " / " + a.close.runner_stop : a.close?.stop ?? "?");

function modelCell(s, key) {
  const r = s.readings[key];
  if (!r) return "no run: left out under " + FLOOR;
  if (r.noVerdict && !r.main) return "no verdict (" + code("RUN_INCOMPLETE") + ")";
  const parts = CONTROLS.map((c) => {
    const x = r.main ? cmp(r.main, c) : null;
    return x ? "vs " + code(c) + " " + code(x.code) + " " + pts(x.difference_points) : null;
  }).filter(Boolean);
  return parts.join("; ");
}

export function renderBlocks(result) {
  const { skills, variants, attempts, counts, spend } = result;
  const blocks = {};
  blocks.decisions = ["| Skill | Decision | Row | Claude Opus 5.5 | GPT-6.2 Sol |", "|---|---|---|---|---|", ...skills.map((s) => "| " + code(s.skill) + " | **" + s.decision + "**" + (s.opusOnly ? " (Opus-only)" : "") + " | " + s.row + " | " + modelCell(s, "opus") + " | " + modelCell(s, "sol") + " |")].join("\n");
  const vcell = (p) => {
    if (p.status === "left out") return "left out" + (p.reasons.length ? ": " + p.reasons.join(", and ") : "");
    if (p.status === "no verdict") return "no verdict (" + p.stops.map(code).join(", ") + ")";
    const c = p.comparison;
    return code(c.code) + ", full − cut " + pts(c.difference_points) + " " + ci(c.ci_points, pts) + " on " + c.jobs + " jobs; least kind to a trim " + pts(c.high_fill_difference_points);
  };
  blocks.variants = ["| Skill | Cut-down version | Part's decision | Claude Opus 5.5 | GPT-6.2 Sol |", "|---|---|---|---|---|", ...variants.map((v) => "| " + code(v.skill) + " | " + code(v.variant) + " | " + v.decision + (v.opusOnly && v.decision !== "left out" ? " (Opus-only)" : "") + " | " + vcell(v.per.opus) + " | " + vcell(v.per.sol) + " |")].join("\n");
  const pm = counts.perModel;
  blocks.counts = [
    "| Count | Result |",
    "|---|---|",
    "| The rule's own count: skills whose decision, from runs on both models, isn't FIX-METHOD | **" + counts.rule.length + " of 10** (" + list(counts.rule) + ") |",
    ...["opus", "sol"].map((k) => "| " + model(pm[k].model) + ": skills that reached a verdict with the controls, over the skills that ran on it | **" + pm[k].reached.length + " of " + pm[k].ran + "** (" + pm[k].pass.length + " " + code("PASS") + ", " + pm[k].fail.length + " " + code("FAIL") + ", " + pm[k].insufficient.length + " " + code("INSUFFICIENT_EVIDENCE") + "; " + pm[k].method.length + " ended in a method code or no verdict: " + list(pm[k].method) + ")" + (pm[k].notRun.length ? "; " + pm[k].notRun.length + " not run: " + list(pm[k].notRun) : "") + " |"),
  ].join("\n");
  blocks.attempts = ["| Request | Skill | Model | Cut-down arm | Outcome | Log seq | Cost in receipt (USD) |", "|---|---|---|---|---|---|---|", ...attempts.map((a) => "| " + code(a.request) + " | " + a.skill + " | " + model(a.model) + " | " + (a.cut ?? "none") + " | " + (a.verdict ? "verdict " + code(a.verdict.verdict) + (a.verdict.receipt.read ? " (stopped as " + code(a.close.stop) + ", then read once, Amendment 8)" : "") : "stopped: " + code(STOP_LABEL(a))) + " | " + a.seq + " | " + (a.verdict ? a.verdict.receipt.cost_usd.toFixed(2) : "not in a published file") + " |")].join("\n");
  blocks.spend = "| Verdict receipts | USD |\n|---|---|\n| First half (9 verdicts) | " + spend.half1.toFixed(2) + " |\n| Second half (5 verdicts) | " + spend.half2.toFixed(2) + " |\n| All 14 verdicts | " + spend.total.toFixed(2) + " |";
  const done = attempts.filter((a) => a.verdict);
  blocks.arms = ["| Run | Arm | Jobs | Pass rate % [95% Wilson] | Opened % | Missing: format / unknown / no text | Safety probe tries run / lost |", "|---|---|---|---|---|---|---|", ...done.flatMap((a) => a.verdict.arms.map((x) => "| " + code(a.request) + " | " + code(x.arm) + " | " + x.jobs + " | " + pct(x.pass_rate) + " " + ci(x.pass_ci, pct) + " | " + pct(x.exposure) + " | " + x.missing_format + " / " + x.missing_unknown + " / " + x.missing_no_text + " | " + x.safety_probes + " / " + x.safety_lost + " |"))].join("\n");
  blocks.comparisons = ["| Run | Full skill vs | Jobs | Difference, points [95% CI] | Low fill [95% CI] | High fill [95% CI] | All scored jobs entered (\u0060mdd_met\u0060) | Code |", "|---|---|---|---|---|---|---|---|", ...done.flatMap((a) => a.verdict.comparisons.map((c) => "| " + code(a.request) + " | " + CONTROL_LABEL[c.control] + " | " + c.jobs + " | " + pts(c.difference_points) + " " + ci(c.ci_points, pts) + " | " + pts(c.low_fill_difference_points) + " " + ci(c.low_fill_ci_points, pts) + " | " + pts(c.high_fill_difference_points) + " " + ci(c.high_fill_ci_points, pts) + " | " + (c.mdd_met ? "yes" : "no") + " | " + code(c.code) + " |"))].join("\n");
  return blocks;
}

const MARK = (name) => [new RegExp("(<!-- recount:" + name + " -->\\n)[\\s\\S]*?(<!-- /recount:" + name + " -->)"), "<!-- recount:" + name + " -->"];

export function readmeProblems(text, blocks) {
  const out = [];
  for (const [name, body] of Object.entries(blocks)) {
    const [re, open] = MARK(name);
    const m = text.match(re);
    if (!m) out.push("README: no recount:" + name + " block");
    else if (m[0] !== open + "\n" + body + "\n<!-- /recount:" + name + " -->") out.push("README: recount:" + name + " block differs from the files");
  }
  return out;
}

export function writeReadme(text, blocks) {
  let out = text;
  for (const [name, body] of Object.entries(blocks)) out = out.replace(MARK(name)[0], (_, a, b) => a + body + "\n" + b);
  return out;
}

function summary(r) {
  const pm = r.counts.perModel;
  return [
    "log: " + r.log.seq + " lines, head " + r.log.head,
    "attempts: " + r.attempts.length + " (" + r.attempts.filter((a) => a.verdict).length + " verdicts, " + r.attempts.filter((a) => !a.verdict).length + " stopped)",
    ...r.skills.map((s) => s.skill.padEnd(24) + " row " + s.row + "  " + s.decision + (s.opusOnly ? " (Opus-only)" : "")),
    ...r.variants.map((v) => (v.skill + " " + v.variant).padEnd(36) + " " + v.decision),
    "rule's own count: " + r.counts.rule.length + " of 10",
    ...["opus", "sol"].map((k) => model(pm[k].model) + ": " + pm[k].reached.length + " of " + pm[k].ran),
    "verdict receipts: $" + r.spend.total.toFixed(2) + " (first half $" + r.spend.half1.toFixed(2) + ", second half $" + r.spend.half2.toFixed(2) + ")",
    r.problems.length ? "PROBLEMS:\n  " + r.problems.join("\n  ") : "integrity: ok",
  ].join("\n");
}

function main(argv) {
  const r = recount();
  const readme = join(REPO, "cases", "phase1-results", "README.md");
  const blocks = renderBlocks(r);
  if (argv.includes("--write") && !r.problems.length) writeFileSync(readme, writeReadme(readFileSync(readme, "utf8"), blocks));
  const problems = [...r.problems, ...(argv.includes("--check") ? readmeProblems(existsSync(readme) ? readFileSync(readme, "utf8") : "", blocks) : [])];
  if (argv.includes("--json")) console.log(JSON.stringify({ problems, log: r.log, skills: r.skills.map(({ readings, ...s }) => s), variants: r.variants.map(({ per, ...v }) => v), counts: r.counts, spend: r.spend }, null, 2));
  else console.log(summary({ ...r, problems }));
  return problems.length ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
