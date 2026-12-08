import { describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FILTER_REPO_BUILD, checkFilterRepo, parseRules, run as runScrub, scanRefNames, scanRepo, unsafeSource } from "../../../skills/git-history-scrub/scripts/scrub.mjs";

const X = join(import.meta.dir, "../../../skills/git-history-scrub/scripts/scrub.mjs");
const NEEDLE = "synthetic-leaked-value-0001";
const g = (cwd, ...a) => execFileSync("git", ["-c", "user.email=test@example.com", "-c", "user.name=test", "-c", "init.defaultBranch=main", ...a], { cwd, stdio: "pipe", encoding: "utf8" });

function remote() {
  const base = mkdtempSync(join(tmpdir(), "scrub-"));
  const work = join(base, "src");
  g(base, "init", "-q", work);
  writeFileSync(join(work, "config.txt"), "key=" + NEEDLE + "\n");
  g(work, "add", ".");
  g(work, "commit", "-qm", "add config with " + NEEDLE);
  writeFileSync(join(work, "config.txt"), "key=from-env\n");
  g(work, "commit", "-qam", "read key from env");
  g(base, "clone", "-q", "--bare", work, join(base, "remote.git"));
  const rules = join(base, "rules.txt");
  writeFileSync(rules, "# test rule\n" + NEEDLE + "==>REDACTED\n");
  chmodSync(rules, 0o600);
  return { base, work, remote: join(base, "remote.git"), rules };
}

const filterRepoReady = checkFilterRepo().ok;

describe("git-history-scrub", () => {
  test("rules: literals only, no short or self-containing rules", () => {
    expect(parseRules("# c\n\nlong-secret-1\nother-secret==>X\n").rules.map((r) => [r.literal, r.replacement])).toEqual([["long-secret-1", "***REMOVED***"], ["other-secret", "X"]]);
    expect(parseRules("regex:abc.*\n").errors[0]).toMatch(/literal/);
    expect(parseRules("abc\n").errors[0]).toMatch(/shorter/);
    expect(parseRules("secret-xyz==>secret-xyz!\n").errors[0]).toMatch(/replacement/);
    expect(parseRules("secret-space \n").errors[0]).toMatch(/whitespace/);
    expect(parseRules("  indented-secret\n").errors[0]).toMatch(/whitespace/);
  });

  test("reads git-filter-repo's literal: prefix and splits at the last ==>", () => {
    expect(parseRules("literal:long-secret-1\n").rules[0].literal).toBe("long-secret-1");
    expect(parseRules("a==>b-secret==>X\n").rules[0]).toMatchObject({ literal: "a==>b-secret", replacement: "X" });
  });

  test("refuses credentials in the source address", () => {
    expect(unsafeSource("https://abc123@example.com/o/r.git")).toMatch(/credentials/);
    expect(unsafeSource("https://" + ["user", "pw"].join(":") + "@example.com/r.git")).toMatch(/credentials/);
    expect(unsafeSource("https://example.com/o/r.git")).toBeNull();
    expect(unsafeSource("git@example.com:o/r.git")).toBeNull();
    expect(unsafeSource("ssh://git@example.com/o/r.git")).toBeNull();
    expect(unsafeSource("https://example.com/o/r.git?access_token=abc")).toMatch(/credentials/);
    expect(unsafeSource("--upload-pack=touch x")).toMatch(/option/);
    expect(unsafeSource("-uexample")).toMatch(/option/);
  });

  test("counts objects holding a secret without printing it", async () => {
    const r = remote();
    const hits = await scanRepo(r.remote, parseRules(NEEDLE + "\n").rules);
    expect(hits[0].objects).toBe(2);
    expect(hits[0].byType).toEqual({ blob: 1, commit: 1 });
    const out = spawnSync("node", [X, "count", "--rules", r.rules, "--repo", r.work], { encoding: "utf8" });
    expect(out.status).toBe(1);
    expect(out.stdout + out.stderr).not.toContain(NEEDLE);
  });

  test("refuses a readable rules file, a secret on the command line and a push without a rewrite", () => {
    const r = remote();
    chmodSync(r.rules, 0o644);
    const loose = spawnSync("node", [X, "count", "--rules", r.rules, "--repo", r.work], { encoding: "utf8" });
    expect(loose.status).toBe(2);
    expect(loose.stderr).toMatch(/chmod 600/);
    expect(spawnSync("node", [X, "count", "--secret", NEEDLE]).status).toBe(2);
    expect(spawnSync("node", [X, "push", "--work", join(r.base, "w")], { encoding: "utf8" }).stderr).toMatch(/made by rewrite/);
    chmodSync(r.rules, 0o600);
    const reuse = spawnSync("node", [X, "rewrite", "--rules", r.rules, "--source", r.remote, "--work", r.work], { encoding: "utf8" });
    expect(reuse.status).toBe(2);
    expect(reuse.stderr).toMatch(/new or empty/);
  });

  test("refuses the wrong git-filter-repo build", () => {
    const r = remote();
    const fake = join(r.base, "fake-filter-repo");
    writeFileSync(fake, "#!/bin/sh\necho 0000deadbeef\n");
    chmodSync(fake, 0o755);
    const out = spawnSync("node", [X, "rewrite", "--rules", r.rules, "--source", r.remote, "--work", join(r.base, "w")], { encoding: "utf8", env: { ...process.env, GSKILLS_FILTER_REPO: fake } });
    expect(out.status).toBe(2);
    expect(out.stderr).toMatch(/2\.47\.0/);
  });

  test.skipIf(!filterRepoReady)("rewrite, refuse a moved remote, push only with yes, verify from a fresh clone", () => {
    const r = remote();
    const w = join(r.base, "w");
    const run = (...a) => spawnSync("node", [X, ...a], { encoding: "utf8" });
    const rw = run("rewrite", "--rules", r.rules, "--source", r.remote, "--work", w);
    expect(rw.status).toBe(0);
    expect(JSON.parse(rw.stdout).clean).toBe(true);
    expect(readFileSync(join(w, "scrub.status"), "utf8")).not.toContain(NEEDLE);
    expect(run("push", "--work", w).status).toBe(3);
    g(r.work, "--git-dir", join(w, "repo.git"), "tag", "unscanned");
    expect(run("push", "--work", w, "--yes").stderr).toMatch(/changed after its scan/);
    g(r.work, "--git-dir", join(w, "repo.git"), "tag", "-d", "unscanned");
    expect(run("verify", "--rules", r.rules, "--work", w).status).toBe(1);
    g(r.work, "push", "-q", r.remote, "HEAD:refs/heads/late");
    const late = run("push", "--work", w, "--yes");
    expect(late.status).toBe(2);
    expect(late.stderr).toMatch(/remote changed/);
    g(r.work, "push", "-q", r.remote, ":refs/heads/late");
    expect(run("push", "--work", w, "--yes").status).toBe(0);
    expect(run("verify", "--rules", r.rules, "--work", w).status).toBe(0);
    expect(statSync(w).mode & 0o077).toBe(0);
    g(r.work, "push", "-q", r.remote, "HEAD:refs/heads/other");
    const moved = run("push", "--work", w, "--yes");
    expect(moved.status).toBe(2);
    expect(moved.stderr).toMatch(/remote changed/);
  });

  test("plain-git scanRefNames, refFilter scoping, and verify state/diagnostic guards work without git-filter-repo", async () => {
    const base = mkdtempSync(join(tmpdir(), "scrub-plain-"));
    const workSrc = join(base, "src");
    g(base, "init", "-q", workSrc);
    writeFileSync(join(workSrc, "clean.txt"), "hello\n");
    g(workSrc, "add", ".");
    g(workSrc, "commit", "-qm", "clean initial commit");
    // Add an object reachable only from refs/notes/extra carrying NEEDLE
    const secretBlob = execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: workSrc, input: "token=" + NEEDLE + "\n", encoding: "utf8" }).trim();
    const headSha = g(workSrc, "rev-parse", "HEAD").trim();
    g(workSrc, "update-ref", "refs/notes/extra", secretBlob);
    const bare = join(base, "bare.git");
    g(base, "clone", "-q", "--mirror", workSrc, bare);
    const rulesFile = join(base, "rules.txt");
    writeFileSync(rulesFile, NEEDLE + "==>REDACTED\n", { mode: 0o600 });
    chmodSync(rulesFile, 0o600);
    const { rules } = parseRules(readFileSync(rulesFile, "utf8"));

    // refFilter scopes out refs/notes/extra while full scan finds it
    const fullHits = await scanRepo(bare, rules);
    const btHits = await scanRepo(bare, rules, { refFilter: ["--branches", "--tags"] });
    expect(fullHits[0].objects).toBeGreaterThan(0);
    expect(btHits[0].objects).toBe(0);

    // scanRefNames flags a secret embedded in a branch ref name
    const namedBare = join(base, "named.git");
    g(base, "clone", "-q", "--mirror", bare, namedBare);
    g(base, "--git-dir", namedBare, "update-ref", "refs/heads/feat-" + NEEDLE, headSha);
    expect(scanRefNames(namedBare, rules)).toEqual([{ rule: 1, refs: 1 }]);

    // verify guards: rules fingerprint mismatch, alternate --source without --diagnostic, and --diagnostic host_only_refs_note + ok=false
    const wdir = join(base, "work");
    mkdirSync(wdir, { mode: 0o700 });
    writeFileSync(join(wdir, ".gskills-scrub"), "work folder of git-history-scrub\n", { mode: 0o600 });
    const otherRules = join(base, "other-rules.txt");
    writeFileSync(otherRules, "different-value==>REDACTED\n", { mode: 0o600 });
    chmodSync(otherRules, 0o600);
    const rulesSha = createHash("sha256").update(rules.map((r) => r.literal + "==>" + r.replacement).sort().join("\n")).digest("hex");
    writeFileSync(join(wdir, "state.json"), JSON.stringify({ source: bare, rules_sha256: rulesSha, clean: true }), { mode: 0o600 });

    await expect(runScrub("verify", { rules: otherRules, work: wdir })).rejects.toThrow(/does not match/);
    await expect(runScrub("verify", { rules: rulesFile, work: wdir, source: namedBare })).rejects.toThrow(/differs from the rewritten remote/);

    const diag = await runScrub("verify", { rules: rulesFile, work: wdir, diagnostic: true });
    expect(diag.ok).toBe(false);
    expect(diag.diagnostic).toBe(true);
    expect(diag.clean).toBe(false);
    expect(diag.branches_and_tags_clean).toBe(true);
    expect(diag.host_only_refs_note).toMatch(/outside refs\/heads/);

    // Legacy state.json without rules_sha256 cannot certify ok: true
    writeFileSync(join(wdir, "state.json"), JSON.stringify({ source: bare, clean: true }), { mode: 0o600 });
    await expect(runScrub("verify", { rules: rulesFile, work: wdir })).rejects.toThrow(/no rules_sha256/);
    const legacyDiag = await runScrub("verify", { rules: rulesFile, work: wdir, diagnostic: true });
    expect(legacyDiag.ok).toBe(false);
    expect(legacyDiag.diagnostic).toBe(true);

    // canonicalSource preserves user-less scp-style SSH aliases while resolving local paths
    const { canonicalSource } = await import("../../../skills/git-history-scrub/scripts/scrub.mjs");
    expect(canonicalSource("gh-work:org/repo.git")).toBe("gh-work:org/repo.git");
    expect(canonicalSource("code.example.com:org/repo.git")).toBe("code.example.com:org/repo.git");
    expect(canonicalSource("git@example.com:org/repo.git")).toBe("git@example.com:org/repo.git");
    expect(canonicalSource("./local-repo")).not.toBe("./local-repo");
  });
});
