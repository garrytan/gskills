# slide-deck errors

Errors from `scripts/deck-tool.mjs`.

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

## GSKILLS_DECK_USAGE

Exit 2. The command or an option was not understood, or an output file has the wrong ending.

**Fix:** Run `node skills/slide-deck/scripts/deck-tool.mjs` with no arguments to see the commands. `build` writes `.pptx`; `html` writes `.html`.

## GSKILLS_DECK_NOT_FOUND

Exit 2. The deck or description file does not exist.

**Fix:** Check the path. It is read relative to the folder you run the command from.

## GSKILLS_DECK_TOO_LARGE

Exit 2. The path is not a regular file, or the file is larger than 64 MiB.

**Fix:** Pass one deck file. Compress its images if it is over the limit.

## GSKILLS_DECK_UNSUPPORTED_FILE

Exit 2. `check` was given something other than a `.pptx`, `.html` or `.json` file.

**Fix:** Export the deck to `.pptx` first (Keynote and Google Slides can both do this).

## GSKILLS_DECK_SCHEMA_INVALID

Exit 2. The deck description is not valid JSON, or a field is missing or has the wrong shape. The message names the field as a JSON pointer, what was expected and an example.

**Fix:** Correct that field. `deck-tool.mjs kinds` lists every slide kind and its fields.

## GSKILLS_DECK_CONFIG_INVALID

Exit 2. The `--config` file is not a JSON object, or names a limit that does not exist.

**Fix:** Use the limit names listed under `config` in `check --json` output, such as `{"maxWords": 60}`.

## GSKILLS_DECK_ASSET_REFUSED

Exit 2. An image named by a slide was refused: it is a URL, it is outside the folder of the description, it is or passes through a symbolic link, it is larger than 10 MiB, or it is not a PNG or JPEG.

**Fix:** Copy the image next to the description and name it by a relative path, or pass `--assets-root <dir>` for the folder that holds the images.

## GSKILLS_DECK_DEST_EXISTS

Exit 2. The output file, or slide images in the output folder, already exist. Nothing was overwritten.

**Fix:** Pass `--force` to replace them, or choose another name.

## GSKILLS_DECK_DEST_IS_DIR

Exit 2. The output path is an existing folder.

**Fix:** Name a file inside it, such as `out/deck.pptx`.

## GSKILLS_DECK_BUILD_FAILED_LINT

Exit 5. The deck was laid out but not written, because at least one slide has a high-severity fault: text that does not fit its box, content off the slide, type below the floor, or text that fails contrast. The report names each slide.

**Fix:** Fix the description: cut words, split the slide, or move detail to `notes`. `--allow-findings` writes the file anyway; use it only when the user has seen the report and asked for the file as it is.

## GSKILLS_DECK_UNSAFE_PACKAGE

Exit 2. The `.pptx` deck contains forbidden external relationships, macro/VBA parts, or invalid OOXML structure and was refused before calling the office converter.

**Fix:** Embed all media locally, remove macros and external links, or rebuild the `.pptx` cleanly before rendering.

## GSKILLS_DECK_RENDER_UNAVAILABLE

Exit 4. `render` cannot make slide images on this machine. The message lists what is missing: LibreOffice for a `.pptx`, a Chromium browser for an HTML deck, `pdftoppm` for both.

**Fix:** Ask the user before installing anything. Without a render, say plainly that the slides were checked by measurement only and not looked at.

## GSKILLS_DECK_RENDER_FAILED

Exit 1. The converter or the browser ran but produced no pages.

**Fix:** Run `check` on the deck. For an HTML deck in a container, try `--no-sandbox`. Safe to retry once.

## GSKILLS_DECK_INTERNAL

Exit 1. An unexpected failure inside the tool. The message names a trace file.

**Fix:** Run the command again with `--json` and report the trace file with the deck description that caused it.
