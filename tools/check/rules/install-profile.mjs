import { finding, lineOf } from "../lib.mjs";

export const id = "install-profile";
export const description = "no raw install_profile === or !== comparisons outside lib/install/profile.mjs";

const TARGET = /^(?:lib\/install|lib\/follow)\/.*\.m?js$/;
const ALLOWED = new Set(["lib/install/profile.mjs"]);
const RAW_COMPARE_RE = /\binstall_profile\s*(?:===|==|!==|!=)\s*['"`][^'"`]+['"`]|['"`](?:standalone|gbrain|remote)['"`]\s*(?:===|==|!==|!=)\s*[A-Za-z0-9_?.]*\binstall_profile\b/g;
const EXPR_KEYWORDS = new Set(["return", "throw", "typeof", "void", "await", "yield", "case", "in", "of", "new", "delete", "else"]);
const REGEX_PREV = new Set(["(", ",", "=", ":", "[", "!", "&", "|", "?", "{", "}", ";", "+", "-", "*", "%", "^", "~", "<", ">"]);

function canStartRegex(out) {
  let j = out.length - 1;
  while (j >= 0 && /\s/.test(out[j])) j--;
  if (j < 0) return true;
  if (REGEX_PREV.has(out[j])) return true;
  let k = j;
  while (k >= 0 && /[A-Za-z0-9_$]/.test(out[k])) k--;
  const word = out.slice(k + 1, j + 1).join("");
  return EXPR_KEYWORDS.has(word);
}

function stripComments(text) {
  const out = [];
  const tplBraces = [];
  let i = 0;
  const n = text.length;
  const pushMasked = (ch) => out.push(ch === "\n" || ch === "\r" ? ch : " ");

  const scanTemplate = () => {
    while (i < n) {
      const ch = text[i];
      if (ch === "\\") {
        out.push(ch);
        i++;
        if (i < n) { out.push(text[i]); i++; }
        continue;
      }
      if (ch === "`") { out.push("`"); i++; return; }
      if (ch === "$" && text[i + 1] === "{") {
        out.push("$", "{");
        i += 2;
        tplBraces.push(0);
        return;
      }
      out.push(ch);
      i++;
    }
  };

  while (i < n) {
    const ch = text[i];
    const next = text[i + 1];
    if (ch === "/" && next === "/") {
      while (i < n && text[i] !== "\n") { out.push(" "); i++; }
      continue;
    }
    if (ch === "/" && next === "*") {
      out.push(" ", " ");
      i += 2;
      while (i < n && !(text[i] === "*" && text[i + 1] === "/")) {
        pushMasked(text[i]);
        i++;
      }
      if (i < n) { out.push(" ", " "); i += 2; }
      continue;
    }
    if (ch === "'" || ch === '"') {
      const q = ch;
      out.push(q);
      i++;
      while (i < n && text[i] !== q) {
        if (text[i] === "\\" && i + 1 < n) {
          out.push(text[i], text[i + 1]);
          i += 2;
        } else {
          out.push(text[i]);
          i++;
        }
      }
      if (i < n) { out.push(text[i]); i++; }
      continue;
    }
    if (ch === "`") {
      out.push("`");
      i++;
      scanTemplate();
      continue;
    }
    if (ch === "/" && canStartRegex(out)) {
      out.push("/");
      i++;
      let inClass = false;
      while (i < n && text[i] !== "\n") {
        const c = text[i];
        if (c === "\\") {
          out.push(c);
          i++;
          if (i < n) { out.push(text[i]); i++; }
          continue;
        }
        if (c === "[") inClass = true;
        else if (c === "]") inClass = false;
        else if (c === "/" && !inClass) { out.push("/"); i++; break; }
        out.push(c);
        i++;
      }
      continue;
    }
    if (tplBraces.length) {
      if (ch === "{") tplBraces[tplBraces.length - 1]++;
      else if (ch === "}") {
        if (tplBraces[tplBraces.length - 1] === 0) {
          tplBraces.pop();
          out.push("}");
          i++;
          scanTemplate();
          continue;
        }
        tplBraces[tplBraces.length - 1]--;
      }
    }
    out.push(ch);
    i++;
  }
  return out.join("");
}

export function run(ctx) {
  const out = [];
  for (const rel of ctx.files) {
    if (!TARGET.test(rel) || ALLOWED.has(rel)) continue;
    const text = ctx.text(rel);
    if (!text || !text.includes("install_profile")) continue;
    const clean = stripComments(text);
    for (const m of clean.matchAll(RAW_COMPARE_RE)) {
      out.push(finding(
        id,
        rel,
        lineOf(clean, m.index),
        "raw install_profile comparison; use helpers from lib/install/profile.mjs (isStandaloneProfile, isRemoteProfile, hasLocalGbrain, usesLocalResolver, hasBrainAccess)",
      ));
    }
  }
  return out;
}
