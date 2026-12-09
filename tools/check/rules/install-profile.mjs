import { finding, lineOf } from "../lib.mjs";

export const id = "install-profile";
export const description = "no raw install_profile === or !== comparisons outside lib/install/profile.mjs";

const TARGET = /^(?:lib\/install|lib\/follow)\/.*\.m?js$/;
const ALLOWED = new Set(["lib/install/profile.mjs"]);
const RAW_COMPARE_RE = /\binstall_profile\s*(?:===|==|!==|!=)\s*['"`][^'"`]+['"`]|['"`](?:standalone|gbrain|remote)['"`]\s*(?:===|==|!==|!=)\s*[A-Za-z0-9_?.]*\binstall_profile\b/g;

function stripComments(text) {
  let out = "";
  let i = 0;
  const n = text.length;
  while (i < n) {
    const ch = text[i];
    const next = text[i + 1];
    if (ch === "/" && next === "/") {
      while (i < n && text[i] !== "\n") { out += " "; i++; }
      continue;
    }
    if (ch === "/" && next === "*") {
      out += "  ";
      i += 2;
      while (i < n && !(text[i] === "*" && text[i + 1] === "/")) {
        out += text[i] === "\n" ? "\n" : " ";
        i++;
      }
      if (i < n) { out += "  "; i += 2; }
      continue;
    }
    out += ch;
    i++;
  }
  return out;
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
