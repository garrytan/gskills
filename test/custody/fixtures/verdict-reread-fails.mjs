// Preloaded into a run.mjs child by one test: the VERDICT append fails, and so
// does the next read of the log, so the test can see that the first failure is
// the one reported and the staged verdict stays where export holds it back.
import fs from 'node:fs';
import { plugin } from 'bun';

plugin({
  name: 'verdict-reread-fails',
  setup(build) {
    build.onLoad({ filter: /tools\/custody\/log\.mjs$/ }, ({ path }) => {
      const src = fs.readFileSync(path, 'utf8').replace('export function append(', 'function appendLine(').replace('export function readLog(', 'function readLogOnce(');
      const wrap = [
        '',
        'let rereadFails = false;',
        'export function readLog(root) {',
        '  if (rereadFails) {',
        '    rereadFails = false;',
        "    fail('TEST_REREAD_FAILED');",
        '  }',
        '  return readLogOnce(root);',
        '}',
        'export function append(root, entry, ...rest) {',
        "  if (entry.kind === 'VERDICT') {",
        '    rereadFails = true;',
        "    fail('TEST_VERDICT_FAILED');",
        '  }',
        '  return appendLine(root, entry, ...rest);',
        '}',
        '',
      ].join('\n');
      return { loader: 'js', contents: src + wrap };
    });
  },
});
