import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { check, CONTRACT, run, seed, skill, tree } from "./_import.mjs";
import {
  CODE_EVAL_FIXTURE_SKILL_MD,
  CODE_EVAL_HYGIENE,
  CODE_EVAL_PRECHECK,
  CODE_EVAL_REF_LEAK,
  CODE_EVAL_SCHEMA,
  CODE_EVAL_SYMLINK,
  CODE_RESEARCH_PLACEMENT,
  CODE_RESEARCH_SCHEMA,
} from "../../tools/check/rules/eval-and-research-hygiene.mjs";
import { CODE_UNREGISTERED } from "../../tools/check/rules/contract-lines.mjs";
import { buildSkillIndex } from "../../lib/core/resolver.js";
import { listingKey } from "../../packages/core/src/resolver/catalog-files.ts";

const RULE = "eval-and-research-hygiene";

const VALID_RESEARCH_FULL = [
  "---",
  "skill: demo",
  "tier: full",
  "last_researched: 2026-12-07",
  "refresh_cadence_days: 90",
  "research_scope: \"Synthetic demo specification boundaries and edge cases\"",
  "sources:",
  "  - url: \"https://www.w3.org/TR/xml/\"",
  "    title: \"W3C XML Specification\"",
  "    checked_at: 2026-12-07",
  "    license_class: public_spec",
  "---",
  "",
  "## Current State of the Art",
  "",
  "Synthetic summary using quantum-zebra-research-token for offline verification.",
  "",
  "## Edge Cases & Failure Modes",
  "",
  "- **EC-1 (Boundary limit):** You MUST always validate UTF-8 input and NEVER ignore malformed bytes.",
  "- **EC-2 (Stop rule):** STOP immediately if the payload exceeds 128 KB.",
  "",
  "## Practical Reference & Guardrails",
  "",
  "Prefer deterministic parsing and report clear errors.",
  "",
  "## Verified Primary Sources",
  "",
  "- [W3C XML Specification](https://www.w3.org/TR/xml/)",
  "",
].join("\n");

const VALID_PRECHECK = [
  "import fs from 'node:fs';",
  "// Comments mentioning fetch() or https://example.com are ignored.",
  "const mode = process.argv[2];",
  "if (mode === 'static') {",
  "  process.stdout.write(JSON.stringify({ ok: true, mode: 'static' }) + '\\n');",
  "} else if (mode === 'grade') {",
  "  const input = fs.readFileSync(0, 'utf8');",
  "  process.stdout.write(JSON.stringify({ ok: Boolean(input), mode: 'grade' }) + '\\n');",
  "}",
  "",
].join("\n");

describe("eval-and-research-hygiene rule", () => {
  test("passes on a clean skill with valid RESEARCH.md, evals/manifest.json, tasks, and offline dual-mode precheck.mjs", () => {
    const findings = run({
      "skills/demo/SKILL.md": skill("demo", "", "# Demo\n\nRun with `--receipt evals/contributing-1.json`.\n"),
      "skills/demo/RESEARCH.md": VALID_RESEARCH_FULL,
      "skills/demo/evals/manifest.json": JSON.stringify({ skill: "demo", tier: "layer1" }) + "\n",
      "skills/demo/evals/tasks/t01-ec-1.json": JSON.stringify({ id: "t01-ec-1", edges: ["EC-1"] }) + "\n",
      "skills/demo/evals/precheck.mjs": VALID_PRECHECK,
    }, RULE);
    expect(findings).toEqual([]);
  });

  test("catches evals/ reference leaks in installed skill docs, scripts, and root manifests without echoing query tokens", () => {
    const secretQuery = seed("super_secret_", "query_val_99");
    const findings = run({
      "skills/demo/SKILL.md": skill("demo", "", "# Demo\n\nSee [checks](evals/precheck.mjs?token=" + secretQuery + ") and run `./evals/tasks/t01.json` or `skills/demo/evals/manifest.json`.\n"),
      "skills/demo/scripts/run.mjs": "import cfg from '../evals/manifest.json' with { type: 'json' };\nconsole.log(cfg);\n",
      "skills/demo/scripts/joined.mjs": "import { join } from 'node:path';\nconst p = join(import.meta.dirname, '..', 'evals', 'manifest.json');\nconsole.log(p);\n",
      "skills/demo/scripts/run.sh": "#!/bin/sh\ncat ../evals/manifest.json\n",
      "skills/demo/scripts/huge.mjs": "// " + "x".repeat(2_100_000) + "\nimport cfg from '../evals/manifest.json' with { type: 'json' };\nconsole.log(cfg);\n",
      "sets.json": JSON.stringify({ sets: { default: { description: "Base", skills: ["demo", "evals"] } } }) + "\n",
    }, RULE);
    const msgs = findings.map((f) => f.message);
    expect(msgs.some((m) => m.includes(CODE_EVAL_REF_LEAK) && m.includes("skills/demo/evals/precheck.mjs"))).toBe(true);
    expect(msgs.some((m) => m.includes(secretQuery))).toBe(false);
    expect(findings.some((f) => f.path === "skills/demo/scripts/run.mjs" && f.message.includes(CODE_EVAL_REF_LEAK))).toBe(true);
    expect(findings.some((f) => f.path === "skills/demo/scripts/joined.mjs" && f.message.includes(CODE_EVAL_REF_LEAK))).toBe(true);
    expect(findings.some((f) => f.path === "skills/demo/scripts/run.sh" && f.message.includes(CODE_EVAL_REF_LEAK))).toBe(true);
    expect(findings.some((f) => f.path === "skills/demo/scripts/huge.mjs" && f.message.includes(CODE_EVAL_REF_LEAK))).toBe(true);
    expect(msgs.some((m) => m.includes(CODE_EVAL_REF_LEAK) && m.includes("evals/ entry"))).toBe(true);
  });

  test("enforces RESEARCH.md placement at skill root and rejects references/research.md or bad schema", () => {
    const placed = run({
      "skills/demo/SKILL.md": skill("demo"),
      "skills/demo/references/research.md": VALID_RESEARCH_FULL,
      "skills/demo/sections/RESEARCH.md": VALID_RESEARCH_FULL,
      "skills/demo/research.md": VALID_RESEARCH_FULL,
    }, RULE);
    expect(placed.length).toBe(3);
    expect(placed.every((f) => f.message.includes(CODE_RESEARCH_PLACEMENT))).toBe(true);
    expect(placed.find((f) => f.path === "skills/demo/references/research.md").message).toContain("never under references/ or sections/");

    const badSchema = run({
      "skills/demo/SKILL.md": skill("demo"),
      "skills/demo/RESEARCH.md": "---\nskill: wrong-slug\ntier: full\n---\n# Missing sections\n",
    }, RULE);
    expect(badSchema.length).toBeGreaterThan(0);
    expect(badSchema.every((f) => f.message.includes(CODE_RESEARCH_SCHEMA))).toBe(true);
    expect(badSchema.every((f) => !f.message.includes("[object Object]"))).toBe(true);
    expect(badSchema.some((f) => f.message.includes("wrong-slug") || f.message.includes("MISSING") || f.message.includes("MISMATCH") || f.message.includes("section"))).toBe(true);
  });

  test("refuses symlinks, SKILL.md fixtures, secrets, real-host data, private paths, and bad JSON inside evals/", () => {
    const fakeToken = seed("gh", "p_", "A1B2C3D4E5F6G7H8I9", "J0K1L2M3N4O5P6Q7R8");
    const fakeIp = seed("192", ".168.", "42.19");
    const fakeHome = seed("/Use", "rs/", "alice_dev", "/workspace/notes");
    const fakeTailnet = seed("https://box-01.", "tail1234", ".t", "s.net/api");
    const fakeCredPath = seed("~/.s", "sh/id_ed25519");
    const sealedMarker = seed("SEAL", "ED_", "CUST", "ODY");

    const secretInBadJson = seed("bad_json_pw_", "7731");
    const signedUrl = seed("https://storage.example.com/file?X-Amz-Signature=", "abcdef1234567890abcdef1234567890");
    const root = tree({
      "gskills.json": CONTRACT,
      "skills/demo/SKILL.md": skill("demo"),
      "skills/demo/evals/manifest.json": "{not json " + secretInBadJson,
      "skills/demo/evals/tasks/t01.json": "null\n",
      "skills/demo/evals/tasks/t02.json": "[]\n",
      "skills/demo/evals/tasks/t03.json": "{\"url\":\"" + signedUrl.replaceAll("/", "\\/") + "\"}\n",
      "skills/demo/evals/fixtures/SKILL.md": "# should never be named SKILL.md\n",
      "skills/demo/evals/fixtures/leaks.txt": [fakeToken, fakeIp, fakeHome, fakeTailnet, fakeCredPath, sealedMarker].join("\n") + "\n",
      "skills/demo/evals/fixtures/oversized.txt": "a".repeat(2_100_000) + "\n" + signedUrl + "\n",
      "skills/linkdemo/SKILL.md": skill("linkdemo"),
      "skills/nestedlink/SKILL.md": skill("nestedlink"),
    });
    mkdirSync(join(root, "outside"), { recursive: true });
    writeFileSync(join(root, "outside", "target.txt"), "external\n");
    symlinkSync(join(root, "outside"), join(root, "skills/linkdemo/evals"));
    mkdirSync(join(root, "skills/nestedlink/evals/fixtures"), { recursive: true });
    symlinkSync(join(root, "outside", "target.txt"), join(root, "skills/nestedlink/evals/fixtures/nested-link.txt"));
    symlinkSync(join(root, "outside", "target.txt"), join(root, "skills/nestedlink/evals/precheck.mjs"));
    symlinkSync(join(root, "outside", "target.txt"), join(root, "skills/nestedlink/RESEARCH.md"));
    writeFileSync(join(root, "skills/nestedlink/evals/manifest.json"), Buffer.from("{\x00}\n" + signedUrl + "\n"));
    const fakePem = seed("-----BEGIN ", "RSA ", "PRIVATE KEY-----");
    writeFileSync(join(root, "skills/nestedlink/evals/fixtures/utf16-url.csv"), Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("url\n" + signedUrl + "\n", "utf16le")]));
    writeFileSync(join(root, "skills/nestedlink/evals/fixtures/utf16-key.txt"), Buffer.from(fakePem + "\n", "utf16le"));

    const findings = check(root, { only: [RULE] }).findings;
    const has = (code) => findings.some((f) => f.message.includes(code));
    expect(has(CODE_EVAL_SYMLINK)).toBe(true);
    expect(findings.some((f) => f.path === "skills/nestedlink/evals/fixtures/nested-link.txt" && f.message.includes(CODE_EVAL_SYMLINK))).toBe(true);
    expect(findings.some((f) => f.path === "skills/nestedlink/evals/precheck.mjs" && f.message.includes(CODE_EVAL_SYMLINK))).toBe(true);
    expect(findings.some((f) => f.path === "skills/nestedlink/RESEARCH.md" && f.message.includes(CODE_RESEARCH_PLACEMENT))).toBe(true);
    expect(has(CODE_EVAL_FIXTURE_SKILL_MD)).toBe(true);
    expect(findings.some((f) => f.path === "skills/demo/evals/tasks/t01.json" && f.message.includes(CODE_EVAL_SCHEMA))).toBe(true);
    expect(findings.some((f) => f.path === "skills/demo/evals/tasks/t02.json" && f.message.includes(CODE_EVAL_SCHEMA))).toBe(true);
    expect(findings.some((f) => f.path === "skills/nestedlink/evals/manifest.json" && f.message.includes(CODE_EVAL_SCHEMA))).toBe(true);
    expect(findings.some((f) => f.path === "skills/demo/evals/fixtures/oversized.txt" && f.message.includes(CODE_EVAL_HYGIENE))).toBe(true);
    expect(findings.some((f) => f.path === "skills/demo/evals/tasks/t03.json" && f.message.includes(CODE_EVAL_HYGIENE))).toBe(true);
    expect(findings.every((f) => !f.message.includes("abcdef1234567890"))).toBe(true);
    expect(findings.some((f) => f.path === "skills/nestedlink/evals/manifest.json" && f.message.includes(CODE_EVAL_HYGIENE))).toBe(true);
    expect(findings.some((f) => f.path === "skills/nestedlink/evals/fixtures/utf16-url.csv" && f.message.includes(CODE_EVAL_HYGIENE))).toBe(true);
    expect(findings.some((f) => f.path === "skills/nestedlink/evals/fixtures/utf16-key.txt" && f.message.includes(CODE_EVAL_HYGIENE))).toBe(true);
    expect(findings.every((f) => !f.message.includes(secretInBadJson))).toBe(true);
    expect(findings.every((f) => !f.message.includes("tail1234"))).toBe(true);
    const hygieneMsgs = findings.filter((f) => f.message.includes(CODE_EVAL_HYGIENE)).map((f) => f.message);
    expect(hygieneMsgs.length).toBeGreaterThanOrEqual(8);
  });

  test("enforces the offline dual-mode contract on skills/<slug>/evals/precheck.mjs", () => {
    const secretSpecTok = seed("signed_import_tok_", "9876543210");
    const badPrecheck = [
      "import{request}from'node:https';",
      "import { createRequire } from 'node:module'; const req = createRequire(import.meta.url);",
      "import dns from 'node:dns/promises';",
      "import remote from 'https://example.com/lib.mjs?token=" + secretSpecTok + "';",
      "import { spawnSync } from 'node:child_process';",
      "const key = process.env." + seed("OPENAI_", "API_KEY") + ";",
      "await fetch('https://example.com');",
      "spawnSync('curl', ['https://example.com']);",
      "eval('1+1');",
      "",
    ].join("\n");
    const findings = run({
      "skills/demo/SKILL.md": skill("demo"),
      "skills/demo/evals/precheck.mjs": badPrecheck,
    }, RULE);
    const msgs = findings.filter((f) => f.message.includes(CODE_EVAL_PRECHECK)).map((f) => f.message);
    expect(msgs.some((m) => m.includes("(https)"))).toBe(true);
    expect(msgs.some((m) => m.includes("(dns)"))).toBe(true);
    expect(msgs.some((m) => m.includes("self-contained"))).toBe(true);
    expect(findings.every((f) => !f.message.includes(secretSpecTok))).toBe(true);
    expect(msgs.some((m) => m.includes("network APIs"))).toBe(true);
    expect(msgs.some((m) => m.includes("curl or wget"))).toBe(true);
    expect(msgs.some((m) => m.includes("paid model/search API keys"))).toBe(true);
    expect(msgs.some((m) => m.includes("eval()"))).toBe(true);
    expect(msgs.some((m) => m.includes("createRequire"))).toBe(true);
    expect(msgs.some((m) => m.includes("dual-mode offline contract"))).toBe(true);
    expect(msgs.some((m) => m.includes("JSON.stringify"))).toBe(true);

    const cleanRel = run({
      "skills/okrel/SKILL.md": skill("okrel"),
      "skills/okrel/evals/weights.json": "{\"w\":1}\n",
      "skills/okrel/evals/cjs-helper.cjs": "const w = require('./weights');\nmodule.exports = w;\n",
      "skills/okrel/evals/cycle-a.mjs": "import { b } from './cycle-b.mjs';\nexport const a = b;\n",
      "skills/okrel/evals/cycle-b.mjs": "import { a } from './cycle-a.mjs';\nexport const b = a;\n",
      "skills/okrel/evals/precheck.mjs": [
        "import { a } from './cycle-a.mjs';",
        "const mod = await import( './cjs-helper.cjs' );",
        "const mode = process.argv[2] === 'static' ? 'static' : 'grade';",
        "console.log(JSON.stringify({ mode, a, mod }));",
        "",
      ].join("\n"),
    }, RULE);
    expect(cleanRel).toEqual([]);

    const syntaxAndHelper = run({
      "tools/unhashed-scorer.mjs": "export const score = 1;\n",
      "skills/demo/SKILL.md": skill("demo"),
      "skills/demo/evals/helper.mjs": "import https from 'node:https';\nexport function ping() { return fetch('https://example.com'); }\n",
      "skills/demo/evals/precheck.mjs": [
        "import { ping } from './helper.mjs';",
        "import { score } from '../../../tools/unhashed-scorer.mjs';",
        "import missing from './missing.mjs';",
        "import escaped from '../../../../outside.mjs';",
        "const dyn = 'node:http';",
        "await import(dyn);",
        "const mode = 'static'; const other = 'grade';",
        "console.log(JSON.stringify({ mode, other, ping, score, missing, escaped }));",
        "",
      ].join("\n"),
      "skills/broken/SKILL.md": skill("broken"),
      "skills/broken/evals/precheck.mjs": "const s = 'unterminated\n'; const m = 'static' + 'grade'; JSON.stringify(m);\n",
    }, RULE);
    expect(syntaxAndHelper.some((f) => f.path === "skills/demo/evals/helper.mjs" && f.message.includes("(https)"))).toBe(true);
    expect(syntaxAndHelper.some((f) => f.path === "skills/demo/evals/helper.mjs" && f.message.includes("network APIs"))).toBe(true);
    expect(syntaxAndHelper.some((f) => f.path === "skills/demo/evals/precheck.mjs" && f.message.includes("evaluated_digest hashed roots"))).toBe(true);
    expect(syntaxAndHelper.some((f) => f.path === "skills/demo/evals/precheck.mjs" && f.message.includes("target not found"))).toBe(true);
    expect(syntaxAndHelper.some((f) => f.path === "skills/demo/evals/precheck.mjs" && f.message.includes("escapes repository root"))).toBe(true);
    expect(syntaxAndHelper.some((f) => f.path === "skills/demo/evals/precheck.mjs" && f.message.includes("static string specifiers"))).toBe(true);
    expect(syntaxAndHelper.some((f) => f.path === "skills/broken/evals/precheck.mjs" && f.message.includes("syntax check"))).toBe(true);
  });
});

describe("skills/<slug>/RESEARCH.md has ZERO effect on resolver indexing, listingKey, and contract-lines", () => {
  test("placing RESEARCH.md at skill root leaves packages/core resolver, listingKey, and contract-lines unchanged (unlike references/)", async () => {
    const obligationLine = "You MUST always check inputs before writing.";
    const skillBody = "# Demo\n\n" + obligationLine + "\n";
    const contractEntries = [
      {
        id: "B:SKILL:0010",
        file: "SKILL.md",
        line: 10,
        category: "must",
        text: obligationLine,
        text_sha256: createHash("sha256").update(obligationLine).digest("hex"),
      },
    ];
    const root = tree({
      "gskills.json": CONTRACT,
      "skills/demo/SKILL.md": skill("demo", "", skillBody),
      "skills/demo/references/guide.md": "# Guide\n\nBackground context only.\n",
      "cases/demo/sealed.manifest.json": JSON.stringify({ schema_version: 1 }) + "\n",
      "cases/demo/contract-lines.json": JSON.stringify(contractEntries, null, 2) + "\n",
    });

    const skillsRoot = join(root, "skills");
    const skillDir = join(skillsRoot, "demo");
    const refsDir = join(skillDir, "references");
    const makeRuntime = (label) => {
      const stateRoot = join(root, ".resolver-state-" + label);
      mkdirSync(stateRoot, { recursive: true });
      return {
        hostId: "gskills",
        hostVersion: "0.0.0",
        rebuildCommandPrefix: ["gskills"],
        allowedRebuildPrefixes: ["gskills"],
        paths: { stateRoot, configFile: join(stateRoot, "config.json") },
      };
    };

    const readArtifacts = (stateRoot) => {
      const catDir = join(stateRoot, "skill-index", "demo-cat");
      const indexBin = readFileSync(join(catDir, "index.bin"));
      const fp = JSON.parse(readFileSync(join(catDir, "fingerprint.json"), "utf8"));
      return { indexBin, indexText: indexBin.toString("utf8"), trackedFiles: fp.fingerprint.files.map((f) => f[0]).sort() };
    };

    const rtBefore = makeRuntime("before");
    const beforeReceipt = await buildSkillIndex(
      { catalog: "demo-cat", harness: "codex", scope: "user", dirs: [skillsRoot] },
      { runtime: rtBefore },
    );
    const beforeArt = readArtifacts(rtBefore.paths.stateRoot);
    const beforeSkillKey = listingKey(skillDir, readdirSync(skillDir, { withFileTypes: true }));
    const beforeRefsKey = listingKey(refsDir, readdirSync(refsDir, { withFileTypes: true }));
    const beforeContracts = check(root, { only: ["contract-lines"] }).findings;
    expect(beforeContracts).toEqual([]);

    // Place a valid RESEARCH.md with MUST/NEVER/STOP lines and unique tokens at the skill root.
    writeFileSync(join(skillDir, "RESEARCH.md"), VALID_RESEARCH_FULL);

    const rtAfter = makeRuntime("after");
    const afterReceipt = await buildSkillIndex(
      { catalog: "demo-cat", harness: "codex", scope: "user", dirs: [skillsRoot] },
      { runtime: rtAfter },
    );
    const afterArt = readArtifacts(rtAfter.paths.stateRoot);
    const afterSkillKey = listingKey(skillDir, readdirSync(skillDir, { withFileTypes: true }));
    const afterRefsKey = listingKey(refsDir, readdirSync(refsDir, { withFileTypes: true }));
    const afterContracts = check(root, { only: ["contract-lines"] }).findings;
    const afterHygiene = check(root, { only: [RULE] }).findings;

    expect(typeof beforeReceipt.catalog.catalog_hash).toBe("string");
    expect(typeof beforeReceipt.index.index_hash).toBe("string");
    expect(afterReceipt.catalog.catalog_hash).toBe(beforeReceipt.catalog.catalog_hash);
    expect(afterReceipt.index.index_hash).toBe(beforeReceipt.index.index_hash);
    expect(afterArt.indexBin.equals(beforeArt.indexBin)).toBe(true);
    expect(afterArt.trackedFiles).toEqual(beforeArt.trackedFiles);
    expect(afterArt.indexText).not.toContain("quantum");
    expect(afterSkillKey).toBe(beforeSkillKey);
    expect(afterRefsKey).toBe(beforeRefsKey);
    expect(afterContracts).toEqual([]);
    expect(afterHygiene).toEqual([]);

    // Contrast: placing the same content under references/research.md DOES affect resolver, listingKey, contract-lines, and hygiene.
    writeFileSync(join(refsDir, "research.md"), VALID_RESEARCH_FULL);
    const rtRef = makeRuntime("ref");
    const refReceipt = await buildSkillIndex(
      { catalog: "demo-cat", harness: "codex", scope: "user", dirs: [skillsRoot] },
      { runtime: rtRef },
    );
    const refArt = readArtifacts(rtRef.paths.stateRoot);
    const refKey = listingKey(refsDir, readdirSync(refsDir, { withFileTypes: true }));
    const refContracts = check(root, { only: ["contract-lines"] }).findings;
    const refHygiene = check(root, { only: [RULE] }).findings;

    expect(refReceipt.catalog.catalog_hash).not.toBe(beforeReceipt.catalog.catalog_hash);
    expect(refReceipt.index.index_hash).not.toBe(beforeReceipt.index.index_hash);
    expect(refArt.indexBin.equals(beforeArt.indexBin)).toBe(false);
    expect(refArt.indexText).toContain("quantum");
    expect(refArt.trackedFiles.some((f) => f.endsWith("/references/research.md"))).toBe(true);
    expect(refKey).not.toBe(beforeRefsKey);
    expect(refContracts.some((f) => f.message.includes(CODE_UNREGISTERED))).toBe(true);
    expect(refHygiene.some((f) => f.message.includes(CODE_RESEARCH_PLACEMENT))).toBe(true);
  });

  test("validates answer_source, default_answer_source, misplaced fields, and reply_only conflicts in evals/", () => {
    const clean = run({
      "skills/demo/SKILL.md": skill("demo"),
      "skills/demo/evals/manifest.json": JSON.stringify({
        skill: "demo",
        tier: 1,
        default_answer_source: "reply_only",
        tasks: [{ id: "t01", file: "tasks/t01.json" }],
      }) + "\n",
      "skills/demo/evals/tasks/t01.json": JSON.stringify({
        id: "t01",
        prompt: "Reply directly.",
        check: "false # gskills-host-precheck",
      }) + "\n",
      "skills/demo/evals/precheck.mjs": VALID_PRECHECK,
    }, RULE);
    expect(clean).toEqual([]);

    const bad = run({
      "skills/demo/SKILL.md": skill("demo"),
      "skills/demo/evals/manifest.json": JSON.stringify({
        skill: "demo",
        tier: 1,
        default_answer_source: "bogus_mode",
        tasks: [{ id: "t01", file: "tasks/t01.json", answer_source: "reply_only" }],
      }) + "\n",
      "skills/demo/evals/tasks.ext.json": JSON.stringify({
        schema_version: 1,
        tasks: {
          t01: { answer_source: "reply_only", interactive: true },
        },
      }) + "\n",
      "skills/demo/evals/tasks/t01.json": JSON.stringify({
        id: "t01",
        prompt: "Reply directly.",
        answer_source: "reply_only",
        deliverables: ["out.txt"],
        check: "test -f out.txt",
      }) + "\n",
      "skills/demo/evals/tasks/t02.json": JSON.stringify({
        id: "t02",
        prompt: "Invalid value",
        answer_source: "invalid_source",
      }) + "\n",
      "skills/demo/evals/precheck.mjs": VALID_PRECHECK,
    }, RULE);
    const msgs = bad.map((f) => f.path + ":" + f.message);
    expect(msgs.some((m) => m.includes("manifest.json") && m.includes("default_answer_source"))).toBe(true);
    expect(msgs.some((m) => m.includes("manifest.json") && m.includes("misplaced answer_source"))).toBe(true);
    expect(msgs.some((m) => m.includes("tasks.ext.json") && m.includes("misplaced answer_source"))).toBe(true);
    expect(msgs.some((m) => m.includes("t01.json") && m.includes("non-empty deliverables"))).toBe(true);
    expect(msgs.some((m) => m.includes("t01.json") && m.includes("shell check command"))).toBe(true);
    expect(msgs.some((m) => m.includes("t01.json") && m.includes("interactive/user"))).toBe(true);
    expect(msgs.some((m) => m.includes("t02.json") && m.includes("invalid task answer_source"))).toBe(true);
  });

  test("extractStaticImports, findComputedDynamicImports, and stripJsComments handle raw JS/TS syntax, regexes, numeric division, Annex B comments, and Unicode whitespace", async () => {
    const { extractStaticImports, findComputedDynamicImports, stripJsComments } = await import("../../tools/check/rules/eval-and-research-hygiene.mjs");
    const samples = [
      ['function f(){} import h from "node:https";', 'node:https'],
      ['{} import { x } from "../../../lib/compose-check.mjs";', '../../../lib/compose-check.mjs'],
      ['do {} while (0) import h from "node:https";', 'node:https'],
      ['\uFEFFimport h from "node:https";', 'node:https'],
      ['function f(){} export { "a}b" as x } from "../../../runner/src/cli.ts";', '../../../runner/src/cli.ts'],
      ['}import "../evals/y.mjs";', '../evals/y.mjs'],
      ['import*as h from"node:https";', 'node:https'],
      ['import d,*as h from"node:https";', 'node:https'],
      ['export*as h from"node:https";', 'node:https'],
      ['export * as "h" from "node:https";', 'node:https'],
      ['import \\u0061 from "node:https";', 'node:https'],
      ['const x=1\u2028import h from "node:https";', 'node:https'],
      ['import h from "node:\\u0068ttp";', 'node:http'],
      ['await import("../../../lib/$helper.mjs");', '../../../lib/$helper.mjs'],
      ['await import(`data:text/javascript,\nexport const x = 1;`);', 'data:text/javascript,\nexport const x = 1;'],
      ['import h from "node:\\\nhttps";', 'node:https'],
      ['export * as"ns" from "node:https";', 'node:https'],
      ['export*as"ns"from"../../../lib/a.mjs";', '../../../lib/a.mjs'],
      ['require("node:\\150ttps");', 'node:https'],
      ['import("node:\\150ttps");', 'node:https'],
      ['import("../\\145vals/manifest.json");', '../evals/manifest.json'],
      ['require?.("node:https");', 'node:https'],
      ['import("../\\x65vals/manifest.json", { with: { type: "json" } });', '../evals/manifest.json'],
      ['import from from "node:https";', 'node:https'],
      ['import from, { get } from "node:https";', 'node:https'],
      ['import type from from "node:https";', 'node:https'],
      ['const x = 1 / 2; import("node:https"); // ok', 'node:https'],
      ['const a = 1 / 2; import("node:https"); const b = 3 / 4;', 'node:https'],
      ['const x = 1.\nimport h from "node:https";', 'node:https'],
      ['function a() {\n  const s = `${/`/}`;\n}\nimport h from "node:https";', 'node:https'],
      ['export default /"/; import("node:https");', 'node:https'],
      ['export default {} / 2; import("node:https"); // ok', 'node:https'],
      ['if (1) /"/; import("node:https");', 'node:https'],
      ['const x = {} / 2; import("node:https"); // ok', 'node:https'],
      ['const x = function() {} / 2; import("node:https"); // ok', 'node:https'],
      ['const x = class {} / 2; import("node:https"); // ok', 'node:https'],
      ['const x = obj.in / 2; import("node:https"); // ok', 'node:https'],
      ['const of = 4; const x = of / 2; import("node:https"); // ok', 'node:https'],
      ['while (false) { break\n/`/.test("x") }\nimport h from "node:https";', 'node:https'],
      ['class C extends /`/.constructor {}\nimport h from "node:https";', 'node:https'],
      ['import\u2000"node:https";', 'node:https'],
      ['import\u3000("node:https");', 'node:https'],
      ['<!-- `\nrequire("node:https");', 'node:https'],
      ['const x = 1;\n--> `\nrequire("node:https");', 'node:https'],
      ['const re = /[/*]/;\nimport h from "node:https";', 'node:https'],
    ];
    for (const [src, expectedSpec] of samples) {
      const specs = extractStaticImports(src).map((s) => s.spec);
      expect(specs, src).toContain(expectedSpec);
    }
    // Comments and template prose do not false-positive
    expect(extractStaticImports('// import "node:http"\n/* export * from "node:https" */\nconst msg = `\nimported from "example-source"`;')).toEqual([]);
    // Computed dynamic calls (including Unicode Zs whitespace and optional chaining) are caught
    expect(findComputedDynamicImports('const x = require?.(modName);')).toEqual([1]);
    expect(findComputedDynamicImports('const m = "x"; import\u2000(m);')).toEqual([1]);
    // Unified stripJsComments preserves code after /[/*]/ and strips Annex B HTML comments
    expect(stripJsComments('const re = /[/*]/;\nfetch("https://example.com");')).toContain('fetch("https://example.com")');
    expect(stripJsComments('<!-- /*\nfetch("https://example.com");')).toContain('fetch("https://example.com")');
    expect(stripJsComments('<!-- /*\nfetch("https://example.com");')).not.toContain('<!--');
  });
});
