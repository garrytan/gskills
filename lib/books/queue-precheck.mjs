#!/usr/bin/env node
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { EXIT_CODES, emitJson, runCli } from "../skill-cli.mjs";
import { resolveBookRoot, storePaths } from "./paths.mjs";
import { scanBooks } from "./queue.mjs";

export function runQueuePrecheck({ root = null, env = process.env, cwd = process.cwd(), now = () => Date.now() } = {}) {
  const failOpen = env.AW_WATCHER_FAIL_OPEN === "1" || env.AW_WATCHER_FAIL_OPEN === "true";
  const bookRoot = resolveBookRoot({ root, env, cwd });
  const paths = storePaths(bookRoot, env);

  const observationErrors = [];
  let lock = null;
  let lockActive = false;
  if (existsSync(paths.lockFile)) {
    try {
      lock = JSON.parse(readFileSync(paths.lockFile, "utf8"));
      const exp = Date.parse(lock?.expires_at ?? "");
      lockActive = Number.isFinite(exp) && now() <= exp;
    } catch (err) {
      observationErrors.push({
        source: "book-queue.lock",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  let doneBooks = {};
  if (existsSync(paths.doneFile)) {
    try {
      const parsed = JSON.parse(readFileSync(paths.doneFile, "utf8"));
      if (!parsed || typeof parsed !== "object" || typeof parsed.books !== "object") {
        throw new Error("malformed done ledger");
      }
      doneBooks = parsed.books;
    } catch (err) {
      observationErrors.push({
        source: "book-processing-done.json",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  let books = [];
  try {
    books = scanBooks(bookRoot);
  } catch (err) {
    observationErrors.push({
      source: "shelf-scan",
      message: err instanceof Error ? err.message : String(err),
    });
  }

  if (observationErrors.length > 0) {
    return {
      ok: failOpen,
      fire: false,
      should_run: false,
      on_observation_error: true,
      fail_open: failOpen,
      store_id: paths.storeId,
      observation_errors: observationErrors,
      pending_count: 0,
      locked: lockActive,
      next_book: null,
    };
  }

  const pending = books.filter((b) => !doneBooks[b.shelf_slug]);
  const shouldRun = !lockActive && pending.length > 0;
  return {
    ok: true,
    fire: shouldRun,
    should_run: shouldRun,
    on_observation_error: false,
    fail_open: failOpen,
    store_id: paths.storeId,
    pending_count: pending.length,
    locked: lockActive,
    active_lease: lockActive ? { lease_id: lock.lease_id, slug: lock.slug, expires_at: lock.expires_at } : null,
    next_book: pending[0]?.shelf_slug ?? null,
  };
}

export async function main(argv = process.argv.slice(2)) {
  return runCli({
    skill: "book-to-skills",
    argv,
    spec: {
      root: { type: "string" },
      json: { type: "boolean", default: false },
    },
    usage: "node lib/books/queue-precheck.mjs [--root <dir>] [--json]",
    main: async ({ flags }) => {
      const res = runQueuePrecheck({ root: flags.root });
      if (flags.json) emitJson(res);
      else process.stdout.write(JSON.stringify(res, null, 2) + "\n");
      if (res.on_observation_error && !res.fail_open) return EXIT_CODES.UNAVAILABLE;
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
