import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderPage, tableProblems } from "../../tools/guard/table.mjs";

const REPO = join(import.meta.dir, "..", "..");
const fam = { package: "example-mail-mcp", version: "1.0.0", captured: "2026-11-30", method: "source", servers: ["mail"] };
const base = () => ({
  version: 1,
  refreshed: "2026-11-30",
  families: { mail: fam },
  tools: [{ tool: "send_message", class: "send", families: ["mail"] }],
  never: [{ tool: "save_draft", families: ["mail"], why: "a draft" }],
  proxies: [],
  notes: [],
});
const sendFixture = { class: "send", guarded: { server: "mail", tool: "send_message", arguments: { to: "reader@example.com" } }, unchanged: { server: "mail", tool: "save_draft", arguments: { to: "reader@example.com" } } };
function problems(doc, { fixtures = {}, family = { family: "mail", package: "example-mail-mcp", version: "1.0.0", captured: "2026-11-30", method: "source", tools: ["send_message", "save_draft", "list_messages"] } } = {}) {
  const files = { "guard.json": JSON.stringify(doc), "test/guard/fixtures/families/mail.json": JSON.stringify(family), "test/guard/fixtures/classes/send.json": JSON.stringify(sendFixture), ...fixtures };
  return tableProblems({ files: Object.keys(files), text: (rel) => files[rel] ?? null }).map(([, m]) => m);
}

test("the real guard.json and its fixtures pass, and the committed page is what it renders", () => {
  const files = [];
  const text = (rel) => { try { return readFileSync(join(REPO, rel), "utf8"); } catch { return null; } };
  const doc = JSON.parse(text("guard.json"));
  for (const f of Object.keys(doc.families)) files.push("test/guard/fixtures/families/" + f + ".json");
  for (const c of ["send", "spend", "delete", "publish"]) files.push("test/guard/fixtures/classes/" + c + ".json");
  expect(tableProblems({ files: ["guard.json", ...files], text })).toEqual([]);
  const page = renderPage(doc);
  expect(page).toContain("Claude Code");
  expect(page).toContain("Codex 0.172.0");
  expect(text("docs/guarded-tools.md")).toBe(page);
});

test("a clean table has no problems", () => {
  expect(problems(base())).toEqual([]);
});

test("a tool missing from its family's captured list is refused: no name guessing", () => {
  const doc = base();
  doc.tools.push({ tool: "send_now", class: "send", families: ["mail"] });
  expect(problems(doc).join(" ")).toContain("send_now is not in the captured tool list of mail");
});

test("a never name in tools, a duplicate, an unknown class and an unknown family are each refused", () => {
  const doc = base();
  doc.tools.push({ tool: "save_draft", class: "send", families: ["mail"] }, { tool: "list_messages", class: "read", families: ["nope"] });
  const all = problems(doc).join(" | ");
  expect(all).toContain("save_draft is listed twice");
  expect(all).toContain('class "read"');
  expect(all).toContain("names family nope");
});

test("a family whose captured list is at another version, or missing, is refused", () => {
  expect(problems(base(), { family: { family: "mail", package: "example-mail-mcp", version: "0.9.0", captured: "2026-11-01", method: "source", tools: ["send_message"] } }).join(" ")).toContain("capture it again");
  const doc = base();
  doc.families.other = fam;
  expect(problems(doc).join(" ")).toContain("family other has no captured tool list");
});

test("a class with guarded tools needs its fixture, and a fixture's addresses must be made up", () => {
  const doc = base();
  doc.tools.push({ tool: "list_messages", class: "delete", families: ["mail"] });
  expect(problems(doc).join(" ")).toContain("class delete has guarded tools and no fixture");
  const real = { ...sendFixture, guarded: { ...sendFixture.guarded, arguments: { to: ["someone", "realmail.co"].join("@") } } };
  expect(problems(base(), { fixtures: { "test/guard/fixtures/classes/send.json": JSON.stringify(real) } }).join(" ")).toContain("is not a made-up one");
  const unguarded = { ...sendFixture, unchanged: { server: "mail", tool: "send_message" } };
  expect(problems(base(), { fixtures: { "test/guard/fixtures/classes/send.json": JSON.stringify(unguarded) } }).join(" ")).toContain("the unchanged call needs a tool");
});
