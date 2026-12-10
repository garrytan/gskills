# diagram-design errors

Errors from `scripts/diagram.mjs` and `scripts/svg-audit.mjs`.

Every failure prints what failed, a fix, what it left behind and whether the
same command is safe to retry. Add `--json` for the same fields as one JSON
line: `{"error": {"code", "message", "fix", "recovery", "side_effects", "retries_safe", "context", "docs"}}`.

## Exit codes

| Exit | Meaning |
| --- | --- |
| 0 | Done, and nothing to report. |
| 1 | Something went wrong while running (a file could not be read or written, a helper program failed). |
| 2 | The command, an option, the input file or the output path was wrong. Nothing was written. |
| 3 | Done, with findings below the `--fail-on` level. |
| 4 | What you asked for is not available here (a program is missing, or there was nothing to check). |
| 5 | A finding at or above the `--fail-on` level, or a build stopped by its own check. |

## GSKILLS_SVG_USAGE

Exit 2. The command or an option was not understood, or the output file does not end in `.svg` or `.html`.

**Fix:** Run the script with no arguments to see its usage.

## GSKILLS_SVG_NOT_FOUND

Exit 2. The description or figure file does not exist.

**Fix:** Check the path. It is read relative to the folder you run the command from.

## GSKILLS_SVG_TOO_LARGE

Exit 2. The path is not a regular file, or the figure is larger than the audit reads.

**Fix:** Pass one `.svg` file. A figure this large usually embeds an image; link the image out or simplify the figure.

## GSKILLS_SVG_SCHEMA_INVALID

Exit 2. The diagram description is not valid JSON, or a field is missing or has the wrong shape. The message names the field as a JSON pointer, what was expected and an example.

**Fix:** Correct that field. `diagram.mjs types` lists every type and its fields; `examples/` has one of each.

## GSKILLS_SVG_CONFIG_INVALID

Exit 2. The `--config` file is not a JSON object.

**Fix:** Pass a JSON object of thresholds, such as `{"displayWidth": 480, "minTextPx": 11}`.

## GSKILLS_SVG_DEST_EXISTS

Exit 2. The output file already exists. Nothing was overwritten.

**Fix:** Pass `--force` to replace it, or choose another name.

## GSKILLS_SVG_DEST_IS_DIR

Exit 2. The output path is an existing folder.

**Fix:** Name a file inside it, such as `out/figure.svg`.

## GSKILLS_SVG_NO_FIGURE

Exit 4. The file holds no `<svg>` element, so there was nothing to audit.

**Fix:** Pass an `.svg` file, or an HTML file with an inline `<svg>`.

## GSKILLS_SVG_BUILD_FAILED_AUDIT

Exit 5. The figure was drawn but not written, because its own audit found a high-severity fault, most often a label too long for its box.

**Fix:** Shorten the label, move the detail to `detail` or `caption`, or split the figure in two. `--allow-findings` writes the file anyway; use it only when the user has seen the report.

## GSKILLS_SVG_INTERNAL

Exit 1. An unexpected failure inside the tool. The message names a trace file.

**Fix:** Run the command again with `--json` and report the trace file with the description or figure that caused it.
