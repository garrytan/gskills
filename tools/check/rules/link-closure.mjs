import { existsSync } from "node:fs";
import { join, dirname, normalize, sep } from "node:path";
import { advise, finding } from "../lib.mjs";

export const id = "link-closure";
export const description = "every relative link in a Markdown file points at a file or folder that exists in the tree (a missing relative target outside skills/ is reported without blocking)";

function stripCode(text) {
  return text.replace(/^(\x60{3,}|~{3,})[^\n]*\n[\s\S]*?^\1[^\n]*$/gm, (m) => m.replace(/[^\n]/g, " ")).replace(/\x60[^\x60\n]*\x60/g, (m) => " ".repeat(m.length));
}

export function run(ctx) {
  const out = [];
  for (const rel of ctx.files.filter((f) => /\.mdx?$/i.test(f))) {
    const raw = ctx.text(rel);
    if (raw == null) continue;
    const lines = stripCode(raw).split("\n");
    lines.forEach((line, i) => {
      const targets = [...line.matchAll(/!?\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g)].map((m) => m[1]);
      const ref = /^\s{0,3}\[[^\]]+\]:\s*<?(\S+?)>?(\s|$)/.exec(line);
      if (ref) targets.push(ref[1]);
      for (const t of targets) {
        if (/^[a-z][a-z0-9+.-]*:/i.test(t) || t.startsWith("#") || t.startsWith("//")) continue;
        let p = t.split("#")[0].split("?")[0];
        if (!p) continue;
        try { p = decodeURI(p); } catch {}
        const target = p.startsWith("/") ? normalize(p.slice(1)) : normalize(join(dirname(rel), p));
        const t2 = target.split(sep).join("/");
        if (t2.startsWith("..")) { out.push(finding(id, rel, i + 1, "link leaves the repository: " + t)); continue; }
        if (existsSync(join(ctx.root, t2))) continue;
        const f = finding(id, rel, i + 1, "link target does not exist: " + t);
        if (rel.startsWith("skills/") || p.startsWith("/")) out.push(f);
        else advise(ctx, f);
      }
    });
  }
  return out;
}
