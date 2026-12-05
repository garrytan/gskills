// Preloaded into a run.mjs child by one test: the VERDICT append fails, as if
// the disk filled after the verdict was staged, so the test can see that the
// staged verdict is taken back and no decision counts.
import fs from 'node:fs';
import { plugin } from 'bun';

plugin({
  name: 'verdict-fails',
  setup(build) {
    build.onLoad({ filter: /tools\/custody\/log\.mjs$/ }, ({ path }) => {
      const src = fs.readFileSync(path, 'utf8').replace('export function append(', 'function appendLine(');
      const wrap = "\nexport function append(root, entry, ...rest) {\n  if (entry.kind === 'VERDICT') throw Object.assign(new Error('no space left'), { code: 'ENOSPC' });\n  return appendLine(root, entry, ...rest);\n}\n";
      return { loader: 'js', contents: src + wrap };
    });
  },
});
