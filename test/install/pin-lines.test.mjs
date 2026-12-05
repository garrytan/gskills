import { expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { recordFor } from '../../lib/install/levels.mjs';
import { skillMeta, sourceSkills } from '../../lib/install/skills.mjs';
import { parseFrontmatter } from '../../lib/install/util.mjs';
import { REPO } from './helpers.mjs';

const shown = fs.readdirSync(path.join(REPO, 'skills'))
  .map((name) => ({ name, meta: skillMeta(path.join(REPO, 'skills', name)) }))
  .filter(({ meta }) => meta.proactive === 'always-on' || meta.proactive === 'session-start');

test('some skills are pinned or listed at session start', () => {
  expect(shown.some(({ meta }) => meta.proactive === 'always-on')).toBe(true);
  expect(shown.some(({ meta }) => meta.proactive === 'session-start')).toBe(true);
});

test.each(shown.map((s) => [s.name, s.meta]))('%s shows a whole, real line', (_name, meta) => {
  const line = recordFor(meta, 'x').line;
  expect(['|', '>', '|-', '>-']).not.toContain(line);
  expect(String(line ?? '').length).toBeGreaterThan(20);
  if (meta['pin-line']) expect(line).toBe(String(meta['pin-line']).trim());
});

test('pin-line wins over description', () => {
  expect(recordFor({ description: 'From the description.', 'pin-line': 'From the pin line.' }, 'x').line).toBe('From the pin line.');
});

const every = sourceSkills(REPO).map((s) => [s.name, s.meta]);

test.each(every)('%s would show a real line if a level pinned it or listed it at session start', (_name, meta) => {
  const line = recordFor(meta, 'x').line;
  expect(String(line ?? '')).not.toMatch(/^[|>][+-]?\d?[+-]?$/);
  expect(String(line ?? '').length).toBeGreaterThan(10);
});

const fm = (yaml) => parseFrontmatter('---\n' + yaml + '\n---\n\n# Body\n');

test('a literal block scalar keeps its lines', () => {
  expect(fm('description: |\n  First line.\n  Second line.\n\n  New paragraph.\nname: x')).toEqual({ description: 'First line.\nSecond line.\n\nNew paragraph.\n', name: 'x' });
});

test('a folded block scalar joins its lines, keeping blank lines and more-indented lines', () => {
  expect(fm('description: >\n  One\n  two.\n\n  Three\n    indented\n  four.\nname: x').description).toBe('One two.\nThree\n  indented\nfour.\n');
});

test('chomping and indentation indicators are read', () => {
  expect(fm('description: >-\n  a\n  b\n').description).toBe('a b');
  expect(fm('description: |+\n  a\n\n\nname: y').description).toBe('a\n\n\n');
  expect(fm('description: |2\n    a\n  b').description).toBe('  a\nb\n');
  expect(fm('description: |-  # a comment\n  a').description).toBe('a');
});

test('Windows line endings, an empty block and nested lists are handled', () => {
  expect(parseFrontmatter('---\r\ndescription: |\r\n  One.\r\n  Two.\r\ntools:\r\n  - exec\r\nproactive: always-on\r\n---\r\n')).toEqual({ description: 'One.\nTwo.\n', tools: '', proactive: 'always-on' });
  expect(fm('description: |\nname: z')).toEqual({ description: '', name: 'z' });
});

test('a multi-line description gives a one-sentence line, and pin-line still wins', () => {
  const meta = fm('description: |\n  Brief the user at the start of a session on who is waiting. Then list\n  what changed.\nproactive: session-start');
  expect(recordFor(meta, 'x').line).toBe('Brief the user at the start of a session on who is waiting.');
  expect(recordFor({ ...meta, 'pin-line': 'Pinned words.' }, 'x').line).toBe('Pinned words.');
});
