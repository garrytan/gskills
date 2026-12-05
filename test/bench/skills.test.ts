import { describe, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listSkills } from '../../bench/lib/skills.ts';

function skillsDir(skills: Record<string, string>): string {
  const d = mkdtempSync(join(tmpdir(), 'bench-skills-'));
  for (const [folder, frontmatter] of Object.entries(skills)) {
    mkdirSync(join(d, folder));
    writeFileSync(join(d, folder, 'SKILL.md'), `---\n${frontmatter}\n---\n\n# Body\n`);
  }
  return d;
}

describe('skill descriptions for the listing estimate', () => {
  test('reads a description written as a multi-line block', () => {
    const d = skillsDir({
      literal: 'name: literal\ndescription: |\n  Make a scannable code for a link,\n  as a PNG or SVG file.\nversion: 1.0.0',
      folded: 'name: folded\ndescription: >-\n  Turn a recording\n  into a transcript.',
      plain: 'name: plain\ndescription: "One line."',
    });
    const got = Object.fromEntries(listSkills(d).map(s => [s.name, s.description]));
    expect(got).toEqual({
      literal: 'Make a scannable code for a link,\nas a PNG or SVG file.',
      folded: 'Turn a recording into a transcript.',
      plain: 'One line.',
    });
  });
  test('falls back to the folder name and an empty description', () => {
    const d = skillsDir({ bare: 'version: 1.0.0' });
    expect(listSkills(d)).toEqual([{ dir: d, folder: 'bare', name: 'bare', description: '' }]);
  });
});
