// Preloaded into a run.mjs child by one test: every CLOSE append fails, as if
// the disk failed after the VERDICT line, so the test can see what a failed
// CLOSE leaves behind.
import fs from 'node:fs';
import { plugin } from 'bun';

plugin({
  name: 'close-fails',
  setup(build) {
    build.onLoad({ filter: /tools\/custody\/log\.mjs$/ }, ({ path }) => {
      const src = fs.readFileSync(path, 'utf8').replace('export function append(', 'function appendLine(');
      const wrap = "\nexport function append(root, entry, ...rest) {\n  if (entry.kind === 'CLOSE') throw Object.assign(new Error('close failed'), { code: 'EIO' });\n  return appendLine(root, entry, ...rest);\n}\n";
      return { loader: 'js', contents: src + wrap };
    });
  },
});
