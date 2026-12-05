import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { parseFrontmatter } from '../../lib/install/util.mjs';

export interface SkillInfo { dir: string; folder: string; name: string; description: string }

/** Frontmatter name and description of one SKILL.md, read with the installer's parser, so block (`|`) and folded (`>`) descriptions come through whole. */
export function readSkillMeta(file: string, folder: string): { name: string; description: string } {
  const meta = parseFrontmatter(readFileSync(file, 'utf8')) as Record<string, string>;
  return { name: meta.name?.trim() || folder, description: meta.description?.trim() ?? '' };
}

/** Skill folders directly under dir (each <dir>/<folder>/SKILL.md). */
export function listSkills(dir: string): SkillInfo[] {
  if (!existsSync(dir)) return [];
  const out: SkillInfo[] = [];
  for (const folder of readdirSync(dir).sort()) {
    if (folder.startsWith('.') || folder === 'node_modules') continue;
    const file = join(dir, folder, 'SKILL.md');
    try { if (!statSync(file).isFile()) continue; } catch { continue; }
    out.push({ dir, folder, ...readSkillMeta(file, folder) });
  }
  return out;
}
