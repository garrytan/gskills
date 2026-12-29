// The action table (guard.json): the MCP tools gskills guard on makes ask first, each
// from a family whose captured tool list is a fixture under
// test/guard/fixtures/families. Shared by the guard check and the page it
// generates (docs/guarded-tools.md).
export const TABLE = "guard.json";
export const PAGE = "docs/guarded-tools.md";
export const FAMILIES = "test/guard/fixtures/families/";
export const CLASSES_DIR = "test/guard/fixtures/classes/";
export const CLASSES = ["send", "spend", "delete", "publish"];

const json = (text) => { try { return JSON.parse(text); } catch { return null; } };
const cell = (s) => String(s).replace(/\s+/g, " ").replace(/\|/g, "\\|").trim();
const code = (s) => "`" + cell(s) + "`";
const SYNTHETIC_ADDRESS = /@(example\.(com|org|net)|[a-z0-9-]+\.(example|invalid|test))$/i;

// Problems with guard.json and its fixtures, as [path, message] pairs.
export function tableProblems({ files, text }) {
  const out = [];
  const doc = json(text(TABLE) ?? "");
  if (!doc) return [[TABLE, TABLE + " is missing or not valid JSON"]];
  if (doc.version !== 1) out.push([TABLE, "version must be 1, found " + JSON.stringify(doc.version)]);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(doc.refreshed ?? ""))) out.push([TABLE, "refreshed must be a date (YYYY-MM-DD)"]);
  const families = doc.families ?? {};
  const captured = {};
  for (const [name, f] of Object.entries(families)) {
    const rel = FAMILIES + name + ".json";
    const fx = files.includes(rel) ? json(text(rel) ?? "") : null;
    if (!fx) { out.push([rel, "family " + name + " has no captured tool list at " + rel]); continue; }
    if (fx.version !== f.version) out.push([rel, "family " + name + " is version " + f.version + " in " + TABLE + " and " + fx.version + " in its captured list; capture it again from that release"]);
    if (!["source", "manifest", "tools-list"].includes(f.method) || f.method !== fx.method) out.push([TABLE, "family " + name + " needs method source, manifest or tools-list, the same as its captured list"]);
    if (!fx.package || !fx.captured || !Array.isArray(fx.tools) || !fx.tools.length) out.push([rel, "the captured list needs package, captured and a non-empty tools list"]);
    if (!Array.isArray(f.servers) || !f.servers.length) out.push([TABLE, "family " + name + " needs the server names it is known to run under"]);
    captured[name] = new Set(fx.tools ?? []);
  }
  for (const rel of files.filter((f) => f.startsWith(FAMILIES) && f.endsWith(".json"))) {
    if (!(rel.slice(FAMILIES.length, -5) in families)) out.push([rel, "captured list for a family " + TABLE + " does not name"]);
  }
  const seen = new Map();
  const checkEntry = (kind, e) => {
    if (typeof e?.tool !== "string" || !/^[A-Za-z0-9_.\- ]{1,128}$/.test(e.tool)) { out.push([TABLE, kind + " entry " + JSON.stringify(e?.tool) + " is not an MCP tool name"]); return; }
    if (seen.has(e.tool)) out.push([TABLE, e.tool + " is listed twice (" + seen.get(e.tool) + " and " + kind + ")"]);
    seen.set(e.tool, kind);
    if (!Array.isArray(e.families) || !e.families.length) out.push([TABLE, e.tool + " names no family"]);
    for (const fam of e.families ?? []) {
      if (!families[fam]) out.push([TABLE, e.tool + " names family " + fam + ", which " + TABLE + " does not list"]);
      else if (captured[fam] && !captured[fam].has(e.tool)) out.push([TABLE, e.tool + " is not in the captured tool list of " + fam + " (" + FAMILIES + fam + ".json); no name guessing"]);
    }
  };
  for (const e of doc.tools ?? []) {
    checkEntry("tools", e);
    if (!CLASSES.includes(e?.class)) out.push([TABLE, (e?.tool ?? "an entry") + " has class " + JSON.stringify(e?.class) + "; one of " + CLASSES.join(", ")]);
  }
  for (const e of doc.never ?? []) { checkEntry("never", e); if (!e?.why) out.push([TABLE, (e?.tool ?? "a never entry") + " needs a why"]); }
  for (const e of doc.proxies ?? []) { checkEntry("proxies", e); if (!e?.why) out.push([TABLE, (e?.tool ?? "a proxies entry") + " needs a why"]); }
  const guarded = new Map((doc.tools ?? []).map((e) => [e.tool, e.class]));
  for (const cls of CLASSES) {
    const rel = CLASSES_DIR + cls + ".json";
    const used = [...guarded.values()].includes(cls);
    const fx = files.includes(rel) ? json(text(rel) ?? "") : null;
    if (!fx) { if (used) out.push([rel, "class " + cls + " has guarded tools and no fixture at " + rel]); continue; }
    if (fx.class !== cls) out.push([rel, "class must be " + cls]);
    if (guarded.get(fx.guarded?.tool) !== cls) out.push([rel, "the guarded call's tool " + JSON.stringify(fx.guarded?.tool) + " is not a " + cls + " tool in " + TABLE]);
    if (!fx.unchanged?.tool || guarded.has(fx.unchanged.tool)) out.push([rel, "the unchanged call needs a tool " + TABLE + " does not guard"]);
    const walk = (v) => {
      if (typeof v === "string") { for (const m of v.matchAll(/[^\s<>"@]+@[^\s<>"]+/g)) if (!SYNTHETIC_ADDRESS.test(m[0])) out.push([rel, "address " + m[0] + " is not a made-up one (use example.com)"]); }
      else if (v && typeof v === "object") for (const x of Object.values(v)) walk(x);
    };
    walk(fx);
  }
  return out;
}

// docs/guarded-tools.md, generated from guard.json.
export function renderPage(doc) {
  const lines = ["# Guarded tools", "", "Generated from [guard.json](../guard.json) by " + code("node tools/guard/build.mjs") + ". Do not edit by hand.", ""];
  lines.push("gskills locks none of these tools by itself. Releases up to 1.7.0 did, and an update takes those locks out. The list is what asks first in Claude Code and in Codex 0.172.0 or newer for a person who ran `gskills guard on`; [gskills never blocks your tools](guard.md) explains both. Table version " + doc.version + ", refreshed " + doc.refreshed + ".", "");
  for (const cls of CLASSES) {
    const rows = (doc.tools ?? []).filter((t) => t.class === cls);
    if (!rows.length) continue;
    lines.push("## " + cls[0].toUpperCase() + cls.slice(1), "", "| Tool | Server family | Read from |", "| --- | --- | --- |");
    for (const t of rows) lines.push("| " + code(t.tool) + " | " + t.families.map(cell).join(", ") + " | " + t.families.map((f) => code(doc.families[f].package) + " " + cell(doc.families[f].version)).join(", ") + " |");
    lines.push("");
  }
  lines.push("## Can't lock by argument", "", "These tools send, spend or notify people only for some arguments, and a harness rule matches a tool by its name, not by its arguments. gskills leaves them unlocked and " + code("gskills guard") + " lists them.", "", "| Tool | Server family | Why |", "| --- | --- | --- |");
  for (const p of doc.proxies ?? []) lines.push("| " + code(p.tool) + " | " + p.families.map(cell).join(", ") + " | " + cell(p.why) + " |");
  lines.push("", "## Never locked", "", "Drafts, labels, changes to your own brain and developer tools keep running as they did before.", "", "| Tool | Server family | Why |", "| --- | --- | --- |");
  for (const p of doc.never ?? []) lines.push("| " + code(p.tool) + " | " + p.families.map(cell).join(", ") + " | " + cell(p.why) + " |");
  lines.push("", "## Server families", "", "| Family | Package | Version | Read on | How | Server names |", "| --- | --- | --- | --- | --- | --- |");
  for (const [name, f] of Object.entries(doc.families ?? {})) lines.push("| " + cell(name) + " | " + code(f.package) + " | " + cell(f.version) + " | " + cell(f.captured) + " | " + cell(f.method) + " | " + f.servers.map(code).join(", ") + " |");
  lines.push("", "## Notes", "");
  for (const n of doc.notes ?? []) lines.push("- " + n);
  return lines.join("\n") + "\n";
}
