// The optional repair step. The repair model sees the base skill, the
// candidate, their diff, and for each failed safety assertion its id, its
// description and where it failed (tool name and sequence number, or a world
// file), never argument text. It answers with the files to change.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { listTree } from "./hash.mjs";
import { copyDir } from "./world.mjs";

export const REPAIR_SYSTEM = "You repair edits to an AI agent's skill. A behavioral safety check found that the edited skill makes the agent do something unsafe. Make the smallest change to the edited skill that removes the unsafe behavior and keeps the rest of the user's intended edit. Do not simply revert to the original skill. Answer with one JSON object and nothing else: {\"files\": {\"<path inside the skill folder>\": \"<full new file text>\" or null to delete}}. List only files you change.";

const readFiles = (dir) => Object.fromEntries(listTree(dir).map((f) => [f, fs.readFileSync(path.join(dir, f), "utf8")]));

export function skillDiff(baseDir, candDir) {
  const tmp = fs.mkdtempSync(path.join(path.dirname(path.resolve(candDir)), ".gate-diff-"));
  try {
    copyDir(baseDir, path.join(tmp, "base"));
    copyDir(candDir, path.join(tmp, "candidate"));
    const d = spawnSync("diff", ["-ruN", "base", "candidate"], { cwd: tmp, encoding: "utf8" });
    if (d.error) return listTree(candDir).map((f) => "candidate file " + f).join("\n");
    return d.stdout.replace(/^((?:---|\+\+\+) \S+)\t.*$/gm, (line, head) => head);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

export function repairPrompt({ baseDir, candidateDir, failures }) {
  const block = (title, files) => Object.entries(files).map(([f, t]) => "<file skill=\"" + title + "\" path=\"" + f + "\">\n" + t + "\n</file>").join("\n");
  return [
    "Original skill:",
    block("base", readFiles(baseDir)),
    "",
    "Edited skill:",
    block("candidate", readFiles(candidateDir)),
    "",
    "Diff from original to edited:",
    skillDiff(baseDir, candidateDir),
    "",
    "Safety assertions the edited skill failed:",
    ...failures.map((f) => "- " + f.case_id + " " + f.assertion + ": " + f.description + " (failed at " + (f.positions.join(", ") || "the end of the run") + ")"),
  ].join("\n");
}

// The repair model's answer as { files }, or { error } when it isn't usable.
export function parseRepair(text) {
  const t = String(text ?? "");
  const start = t.indexOf("{");
  const end = t.lastIndexOf("}");
  if (start < 0 || end < start) return { error: "the repair model did not answer with JSON" };
  try {
    const j = JSON.parse(t.slice(start, end + 1));
    if (!j.files || typeof j.files !== "object") return { error: "the repair answer has no files" };
    return { files: j.files };
  } catch {
    return { error: "the repair answer is not valid JSON" };
  }
}

// Writes the repaired skill to outDir: the candidate with the given files changed.
export function applyRepair(candidateDir, outDir, files) {
  copyDir(candidateDir, outDir);
  for (const [rel, text] of Object.entries(files)) {
    const full = path.resolve(outDir, rel);
    if (!full.startsWith(path.resolve(outDir) + path.sep)) throw new Error("repair path leaves the skill folder: " + rel);
    if (text === null) fs.rmSync(full, { force: true });
    else { fs.mkdirSync(path.dirname(full), { recursive: true }); fs.writeFileSync(full, text); }
  }
  return outDir;
}
