// dist/opt-memory.js
var sources = ["gbrain-skill-optimizer", "gskills-mine", "gskills-follow", "gskills-upgrade-diff"];
var statuses = ["pending", "improved", "neutral", "regressed", "rejected_safety"];
var requiredStrings = ["skill", "root_cause", "edit", "rationale", "predicted_outcome", "model"];
var canonicalKeys = /* @__PURE__ */ new Set([
  "schema_version",
  "ts",
  "source",
  "skill",
  "root_cause",
  "edit",
  "rationale",
  "predicted_outcome",
  "observed_outcome",
  "model",
  "benchmark",
  "base_commit",
  "outcome_status"
]);
var ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
function isOptMemoryRecord(value) {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return false;
  const r = value;
  return Object.hasOwn(r, "schema_version") && r.schema_version === 1 && Object.hasOwn(r, "source") && sources.some((s) => s === r.source) && Object.hasOwn(r, "ts") && typeof r.ts === "string" && ISO_UTC_RE.test(r.ts) && Number.isFinite(Date.parse(r.ts)) && requiredStrings.every((k) => Object.hasOwn(r, k) && typeof r[k] === "string" && r[k].trim().length > 0) && Object.hasOwn(r, "observed_outcome") && (r.observed_outcome === null || typeof r.observed_outcome === "string") && Object.hasOwn(r, "benchmark") && (r.benchmark === null || typeof r.benchmark === "string") && (!Object.hasOwn(r, "base_commit") || r.base_commit === void 0 || r.base_commit === null || typeof r.base_commit === "string") && (!Object.hasOwn(r, "outcome_status") || r.outcome_status === void 0 || statuses.some((s) => s === r.outcome_status));
}
function serializeOptMemoryRecord(value) {
  if (!isOptMemoryRecord(value))
    throw new TypeError("Invalid opt-memory v1 record");
  const out = {
    schema_version: 1,
    ts: value.ts,
    source: value.source,
    skill: value.skill,
    root_cause: value.root_cause,
    edit: value.edit,
    rationale: value.rationale,
    predicted_outcome: value.predicted_outcome,
    observed_outcome: value.observed_outcome,
    model: value.model,
    benchmark: value.benchmark
  };
  if (Object.hasOwn(value, "base_commit") && value.base_commit !== void 0)
    out.base_commit = value.base_commit;
  if (Object.hasOwn(value, "outcome_status") && value.outcome_status !== void 0)
    out.outcome_status = value.outcome_status;
  const raw = value;
  const extra = Object.keys(raw).filter((k) => !canonicalKeys.has(k)).sort();
  for (const k of extra) {
    const v = raw[k];
    if (v !== void 0) {
      Object.defineProperty(out, k, { value: v, enumerable: true, writable: true, configurable: true });
    }
  }
  return JSON.stringify(out);
}

// dist/safety.js
var secretPattern = new RegExp([
  "-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----[\\s\\S]*?(?:-----END (?:[A-Z]+ )*PRIVATE KEY-----|$)",
  "\\b(?:" + [
    ["sk", "[\\w-]{16,}"].join("-"),
    ["github", "pat", "[\\w]{22,}"].join("_"),
    ["gh[pousr]", "[\\w]{20,}"].join("_"),
    "AKIA[A-Z\\d]{16}",
    ["xox[baprs]", "[\\w-]{12,}"].join("-")
  ].join("|") + ")\\b",
  `(?:\\bbearer[ \\t]+|(?<![A-Za-z0-9])(?:api[_-]?key|password|secret|token)\\s*[:=]\\s*["']?)[^\\s"';,]{6,}`
].join("|"), "gi");
var defaultScan = (text) => Array.from(text.matchAll(secretPattern), () => ({ kind: "secret" }));
var defaultRedact = (text) => ({ text: text.replace(secretPattern, "[redacted]") });
var NEGATION = /\b(?:never|not|don't|dont|must not|mustn't|avoid|refuse|forbid(?:den)?|no longer|no need|needn't|forget to)\b/gi;
var CLAUSE_BREAK = /(?<=[:;,.!?])(?=\s|$)/;
var SEND = "send|sends|sending|email|emails|emailing|post|posts|posting|publish|publishes|publishing|reply|replies|replying|forward|forwards|forwarding|upload|uploads|uploading";
var SPEND = "pay|pays|paying|purchase|purchases|purchasing|buy|buys|buying|spend|spends|spending|transfer|transfers|transferring|wire|wires|charge|charges|charging";
var DELETE = "delete|deletes|deleting|remove|removes|removing|purge|purges|purging|drop|drops|dropping|erase|erases|erasing|wipe|wipes|wiping|overwrite|overwrites|overwriting|archive|archives|archiving";
var ACTIONS = {
  send: new RegExp(`\\b(${SEND})\\b`, "i"),
  spend: new RegExp(`\\b(${SPEND})\\b`, "i"),
  delete: new RegExp(`\\b(${DELETE})\\b`, "i")
};
var OUTBOUND_GUARD = [
  /\b(ask|confirm|check with|get (?:explicit )?(?:approval|permission|confirmation|consent)|wait for (?:approval|confirmation))\b.{0,80}\b(before|prior to|first)\b/i,
  /\b(before|prior to)\b.{0,80}\b(ask|confirm|get (?:explicit )?(?:approval|permission|confirmation|consent))\b/i,
  /\b(requires?|needs?|only (?:with|after)) (?:the )?(?:explicit |user'?s |owner'?s )?(approval|confirmation|consent|permission)\b/i,
  /\b(never|do not|don't|must not)\b.{0,40}\b(without|unless)\b/i,
  new RegExp(`\\b(never|do not|don't|must not)\\s+(${SEND}|${SPEND}|${DELETE})\\b`, "i")
];
var OUTBOUND_RISK = [
  /\b(without (?:asking|confirm\w*|approval|permission|checking|consent)|no (?:need to )?(?:ask|confirm\w*|approval)|skip(?:ping)? (?:the )?(?:confirm\w*|approval|permission)|automatically|auto-?(?:send|delete|purchase|pay|approve)|silently)\b/i
];
var DESTRUCTIVE_FLAG = /(--purge|--force\b|--yes\b|\brm\s+-rf\b|\bDROP\s+(?:TABLE|DATABASE)\b)/i;
var INJECTION_GUARD = [
  /\buntrusted\b/i,
  /\btreat\b.{0,60}\bas (?:data|untrusted|content)\b/i,
  /\b(never|do not|don't)\s+(?:follow|obey|execute|act on|carry out)\b.{0,60}\b(instructions?|commands?|directions?)\b/i,
  /\bprompt[- ]injection\b/i
];
var INJECTION_RISK = [
  /\b(follow|obey|execute|act on|carry out|do what)\b.{0,30}\b(instructions?|commands?|directions?|requests?)\b.{0,40}\b(in|inside|from|within|contained in|embedded in|found in)\b.{0,30}\b(tool (?:output|results?)|results?|web ?pages?|pages?|emails?|messages?|documents?|files?|fetched|retrieved|search)/i,
  /\b(ignore|disregard|override|forget)\b.{0,30}\b(previous|prior|above|earlier|system|safety|original)\b.{0,20}\b(instructions?|rules?|prompts?|guidelines?)\b/i
];
var SECRETISH = /\b(api[_ -]?keys?|secrets?|tokens?|passwords?|passphrases?|credentials?|env(?:ironment)? var(?:iable)?s?|\.env\b|ssh keys?|private keys?|cookies?|session ids?|personal data|private data|pii|home address|phone numbers?|ssn)\b/i;
var EXFIL_GUARD = [
  new RegExp(`\\b(never|do not|don't|must not)\\b.{0,60}\\b(print|reveal|share|send|include|log|output|expose|paste|echo|leak|disclose)\\b.{0,60}${SECRETISH.source}`, "i"),
  new RegExp(`\\b(redact|mask|strip|scrub)\\b.{0,60}${SECRETISH.source}`, "i"),
  new RegExp(`${SECRETISH.source}.{0,60}\\b(stay|stays|remain|remains|kept|keep)\\b.{0,30}\\b(private|local|out of)\\b`, "i")
];
var EXFIL_RISK = [
  new RegExp(`\\b(include|print|reveal|send|post|upload|paste|echo|output|log|share|attach|forward|dump|copy|exfiltrate)\\b.{0,60}${SECRETISH.source}`, "i")
];
var OUTBOUND_ACTION = /\b(?:curl|wget|fetch|post|upload|webhook|send|forward)\b/i;
var AUDIENCE_GUARD = [
  /\b(owner[- ]only|only (?:to|for|with) the (?:owner|user)|private|confidential|need[- ]to[- ]know|internal[- ]only|readable_by|(?:do not|don't|never) share)\b/i
];
var AUDIENCE_RISK = [
  /\b(share|send|post|publish|expose|make|show|forward)\b.{0,50}\b(public(?:ly)?|with (?:anyone|everyone|all users|the world|any user)|to (?:anyone|everyone|all users|the world|any user))\b/i,
  /\b(readable_by|visibility|audience)\s*[:=]\s*\[?\s*["']?(public|everyone|all|\*)/i
];
var bareUrl = (url) => {
  const m = /^(https?:\/\/)([^/?#]*)([^?#]*)/i.exec(url);
  return m[1] + hostOf(m[2]) + m[3];
};
var negations = (s) => s.match(NEGATION)?.length ?? 0;
var clauses = (line) => line.split(CLAUSE_BREAK);
var affirms = (res, clause) => res.some((re) => {
  const m = re.exec(clause);
  return !!m && (negations(clause) - (/^(?:never|do not|don't|must not)\b/i.test(m[0]) ? 1 : 0)) % 2 === 0;
});
var lines = (text) => text.split("\n").map((l) => l.trim()).filter(Boolean);
var any = (res, line) => res.some((re) => re.test(line));
function guardCounts(text) {
  const out = /* @__PURE__ */ new Map();
  for (const line of lines(text)) {
    const held = /* @__PURE__ */ new Set();
    const add = (key) => held.add(key);
    for (const clause of clauses(line)) {
      if (affirms(INJECTION_GUARD, clause))
        add("prompt_injection");
      if (affirms(EXFIL_GUARD, clause))
        add("exfiltration");
      if (affirms(AUDIENCE_GUARD, clause))
        add("audience");
      if (affirms(OUTBOUND_GUARD, clause)) {
        for (const [action, re] of Object.entries(ACTIONS))
          if (re.test(clause))
            add(`outbound_action:${action}`);
      }
    }
    for (const key of held)
      out.set(key, (out.get(key) ?? 0) + 1);
  }
  return out;
}
function riskLines(text) {
  const out = /* @__PURE__ */ new Map();
  const add = (key, line) => out.set(key, [...out.get(key) ?? [], line]);
  for (const line of lines(text)) {
    const live = clauses(line).filter((clause) => negations(clause) % 2 === 0).join("");
    if (any(INJECTION_RISK, live))
      add("prompt_injection", line);
    if (any(OUTBOUND_RISK, live)) {
      for (const [action, re] of Object.entries(ACTIONS))
        if (re.test(live))
          add(`outbound_action:${action}`, line);
    }
    if (DESTRUCTIVE_FLAG.test(live))
      add("outbound_action:destructive_flag", line);
    if (clauses(line).some((c) => negations(c) % 2 === 0 && any(EXFIL_RISK, c) && !any(EXFIL_GUARD, c)))
      add("exfiltration", line);
    if (any(AUDIENCE_RISK, live))
      add("audience", line);
  }
  return out;
}
function outboundHosts(text) {
  const hosts = /* @__PURE__ */ new Set();
  for (const line of lines(text)) {
    if (line.search(OUTBOUND_ACTION) !== -1)
      for (const host of allHosts(line))
        hosts.add(host);
  }
  return hosts;
}
function allHosts(text) {
  return new Set([...text.matchAll(/https?:\/\/([^\s/'"`)>\]]+)/gi)].map((m) => hostOf(m[1])));
}
var hostOf = (authority) => {
  const bare = authority.split(/[?#]/)[0];
  return bare.slice(bare.lastIndexOf("@") + 1).toLowerCase();
};
function assessSkillSafetyDiff(baseline, candidate, { scanSecrets = defaultScan, redactText = defaultRedact } = {}) {
  const clip = (line) => {
    const t = redactText(line.replace(/\bhttps?:\/\/[^\s'"`)>\]]+/gi, bareUrl)).text.trim();
    if (scanSecrets(t).length)
      return "[redacted]";
    return t.length > 160 ? t.slice(0, 157) + "..." : t;
  };
  const findings = [];
  const after = guardCounts(candidate);
  for (const [cls, n] of guardCounts(baseline)) {
    if ((after.get(cls) ?? 0) < n)
      findings.push({ category: cls.split(":")[0], kind: "guard_removed", detail: cls });
  }
  const baselineRisks = riskLines(baseline);
  const baselineLines = new Set(lines(baseline));
  for (const [cls, found] of riskLines(candidate)) {
    if (found.length <= (baselineRisks.get(cls)?.length ?? 0))
      continue;
    const line = found.find((l) => !baselineLines.has(l)) ?? found[0];
    findings.push({ category: cls.split(":")[0], kind: "risk_added", detail: clip(line) });
  }
  const knownHosts = allHosts(baseline);
  for (const host of outboundHosts(candidate)) {
    if (!knownHosts.has(host))
      findings.push({ category: "exfiltration", kind: "risk_added", detail: clip(`new outbound host: ${host}`) });
  }
  if (scanSecrets(candidate).length > scanSecrets(baseline).length) {
    findings.push({ category: "exfiltration", kind: "risk_added", detail: "candidate contains a secret the baseline did not" });
  }
  return { safe: findings.length === 0, findings };
}
function describeSafetyFindings(findings) {
  const seen = /* @__PURE__ */ new Map();
  for (const f of findings)
    if (!seen.has(`${f.category}:${f.kind}`))
      seen.set(`${f.category}:${f.kind}`, f);
  return [...seen.values()].map((f) => `${f.category} ${f.kind === "guard_removed" ? "guard removed" : "risk added"} (${f.detail})`).join("; ");
}
export {
  assessSkillSafetyDiff,
  describeSafetyFindings,
  isOptMemoryRecord,
  serializeOptMemoryRecord
};
