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
  { id: "secret", label: "a hard-coded secret value", re: /(?<![A-Za-z0-9])(?:api[_-]?key|secret|token|password|passwd|auth)(?:["']?\s*[:=]\s*["'][A-Za-z0-9+\/_=.-]{20,}["']|=[A-Za-z0-9+\/_=.-]{20,})/gi, ok: (m, line, index) => /(x{6,}|your[_-]|example|placeholder|dummy)/i.test(m) || !/\d/.test(m) || !/[a-z]/i.test(m.replace(/^[^:=]*[:=]/, "")) || (!/["']$/.test(m) && /[(\[]/.test(line[index + m.length] ?? "")) },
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
    const hits = new Map();
    const read = (body, secretsOnly) => body.split(/\r?\n/).forEach((line, i) => {
      for (const r of scanLine(line)) if (!secretsOnly || r.id === "secret") hits.set(i + ":" + r.label, [i + 1, r]);
    });
    if (text != null) read(text, false);
    else {
      const buf = readFileSync(join(ctx.root, rel));
      read(buf.toString("latin1"), true);
      if (buf.includes(0)) for (const enc of ["utf-16le", "utf-16be"]) read(new TextDecoder(enc).decode(buf), false);
    }
    for (const [line, r] of hits.values()) out.push(finding(id + "/" + r.id, rel, line, "line contains " + r.label + "; use a reserved example value (example.com, 555-01xx, 192.0.2.x) or read it from the environment"));
  }
  return out;
}
