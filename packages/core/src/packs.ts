export { readDirSources, readJsonSource, type SourceRead, type SkillRecord } from './resolver/sources.js';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

interface RegistryPack {
  description: string;
  default?: boolean;
  skills?: string[];
  includes_packs?: string[];
}
interface OptInSkill {
  name: string;
  dir: string;
  pack: string;
  description: string;
  path: string;
  template_path: string;
}
export interface PackManifests {
  registry: {
    schema_version: 1;
    routing: 'explicit-opt-in';
    default_pack: 'core';
    packs: Record<string, RegistryPack>;
  };
  optIn: {
    schema_version: 1;
    source: 'garrytan/gstack';
    routing: 'explicit-opt-in';
    default_pack: 'core';
    core_skills: string[];
    packs: Record<string, { description: string; count: number; skills: string[] }>;
    skills: OptInSkill[];
  };
}

const object = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x);
const strings = (x: unknown): x is string[] =>
  Array.isArray(x) && x.every((s) => typeof s === 'string') && new Set(x).size === x.length;
function check(condition: unknown): asserts condition {
  if (!condition) throw new Error('Invalid or inconsistent skill pack manifests.');
}

export function readPackManifests(root: string): PackManifests {
  const read = (name: string): Record<string, unknown> & { packs: Record<string, unknown> } => {
    const doc: unknown = JSON.parse(readFileSync(join(root, 'packs', name + '.json'), 'utf8'));
    check(
      object(doc) &&
        doc.schema_version === 1 &&
        doc.default_pack === 'core' &&
        doc.routing === 'explicit-opt-in' &&
        object(doc.packs),
    );
    return { ...doc, packs: doc.packs };
  };
  const registry = read('skill-packs'),
    optIn = read('opt-in-manifest');
  check(object(registry.packs.core) && registry.packs.core.default === true && object(registry.packs.full));
  const includes = registry.packs.full.includes_packs;
  check(strings(includes) && includes.length === Object.keys(registry.packs).length - 1);
  check(strings(registry.packs.core.skills));
  const core = new Set(registry.packs.core.skills);
  const expected = new Map<string, string>();
  for (const [key, pack] of Object.entries(registry.packs)) {
    check(object(pack) && typeof pack.description === 'string');
    if (key === 'full') continue;
    check(includes.includes(key) && strings(pack.skills));
    if (key === 'core') {
      check(JSON.stringify(optIn.core_skills) === JSON.stringify(pack.skills));
      continue;
    }
    const other = optIn.packs[key];
    check(
      object(other) &&
        typeof other.description === 'string' &&
        other.count === pack.skills.length &&
        JSON.stringify(other.skills) === JSON.stringify(pack.skills),
    );
    for (const name of pack.skills) {
      check(!core.has(name) && !expected.has(name));
      expected.set(name, key);
    }
  }
  check(
    optIn.source === 'garrytan/gstack' &&
      Object.keys(optIn.packs).length === includes.length - 1 &&
      Array.isArray(optIn.skills),
  );
  for (const skill of optIn.skills) {
    check(
      object(skill) &&
        typeof skill.name === 'string' &&
        typeof skill.pack === 'string' &&
        typeof skill.dir === 'string' &&
        /^[a-zA-Z0-9_-]+$/.test(skill.dir) &&
        (skill.path === skill.dir + '/SKILL.md' || skill.path === skill.dir + '/SKILL.md.tmpl') &&
        skill.template_path === skill.dir + '/SKILL.md.tmpl' &&
        expected.get(skill.dir) === skill.pack &&
        ['description', 'dir', 'path', 'template_path'].every((k) => typeof skill[k] === 'string'),
    );
    expected.delete(skill.dir as string);
  }
  check(expected.size === 0);
  return { registry, optIn } as unknown as PackManifests;
}

export const PackManifestReader = { read: readPackManifests };
