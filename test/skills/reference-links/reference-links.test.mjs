import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkFormat, hasCredential } from "../../../skills/reference-links/scripts/check-format.mjs";
import { buildBlobUrl, checkRemoteClean, normalizeWebBase, verifiedFileLinks } from "../../../skills/reference-links/scripts/file-links.mjs";

describe("reference-links check-format", () => {
  test("passes valid Markdown, nested brackets, Slack links, inline code, and HTML anchors", () => {
    const draft = [
      "- [HTTP [RFC 9110] spec](https://httpwg.org/specs/rfc9110.html)",
      "- <https://realsite.org/post/1|Quarterly launch review>",
      "- Run `curl https://realsite.org/api/v1/health` locally",
      '- See <a href="https://realsite.org/docs">Developer guide</a>',
      "- [Docs][ref1]",
      "",
      "[ref1]: https://realsite.org/docs",
    ].join("\n");
    expect(checkFormat(draft)).toEqual({ ok: true, bare_url_lines: [], credential_lines: [], weak_label_lines: [] });
  });

  test("catches bare URLs, www hosts, escaped Slack pipes, blank/raw-URL labels, and weak labels", () => {
    const draft = [
      "Bare: https://realsite.org/page",
      "WWW: www.realsite.org/page",
      "Escaped: <https://realsite.org/a\\|Title>",
      "Blank: <https://realsite.org/a|   >",
      "RawLabel: <https://realsite.org/a|https://realsite.org/a>",
      "WeakMD: [click here](https://realsite.org/a)",
      "WeakSlack: <https://realsite.org/a|source>",
    ].join("\n");
    const r = checkFormat(draft);
    expect(r.ok).toBe(false);
    expect(r.bare_url_lines).toEqual([1, 2, 3, 4, 5]);
    expect(r.weak_label_lines).toEqual([6, 7]);
  });

  test("scans fenced code blocks for credentials and catches anchored/malformed secret keys", () => {
    const draft = [
      "```text",
      "Share <https://realsite.org/doc?api_key=abc123&jwt=eyJ123|Report>",
      "```",
      "Malformed: https://realsite.org:99999/x?session_id=sid_99",
    ].join("\n");
    const r = checkFormat(draft);
    expect(r.ok).toBe(false);
    expect(r.credential_lines).toEqual([2, 4]);
    expect(hasCredential("https://realsite.org/x?bearer=tok")).toBe(true);
    expect(hasCredential("https://realsite.org:99999/x?code=oauth1")).toBe(true);
  });
});

describe("reference-links file-links", () => {
  test("rejects credentialed or non-http --web-url values", () => {
    expect(checkRemoteClean("https://bot:PAT@code.example/org/notes", { requireHttp: true, rejectUserinfo: true }).ok).toBe(false);
    expect(checkRemoteClean("javascript:alert(1)", { requireHttp: true, rejectUserinfo: true }).ok).toBe(false);
    expect(checkRemoteClean("https://code.example/org/notes?token=1", { requireHttp: true, rejectUserinfo: true }).ok).toBe(false);
  });

  test("verifies containment on target remote only and refuses dirty worktree files", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rl-git-"));
    try {
      const bareOrigin = join(dir, "origin.git");
      const bareFork = join(dir, "fork.git");
      const repo = join(dir, "repo");
      execFileSync("git", ["init", "--bare", bareOrigin]);
      execFileSync("git", ["init", "--bare", bareFork]);
      execFileSync("git", ["init", repo]);
      execFileSync("git", ["-C", repo, "config", "user.name", "Test"]);
      execFileSync("git", ["-C", repo, "config", "user.email", "test@example.org"]);
      execFileSync("git", ["-C", repo, "remote", "add", "origin", bareOrigin]);
      execFileSync("git", ["-C", repo, "remote", "add", "fork", bareFork]);
      writeFileSync(join(repo, "note.md"), "# Note\n");
      execFileSync("git", ["-C", repo, "add", "note.md"]);
      execFileSync("git", ["-C", repo, "commit", "-m", "init"]);
      // Push ONLY to fork, not origin -> origin check must fail!
      execFileSync("git", ["-C", repo, "push", "fork", "HEAD:refs/heads/main"]);
      execFileSync("git", ["-C", repo, "remote", "set-url", "origin", "https://code.example/org/notes.git"]);
      const unpushedOrigin = await verifiedFileLinks({ repo, files: ["note.md"] });
      expect(unpushedOrigin.ok).toBe(false);
      expect(unpushedOrigin.unpushed).toBe(true);

      // Push to real bare origin, then switch origin URL to HTTPS web host and test clean vs dirty
      execFileSync("git", ["-C", repo, "remote", "set-url", "origin", bareOrigin]);
      execFileSync("git", ["-C", repo, "push", "origin", "HEAD:refs/heads/main"]);
      execFileSync("git", ["-C", repo, "remote", "set-url", "origin", "https://user:secret@code.example/org/notes.git"]);
      const clean = await verifiedFileLinks({ repo, files: ["note.md"] });
      expect(clean.ok).toBe(true);
      expect(clean.links[0].url).toMatch(/^https:\/\/code\.example\/org\/notes\/blob\/[0-9a-f]{40}\/note\.md$/);
      expect(clean.links[0].url).not.toContain("secret");

      // Credentialed --web-url must be rejected
      const badWeb = await verifiedFileLinks({ repo, files: ["note.md"], webUrl: "https://bot:PAT@code.example/org/notes" });
      expect(badWeb.ok).toBe(false);

      // Dirty worktree file must be refused
      writeFileSync(join(repo, "note.md"), "# Modified locally\n");
      const dirty = await verifiedFileLinks({ repo, files: ["note.md"] });
      expect(dirty.ok).toBe(false);
      expect(dirty.dirty).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("loop-3: checks HTML anchors, ref-style weak labels, code-span creds, hostname-only forge, and --web-url mismatch", async () => {
    const htmlWeak = checkFormat('See <a href="https://news.example/story">here</a> and [link][ref]\n\n[ref]: https://news.example/story\n');
    expect(htmlWeak.ok).toBe(false);
    expect(htmlWeak.weak_label_lines).toEqual([1]);
    const htmlBlank = checkFormat('Bad <a href="https://news.example/story">   </a> and `https://u:p@secret.example/a`\n');
    expect(htmlBlank.bare_url_lines).toEqual([1]);
    expect(htmlBlank.credential_lines).toEqual([1]);
    const rawCred = checkFormat("https://news.example/p?token=tok123&next=1\n");
    expect(rawCred.credential_lines).toEqual([1]);
    const nonCred = checkFormat("https://news.example/p?author_key=abc&my_token_note=ok\n");
    expect(nonCred.credential_lines).toEqual([]);
    const ghBase = normalizeWebBase("https://github.com/org/gitlab-tools.git");
    expect(buildBlobUrl(ghBase, "abc1234", "README.md")).toBe("https://github.com/org/gitlab-tools/blob/abc1234/README.md");
    // Post-L3: opening fence header credential scan
    const fenceHdr = checkFormat("```bash https://realsite.org/api?api_key=sk_live_fence\necho hi\n```\n");
    expect(fenceHdr.credential_lines).toEqual([1]);

    // Review-fix: push-only URL does not satisfy --web-url containment, and --remote fetch URL mismatch is rejected
    const d2 = mkdtempSync(join(tmpdir(), "rl-push-"));
    try {
      const bare = join(d2, "up.git");
      const r2 = join(d2, "repo");
      execFileSync("git", ["init", "--bare", bare]);
      execFileSync("git", ["init", r2]);
      execFileSync("git", ["-C", r2, "config", "user.name", "Test"]);
      execFileSync("git", ["-C", r2, "config", "user.email", "test@example.org"]);
      execFileSync("git", ["-C", r2, "remote", "add", "origin", bare]);
      writeFileSync(join(r2, "a.md"), "# A\n");
      execFileSync("git", ["-C", r2, "add", "a.md"]);
      execFileSync("git", ["-C", r2, "commit", "-m", "init"]);
      execFileSync("git", ["-C", r2, "push", "origin", "HEAD:refs/heads/main"]);
      execFileSync("git", ["-C", r2, "remote", "set-url", "origin", "https://github.com/upstream/notes.git"]);
      execFileSync("git", ["-C", r2, "remote", "set-url", "--push", "origin", "https://github.com/myfork/notes.git"]);
      const pushOnly = await verifiedFileLinks({ repo: r2, files: ["a.md"], webUrl: "https://github.com/myfork/notes" });
      expect(pushOnly.ok).toBe(false);
      const mismatchExplicit = await verifiedFileLinks({ repo: r2, files: ["a.md"], remote: "origin", webUrl: "https://github.com/myfork/notes" });
      expect(mismatchExplicit.ok).toBe(false);
      // Pass 2 review-fix: split fetch/push remote rejects upstream URL claim too; partial-clone filter works via git config
      const splitUpstream = await verifiedFileLinks({ repo: r2, files: ["a.md"], webUrl: "https://github.com/upstream/notes" });
      expect(splitUpstream.ok).toBe(false);
      execFileSync("git", ["-C", r2, "config", "--unset", "remote.origin.pushurl"]);
      execFileSync("git", ["-C", r2, "config", "remote.origin.partialclonefilter", "blob:none"]);
      const partialOk = await verifiedFileLinks({ repo: r2, files: ["a.md"], webUrl: "https://github.com/upstream/notes" });
      expect(partialOk.ok).toBe(true);
    } finally {
      rmSync(d2, { recursive: true, force: true });
    }
  });
});
