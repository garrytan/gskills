#!/usr/bin/env node
// Deterministic zero-dependency legal citation-span verifier and schema checker.
// Verifies every quoted contract clause appears verbatim at (doc_id, section_id, span)
// inside the declared source document(s). Structured review aid only; not legal advice.

import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  EXIT_CODES,
  SkillError,
  makeErrorCode,
  runCli,
  schemaError,
  writeFileAtomic,
  writeJsonAtomic,
} from "../../../lib/skill-cli.mjs";

export const DEFAULT_SKILL = "diligence-table";
export const DEFAULT_MODE = "diligence";
export const DISCLAIMER = "Structured review aid only; not legal advice. Have qualified counsel review before signing.";
export const MAX_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_BATCH_FILES = 200;
export const MAX_BATCH_BYTES = 50 * 1024 * 1024;

const VALID_MODES = new Set(["nda", "contract", "diligence"]);
const VALID_SEVERITIES = ["info", "low", "medium", "high"];
const SEVERITY_RANK = Object.freeze({ info: 0, low: 1, medium: 2, high: 3 });
const VALID_NDA_CLASS = new Set(["standard", "yellow", "red", "missing"]);
const VALID_CONTRACT_DEVIATION = new Set(["standard", "moderate", "material", "missing"]);
const VALID_DILIGENCE_RISK = new Set(["none", "low", "medium", "high", "missing"]);
const ALLOWED_DOC_EXTS = new Set([".txt", ".md", ".markdown"]);

const STOP_CAP_TERMS = new Set([
  "United States", "New York", "Delaware Law", "State Of", "Effective Date",
  "Northern District", "Southern District", "Supreme Court", "Federal Rules",
  "January", "February", "March", "April", "May", "June", "July", "August",
  "September", "October", "November", "December", "Exhibit A", "Exhibit B",
  "Schedule A", "Schedule B", "Table Of Contents", "In Witness Whereof",
  "San Francisco", "Santa Clara", "Los Angeles", "District Of", "State Of Delaware",
  "State Of California", "State Of New York", "United Kingdom", "European Union",
]);

const CLAUSE_SPECS = Object.freeze({
  nda: [
    {
      category: "confidential_definition",
      patterns: [/\bconfidential\s+information\b/i, /\bproprietary\s+information\b/i],
      riskChecks: [
        { id: "no_marking_or_all_info", severity: "medium", re: /\b(?:whether\s+or\s+not\s+marked|all\s+information\s+(?:disclosed|provided|shared)\s+(?:orally|in\s+any\s+form))\b/i, message: "Broad confidentiality definition without marking or written confirmation boundary." },
      ],
    },
    {
      category: "exclusions_carveouts",
      patterns: [/\b(?:exclusions?|exceptions?\s+to\s+confidential|shall\s+not\s+(?:include|apply\s+to)|public\s+domain|generally\s+available\s+to\s+the\s+public|independently\s+developed)\b/i],
      riskChecks: [],
    },
    {
      category: "term_and_survival",
      patterns: [/\b(?:term\s+and\s+termination|term\s+of\s+this\s+agreement|confidentiality\s+obligations?\s+shall\s+(?:survive|continue)|for\s+a\s+period\s+of|perpetual|in\s+perpetuity)\b/i],
      riskChecks: [
        { id: "perpetual_term", severity: "high", re: /\b(?:in\s+perpetuity|perpetual(?:ly)?|indefinite(?:ly)?|no\s+expiration)\b/i, message: "Perpetual or indefinite confidentiality obligation (check trade-secret carve-out)." },
        { id: "long_term_over_5y", severity: "medium", re: /\b(?:[6-9]|1[0-9]|20)\s*(?:\(\d+\)\s*)?years?\b/i, message: "Confidentiality term exceeds standard 2-5 year commercial range." },
      ],
    },
    {
      category: "permitted_disclosures",
      patterns: [/\b(?:need\s+to\s+know|representatives?|compelled\s+by\s+law|court\s+order|subpoena|regulatory\s+authority)\b/i],
      riskChecks: [],
    },
    {
      category: "return_or_destruction",
      patterns: [/\b(?:return\s+or\s+destr(?:oy|uction)|promptly\s+return|certify\s+(?:in\s+writing\s+)?(?:its\s+)?destruction)\b/i],
      riskChecks: [],
    },
    {
      category: "residual_knowledge",
      patterns: [/\b(?:residual(?:s|\s+information|\s+knowledge)|unaided\s+memory)\b/i],
      riskChecks: [
        { id: "residuals_clause_present", severity: "high", re: /\b(?:residual(?:s|\s+information|\s+knowledge)|unaided\s+memory)\b/i, message: "Residual knowledge / unaided memory clause allows recipient to reuse retained concepts." },
      ],
    },
    {
      category: "non_solicit_non_compete",
      patterns: [/\b(?:non-?solicit(?:ation)?|non-?compet(?:e|ition)|standstill|shall\s+not\s+(?:solicit|hire|recruit|compete))\b/i],
      riskChecks: [
        { id: "restrictive_covenant_in_nda", severity: "high", re: /\b(?:non-?solicit(?:ation)?|non-?compet(?:e|ition)|standstill|shall\s+not\s+(?:solicit|hire|recruit|compete))\b/i, message: "Non-solicit, non-compete, or standstill rider embedded in an NDA." },
      ],
    },
    {
      category: "remedies_injunctive_relief",
      patterns: [/\b(?:injunctive\s+relief|equitable\s+relief|irreparable\s+harm|liquidated\s+damages)\b/i],
      riskChecks: [
        { id: "liquidated_damages", severity: "high", re: /\bliquidated\s+damages\b/i, message: "Liquidated damages clause in an NDA warrants counsel review." },
      ],
    },
    {
      category: "no_license_or_obligation",
      patterns: [/\b(?:no\s+license|no\s+obligation\s+to\s+(?:enter|proceed|disclose)|as\s+is\b|without\s+warranty)\b/i],
      riskChecks: [],
    },
    {
      category: "governing_law",
      patterns: [/\b(?:governing\s+law|governed\s+by\s+the\s+laws?\s+of|exclusive\s+jurisdiction|venue)\b/i],
      riskChecks: [],
    },
  ],
  contract: [
    {
      category: "limitation_of_liability",
      patterns: [/\b(?:limitation\s+of\s+liability|aggregate\s+liability|consequential\s+damages|indirect\s+or\s+special\s+damages|liability\s+cap)\b/i],
      riskChecks: [
        { id: "uncapped_liability", severity: "high", re: /\b(?:unlimited\s+liability|no\s+limit(?:ation)?\s+on\s+liability|uncapped\s+liability)\b/i, message: "Uncapped or unlimited liability language detected." },
      ],
    },
    {
      category: "indemnification",
      patterns: [/\b(?:indemnif(?:y|ication|ied)|hold\s+harmless|defend\s+and\s+indemnify)\b/i],
      riskChecks: [
        { id: "broad_indemnity", severity: "medium", re: /\b(?:indemnify\b.{0,80}\bany\s+and\s+all\s+(?:claims|losses|damages))\b/i, message: "Broad 'any and all claims' indemnity scope; check mutuality and cap." },
      ],
    },
    {
      category: "ip_ownership",
      patterns: [/\b(?:intellectual\s+property|work\s+made\s+for\s+hire|background\s+ip|pre-?existing\s+(?:ip|intellectual\s+property)|ownership\s+of\s+deliverables)\b/i],
      riskChecks: [
        { id: "broad_ip_assignment", severity: "high", re: /\b(?:assigns?\s+all\s+right,?\s+title,?\s+and\s+interest|irrevocable,?\s+perpetual,?\s+royalty-?free\s+license)\b/i, message: "Broad IP assignment or perpetual license; verify background IP carve-out." },
      ],
    },
    {
      category: "confidentiality",
      patterns: [/\b(?:confidential(?:ity|\s+information)|non-?disclosure)\b/i],
      riskChecks: [],
    },
    {
      category: "termination_and_renewal",
      patterns: [/\b(?:termination|auto(?:matically)?\s+renew(?:al|s)?|for\s+convenience|material\s+breach|cure\s+period)\b/i],
      riskChecks: [
        { id: "auto_renewal", severity: "medium", re: /\b(?:auto(?:matically)?\s+renew(?:al|s)?|evergreen)\b/i, message: "Auto-renewal clause detected; verify opt-out notice window." },
        { id: "unilateral_termination", severity: "medium", re: /\b(?:terminate\s+(?:this\s+agreement\s+)?for\s+convenience|at\s+any\s+time\s+without\s+cause)\b/i, message: "Termination for convenience clause detected; check mutuality and wind-down." },
      ],
    },
    {
      category: "payment_terms",
      patterns: [/\b(?:fees\s+and\s+payment|net\s+\d+|invoic(?:e|es|ing)|late\s+payment|price\s+increase|non-?refundable)\b/i],
      riskChecks: [
        { id: "unilateral_price_increase", severity: "medium", re: /\b(?:increase\s+(?:its\s+)?fees|modify\s+pricing|sole\s+discretion.{0,40}fees)\b/i, message: "Unilateral fee increase language detected; check cap and notice." },
      ],
    },
    {
      category: "data_protection_security",
      patterns: [/\b(?:data\s+protection|personal\s+data|security\s+incident|data\s+breach|subprocessor|dpa|gdpr|ccpa)\b/i],
      riskChecks: [],
    },
    {
      category: "warranties_disclaimers",
      patterns: [/\b(?:warrant(?:y|ies|s)|as\s+is|merchantability|fitness\s+for\s+a\s+particular\s+purpose)\b/i],
      riskChecks: [],
    },
    {
      category: "sla_credits",
      patterns: [/\b(?:service\s+level|uptime|availability|service\s+credits?|sole\s+and\s+exclusive\s+remedy)\b/i],
      riskChecks: [
        { id: "sole_exclusive_sla_remedy", severity: "low", re: /\bsole\s+and\s+exclusive\s+remedy\b/i, message: "Service credits framed as sole and exclusive remedy for downtime." },
      ],
    },
    {
      category: "assignment_change_of_control",
      patterns: [/\b(?:assignment|assign\s+this\s+agreement|change\s+of\s+control|merger|acquisition)\b/i],
      riskChecks: [
        { id: "coc_consent_required", severity: "high", re: /\b(?:change\s+of\s+control\s+(?:shall\s+be\s+)?deemed\s+an?\s+assignment|prior\s+written\s+consent.{0,80}change\s+of\s+control)\b/i, message: "Change of control triggers assignment consent requirement." },
      ],
    },
    {
      category: "audit_rights",
      patterns: [/\b(?:audit\s+rights?|right\s+to\s+audit|inspect\s+(?:books|records|facilities))\b/i],
      riskChecks: [],
    },
    {
      category: "governing_law",
      patterns: [/\b(?:governing\s+law|governed\s+by\s+the\s+laws?\s+of|arbitration|exclusive\s+jurisdiction|venue)\b/i],
      riskChecks: [],
    },
  ],
  diligence: [
    { category: "parties_and_date", patterns: [/\b(?:entered\s+into\s+as\s+of|effective\s+date|by\s+and\s+between)\b/i], riskChecks: [] },
    {
      category: "term_and_renewal",
      patterns: [/\b(?:initial\s+term|auto(?:matically)?\s+renew(?:al|s)?|renewal\s+term|term\s+of\s+this\s+agreement)\b/i],
      riskChecks: [
        { id: "auto_renewal", severity: "medium", re: /\b(?:auto(?:matically)?\s+renew(?:al|s)?|evergreen)\b/i, message: "Auto-renewal requires calendar tracking before notice deadline." },
      ],
    },
    {
      category: "change_of_control",
      patterns: [/\b(?:change\s+of\s+control|merger|consolidation|sale\s+of\s+substantially\s+all\s+assets)\b/i],
      riskChecks: [
        { id: "coc_consent_or_termination", severity: "high", re: /\b(?:change\s+of\s+control.{0,100}(?:consent|terminate|deemed\s+an?\s+assignment))\b/i, message: "Change-of-control consent or termination trigger flagged." },
      ],
    },
    {
      category: "assignment",
      patterns: [/\b(?:assign(?:ment|\s+this\s+agreement)|prior\s+written\s+consent|successors\s+and\s+assigns)\b/i],
      riskChecks: [
        { id: "anti_assignment_no_ma_carveout", severity: "medium", re: /\b(?:may\s+not\s+assign|shall\s+not\s+assign)\b/i, message: "Assignment restriction present; verify M&A / affiliate carve-out." },
      ],
    },
    {
      category: "termination_for_convenience",
      patterns: [/\b(?:terminate\s+(?:this\s+agreement\s+)?for\s+convenience|without\s+cause|upon\s+\d+\s+days['’]?\s+(?:prior\s+)?written\s+notice)\b/i],
      riskChecks: [],
    },
    {
      category: "limitation_of_liability",
      patterns: [/\b(?:limitation\s+of\s+liability|aggregate\s+liability|liability\s+cap|consequential\s+damages)\b/i],
      riskChecks: [
        { id: "uncapped_liability", severity: "high", re: /\b(?:unlimited\s+liability|uncapped\s+liability|no\s+limit(?:ation)?\s+on\s+liability)\b/i, message: "Uncapped liability exposure." },
      ],
    },
    {
      category: "indemnification",
      patterns: [/\b(?:indemnif(?:y|ication|ied)|hold\s+harmless)\b/i],
      riskChecks: [],
    },
    {
      category: "exclusivity_mfn_noncompete",
      patterns: [/\b(?:exclusiv(?:e|ity)|most\s+favored\s+(?:nation|customer)|\bmfn\b|non-?compet(?:e|ition)|non-?solicit(?:ation)?)\b/i],
      riskChecks: [
        { id: "exclusivity_or_mfn", severity: "high", re: /\b(?:exclusiv(?:e|ity)|most\s+favored\s+(?:nation|customer)|\bmfn\b|non-?compet(?:e|ition))\b/i, message: "Exclusivity, MFN, or non-compete restriction flagged for diligence." },
      ],
    },
    {
      category: "ip_ownership_license",
      patterns: [/\b(?:intellectual\s+property|work\s+made\s+for\s+hire|perpetual\s+license|background\s+ip)\b/i],
      riskChecks: [],
    },
    {
      category: "governing_law",
      patterns: [/\b(?:governing\s+law|governed\s+by\s+the\s+laws?\s+of|exclusive\s+jurisdiction|arbitration)\b/i],
      riskChecks: [],
    },
  ],
});

function legalError(reason, message, opts = {}) {
  return new SkillError(makeErrorCode("LEGAL", reason), message, {
    skill: opts.skill || DEFAULT_SKILL,
    exitCode: opts.exitCode ?? EXIT_CODES.USAGE,
    side_effects: opts.side_effects ?? "none",
    retries_safe: opts.retries_safe ?? 0,
    fix: opts.fix || "Check the arguments and source files, then rerun.",
    recovery: opts.recovery,
    context: opts.context || {},
  });
}

// Parse a document into deterministic, non-overlapping sections covering [0, text.length].
export function parseSections(text) {
  const src = String(text ?? "");
  const headings = [];
  const lineRe = /^([^\r\n]*)(?:\r?\n|$)/gm;
  const usedIds = new Set();

  const makeUniqueId = (base) => {
    let id = base;
    let n = 2;
    while (usedIds.has(id)) {
      id = base + "_" + n;
      n += 1;
    }
    usedIds.add(id);
    return id;
  };

  let m;
  let seq = 0;
  while ((m = lineRe.exec(src)) !== null) {
    if (m[0].length === 0) break;
    const rawLine = m[1];
    const trimmed = rawLine.trim();
    const offset = m.index;
    if (trimmed.length > 0 && trimmed.length <= 160) {
      let id = null;
      let hm;
      if ((hm = /^#{1,6}\s+(.+)$/.exec(trimmed))) {
        const numMatch = /^(?:(?:Section|Article)\s+)?([0-9]+(?:\.[0-9]+)*|[IVXLCDM]+)\b/i.exec(hm[1].trim());
        seq += 1;
        id = makeUniqueId(numMatch ? "S" + numMatch[1].toUpperCase() : "S" + seq);
      } else if ((hm = /^(?:ARTICLE|SECTION)\s+([0-9]+(?:\.[0-9]+)*|[IVXLCDM]+)\b(?:[.:\s-]+(.*))?$/i.exec(trimmed))) {
        const prefix = /^ARTICLE/i.test(trimmed) ? "ART-" : "S";
        id = makeUniqueId(prefix + hm[1].toUpperCase());
      } else if ((hm = /^(?:EXHIBIT|SCHEDULE|ANNEX|APPENDIX)\s+([A-Z0-9]+)\b(?:[.:\s-]+(.*))?$/i.exec(trimmed))) {
        id = makeUniqueId("EX-" + hm[1].toUpperCase());
      } else if ((hm = /^([0-9]+(?:\.[0-9]+)*)\.\s+([A-Z][^\r\n]{1,100})$/.exec(trimmed))) {
        // Numbered clause header (avoid plain body sentences with >12 words ending in period unless bold/caps)
        const titlePart = hm[2].trim();
        const wordCount = titlePart.split(/\s+/).length;
        if (wordCount <= 14 || /^[A-Z0-9\s,&/-]+\.?$/.test(titlePart)) {
          id = makeUniqueId("S" + hm[1]);
        }
      }
      if (id) {
        headings.push({ section_id: id, heading: trimmed, start: offset });
      }
    }
  }

  if (headings.length === 0) {
    return [{ section_id: "S0", heading: "(Document Body)", start: 0, end: src.length }];
  }

  const sections = [];
  if (headings[0].start > 0) {
    const preId = usedIds.has("S0") ? "PREAMBLE" : "S0";
    sections.push({
      section_id: preId,
      heading: "(Preamble)",
      start: 0,
      end: headings[0].start,
    });
  }
  for (let i = 0; i < headings.length; i += 1) {
    const start = headings[i].start;
    const end = i + 1 < headings.length ? headings[i + 1].start : src.length;
    sections.push({
      section_id: headings[i].section_id,
      heading: headings[i].heading,
      start,
      end,
    });
  }
  return sections;
}

export function sectionForOffset(sections, offset) {
  for (const s of sections) {
    if (offset >= s.start && offset < s.end) return s;
  }
  if (sections.length && offset === sections[sections.length - 1].end) {
    return sections[sections.length - 1];
  }
  return null;
}

function sentenceSpanAt(text, matchStart, matchEnd, sectionStart, sectionEnd) {
  let s = matchStart;
  while (s > sectionStart && (matchStart - s) < 240) {
    const ch = text[s - 1];
    if (ch === "\n" || (ch === "." && s < matchStart && /\s/.test(text[s]))) break;
    s -= 1;
  }
  while (s < matchStart && /\s/.test(text[s])) s += 1;

  let e = matchEnd;
  while (e < sectionEnd && (e - matchEnd) < 280) {
    const ch = text[e];
    if (ch === "\n") break;
    if (ch === "." && (e + 1 >= sectionEnd || /\s/.test(text[e + 1]))) {
      e += 1;
      break;
    }
    e += 1;
  }
  while (e > s && /\s/.test(text[e - 1])) e -= 1;
  if (e <= s) return [matchStart, matchEnd];
  return [s, e];
}

// Scan for defined capitalized terms vs repeated undefined capitalized terms.
export function findUndefinedTerms(docId, text, sections) {
  const defined = new Set();
  const quoteDefRe = /["“]([A-Z][A-Za-z0-9\s-]{1,50})["”]/g;
  let m;
  while ((m = quoteDefRe.exec(text)) !== null) {
    defined.add(m[1].trim().replace(/\s+/g, " "));
  }
  const parenDefRe = /\(["“]?([A-Z][A-Za-z0-9\s-]{1,40})["”]?\)/g;
  while ((m = parenDefRe.exec(text)) !== null) {
    defined.add(m[1].trim().replace(/\s+/g, " "));
  }
  const meansDefRe = /\b([A-Z][a-z]+(?:\s+[A-Z][a-z]+){0,3})\s+(?:means|shall\s+mean|refers\s+to)\b/g;
  while ((m = meansDefRe.exec(text)) !== null) {
    defined.add(m[1].trim().replace(/\s+/g, " "));
  }

  const headingRanges = sections.map((s) => {
    const nl = text.indexOf("\n", s.start);
    return [s.start, nl < 0 ? s.end : Math.min(nl, s.end)];
  });
  const inHeading = (pos) => headingRanges.some(([a, b]) => pos >= a && pos < b);

  const occ = new Map();
  const capPhraseRe = /\b([A-Z][a-z]{2,}(?:\s+[A-Z][a-z]{2,}){1,3})\b/g;
  while ((m = capPhraseRe.exec(text)) !== null) {
    const term = m[1];
    const start = m.index;
    const end = start + term.length;
    if (inHeading(start)) continue;
    if (STOP_CAP_TERMS.has(term) || defined.has(term)) continue;
    // Skip corporate entity suffixes (Acme Corp, Northwind Labs, Beacon Systems, etc.)
    if (/\b(?:Inc|Corp|Corporation|LLC|Ltd|Limited|LP|LLP|Company|Co|Labs|Systems|Technologies|Group|Holdings|Partners)$/.test(term)) continue;
    const prev = text.slice(Math.max(0, start - 2), start);
    if (/^\s*$/.test(prev) || /[.!?]\s*$/.test(prev)) {
      // Still allow counting if it appears mid-sentence elsewhere; track flag
    }
    const sec = sectionForOffset(sections, start);
    if (!occ.has(term)) occ.set(term, []);
    occ.get(term).push({
      doc_id: docId,
      section_id: sec ? sec.section_id : "S0",
      span: [start, end],
    });
  }

  const out = [];
  for (const [term, list] of occ.entries()) {
    if (list.length >= 2) {
      out.push({ term, count: list.length, occurrences: list.slice(0, 10) });
    }
  }
  out.sort((a, b) => b.count - a.count || a.term.localeCompare(b.term));
  return out;
}

// Load one source file or a directory of contract files safely (confined to root).
export function loadSources(sourcePath, { skill = DEFAULT_SKILL } = {}) {
  if (typeof sourcePath !== "string" || !sourcePath.trim()) {
    throw legalError("USAGE", "A source document file or directory path is required.", {
      skill,
      fix: "Pass --source <file-or-dir> pointing to a plain text or Markdown contract.",
    });
  }
  const absInput = resolve(sourcePath);
  let st;
  let rootReal;
  try {
    st = lstatSync(absInput);
    rootReal = realpathSync(absInput);
  } catch (err) {
    throw legalError("SOURCE_NOT_FOUND", "Source path could not be read: " + absInput, {
      skill,
      fix: "Verify the file or directory path exists and is readable, then rerun.",
      context: { path: absInput, code: err?.code },
    });
  }
  const rootPrefix = rootReal.endsWith(sep) ? rootReal : rootReal + sep;
  const docs = new Map();

  const loadOne = (filePath, docId) => {
    let lst;
    try {
      lst = lstatSync(filePath);
    } catch (err) {
      throw legalError("SOURCE_UNREADABLE", "Cannot inspect source file: " + filePath, {
        skill,
        exitCode: EXIT_CODES.RUNTIME,
        context: { path: filePath, code: err?.code },
      });
    }
    if (lst.isSymbolicLink()) {
      let targetReal;
      try {
        targetReal = realpathSync(filePath);
      } catch (err) {
        throw legalError("SOURCE_UNREADABLE", "Cannot resolve symlink source file: " + filePath, {
          skill,
          exitCode: EXIT_CODES.RUNTIME,
          context: { path: filePath, code: err?.code },
        });
      }
      if (targetReal !== rootReal && !targetReal.startsWith(rootPrefix)) {
        throw legalError("SYMLINK_ESCAPE", "Refusing symlink escaping source root: " + filePath, {
          skill,
          exitCode: EXIT_CODES.USAGE,
          fix: "Place source contracts directly inside the source directory without external symlinks.",
          context: { path: filePath },
        });
      }
      lst = lstatSync(targetReal);
    }
    if (!lst.isFile()) {
      throw legalError("SOURCE_INVALID", "Source path is not a regular file: " + filePath, {
        skill,
        exitCode: EXIT_CODES.USAGE,
        fix: "Pass a regular .txt or .md contract file.",
        context: { path: filePath },
      });
    }
    if (lst.size > MAX_FILE_BYTES) {
      throw legalError("SOURCE_TOO_LARGE", "Source file exceeds " + MAX_FILE_BYTES + "-byte safety cap: " + docId, {
        skill,
        exitCode: EXIT_CODES.UNAVAILABLE,
        fix: "Split the contract into smaller text files under 10 MiB before scanning.",
        context: { doc_id: docId, bytes: lst.size, max_bytes: MAX_FILE_BYTES },
      });
    }
    const text = readFileSync(filePath, "utf8");
    const sections = parseSections(text);
    docs.set(docId, { doc_id: docId, path: filePath, bytes: lst.size, text, sections });
  };

  if (st.isFile() || (st.isSymbolicLink() && lstatSync(rootReal).isFile())) {
    loadOne(rootReal, basename(absInput));
    return { root: rootReal, isDir: false, docs };
  }

  if (st.isDirectory() || (st.isSymbolicLink() && lstatSync(rootReal).isDirectory())) {
    let totalBytes = 0;
    const walk = (dir) => {
      const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (entry.name.startsWith(".")) continue;
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
          continue;
        }
        const ext = extname(entry.name).toLowerCase();
        if (!ALLOWED_DOC_EXTS.has(ext)) continue;
        if (docs.size >= MAX_BATCH_FILES) {
          throw legalError("BATCH_TOO_MANY_FILES", "Source directory exceeds " + MAX_BATCH_FILES + "-file safety cap.", {
            skill,
            exitCode: EXIT_CODES.UNAVAILABLE,
            fix: "Split the data room into batches of at most " + MAX_BATCH_FILES + " documents.",
            context: { max_files: MAX_BATCH_FILES },
          });
        }
        const rel = relative(rootReal, full).split(sep).join("/");
        loadOne(full, rel);
        totalBytes += docs.get(rel).bytes;
        if (totalBytes > MAX_BATCH_BYTES) {
          throw legalError("BATCH_TOO_LARGE", "Source directory exceeds " + MAX_BATCH_BYTES + "-byte total cap.", {
            skill,
            exitCode: EXIT_CODES.UNAVAILABLE,
            fix: "Split the data room into smaller batches under 50 MiB total.",
            context: { max_bytes: MAX_BATCH_BYTES },
          });
        }
      }
    };
    walk(rootReal);
    if (docs.size === 0) {
      throw legalError("NO_DOCUMENTS", "No readable .txt or .md contract documents found in " + absInput, {
        skill,
        exitCode: EXIT_CODES.USAGE,
        fix: "Convert contracts to plain text (.txt) or Markdown (.md) in the source directory and rerun.",
        context: { path: absInput },
      });
    }
    return { root: rootReal, isDir: true, docs };
  }

  throw legalError("SOURCE_INVALID", "Source must be a regular file or directory: " + absInput, {
    skill,
    context: { path: absInput },
  });
}

// Deterministic clause-category scan with exact (doc_id, section_id, span) quotes.
export function scanDocument(doc, mode = DEFAULT_MODE) {
  const specs = CLAUSE_SPECS[mode] || CLAUSE_SPECS.contract;
  const searchedSections = doc.sections.map((s) => s.section_id);
  const clauses = [];
  const riskSignals = [];

  for (const spec of specs) {
    let bestHit = null;
    for (const sec of doc.sections) {
      const slice = doc.text.slice(sec.start, sec.end);
      for (const re of spec.patterns) {
        re.lastIndex = 0;
        const m = re.exec(slice);
        if (m) {
          const absStart = sec.start + m.index;
          const absEnd = absStart + m[0].length;
          const span = sentenceSpanAt(doc.text, absStart, absEnd, sec.start, sec.end);
          bestHit = {
            category: spec.category,
            status: "found",
            doc_id: doc.doc_id,
            section_id: sec.section_id,
            span,
            quote: doc.text.slice(span[0], span[1]),
            risk_signals: [],
          };
          break;
        }
      }
      if (bestHit) break;
    }

    if (bestHit) {
      // Check all sections for risk signals belonging to this category
      for (const rc of spec.riskChecks) {
        for (const sec of doc.sections) {
          const slice = doc.text.slice(sec.start, sec.end);
          rc.re.lastIndex = 0;
          const rm = rc.re.exec(slice);
          if (rm) {
            const absStart = sec.start + rm.index;
            const absEnd = absStart + rm[0].length;
            const span = sentenceSpanAt(doc.text, absStart, absEnd, sec.start, sec.end);
            const sig = {
              id: rc.id,
              category: spec.category,
              severity: rc.severity,
              message: rc.message,
              doc_id: doc.doc_id,
              section_id: sec.section_id,
              span,
              quote: doc.text.slice(span[0], span[1]),
            };
            bestHit.risk_signals.push(sig);
            riskSignals.push(sig);
            break;
          }
        }
      }
      clauses.push(bestHit);
    } else {
      clauses.push({
        category: spec.category,
        status: "not_found",
        doc_id: doc.doc_id,
        searched_sections: searchedSections,
      });
    }
  }

  // NDA carve-out completeness check: standard 4 exclusions
  if (mode === "nda") {
    const carveChecks = [
      { id: "missing_public_domain_carveout", label: "public domain", re: /\b(?:public\s+domain|generally\s+(?:known|available)\s+to\s+the\s+public)\b/i },
      { id: "missing_prior_possession_carveout", label: "prior possession", re: /\b(?:rightfully\s+(?:in|known)|prior\s+to\s+disclosure|already\s+(?:known|in\s+its\s+possession))\b/i },
      { id: "missing_third_party_carveout", label: "rightful third-party receipt", re: /\b(?:third\s+party\s+(?:without|free\s+of|not\s+under)|rightfully\s+(?:received|obtained)\s+from\s+a\s+third\s+party)\b/i },
      { id: "missing_independent_dev_carveout", label: "independent development", re: /\b(?:independently\s+developed|developed\s+independently)\b/i },
    ];
    for (const cc of carveChecks) {
      if (!cc.re.test(doc.text)) {
        riskSignals.push({
          id: cc.id,
          category: "exclusions_carveouts",
          severity: "medium",
          message: "Standard NDA exclusion not detected: " + cc.label + ".",
          doc_id: doc.doc_id,
          status: "not_found",
          searched_sections: searchedSections,
        });
      }
    }
  }

  const undefinedTerms = findUndefinedTerms(doc.doc_id, doc.text, doc.sections);

  return {
    doc_id: doc.doc_id,
    bytes: doc.bytes,
    section_count: doc.sections.length,
    sections: doc.sections.map((s) => ({
      section_id: s.section_id,
      heading: s.heading,
      span: [s.start, s.end],
    })),
    clauses,
    risk_signals: riskSignals,
    undefined_terms: undefinedTerms,
  };
}

function resolveDoc(docs, docId) {
  if (docs.has(docId)) return docs.get(docId);
  // Allow basename match only if unambiguous across loaded docs
  const matches = [...docs.values()].filter((d) => basename(d.doc_id) === docId);
  if (matches.length === 1) return matches[0];
  return null;
}

function verifyCitationItem({
  pointer,
  item,
  docId,
  docs,
  errors,
  stats,
}) {
  const doc = resolveDoc(docs, docId);
  if (!doc) {
    errors.push({
      code: "doc_not_found",
      pointer,
      doc_id: docId,
      message: "Referenced doc_id does not exist in --source: " + docId,
    });
    return;
  }

  const secMap = new Map(doc.sections.map((s) => [s.section_id, s]));

  if (item.status === "not_found") {
    stats.not_found_checked += 1;
    if (typeof item.quote === "string" && item.quote.trim().length > 0) {
      errors.push({
        code: "quote_on_not_found",
        pointer: pointer + "/quote",
        doc_id: doc.doc_id,
        message: "Absent clause (status: 'not_found') must not carry an unexpected quote.",
      });
    }
    if (item.span !== undefined && item.span !== null) {
      errors.push({
        code: "span_on_not_found",
        pointer: pointer + "/span",
        doc_id: doc.doc_id,
        message: "Absent clause (status: 'not_found') must not carry a span.",
      });
    }
    if (!Array.isArray(item.searched_sections) || item.searched_sections.length === 0) {
      errors.push({
        code: "missing_searched_sections",
        pointer: pointer + "/searched_sections",
        doc_id: doc.doc_id,
        message: "Absent clause (status: 'not_found') must list non-empty searched_sections.",
      });
      return;
    }
    for (let i = 0; i < item.searched_sections.length; i += 1) {
      const sid = item.searched_sections[i];
      if (typeof sid !== "string" || !secMap.has(sid)) {
        errors.push({
          code: "unknown_searched_section",
          pointer: pointer + "/searched_sections/" + i,
          doc_id: doc.doc_id,
          section_id: sid,
          message: "searched_sections references unknown section_id '" + sid + "' in " + doc.doc_id + ".",
        });
      }
    }
    return;
  }

  // Positive citation verification (exact verbatim quote + exact span + section containment)
  stats.quotes_checked += 1;
  if (typeof item.section_id !== "string" || !item.section_id.trim()) {
    errors.push({
      code: "missing_section_id",
      pointer: pointer + "/section_id",
      doc_id: doc.doc_id,
      message: "Positive finding requires non-empty section_id.",
    });
    return;
  }
  if (typeof item.quote !== "string" || item.quote.length === 0) {
    errors.push({
      code: "missing_quote",
      pointer: pointer + "/quote",
      doc_id: doc.doc_id,
      message: "Positive finding requires non-empty verbatim quote.",
    });
    return;
  }
  if (!Array.isArray(item.span) || item.span.length !== 2 || !Number.isInteger(item.span[0]) || !Number.isInteger(item.span[1])) {
    errors.push({
      code: "invalid_span",
      pointer: pointer + "/span",
      doc_id: doc.doc_id,
      message: "Positive finding requires span: [start, end] integer character offsets.",
    });
    return;
  }

  const [start, end] = item.span;
  if (start < 0 || end <= start || end > doc.text.length) {
    errors.push({
      code: "span_out_of_range",
      pointer: pointer + "/span",
      doc_id: doc.doc_id,
      span: item.span,
      doc_length: doc.text.length,
      message: "Span [" + start + ", " + end + "] is out of range for " + doc.doc_id + " (length " + doc.text.length + ").",
    });
    return;
  }

  const actualSlice = doc.text.slice(start, end);
  if (actualSlice !== item.quote) {
    const elsewhereIdx = doc.text.indexOf(item.quote);
    errors.push({
      code: "quote_not_verbatim",
      pointer: pointer + "/quote",
      doc_id: doc.doc_id,
      section_id: item.section_id,
      span: item.span,
      found_elsewhere: elsewhereIdx >= 0,
      ...(elsewhereIdx >= 0 ? { actual_offset: [elsewhereIdx, elsewhereIdx + item.quote.length] } : {}),
      message: elsewhereIdx >= 0
        ? "Quote exists in " + doc.doc_id + " at [" + elsewhereIdx + ", " + (elsewhereIdx + item.quote.length) + "], not at declared span [" + start + ", " + end + "]."
        : "Quoted clause does not appear verbatim at [" + start + ", " + end + "] or anywhere in " + doc.doc_id + ".",
    });
    return;
  }

  const declaredSec = secMap.get(item.section_id);
  if (!declaredSec) {
    const actualSec = sectionForOffset(doc.sections, start);
    errors.push({
      code: "section_unknown",
      pointer: pointer + "/section_id",
      doc_id: doc.doc_id,
      section_id: item.section_id,
      actual_section_id: actualSec?.section_id ?? null,
      message: "Declared section_id '" + item.section_id + "' does not exist in " + doc.doc_id + ".",
    });
    return;
  }

  if (start < declaredSec.start || end > declaredSec.end) {
    const actualSec = sectionForOffset(doc.sections, start);
    errors.push({
      code: "section_mismatch",
      pointer: pointer + "/section_id",
      doc_id: doc.doc_id,
      declared_section_id: item.section_id,
      actual_section_id: actualSec?.section_id ?? null,
      span: item.span,
      message: "Span [" + start + ", " + end + "] lies in section '" + (actualSec?.section_id ?? "unknown") + "', not declared section '" + item.section_id + "'.",
    });
    return;
  }

  stats.quotes_verified += 1;
}

// Validate structured report schema + verify every citation span verbatim against source docs.
export function verifyReport(report, loadedSources, {
  mode,
  failOn,
  skill = DEFAULT_SKILL,
} = {}) {
  if (!report || typeof report !== "object" || Array.isArray(report)) {
    throw schemaError({
      skill,
      prefix: "LEGAL",
      pointer: "/",
      expected: "JSON object report",
      received: Array.isArray(report) ? "array" : typeof report,
    });
  }

  const effectiveMode = mode || report.mode || DEFAULT_MODE;
  if (!VALID_MODES.has(effectiveMode)) {
    throw schemaError({
      skill,
      prefix: "LEGAL",
      pointer: "/mode",
      expected: "one of nda, contract, diligence",
      received: String(effectiveMode),
    });
  }
  if (report.mode && report.mode !== effectiveMode) {
    throw schemaError({
      skill,
      prefix: "LEGAL",
      pointer: "/mode",
      expected: effectiveMode,
      received: String(report.mode),
    });
  }

  if (typeof report.disclaimer !== "string" || !/not\s+legal\s+advice/i.test(report.disclaimer)) {
    throw schemaError({
      skill,
      prefix: "LEGAL",
      pointer: "/disclaimer",
      expected: "concise non-legal-advice disclaimer string (containing 'not legal advice')",
      received: typeof report.disclaimer === "string" ? report.disclaimer.slice(0, 60) : typeof report.disclaimer,
      example: JSON.stringify(DISCLAIMER),
    });
  }

  const verificationErrors = [];
  const advisoryWarnings = [];
  const riskCounts = { high: 0, medium: 0, low: 0, info: 0 };
  const stats = { quotes_checked: 0, quotes_verified: 0, not_found_checked: 0 };

  if (effectiveMode === "diligence") {
    if (!Array.isArray(report.columns) || report.columns.length === 0 || report.columns.some((c) => typeof c !== "string" || !c.trim())) {
      throw schemaError({
        skill,
        prefix: "LEGAL",
        pointer: "/columns",
        expected: "non-empty array of diligence column names",
        received: typeof report.columns,
        example: '["change_of_control","assignment","limitation_of_liability","governing_law"]',
      });
    }
    if (!Array.isArray(report.rows) || report.rows.length === 0) {
      throw schemaError({
        skill,
        prefix: "LEGAL",
        pointer: "/rows",
        expected: "non-empty array of per-document diligence rows",
        received: typeof report.rows,
      });
    }

    const seenDocs = new Set();
    for (let rIdx = 0; rIdx < report.rows.length; rIdx += 1) {
      const row = report.rows[rIdx];
      const rp = "/rows/" + rIdx;
      if (!row || typeof row !== "object" || Array.isArray(row)) {
        throw schemaError({ skill, prefix: "LEGAL", pointer: rp, expected: "row object", received: typeof row });
      }
      if (typeof row.doc_id !== "string" || !row.doc_id.trim()) {
        throw schemaError({ skill, prefix: "LEGAL", pointer: rp + "/doc_id", expected: "non-empty doc_id string", received: typeof row.doc_id });
      }
      if (!row.fields || typeof row.fields !== "object" || Array.isArray(row.fields)) {
        throw schemaError({ skill, prefix: "LEGAL", pointer: rp + "/fields", expected: "object mapping column name to cell", received: typeof row.fields });
      }

      const resolved = resolveDoc(loadedSources.docs, row.doc_id);
      const canonicalId = resolved ? resolved.doc_id : row.doc_id;
      if (seenDocs.has(canonicalId)) {
        verificationErrors.push({
          code: "duplicate_document_row",
          pointer: rp + "/doc_id",
          doc_id: row.doc_id,
          message: "Duplicate diligence row for document: " + row.doc_id,
        });
      }
      seenDocs.add(canonicalId);

      for (const col of report.columns) {
        const cp = rp + "/fields/" + col;
        const cell = row.fields[col];
        if (!cell || typeof cell !== "object" || Array.isArray(cell)) {
          verificationErrors.push({
            code: "missing_column",
            pointer: cp,
            doc_id: row.doc_id,
            column: col,
            message: "Row for '" + row.doc_id + "' is missing required diligence column '" + col + "'.",
          });
          continue;
        }
        if (cell.status !== "found" && cell.status !== "not_found") {
          throw schemaError({
            skill,
            prefix: "LEGAL",
            pointer: cp + "/status",
            expected: "'found' or 'not_found'",
            received: String(cell.status),
          });
        }
        if (cell.risk !== undefined && !VALID_DILIGENCE_RISK.has(cell.risk)) {
          throw schemaError({
            skill,
            prefix: "LEGAL",
            pointer: cp + "/risk",
            expected: "one of none, low, medium, high, missing",
            received: String(cell.risk),
          });
        }
        if (cell.status === "found" && (typeof cell.value !== "string" || !cell.value.trim())) {
          throw schemaError({
            skill,
            prefix: "LEGAL",
            pointer: cp + "/value",
            expected: "non-empty normalized value string",
            received: typeof cell.value,
          });
        }
        if (cell.risk && cell.risk in riskCounts) riskCounts[cell.risk] += 1;
        verifyCitationItem({
          pointer: cp,
          item: cell,
          docId: row.doc_id,
          docs: loadedSources.docs,
          errors: verificationErrors,
          stats,
        });
      }
    }

    // Matrix completeness: every document in --source must have a row
    for (const doc of loadedSources.docs.values()) {
      if (!seenDocs.has(doc.doc_id)) {
        verificationErrors.push({
          code: "missing_document_row",
          pointer: "/rows",
          doc_id: doc.doc_id,
          message: "Source document '" + doc.doc_id + "' has no row in the diligence matrix.",
        });
      }
    }
  } else {
    // nda or contract mode
    if (typeof report.doc_id !== "string" || !report.doc_id.trim()) {
      throw schemaError({
        skill,
        prefix: "LEGAL",
        pointer: "/doc_id",
        expected: "non-empty doc_id string",
        received: typeof report.doc_id,
      });
    }
    const reportDoc = resolveDoc(loadedSources.docs, report.doc_id);
    if (!reportDoc) {
      verificationErrors.push({
        code: "doc_not_found",
        pointer: "/doc_id",
        doc_id: report.doc_id,
        message: "Report doc_id '" + report.doc_id + "' does not match any loaded --source document.",
      });
    }
    if (!Array.isArray(report.findings)) {
      throw schemaError({
        skill,
        prefix: "LEGAL",
        pointer: "/findings",
        expected: "array of clause finding objects",
        received: typeof report.findings,
      });
    }

    for (let i = 0; i < report.findings.length; i += 1) {
      const f = report.findings[i];
      const fp = "/findings/" + i;
      if (!f || typeof f !== "object" || Array.isArray(f)) {
        throw schemaError({ skill, prefix: "LEGAL", pointer: fp, expected: "finding object", received: typeof f });
      }
      if (typeof f.clause_category !== "string" || !f.clause_category.trim()) {
        throw schemaError({ skill, prefix: "LEGAL", pointer: fp + "/clause_category", expected: "non-empty clause_category string", received: typeof f.clause_category });
      }
      if (f.status !== "found" && f.status !== "not_found") {
        throw schemaError({ skill, prefix: "LEGAL", pointer: fp + "/status", expected: "'found' or 'not_found'", received: String(f.status) });
      }
      if (!VALID_SEVERITIES.includes(f.severity)) {
        throw schemaError({ skill, prefix: "LEGAL", pointer: fp + "/severity", expected: "one of high, medium, low, info", received: String(f.severity) });
      }
      if (typeof f.rationale !== "string" || !f.rationale.trim()) {
        throw schemaError({ skill, prefix: "LEGAL", pointer: fp + "/rationale", expected: "non-empty rationale string", received: typeof f.rationale });
      }
      if (effectiveMode === "nda" && f.classification !== undefined && !VALID_NDA_CLASS.has(f.classification)) {
        throw schemaError({ skill, prefix: "LEGAL", pointer: fp + "/classification", expected: "one of standard, yellow, red, missing", received: String(f.classification) });
      }
      if (effectiveMode === "contract" && !VALID_CONTRACT_DEVIATION.has(f.deviation)) {
        throw schemaError({ skill, prefix: "LEGAL", pointer: fp + "/deviation", expected: "one of standard, moderate, material, missing", received: String(f.deviation) });
      }
      riskCounts[f.severity] += 1;
      if (f.doc_id !== undefined && f.doc_id !== null && String(f.doc_id).trim() !== "") {
        const findingDoc = resolveDoc(loadedSources.docs, f.doc_id);
        if (!findingDoc) {
          verificationErrors.push({
            code: "doc_not_found",
            pointer: fp + "/doc_id",
            doc_id: f.doc_id,
            message: "Finding doc_id '" + f.doc_id + "' does not match any loaded --source document.",
          });
          continue;
        }
        if (reportDoc && findingDoc.doc_id !== reportDoc.doc_id) {
          verificationErrors.push({
            code: "finding_doc_mismatch",
            pointer: fp + "/doc_id",
            doc_id: f.doc_id,
            expected_doc_id: reportDoc.doc_id,
            resolved_doc_id: findingDoc.doc_id,
            message: "Finding doc_id '" + f.doc_id + "' resolves to '" + findingDoc.doc_id + "', which differs from report doc_id '" + reportDoc.doc_id + "'.",
          });
          continue;
        }
      }
      verifyCitationItem({
        pointer: fp,
        item: f,
        docId: report.doc_id,
        docs: loadedSources.docs,
        errors: verificationErrors,
        stats,
      });
    }
  }

  // Advisory check for undefined capitalized terms in source documents
  for (const doc of loadedSources.docs.values()) {
    const undef = findUndefinedTerms(doc.doc_id, doc.text, doc.sections);
    for (const u of undef) {
      advisoryWarnings.push({
        code: "undefined_capitalized_term",
        doc_id: doc.doc_id,
        term: u.term,
        count: u.count,
        message: "Capitalized term '" + u.term + "' appears " + u.count + " times in " + doc.doc_id + " without an explicit definition.",
      });
    }
  }

  let thresholdExceeded = false;
  if (failOn && failOn !== "none") {
    const minRank = failOn === "any" ? 0 : SEVERITY_RANK[failOn];
    if (minRank === undefined) {
      throw legalError("USAGE", "Invalid --fail-on threshold: " + failOn, {
        skill,
        fix: "Use --fail-on high|medium|low|any|none.",
      });
    }
    for (const sev of VALID_SEVERITIES) {
      if (SEVERITY_RANK[sev] >= minRank && riskCounts[sev] > 0) thresholdExceeded = true;
    }
  }

  const ok = verificationErrors.length === 0 && !thresholdExceeded;
  let exitCode = EXIT_CODES.OK;
  if (verificationErrors.length > 0 || thresholdExceeded) exitCode = EXIT_CODES.FINDINGS;
  else if (advisoryWarnings.length > 0) exitCode = EXIT_CODES.WARNINGS;

  return {
    ok,
    exitCode,
    mode: effectiveMode,
    notice: DISCLAIMER,
    documents_loaded: loadedSources.docs.size,
    quotes_checked: stats.quotes_checked,
    quotes_verified: stats.quotes_verified,
    not_found_checked: stats.not_found_checked,
    risk_counts: riskCounts,
    verification_errors: verificationErrors,
    advisory_warnings: advisoryWarnings,
    threshold_exceeded: thresholdExceeded,
  };
}

function formatScanHuman(result) {
  const lines = [
    "Legal clause scan (" + result.mode + ") — " + result.notice,
    "Documents: " + result.documents.length,
  ];
  for (const d of result.documents) {
    lines.push("");
    lines.push("Document: " + d.doc_id + " (" + d.section_count + " sections, " + d.risk_signals.length + " risk signals, " + d.undefined_terms.length + " undefined terms)");
    for (const c of d.clauses) {
      if (c.status === "found") {
        lines.push("  [FOUND]     " + c.category + " @ " + c.section_id + " [" + c.span[0] + "," + c.span[1] + "]");
      } else {
        lines.push("  [NOT_FOUND] " + c.category + " (searched: " + c.searched_sections.join(", ") + ")");
      }
    }
    for (const r of d.risk_signals) {
      lines.push("  [RISK:" + r.severity.toUpperCase() + "] " + r.id + " — " + r.message);
    }
  }
  return lines.join("\n") + "\n";
}

function formatVerifyHuman(result) {
  const lines = [
    "Legal citation verification (" + result.mode + "): " + (result.ok ? "PASS" : "FAIL"),
    "Notice: " + result.notice,
    "Quotes verified: " + result.quotes_verified + "/" + result.quotes_checked + " | Absent clauses verified: " + result.not_found_checked,
  ];
  if (result.verification_errors.length) {
    lines.push("Verification errors (" + result.verification_errors.length + "):");
    for (const e of result.verification_errors) {
      lines.push("  - [" + e.code + "] " + e.pointer + ": " + e.message);
    }
  }
  if (result.advisory_warnings.length) {
    lines.push("Advisory warnings (" + result.advisory_warnings.length + "):");
    for (const w of result.advisory_warnings) {
      lines.push("  - [" + w.code + "] " + w.message);
    }
  }
  return lines.join("\n") + "\n";
}

const USAGE = [
  "Usage: node scripts/legal-check.mjs <scan|verify> [options]",
  "  scan   --source <file-or-dir> [--mode nda|contract|diligence] [--out <file>] [--force] [--json]",
  "  verify --report <report.json> --source <file-or-dir> [--mode nda|contract|diligence] [--fail-on high|medium|low|any|none] [--out <file>] [--force] [--json]",
  "  --selftest [--json]",
].join("\n");

function buildSelftestCases(skill) {
  const sampleNda = [
    "MUTUAL NON-DISCLOSURE AGREEMENT",
    "",
    "1. Confidential Information",
    "Confidential Information means any non-public technical or business data disclosed by Acme Corp or Northwind Labs.",
    "",
    "2. Exclusions",
    "Confidential Information shall not include information in the public domain, already known prior to disclosure, rightfully received from a third party without restriction, or independently developed.",
    "",
    "3. Term and Residuals",
    "Confidentiality obligations shall survive for three (3) years. Any residual knowledge retained in unaided memory may be used freely.",
    "",
    "4. Governing Law",
    "This Agreement is governed by the laws of the State of Delaware.",
    "",
  ].join("\n");

  const sampleMsa = [
    "MASTER SERVICES AGREEMENT",
    "",
    "1. Limitation of Liability",
    "Aggregate liability under this Agreement shall not exceed fees paid in the twelve months prior to the claim.",
    "",
    "2. Assignment and Change of Control",
    "A change of control shall be deemed an assignment requiring prior written consent.",
    "",
    "3. Governing Law",
    "This Agreement is governed by the laws of the State of Delaware.",
    "",
  ].join("\n");

  return [
    {
      name: "scan-finds-spans-and-risks",
      run: async ({ tempDir }) => {
        const ndaPath = join(tempDir, "sample-nda.txt");
        writeFileAtomic(ndaPath, sampleNda, { skill, prefix: "LEGAL" });
        const loaded = loadSources(ndaPath, { skill });
        const doc = loaded.docs.get("sample-nda.txt");
        const scan = scanDocument(doc, "nda");
        const resid = scan.clauses.find((c) => c.category === "residual_knowledge");
        if (!resid || resid.status !== "found") return { ok: false, reason: "expected residual_knowledge found" };
        if (doc.text.slice(resid.span[0], resid.span[1]) !== resid.quote) {
          return { ok: false, reason: "scanned span did not match quote verbatim" };
        }
        const nonSolicit = scan.clauses.find((c) => c.category === "non_solicit_non_compete");
        if (!nonSolicit || nonSolicit.status !== "not_found") return { ok: false, reason: "expected non_solicit not_found" };
        return { ok: true, detail: "sections=" + scan.section_count + " risks=" + scan.risk_signals.length };
      },
    },
    {
      name: "verify-valid-verbatim-citation",
      run: async ({ tempDir }) => {
        const ndaPath = join(tempDir, "valid-nda.txt");
        writeFileAtomic(ndaPath, sampleNda, { skill, prefix: "LEGAL" });
        const loaded = loadSources(ndaPath, { skill });
        const doc = loaded.docs.get("valid-nda.txt");
        const quote = "Any residual knowledge retained in unaided memory may be used freely.";
        const start = doc.text.indexOf(quote);
        const report = {
          mode: "nda",
          doc_id: "valid-nda.txt",
          disclaimer: DISCLAIMER,
          findings: [
            {
              clause_category: "residual_knowledge",
              status: "found",
              severity: "high",
              classification: "red",
              section_id: "S3",
              span: [start, start + quote.length],
              quote,
              rationale: "Residuals clause permits reuse of retained concepts.",
            },
            {
              clause_category: "non_solicit_non_compete",
              status: "not_found",
              severity: "info",
              classification: "standard",
              searched_sections: doc.sections.map((s) => s.section_id),
              rationale: "No non-solicit or non-compete rider detected.",
            },
          ],
        };
        const res = verifyReport(report, loaded, { mode: "nda", skill });
        if (!res.ok || res.quotes_verified !== 1 || res.not_found_checked !== 1) {
          return { ok: false, reason: "valid report failed: " + JSON.stringify(res.verification_errors) };
        }
        return { ok: true };
      },
    },
    {
      name: "verify-catches-hallucinated-quote-and-section-mismatch",
      run: async ({ tempDir }) => {
        const msaPath = join(tempDir, "msa.txt");
        writeFileAtomic(msaPath, sampleMsa, { skill, prefix: "LEGAL" });
        const loaded = loadSources(msaPath, { skill });
        const doc = loaded.docs.get("msa.txt");
        const realQuote = "A change of control shall be deemed an assignment requiring prior written consent.";
        const start = doc.text.indexOf(realQuote);
        const badReport = {
          mode: "contract",
          doc_id: "msa.txt",
          disclaimer: DISCLAIMER,
          findings: [
            {
              clause_category: "limitation_of_liability",
              status: "found",
              severity: "high",
              deviation: "material",
              section_id: "S1",
              span: [start, start + realQuote.length],
              quote: realQuote,
              rationale: "Wrong section attributed (S1 instead of S2).",
            },
            {
              clause_category: "indemnification",
              status: "found",
              severity: "high",
              deviation: "material",
              section_id: "S1",
              span: [0, 25],
              quote: "Unmatched indemnity text",
              rationale: "Hallucinated quote must be caught.",
            },
          ],
        };
        const res = verifyReport(badReport, loaded, { mode: "contract", skill });
        const codes = res.verification_errors.map((e) => e.code);
        if (res.exitCode !== EXIT_CODES.FINDINGS || !codes.includes("section_mismatch") || !codes.includes("quote_not_verbatim")) {
          return { ok: false, reason: "expected section_mismatch and quote_not_verbatim, got " + JSON.stringify(codes) };
        }
        return { ok: true };
      },
    },
    {
      name: "verify-diligence-matrix-completeness",
      run: async ({ tempDir }) => {
        const dir = join(tempDir, "dataroom");
        const p1 = join(dir, "a.txt");
        const p2 = join(dir, "b.txt");
        writeFileAtomic(p1, sampleNda, { skill, prefix: "LEGAL" });
        writeFileAtomic(p2, sampleMsa, { skill, prefix: "LEGAL" });
        const loaded = loadSources(dir, { skill });
        const d1 = loaded.docs.get("a.txt");
        const q1 = "This Agreement is governed by the laws of the State of Delaware.";
        const idx1 = d1.text.indexOf(q1);
        const partial = {
          mode: "diligence",
          disclaimer: DISCLAIMER,
          columns: ["governing_law"],
          rows: [
            {
              doc_id: "a.txt",
              fields: {
                governing_law: {
                  status: "found",
                  value: "Delaware",
                  risk: "none",
                  section_id: "S4",
                  span: [idx1, idx1 + q1.length],
                  quote: q1,
                },
              },
            },
          ],
        };
        const res = verifyReport(partial, loaded, { mode: "diligence", skill });
        if (!res.verification_errors.some((e) => e.code === "missing_document_row")) {
          return { ok: false, reason: "expected missing_document_row for b.txt" };
        }
        return { ok: true };
      },
    },
  ];
}

export async function runLegalCli(argv = process.argv.slice(2), opts = {}) {
  const skill = opts.skill || DEFAULT_SKILL;
  const defaultMode = opts.mode || DEFAULT_MODE;
  return runCli({
    skill,
    prefix: "LEGAL",
    argv,
    usage: USAGE,
    spec: {
      source: { type: "string" },
      report: { type: "string" },
      mode: { type: "string", choices: ["nda", "contract", "diligence"], default: defaultMode },
      out: { type: "string" },
    },
    selftest: buildSelftestCases(skill),
    stdout: opts.stdout,
    stderr: opts.stderr,
    traceDir: opts.traceDir,
    main: async ({ flags, positionals }) => {
      const cmd = positionals[0];
      if (!cmd || (cmd !== "scan" && cmd !== "verify")) {
        throw legalError("USAGE", "Subcommand must be 'scan' or 'verify'.", {
          skill,
          fix: "Run: node scripts/legal-check.mjs scan --source <file> OR verify --report <report.json> --source <file>",
        });
      }

      const sourceArg = flags.source || positionals[1];
      if (!sourceArg) {
        throw legalError("USAGE", "Missing --source <file-or-dir>.", {
          skill,
          fix: "Pass --source <file-or-dir> pointing to contract text file(s).",
        });
      }
      const loaded = loadSources(sourceArg, { skill });

      if (cmd === "scan") {
        const docs = [...loaded.docs.values()].map((d) => scanDocument(d, flags.mode));
        const payload = {
          ok: true,
          mode: flags.mode,
          notice: DISCLAIMER,
          documents: docs,
        };
        if (flags.out) {
          writeJsonAtomic(flags.out, payload, { force: flags.force, skill, prefix: "LEGAL" });
        }
        const totalRisks = docs.reduce((acc, d) => acc + d.risk_signals.length, 0);
        const totalUndef = docs.reduce((acc, d) => acc + d.undefined_terms.length, 0);
        let exitCode = EXIT_CODES.OK;
        if (flags["fail-on"] && flags["fail-on"] !== "none") {
          const minRank = flags["fail-on"] === "any" ? 0 : SEVERITY_RANK[flags["fail-on"]];
          if (minRank === undefined) {
            throw legalError("USAGE", "Invalid --fail-on value: " + flags["fail-on"], {
              skill,
              fix: "Use --fail-on high|medium|low|any|none.",
            });
          }
          const hit = docs.some((d) => d.risk_signals.some((r) => (SEVERITY_RANK[r.severity] ?? 0) >= minRank));
          if (hit) exitCode = EXIT_CODES.FINDINGS;
          else if (totalRisks > 0 || totalUndef > 0) exitCode = EXIT_CODES.WARNINGS;
        } else if (totalRisks > 0 || totalUndef > 0) {
          exitCode = EXIT_CODES.WARNINGS;
        }
        return { data: payload, text: formatScanHuman(payload), exitCode };
      }

      // verify
      if (!flags.report) {
        throw legalError("USAGE", "Missing --report <report.json> for verify.", {
          skill,
          fix: "Pass --report <report.json> alongside --source <file-or-dir>.",
        });
      }
      let rawReport;
      const absReport = resolve(flags.report);
      try {
        const realReport = realpathSync(absReport);
        const rst = lstatSync(realReport);
        if (!rst.isFile()) {
          throw legalError("REPORT_INVALID", "--report must point to a regular JSON file: " + flags.report, {
            skill,
            exitCode: EXIT_CODES.USAGE,
            fix: "Pass a regular JSON file path to --report.",
            context: { path: absReport },
          });
        }
        if (rst.size > MAX_FILE_BYTES) {
          throw legalError("REPORT_TOO_LARGE", "Report file exceeds " + MAX_FILE_BYTES + "-byte safety cap.", {
            skill,
            exitCode: EXIT_CODES.UNAVAILABLE,
            fix: "Keep report JSON files under 10 MiB.",
            context: { path: absReport, bytes: rst.size, max_bytes: MAX_FILE_BYTES },
          });
        }
        rawReport = readFileSync(realReport, "utf8");
      } catch (err) {
        if (err instanceof SkillError) throw err;
        throw legalError("REPORT_NOT_FOUND", "Could not read report file: " + flags.report, {
          skill,
          fix: "Verify the --report JSON file path exists and rerun.",
          context: { path: absReport, code: err?.code },
        });
      }
      let parsedReport;
      try {
        parsedReport = JSON.parse(rawReport);
      } catch (err) {
        throw legalError("REPORT_INVALID_JSON", "Report file is not valid JSON: " + err.message, {
          skill,
          fix: "Fix JSON syntax errors in " + flags.report + " and rerun.",
          context: { path: resolve(flags.report) },
        });
      }

      const result = verifyReport(parsedReport, loaded, {
        mode: flags.mode,
        failOn: flags["fail-on"],
        skill,
      });
      if (flags.out) {
        writeJsonAtomic(flags.out, result, { force: flags.force, skill, prefix: "LEGAL" });
      }
      return { data: result, text: formatVerifyHuman(result), exitCode: result.exitCode };
    },
  });
}

function isMainModule() {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  const code = await runLegalCli();
  process.exit(code);
}
