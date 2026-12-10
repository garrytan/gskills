import { readFileSync } from "node:fs";
import { join } from "node:path";
import { finding } from "../lib.mjs";
import { RULES as PRIVATE } from "../../../lib/privacy-check.mjs";

export const id = "sensitive-data";
export const description = "no secrets, token or key shapes, email addresses, phone numbers, IP addresses or personal home-folder paths; examples use reserved example values";

const RULES = [
  ...PRIVATE.map((r) => (r.kind === "home-path"
    ? { ...r, id: r.kind, ok: (m, line, index, g1) => r.ok(m, line, index, g1) || (g1 === "box" && m.startsWith("/home/") && line.slice(index + m.length).startsWith("/agent-data/")) }
    : { ...r, id: r.kind })),
  { id: "ip-address", label: "an IP address", re: /(?<![\w.])(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}(?![\w.])/g, ok: (m, line, index) => /^(127\.|0\.0\.0\.0$|255\.255\.255\.255$|192\.0\.2\.|198\.51\.100\.|203\.0\.113\.)/.test(m) || /\bv(?:ersion)?\s*$/i.test(line.slice(Math.max(0, index - 9), index)) },
];

export function scanLine(line) {
  const hits = [];
  for (const r of RULES) {
    r.re.lastIndex = 0;
    let m;
    while ((m = r.re.exec(line))) {
      if (!r.ok(m[0], line, m.index, m[1])) { hits.push(r); break; }
    }
  }
  return hits;
}

export function run(ctx) {
  const out = [];
  for (const rel of ctx.files) {
    const text = ctx.text(rel);
    const raw = text == null;
    (raw ? readFileSync(join(ctx.root, rel)).toString("latin1") : text).split(/\r?\n/).forEach((line, i) => {
      for (const r of scanLine(line)) if (!raw || r.id === "secret") out.push(finding(id + "/" + r.id, rel, i + 1, "line contains " + r.label + "; use a reserved example value (example.com, 555-01xx, 192.0.2.x) or read it from the environment"));
    });
  }
  return out;
}
