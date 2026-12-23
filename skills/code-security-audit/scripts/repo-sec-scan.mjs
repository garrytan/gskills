#!/usr/bin/env node
import { createHash } from "node:crypto";
import { accessSync, constants, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, closeSync, fstatSync, writeFileSync } from "node:fs";
import { basename, delimiter, dirname, extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { RULES as PRIVACY_RULES } from "../../../lib/privacy-check.mjs";
import {
  EXIT_CODES,
  SkillError,
  makeErrorCode,
  runCli,
  runSubprocess,
  scrubSecrets,
  writeFileAtomic,
  writeJsonAtomic,
} from "../../../lib/skill-cli.mjs";

const SKILL = "code-security-audit";
const PREFIX = "SECSCAN";
const SCANNER_VERSION = "1.0.0";
const REDACT_SALT = "gskills-repo-sec-scan-v1";

export const SEVERITIES = Object.freeze(["critical", "high", "medium", "low", "info"]);
export const SEVERITY_RANK = Object.freeze({ critical: 4, high: 3, medium: 2, low: 1, info: 0 });

const DEFAULT_MAX_FILES = 2000;
const DEFAULT_MAX_BYTES = 512 * 1024;
const MAX_LINE_CHARS = 4096;

const SKIP_DIRS = new Set([
  ".git", "node_modules", "dist", "build", ".next", ".nuxt", "out",
  "vendor", "target", "__pycache__", ".venv", "venv", "coverage", ".cache",
]);

const CODE_EXT = /\.(?:mjs|cjs|js|jsx|ts|tsx|mts|cts|py|rb|go|rs|java|kt|php|cs|sh|bash|zsh|ps1|sql|ya?ml|json|toml|ini|cfg|conf|tf|hcl|dockerfile|html?|xml|env)$/i;
const SECRET_TEXT_EXT = /\.(?:properties|tfvars|ipynb|txt|md|pem|key|crt|cer|csr|p8|secret|secrets)$/i;
const BINARY_EXT = /\.(?:png|jpe?g|gif|webp|ico|svgz|pdf|zip|gz|tgz|bz2|xz|7z|tar|woff2?|ttf|otf|eot|mp4|mov|webm|mp3|wav|ogg|m4a|wasm|pyc|so|dylib|dll|exe|class|jar|bin|sqlite|db)$/i;
const WORKFLOW_PATH_RE = /(?:^|\/)\.github\/workflows\/[^/]+\.ya?ml$/i;
const LOCAL_SECRET_FILE_RE = /(?:^|\/)(?:\.env(?:\.(?!example$|sample$|template$)[^/]+)?|\.npmrc|\.netrc|id_rsa|id_ed25519|credentials\.json|.*\.(?:pem|key|p12|pfx))$/i;

const SECRET_RULES = PRIVACY_RULES.filter((r) => r.kind === "secret");
const METADATA_V4 = [169, 254, 169, 254].join("\\.");
const METADATA_RE = new RegExp(
  "(?:\\b" + METADATA_V4 + "\\b|\\bmetadata\\.google\\.internal\\b|\\bmetadata\\.goog\\b|\\bfd00:ec2::254\\b|/latest/meta-data(?:/|$))",
  "i"
);

export const HOST_SCANNERS = Object.freeze([
  Object.freeze({ name: "semgrep", cmd: "semgrep", recommended_command: "semgrep scan --config auto --no-git-ignore --metrics=off <repo>" }),
  Object.freeze({ name: "gitleaks", cmd: "gitleaks", recommended_command: "gitleaks detect --no-git --redact --source <repo>" }),
  Object.freeze({ name: "osv-scanner", cmd: "osv-scanner", recommended_command: "osv-scanner scan --offline -r <repo>" }),
  Object.freeze({ name: "trivy", cmd: "trivy", recommended_command: "trivy fs --scanners vuln,misconfig,secret --offline-scan <repo>" }),
  Object.freeze({ name: "bandit", cmd: "bandit", recommended_command: "bandit -r <repo> -f json" }),
  Object.freeze({ name: "trufflehog", cmd: "trufflehog", recommended_command: "trufflehog filesystem --no-verification <repo>" }),
]);

export const ENTRY_POINT_PATTERNS = Object.freeze([
  { kind: "http-route", label: "http-handler", re: /\b(?:app|router|server|fastify|hono|koa)\.(?:get|post|put|patch|delete|all|use|route)\s*\(/ },
  { kind: "http-server", label: "http-server", re: /\b(?:http|https)\.createServer\s*\(|\b(?:Bun|Deno)\.serve\s*\(/ },
  { kind: "http-route", label: "framework-route", re: /@(?:app|router|bp|blueprint)\.(?:route|get|post|put|patch|delete)\s*\(|\bhttp\.HandleFunc\s*\(|\bexport\s+(?:async\s+)?function\s+(?:GET|POST|PUT|PATCH|DELETE)\s*\(/ },
  { kind: "auth-boundary", label: "auth-check", re: /\b(?:jwt\.verify|passport\.authenticate|requireAuth|verifyToken|verifySignature|express-session)\b|\bcors\s*\(/ },
  { kind: "input-boundary", label: "upload-or-webhook", re: /\b(?:multer|formidable)\s*\(|\bprocess\.argv\b/ },
]);

export const SINK_RULES = Object.freeze([
  Object.freeze({
    id: "code/sink/cloud-metadata",
    family: "code/sink",
    severity: "critical",
    description: "Reference to a cloud instance metadata endpoint.",
    patterns: [METADATA_RE],
  }),
  Object.freeze({
    id: "code/sink/command-injection",
    family: "code/sink",
    severity: "high",
    description: "Shell command execution with interpolated or shell-enabled input.",
    patterns: [
      /\b(?:execSync|exec)\s*\(\s*`[^`]*\$\{/,
      /\b(?:execSync|exec)\s*\([^)]*\+\s*(?:req\.|user|input|arg|param|query|cmd|path)/i,
      /\b(?:spawn|spawnSync)\s*\([^\n]*\bshell\s*:\s*true\b/,
      /\b(?:os\.system|subprocess\.(?:run|Popen|call|check_output))\s*\([^\n]*\bshell\s*=\s*True\b/,
    ],
  }),
  Object.freeze({
    id: "code/sink/dynamic-eval",
    family: "code/sink",
    severity: "high",
    description: "Dynamic code evaluation or unsafe deserialization sink.",
    patterns: [
      /(?:^|[^.\w])(?:eval|new\s+Function)\s*\(/,
      /\bvm\.runIn(?:New|This)Context\s*\(/,
      /\b(?:pickle|cPickle|dill)\.(?:loads?|Unpickler)\s*\(/,
      /\byaml\.load\s*\((?![^)]*Loader\s*=\s*(?:yaml\.)?SafeLoader)/,
    ],
  }),
  Object.freeze({
    id: "code/sink/sql-injection",
    family: "code/sink",
    severity: "high",
    description: "SQL query built via string interpolation or concatenation.",
    patterns: [
      /`[^`]*\b(?:SELECT|INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM)\b[^`]*\$\{[^`]*`/i,
      /['"][^'"]*\b(?:SELECT|INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM)\b[^'"]*['"]\s*\+\s*(?:req\.|user|input|id|name|param|query)/i,
    ],
  }),
  Object.freeze({
    id: "code/sink/xss-html-injection",
    family: "code/sink",
    severity: "medium",
    description: "Direct raw HTML injection sink.",
    patterns: [
      /\bdangerouslySetInnerHTML\b/,
      /\.innerHTML\s*=/,
      /\bdocument\.write\s*\(/,
    ],
  }),
  Object.freeze({
    id: "code/sink/path-traversal",
    family: "code/sink",
    severity: "medium",
    description: "Filesystem read/write sink directly referencing request input.",
    patterns: [
      /\b(?:readFile|readFileSync|writeFile|writeFileSync|createReadStream|sendFile)\s*\([^\n]*\breq\.(?:params|query|body)\b/,
    ],
  }),
  Object.freeze({
    id: "code/sink/ssrf-unvalidated-fetch",
    family: "code/sink",
    severity: "medium",
    description: "Outbound HTTP request directly referencing request input.",
    patterns: [
      /\b(?:fetch|axios\.(?:get|post|put|request)|https?\.get)\s*\([^\n]*\breq\.(?:params|query|body)\b/,
    ],
  }),
  Object.freeze({
    id: "code/sink/insecure-tls-crypto",
    family: "code/sink",
    severity: "medium",
    description: "Disabled TLS certificate verification or unverified JWT decoding.",
    patterns: [
      /\brejectUnauthorized\s*:\s*false\b/,
      /\bNODE_TLS_REJECT_UNAUTHORIZED\s*=\s*['"]?0['"]?/,
      /\brequests\.(?:get|post|put|delete|request)\s*\([^\n]*\bverify\s*=\s*False\b/,
      /\balgorithms\s*:\s*\[[^\]]*['"]none['"]/i,
    ],
  }),
]);

export const CI_RULES = Object.freeze([
  Object.freeze({
    id: "code/ci/unpinned-action",
    family: "code/ci",
    severity: "medium",
    description: "GitHub Actions step references an action by mutable tag or branch instead of a 40-char commit SHA.",
    patterns: [
      /^\s*-?\s*uses\s*:\s*(?!\.\/)(?!docker:\/\/[^\s]+@sha256:)[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_./-]+)?@(?!([0-9a-fA-F]{40})(?:\s|#|$))\S+/,
    ],
  }),
  Object.freeze({
    id: "code/ci/script-injection",
    family: "code/ci",
    severity: "high",
    description: "Untrusted GitHub event expression interpolated directly in a workflow file.",
    patterns: [
      /\$\{\{\s*github\.event\.(?:issue|pull_request|comment|review|discussion|head_commit|commits)[^}]*\}\}/,
    ],
  }),
  Object.freeze({
    id: "code/ci/broad-permissions",
    family: "code/ci",
    severity: "medium",
    description: "Workflow uses write-all token permissions or pull_request_target trigger.",
    patterns: [
      /^\s*permissions\s*:\s*write-all\b/,
      /^\s*pull_request_target\s*:/,
      /^\s*on\s*:\s*(?:\[[^\]]*)?\bpull_request_target\b/,
    ],
  }),
]);

const USAGE = [
  "usage: node skills/code-security-audit/scripts/repo-sec-scan.mjs <repo-dir> [options]",
  "",
  "Deterministic static security inventory for a software repository.",
  "Probes installed host security scanners first, then emits entry points, redacted secret",
  "matches, dangerous sinks, unpinned CI actions, and git-ignored local secret filenames.",
  "",
  "Options:",
  "  --json                        Emit structured JSON on stdout (errors on stderr)",
  "  --markdown                    Emit Markdown summary on stdout",
  "  --fail-on <sev>               Minimum severity to fail with exit 5 (critical|high|medium|low|info; default: high)",
  "  --disable <rule-or-family>    Disable a rule id or family (repeatable)",
  "  --max-files <n>               Maximum files to inspect (default: 2000)",
  "  --max-bytes <n>               Maximum bytes per file to inspect (default: 524288)",
  "  --max-line-chars <n>          Maximum characters per line for sink/CI rules (default: 4096)",
  "  --no-git                      Skip git ls-files and walk the directory directly",
  "  --no-host-probe               Skip probing PATH for installed host security scanners",
  "  --out <file>                  Write report atomically to <file> (requires --force to overwrite)",
  "  --force                       Overwrite an existing --out destination",
  "  --selftest                    Run offline self-tests in an isolated temporary directory",
  "  -h, --help                    Show this usage text",
].join("\n");

const FLAG_SPEC = {
  markdown: { type: "boolean", default: false },
  "max-files": { type: "string", default: undefined },
  "max-bytes": { type: "string", default: undefined },
  "max-line-chars": { type: "string", default: undefined },
  "no-git": { type: "boolean", default: false },
  "no-host-probe": { type: "boolean", default: false },
  out: { type: "string", default: undefined },
};

function sha256(s) {
  return createHash("sha256").update(s).digest("hex");
}

function redactMatch(matched, salt = REDACT_SALT) {
  const s = String(matched ?? "");
  const clean = s.replace(/[\r\n\t]/g, " ");
  const prefix = clean.length >= 4 ? clean.slice(0, 4) + "..." : "...";
  const hash = sha256(salt + "\0" + s).slice(0, 12);
  return { prefix, length: s.length, hash };
}

function extractSecretToken(matchText) {
  const eq = matchText.search(/[:=]/);
  if (eq > 0 && /["']/.test(matchText.slice(eq + 1))) {
    const val = matchText.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
    if (val.length >= 8) return val;
  }
  return matchText;
}

function computeFingerprint(ruleId, file, occurrence, normalizedLine) {
  const norm = String(normalizedLine || "").trim().replace(/\s+/g, " ");
  return sha256(ruleId + "\0" + file + "\0" + occurrence + "\0" + norm).slice(0, 24);
}

function isRuleDisabled(ruleId, family, disabledSet) {
  return disabledSet.has(ruleId) || disabledSet.has(family);
}

function findExecutableOnPath(cmd, pathEnv = process.env.PATH || "") {
  for (const dir of String(pathEnv).split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, cmd);
    try {
      const st = lstatSync(candidate);
      if (st.isDirectory()) continue;
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {}
  }
  return null;
}

export function probeHostScanners({ pathEnv = process.env.PATH || "", skip = false } = {}) {
  if (skip) {
    return {
      probed: false,
      mode: "builtin_fallback",
      found: [],
      missing: HOST_SCANNERS.map((s) => s.name),
    };
  }
  const found = [];
  const missing = [];
  for (const s of HOST_SCANNERS) {
    const binPath = findExecutableOnPath(s.cmd, pathEnv);
    if (binPath) {
      found.push({ name: s.name, path: binPath, recommended_command: s.recommended_command });
    } else {
      missing.push(s.name);
    }
  }
  return {
    probed: true,
    mode: found.length > 0 ? "host_detected_plus_builtin" : "builtin_fallback",
    found,
    missing,
  };
}

function walkRepoDir(root, maxFiles, { skipLocalSecretFiles = false } = {}) {
  const files = [];
  const ignoredSecretFiles = [];
  let truncated = false;
  let unreadableEntries = 0;

  function visit(absDir, relPrefix) {
    if (truncated) return;
    let dirents;
    try {
      dirents = readdirSync(absDir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    } catch {
      unreadableEntries++;
      return;
    }
    for (const d of dirents) {
      if (truncated) return;
      const absPath = join(absDir, d.name);
      const relPath = relPrefix ? relPrefix + "/" + d.name : d.name;
      let st;
      try {
        st = lstatSync(absPath);
      } catch {
        unreadableEntries++;
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        if (SKIP_DIRS.has(d.name)) continue;
        visit(absPath, relPath);
        continue;
      }
      if (st.isFile()) {
        if (LOCAL_SECRET_FILE_RE.test(relPath)) {
          ignoredSecretFiles.push(relPath);
          if (skipLocalSecretFiles) continue;
        }
        if (files.length >= maxFiles) {
          truncated = true;
          return;
        }
        files.push(relPath);
      }
    }
  }
  visit(root, "");
  return { files, ignoredSecretFiles, truncated, unreadableEntries, method: "fs-walk" };
}

async function enumerateRepoFiles(root, { useGit = true, maxFiles = DEFAULT_MAX_FILES } = {}) {
  let hasGit = false;
  if (useGit) {
    try {
      const st = lstatSync(join(root, ".git"));
      hasGit = st.isDirectory() || st.isFile();
    } catch {}
  }
  if (hasGit) {
    // Explicit -c flags outrank untrusted repo-local .git/config while preserving the operator's global safe.directory and core.excludesFile.
    const gitSafeArgs = [
      "--no-pager",
      "-c", "core.fsmonitor=false",
      "-c", "core.hooksPath=/dev/null",
      "-c", "core.pager=cat",
      "-c", "core.sshCommand=false",
      "-c", "core.askPass=",
      "-c", "protocol.allow=never",
      "-c", "protocol.ext.allow=never",
      "-c", "credential.helper=",
    ];
    const gitSafeEnv = {
      ...process.env,
      GIT_ALLOW_PROTOCOL: "none",
      GIT_NO_LAZY_FETCH: "1",
      GIT_OPTIONAL_LOCKS: "0",
      GIT_TERMINAL_PROMPT: "0",
      GIT_PAGER: "cat",
    };
    const tracked = await runSubprocess("git", [...gitSafeArgs, "ls-files", "-co", "--exclude-standard", "-z"], {
      cwd: root,
      env: gitSafeEnv,
      timeoutMs: 15_000,
      maxOutputBytes: 16 * 1024 * 1024,
    });
    if (tracked.ok) {
      const all = tracked.stdout.split("\0").filter(Boolean).sort();
      const truncated = all.length > maxFiles;
      const files = truncated ? all.slice(0, maxFiles) : all;

      const [ignored, deleted] = await Promise.all([
        runSubprocess("git", [...gitSafeArgs, "ls-files", "--others", "--ignored", "--exclude-standard", "-z"], {
          cwd: root,
          env: gitSafeEnv,
          timeoutMs: 15_000,
          maxOutputBytes: 16 * 1024 * 1024,
        }),
        runSubprocess("git", [...gitSafeArgs, "ls-files", "-d", "-z"], {
          cwd: root,
          env: gitSafeEnv,
          timeoutMs: 15_000,
          maxOutputBytes: 16 * 1024 * 1024,
        }),
      ]);
      const ignoredSecretFiles = [];
      if (ignored.ok) {
        for (const rel of ignored.stdout.split("\0").filter(Boolean).sort()) {
          if (LOCAL_SECRET_FILE_RE.test(rel) && !rel.split("/").some((seg) => SKIP_DIRS.has(seg))) {
            ignoredSecretFiles.push(rel);
          }
        }
      }
      const deletedFiles = new Set(deleted.ok ? deleted.stdout.split("\0").filter(Boolean) : []);
      return { files, deletedFiles, ignoredSecretFiles, truncated, gitFallback: false, totalDiscovered: all.length, method: "git-ls-files" };
    }
  }
  const walked = walkRepoDir(root, maxFiles, { skipLocalSecretFiles: hasGit });
  return {
    ...walked,
    method: hasGit ? "fs-walk-fallback" : walked.method,
    gitFallback: hasGit,
    totalDiscovered: walked.files.length,
  };
}

function readBoundedFile(absPath, maxBytes) {
  let fd;
  try {
    fd = openSync(absPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const st = fstatSync(fd);
    if (!st.isFile()) return { skipped: "not-file" };
    const truncated = st.size > maxBytes;
    const toRead = truncated ? maxBytes : st.size;
    const buf = Buffer.alloc(toRead);
    let offset = 0;
    while (offset < toRead) {
      const n = readSync(fd, buf, offset, toRead - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    return { buf: buf.subarray(0, offset), size: st.size, truncated };
  } catch (err) {
    return { skipped: err?.code || "read-error" };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function isLikelyText(rel, buf) {
  if (BINARY_EXT.test(rel)) return false;
  if (buf.includes(0)) return false;
  if (CODE_EXT.test(rel) || WORKFLOW_PATH_RE.test(rel) || LOCAL_SECRET_FILE_RE.test(rel) || SECRET_TEXT_EXT.test(rel)) return true;
  const base = basename(rel).toLowerCase();
  if (base === "dockerfile" || base === "makefile" || base === "procfile" || !extname(rel)) return true;
  return false;
}

function parsePositiveInt(raw, flagName, fallback) {
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) {
    throw new SkillError(
      makeErrorCode(PREFIX, "INVALID_LIMIT"),
      flagName + " must be a positive integer: " + raw,
      {
        skill: SKILL,
        exitCode: EXIT_CODES.USAGE,
        side_effects: "none",
        retries_safe: 0,
        fix: "Pass a positive integer for " + flagName + " and rerun.",
        context: { flag: flagName, value: String(raw) },
      }
    );
  }
  return n;
}

function validateFailOn(value) {
  const sev = value === undefined ? "high" : String(value).toLowerCase();
  if (!SEVERITIES.includes(sev)) {
    throw new SkillError(
      makeErrorCode(PREFIX, "INVALID_FAIL_ON"),
      "Invalid --fail-on severity: " + value,
      {
        skill: SKILL,
        exitCode: EXIT_CODES.USAGE,
        side_effects: "none",
        retries_safe: 0,
        fix: "Pass one of: " + SEVERITIES.join(", ") + ".",
        context: { value: String(value), allowed: [...SEVERITIES] },
      }
    );
  }
  return sev;
}

export async function scanRepo(repoDir, {
  failOn = "high",
  disabledRules = [],
  maxFiles = DEFAULT_MAX_FILES,
  maxBytes = DEFAULT_MAX_BYTES,
  maxLineChars = MAX_LINE_CHARS,
  useGit = true,
  hostProbe = true,
  pathEnv = process.env.PATH || "",
  salt = REDACT_SALT,
} = {}) {
  const threshold = validateFailOn(failOn);
  if (!repoDir) {
    throw new SkillError(
      makeErrorCode(PREFIX, "USAGE"),
      "Missing required <repo-dir> argument.",
      {
        skill: SKILL,
        exitCode: EXIT_CODES.USAGE,
        side_effects: "none",
        retries_safe: 0,
        fix: "Pass a repository directory path, or run with --selftest.",
      }
    );
  }
  const root = resolve(repoDir);
  let st;
  try {
    st = lstatSync(root);
  } catch (err) {
    throw new SkillError(
      makeErrorCode(PREFIX, "TARGET_NOT_FOUND"),
      "Repository directory does not exist: " + root,
      {
        skill: SKILL,
        exitCode: EXIT_CODES.USAGE,
        side_effects: "none",
        retries_safe: 0,
        fix: "Pass an existing directory path and rerun.",
        context: { path: root, cause: err?.code || err?.message },
      }
    );
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new SkillError(
      makeErrorCode(PREFIX, "TARGET_INVALID"),
      "Target must be a real directory, not a file or symbolic link: " + root,
      {
        skill: SKILL,
        exitCode: EXIT_CODES.USAGE,
        side_effects: "none",
        retries_safe: 0,
        fix: "Pass a real repository directory path.",
        context: { path: root },
      }
    );
  }

  const hostScanners = probeHostScanners({ pathEnv, skip: !hostProbe });
  const disabledSet = new Set(disabledRules || []);
  const enumRes = await enumerateRepoFiles(root, { useGit, maxFiles });

  const findings = [];
  const entryPoints = [];
  const knownSecrets = new Set();
  const occCounts = new Map();
  let filesScanned = 0;
  let truncatedFiles = 0;
  let skippedBinary = 0;
  let skippedLongLines = 0;
  let unreadableFiles = enumRes.unreadableEntries || 0;

  const nextOcc = (ruleId, file, normLine) => {
    const k = ruleId + "\0" + file + "\0" + sha256(String(normLine).trim().replace(/\s+/g, " "));
    const n = (occCounts.get(k) ?? 0) + 1;
    occCounts.set(k, n);
    return n;
  };

  const realRoot = (() => { try { return realpathSync(root); } catch { return resolve(root); } })();
  for (const rel of enumRes.files) {
    const abs = join(root, rel);
    try {
      const realParent = realpathSync(dirname(abs));
      if (realParent !== realRoot && !realParent.startsWith(realRoot + sep)) continue;
    } catch {}
    const read = readBoundedFile(abs, maxBytes);
    if (read.skipped) {
      if (read.skipped !== "not-file" && read.skipped !== "ELOOP" && !(read.skipped === "ENOENT" && enumRes.deletedFiles?.has(rel))) {
        unreadableFiles++;
      }
      continue;
    }
    if (!isLikelyText(rel, read.buf)) {
      skippedBinary++;
      continue;
    }
    filesScanned++;
    if (read.truncated) truncatedFiles++;

    const text = read.buf.toString("utf8");
    const lines = text.split(/\r\n?|\n/);
    const isWorkflow = WORKFLOW_PATH_RE.test(rel);
    const isCodeFile = CODE_EXT.test(rel) || !extname(rel);

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const lineNum = i + 1;
      if (!line) continue;

      // 1. Secret scan (ALWAYS runs, even on long lines; NEVER emits raw secret)
      const tokens = new Set();
      for (const sr of SECRET_RULES) {
        sr.re.lastIndex = 0;
        let m;
        while ((m = sr.re.exec(line))) {
          if (!sr.ok(m[0], line, m.index, m[1])) {
            tokens.add(extractSecretToken(m[0]));
          }
        }
      }
      for (const tok of tokens) {
        knownSecrets.add(tok);
        if (isRuleDisabled("code/secret/hardcoded", "code/secret", disabledSet)) continue;
        const idLine = line.length > maxLineChars ? sha256(line) : line;
        const occ = nextOcc("code/secret/hardcoded", rel, idLine);
        findings.push({
          rule_id: "code/secret/hardcoded",
          family: "code/secret",
          severity: "critical",
          file: rel,
          line: lineNum,
          occurrence: occ,
          fingerprint: computeFingerprint("code/secret/hardcoded", rel, occ, idLine),
          message: "Hardcoded credential, API key, token, or private key material.",
          match_summary: redactMatch(tok, salt),
        });
      }

      if (line.length > maxLineChars) {
        if (isCodeFile || isWorkflow) skippedLongLines++;
        continue;
      }

      // 2. Entry points & trust boundaries (metadata only)
      if (isCodeFile && !isWorkflow && entryPoints.length < 200) {
        for (const ep of ENTRY_POINT_PATTERNS) {
          if (ep.re.test(line)) {
            entryPoints.push({ file: rel, line: lineNum, kind: ep.kind, label: ep.label });
            break;
          }
        }
      }

      // 3. Dangerous code sinks
      if (isCodeFile && !isWorkflow) {
        for (const rule of SINK_RULES) {
          if (isRuleDisabled(rule.id, rule.family, disabledSet)) continue;
          let matched = null;
          for (const p of rule.patterns) {
            const m = p.exec(line);
            if (m) { matched = m[0]; break; }
          }
          if (!matched) continue;
          const occ = nextOcc(rule.id, rel, line);
          findings.push({
            rule_id: rule.id,
            family: rule.family,
            severity: rule.severity,
            file: rel,
            line: lineNum,
            occurrence: occ,
            fingerprint: computeFingerprint(rule.id, rel, occ, line),
            message: rule.description,
            match_summary: redactMatch(matched, salt),
          });
        }
      }

      // 4. GitHub Actions CI workflow checks
      if (isWorkflow) {
        for (const rule of CI_RULES) {
          if (isRuleDisabled(rule.id, rule.family, disabledSet)) continue;
          let matched = null;
          for (const p of rule.patterns) {
            const m = p.exec(line);
            if (m) { matched = m[0]; break; }
          }
          if (!matched) continue;
          const occ = nextOcc(rule.id, rel, line);
          findings.push({
            rule_id: rule.id,
            family: rule.family,
            severity: rule.severity,
            file: rel,
            line: lineNum,
            occurrence: occ,
            fingerprint: computeFingerprint(rule.id, rel, occ, line),
            message: rule.description,
            match_summary: redactMatch(matched, salt),
          });
        }
      }
    }
  }

  findings.sort((a, b) => {
    const sr = (SEVERITY_RANK[b.severity] ?? 0) - (SEVERITY_RANK[a.severity] ?? 0);
    if (sr !== 0) return sr;
    if (a.file !== b.file) return a.file < b.file ? -1 : 1;
    if (a.line !== b.line) return a.line - b.line;
    return a.rule_id < b.rule_id ? -1 : a.rule_id > b.rule_id ? 1 : 0;
  });

  const safeText = (s) => scrubSecrets(String(s), knownSecrets);
  for (const f of findings) f.file = safeText(f.file);
  for (const ep of entryPoints) ep.file = safeText(ep.file);
  const safeIgnored = enumRes.ignoredSecretFiles.map(safeText);

  const counts = { critical: 0, high: 0, medium: 0, low: 0, info: 0, total: findings.length };
  for (const f of findings) {
    if (Object.hasOwn(counts, f.severity)) counts[f.severity]++;
  }

  const incomplete = enumRes.truncated || Boolean(enumRes.gitFallback) || truncatedFiles > 0 || skippedLongLines > 0 || unreadableFiles > 0;
  const minRank = SEVERITY_RANK[threshold];
  const atOrAbove = findings.filter((f) => (SEVERITY_RANK[f.severity] ?? 0) >= minRank);

  let exitCode = EXIT_CODES.OK;
  if (atOrAbove.length > 0) exitCode = EXIT_CODES.FINDINGS;
  else if (incomplete) exitCode = EXIT_CODES.UNAVAILABLE;
  else if (findings.length > 0) exitCode = EXIT_CODES.WARNINGS;

  return {
    ok: exitCode < EXIT_CODES.UNAVAILABLE,
    exit_code: exitCode,
    scanner_version: SCANNER_VERSION,
    repo: basename(root),
    enumeration: {
      method: enumRes.method,
      files_scanned: filesScanned,
      skipped_binary: skippedBinary,
      unreadable_files: unreadableFiles,
      skipped_long_lines: skippedLongLines,
      git_fallback: Boolean(enumRes.gitFallback),
      truncated_file_list: enumRes.truncated,
      truncated_large_files: truncatedFiles,
      incomplete_coverage: incomplete,
    },
    host_scanners: hostScanners,
    counts,
    entry_points: entryPoints,
    ignored_secret_files: safeIgnored,
    disabled_rules: [...disabledSet].sort(),
    findings,
  };
}

export function formatScanHuman(res) {
  const lines = [
    "code-security-audit " + res.repo + ": " + res.counts.total + " finding(s) ("
      + res.counts.critical + " critical, " + res.counts.high + " high, "
      + res.counts.medium + " medium, " + res.counts.low + " low, " + res.counts.info + " info; "
      + "files=" + res.enumeration.files_scanned + ", entry_points=" + res.entry_points.length
      + ", host_scanners=" + res.host_scanners.found.map((s) => s.name).join(",") + ")",
  ];
  if (res.enumeration.incomplete_coverage) {
    lines.push("  [INCOMPLETE] Scan hit file, byte, line-length, or read-permission limits; coverage is partial.");
  }
  for (const f of res.findings) {
    const red = f.match_summary
      ? " [" + f.match_summary.prefix + " len=" + f.match_summary.length + " hash=" + f.match_summary.hash + "]"
      : "";
    lines.push("  [" + f.severity.toUpperCase() + "] " + f.rule_id + " at " + f.file + ":" + f.line + red + " (" + f.fingerprint + ") — " + f.message);
  }
  if (res.ignored_secret_files.length > 0) {
    lines.push("  [INFO] git-ignored local secret files present (paths only): " + res.ignored_secret_files.join(", "));
  }
  return lines.join("\n") + "\n";
}

export function formatScanMarkdown(res) {
  const lines = [
    "# Code security inventory: " + res.repo,
    "",
    "- Enumeration: " + res.enumeration.method + " (" + res.enumeration.files_scanned + " files scanned; incomplete=" + res.enumeration.incomplete_coverage + ")",
    "- Host scanners detected: " + (res.host_scanners.found.length ? res.host_scanners.found.map((s) => s.name).join(", ") : "none (builtin fallback)"),
    "- Entry points mapped: " + res.entry_points.length,
    "- Findings: " + res.counts.total + " (" + res.counts.critical + " critical, " + res.counts.high + " high, " + res.counts.medium + " medium)",
  ];
  if (res.ignored_secret_files.length > 0) {
    lines.push("- Ignored local secret files (info, paths only): " + res.ignored_secret_files.join(", "));
  }
  if (res.findings.length === 0) {
    lines.push("", "No static findings.");
    return lines.join("\n") + "\n";
  }
  lines.push("", "| Severity | Rule | Location | Match summary | Fingerprint |", "| --- | --- | --- | --- | --- |");
  for (const f of res.findings) {
    const ms = f.match_summary
      ? f.match_summary.prefix + " (len=" + f.match_summary.length + ", hash=" + f.match_summary.hash + ")"
      : "—";
    lines.push("| " + f.severity + " | " + f.rule_id + " | " + f.file + ":" + f.line + " | " + ms + " | " + f.fingerprint + " |");
  }
  return lines.join("\n") + "\n";
}

function buildSelftestCases() {
  return [
    {
      name: "clean-repo-passes",
      async run({ tempDir }) {
        const dir = join(tempDir, "clean-repo");
        mkdirSync(join(dir, "src"), { recursive: true });
        writeFileSync(join(dir, "src", "server.mjs"), "export function sum(a, b) { return a + b; }\n");
        const res = await scanRepo(dir, { useGit: false, hostProbe: false });
        if (!res.ok || res.exit_code !== EXIT_CODES.OK || res.findings.length !== 0) {
          return { ok: false, reason: "Expected exit 0 with 0 findings" };
        }
        return { ok: true, detail: "exit=0 findings=0" };
      },
    },
    {
      name: "synthetic-secret-canary-redacted",
      async run({ tempDir }) {
        const dir = join(tempDir, "secret-repo");
        mkdirSync(dir, { recursive: true });
        const canary = ["ghp", "_", "RepoSecCanary", "0123456789abcdefghij77"].join("");
        writeFileSync(join(dir, "config.js"), 'export const token = "' + canary + '";\n');
        const res = await scanRepo(dir, { useGit: false, hostProbe: false });
        const allText = JSON.stringify(res) + formatScanHuman(res) + formatScanMarkdown(res);
        if (res.exit_code !== EXIT_CODES.FINDINGS) {
          return { ok: false, reason: "Expected exit 5 on hardcoded secret" };
        }
        if (allText.includes(canary)) {
          return { ok: false, reason: "Secret canary leaked into output" };
        }
        return { ok: true, detail: "exit=5 redacted=true" };
      },
    },
    {
      name: "sinks-entry-points-and-ci-detected",
      async run({ tempDir }) {
        const dir = join(tempDir, "vuln-repo");
        mkdirSync(join(dir, ".github", "workflows"), { recursive: true });
        writeFileSync(join(dir, "api.mjs"), [
          "app.get('/items', (req, res) => {",
          "  const q = `SELECT * FROM items WHERE id = ${req.query.id}`;",
          "  " + ["exec", "Sync"].join("") + "(`ls ${req.query.dir}`);",
          "});",
        ].join("\n") + "\n");
        writeFileSync(join(dir, ".github", "workflows", "ci.yml"), "steps:\n  - uses: example-org/action@main\n");
        const res = await scanRepo(dir, { useGit: false, hostProbe: false });
        const ids = new Set(res.findings.map((f) => f.rule_id));
        if (!ids.has("code/sink/sql-injection") || !ids.has("code/sink/command-injection") || !ids.has("code/ci/unpinned-action") || res.entry_points.length === 0) {
          return { ok: false, reason: "Expected SQLi, command injection, unpinned action, and entry point" };
        }
        return { ok: true, detail: "findings=" + res.findings.length + " entry_points=" + res.entry_points.length };
      },
    },
    {
      name: "host-scanner-probe-fallback",
      async run() {
        const probe = probeHostScanners({ pathEnv: "" });
        if (!probe.probed || probe.mode !== "builtin_fallback" || probe.found.length !== 0) {
          return { ok: false, reason: "Expected clean builtin_fallback on empty PATH" };
        }
        return { ok: true, detail: "mode=" + probe.mode };
      },
    },
  ];
}

export async function main(argv = process.argv.slice(2), io = {}) {
  return runCli({
    skill: SKILL,
    prefix: PREFIX,
    argv,
    spec: FLAG_SPEC,
    usage: USAGE,
    selftest: buildSelftestCases(),
    ...io,
    async main({ flags, positionals }) {
      if (positionals.length > 1) {
        throw new SkillError(
          makeErrorCode(PREFIX, "USAGE"),
          "Expected a single <repo-dir> argument, received " + positionals.length + ".",
          {
            skill: SKILL,
            exitCode: EXIT_CODES.USAGE,
            side_effects: "none",
            retries_safe: 0,
            fix: "Pass one repository directory path.",
          }
        );
      }
      const target = positionals[0];
      const maxFiles = parsePositiveInt(flags["max-files"], "--max-files", DEFAULT_MAX_FILES);
      const maxBytes = parsePositiveInt(flags["max-bytes"], "--max-bytes", DEFAULT_MAX_BYTES);
      const maxLineChars = parsePositiveInt(flags["max-line-chars"], "--max-line-chars", MAX_LINE_CHARS);
      const res = await scanRepo(target, {
        failOn: flags["fail-on"],
        disabledRules: flags.disable,
        maxFiles,
        maxBytes,
        maxLineChars,
        useGit: !flags["no-git"],
        hostProbe: !flags["no-host-probe"],
      });

      if (flags.out) {
        if (flags.json) {
          writeJsonAtomic(flags.out, res, { force: flags.force, skill: SKILL, prefix: PREFIX });
        } else {
          const text = flags.markdown ? formatScanMarkdown(res) : formatScanHuman(res);
          writeFileAtomic(flags.out, text, { force: flags.force, skill: SKILL, prefix: PREFIX });
        }
      }

      if (flags.json) return { data: res, exitCode: res.exit_code };
      return {
        text: flags.markdown ? formatScanMarkdown(res) : formatScanHuman(res),
        exitCode: res.exit_code,
      };
    },
  });
}

const invoked = (() => { try { return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } })();
if (invoked) {
  const code = await main(process.argv.slice(2));
  process.exit(code);
}
