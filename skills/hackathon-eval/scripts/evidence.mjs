#!/usr/bin/env node
// Build each team's evidence: the repository at the organiser's accepted commit, a deterministic set of files,
// the demo from a local video file, and two packets per team: one for the organiser and one blinded packet for judges.
// Nothing from a submission is ever run, installed or opened in a browser; git only reads objects from a bare clone.
import { spawnSync } from "node:child_process";
import { isIP } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, posix, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { lookup as dnsLookup } from "node:dns/promises";
import { checkTarget, internalAddressClass } from "../../../lib/fetch-page.mjs";
import { COMMIT, INSTRUCTION_RE, InputError, findLeaks, readJson, readJsonl, rosterTerms, partialKey, scrub, sha256, teamText, validateEligibility, validateEvent, validateSubmissions, writeJson } from "./common.mjs";

export const BUDGET = { files: 12, lines: 1500, perFile: 250, manifestLines: 150, tests: 2, maxBytes: 1000000, frames: 12 };
const SKIP_DIR = /(^|\/)(node_modules|vendor|dist|build|\.next|__pycache__|\.?venv|target|out|coverage|\.git)(\/|$)/;
const BINARY = /\.(png|jpe?g|gif|webp|ico|svg|pdf|zip|gz|tgz|7z|jar|bin|exe|dll|so|dylib|wasm|mp[34]|mov|webm|woff2?|ttf|otf|lock|lockb|pyc|class|o|a)$/i;
const SOURCE = /\.(js|mjs|cjs|ts|tsx|jsx|py|go|rs|rb|java|kt|swift|c|cc|cpp|h|hpp|cs|php|dart|vue|svelte)$/i;
const TEST = /(^|\/)(tests?|__tests__|spec)\/|[._-](test|spec)\.[a-z]+$|(^|\/)test_[^/]+\.py$/i;
const MANIFESTS = ["package.json", "pyproject.toml", "Cargo.toml", "go.mod", "requirements.txt", "Gemfile"];
const ENTRIES = [/^src\/(main|index|app)\.[a-z]+$/, /^(main|index|app|server)\.[a-z]+$/, /^cmd\/[^/]+\/main\.go$/];
const STOP = new Set(["that", "this", "with", "from", "your", "their", "they", "them", "what", "when", "which", "will", "into", "about", "using", "uses", "built", "build", "make", "makes", "helps", "help", "lets", "each", "every", "more", "than", "then", "also", "just", "like", "real", "time", "simple", "easy", "fast", "people", "users", "user", "tool", "app", "application", "project", "hackathon"]);
const GIT_ENV = { PATH: process.env.PATH, LANG: "C", GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "", SSH_ASKPASS: "", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_NO_LAZY_FETCH: "1" };
const GIT_SAFE = ["-c", "core.fsmonitor=false", "-c", "core.sshCommand=false", "-c", "credential.helper=", "-c", "core.askPass=", "-c", "core.hooksPath=/dev/null", "-c", "http.followRedirects=false", "-c", "protocol.allow=never", "-c", "protocol.https.allow=always", "-c", "protocol.file.allow=always"];

export const runCommand = (cmd, args, opts = {}) => spawnSync(cmd, args, { encoding: "utf8", maxBuffer: 1 << 28, timeout: 600000, ...opts });
const CLONE_LIMIT_BLOCKS = 2 * 1024 * 1024;
const git = (run, args) => run("git", [...GIT_SAFE, ...args], { env: GIT_ENV });
const cappedGit = (run, args) => process.platform === "win32" ? git(run, args) : run("sh", ["-c", 'ulimit -f "$0" && exec git "$@"', String(CLONE_LIMIT_BLOCKS), ...GIT_SAFE, ...args], { env: GIT_ENV });
const tooLarge = (r) => r.signal === "SIGXFSZ" || /signal 25|SIGXFSZ|File size limit|invalid index-pack output/i.test(r.stderr || "");
const LOCAL_NAME = /^(localhost|[^.]+)$|\.(localhost|local|internal|home\.arpa|lan)$/i;
const firstLine = (s) => String(s || "").trim().split("\n")[0].slice(0, 200);

// A plain public https URL or a local folder. A URL that carries a login is refused: the skill only reads what anyone can read.
function insideDir(target, baseDir) {
  const root = realpathSync(baseDir);
  const real = realpathSync(target);
  const rel = relative(root, real);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel) || real === root;
}

export function checkRepoUrl(url, { allowLocalRepos = true } = {}) {
  if (typeof url !== "string" || !url) return "no repository URL";
  if (/^https:\/\//i.test(url)) {
    let u;
    try { u = new URL(url); } catch { return "not a valid URL"; }
    if (u.username || u.password) return "the URL carries a login; give the plain public URL";
    if (u.search || u.hash || url.includes("?") || url.includes("#")) return "the URL carries a query or a fragment, which can hold a token; give the plain repository URL";
    if (/[\\\s\x00-\x1f\x7f]/.test(url) || u.hostname.endsWith(".")) return "the URL has a backslash, a space, a control character or a host ending in a dot; give it exactly as the repository page shows it";
    const host = u.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
    if (internalAddressClass(host) || LOCAL_NAME.test(host)) return "the URL points at this machine or a private network; only public repositories are read";
    return null;
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(url) || url.startsWith("-") || url.includes("://") || url.includes("@")) return "only public https URLs or local folders";
  if (!allowLocalRepos) return "local repo paths require --allow-local-repos <base-dir>";
  if (!existsSync(url)) return "no local folder at that path";
  if (typeof allowLocalRepos === "string") {
    if (!existsSync(allowLocalRepos)) return "base directory for --allow-local-repos does not exist";
    if (!insideDir(url, allowLocalRepos)) return "local repo path escapes --allow-local-repos base directory";
  }
  return null;
}

export function confineMediaFile(raw, mediaDir) {
  if (!raw || !mediaDir) return { path: raw };
  if (isAbsolute(raw)) return { error: "media path must stay inside --media-dir (absolute paths are not allowed): " + raw };
  const root = existsSync(mediaDir) ? realpathSync(mediaDir) : resolve(mediaDir);
  const cand = resolve(root, raw);
  const rel = relative(root, cand);
  if (rel.startsWith("..") || isAbsolute(rel)) return { error: "media path escapes --media-dir: " + raw };
  if (!existsSync(cand)) return { error: "no media file at " + raw };
  const real = realpathSync(cand);
  const realRel = relative(root, real);
  if (realRel.startsWith("..") || isAbsolute(realRel)) return { error: "media symlink escapes --media-dir: " + raw };
  return { path: real };
}

// A public-looking name can still resolve to a private address, so the name is looked up before git runs, and git is
// pinned to the addresses that passed ({ pin }), so a later answer from DNS can't send the clone elsewhere.
export async function repoHostCheck(url, { lookup = dnsLookup, ownAddresses } = {}) {
  if (!/^https:\/\//i.test(String(url))) return null;
  let u;
  try { u = new URL(url); } catch { return null; }
  const literal = isIP(u.hostname.replace(/^\[|\]$/g, ""));
  const hit = await checkTarget(u, lookup, AbortSignal.timeout(10000), ownAddresses ? { ownAddresses } : {});
  if (hit.error) return { refused: hit.error };
  if (!hit.addresses) return { refused: u.hostname + (literal ? " is" : " resolves to") + " an address on this machine or a private network (" + hit.kind + "); only public repositories are read" };
  if (literal) return null;
  return { pin: u.hostname + ":" + (u.port || "443") + ":" + hit.addresses.map((a) => (a.family === 6 ? "[" + a.address + "]" : a.address)).join(",") };
}

export function fetchRepo({ url, commit, dir, run = runCommand, host, allowLocalRepos = true }) {
  const bad = host?.refused || checkRepoUrl(url, { allowLocalRepos });
  if (bad) return { status: "bad_url", error: bad };
  if (!COMMIT.test(commit || "")) return { status: "no_commit", error: "the eligibility list has no accepted commit for this team" };
  const pin = host?.pin ? ["-c", "http.curloptResolve=" + host.pin] : [];
  const clone = cappedGit(run, [...pin, "clone", "--bare", "--quiet", "--", /^https:/i.test(url) ? new URL(url).href : url, dir]);
  if (tooLarge(clone)) return { status: "too_large", error: "the repository is larger than the clone limit (" + CLONE_LIMIT_BLOCKS / 2048 + " MB per file)" };
  if (clone.status !== 0) return { status: "unreachable", error: firstLine(clone.stderr) || "git clone failed" };
  const has = () => git(run, ["--git-dir", dir, "cat-file", "-e", commit + "^{commit}"]).status === 0;
  if (!has() && tooLarge(cappedGit(run, [...pin, "--git-dir", dir, "fetch", "--quiet", "origin", commit]))) return { status: "too_large", error: "the repository is larger than the clone limit (" + CLONE_LIMIT_BLOCKS / 2048 + " MB per file)" };
  return has() ? { status: "ok" } : { status: "missing_commit", error: "the repository does not contain " + commit };
}

export function listTree(dir, commit, run = runCommand) {
  const r = git(run, ["--git-dir", dir, "ls-tree", "-r", "-l", "-z", "--full-tree", commit]);
  if (r.status !== 0) throw new Error("git ls-tree failed: " + firstLine(r.stderr));
  return r.stdout.split("\0").filter(Boolean).flatMap((line) => {
    const m = /^\d+ blob ([0-9a-f]+)\s+(\d+)\t(.+)$/.exec(line);
    return m ? [{ oid: m[1], size: Number(m[2]), path: m[3] }] : [];
  });
}

export function keywords(description) {
  const out = [];
  for (const w of String(description || "").toLowerCase().match(/[a-z][a-z0-9]{3,}/g) || []) {
    const k = w.slice(0, 5);
    if (!STOP.has(w) && !out.includes(k)) out.push(k);
  }
  return out;
}

const byDepth = (a, b) => a.split("/").length - b.split("/").length || a.length - b.length || a.localeCompare(b);
const stemOf = (p) => posix.basename(p).replace(/^test_/, "").split(".")[0].replace(/[._-](test|spec)$/i, "").toLowerCase();

export function localImports(path, text) {
  const dir = posix.dirname(path);
  const out = [];
  const add = (spec) => { const rel = posix.normalize(posix.join(dir, spec)); if (!out.includes(rel)) out.push(rel); };
  for (const m of text.matchAll(/\bfrom\s+['"](\.{1,2}\/[^'"\n]+)['"]|\brequire\(\s*['"](\.{1,2}\/[^'"\n]+)['"]\s*\)|^\s*import\s+['"](\.{1,2}\/[^'"\n]+)['"]/gm)) add(m[1] || m[2] || m[3]);
  for (const m of text.matchAll(/^\s*from\s+(\.+)([\w.]*)\s+import\b/gm)) add((m[1].length === 1 ? "./" : "../".repeat(m[1].length - 1)) + m[2].replace(/\./g, "/"));
  for (const m of text.matchAll(/^\s*(?:from|import)\s+([A-Za-z_][\w.]*)/gm)) out.push(m[1].replace(/\./g, "/"));
  return out;
}

export function resolveImport(target, has) {
  const t = target.replace(/^\.\//, "");
  const exts = ["ts", "tsx", "js", "mjs", "jsx", "py", "go", "rs", "rb"];
  return [t, ...exts.flatMap((e) => [t + "." + e, t + "/index." + e]), t + "/__init__.py"].find((c) => has.has(c)) ?? null;
}

// The same tree and description always give the same files, so every judge sees the same evidence and a rerun is identical.
export function selectFiles(tree, { description = "", read = () => null, budget = BUDGET } = {}) {
  const paths = tree.filter((f) => !SKIP_DIR.test(f.path) && !BINARY.test(f.path) && (f.size ?? 0) <= budget.maxBytes).map((f) => f.path).sort();
  const has = new Set(paths);
  const chosen = [];
  const pick = (p, reason, cap = budget.files) => { if (p && has.has(p) && !chosen.some((c) => c.path === p) && chosen.length < cap) chosen.push({ path: p, reason }); };
  const roomFor = budget.files - budget.tests;
  pick(paths.find((p) => /^readme(\.[a-z]+)?$/i.test(p)), "R1 readme");
  const manifest = MANIFESTS.find((m) => has.has(m));
  pick(manifest, "R1 manifest");
  let entry = null;
  if (manifest === "package.json") {
    try {
      const pkg = JSON.parse(read("package.json") || "{}");
      const bin = typeof pkg.bin === "string" ? pkg.bin : Object.values(pkg.bin || {})[0];
      const start = /(?:node|bun|tsx|ts-node|deno run)\s+(?:-\S+\s+)*([^\s&|;]+)/.exec(pkg.scripts?.start || "")?.[1];
      entry = [pkg.main, bin, start].filter((p) => typeof p === "string").map((p) => posix.normalize(p)).find((p) => has.has(p)) ?? null;
    } catch {}
  }
  entry ??= paths.filter((p) => ENTRIES.some((re) => re.test(p))).sort(byDepth)[0] ?? null;
  pick(entry, "R2 entry point", roomFor);
  const queue = entry ? [entry] : [];
  const seen = new Set(queue);
  while (queue.length && chosen.length < roomFor) {
    const cur = queue.shift();
    for (const target of localImports(cur, read(cur) || "")) {
      const hit = resolveImport(target, has);
      if (hit && !seen.has(hit)) { seen.add(hit); queue.push(hit); pick(hit, "R3 import", roomFor); }
    }
  }
  const kws = keywords(description);
  const source = paths.filter((p) => SOURCE.test(p) && !TEST.test(p)).sort(byDepth);
  for (const p of source.filter((p) => kws.some((k) => p.toLowerCase().includes(k)))) pick(p, "R3 description match", roomFor);
  if (!chosen.some((c) => /^R[23]/.test(c.reason))) for (const p of source) pick(p, "R3 shallowest source", roomFor);
  const stems = new Set(chosen.filter((c) => SOURCE.test(c.path)).map((c) => stemOf(c.path)));
  for (const p of paths.filter((p) => TEST.test(p) && stems.has(stemOf(p))).sort(byDepth).slice(0, budget.tests)) pick(p, "R4 test");
  return chosen;
}

// Number every line as in the repository, fold minified lines, and keep at most limit lines.
export function stage(text, limit) {
  const all = text.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
  const kept = all.slice(0, limit).map((line, i) => String(i + 1).padStart(4) + "| " + (line.length > 2000 ? line.slice(0, 120) + " ... [long line folded]" : line));
  if (all.length > limit) kept.push("     ... [lines " + (limit + 1) + "-" + all.length + " not staged]");
  return { text: kept.join("\n"), lines: Math.min(limit, all.length), total: all.length };
}

const clock = (s) => Math.floor(s / 60) + ":" + String(Math.round(s % 60)).padStart(2, "0");

export function srtToTranscript(srt) {
  return String(srt).replace(/\r/g, "").split(/\n\n+/).flatMap((block) => {
    const m = /(\d+):(\d+):(\d+)[,.]\d+\s*-->[^\n]*\n([\s\S]+)/.exec(block);
    return m ? ["[" + clock(Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])) + "] " + m[4].replace(/\n/g, " ").trim()] : [];
  }).join("\n");
}

// Frames and a transcript from a demo the organiser holds as a local file. Links are never fetched: the user opens them and saves the file.
export function demoEvidence({ video, transcript, whisperModel, dir, run = runCommand, maxFrames = BUDGET.frames }) {
  if (!video && !transcript) return { status: "none", frames: [], transcript: null };
  const out = { status: "ok", frames: [], transcript: null };
  if (transcript) {
    if (!existsSync(transcript)) return { status: "error", error: "no transcript file at " + transcript, frames: [] };
    out.transcript = readFileSync(transcript, "utf8");
  }
  if (!video) return out;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(video) || !existsSync(video) || !statSync(video).isFile()) return { status: "error", error: "the demo must be a local video file; open the link yourself and save the file", frames: [] };
  const probe = run("ffprobe", ["-v", "error", "-protocol_whitelist", "file", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", video]);
  const duration = Number(String(probe.stdout || "").trim());
  if (probe.status !== 0 || !(duration > 0)) return { status: "error", error: "ffprobe could not read " + video, frames: [] };
  const step = Math.max(2, duration / maxFrames);
  const framesDir = join(dir, "frames");
  rmSync(framesDir, { recursive: true, force: true });
  mkdirSync(framesDir, { recursive: true });
  const ff = run("ffmpeg", ["-loglevel", "error", "-protocol_whitelist", "file", "-i", video, "-vf", "fps=1/" + step.toFixed(3) + ",scale=960:-2", "-frames:v", String(maxFrames), join(framesDir, "f_%03d.jpg")]);
  if (ff.status !== 0) return { status: "error", error: "ffmpeg failed: " + firstLine(ff.stderr), frames: [] };
  out.frames = readdirSync(framesDir).filter((f) => /\.jpg$/.test(f)).sort().map((f, i) => ({ file: "frames/" + f, t: Math.round(i * step), sha256: sha256(readFileSync(join(framesDir, f))) }));
  out.video = { name: basename(video), sha256: sha256(readFileSync(video)), duration_s: Math.round(duration) };
  if (!out.transcript && whisperModel) {
    if (/[:,'\\]/.test(whisperModel) || !existsSync(whisperModel)) return { status: "error", error: "the whisper model path must exist and contain no : , ' or backslash", frames: [] };
    const srt = join(dir, "transcript.srt");
    const w = run("ffmpeg", ["-loglevel", "error", "-y", "-protocol_whitelist", "file", "-i", resolve(video), "-vn", "-af", "whisper=model=" + resolve(whisperModel) + ":destination=transcript.srt:format=srt", "-f", "null", "-"], { cwd: dir });
    if (w.status === 0 && existsSync(srt)) {
      out.transcript = srtToTranscript(readFileSync(srt, "utf8"));
    } else {
      out.transcript_error = firstLine(w.stderr) || (w.error?.message || "ffmpeg whisper filter failed (requires ffmpeg 8+ with whisper filter)");
      return { ...out, status: "error", error: "whisper transcription failed: " + out.transcript_error };
    }
  }
  return out;
}

export function collectTeam(sub, { event, elig, terms, out, run = runCommand, budget = BUDGET, whisperModel, host, allowLocalRepos = true, mediaDir = null }) {
  const dir = join(out, sub.team_id);
  mkdirSync(dir, { recursive: true });
  const org = { team_id: sub.team_id, repo_url: checkRepoUrl(sub.repo_url, { allowLocalRepos }) ? null : sub.repo_url, commit: elig?.accepted_sha ?? null, status: "", flags: [], files: [] };
  const files = [];
  const gitDir = mkdtempSync(join(tmpdir(), "hackathon-eval-"));
  try {
    const f = fetchRepo({ url: sub.repo_url, commit: org.commit, dir: join(gitDir, "repo.git"), run, host, allowLocalRepos });
    org.status = f.status;
    if (f.error) org.error = f.error;
    if (f.status === "ok") {
      const repo = join(gitDir, "repo.git");
      org.commit_date = git(run, ["--git-dir", repo, "show", "-s", "--format=%cI", org.commit]).stdout.trim();
      if (Date.parse(org.commit_date) > Date.parse(event.deadline) + event.grace_minutes * 60000) org.flags.push("commit_after_deadline");
      const tree = listTree(repo, org.commit, run);
      const byPath = new Map(tree.map((t) => [t.path, t]));
      const cache = new Map();
      const read = (p) => {
        if (!byPath.has(p)) return null;
        if (!cache.has(p)) { const r = git(run, ["--git-dir", repo, "cat-file", "blob", byPath.get(p).oid]); cache.set(p, r.status === 0 && !r.stdout.includes("\0") ? r.stdout : null); }
        return cache.get(p);
      };
      let left = budget.lines;
      const rawFiles = [];
      for (const { path, reason } of selectFiles(tree, { description: sub.description, read, budget })) {
        const text = read(path);
        if (text == null) { org.files.push({ path, reason, lines: 0, note: "binary or unreadable" }); continue; }
        const cap = Math.min(reason.startsWith("R1") ? budget.manifestLines : budget.perFile, left);
        if (cap <= 0) break;
        const s = stage(text, cap);
        if (partialKey(s.text)) { org.files.push({ path, reason, lines: 0, note: "left out: it holds a private key block with no end line, so the scrub can't tell where the key ends" }); continue; }
        left -= s.lines;
        org.files.push({ path, reason, lines: s.lines, total_lines: s.total });
        const scrubbedPath = scrub(path, terms);
        rawFiles.push([scrubbedPath, s.text]);
        files.push({ path: scrubbedPath, reason, lines: s.lines, total_lines: s.total, text: scrub(s.text, terms) });
      }
      org.tree = { files: tree.length, bytes: tree.reduce((n, t) => n + t.size, 0) };
      var rawForScan = rawFiles;
    }
  } finally {
    rmSync(gitDir, { recursive: true, force: true });
  }
  const vConf = sub.video_file ? confineMediaFile(sub.video_file, mediaDir) : { path: null };
  const tConf = sub.transcript_file ? confineMediaFile(sub.transcript_file, mediaDir) : { path: null };
  const demo = (vConf.error || tConf.error)
    ? { status: "error", error: vConf.error || tConf.error, frames: [], transcript: null }
    : demoEvidence({ video: vConf.path, transcript: tConf.path, whisperModel, dir, run });
  org.demo = { status: demo.status, ...(demo.error ? { error: demo.error } : {}), ...(demo.video ? { video: demo.video } : {}), frames: demo.frames.length, transcript: !!demo.transcript };
  const filePairs = typeof rawForScan !== "undefined" ? rawForScan : files.map((f) => [f.path, f.text]);
  const injected = [...new Set([...filePairs, ...files.map((f) => [f.path, f.text]), ["transcript", demo.transcript || ""], ["description", sub.description]].filter(([, t]) => INSTRUCTION_RE.test(t)).map(([where]) => where))];
  if (injected.length) { org.flags.push("possible_prompt_injection"); org.injection_in = injected; }
  const limitations = [];
  if (org.status !== "ok") limitations.push("the repository could not be read, so there is no source");
  if (org.files.some((f) => f.note === "binary or unreadable")) limitations.push("some selected files were binary or unreadable");
  if (org.files.some((f) => f.note?.startsWith("left out"))) limitations.push("a selected file was left out because it holds part of a private key");
  if (demo.status !== "ok") limitations.push("no usable demo video; judge design from the code and say so");
  else if (!demo.frames.length) limitations.push("no demo frames, only a transcript");
  if (demo.status === "ok" && !demo.transcript) limitations.push("the demo has no transcript");
  const judge = {
    status: org.status,
    description: scrub(sub.description, terms),
    tree: org.tree ? { files: org.tree.files } : null,
    files,
    demo: { status: demo.status, transcript: demo.transcript ? scrub(demo.transcript, terms) : null, frames: demo.frames },
    limitations,
  };
  judge.leaks = findLeaks(teamText(judge), terms);
  if (demo.frames?.length) org.flags.push("frames_need_review:" + sha256(demo.frames.map((f) => f.sha256).join("\n")).slice(0, 12));
  const judgeBytes = JSON.stringify(judge, null, 2) + "\n";
  writeFileSync(join(dir, "judge.json"), judgeBytes);
  org.judge_sha256 = sha256(judgeBytes);
  writeJson(join(dir, "evidence.json"), org);
  return { org, judge };
}

export function checkGitVersion(run = runCommand) {
  const r = run("git", ["--version"]);
  if (r.status !== 0) throw new InputError("git is not installed (Git 2.37+ required)");
  const m = /git version (\d+)\.(\d+)/i.exec(String(r.stdout || ""));
  if (m && (Number(m[1]) < 2 || (Number(m[1]) === 2 && Number(m[2]) < 37))) {
    throw new InputError("Git 2.37+ is required for DNS pinning (http.curloptResolve); found " + m[0]);
  }
}

export function collect({ event, submissions, eligibility, out, only, run, budget, whisperModel, hosts = new Map(), allowLocalRepos = true, mediaDir = null }) {
  const ev = validateEvent(event);
  validateSubmissions(submissions);
  const elig = validateEligibility(eligibility, submissions);
  const terms = rosterTerms(submissions);
  const results = [];
  for (const sub of submissions) {
    if (only && sub.team_id !== only) continue;
    if (elig.get(sub.team_id)?.decision === "ineligible") continue;
    const { org, judge } = collectTeam(sub, { event: ev, elig: elig.get(sub.team_id), terms, out, run, budget, whisperModel, host: hosts.get(sub.team_id), allowLocalRepos, mediaDir });
    results.push({ team_id: sub.team_id, status: org.status, files: org.files.length, demo: org.demo.status, flags: org.flags, leaks: judge.leaks, ...(org.error ? { error: org.error } : {}), ...(org.demo.error ? { demo_error: org.demo.error } : {}) });
  }
  return results;
}

async function main() {
  const a = process.argv.slice(2);
  const get = (n) => {
    const i = a.indexOf("--" + n);
    if (i < 0) return undefined;
    const v = a[i + 1];
    if (v === undefined || v.startsWith("--")) throw new InputError("--" + n + " needs a value");
    return v;
  };
  try {
    if (!get("event") || !get("submissions") || !get("eligibility") || !get("out")) throw new InputError("usage: evidence.mjs --event event.json --submissions submissions.jsonl --eligibility eligibility.jsonl --out work/ [--team id] [--whisper-model file] [--allow-local-repos dir] [--media-dir dir]");
    checkGitVersion();
    const submissions = validateSubmissions(readJsonl(get("submissions")));
    const eligibility = readJsonl(get("eligibility"));
    const elig = validateEligibility(eligibility, submissions);
    const allowLocalRepos = get("allow-local-repos") || false;
    const mediaDir = get("media-dir") || dirname(resolve(get("submissions")));
    const hosts = new Map();
    for (const sub of submissions) {
      if ((get("team") && sub.team_id !== get("team")) || elig.get(sub.team_id)?.decision === "ineligible") continue;
      const host = await repoHostCheck(sub.repo_url);
      if (host) hosts.set(sub.team_id, host);
    }
    const results = collect({ event: readJson(get("event")), submissions, eligibility, out: get("out"), only: get("team"), whisperModel: get("whisper-model"), hosts, allowLocalRepos, mediaDir });
    console.log(JSON.stringify(results, null, 2));
    process.exit(results.some((r) => r.status !== "ok" || r.leaks.length || r.demo === "error") ? 1 : 0);
  } catch (err) {
    console.error(err.message);
    process.exit(err instanceof InputError ? 4 : 1);
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main();
