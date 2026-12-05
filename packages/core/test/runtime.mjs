import { join } from 'node:path';

export function runtime(root) {
  return {
    hostId: 'gskills', hostVersion: '1.0.0', rebuildCommandPrefix: ['gskills'],
    allowedRebuildPrefixes: ['gskills', 'gbrain'],
    paths: {
      stateRoot: root, configFile: join(root, 'settings.json'),
      claudeUserSettings: join(root, 'claude.json'), claudeManagedSettings: [],
      claudeUserSkillsDir: join(root, 'skills'), codexHooksFile: join(root, 'hooks.json'),
      codexConfigFile: join(root, 'config.toml'),
    },
  };
}

export const skills = [
  { id: 'catalog', name: 'catalog', description: 'Catalog library books', triggers: ['list books'], body: 'Sort books by author.' },
  { id: 'shelves', name: 'shelves', description: 'Build library shelves', routing: ['measure the shelf'] },
];
