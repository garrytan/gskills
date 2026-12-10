# ui-craft errors

Errors from `scripts/ui-audit.mjs`.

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

## GSKILLS_UI_USAGE

Exit 2. The command or an option was not understood.

**Fix:** Run `node skills/ui-craft/scripts/ui-audit.mjs` with no arguments to see the commands.

## GSKILLS_UI_PATH_NOT_FOUND

Exit 2. A file or folder you named does not exist.

**Fix:** Check the path. It is read relative to the folder you run the command from.

## GSKILLS_UI_UNSUPPORTED_FILE

Exit 2. A file you named is not a stylesheet, an HTML page or a component source file.

**Fix:** Pass `.css`, `.scss`, `.less`, `.html`, `.jsx`, `.tsx`, `.vue` or `.svelte` files, or a folder that holds them.

## GSKILLS_UI_CONFIG_INVALID

Exit 2. The `--config` file cannot be read, is not valid JSON, or names a threshold or rule that does not exist.

**Fix:** Threshold names are listed under `effective_config` in `audit --json` output; `ui-audit.mjs rules` lists rule ids.

## GSKILLS_UI_NO_SOURCES

Exit 4. The folders you named hold no stylesheet, HTML or component source, so nothing was audited. This is not a pass.

**Fix:** Point the audit at the folder that holds the styles. Build output and dependency folders are skipped on purpose.

## GSKILLS_UI_DEST_EXISTS

Exit 2. The `--out` report file already exists. Nothing was overwritten.

**Fix:** Pass `--force` to replace it, or choose another name.

## GSKILLS_UI_DEST_IS_DIR

Exit 2. The `--out` path is an existing folder.

**Fix:** Name a file inside it, such as `out/ui-audit.md`.

## GSKILLS_UI_INTERNAL

Exit 1. An unexpected failure inside the tool. The message names a trace file.

**Fix:** Run the command again with `--json` and report the trace file with the source file that caused it.
