import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

test('both shell entrypoints isolate Bun on POSIX and Windows bash', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'core-entry-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, 'bin'));
  for (const name of ['bun', 'cygpath']) {
    const path = join(cwd, 'bin', name);
    writeFileSync(path, '#!/bin/sh\nprintf "%s\\n" "$@"\n');
    chmodSync(path, 0o755);
  }
  for (const path of ['bin/gskills', 'install.mjs']) for (const [os, config] of [['linux', '/dev/null'], ['msys', 'NUL'], ['cygwin', 'NUL']]) {
    const output = execFileSync('sh', [fileURLToPath(new URL('../../../' + path, import.meta.url)), '--help'], {
      cwd, timeout: 5000, encoding: 'utf8', env: { PATH: join(cwd, 'bin') + ':' + process.env.PATH, OSTYPE: os, GSKILLS_BUN_CONFIG: 'ignored' },
    });
    assert.deepEqual(output.trimEnd().split('\n').filter((a) => a.startsWith('--') && a !== '--help'), ['--no-env-file', '--config=' + config, ...(os === 'linux' ? ['--tsconfig-override=/dev/null', '--env-file=/dev/null'] : ['--tsconfig-override=C:\\NUL', '--env-file=C:\\NUL'])]);
  }
});
