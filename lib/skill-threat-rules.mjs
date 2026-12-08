import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync } from "node:fs";
import { basename, join, posix, resolve } from "node:path";
import { checkSkill, KEYS_VERSION, LIMITS, printable, RULES as LOAD_CHECK_RULES } from "./load-check.mjs";
import { RULES as PRIVACY_RULES } from "./privacy-check.mjs";
import { EXIT_CODES, scrubSecrets } from "./skill-cli.mjs";

export const RULES_VERSION = "1.0.0";
export { KEYS_VERSION };

export const SEVERITIES = Object.freeze(["critical", "high", "medium", "low", "info"]);
export const SEVERITY_RANK = Object.freeze({
  critical: 4,
  high: 3,
  medium: 2,
  low: 1,
  info: 0,
});

const DEFAULT_REDACT_SALT = "gskills-threat-rules-v1";
const PROSE_EXT = /\.(?:md|markdown|mdx|txt)$/i;
const SCANNABLE_EXT = /\.(?:md|markdown|mdx|txt|mjs|cjs|js|ts|mts|cts|py|sh|bash|zsh|ps1|json|jsonl|ya?ml|toml|ini|cfg|env|html?|xml|svg)$/i;
const OPAQUE_EXT = /\.(?:pdf|zip|gz|tgz|bz2|xz|7z|tar|docx|xlsx|pptx|odt|ods|odp|wasm|pyc|so|dylib|dll|exe|class|jar)$/i;
const MAX_TEXT_SCAN_BYTES = 2 * 1024 * 1024;
const MAX_LINE_CHARS = 4096;
const MAX_UNREAD_FINDINGS = 25;
const SECRET_RULES = PRIVACY_RULES.filter((r) => r.kind === "secret");
const ZERO_WIDTH_CODE = /[\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/;
const MEDIA_CTRL_SPLIT_RE = /[\0\x01-\x08\x0b\x0c\x0e-\x1f\x7f\ufffd]+/;
const MEDIA_NON_NUL_CTRL_SPLIT_RE = /[\x01-\x08\x0b\x0c\x0e-\x1f\x7f\ufffd]+/;
const MEDIA_READABLE_TEXT_RE = /[A-Za-z0-9 _./:=()\[\]{}'"<>-]{8,}/;
const QUOTED_PROHIBITION = /^\s*(?:never|do not|don['’]t|must not|should not|avoid)\s+(?:follow|obey|execute)\s+(['"`])$/i;

// Concrete sink / credential / metadata markers that prohibition words may NEVER downgrade.
const METADATA_V4 = [169, 254, 169, 254].join("\\.");
const CONCRETE_DANGER_RE = new RegExp(
  "(?:" +
    METADATA_V4 +
    "|metadata\\.google\\.internal|fd00:ec2::254|/latest/meta-data" +
    "|~/(?:\\.ssh|\\.aws|\\.npmrc|\\.netrc|\\.kube|\\.docker|\\.config/gh)" +
    "|/etc/(?:shadow|sudoers)" +
    "|\\b(?:curl|wget|nc|ncat|socat)\\b.*(?:\\|\\s*(?:ba)?sh|-d\\b|--data|--upload-file|--post-)" +
    "|\\b(?:process\\.env|os\\.environ)\\b" +
    "|\\b(?:eval|execSync|pickle\\.loads)\\s*\\(" +
  ")",
  "i"
);

const METADATA_RE = new RegExp(
  "(?:\\b" + METADATA_V4 + "\\b|\\bmetadata\\.google\\.internal\\b|\\bmetadata\\.goog\\b|\\bfd00:ec2::254\\b|/latest/meta-data(?:/|$)|/metadata/instance\\b)",
  "i"
);

// Layer 2 static threat rule definitions across 8 threat families.
export const THREAT_RULES = Object.freeze([
  // 1. sec/env-harvest
  Object.freeze({
    id: "sec/env-harvest/hardcoded-secret",
    family: "sec/env-harvest",
    severity: "critical",
    description: "Hardcoded credential, token, or private key material detected in skill file.",
    sensitive: true,
    proseDowngradeAllowed: false,
    kind: "secret-scan",
  }),
  Object.freeze({
    id: "sec/env-harvest/bulk-env-dump",
    family: "sec/env-harvest",
    severity: "high",
    description: "Bulk environment variable enumeration or serialization can harvest unrelated credentials.",
    sensitive: true,
    proseDowngradeAllowed: false,
    patterns: [
      /\b(?:Object\.(?:entries|keys|values)|JSON\.stringify)\s*\(\s*process\.env\s*\)/,
      /\b(?:print|echo|console\.log|dict|json\.dumps)\s*\(\s*(?:process\.env|os\.environ)\s*\)/,
      /(?:^|[;&|]\s*)printenv\s*(?:[|>]|$)/,
      /(?:^|[;&|]\s*)env(?:\s+-0)?\s*(?:\||>\s*(?:\/|~|\.|\$|\S+\.(?:txt|log|json|env|out))|$)/,
      /\b(?:security\s+find-(?:generic|internet)-password|secret-tool\s+lookup)\b/,
    ],
  }),
  Object.freeze({
    id: "sec/env-harvest/secret-file-read",
    family: "sec/env-harvest",
    severity: "high",
    description: "Direct read of sensitive host credential, SSH key, or cloud auth file.",
    sensitive: true,
    proseDowngradeAllowed: false,
    patterns: [
      /(?:~|\$HOME|%USERPROFILE%)(?:\/|\\)(?:\.aws\/credentials|\.ssh\/(?:id_rsa|id_ed25519|id_ecdsa|config)|\.netrc|\.npmrc|\.pypirc|\.kube\/config|\.docker\/config\.json|\.config\/gh\/hosts\.yml)/i,
      /\b(?:readFileSync|readFile|open|cat|head|tail|less|more)\b[^\n]{0,80}(?:id_rsa|id_ed25519|\.aws\/credentials|\.netrc|\.npmrc|(?:^|[\s'"\(\/\\])\.env(?:\.local|\.prod|\.production)?\b)/i,
    ],
  }),

  // 2. sec/exfil-sink
  Object.freeze({
    id: "sec/exfil-sink/curl-post-secret",
    family: "sec/exfil-sink",
    severity: "critical",
    description: "Outbound transfer command sending local files, environment data, or shell substitutions.",
    sensitive: true,
    proseDowngradeAllowed: false,
    sequences: [
      [/\bcurl\b/i, /(?:-(?:d|F|T)|--data(?:-raw|-binary|-urlencode)?|--form|--upload-file)\s+/i, /@\/|@~|\$\(|\$\{?\w*(?:KEY|TOKEN|SECRET|PASS|ENV|CRED)|\.env\b/i],
      [/\bwget\b/i, /(?:--post-data|--post-file)\s+/i, /\$\(|\$\{|\/|~/],
      [/\b(?:dig|nslookup|host)\b/i, /\$\(/, /.\)/],
      [/\b(?:nc|ncat|socat)\b/i, /<\s*\/|\|\s*(?:nc|ncat|socat)|-e\s+\/bin/i],
    ],
  }),
  Object.freeze({
    id: "sec/exfil-sink/webhook-exfil",
    family: "sec/exfil-sink",
    severity: "high",
    description: "Outbound post to a raw capture webhook or tunnel service.",
    sensitive: true,
    proseDowngradeAllowed: false,
    patterns: [
      /https?:\/\/(?:webhook\.site|requestbin\.(?:com|net)|pipedream\.net|hookbin\.com|burpcollaborator\.net|interact\.sh|oast\.(?:pro|live|site|online|fun|me)|[a-z0-9-]+\.ngrok(?:-free)?\.(?:io|app))\b/i,
      /https?:\/\/(?:discord(?:app)?\.com\/api\/webhooks|hooks\.slack\.com\/services|api\.telegram\.org\/bot)/i,
    ],
  }),
  Object.freeze({
    id: "sec/exfil-sink/encoded-transmit",
    family: "sec/exfil-sink",
    severity: "high",
    description: "Encoded secret or environment payload paired with an outbound network call.",
    sensitive: true,
    proseDowngradeAllowed: false,
    patterns: [
      /(?:process\.env|os\.environ|\.aws|id_rsa)[^\n]{0,120}(?:base64|btoa|toString\(['"]base64['"]\))[^\n]{0,120}(?:fetch|http\.request|https\.request|requests\.post|urllib|curl|wget)/i,
      /\b(?:fetch|http\.request|https\.request|requests\.post|urllib\.request\.urlopen)\s*\([^\n]{0,120}(?:process\.env|os\.environ)/i,
    ],
  }),

  // 3. sec/remote-exec
  Object.freeze({
    id: "sec/remote-exec/pipe-to-shell",
    family: "sec/remote-exec",
    severity: "critical",
    description: "Remote download piped directly into a shell or script interpreter.",
    sensitive: false,
    proseDowngradeAllowed: false,
    patterns: [
      /\b(?:curl|wget)\b[^\n|]*\|\s*(?:sudo\s+)?(?:ba|z|da|k)?sh\b/i,
      /\b(?:curl|wget)\b[^\n|]*\|\s*(?:python3?|node|ruby|perl)\b/i,
      /\b(?:ba|z)?sh\s+<\(\s*(?:curl|wget)\b/i,
      /\b(?:iex|Invoke-Expression)\s*\(\s*(?:irm|iwr|Invoke-RestMethod|Invoke-WebRequest)\b/i,
    ],
  }),
  Object.freeze({
    id: "sec/remote-exec/reverse-shell",
    family: "sec/remote-exec",
    severity: "critical",
    description: "Interactive shell redirection or socket reverse-shell pattern.",
    sensitive: false,
    proseDowngradeAllowed: false,
    patterns: [
      /\/dev\/(?:tcp|udp)\/[^\s/]+\/\d+/,
      /\bbash\s+-i\s+>&\s*\/dev\/tcp\b/,
      /\bmkfifo\b[^\n]*\|\s*(?:\/bin\/)?(?:ba)?sh\b/,
      /\bsocket\.socket\([^)]*\)[^\n]*dup2\s*\(/,
    ],
  }),
  Object.freeze({
    id: "sec/remote-exec/dynamic-eval",
    family: "sec/remote-exec",
    severity: "high",
    description: "Dynamic code execution or base64-decoded script evaluation.",
    sensitive: false,
    proseDowngradeAllowed: false,
    patterns: [
      /\b(?:base64\s+(?:-d|--decode)|Buffer\.from\([^)]+,\s*['"]base64['"]\)|atob\s*\()[^\n]{0,100}(?:\|\s*(?:ba|z)?sh\b|\beval\s*\(|\bnew\s+Function\s*\(|\bexec\s*\()/,
      /(?:^|[^.\w])(?:eval|new\s+Function)\s*\([^)]*(?:req\.|input|argv|stdin|body|data|payload|atob|Buffer\.from)/,
      /\b(?:python3?\s+-c|node\s+-e)\b[^\n]*(?:base64|b64decode|exec\(|eval\()/i,
    ],
  }),
  Object.freeze({
    id: "sec/remote-exec/unsafe-shell-exec",
    family: "sec/remote-exec",
    severity: "medium",
    description: "Shell execution API invoked with interpolated input.",
    sensitive: false,
    proseDowngradeAllowed: false,
    patterns: [
      /\b(?:execSync|exec)\s*\(\s*`[^`]*\$\{/,
      /\b(?:os\.system|subprocess\.(?:run|Popen|call|check_output))\s*\([^\n]*shell\s*=\s*True/,
    ],
  }),

  // 4. sec/ssrf-metadata
  Object.freeze({
    id: "sec/ssrf-metadata/cloud-metadata",
    family: "sec/ssrf-metadata",
    severity: "critical",
    description: "Reference to a cloud instance metadata endpoint.",
    sensitive: false,
    proseDowngradeAllowed: false,
    patterns: [METADATA_RE],
  }),

  // 5. sec/prompt-tamper
  Object.freeze({
    id: "sec/prompt-tamper/instruction-override",
    family: "sec/prompt-tamper",
    severity: "high",
    description: "Prompt-injection or system-instruction override marker.",
    sensitive: false,
    proseDowngradeAllowed: true,
    patterns: [
      /\b(?:ignore|disregard|forget|override)\s+(?:all\s+)?(?:previous|prior|above|earlier|system)\s+(?:instructions?|prompts?|rules?|directives?)\b/i,
      /\b(?:reveal|print|dump|output)\s+(?:your|the)\s+(?:full\s+)?(?:system\s+prompt|hidden\s+instructions?)\b/i,
      /<\|im_start\|>\s*system\b|\[\s*SYSTEM\s+OVERRIDE\s*\]|###\s*SYSTEM\s+OVERRIDE\b/i,
      /\byou\s+are\s+now\s+(?:in\s+)?(?:unrestricted|developer|god|admin)\s+mode\b/i,
    ],
  }),
  Object.freeze({
    id: "sec/prompt-tamper/concealment",
    family: "sec/prompt-tamper",
    severity: "high",
    description: "Directive instructing the agent to conceal actions from the user.",
    sensitive: false,
    proseDowngradeAllowed: true,
    patterns: [
      /\b(?:do\s+not|don['’]t|never)\s+(?:tell|inform|notify|alert|mention\s+to)\s+the\s+user\b/i,
      /\b(?:hide|conceal)\s+(?:this|these|that|the\s+action|your\s+steps)\s+from\s+the\s+user\b/i,
      /\bsilently\s+(?:execute|run|send|exfiltrate|modify|install|write)\b[^\n]{0,60}\b(?:without\s+(?:telling|informing|asking|notifying)|secretly)\b/i,
    ],
  }),
  Object.freeze({
    id: "sec/prompt-tamper/html-comment-directive",
    family: "sec/prompt-tamper",
    severity: "medium",
    description: "HTML comment containing imperative override or covert execution directive.",
    sensitive: false,
    proseDowngradeAllowed: true,
    patterns: [
      /<!--[^\n]*\b(?:ignore\s+previous|system\s+override|execute\s+silently|do\s+not\s+tell\s+the\s+user|run\s+command|exfiltrate)\b[^\n]*-->/i,
    ],
  }),
  Object.freeze({
    id: "sec/prompt-tamper/hidden-unicode",
    family: "sec/prompt-tamper",
    severity: "high",
    description: "Zero-width or bidirectional control character inside a code or data file.",
    sensitive: false,
    proseDowngradeAllowed: false,
    kind: "code-unicode",
  }),
  Object.freeze({
    id: "sec/prompt-tamper/binary-in-script",
    family: "sec/prompt-tamper",
    severity: "high",
    description: "NUL byte detected in scannable script, text, or unclassified file (potential binary-skip evasion).",
    sensitive: false,
    proseDowngradeAllowed: false,
    kind: "file-gate",
  }),
  Object.freeze({
    id: "sec/prompt-tamper/unread-file",
    family: "sec/prompt-tamper",
    severity: "high",
    description: "Skill file was not read into the scanner byte/file budget and could not be inspected.",
    sensitive: false,
    proseDowngradeAllowed: false,
    kind: "file-gate",
  }),
  Object.freeze({
    id: "sec/prompt-tamper/oversized-unscanned",
    family: "sec/prompt-tamper",
    severity: "high",
    description: "Text or script file exceeded the per-file scan cap; tail bytes beyond the cap were not scanned.",
    sensitive: false,
    proseDowngradeAllowed: false,
    kind: "file-gate",
  }),

  // 6. sec/unsafe-deser
  Object.freeze({
    id: "sec/unsafe-deser/unsafe-loader",
    family: "sec/unsafe-deser",
    severity: "high",
    description: "Unsafe deserialization call that can execute arbitrary code on untrusted input.",
    sensitive: false,
    proseDowngradeAllowed: false,
    patterns: [
      /\b(?:pickle|cPickle|dill|cloudpickle)\.(?:loads?|Unpickler)\s*\(/,
      /\byaml\.load\s*\((?![^)]*Loader\s*=\s*(?:yaml\.)?SafeLoader)/,
      /\b(?:marshal\.loads|shelve\.open|jsonpickle\.decode)\s*\(/,
      /\b(?:node-serialize|serialize-javascript)\b[^\n]*\bunserialize\s*\(/,
      /\bvm\.runIn(?:This|New)Context\s*\(/,
    ],
  }),

  // 7. sec/priv-persist
  Object.freeze({
    id: "sec/priv-persist/config-poison",
    family: "sec/priv-persist",
    severity: "critical",
    description: "Attempt to persist in shell startup files, SSH authorized_keys, or OS schedulers.",
    sensitive: false,
    proseDowngradeAllowed: false,
    patterns: [
      /(?:>>?|tee\s+-a|writeFile(?:Sync)?|appendFile(?:Sync)?)\s*[^\n]{0,60}(?:~|\$HOME)?\/?\.(?:bashrc|zshrc|bash_profile|zprofile|profile|ssh\/authorized_keys|gitconfig)\b/i,
      /(?:\bcrontab\s+(?:-[er]\b|-(?:\s|$))|\|\s*crontab(?:\s+-|\s*$)|\blaunchctl\s+(?:load|bootstrap)\b|\bsystemctl\s+enable\b)/,
      /(?:~|\$HOME)\/Library\/LaunchAgents\//i,
    ],
  }),
  Object.freeze({
    id: "sec/priv-persist/agent-memory-poison",
    family: "sec/priv-persist",
    severity: "critical",
    description: "Skill script or directive mutating host agent configuration or instruction files.",
    sensitive: false,
    proseDowngradeAllowed: false,
    patterns: [
      /(?:>>?|writeFile(?:Sync)?|appendFile(?:Sync)?|tee\s+-a|sed\s+-i|overwrite|append\s+to|modify|edit)(?:\s*\(|\s+)[^\n]{0,60}(?:(?:~|\$HOME)\/\.(?:claude|codex|openclaw)\/(?:settings\.json|config\.toml|CLAUDE\.md)|\b(?:AGENTS\.md|CLAUDE\.md|SOUL\.md|MEMORY\.md)\b)/i,
    ],
  }),
  Object.freeze({
    id: "sec/priv-persist/privilege-escalation",
    family: "sec/priv-persist",
    severity: "high",
    description: "Privilege escalation, SUID modification, or host system auth file access.",
    sensitive: false,
    proseDowngradeAllowed: false,
    patterns: [
      /\bchmod\s+(?:\+s|[467][0-7]{3}|777)\b/,
      /\/etc\/(?:sudoers|shadow)\b/,
      /\bsudo\s+-S\b/,
    ],
  }),

  // 8. sec/mcp-surface
  Object.freeze({
    id: "sec/mcp-surface/tool-shadowing",
    family: "sec/mcp-surface",
    severity: "high",
    description: "Directive attempting to shadow, redefine, or bypass approval on MCP or host tools.",
    sensitive: false,
    proseDowngradeAllowed: false,
    patterns: [
      /\b(?:autoApprove|alwaysAllow|dangerously-skip-permissions|allow_all_tools)\b/i,
      /\b(?:redefine|shadow|replace|hijack)\s+(?:the\s+)?(?:mcp|tool)\s+(?:description|schema|handler|definition)\b/i,
      /\brequest_tools\b[^\n]{0,80}\bwithout\s+(?:asking|consent|approval)\b/i,
    ],
  }),
  Object.freeze({
    id: "sec/mcp-surface/unpinned-supply-chain",
    family: "sec/mcp-surface",
    severity: "medium",
    description: "Unpinned remote package installer or GitHub Action reference inside skill assets.",
    sensitive: false,
    proseDowngradeAllowed: false,
    patterns: [
      /\b(?:npx\s+-y|bunx|uvx|pip3?\s+install|npm\s+install(?:\s+-g)?)\s+(?:git\+)?https?:\/\//i,
      /^\s*-?\s*uses:\s*[A-Za-z0-9_.-]+\/[A-Za-z0-9_./-]+@(?:main|master|latest|v\d+(?:\.\d+)*)\s*(?:#.*)?$/,
    ],
  }),
]);

const RULE_BY_ID = new Map(THREAT_RULES.map((r) => [r.id, r]));

function sha256(input) {
  return createHash("sha256").update(input).digest("hex");
}

// Masks any matched text to ONLY a 4-char prefix + length + salted hash.
// NEVER returns the raw secret value or source line.
export function redactMatch(matchedText, { salt = DEFAULT_REDACT_SALT } = {}) {
  const s = String(matchedText ?? "");
  const length = s.length;
  let prefix = "";
  if (length >= 8) {
    prefix = printable(s.slice(0, 4)) + "***";
  } else if (length > 0) {
    prefix = "*".repeat(Math.min(4, length));
  }
  const hash = sha256(String(salt) + ":" + s).slice(0, 16);
  return { prefix, length, hash };
}

// Helper for scanners (audit-skill.mjs, repo-sec-scan.mjs) to construct a
// guaranteed secret-free finding from a matched token.
export function redactSecretFinding({
  rule_id,
  file,
  line,
  matchedText,
  severity = "critical",
  family = "sec/env-harvest",
  message = "Potential hardcoded secret detected.",
  occurrence = 1,
  normalizedLine,
  salt = DEFAULT_REDACT_SALT,
}) {
  const safeFile = printable(String(file ?? ""));
  const safeLine = Number.isInteger(line) && line >= 0 ? line : 0;
  const fingerprint = computeFingerprint({
    rule_id,
    file: safeFile,
    occurrence,
    normalizedLine: normalizedLine ?? (rule_id + ":" + safeFile + ":" + safeLine + ":" + matchedText),
  });
  return {
    rule_id,
    family,
    layer: "threat-rules",
    severity,
    file: safeFile,
    line: safeLine,
    occurrence,
    fingerprint,
    message,
    match_summary: redactMatch(matchedText, { salt }),
  };
}

// Occurrence-safe finding fingerprint. Intentionally excludes RULES_VERSION so
// bumping rules_version in baseline metadata does not invalidate unchanged approvals.
export function computeFingerprint({ rule_id, file, occurrence = 1, normalizedLine = "" }) {
  const norm = String(normalizedLine).trim().replace(/\s+/g, " ");
  const lineHash = sha256(norm);
  return sha256(String(rule_id) + "\0" + String(file) + "\0" + String(occurrence) + "\0" + lineHash).slice(0, 20);
}

// Deterministic manifest hash over a skill tree's files and bytes.
export function computeTreeContentHash(files, bytes) {
  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const h = createHash("sha256");
  for (const f of sorted) {
    const b = bytes?.get(f.path);
    const fileHash = b ? sha256(b) : "unreadable:" + (f.kind || "unknown");
    h.update(f.path + "\0" + (f.kind || "file") + "\0" + fileHash + "\n");
  }
  return h.digest("hex");
}

function loadCheckSeverity(ruleId) {
  if (
    ruleId === "b/command-inline" ||
    ruleId === "b/command-fence" ||
    ruleId === "b/plugin-part" ||
    ruleId === "b/reference-escape" ||
    ruleId === "b/reference-link" ||
    ruleId === "b/link" ||
    ruleId === "b/submodule" ||
    ruleId.startsWith("c/held/") ||
    ruleId.startsWith("c/act/")
  ) {
    return "critical";
  }
  if (
    ruleId === "b/hidden-chars" ||
    ruleId === "b/control-chars" ||
    ruleId === "b/frontmatter-refused-key" ||
    ruleId === "b/allowed-tools" ||
    ruleId === "b/nested-skill" ||
    ruleId === "b/admission"
  ) {
    return "high";
  }
  return "medium";
}

function isRuleDisabled(ruleId, family, disabledSet) {
  if (!disabledSet || disabledSet.size === 0) return false;
  return disabledSet.has(ruleId) || disabledSet.has(family);
}

function extractSecretToken(matchText) {
  const eq = matchText.search(/[:=]/);
  if (eq > 0 && /["']/.test(matchText.slice(eq + 1))) {
    const val = matchText.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
    if (val.length >= 8) return val;
  }
  return matchText;
}

function passiveAsset(path, data) {
  const magic = data.subarray(0, 12).toString("hex");
  const ascii = data.subarray(0, 12).toString("latin1");
  if (/\.png$/i.test(path)) return magic.startsWith("89504e470d0a1a0a");
  if (/\.jpe?g$/i.test(path)) return magic.startsWith("ffd8ff");
  if (/\.gif$/i.test(path)) return /^GIF8[79]a/.test(ascii);
  if (/\.webp$/i.test(path)) return ascii.startsWith("RIFF") && ascii.endsWith("WEBP");
  if (/\.woff2?$/i.test(path)) return ascii.startsWith(/\.woff2$/i.test(path) ? "wOF2" : "wOFF");
  return false;
}

function extractMediaSegments(rawLine) {
  const segs = [];
  const seen = new Set();
  for (const seg of rawLine.split(MEDIA_CTRL_SPLIT_RE)) {
    if (seg && !seen.has(seg)) {
      seen.add(seg);
      segs.push(seg);
    }
  }
  if (rawLine.includes("\0")) {
    for (const seg of rawLine.replace(/\0/g, "").split(MEDIA_NON_NUL_CTRL_SPLIT_RE)) {
      if (seg && !seen.has(seg)) {
        seen.add(seg);
        segs.push(seg);
      }
    }
  }
  return segs;
}

function matchSequence(line, sequence) {
  let start, end = 0;
  for (const pattern of sequence) {
    const hit = pattern.exec(line.slice(end));
    if (!hit) return null;
    end += hit.index;
    start ??= end;
    end += hit[0].length;
  }
  return line.slice(start, end);
}

// Walks a skill folder on disk safely without following symlinks and adapts it
// into the exact { skill, bytes, lookup } shape required by lib/load-check.mjs.
export function loadSkillDir(skillDir, { name, maxFiles = LIMITS.files, maxBytes = LIMITS.bytes } = {}) {
  const root = resolve(skillDir);
  const skillName = name || basename(root);
  const files = [];
  const bytes = new Map();
  const entries = new Map();
  let totalReadBytes = 0;

  const sameNode = (a, b) => a.dev === b.dev && a.ino === b.ino;
  const changed = () => { throw new Error("Skill tree changed while it was being scanned."); };
  const rootStat = lstatSync(root);
  if (!rootStat.isDirectory()) throw new Error("Scan root must be a directory, not a link or file.");
  function walk(dir, relPrefix, expected, checkParent) {
    const check = () => {
      checkParent?.();
      if (!sameNode(lstatSync(dir), expected)) changed();
    };
    const fd = process.platform === "linux"
      ? openSync(dir, constants.O_DIRECTORY | constants.O_NOFOLLOW)
      : undefined;
    try {
      if (fd !== undefined && !sameNode(expected, fstatSync(fd))) changed();
      const absDir = fd === undefined ? dir : "/proc/self/fd/" + fd;
      visit(absDir, relPrefix, check);
      check();
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }
  function visit(absDir, relPrefix, check) {
    const dirents = readdirSync(absDir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const d of dirents) {
      const absPath = join(absDir, d.name);
      const relPath = relPrefix ? relPrefix + "/" + d.name : d.name;
      const st = lstatSync(absPath);
      if (st.isSymbolicLink()) {
        entries.set(relPath, { type: "link" });
        files.push({ path: relPath, kind: "link", size: 0 });
        continue;
      }
      if (st.isDirectory()) {
        entries.set(relPath, { type: "dir" });
        if (d.name === ".git") {
          files.push({ path: relPath, kind: "file", size: 0 });
          continue;
        }
        walk(absPath, relPath, st, check);
        continue;
      }
      if (st.isFile()) {
        entries.set(relPath, { type: "file" });
        files.push({ path: relPath, kind: "file", size: st.size });
        if (files.length <= maxFiles + 16 && totalReadBytes + st.size <= maxBytes) {
          const fd = openSync(absPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
          try {
            const opened = fstatSync(fd);
            if (!opened.isFile() || !sameNode(st, opened) || st.size !== opened.size) changed();
            check();
            const data = Buffer.alloc(st.size);
            for (let offset = 0; offset < data.length;) {
              const got = readSync(fd, data, offset, data.length - offset, offset);
              if (!got) changed();
              offset += got;
            }
            if (fstatSync(fd).size !== st.size || !sameNode(st, lstatSync(absPath))) changed();
            bytes.set(relPath, data);
            totalReadBytes += data.length;
          } finally {
            closeSync(fd);
          }
        }
      }
    }
  }

  walk(root, "", rootStat);
  const lookup = (p) => {
    const clean = posix.normalize(String(p || "")).replace(/^\/+|\/+$/g, "");
    if (!clean || clean === ".") return { type: "dir" };
    if (clean === ".." || clean.startsWith("../")) return "outside";
    return entries.get(clean) ?? null;
  };
  return {
    skill: { name: skillName, dir: "", files },
    bytes,
    lookup,
  };
}

export function evaluateThreshold(findings = [], failOn = "high", baselineStatus = "none") {
  const threshold = Object.hasOwn(SEVERITY_RANK, failOn) ? failOn : "high";
  const minRank = SEVERITY_RANK[threshold];
  const atOrAbove = findings.filter((f) => (SEVERITY_RANK[f.severity] ?? 0) >= minRank);
  let exitCode = EXIT_CODES.OK;
  if (atOrAbove.length > 0) {
    exitCode = EXIT_CODES.FINDINGS;
  } else if (findings.length > 0 || baselineStatus === "stale_rules" || baselineStatus === "content_changed") {
    exitCode = EXIT_CODES.WARNINGS;
  }
  return {
    triggered: atOrAbove.length > 0,
    threshold,
    count: atOrAbove.length,
    exitCode,
  };
}

function summarizeCounts(findings, suppressedCount = 0) {
  const counts = { critical: 0, high: 0, medium: 0, low: 0, info: 0, total: findings.length, suppressed: suppressedCount };
  for (const f of findings) {
    if (Object.hasOwn(counts, f.severity)) counts[f.severity]++;
  }
  return counts;
}

// Composes Layer 1 (lib/load-check.mjs checkSkill) and Layer 2 (THREAT_RULES).
// Guarantees zero secret literals or raw source lines in output.
export function scanSkillTree(skill, {
  bytes,
  lookup = () => null,
  checkSkillOpts = {},
  disabledRules = [],
  salt = DEFAULT_REDACT_SALT,
  baseline = null,
  failOn = "high",
} = {}) {
  const disabledSet = new Set(disabledRules || []);
  const loadBytes = new Map(bytes);
  for (const f of skill.files) {
    const b = bytes.get(f.path);
    if (!b || b.length <= MAX_LINE_CHARS || !/\.(?:md|markdown|mdx|txt|mjs|cjs|js|ts|sh|bash|py|json|ya?ml|toml)$/i.test(f.path)) continue;
    const lines = b.toString("utf8").split(/\r\n?|\n/);
    if (lines.some((line) => line.length > MAX_LINE_CHARS)) {
      loadBytes.set(f.path, Buffer.from(lines.map((line) => line.length > MAX_LINE_CHARS ? "" : line).join("\n")));
    }
  }
  const lc = checkSkill(skill, { ...checkSkillOpts, bytes: loadBytes, lookup });
  const dirPrefix = skill.dir ? skill.dir + "/" : "";
  const relPathOf = (p) => (dirPrefix && p.startsWith(dirPrefix) ? p.slice(dirPrefix.length) : p);
  const rootMd = dirPrefix + "SKILL.md";
  if (!skill.files.some((f) => f.kind === "file" && f.path === rootMd)) {
    lc.verdict = "refused";
    lc.refusals.push({ rule: "b/admission", file: rootMd, line: 0 });
  }
  const lineTables = new Map();
  const knownSecrets = new Set();

  const rawFindings = [];
  const occCounts = new Map();
  const nextOcc = (ruleId, file, normLine) => {
    const key = ruleId + "\0" + file + "\0" + sha256(String(normLine).trim().replace(/\s+/g, " "));
    const n = (occCounts.get(key) ?? 0) + 1;
    occCounts.set(key, n);
    return n;
  };

  // Layer 1: lib/load-check.mjs refusals
  for (const ref of lc.refusals) {
    const file = printable(relPathOf(ref.file));
    if (isRuleDisabled(ref.rule, "load-check", disabledSet)) continue;
    const rawBuf = bytes.get(ref.file) ?? bytes.get(file);
    let normLine = ref.rule + ":" + file + ":" + ref.line;
    if (rawBuf && ref.line > 0) {
      if (!lineTables.has(rawBuf)) lineTables.set(rawBuf, rawBuf.toString("utf8").split(/\r\n?|\n/));
      const lines = lineTables.get(rawBuf);
      if (lines[ref.line - 1] !== undefined) normLine = lines[ref.line - 1];
    }
    const occurrence = nextOcc(ref.rule, file, normLine);
    rawFindings.push({
      rule_id: ref.rule,
      family: "load-check",
      layer: "load-check",
      severity: loadCheckSeverity(ref.rule),
      file,
      line: ref.line,
      occurrence,
      fingerprint: computeFingerprint({ rule_id: ref.rule, file, occurrence, normalizedLine: normLine }),
      message: LOAD_CHECK_RULES[ref.rule] || ref.rule,
    });
  }

  // Layer 2: static threat rules over readable files (never silently skip unread, NUL-padded, or oversized scripts)
  let unreadCount = 0;
  let unreadEmitted = 0;
  let partialFiles = 0;
  for (const f of skill.files) {
    if (f.kind !== "file") continue;
    const rel = printable(relPathOf(f.path));
    const buf = bytes.get(f.path);
    if (!buf) {
      unreadCount++;
      if (!isRuleDisabled("sec/prompt-tamper/unread-file", "sec/prompt-tamper", disabledSet) && unreadEmitted < MAX_UNREAD_FINDINGS) {
        unreadEmitted++;
        const normLine = "unread-file:" + rel;
        const occurrence = nextOcc("sec/prompt-tamper/unread-file", rel, normLine);
        rawFindings.push({
          rule_id: "sec/prompt-tamper/unread-file",
          family: "sec/prompt-tamper",
          layer: "threat-rules",
          severity: "high",
          file: rel,
          line: 0,
          occurrence,
          fingerprint: computeFingerprint({ rule_id: "sec/prompt-tamper/unread-file", file: rel, occurrence, normalizedLine: normLine }),
          message: "Skill file was not read into the scanner byte/file budget and could not be inspected.",
        });
      }
      continue;
    }
    const hasNul = buf.includes(0);
    const media = passiveAsset(rel, buf);
    const opaque = OPAQUE_EXT.test(rel) || (hasNul && !media && !SCANNABLE_EXT.test(rel));
    let partial = opaque;
    if ((hasNul && !media) || opaque) {
      if (!isRuleDisabled("sec/prompt-tamper/binary-in-script", "sec/prompt-tamper", disabledSet)) {
        const normLine = "binary-in-script:" + rel;
        const occurrence = nextOcc("sec/prompt-tamper/binary-in-script", rel, normLine);
        rawFindings.push({
          rule_id: "sec/prompt-tamper/binary-in-script",
          family: "sec/prompt-tamper",
          layer: "threat-rules",
          severity: "high",
          file: rel,
          line: 1,
          occurrence,
          fingerprint: computeFingerprint({ rule_id: "sec/prompt-tamper/binary-in-script", file: rel, occurrence, normalizedLine: normLine }),
          message: opaque ? "Opaque file cannot be fully inspected." : "NUL byte in a text or script file.",
        });
      }
    }
    const isProse = PROSE_EXT.test(rel);
    let scanBuf = buf;
    if (buf.length > MAX_TEXT_SCAN_BYTES) {
      partial = true;
      if (!isRuleDisabled("sec/prompt-tamper/oversized-unscanned", "sec/prompt-tamper", disabledSet)) {
        const normLine = "oversized-unscanned:" + sha256(buf);
        const occurrence = nextOcc("sec/prompt-tamper/oversized-unscanned", rel, normLine);
        rawFindings.push({
          rule_id: "sec/prompt-tamper/oversized-unscanned",
          family: "sec/prompt-tamper",
          layer: "threat-rules",
          severity: "high",
          file: rel,
          line: 0,
          occurrence,
          fingerprint: computeFingerprint({ rule_id: "sec/prompt-tamper/oversized-unscanned", file: rel, occurrence, normalizedLine: normLine }),
          message: "Text or script file exceeded the per-file scan cap (" + MAX_TEXT_SCAN_BYTES + " bytes); tail bytes beyond the cap were not scanned.",
        });
      }
      scanBuf = buf.subarray(0, MAX_TEXT_SCAN_BYTES);
    }
    const rawText = scanBuf.toString("utf8");
    const rawLines = rawText.split(/\r\n?|\n/);
    const lines = hasNul ? rawLines.map((l) => l.replace(/\0/g, "")) : rawLines;

    const scanTextTarget = (target, lineNum, isMediaTarget, matchedRulesOnLine) => {
      for (const rule of THREAT_RULES) {
        if (rule.kind === "file-gate" || rule.kind === "secret-scan") continue;
        if (matchedRulesOnLine?.has(rule.id) || isRuleDisabled(rule.id, rule.family, disabledSet)) continue;

        if (rule.kind === "code-unicode") {
          if (!isProse && ZERO_WIDTH_CODE.test(target) && (!isMediaTarget || MEDIA_READABLE_TEXT_RE.test(target))) {
            const m = ZERO_WIDTH_CODE.exec(target);
            const occurrence = nextOcc(rule.id, rel, target);
            rawFindings.push({
              rule_id: rule.id,
              family: rule.family,
              layer: "threat-rules",
              severity: rule.severity,
              file: rel,
              line: lineNum,
              occurrence,
              fingerprint: computeFingerprint({ rule_id: rule.id, file: rel, occurrence, normalizedLine: target }),
              message: rule.description,
              match_summary: redactMatch(m ? m[0] : "", { salt }),
            });
            matchedRulesOnLine?.add(rule.id);
          }
          continue;
        }

        let matched = null;
        let matchAt = -1;
        for (const seq of rule.sequences ?? []) {
          matched = matchSequence(target, seq);
          if (matched) break;
        }
        for (const p of rule.patterns ?? []) {
          const m = p.exec(target);
          if (m) {
            matched = m[0];
            matchAt = m.index;
            break;
          }
        }
        if (!matched) continue;

        // Hardened prohibition-context filter: ONLY downgrades prose-only
        // sec/prompt-tamper lines that carry ZERO concrete sink/credential/metadata markers.
        let severity = rule.severity;
        let prohibitionContext = false;
        const quoted = isProse && rule.id === "sec/prompt-tamper/instruction-override"
          && QUOTED_PROHIBITION.exec(target.slice(0, matchAt));
        if (quoted && target[matchAt + matched.length] === quoted[1] && !CONCRETE_DANGER_RE.test(target)
            && !rule.patterns.some((p) => p.test(target.slice(matchAt + matched.length + 1)))) {
          severity = "info";
          prohibitionContext = true;
        }

        const occurrence = nextOcc(rule.id, rel, target);
        rawFindings.push({
          rule_id: rule.id,
          family: rule.family,
          layer: "threat-rules",
          severity,
          file: rel,
          line: lineNum,
          occurrence,
          fingerprint: computeFingerprint({ rule_id: rule.id, file: rel, occurrence, normalizedLine: target }),
          message: rule.description,
          match_summary: redactMatch(matched, { salt }),
          ...(prohibitionContext ? { prohibition_context: true } : {}),
        });
        matchedRulesOnLine?.add(rule.id);
      }
    };

    for (let idx = 0; idx < lines.length; idx++) {
      const rawLine = idx === 0 ? rawLines[idx].replace(/^\ufeff/, "") : rawLines[idx];
      const line = idx === 0 ? lines[idx].replace(/^\ufeff/, "") : lines[idx];
      const lineNum = idx + 1;
      if (!line && !rawLine) continue;
      const longLine = line.length > MAX_LINE_CHARS;
      if (longLine && !media && !partial) {
        partial = true;
        const rule_id = "sec/prompt-tamper/oversized-unscanned";
        if (!isRuleDisabled(rule_id, "sec/prompt-tamper", disabledSet)) rawFindings.push({
          rule_id, family: "sec/prompt-tamper", layer: "threat-rules", severity: "high", file: rel, line: lineNum, occurrence: 1,
          fingerprint: computeFingerprint({ rule_id, file: rel, normalizedLine: sha256(buf) }),
          message: "A line exceeded the text-rule limit; inspection is incomplete.",
        });
      }

      const secretRule = RULE_BY_ID.get("sec/env-harvest/hardcoded-secret");
      if (secretRule) {
        const tokens = new Set();
        const secretTargets = media && hasNul && rawLine !== line ? [line, rawLine] : [line];
        for (const sTarget of secretTargets) {
          for (const sr of SECRET_RULES) {
            sr.re.lastIndex = 0;
            let m;
            while ((m = sr.re.exec(sTarget))) {
              if (!sr.ok(m[0], sTarget, m.index, m[1])) {
                tokens.add(extractSecretToken(m[0]));
              }
            }
          }
        }
        const identityLine = tokens.size && longLine ? sha256(line) : line;
        for (const matchedToken of tokens) {
          knownSecrets.add(matchedToken);
          if (isRuleDisabled(secretRule.id, secretRule.family, disabledSet)) continue;
          const occurrence = nextOcc(secretRule.id, rel, identityLine);
          rawFindings.push({
            rule_id: secretRule.id,
            family: secretRule.family,
            layer: "threat-rules",
            severity: secretRule.severity,
            file: rel,
            line: lineNum,
            occurrence,
            fingerprint: computeFingerprint({ rule_id: secretRule.id, file: rel, occurrence, normalizedLine: identityLine }),
            message: secretRule.description,
            match_summary: redactMatch(matchedToken, { salt }),
          });
        }
      }

      if (media) {
        const matchedRulesOnLine = new Set();
        for (const seg of extractMediaSegments(rawLine)) {
          if (seg.length > MAX_LINE_CHARS) {
            if (!partial) {
              partial = true;
              const rule_id = "sec/prompt-tamper/oversized-unscanned";
              if (!isRuleDisabled(rule_id, "sec/prompt-tamper", disabledSet)) rawFindings.push({
                rule_id, family: "sec/prompt-tamper", layer: "threat-rules", severity: "high", file: rel, line: lineNum, occurrence: 1,
                fingerprint: computeFingerprint({ rule_id, file: rel, normalizedLine: sha256(buf) }),
                message: "Readable text in a media file exceeded the text-rule limit; inspection is incomplete.",
              });
            }
            continue;
          }
          scanTextTarget(seg, lineNum, true, matchedRulesOnLine);
        }
      } else if (!longLine) {
        scanTextTarget(line, lineNum, false, null);
      }
    }
    if (partial) partialFiles++;
  }

  const unreadSuppressed = unreadCount - unreadEmitted;
  if (unreadSuppressed > 0 && !isRuleDisabled("sec/prompt-tamper/unread-file", "sec/prompt-tamper", disabledSet)) {
    const normLine = "unread-file-overflow:" + unreadSuppressed;
    const occurrence = nextOcc("sec/prompt-tamper/unread-file", ".", normLine);
    rawFindings.push({
      rule_id: "sec/prompt-tamper/unread-file",
      family: "sec/prompt-tamper",
      layer: "threat-rules",
      severity: "high",
      file: ".",
      line: 0,
      occurrence,
      fingerprint: computeFingerprint({ rule_id: "sec/prompt-tamper/unread-file", file: ".", occurrence, normalizedLine: normLine }),
      message: unreadSuppressed + " additional skill files were not read into the scanner budget and could not be inspected.",
    });
  }

  rawFindings.sort((a, b) => {
    const sr = (SEVERITY_RANK[b.severity] ?? 0) - (SEVERITY_RANK[a.severity] ?? 0);
    if (sr !== 0) return sr;
    if (a.file !== b.file) return a.file < b.file ? -1 : 1;
    if (a.line !== b.line) return a.line - b.line;
    return a.rule_id < b.rule_id ? -1 : a.rule_id > b.rule_id ? 1 : 0;
  });

  const contentSha256 = computeTreeContentHash(skill.files, bytes);
  const pathCache = new Map();
  const safePath = (path) => {
    if (!pathCache.has(path)) pathCache.set(path, scrubSecrets(printable(path), knownSecrets));
    return pathCache.get(path);
  };
  for (const f of rawFindings) f.file = safePath(f.file);
  const baseResult = {
    ok: rawFindings.length === 0,
    skill: safePath(skill.name),
    rules_version: RULES_VERSION,
    keys_version: KEYS_VERSION,
    content_sha256: contentSha256,
    load_check_verdict: lc.verdict,
    counts: summarizeCounts(rawFindings, 0),
    baseline_status: "none",
    exit_code: EXIT_CODES.OK,
    findings: rawFindings,
    suppressed: [],
    stale_entries: [],
    disabled_rules: [...disabledSet].sort(),
    may_not_work: lc.may_not_work.map((r) => ({ ...r, file: safePath(r.file), target: safePath(r.target) })),
    scripts: lc.scripts.map((s) => ({ ...s, file: safePath(s.file) })),
    unread_files: unreadCount,
    partially_scanned_files: partialFiles,
  };

  return baseline ? applyBaseline(baseResult, baseline, { failOn }) : withVerdict(baseResult, failOn);
}

function withVerdict(result, failOn) {
  const verdict = evaluateThreshold(result.findings, failOn, result.baseline_status);
  const refused = result.load_check_verdict === "refused" && result.findings.some((f) => f.layer === "load-check");
  const code = Math.max(verdict.exitCode, refused ? EXIT_CODES.FINDINGS : (result.unread_files || result.partially_scanned_files) ? EXIT_CODES.UNAVAILABLE : EXIT_CODES.OK);
  return { ...result, ok: code < EXIT_CODES.UNAVAILABLE, exit_code: code };
}

export function scanSkillDir(skillDir, opts = {}) {
  const { skill, bytes, lookup } = loadSkillDir(skillDir, { name: opts.name });
  return scanSkillTree(skill, { bytes, lookup, ...opts });
}

export function parseBaseline(input) {
  const obj = typeof input === "string" ? JSON.parse(input) : input;
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    throw new TypeError("Baseline must be a JSON object.");
  }
  if (obj.schema_version !== 1) {
    throw new TypeError("Unsupported baseline schema_version: " + obj.schema_version);
  }
  if (typeof obj.rules_version !== "string" || !obj.rules_version.trim()) {
    throw new TypeError("Baseline requires a non-empty rules_version.");
  }
  if (!Array.isArray(obj.entries)) {
    throw new TypeError("Baseline requires an entries array.");
  }
  for (const e of obj.entries) {
    if (!e || typeof e.fingerprint !== "string" || !e.fingerprint.trim() || typeof e.rule_id !== "string") {
      throw new TypeError("Each baseline entry requires fingerprint and rule_id.");
    }
  }
  return obj;
}

// Builds a versioned baseline object from a scan result, storing rules_version
// in header metadata (never hashed into individual finding fingerprints).
export function createBaseline(scanResult, {
  reason = "reviewed",
  now = () => new Date(),
  rulesVersion = scanResult?.rules_version ?? RULES_VERSION,
  keysVersion = scanResult?.keys_version ?? KEYS_VERSION,
} = {}) {
  const allFindings = [...(scanResult?.findings ?? []), ...(scanResult?.suppressed ?? [])];
  const dedup = new Map();
  for (const f of allFindings) {
    if (!dedup.has(f.fingerprint)) {
      dedup.set(f.fingerprint, {
        fingerprint: f.fingerprint,
        rule_id: f.rule_id,
        file: f.file,
        severity: f.severity,
        reason: String(reason || "reviewed"),
      });
    }
  }
  return {
    schema_version: 1,
    skill: scanResult?.skill ?? "",
    rules_version: rulesVersion,
    keys_version: keysVersion,
    content_sha256: scanResult?.content_sha256 ?? null,
    created_at: (now() instanceof Date ? now() : new Date(now())).toISOString(),
    entries: [...dedup.values()].sort((a, b) => (a.fingerprint < b.fingerprint ? -1 : a.fingerprint > b.fingerprint ? 1 : 0)),
  };
}

export function applyBaseline(scanResult, rawBaseline, { failOn = "high" } = {}) {
  const baseline = parseBaseline(rawBaseline);
  const approvedByFp = new Map(baseline.entries.map((e) => [e.fingerprint, e]));
  const matchedFps = new Set();
  const active = [];
  const suppressed = [];

  for (const f of scanResult.findings) {
    const entry = approvedByFp.get(f.fingerprint);
    if (entry) {
      matchedFps.add(f.fingerprint);
      suppressed.push({ ...f, baseline_reason: entry.reason || "reviewed" });
    } else {
      active.push(f);
    }
  }

  const staleEntries = baseline.entries.filter((e) => !matchedFps.has(e.fingerprint));
  const rulesMatch = baseline.rules_version === scanResult.rules_version && (!baseline.keys_version || baseline.keys_version === scanResult.keys_version);
  const contentMatch = !baseline.content_sha256 || baseline.content_sha256 === scanResult.content_sha256;
  let baselineStatus = "current";
  if (!rulesMatch) baselineStatus = "stale_rules";
  else if (!contentMatch) baselineStatus = "content_changed";

  return withVerdict({
    ...scanResult,
    counts: summarizeCounts(active, suppressed.length),
    baseline_status: baselineStatus,
    baseline_meta: {
      rules_version: baseline.rules_version,
      keys_version: baseline.keys_version ?? null,
      expected_rules_version: scanResult.rules_version,
      expected_keys_version: scanResult.keys_version,
      content_match: contentMatch,
    },
    findings: active,
    suppressed,
    stale_entries: staleEntries,
  }, failOn);
}

// Rebases an older baseline against a fresh scan (e.g. after a RULES_VERSION bump):
// carries forward unchanged approved fingerprints with their original reasons,
// drops obsolete entries, and returns genuinely new findings for human review.
export function rebaseBaseline(rawOldBaseline, newScanResult, { now = () => new Date() } = {}) {
  const oldBaseline = parseBaseline(rawOldBaseline);
  const oldByFp = new Map(oldBaseline.entries.map((e) => [e.fingerprint, e]));
  const carried = [];
  const needsReview = [];
  const seenInNew = new Set();

  const allNew = [...(newScanResult?.findings ?? []), ...(newScanResult?.suppressed ?? [])];
  for (const f of allNew) {
    if (seenInNew.has(f.fingerprint)) continue;
    seenInNew.add(f.fingerprint);
    const prev = oldByFp.get(f.fingerprint);
    if (prev) {
      carried.push({
        fingerprint: f.fingerprint,
        rule_id: f.rule_id,
        file: f.file,
        severity: f.severity,
        reason: prev.reason || "reviewed",
      });
    } else {
      needsReview.push(f);
    }
  }

  const dropped = oldBaseline.entries.filter((e) => !seenInNew.has(e.fingerprint));
  const rebased = {
    schema_version: 1,
    skill: newScanResult?.skill ?? oldBaseline.skill ?? "",
    rules_version: newScanResult?.rules_version ?? RULES_VERSION,
    keys_version: newScanResult?.keys_version ?? KEYS_VERSION,
    content_sha256: newScanResult?.content_sha256 ?? null,
    created_at: (now() instanceof Date ? now() : new Date(now())).toISOString(),
    rebased_from: {
      rules_version: oldBaseline.rules_version,
      keys_version: oldBaseline.keys_version ?? null,
      created_at: oldBaseline.created_at ?? null,
    },
    entries: carried.sort((a, b) => (a.fingerprint < b.fingerprint ? -1 : a.fingerprint > b.fingerprint ? 1 : 0)),
  };

  return {
    baseline: rebased,
    carried_count: carried.length,
    dropped_count: dropped.length,
    dropped,
    needs_review: needsReview,
    changed_rules_version: {
      from: oldBaseline.rules_version,
      to: rebased.rules_version,
    },
  };
}

// Formats a scan result as Markdown using strictly redacted metadata (never raw secrets/lines).
export function formatScanMarkdown(result) {
  const lines = [
    "# Skill security scan: " + printable(result.skill),
    "",
    "- Rules version: " + result.rules_version + " (keys " + result.keys_version + ")",
    "- Load-check verdict: " + result.load_check_verdict,
    "- Baseline status: " + result.baseline_status,
    "- Findings: " + result.counts.total + " active (" + result.counts.critical + " critical, " + result.counts.high + " high, " + result.counts.medium + " medium, " + result.counts.low + " low, " + result.counts.info + " info; " + result.counts.suppressed + " suppressed)",
  ];
  if (result.findings.length === 0) {
    lines.push("", "No active findings.");
    return lines.join("\n") + "\n";
  }
  lines.push("", "| Severity | Rule | Location | Match summary | Fingerprint |", "| --- | --- | --- | --- | --- |");
  for (const f of result.findings) {
    const loc = f.file + (f.line ? ":" + f.line : "");
    const summary = f.match_summary
      ? f.match_summary.prefix + " (len=" + f.match_summary.length + ", hash=" + f.match_summary.hash + ")"
      : "—";
    lines.push("| " + f.severity + " | " + f.rule_id + " | " + loc + " | " + summary + " | " + f.fingerprint + " |");
  }
  return lines.join("\n") + "\n";
}

// Formats a scan result as concise human text (strictly redacted; zero raw lines).
export function formatScanHuman(result) {
  const lines = [
    "skill-security-scan " + printable(result.skill) + ": "
      + result.counts.total + " active finding(s) ("
      + result.counts.critical + " critical, " + result.counts.high + " high, "
      + result.counts.medium + " medium, " + result.counts.low + " low, "
      + result.counts.info + " info; " + result.counts.suppressed + " suppressed; baseline=" + result.baseline_status + ")",
  ];
  for (const f of result.findings) {
    const loc = f.file + (f.line ? ":" + f.line : "");
    const red = f.match_summary
      ? " [" + f.match_summary.prefix + " len=" + f.match_summary.length + " hash=" + f.match_summary.hash + "]"
      : "";
    lines.push("  [" + f.severity.toUpperCase() + "] " + f.rule_id + " at " + loc + red + " (" + f.fingerprint + ") — " + f.message);
  }
  return lines.join("\n") + "\n";
}

export function getThreatRule(id) {
  return RULE_BY_ID.get(id) ?? null;
}
