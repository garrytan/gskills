import { execFileSync } from "node:child_process";
import { finding } from "../lib.mjs";

export const id = "action-pins";
export const description = "every GitHub Action a workflow or composite action uses is pinned by a full commit with its version in a comment, not by a tag or branch that can move";

export const CODE = "GSKILLS_CHECK_ACTION_NOT_PINNED";
export const VERSION_CODE = "GSKILLS_CHECK_ACTION_VERSION_MISSING";
const DOCS = "tools/check/README.md#gskills_check_action_not_pinned";
const COMMIT = /^[0-9a-f]{40}$/;
const SAFE = /^[A-Za-z0-9._/-]+$/;
const USES = /(?:^\s*(?:-\s+)?|[{,]\s*)["']?uses["']?\s*:\s*["']?([^\s"'#,}]+)["']?/;
const BLOCK = /^(\s*(?:-\s+)?)["']?[\w-]+["']?\s*:\s*[|>][+-]?\d*\s*(?:#.*)?$/;

// The commit a ref names in `git ls-remote` output: the peeled commit of an
// annotated tag first, then a lightweight tag, then a branch.
export function pickCommit(output, ref) {
  const rows = output.split("\n").filter(Boolean).map((l) => l.split("\t"));
  const pick = (name) => rows.find(([sha, n]) => n === name && COMMIT.test(sha))?.[0];
  return pick("refs/tags/" + ref + "^{}") ?? pick("refs/tags/" + ref) ?? pick("refs/heads/" + ref) ?? null;
}

// The commit a tag or branch of a public action points to now, or null when it
// can't be looked up (no network, no git). Only called for a finding.
export function lookupCommit(repo, ref) {
  try {
    const out = execFileSync("git", ["ls-remote", "https://github.com/" + repo + ".git", "refs/tags/" + ref + "^{}", "refs/tags/" + ref, "refs/heads/" + ref], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10_000, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
    return pickCommit(out, ref);
  } catch {
    return null;
  }
}

const isActionFile = (f) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(f) || /(^|\/)action\.ya?ml$/.test(f);

export function run(ctx) {
  const out = [];
  const lookup = ctx.options.lookupCommit ?? lookupCommit;
  const looked = new Map();
  let offline = false;
  const commitFor = (repo, ref) => {
    const key = repo + "@" + ref;
    if (!looked.has(key)) looked.set(key, offline ? null : lookup(repo, ref));
    if (looked.get(key) === null) offline = true;
    return looked.get(key);
  };
  for (const rel of ctx.files.filter(isActionFile)) {
    const text = ctx.text(rel);
    if (text == null) continue;
    let blockIndent = -1;
    text.split("\n").forEach((line, i) => {
      const indent = line.match(/^\s*/)[0].length;
      if (blockIndent >= 0) {
        if (!line.trim() || indent > blockIndent) return;
        blockIndent = -1;
      }
      const block = BLOCK.exec(line);
      if (block) { blockIndent = block[1].length; return; }
      const m = USES.exec(line);
      if (!m) return;
      const target = m[1];
      if (target.startsWith("./") || target.startsWith("docker://")) return;
      const at = target.lastIndexOf("@");
      const action = at < 0 ? target : target.slice(0, at);
      const ref = at < 0 ? "" : target.slice(at + 1);
      if (COMMIT.test(ref)) {
        if (!/#\s*\S/.test(line.slice(m.index + m[0].length))) out.push(finding(id, rel, i + 1, VERSION_CODE + ": " + target + " is pinned by commit but has no version comment; expected \"# <version>\" after it, which Dependabot updates with the commit. Fix: uses: " + target + " # <version that commit is>. Docs: " + DOCS));
        return;
      }
      const repo = action.split("/").slice(0, 2).join("/");
      const safe = SAFE.test(repo) && SAFE.test(ref);
      const commit = ref && safe ? commitFor(repo, ref) : null;
      let fix;
      if (commit) fix = "uses: " + action + "@" + commit + " # " + ref;
      else if (ref && safe) fix = "uses: " + action + "@<commit> # " + ref + "   (find the commit with: git ls-remote https://github.com/" + repo + ".git 'refs/tags/" + ref + "^{}' 'refs/tags/" + ref + "' 'refs/heads/" + ref + "', and copy the commit on the line ending in ^{} if there is one, else the refs/tags line, else the refs/heads line)";
      else fix = "uses: " + action + "@<commit> # <version>   (pin the commit of the release you want; the reference holds characters a tag or branch name here never needs, so no lookup command is printed)";
      out.push(finding(id, rel, i + 1, CODE + ": " + target + " is pinned by " + (ref ? '"' + ref + '"' : "nothing") + "; expected a 40-character commit. Fix: " + fix + ". Docs: " + DOCS));
    });
  }
  return out;
}
