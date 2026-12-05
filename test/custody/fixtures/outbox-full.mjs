// Preloaded into an author.mjs child by one test: writing a file in the outbox
// fails, as if that disk were full, after the SEAL line is written.
import fs from 'node:fs';

const full = (file) => typeof file === 'string' && file.includes('/outbox/');
const { openSync, writeFileSync } = fs;
const noSpace = () => Object.assign(new Error('no space left'), { code: 'ENOSPC' });
fs.openSync = (file, ...rest) => (full(file) ? (() => { throw noSpace(); })() : openSync(file, ...rest));
fs.writeFileSync = (file, ...rest) => (full(file) ? (() => { throw noSpace(); })() : writeFileSync(file, ...rest));
