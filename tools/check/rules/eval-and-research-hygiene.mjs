import { lstatSync, readFileSync } from "node:fs";
import { basename, dirname, join, normalize, sep } from "node:path";
import { finding, lineOf } from "../lib.mjs";
import { isPrivateHostname, scanOutboundText } from "../../research/hygiene.mjs";
import { validateResearchDoc } from "../../research/schema.mjs";

export const id = "eval-and-research-hygiene";
export const description = "no evals/ references leak into installed docs or manifests, RESEARCH.md lives at skills/<slug>/RESEARCH.md outside references/ and passes schema checks, evals/ stays clean of secrets and private host data, and evals/precheck.mjs follows the offline dual-mode contract";

export const CODE_EVAL_REF_LEAK = "GSKILLS_CHECK_EVAL_REF_LEAK";
export const CODE_RESEARCH_PLACEMENT = "GSKILLS_CHECK_RESEARCH_PLACEMENT";
export const CODE_RESEARCH_SCHEMA = "GSKILLS_CHECK_RESEARCH_SCHEMA";
export const CODE_EVAL_SYMLINK = "GSKILLS_CHECK_EVAL_SYMLINK";
export const CODE_EVAL_FIXTURE_SKILL_MD = "GSKILLS_CHECK_EVAL_FIXTURE_SKILL_MD";
export const CODE_EVAL_HYGIENE = "GSKILLS_CHECK_EVAL_HYGIENE";
export const CODE_EVAL_SCHEMA = "GSKILLS_CHECK_EVAL_SCHEMA";
export const CODE_EVAL_PRECHECK = "GSKILLS_CHECK_EVAL_PRECHECK";

const INSTALLED_ROOT_MANIFESTS = new Set([
  "sets.json",
  "levels.json",
  "gskills.json",
  "guard.json",
  "brain-modes.json",
]);

const EXPLICIT_EVAL_REF_RE = /(?:skills\/[^/\s"'\x60)]+\/evals\/|(?:^|[\s"'\x60(])\.\/evals\/|(?:^|[\s"'\x60(./])evals\/(?:precheck\.mjs|manifest\.json|tasks\/|fixtures\/))/;
const URL_RE = /https?:\/\/[^\s"'\x60<>\)\]]+/gi;
const BARE_PRIVATE_HOST_RE = /\b[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9-]+)*\.(?:ts\.net|internal)\b/i;
const CREDENTIAL_PATH_RE = /(?:~|\/(?:Users|home)\/[A-Za-z][\w.-]*)\/\.(?:ssh|aws|gnupg|netrc|kube)(?:\/|\b)/;

const FORBIDDEN_PRECHECK_MODULES = new Set([
  "node:http",
  "node:https",
  "node:http2",
  "node:net",
  "node:tls",
  "node:dns",
  "node:dgram",
  "http",
  "https",
  "http2",
  "net",
  "tls",
  "dns",
  "dgram",
  "undici",
  "node-fetch",
  "axios",
  "got",
  "ws",
]);

const PAID_API_KEY_RE = /\b(?:ANTHROPIC_API_KEY|OPENAI_API_KEY|GEMINI_API_KEY|GOOGLE_API_KEY|OPENROUTER_API_KEY|EXA_API_KEY|RIVER_API_KEY|XAI_API_KEY|DEEPSEEK_API_KEY)\b/;
const NETWORK_API_RE = /\b(?:globalThis\s*\.\s*fetch|fetch\s*\(|WebSocket\b|XMLHttpRequest\b)/;
const NETWORK_CLI_RE = /(?:(?:spawn|spawnSync|execFile|execFileSync)\s*\(\s*["'\x60](?:curl|wget)["'\x60]|(?:exec|execSync)\s*\(\s*["'\x60][^"'\x60]*\b(?:curl|wget)\b)/;
const DYNAMIC_EVAL_RE = /\b(?:eval\s*\(|new\s+Function\s*\()/;

function stripMarkdownCode(text) {
  return text
    .replace(/^(\x60{3,}|~{3,})[^\n]*\n[\s\S]*?^\1[^\n]*$/gm, (m) => m.replace(/[^\n]/g, " "))
    .replace(/\x60[^\x60\n]*\x60/g, (m) => " ".repeat(m.length));
}

// Strip JS comments while preserving string literals and newlines so line numbers remain exact.
function stripJsComments(source) {
  let out = "";
  let i = 0;
  const n = source.length;
  while (i < n) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === '"' || ch === "'" || ch === "\x60") {
      const quote = ch;
      out += ch;
      i++;
      while (i < n) {
        const c = source[i];
        out += c;
        i++;
        if (c === "\\" && i < n) {
          out += source[i];
          i++;
        } else if (c === quote) {
          break;
        }
      }
      continue;
    }
    if (ch === "/" && next === "/") {
      out += "  ";
      i += 2;
      while (i < n && source[i] !== "\n") {
        out += " ";
        i++;
      }
      continue;
    }
    if (ch === "/" && next === "*") {
      out += "  ";
      i += 2;
      while (i < n) {
        if (source[i] === "*" && source[i + 1] === "/") {
          out += "  ";
          i += 2;
          break;
        }
        out += source[i] === "\n" ? "\n" : " ";
        i++;
      }
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function isSymlinkPath(root, rel) {
  const parts = rel.split("/");
  let cur = root;
  for (const part of parts) {
    cur = join(cur, part);
    const st = lstatSync(cur, { throwIfNoEntry: false });
    if (st?.isSymbolicLink()) return true;
  }
  return false;
}

function isEvalRepoPath(repoRel) {
  const norm = repoRel.replace(/\\/g, "/").replace(/^\.\//, "");
  return /^skills\/[^/]+\/evals(?:\/|$)/.test(norm) && !norm.startsWith("skills/conventions/");
}

function checkInstalledSkillDocForEvalLeaks(rel, raw, out) {
  const stripped = stripMarkdownCode(raw);
  const strippedLines = stripped.split(/\r?\n/);
  const reportedLines = new Set();

  strippedLines.forEach((line, i) => {
    const targets = [...line.matchAll(/!?\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g)].map((m) => m[1]);
    const ref = /^\s{0,3}\[[^\]]+\]:\s*<?(\S+?)>?(\s|$)/.exec(line);
    if (ref) targets.push(ref[1]);
    for (const t of targets) {
      if (/^[a-z][a-z0-9+.-]*:/i.test(t) || t.startsWith("#") || t.startsWith("//")) continue;
      let p = t.split("#")[0].split("?")[0];
      if (!p) continue;
      try { p = decodeURI(p); } catch {}
      const resolved = (p.startsWith("/") ? normalize(p.slice(1)) : normalize(join(dirname(rel), p))).split(sep).join("/");
      if (isEvalRepoPath(resolved)) {
        reportedLines.add(i + 1);
        out.push(finding(id, rel, i + 1, CODE_EVAL_REF_LEAK + ": installed skill doc links to non-distributed evals/ path (" + t + ")"));
      }
    }
  });

  raw.split(/\r?\n/).forEach((line, i) => {
    if (reportedLines.has(i + 1)) return;
    if (EXPLICIT_EVAL_REF_RE.test(line)) {
      out.push(finding(id, rel, i + 1, CODE_EVAL_REF_LEAK + ": installed skill doc references non-distributed evals/ content; evals/ is never installed on user machines"));
    }
  });
}

function checkRootManifestForEvalLeaks(rel, raw, out) {
  raw.split(/\r?\n/).forEach((line, i) => {
    if (EXPLICIT_EVAL_REF_RE.test(line)) {
      out.push(finding(id, rel, i + 1, CODE_EVAL_REF_LEAK + ": installed manifest/config references non-distributed evals/ path"));
    }
  });
  try {
    const parsed = JSON.parse(raw);
    if (rel === "sets.json" && parsed?.sets && typeof parsed.sets === "object") {
      for (const [setName, setCfg] of Object.entries(parsed.sets)) {
        if (Array.isArray(setCfg?.skills) && setCfg.skills.some((s) => s === "evals" || String(s).includes("/evals"))) {
          out.push(finding(id, rel, 0, CODE_EVAL_REF_LEAK + ": set " + JSON.stringify(setName) + " references an evals/ entry"));
        }
      }
    }
    if (rel === "brain-modes.json" && parsed?.skills && typeof parsed.skills === "object") {
      for (const name of Object.keys(parsed.skills)) {
        if (name === "evals" || name.includes("/evals")) {
          out.push(finding(id, rel, 0, CODE_EVAL_REF_LEAK + ": brain-modes.json lists an evals/ entry (" + name + ")"));
        }
      }
    }
  } catch {
    // Malformed JSON is reported by existing dedicated rules.
  }
}

function checkEvalFileHygiene(ctx, rel, out) {
  if (isSymlinkPath(ctx.root, rel)) {
    out.push(finding(id, rel, 0, CODE_EVAL_SYMLINK + ": symbolic link is forbidden inside skills/<slug>/evals/"));
    return;
  }

  if (basename(rel).toLowerCase() === "skill.md") {
    out.push(finding(id, rel, 0, CODE_EVAL_FIXTURE_SKILL_MD + ": eval files and fixtures must never be named SKILL.md (rename so skill discovery tools never index them)"));
  }

  const text = ctx.text(rel);
  if (text == null) {
    const raw = readFileSync(join(ctx.root, rel)).toString("latin1");
    raw.split(/\r?\n/).forEach((line, i) => {
      const scan = scanOutboundText(line);
      if (!scan.ok) {
        for (const f of scan.findings) {
          if (f.kind === "secret" || f.kind === "sealed-data") {
            out.push(finding(id, rel, i + 1, CODE_EVAL_HYGIENE + ": binary eval file contains " + f.label));
          }
        }
      }
    });
    return;
  }

  if (/^skills\/[^/]+\/evals\/(?:manifest\.json|tasks\/[^/]+\.json)$/.test(rel)) {
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (e) {
      out.push(finding(id, rel, 0, CODE_EVAL_SCHEMA + ": invalid JSON (" + e.message + ")"));
      parsed = null;
    }
    if (parsed !== null && (typeof parsed !== "object" || Array.isArray(parsed))) {
      out.push(finding(id, rel, 0, CODE_EVAL_SCHEMA + ": expected a JSON object"));
    }
  }

  text.split(/\r?\n/).forEach((line, i) => {
    const ln = i + 1;
    const scan = scanOutboundText(line);
    if (!scan.ok) {
      for (const f of scan.findings) {
        out.push(finding(id, rel, ln, CODE_EVAL_HYGIENE + ": eval file contains " + f.label + "; use synthetic reserved values (example.com, 555-01xx, 192.0.2.x, /home/user)"));
      }
    }
    URL_RE.lastIndex = 0;
    let m;
    while ((m = URL_RE.exec(line))) {
      const candidate = m[0].replace(/[.,;:'"]+$/, "");
      try {
        const u = new URL(candidate);
        if (u.username || u.password) {
          out.push(finding(id, rel, ln, CODE_EVAL_HYGIENE + ": eval URL contains embedded credentials"));
        } else if (isPrivateHostname(u.hostname)) {
          out.push(finding(id, rel, ln, CODE_EVAL_HYGIENE + ": eval URL targets a private, loopback, or tailnet host (" + u.hostname + "); use example.com or RFC 5737 test hosts"));
        }
      } catch {
        // Ignore non-URL template snippets such as https://<host>/...
      }
    }
    if (BARE_PRIVATE_HOST_RE.test(line)) {
      out.push(finding(id, rel, ln, CODE_EVAL_HYGIENE + ": eval file contains a private or tailnet hostname (.ts.net / .internal)"));
    }
    if (CREDENTIAL_PATH_RE.test(line)) {
      out.push(finding(id, rel, ln, CODE_EVAL_HYGIENE + ": eval file references a real-host credential or key directory (~/.ssh, ~/.aws, ~/.gnupg, ~/.netrc, ~/.kube)"));
    }
  });
}

function checkPrecheckContract(rel, text, out) {
  const code = stripJsComments(text);

  const importPatterns = [
    /\b(?:import|export)\s[^;]*?\sfrom\s*["'\x60]([^"'\x60]+)["'\x60]/g,
    /\bimport\s*["'\x60]([^"'\x60]+)["'\x60]/g,
    /\bimport\s*\(\s*["'\x60]([^"'\x60]+)["'\x60]\s*\)/g,
    /\brequire\s*\(\s*["'\x60]([^"'\x60]+)["'\x60]\s*\)/g,
  ];
  for (const re of importPatterns) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(code))) {
      const spec = m[1];
      const ln = lineOf(code, m.index);
      if (FORBIDDEN_PRECHECK_MODULES.has(spec)) {
        out.push(finding(id, rel, ln, CODE_EVAL_PRECHECK + ": precheck.mjs must be strictly offline and may not import network module " + JSON.stringify(spec)));
      } else if (!spec.startsWith("node:") && !spec.startsWith("./") && !spec.startsWith("../")) {
        out.push(finding(id, rel, ln, CODE_EVAL_PRECHECK + ": precheck.mjs must be self-contained (node:* built-ins or relative imports only; found " + JSON.stringify(spec) + ")"));
      }
    }
  }

  code.split(/\r?\n/).forEach((line, i) => {
    const ln = i + 1;
    if (NETWORK_API_RE.test(line)) {
      out.push(finding(id, rel, ln, CODE_EVAL_PRECHECK + ": precheck.mjs must not invoke network APIs (fetch, WebSocket, XMLHttpRequest)"));
    }
    if (NETWORK_CLI_RE.test(line)) {
      out.push(finding(id, rel, ln, CODE_EVAL_PRECHECK + ": precheck.mjs must not invoke curl or wget"));
    }
    if (PAID_API_KEY_RE.test(line)) {
      out.push(finding(id, rel, ln, CODE_EVAL_PRECHECK + ": precheck.mjs must remain a $0 deterministic grader and must not read paid model/search API keys"));
    }
    if (DYNAMIC_EVAL_RE.test(line)) {
      out.push(finding(id, rel, ln, CODE_EVAL_PRECHECK + ": precheck.mjs must not use eval() or new Function()"));
    }
  });

  const hasStaticMode = /["'\x60]static["'\x60]/.test(code);
  const hasGradeMode = /["'\x60]grade["'\x60]/.test(code);
  const hasJsonOut = /\bJSON\.stringify\b/.test(code);
  if (!hasStaticMode || !hasGradeMode) {
    out.push(finding(id, rel, 1, CODE_EVAL_PRECHECK + ': precheck.mjs must implement the dual-mode offline contract ("static" and "grade" modes)'));
  }
  if (!hasJsonOut) {
    out.push(finding(id, rel, 1, CODE_EVAL_PRECHECK + ": precheck.mjs must emit structured JSON via JSON.stringify"));
  }
}

export function run(ctx) {
  const out = [];
  const fileSet = new Set(ctx.files);
  const skillSlugs = new Set();

  for (const rel of ctx.files) {
    const m = /^skills\/([^/]+)\/SKILL\.md$/.exec(rel);
    if (m) skillSlugs.add(m[1]);
  }

  // Catch an empty or dangling symlinked skills/<slug>/evals directory on disk.
  for (const slug of [...skillSlugs].sort()) {
    const evalsRel = "skills/" + slug + "/evals";
    const st = lstatSync(join(ctx.root, evalsRel), { throwIfNoEntry: false });
    if (st?.isSymbolicLink()) {
      out.push(finding(id, evalsRel, 0, CODE_EVAL_SYMLINK + ": skills/" + slug + "/evals must not be a symbolic link"));
    }
  }

  for (const rel of ctx.files) {
    if (INSTALLED_ROOT_MANIFESTS.has(rel)) {
      const raw = ctx.text(rel);
      if (raw != null) checkRootManifestForEvalLeaks(rel, raw, out);
      continue;
    }

    const skillMatch = /^skills\/([^/]+)\/(.+)$/.exec(rel);
    if (!skillMatch) continue;
    const [, slug, sub] = skillMatch;
    if (slug === "conventions") continue;

    if (sub.startsWith("evals/")) {
      checkEvalFileHygiene(ctx, rel, out);
      if (sub === "evals/precheck.mjs") {
        const text = ctx.text(rel);
        if (text != null) checkPrecheckContract(rel, text, out);
      }
      continue;
    }

    if (basename(sub).toLowerCase() === "research.md") {
      if (sub !== "RESEARCH.md") {
        const inIndexedDir = sub.startsWith("references/") || sub.startsWith("sections/");
        out.push(finding(
          id,
          rel,
          0,
          CODE_RESEARCH_PLACEMENT +
            ": research docs must live at skills/" + slug + "/RESEARCH.md" +
            (inIndexedDir
              ? " (never under references/ or sections/, which the skill resolver and contract-lines extractor index)"
              : " with exact uppercase filename RESEARCH.md at the skill root"),
        ));
      } else if (!fileSet.has("skills/" + slug + "/SKILL.md")) {
        out.push(finding(id, rel, 0, CODE_RESEARCH_PLACEMENT + ": RESEARCH.md has no sibling skills/" + slug + "/SKILL.md"));
      } else if (isSymlinkPath(ctx.root, rel)) {
        out.push(finding(id, rel, 0, CODE_RESEARCH_PLACEMENT + ": skills/" + slug + "/RESEARCH.md must not be a symbolic link"));
      } else {
        const text = ctx.text(rel);
        if (text == null) {
          out.push(finding(id, rel, 0, CODE_RESEARCH_SCHEMA + ": skills/" + slug + "/RESEARCH.md is not readable UTF-8 text"));
        } else {
          const check = validateResearchDoc(text, { expectedSkill: slug });
          if (!check.ok) {
            for (const err of check.errors) {
              out.push(finding(id, rel, 0, CODE_RESEARCH_SCHEMA + ": " + err));
            }
          }
        }
      }
    }

    if (/\.mdx?$/i.test(sub)) {
      const raw = ctx.text(rel);
      if (raw != null) checkInstalledSkillDocForEvalLeaks(rel, raw, out);
    }
  }

  return out;
}
