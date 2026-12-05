// Preloaded into a run.mjs child by one test: encrypting a run's outputs
// fails, as if the disk filled, so the test can see that the run's own
// refusal is still the one recorded.
import fs from 'node:fs';
import { plugin } from 'bun';

plugin({
  name: 'archive-fails',
  setup(build) {
    build.onLoad({ filter: /tools\/custody\/age\.mjs$/ }, ({ path }) => {
      const src = fs.readFileSync(path, 'utf8').replace('export function encrypt(', 'function encryptFile(');
      const wrap = "\nexport function encrypt(data, root, target, ...rest) {\n  if (String(target).endsWith('outputs.age')) throw Object.assign(new Error('no space left'), { code: 'ENOSPC' });\n  return encryptFile(data, root, target, ...rest);\n}\n";
      return { loader: 'js', contents: src + wrap };
    });
  },
});
