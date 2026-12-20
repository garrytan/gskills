import { isAbsolute, join, normalize } from 'node:path';
import type { OptInSetsDescriptor } from './resolver/applicability.js';
import type { LaneHarness } from './resolver/hook-lane.js';
import type { SourceRead } from './resolver/sources.js';
import type { canonicalLookup, priceAtPromptSize } from './util/model-pricing.js';

export interface HostPathsData {
  readonly stateRoot: string;
  readonly configFile: string;
  readonly claudeUserSettings: string;
  readonly claudeManagedSettings: readonly string[];
  readonly claudeUserSkillsDir: string;
  readonly codexHooksFile: string;
  readonly codexManagedHooks?: readonly string[];
  readonly codexConfigFile: string;
  readonly hermesConfigFile?: string;
  readonly hermesAllowlistFile?: string;
  readonly hermesSkillsDir?: string;
  readonly hermesManagedDirs?: readonly string[];
  readonly geminiSettingsFile?: string;
  readonly geminiSkillsDir?: string;
  readonly museSettingsFile?: string;
  readonly museSkillsDir?: string;
  readonly piExtensionsDir?: string;
  readonly piSkillsDir?: string;
}

export interface HostShadowedReason {
  /** True when the stock copy exists in $GSKILLS_HOME/skills/<name> (rebuild index); false when skipped at single-host install (run sync to restore stock). */
  readonly stockInstalled?: boolean;
  /** Catalog name to rebuild when stockInstalled is true. */
  readonly catalog?: string;
  /** Optional host/harness label (never disclosed on non-owner turns). */
  readonly harness?: string;
}

export interface BundledSkillsTrust {
  /** Verified realpath roots of installed bundled gskills skills (never user/project/followed dirs). */
  readonly roots?: readonly string[];
  /** Optional map of skill slug -> verified SKILL.md SHA-256 (or distribution manifest digest) required when validating --dir bundled skills. */
  readonly skillSha256?: Readonly<Record<string, string>>;
}

export interface HostRuntimeData {
  readonly bundledContentHash?: string;
  /** Explicit allowlist verifying which --dir skills are bundled gskills skills allowed to declare check_profile (never falls back to local:<catalog>). */
  readonly bundledSkillsTrust?: BundledSkillsTrust;
  /** Optional bundled read-only opt-in set descriptor (opt-in-sets.json) for owner-gated dead-end discovery hints. */
  readonly optInSetsDescriptor?: OptInSetsDescriptor | null;
  /** Set names already installed in this home (used to suppress hints for already-installed sets). */
  readonly installedSets?: readonly string[];
  /** Optional formatted install/preview commands per opt-in set (computed via inspectSkillAvailability/homeCommand; absent when skipDeadEndSetAdd applies). */
  readonly optInSetCommands?: Readonly<Record<string, { command: string; previewCommand?: string }>>;
  readonly hostId: string;
  readonly hermesActivationObservable?: boolean;
  readonly hermesPathRouted?: boolean;
  readonly pathRouted?: boolean;
  readonly hiddenSkills?: readonly string[];
  /** Skills suppressed on this host because a personal skill shadows the stock duplicate (host-scoped; never satisfies compose prerequisites). */
  readonly hostShadowedSkills?: readonly string[];
  /** Per-skill shadowing metadata used for branching compose_host_shadowed remediation (redacted on non-owner turns). */
  readonly hostShadowedReasons?: Readonly<Record<string, HostShadowedReason>>;
  /** Whether this host's rebuild adapter supports on-demand project-scope catalog builds (--scope project). Defaults to hostId !== 'gskills'. */
  readonly supportsProjectCatalogBuild?: boolean;
  readonly hostVersion: string;
  readonly hostCommit?: string | null;
  readonly rebuildCommandPrefix: readonly string[];
  readonly allowedRebuildPrefixes: readonly string[];
  readonly paths: HostPathsData;
}

export interface BoundedSpawnOptions {
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly timeout: number;
  readonly detached?: boolean;
}

export interface HostSpawn {
  spawnDetached(argv: readonly string[], opts: BoundedSpawnOptions): boolean;
  spawnSync(argv: readonly string[], opts: BoundedSpawnOptions): {
    status: number | null; stdout: string; stderr: string; timedOut: boolean;
  };
}

export interface ModelPricingResolver {
  canonicalLookup: typeof canonicalLookup;
  priceAtPromptSize: typeof priceAtPromptSize;
}

export interface EffectiveCodexHook { readonly command: string }

export interface HostAdapters {
  readonly effectiveCodexHooks?: (event: 'SessionStart'|'UserPromptSubmit', cwd: string) => Promise<readonly EffectiveCodexHook[]>;
  readonly budgetLedger?: import('./resolver/budget-ledger.js').BudgetLedgerAdapter;
  readonly dormancy?: import('./dormancy.js').DormancyRecorder;
  readonly resolveForeignConfigFile?: (stateRoot: string, vars: Readonly<Record<string, string>>) => string;
  readonly spawn?: HostSpawn;
  readonly bundledSource?: () => Promise<SourceRead>;
  readonly onSessionStartRefresh?: (harness: LaneHarness, stateRoot: string) => Promise<void> | void;
  readonly pricing?: ModelPricingResolver;
}

function absoluteRoot(path: string): string {
  if (!isAbsolute(path) || path.split(/[\\/]/).includes('..')) throw new Error('State root must be absolute and contain no .. segments.');
  return normalize(path);
}

export function gbrainStateRoot(env: NodeJS.ProcessEnv, userHome: string): string {
  return join(absoluteRoot(env.GBRAIN_HOME?.trim() || userHome), '.gbrain');
}

export function gskillsStateRoot(env: NodeJS.ProcessEnv, userHome: string): string {
  return absoluteRoot(env.GSKILLS_STATE_ROOT?.trim() || env.GSKILLS_HOME?.trim() || join(userHome, '.gskills'));
}

/** Whether a harness turn renders path-routed load instructions, preserving hermesPathRouted compatibility. */
const INHERENTLY_PATH_ROUTED = new Set(['pi', 'cursor', 'gemini', 'muse']);

export function effectivePathRouted(
  harness: string | undefined,
  runtime?: Pick<HostRuntimeData, 'pathRouted' | 'hermesPathRouted'> | null,
): boolean {
  if (harness && INHERENTLY_PATH_ROUTED.has(harness)) return true;
  if (!runtime) return false;
  if (runtime.pathRouted === true) return true;
  if (harness === 'hermes' && runtime.hermesPathRouted === true) return true;
  return false;
}
