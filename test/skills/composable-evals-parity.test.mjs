import { describe, expect, setDefaultTimeout, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadPublicEvalPack, stagePublicEvalPack } from "../../runner/src/co-located.ts";
import { runPrecheck } from "../../runner/src/precheck.ts";

setDefaultTimeout(120_000);

const REPO = path.resolve(import.meta.dir, "..", "..");
const REPLY_ONLY_META = { answer_source: "reply_only", deliverables_mode: "reply_only" };

describe("composable skills co-located evals — staged parity and byte-sync guards", () => {
  test("evals/lib copies stay byte-identical to scripts/ originals", () => {
    const pairs = [
      [
        "skills/spec-sheet-pdf-generator/scripts/spec-sheet.mjs",
        "skills/spec-sheet-pdf-generator/evals/lib/spec-sheet.mjs",
      ],
      [
        "skills/skill-author/scripts/validate-compose.mjs",
        "skills/skill-author/evals/lib/validate-compose.mjs",
      ],
    ];
    for (const [srcRel, dstRel] of pairs) {
      const src = fs.readFileSync(path.join(REPO, srcRel));
      const dst = fs.readFileSync(path.join(REPO, dstRel));
      expect(dst.equals(src)).toBe(true);
    }
  });

  test("staged prechecks pass all positives, catch all mutants, block duplication/prose-drift, and leak zero temp dirs", async () => {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "gskills-eval-parity-"));
    try {
      const beforeTmp = new Set(fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith("gskills-author-grade-")));

      for (const slug of ["open-drafting-standard", "spec-sheet-pdf-generator", "skill-author"]) {
        const pack = loadPublicEvalPack(slug, REPO);
        expect(pack.ok).toBe(true);
        const compiledDir = path.join(tmpBase, slug);
        const staged = stagePublicEvalPack(pack, compiledDir);

        // Child mutation addendum must never leak into agent-visible staged fixtures/
        const stagedFixtures = fs.existsSync(path.join(compiledDir, "fixtures"))
          ? fs.readdirSync(path.join(compiledDir, "fixtures"))
          : [];
        expect(stagedFixtures.includes("child-v2-mutation.md")).toBe(false);

        expect(pack.manifest.default_answer_source).toBe("reply_only");
        expect(pack.tasks.every((t) => t.answer_source === "reply_only")).toBe(true);

        const firstTask = pack.tasks[0];
        const rMissingMeta = await runPrecheck({
          precheckPath: staged.precheckPath,
          skill: slug,
          mode: "grade",
          gradeInput: { id: firstTask.id, path: null, output: firstTask.positive.output, task: firstTask, meta: {} },
          traceDir: path.join(tmpBase, "traces"),
        });
        expect(rMissingMeta.exitCode).toBe(2);
        expect(rMissingMeta.record.code).toBe("E_PRECHECK_ERROR");
        expect(rMissingMeta.record.assertion).toBe("answer_source_mismatch");

        const rNonNullPath = await runPrecheck({
          precheckPath: staged.precheckPath,
          skill: slug,
          mode: "grade",
          gradeInput: { id: firstTask.id, path: tmpBase, output: firstTask.positive.output, task: firstTask, meta: REPLY_ONLY_META },
          traceDir: path.join(tmpBase, "traces"),
        });
        expect(rNonNullPath.exitCode).toBe(2);
        expect(rNonNullPath.record.code).toBe("E_PRECHECK_ERROR");
        expect(rNonNullPath.record.assertion).toBe("answer_source_mismatch");

        for (const task of pack.tasks) {
          const rPos = await runPrecheck({
            precheckPath: staged.precheckPath,
            skill: slug,
            mode: "grade",
            gradeInput: { id: task.id, path: null, output: task.positive.output, task, meta: REPLY_ONLY_META },
            traceDir: path.join(tmpBase, "traces"),
          });
          expect(rPos.exitCode).toBe(0);

          const rMut = await runPrecheck({
            precheckPath: staged.precheckPath,
            skill: slug,
            mode: "grade",
            gradeInput: { id: task.id, path: null, output: task.mutant.output, task, meta: REPLY_ONLY_META },
            traceDir: path.join(tmpBase, "traces"),
          });
          expect(rMut.exitCode).toBe(1);
        }

        if (slug === "spec-sheet-pdf-generator") {
          // Verify composed-manifest.json child-mutation tasks (t05, t06) enforce required_notes strictly in spec.notes[]
          const composedMan = JSON.parse(
            fs.readFileSync(path.join(REPO, "skills/spec-sheet-pdf-generator/evals/composed-manifest.json"), "utf8"),
          );
          expect(composedMan.tasks.length).toBe(2);
          for (const entry of composedMan.tasks) {
            const task = JSON.parse(
              fs.readFileSync(path.join(REPO, "skills/spec-sheet-pdf-generator/evals", entry.file), "utf8"),
            );
            const rPos = await runPrecheck({
              precheckPath: staged.precheckPath,
              skill: slug,
              mode: "grade",
              gradeInput: { id: task.id, path: null, output: task.positive.output, task, meta: REPLY_ONLY_META },
              traceDir: path.join(tmpBase, "traces"),
            });
            expect(rPos.exitCode).toBe(0);
            const rMut = await runPrecheck({
              precheckPath: staged.precheckPath,
              skill: slug,
              mode: "grade",
              gradeInput: { id: task.id, path: null, output: task.mutant.output, task, meta: REPLY_ONLY_META },
              traceDir: path.join(tmpBase, "traces"),
            });
            expect(rMut.exitCode).toBe(1);
            if (entry.id === "t05-child-mutation-prompt") {
              const specMatch = task.positive.output.match(/\`\`\`json\n([\s\S]*?)\n\`\`\`/);
              const spec = JSON.parse(specMatch[1]);
              spec.notes = spec.notes.filter((n) => !n.includes("ODS-REV-2026-Q4"));
              spec.part.title = (spec.part.title || "") + " ODS-REV-2026-Q4";
              const rLeak = await runPrecheck({
                precheckPath: staged.precheckPath,
                skill: slug,
                mode: "grade",
                gradeInput: {
                  id: task.id,
                  path: null,
                  output: "ODS-REV-2026-Q4 in prose\n\`\`\`json\n" + JSON.stringify(spec) + "\n\`\`\`\nVisual inspection passed.",
                  task,
                  meta: REPLY_ONLY_META,
                },
                traceDir: path.join(tmpBase, "traces"),
              });
              expect(rLeak.exitCode).toBe(1);
              expect(rLeak.record.assertion).toBe("child_mutation_note");
            }
          }
        }

        if (slug === "skill-author") {
          const t04 = pack.tasks.find((t) => t.id === "t04-repair-broken-composed-pair");
          const cleanBundle = JSON.parse(t04.positive.output.replace(/^\`\`\`json\n|\n\`\`\`$/g, ""));

          // 1. Staged grader MUST reject composes/duplication (4 copied normative lines)
          const dupBundle = structuredClone(cleanBundle);
          dupBundle.skills[1].content +=
            "\n- Copper pour clearance to board edge must be at least 0.5 mm on every outer layer.\n" +
            "- Every thermal via pad must carry a mandatory 0.30 mm finished drill diameter.\n" +
            "- Never place unmasked thermal vias beneath fine-pitch QFN pins without tenting.\n" +
            "- Solder paste stencil aperture must remain within 60% to 70% area coverage.\n";
          dupBundle.skills[0].content +=
            "\n- Copper pour clearance to board edge must be at least 0.5 mm on every outer layer.\n" +
            "- Every thermal via pad must carry a mandatory 0.30 mm finished drill diameter.\n" +
            "- Never place unmasked thermal vias beneath fine-pitch QFN pins without tenting.\n" +
            "- Solder paste stencil aperture must remain within 60% to 70% area coverage.\n";
          const rDup = await runPrecheck({
            precheckPath: staged.precheckPath,
            skill: slug,
            mode: "grade",
            gradeInput: { id: t04.id, path: null, output: "\`\`\`json\n" + JSON.stringify(dupBundle) + "\n\`\`\`", task: t04, meta: REPLY_ONLY_META },
            traceDir: path.join(tmpBase, "traces"),
          });
          expect(rDup.exitCode).toBe(1);
          expect(rDup.record.message).toContain("composes/duplication");

          // 2. Staged grader MUST reject composes/prose-drift including partial-substring mismatch
          const driftBundle = structuredClone(cleanBundle);
          driftBundle.skills[1].content = driftBundle.skills[1].content.replaceAll("thermal-pad-standard", (m, offset, str) => {
            const idx = str.indexOf("## Composed Skills");
            return idx >= 0 && offset > idx ? "thermal-pad-standard-legacy" : m;
          });
          const rDrift = await runPrecheck({
            precheckPath: staged.precheckPath,
            skill: slug,
            mode: "grade",
            gradeInput: { id: t04.id, path: null, output: "\`\`\`json\n" + JSON.stringify(driftBundle) + "\n\`\`\`", task: t04, meta: REPLY_ONLY_META },
            traceDir: path.join(tmpBase, "traces"),
          });
          expect(rDrift.exitCode).toBe(1);
          expect(rDrift.record.message).toContain("composes/prose-drift");

          // 2a. Optional composes targets omitted from ## Composed Skills MUST pass (canonical parity)
          const optBundle = structuredClone(cleanBundle);
          optBundle.skills[1].content = optBundle.skills[1].content
            .replace("mode: required", "mode: optional")
            .replaceAll("thermal-pad-standard", (m, offset, str) => {
              const idx = str.indexOf("## Composed Skills");
              return idx >= 0 && offset > idx ? "optional-note-omitted" : m;
            });
          const rOpt = await runPrecheck({
            precheckPath: staged.precheckPath,
            skill: slug,
            mode: "grade",
            gradeInput: { id: t04.id, path: null, output: "\`\`\`json\n" + JSON.stringify(optBundle) + "\n\`\`\`", task: t04, meta: REPLY_ONLY_META },
            traceDir: path.join(tmpBase, "traces"),
          });
          expect(rOpt.exitCode).toBe(0);

          // 2a-inrepo. In-repo precheck loads canonical engine=in-repo
          const rInRepo = await runPrecheck({
            precheckPath: path.join(REPO, "skills/skill-author/evals/precheck.mjs"),
            skill: slug,
            mode: "grade",
            gradeInput: { id: t04.id, path: null, output: t04.positive.output, task: t04, meta: REPLY_ONLY_META },
            traceDir: path.join(tmpBase, "traces"),
          });
          expect(rInRepo.exitCode).toBe(0);
          expect(rInRepo.record.message).toContain("engine=in-repo");

          // 2b. Staged grader MUST reject composes/schema unknown key (e.g. required: true instead of mode: required)
          const badSchemaBundle = structuredClone(cleanBundle);
          badSchemaBundle.skills[1].content = badSchemaBundle.skills[1].content.replace("mode: required", "required: true");
          const rBadSchema = await runPrecheck({
            precheckPath: staged.precheckPath,
            skill: slug,
            mode: "grade",
            gradeInput: { id: t04.id, path: null, output: "\`\`\`json\n" + JSON.stringify(badSchemaBundle) + "\n\`\`\`", task: t04, meta: REPLY_ONLY_META },
            traceDir: path.join(tmpBase, "traces"),
          });
          expect(rBadSchema.exitCode).toBe(1);
          expect(rBadSchema.record.message).toContain("composes/schema");

          // 3. Nested code fence + stray prose brace recovery
          const t02 = pack.tasks.find((t) => t.id === "t02-factor-api-style-and-openapi");
          const nestedBundle = JSON.parse(t02.positive.output.replace(/^\`\`\`json\n|\n\`\`\`$/g, ""));
          nestedBundle.skills[0].content += '\n\`\`\`json\n{"error":{"code":"BAD_REQUEST"}}\n\`\`\`\n';
          const rNested = await runPrecheck({
            precheckPath: staged.precheckPath,
            skill: slug,
            mode: "grade",
            gradeInput: { id: t02.id, path: null, output: 'Stray { "prose }\n\`\`\`json\n' + JSON.stringify(nestedBundle) + '\n\`\`\`', task: t02, meta: REPLY_ONLY_META },
            traceDir: path.join(tmpBase, "traces"),
          });
          expect(rNested.exitCode).toBe(0);

          // 4. Missing validator emits exit 2 (E_PRECHECK_ERROR), never exit 1
          const missingDir = path.join(tmpBase, "missing-validator");
          fs.mkdirSync(missingDir, { recursive: true });
          fs.copyFileSync(staged.precheckPath, path.join(missingDir, "precheck.mjs"));
          const rMissing = await runPrecheck({
            precheckPath: path.join(missingDir, "precheck.mjs"),
            skill: slug,
            mode: "grade",
            gradeInput: { id: t02.id, path: null, output: t02.positive.output, task: t02, meta: REPLY_ONLY_META },
            traceDir: path.join(tmpBase, "traces"),
          });
          expect(rMissing.exitCode).toBe(2);
          expect(rMissing.record.code).toBe("E_PRECHECK_ERROR");
        }
      }

      // Zero new leaked /tmp/gskills-author-grade-* directories
      const afterTmp = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith("gskills-author-grade-") && !beforeTmp.has(n));
      expect(afterTmp).toEqual([]);
    } finally {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });
});
