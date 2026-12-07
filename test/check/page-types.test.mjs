import { describe, expect, test } from "bun:test";
import { run, skill } from "./_import.mjs";
import { CANONICAL_PAGE_TYPES, ENGINE_ONLY_PAGE_TYPES } from "../../tools/check/rules/page-types.mjs";

const mdSkill = (name, body, extraFm = "") => skill(name, extraFm) + "\n" + body + "\n";

describe("page-types rule", () => {
  test("accepts all 20 canonical gbrain-base-v2 user-authored page types", () => {
    expect(CANONICAL_PAGE_TYPES.size).toBe(20);
    expect(ENGINE_ONLY_PAGE_TYPES.size).toBe(8);
    const files = {};
    for (const t of CANONICAL_PAGE_TYPES) {
      const att = t === "meeting" ? 'attendees:\n  - "[[people/alice-example]]"\n' : "";
      files["skills/ok-" + t + "/SKILL.md"] = mdSkill("ok-" + t, [
        "```markdown",
        "---",
        "title: Example",
        "type: " + t,
        att.trimEnd(),
        "---",
        "```",
      ].filter(Boolean).join("\n"));
    }
    expect(run(files, "page-types")).toEqual([]);
  });

  test("rejects ad-hoc page types in fenced YAML frontmatter and inline backticks", () => {
    const f = run({
      "skills/bad-fence/SKILL.md": mdSkill("bad-fence", [
        "```markdown",
        "---",
        "title: Notes",
        "type: research",
        "---",
        "```",
      ].join("\n")),
      "skills/bad-yaml/SKILL.md": mdSkill("bad-yaml", [
        "```yaml",
        "---",
        "type: plan",
        "---",
        "```",
      ].join("\n")),
      "skills/bad-inline/SKILL.md": mdSkill("bad-inline", "Save with `type: book-synthesis` and `type:\n  compendium` in frontmatter."),
      "skills/bad-alt/SKILL.md": mdSkill("bad-alt", "Use `type: project | memo` on saved pages."),
    }, "page-types");

    const msgs = f.map((x) => x.path + ":" + x.line + " " + x.message);
    expect(msgs.some((m) => m.includes("skills/bad-fence/SKILL.md") && m.includes('non-canonical type "research"'))).toBe(true);
    expect(msgs.some((m) => m.includes("skills/bad-yaml/SKILL.md") && m.includes('non-canonical type "plan"'))).toBe(true);
    expect(msgs.some((m) => m.includes("skills/bad-inline/SKILL.md") && m.includes('non-canonical type "book-synthesis"'))).toBe(true);
    expect(msgs.some((m) => m.includes("skills/bad-inline/SKILL.md") && m.includes('non-canonical type "compendium"'))).toBe(true);
    expect(msgs.some((m) => m.includes("skills/bad-alt/SKILL.md") && m.includes('non-canonical type "memo"'))).toBe(true);
    expect(f.length).toBe(5);
  });

  test("rejects all 8 engine-only page types", () => {
    const files = {};
    for (const t of ENGINE_ONLY_PAGE_TYPES) {
      files["skills/eng-" + t.replace(/_/g, "-") + "/SKILL.md"] = mdSkill("eng-" + t.replace(/_/g, "-"), "Write `type: " + t + "` to the brain.");
    }
    const f = run(files, "page-types");
    expect(f.length).toBe(8);
    for (const t of ENGINE_ONLY_PAGE_TYPES) {
      expect(f.some((x) => x.message.includes('engine-only type "' + t + '"'))).toBe(true);
    }
  });

  test("skips SKILL.md frontmatter examples, JSON/bash blocks, nested YAML keys, and placeholders", () => {
    const f = run({
      "skills/skip-examples/SKILL.md": mdSkill("skip-examples", [
        "```yaml",
        "---",
        "name: example-skill",
        "description: A sample SKILL.md frontmatter block.",
        "type: custom-skill-kind",
        "---",
        "```",
        "",
        "```json",
        '{ "type": "rectangle", "id": "box-1" }',
        "```",
        "",
        "```bash",
        'gbrain graph-query alice-example --type founded',
        "```",
        "",
        "```yaml",
        "schema: event-v1",
        "type: webhook_delivery",
        "```",
        "",
        "```markdown",
        "---",
        "title: Voice capture",
        "type: concept",
        "subtype: original",
        "sources:",
        "  voice-note:",
        "    type: voice_note",
        "---",
        "```",
        "",
        "```yaml",
        "---",
        "type: <type>",
        "---",
        "```",
      ].join("\n")),
    }, "page-types");
    expect(f).toEqual([]);
  });

  test("skips byte-identical upstream GBrain skills locked in coverage/gbrain-skills.json, while checking maintained_in: gskills", () => {
    const cov = JSON.stringify({
      schema_version: 1,
      skills: {
        "upstream-copy": { disposition: "move", reason: "byte-identical copy" },
        "local-maintained": { disposition: "move", maintained_in: "gskills", reason: "maintained in gskills" },
      },
    });
    const f = run({
      "coverage/gbrain-skills.json": cov,
      "skills/upstream-copy/SKILL.md": mdSkill("upstream-copy", "Save with `type: research`."),
      "skills/local-maintained/SKILL.md": mdSkill("local-maintained", "Save with `type: book-synthesis`."),
    }, "page-types");
    expect(f.length).toBe(1);
    expect(f[0].path).toBe("skills/local-maintained/SKILL.md");
    expect(f[0].message).toContain('"book-synthesis"');
  });

  test("enforces structured attendees wikilinks and clean body lines in meeting skills", () => {
    const good = run({
      "skills/good-meeting/SKILL.md": mdSkill("good-meeting", [
        "```markdown",
        "---",
        "type: meeting",
        "subtype: transcript",
        "attendees:",
        '  - "[[people/alice-example]]"',
        '  - "[[people/bob-example]]"',
        "---",
        "",
        "## Attendees",
        "- [[people/alice-example]]",
        "- [[people/bob-example]]",
        "```",
      ].join("\n"), "writes_to:\n  - meetings/\n"),
      "skills/good-inline/SKILL.md": mdSkill("good-inline", [
        "```markdown",
        "---",
        "type: meeting",
        'attendees: ["[[people/alice-example]]", "[[people/bob-example]]"]',
        "---",
        "",
        "**Attendees:** [[people/alice-example]], [[people/bob-example]]",
        "```",
      ].join("\n")),
    }, "page-types");
    expect(good).toEqual([]);

    const bad = run({
      "skills/no-attendees-key/SKILL.md": mdSkill("no-attendees-key", "Save meeting notes with `type: meeting`.", "writes_to:\n  - meetings/\n"),
      "skills/plain-names-fm/SKILL.md": mdSkill("plain-names-fm", [
        "```markdown",
        "---",
        "type: meeting",
        "attendees:",
        "  - Alice Example",
        "---",
        "```",
      ].join("\n")),
      "skills/bare-slug-fm/SKILL.md": mdSkill("bare-slug-fm", [
        "```markdown",
        "---",
        "type: meeting",
        "attendees: [people/alice-example]",
        "---",
        "```",
      ].join("\n")),
      "skills/dirty-bullet/SKILL.md": mdSkill("dirty-bullet", [
        "```markdown",
        "---",
        "type: meeting",
        "attendees:",
        '  - "[[people/alice-example]]"',
        "---",
        "",
        "## Attendees",
        "- [[people/alice-example]] (VP Engineering)",
        "```",
      ].join("\n")),
      "skills/dirty-inline/SKILL.md": mdSkill("dirty-inline", [
        "```markdown",
        "---",
        "type: meeting",
        "attendees:",
        '  - "[[people/alice-example]]"',
        "---",
        "",
        "**Attendees:** [[people/alice-example]] — Host",
        "```",
      ].join("\n")),
    }, "page-types");

    const byPath = new Map();
    for (const x of bad) byPath.set(x.path, (byPath.get(x.path) ?? []).concat(x.message));
    expect(byPath.get("skills/no-attendees-key/SKILL.md")?.some((m) => m.includes("structured attendees:"))).toBe(true);
    expect(byPath.get("skills/plain-names-fm/SKILL.md")?.some((m) => m.includes("bare [[people/<slug>]] wikilinks"))).toBe(true);
    expect(byPath.get("skills/bare-slug-fm/SKILL.md")?.some((m) => m.includes("bare [[people/<slug>]] wikilinks"))).toBe(true);
    expect(byPath.get("skills/dirty-bullet/SKILL.md")?.some((m) => m.includes("trailing text or roles"))).toBe(true);
    expect(byPath.get("skills/dirty-inline/SKILL.md")?.some((m) => m.includes("trailing text or roles"))).toBe(true);
  });

  test("validates YAML attendees sequence shape, unquoted wikilinks, yaml fences without ---, unclosed frontmatter, and bold prose", () => {
    const ok = run({
      "skills/unindented-seq/SKILL.md": mdSkill("unindented-seq", [
        "```markdown",
        "---",
        "type: meeting",
        "attendees:",
        '- "[[people/alice-example]]"',
        "---",
        "```",
      ].join("\n")),
    }, "page-types");
    expect(ok).toEqual([]);

    const bad = run({
      "skills/scalar-att/SKILL.md": mdSkill("scalar-att", [
        "```markdown",
        "---",
        "type: meeting",
        'attendees: "[[people/alice-example]]"',
        "---",
        "```",
      ].join("\n")),
      "skills/unquoted-wiki/SKILL.md": mdSkill("unquoted-wiki", [
        "```markdown",
        "---",
        "type: meeting",
        "attendees:",
        "  - [[people/alice-example]]",
        "---",
        "```",
      ].join("\n")),
      "skills/yaml-no-delims/SKILL.md": mdSkill("yaml-no-delims", [
        "```yaml",
        "title: Bad example",
        "type: idea",
        "```",
      ].join("\n")),
      "skills/unclosed-fm/SKILL.md": "---\nname: unclosed-fm\n\nSave with `type: idea`.\n",
      "skills/prose-bold-only/SKILL.md": mdSkill("prose-bold-only", "Save `type: meeting` with **Attendees:** [[people/alice-example]]."),
    }, "page-types");

    const byPath = new Map();
    for (const x of bad) byPath.set(x.path, (byPath.get(x.path) ?? []).concat(x.message));
    expect(byPath.get("skills/scalar-att/SKILL.md")?.some((m) => m.includes("not a scalar"))).toBe(true);
    expect(byPath.get("skills/unquoted-wiki/SKILL.md")?.some((m) => m.includes("quoted YAML strings"))).toBe(true);
    expect(byPath.get("skills/yaml-no-delims/SKILL.md")?.some((m) => m.includes("non-canonical type"))).toBe(true);
    expect(byPath.get("skills/unclosed-fm/SKILL.md")?.some((m) => m.includes("non-canonical type"))).toBe(true);
    expect(byPath.get("skills/prose-bold-only/SKILL.md")?.some((m) => m.includes("structured attendees:"))).toBe(true);

    // Indented fenced templates under numbered lists are dedented and validated.
    const indentedBad = run({
      "skills/indented-fence/SKILL.md": mdSkill("indented-fence", [
        "1. Save the output page:",
        "",
        "   ```markdown",
        "   ---",
        "   title: Nested bad template",
        "   type: idea",
        "   ---",
        "   ```",
      ].join("\n")),
    }, "page-types");
    expect(indentedBad.some((f) => f.path === "skills/indented-fence/SKILL.md" && f.message.includes("non-canonical type"))).toBe(true);

    // Explicit prohibitions (never type: meeting) are not treated as meeting creators.
    const negatedOk = run({
      "skills/prep-only/SKILL.md": mdSkill("prep-only", "Save prep briefs with `type: analysis`, never `type: meeting`."),
    }, "page-types");
    expect(negatedOk).toEqual([]);
  });
});
