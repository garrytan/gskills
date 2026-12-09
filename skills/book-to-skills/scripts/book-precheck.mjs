#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { main } from "../../../lib/books/queue-precheck.mjs";

export { main };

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
