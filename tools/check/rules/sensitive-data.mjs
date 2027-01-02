import { readFileSync } from "node:fs";
import { join } from "node:path";
import { finding, judgeLines } from "../lib.mjs";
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

// Each rule read over many lines at once: a line that matches always makes the
// whole match, so only the rules that match read the lines. An email address is looked
// for from the last character before its @, which is much quicker.
const WHOLE = new Map(RULES.map((r) => [r, new RegExp(r.id === "email" ? r.re.source.replace("{1,64}@", "@") : r.re.source, r.re.flags.replace(/[gm]/g, "") + "m")]));
const possible = (text) => RULES.filter((r) => WHOLE.get(r).test(text));

export function scanLine(line, rules = RULES) {
  const hits = [];
  for (const r of rules) {
    r.re.lastIndex = 0;
    let m;
    while ((m = r.re.exec(line))) {
      if (!r.ok(m[0], line, m.index, m[1])) { hits.push(r); break; }
    }
  }
  return hits;
}

export function run(ctx) {
  const found = new Map();
  const add = (rel, line, rules) => {
    if (!found.has(rel)) found.set(rel, new Map());
    for (const r of rules) found.get(rel).set(line + ":" + r.label, [line, r]);
  };
  const possibly = (text) => { const rules = possible(text); return rules.length ? rules : null; };
  for (const [rel, line, rules] of judgeLines(ctx, (text, may) => { const hits = scanLine(text, may); return hits.length ? hits : null; }, { possible: possibly })) add(rel, line, rules);
  for (const rel of ctx.files) {
    if (ctx.text(rel) != null) continue;
    const read = (body, secretsOnly) => {
      const rules = possible(body).filter((r) => !secretsOnly || r.id === "secret");
      if (rules.length) body.split(/\r?\n/).forEach((line, i) => add(rel, i + 1, scanLine(line, rules)));
    };
    const buf = readFileSync(join(ctx.root, rel));
    read(buf.toString("latin1"), true);
    if (buf.includes(0)) for (const enc of ["utf-16le", "utf-16be"]) read(new TextDecoder(enc).decode(buf), false);
  }
  return ctx.files.flatMap((rel) => [...found.get(rel)?.values() ?? []].map(([line, r]) => finding(id + "/" + r.id, rel, line, "line contains " + r.label + "; use a reserved example value (example.com, 555-01xx, 192.0.2.x) or read it from the environment")));
}
