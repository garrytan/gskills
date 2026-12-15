import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { readEnv } from "./env.mjs";

export const PDF_ENGINES = Object.freeze(["typst", "weasyprint", "wkhtmltopdf", "xelatex", "lualatex", "pdflatex", "tectonic"]);
const ENGINES = new Set(PDF_ENGINES);

function defaultRun(file, args, { timeoutMs }) {
  return new Promise((done) => execFile(file, args, { timeout: timeoutMs }, (err, stdout, stderr) => done({ code: err ? (err.code ?? 1) : 0, stdout, stderr, timedOut: Boolean(err?.killed) })));
}

export async function markdownToPdf(inputPath, outputPath, { title, engine, timeoutMs = 120000, env = process.env, run = defaultRun } = {}) {
  if (!existsSync(inputPath)) return { ok: false, error: "input file not found: " + inputPath };
  const pdfEngine = engine || readEnv("GSKILLS_PDF_ENGINE", { env }) || "typst";
  if (!ENGINES.has(pdfEngine)) return { ok: false, error: "unknown PDF engine " + JSON.stringify(pdfEngine) + "; use one of " + [...ENGINES].join(", ") };
  const args = [resolve(inputPath), "--from=gfm", "--standalone", "--sandbox", "--pdf-engine=" + pdfEngine, "-o", resolve(outputPath)];
  if (title) args.push("--metadata", "title=" + title);
  const r = await run("pandoc", args, { timeoutMs });
  if (r.code === "ENOENT") return { ok: false, missing: "pandoc", error: "pandoc is not installed; install pandoc and " + pdfEngine + " to make PDFs" };
  if (r.timedOut) return { ok: false, error: "pandoc did not finish within " + timeoutMs + " ms" };
  if (r.code === 0) return { ok: true, path: resolve(outputPath), engine: pdfEngine };
  const failed = { ok: false, error: "pandoc exited with code " + r.code + (r.stderr ? ": " + stderrCause(r.stderr) : "") };
  if (!FONT_FALLBACK.test(String(r.stderr ?? ""))) return failed;
  const found = String((await run("pandoc", ["--version"], { timeoutMs: 10000 })).stdout ?? "").match(/^pandoc\S*\s+(\d[\w.]*)/m)?.[1];
  return { ...failed, pandocVersion: found ?? null, needsPandoc: FIXED_PANDOC, error: failed.error + ". This typst is newer than " + (found ? "pandoc " + found : "the installed pandoc") + " understands; pandoc " + FIXED_PANDOC + " or newer works with it. Upgrade pandoc, or set GSKILLS_PDF_ENGINE to another engine." };
}

const FONT_FALLBACK = /font fallback list must not be empty/;
const FIXED_PANDOC = "3.8.3";

// The lines that say what went wrong (typst and LaTeX print "error: ..." with
// the cause, then a source excerpt and pandoc's own one-line summary), then the
// last lines, capped so a huge log can't flood the result.
function stderrCause(stderr) {
  const lines = String(stderr).split("\n").map((l) => l.trim()).filter(Boolean);
  const causes = lines.filter((l) => /^(?:error\b|! )/i.test(l));
  const kept = [...new Set([...causes.slice(0, 5), ...lines.slice(-3)])].join(" | ");
  return kept.length > 1500 ? kept.slice(0, 1497) + "..." : kept;
}
