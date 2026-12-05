import { execFile } from "node:child_process";

function defaultRun(file, args, { cwd, timeoutMs = 120000 } = {}) {
  return new Promise((done) => execFile(file, args, { cwd, timeout: timeoutMs }, (err, stdout, stderr) => done({ code: err ? (err.code ?? 1) : 0, stdout: String(stdout), stderr: String(stderr) })));
}

export function webUrlFromRemote(remote) {
  const r = String(remote || "").trim();
  if (/^ssh:\/\//i.test(r)) {
    try {
      const u = new URL(r);
      const path = u.pathname.replace(/^\/+/, "").replace(/\.git\/?$/, "").replace(/\/+$/, "");
      return path ? "https://" + u.hostname + "/" + path : null;
    } catch { return null; }
  }
  let m = /^git@([^:/]+):(.+?)(?:\.git)?\/?$/.exec(r);
  if (m) return "https://" + m[1] + "/" + m[2];
  m = /^https?:\/\/(?:[^@/]+@)?([^/]+)\/(.+?)(?:\.git)?\/?$/.exec(r);
  if (m) return "https://" + m[1] + "/" + m[2];
  return null;
}

export function blobUrl(webUrl, commit, path) {
  const encoded = path.split("/").map(encodeURIComponent).join("/");
  const sep = /^https:\/\/gitlab\./.test(webUrl) ? "/-/blob/" : /^https:\/\/bitbucket\.org\//.test(webUrl) ? "/src/" : "/blob/";
  return webUrl + sep + commit + "/" + encoded;
}

export async function fileLinks({ repo, files, webUrl, run = defaultRun }) {
  const git = (args) => run("git", ["-C", repo, ...args]);
  const head = await git(["rev-parse", "HEAD"]);
  if (head.code !== 0) return { ok: false, error: repo + " is not a git checkout with a commit" };
  let base = webUrl;
  if (!base) {
    const remote = await git(["config", "--get", "remote.origin.url"]);
    base = remote.code === 0 ? webUrlFromRemote(remote.stdout) : null;
    if (!base) return { ok: false, error: "the checkout has no origin remote with a web address; pass webUrl" };
  }
  const commit = head.stdout.trim();
  const links = [];
  for (const file of files) {
    const listed = await git(["ls-tree", "-z", "--full-name", "HEAD", "--", file]);
    const found = listed.code === 0 ? listed.stdout.split("\0").filter(Boolean).map((e) => /^\d+ (\w+) \w+\t(.*)$/s.exec(e)) : [];
    if (found.length !== 1 || found[0]?.[1] !== "blob") return { ok: false, error: "not a single file in the latest commit: " + file };
    const path = found[0][2];
    links.push({ file, path, url: blobUrl(base.replace(/\/+$/, ""), commit, path) });
  }
  return { ok: true, commit, links };
}

export async function commitAndLink({ repo, message, files, webUrl, run = defaultRun }) {
  if (!Array.isArray(files) || files.length === 0) return { ok: false, error: "name the files to commit; nothing else in the checkout is committed" };
  if (!message || !String(message).trim()) return { ok: false, error: "a commit message is required" };
  const r = await run("gbrain", ["git", "commit-push", "--path", repo, "-m", String(message), "--", ...files], { cwd: repo });
  if (r.code === "ENOENT") return { ok: false, missing: "gbrain", error: "GBrain is not installed; gskills needs it to commit notes" };
  if (r.code !== 0) return { ok: false, error: "gbrain git commit-push failed: " + (r.stderr.trim().split("\n").slice(-3).join(" ") || "exit " + r.code) };
  return fileLinks({ repo, files, webUrl, run });
}
