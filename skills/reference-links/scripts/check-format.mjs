#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

const SECRET_PARAM = /^(?:(?:access|id|refresh|auth|share|session|csrf|oauth|client|api|user|app|private|public|signing|verify|reset|magic)[_-]?)?(?:token|apikey|key|secret|sig|signature|password|passwd|pwd|auth|auth[_-]?code|otp|jwt|bearer|sid|sess|session|session[_-]?id|phpsessid|jsessionid|credential|x-amz-[a-z0-9-]+|x-goog-[a-z0-9-]+|code)$/i;
const WEAK_LABEL = /^(?:link|here|source|click here|read more|this link|more info|url)$/i;
const ANY_URI_RE = /(?:[a-z][a-z0-9+.-]*:)?\/\/[^\s<>"'\x60|)]+|\bwww\.[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:\/[^\s<>"'\x60|)]*)?/gi;
const BARE_WWW_RE = /(?:^|[\s(])www\.[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:\/[^\s<>\[\]"'\x60|]*)?/i;
const REF_DEF_RE = /^\s{0,3}\[[^\]]+\]:\s*<?(?:https?:)?\/\/\S+>?/;

function hasSecretParamInRawQuery(raw) {
  const re = /(?:^|[?&#;])([^=?&#;\s]+)=/g;
  let m;
  while ((m = re.exec(raw))) {
    let key = m[1];
    try { key = decodeURIComponent(key); } catch {}
    if (SECRET_PARAM.test(key.trim())) return true;
  }
  return false;
}

export function hasCredential(raw) {
  const url = String(raw || "").replace(/[.,;:!?)]+$/, "");
  if (/(?:^|[a-z][a-z0-9+.-]*:)?\/\/[^\s/?#]*:[^\s/?#]*@/i.test(url) || /(?:^|[a-z][a-z0-9+.-]*:)?\/\/[^\s/?#]*@/i.test(url)) return true;
  const candidate = url.startsWith("//") ? "https:" + url : (/^www\./i.test(url) ? "https://" + url : url);
  try {
    const u = new URL(candidate);
    if (u.username || u.password) return true;
    return hasSecretParamInRawQuery((u.search || "") + (u.hash || ""));
  } catch {
    return hasSecretParamInRawQuery(url);
  }
}

function inspectInlineCodeAndHtml(line) {
  let hasWeakLabel = false;
  let hasBadHtmlLabel = false;
  // Mask inline backtick code spans (preserving length with spaces)
  let s = line.replace(/(`+)([^`]|`(?!\1))+?\1/g, (m) => " ".repeat(m.length));
  // Inspect HTML anchor tags <a href="...">label</a> before masking href
  s = s.replace(/<a\b[^>]*\bhref=(?:"([^"]*)"|'([^']*)')[^>]*>([\s\S]*?)<\/a>/gi, (m, _h1, _h2, inner) => {
    const label = inner.replace(/<[^>]+>/g, "").trim();
    if (!label || /^(?:(?:https?:)?\/\/|www\.)/i.test(label)) {
      hasBadHtmlLabel = true;
    } else if (WEAK_LABEL.test(label)) {
      hasWeakLabel = true;
    }
    return " ".repeat(m.length);
  });
  return { masked: s, hasWeakLabel, hasBadHtmlLabel };
}

function inspectAndMaskFormattedLinks(line) {
  let out = "";
  let i = 0;
  let hasWeakLabel = false;
  while (i < line.length) {
    // Slack labelled link: <https://...|label> or <//...|label>
    if (line[i] === "<") {
      const m = /^<((?:https?:)?\/\/[^|>\s]+)\|([^<>\n]+)>/.exec(line.slice(i));
      if (m) {
        const rawUrl = m[1];
        const label = m[2].trim();
        if (!rawUrl.endsWith("\\") && label.length > 0 && !/^(?:(?:https?:)?\/\/|www\.)/i.test(label)) {
          if (WEAK_LABEL.test(label)) hasWeakLabel = true;
          out += " ".repeat(m[0].length);
          i += m[0].length;
          continue;
        }
      }
    }
    // Markdown link [label](dest) or reference-style [label][ref] / [label][]
    if (line[i] === "[") {
      let j = i + 1;
      let bDepth = 1;
      while (j < line.length && bDepth > 0) {
        if (line[j] === "\\" && j + 1 < line.length) { j += 2; continue; }
        if (line[j] === "[") bDepth++;
        else if (line[j] === "]") bDepth--;
        if (bDepth > 0) j++;
      }
      if (bDepth === 0 && line[j] === "]") {
        const label = line.slice(i + 1, j).trim();
        if (line[j + 1] === "(") {
          let k = j + 2;
          let pDepth = 1;
          while (k < line.length && pDepth > 0) {
            if (line[k] === "\\" && k + 1 < line.length) { k += 2; continue; }
            if (line[k] === "(") pDepth++;
            else if (line[k] === ")") pDepth--;
            k++;
          }
          if (pDepth === 0 && label.length > 0) {
            const dest = line.slice(j + 2, k - 1).trim();
            if (!/^(?:(?:https?:)?\/\/|www\.)/i.test(label) && dest.length > 0 && !/^www\./i.test(dest)) {
              if (WEAK_LABEL.test(label)) hasWeakLabel = true;
              out += " ".repeat(k - i);
              i = k;
              continue;
            }
          }
        } else if (line[j + 1] === "[") {
          const closeRef = line.indexOf("]", j + 2);
          if (closeRef > j + 1 && label.length > 0) {
            if (!/^(?:(?:https?:)?\/\/|www\.)/i.test(label)) {
              if (WEAK_LABEL.test(label)) hasWeakLabel = true;
              out += " ".repeat(closeRef + 1 - i);
              i = closeRef + 1;
              continue;
            }
          }
        }
      }
    }
    out += line[i++];
  }
  return { masked: out, hasWeakLabel };
}

export function checkFormat(text) {
  const bareLines = [];
  const credentialLines = [];
  const weakLabelLines = [];
  const lines = String(text).replace(/\r\n?/g, "\n").split("\n");
  let fence = null;
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    // Always scan EVERY line (including fence header/info strings and fenced code blocks) for credentials
    const allUrls = [...line.matchAll(ANY_URI_RE)].map((m) => m[0]);
    if (allUrls.some(hasCredential)) credentialLines.push(idx + 1);
    const fenceMatch = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      if (!fence) fence = { ch: fenceMatch[1][0], len: fenceMatch[1].length };
      else if (fenceMatch[1][0] === fence.ch && fenceMatch[1].length >= fence.len && /^\s{0,3}(?:`{3,}|~{3,})\s*$/.test(line)) fence = null;
      continue;
    }
    if (fence) continue;
    if (REF_DEF_RE.test(line)) continue;
    const htmlPass = inspectInlineCodeAndHtml(line);
    const mdPass = inspectAndMaskFormattedLinks(htmlPass.masked);
    if (htmlPass.hasWeakLabel || mdPass.hasWeakLabel) weakLabelLines.push(idx + 1);
    if (htmlPass.hasBadHtmlLabel || /https?:\/\//i.test(mdPass.masked) || BARE_WWW_RE.test(mdPass.masked)) bareLines.push(idx + 1);
  }
  return {
    ok: bareLines.length === 0 && credentialLines.length === 0 && weakLabelLines.length === 0,
    bare_url_lines: bareLines,
    credential_lines: credentialLines,
    weak_label_lines: weakLabelLines,
  };
}

function main() {
  const args = process.argv.slice(2);
  if (args.length !== 1 || args[0] === "-h" || args[0] === "--help" || (args[0].startsWith("--") && args[0] !== "-")) {
    console.error("usage: check-format.mjs <draft.md | ->");
    process.exit(2);
  }
  const input = args[0] === "-" ? readFileSync(0, "utf8") : readFileSync(args[0], "utf8");
  const r = checkFormat(input);
  console.log(JSON.stringify(r, null, 2));
  if (!r.ok) process.exit(1);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(); } catch (e) { console.error(e.message); process.exit(2); }
}
