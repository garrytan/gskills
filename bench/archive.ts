#!/usr/bin/env bun
/**
 * Archived benchmark results are never edited or deleted, only added (bench/PREREG.md, Amendment 250). bench/recount.ts compares
 * totals, so a row swapped for another with the same totals would pass it; this check compares the files themselves.
 *
 *   bun bench/archive.ts --base <commit>
 *
 * Exit 0: every file under bench/results/ at the base is unchanged. 1: a file changed or was deleted, or the base can't be read.
 */
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';

const REPO = resolve(import.meta.dir, '..');

/** Files under bench/results/ that the working tree changed or deleted since it left the base. */
export function changedArchives(base: string, repo = REPO): string[] {
  const git = (...args: string[]) => {
    const r = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    if (r.status !== 0) throw new Error('cannot compare with ' + base + ': ' + r.stderr.trim());
    return r.stdout;
  };
  const from = git('merge-base', '--end-of-options', base, 'HEAD').trim();
  const fields = git('diff', '--no-renames', '--name-status', '-z', from, '--', 'bench/results').split('\0').filter(Boolean);
  const out: string[] = [];
  for (let i = 0; i < fields.length; i += 2) if (fields[i] !== 'A') out.push((fields[i] === 'D' ? 'deleted ' : 'changed ') + fields[i + 1]);
  return out;
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({ options: { base: { type: 'string' } } });
    if (!values.base) throw new Error('usage: bun bench/archive.ts --base <commit>');
    const changed = changedArchives(values.base);
    for (const c of changed) console.log('ARCHIVE_CHANGED: ' + c);
    console.log(changed.length ? 'archive: FAIL, results already published must stay as they are; add a new run instead' : 'archive: ok');
    process.exit(changed.length ? 1 : 0);
  } catch (e) {
    console.error('archive: ' + (e instanceof Error ? e.message : e));
    process.exit(1);
  }
}
