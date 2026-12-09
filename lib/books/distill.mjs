#!/usr/bin/env node
import { mkdirSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { NORMALIZER_VERSION } from "../core/converters.js";
import {
  EXIT_CODES,
  SkillError,
  emitJson,
  runCli,
  writeFileAtomic,
  writeJsonAtomic,
} from "../skill-cli.mjs";
import { BookPipelineError, assertNotTrackedGitWorktree } from "./paths.mjs";

export const ACTIONABLE_TECHNICAL_KINDS = new Set([
  "principle",
  "heuristic",
  "framework",
  "failure_mode",
]);

export const MIN_ACTIONABLE_ATOMS = 5;
export const TARGET_MIN_LINES = 40;
export const TARGET_MAX_LINES = 100;
export const MAX_LINES_CEILING = 120;
export const MAX_TOKENS_CEILING = 2200;

export const ADMITTED_DISTILL_FRONTMATTER_KEYS = new Set([
  "name",
  "version",
  "description",
  "triggers",
  "mutating",
  "proactive",
  "composes",
]);

export function checkQualification(atoms) {
  const list = Array.isArray(atoms) ? atoms : [];
  const verified = list.filter((a) => a && a.book_quote_verified === true);
  const actionable = verified.filter((a) => ACTIONABLE_TECHNICAL_KINDS.has(a.technical_kind));
  const qualified = verified.length >= MIN_ACTIONABLE_ATOMS && actionable.length >= MIN_ACTIONABLE_ATOMS;
  return {
    qualified,
    atoms_verified: verified.length,
    actionable_count: actionable.length,
    min_required: MIN_ACTIONABLE_ATOMS,
    reason: qualified
      ? "meets_actionable_threshold"
      : `Need at least ${MIN_ACTIONABLE_ATOMS} verified actionable atoms (principle/heuristic/framework/failure_mode); got ${actionable.length} actionable (${verified.length} verified).`,
  };
}

export function buildDistillArtifacts({
  slug,
  title,
  description,
  triggers = [],
  atoms = [],
  digestSlug,
  originalSourceSha256,
  normalizedSha256,
  normalizerVersion = NORMALIZER_VERSION,
  composes = [],
  rules = null,
} = {}) {
  const qual = checkQualification(atoms);
  if (!qual.qualified) {
    throw new BookPipelineError("GSKILLS_BOOKS_NOT_QUALIFIED", qual.reason, {
      exitCode: EXIT_CODES.FINDINGS,
      fix: "Extract at least 5 verified actionable atoms before running Stage-4 distillation.",
      detail: qual,
    });
  }

  const actionable = atoms.filter(
    (a) => a.book_quote_verified === true && ACTIONABLE_TECHNICAL_KINDS.has(a.technical_kind),
  );

  const fmLines = [
    "---",
    "name: " + slug,
    "version: 1.0.0",
    "description: " + JSON.stringify(description || `Normative domain rules distilled from ${title || slug}.`),
    "triggers:",
    ...(triggers.length ? triggers : [`apply ${slug} rules`, `review against ${slug}`]).map(
      (t) => "  - " + JSON.stringify(t),
    ),
    "mutating: false",
    "proactive: on-request",
  ];
  if (Array.isArray(composes) && composes.length > 0) {
    fmLines.push("composes:");
    for (const c of composes) {
      fmLines.push("  - skill: " + c.skill);
      if (c.mode) fmLines.push("    mode: " + c.mode);
      if (c.role) fmLines.push("    role: " + JSON.stringify(c.role));
    }
  }
  fmLines.push("---");

  const ruleBlocks = Array.isArray(rules) && rules.length > 0
    ? rules
    : actionable.slice(0, 8).map((a, i) => ({
        num: i + 1,
        heading: a.title,
        statement: a.lesson || a.body,
        atom_slugs: [a.slug],
        conditions: a.chapter ? `Context: ${a.chapter}` : "Apply when problem parameters match stated scope.",
        caveats: Array.isArray(a.tradeoff_with) && a.tradeoff_with.length > 0
          ? `Trade-off caveat: reconcile against ${a.tradeoff_with.join(", ")} before deciding.`
          : null,
      }));

  const bodyLines = [
    `# ${title || slug}`,
    "",
    "## Composability Contract",
    "",
    "- **Standalone review mode:** Apply the numbered checklists below directly to verify design decisions and catch failure modes.",
    "- **Composed child mode:** Contribute strictly read-only normative checks (mutating: false) without invoking external shells or mutating files.",
    "- **Scope discipline:** Cite the supporting atom slug for every applied invariant and surface stated operating conditions before enforcing a threshold.",
    "",
    "## Normative Rules",
    "",
  ];

  for (const r of ruleBlocks) {
    const cites = (r.atom_slugs ?? []).join(", ");
    bodyLines.push(`### §${r.num} ${r.heading}`);
    bodyLines.push(`- **Rule:** ${String(r.statement || "").replace(/\s+/g, " ").trim()}`);
    bodyLines.push(`- **Operating conditions:** ${r.conditions || "In-envelope design checks."}`);
    if (r.caveats) bodyLines.push(`- **Caveat:** ${r.caveats}`);
    bodyLines.push(`- **Supporting atoms:** ${cites}`);
    bodyLines.push("");
  }

  bodyLines.push(
    "## Deep-Dive Provenance Trigger",
    "",
    "- **Tier 1 (Shallow, 0 extra hops):** Stay within the §1–§" + ruleBlocks.length + " rules above for routine in-envelope verification.",
    `- **Tier 2 (Medium, digest):** Escalate to digest ${digestSlug} when resolving cross-chapter trade-offs or checking whether an exception applies.`,
    "- **Tier 3 (Deep, source trace):** Escalate via `node lib/books/queue.mjs --trace <atom.json>` (or linked get_page + original_source_ref) for boundary derivations, contradictions, or why-questions.",
    "",
  );

  const skillMd = fmLines.join("\n") + "\n\n" + bodyLines.join("\n");
  const provenance = {
    schema_version: 1,
    skill_slug: slug,
    digest_slug: digestSlug,
    original_source_sha256: originalSourceSha256,
    normalized_sha256: normalizedSha256,
    normalizer_version: normalizerVersion,
    atoms_verified: qual.atoms_verified,
    actionable_count: qual.actionable_count,
    source_atoms: actionable.map((a) => ({
      slug: a.slug,
      technical_kind: a.technical_kind,
      atom_type: a.atom_type,
      visibility: a.visibility || "private",
      sensitivity: a.sensitivity ?? null,
      book_chunk_sha256: a.book_chunk_sha256,
      page_range: a.page_range ?? null,
      chapter: a.chapter ?? null,
      tradeoff_with: a.tradeoff_with ?? [],
    })),
    generated_at: new Date().toISOString(),
  };

  return {
    skill_md: skillMd,
    provenance,
    line_count: skillMd.split("\n").length,
  };
}

export function writeDistilledSkillDir(destDir, artifacts, { allowGitWorktree = false, env = process.env } = {}) {
  const dir = resolve(destDir);
  if (!allowGitWorktree) {
    assertNotTrackedGitWorktree(dir, env);
  }
  const atoms = Array.isArray(artifacts?.provenance?.source_atoms) ? artifacts.provenance.source_atoms : [];
  const allPublic =
    atoms.length > 0 &&
    atoms.every(
      (a) =>
        String(a?.visibility ?? "").trim().toLowerCase() === "public" &&
        (a?.sensitivity == null || String(a.sensitivity).trim().toLowerCase() === "public"),
    );
  const fileMode = allPublic ? 0o644 : 0o600;
  const dirMode = allPublic ? 0o755 : 0o700;
  mkdirSync(join(dir, "references"), { recursive: true, mode: dirMode });
  writeFileAtomic(join(dir, "SKILL.md"), artifacts.skill_md, { mode: fileMode, force: true });
  writeJsonAtomic(join(dir, "references", "provenance.json"), artifacts.provenance, { mode: fileMode, force: true });
  return {
    dir,
    skill_md_path: join(dir, "SKILL.md"),
    provenance_path: join(dir, "references", "provenance.json"),
    line_count: artifacts.line_count,
    mode: fileMode,
  };
}

export async function main(argv = process.argv.slice(2)) {
  return runCli({
    skill: "book-to-skills",
    argv,
    spec: {
      verify: { type: "string" },
      atoms: { type: "string" },
      "check-qualification": { type: "boolean", default: false },
      slug: { type: "string" },
      title: { type: "string" },
      "out-dir": { type: "string" },
      "normalized-sha256": { type: "string" },
      json: { type: "boolean", default: false },
    },
    usage: "node lib/books/distill.mjs (--atoms <verified.json> --check-qualification | --verify <receipt.json> --slug <name> --out-dir <dir> --normalized-sha256 <hex>) [--json]",
    main: async ({ flags }) => {
      const inputPath = flags.verify || flags.atoms;
      if (flags["check-qualification"]) {
        if (!inputPath) {
          throw new SkillError("GSKILLS_BOOKS_USAGE", "--check-qualification requires --atoms <verified.json> or --verify <receipt.json>.", {
            exitCode: EXIT_CODES.USAGE,
            fix: "Pass --atoms <verified.json> --check-qualification --json.",
          });
        }
        const doc = JSON.parse(readFileSync(resolve(inputPath), "utf8"));
        const atoms = Array.isArray(doc) ? doc : Array.isArray(doc?.atoms) ? doc.atoms : [];
        const qual = checkQualification(atoms);
        if (flags.json) emitJson(qual);
        else process.stdout.write(JSON.stringify(qual, null, 2) + "\n");
        return EXIT_CODES.OK;
      }
      if (!inputPath || !flags.slug || !flags["out-dir"]) {
        throw new SkillError("GSKILLS_BOOKS_USAGE", "--verify (or --atoms), --slug, and --out-dir are required.", {
          exitCode: EXIT_CODES.USAGE,
          fix: "Pass --verify <receipt.json> --slug <name> --out-dir <dir> and rerun.",
        });
      }
      const receipt = JSON.parse(readFileSync(resolve(inputPath), "utf8"));
      const artifacts = buildDistillArtifacts({
        slug: flags.slug,
        title: flags.title || receipt.title || flags.slug,
        atoms: receipt.atoms ?? [],
        digestSlug: receipt.digest_slug,
        originalSourceSha256: receipt.original_source_sha256,
        normalizedSha256: flags["normalized-sha256"] || receipt.normalized_sha256 || "",
        normalizerVersion: receipt.normalizer_version,
      });
      const written = writeDistilledSkillDir(flags["out-dir"], artifacts);
      if (flags.json) emitJson(written);
      else process.stdout.write(`Distilled ${flags.slug} (${written.line_count} lines) -> ${written.dir}\n`);
      return EXIT_CODES.OK;
    },
  });
}

if (
  process.argv[1] &&
  (() => {
    const a = resolve(process.argv[1]);
    const b = fileURLToPath(import.meta.url);
    if (a === b) return true;
    try { return realpathSync(a) === realpathSync(b); } catch { return false; }
  })()
) {
  const code = await main(process.argv.slice(2));
  process.exit(code);
}
