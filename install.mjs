#!/bin/sh
':' //; GSKILLS_BUN=bun; command -v bun >/dev/null 2>&1 || { GSKILLS_BUN="${HOME:-}/.bun/bin/bun"; GSKILLS_BUN_NOTE=; case "${BUN_INSTALL:-}" in '') ;; /*) GSKILLS_BUN="$BUN_INSTALL/bin/bun" ;; *) GSKILLS_BUN_NOTE=' BUN_INSTALL must be a full path, so the one you set was ignored.'; case "${OSTYPE:-}:$BUN_INSTALL" in msys*:[A-Za-z]:[/\\]*|cygwin*:[A-Za-z]:[/\\]*) GSKILLS_BUN="$BUN_INSTALL/bin/bun"; GSKILLS_BUN_NOTE= ;; esac ;; esac; }; command -v "$GSKILLS_BUN" >/dev/null 2>&1 || { printf '%s\n' 'gskills: error GSKILLS_BUN_MISSING' '  What failed:   Bun is not installed. The gskills installer runs on Bun.'"$GSKILLS_BUN_NOTE" '  Fix:           curl -fsSL https://bun.sh/install | bash   (then open a new terminal)' '  Recovery:      Nothing was changed. Run the fix, then run the installer again.' '  Changes made:  none. Safe to retry unchanged: up to 3 times.' '  Docs:          https://github.com/garrytan/gskills/blob/main/lib/install/ERRORS.md#gskills_bun_missing' >&2; exit 1; }; GSKILLS_BUN_CONFIG=/dev/null; GSKILLS_BUN_MORE='--tsconfig-override=/dev/null --env-file=/dev/null'; case "${OSTYPE:-}" in msys*|cygwin*) if command -v cygpath >/dev/null 2>&1; then GSKILLS_BUN_CONFIG=NUL; fi; GSKILLS_BUN_MORE='--tsconfig-override=C:\NUL --env-file=C:\NUL' ;; esac; exec "$GSKILLS_BUN" --no-env-file --config="${GSKILLS_BUN_CONFIG:-/dev/null}" $GSKILLS_BUN_MORE "$0" "$@"
// The line above lets "sh install.mjs" check for Bun before anything runs. Under
// "node install.mjs" it is only a comment, so install() makes the same check.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fromGbrain } from './lib/install/from-gbrain.mjs';
import { install } from './lib/install/main.mjs';
import { ignoreClosedPipe } from './lib/install/util.mjs';

ignoreClosedPipe();
const argv = process.argv.slice(2);
const start = argv.some((a) => a.split('=')[0] === '--from-gbrain') ? fromGbrain : install;
process.exitCode = await start(argv, { srcDir: path.dirname(fileURLToPath(import.meta.url)) });
