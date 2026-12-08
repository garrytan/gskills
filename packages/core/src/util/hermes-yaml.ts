import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import yaml from 'js-yaml';
import { dispatcherScript, isSkillResolverCommand } from './lane-identity.js';
import { shellWords } from './shell-words.js';

export const HERMES_CONFIG_MAX_BYTES = 1024 * 1024;
export const GBRAIN_TURN_RULE_BEGIN = '# gbrain:turn-rule:begin';
export const GBRAIN_TURN_RULE_END = '# gbrain:turn-rule:end';

export type HermesYamlErrorCode =
  | 'GSKILLS_HERMES_CONFIG_REFUSED'
  | 'GSKILLS_HERMES_CONFIG_UNSUPPORTED'
  | 'GSKILLS_HERMES_CONFIG_MANAGED'
  | 'GSKILLS_HERMES_CONFIG_CONFLICT';

export class HermesYamlError extends Error {
  readonly code: HermesYamlErrorCode;
  readonly details: Record<string, unknown>;
  constructor(code: HermesYamlErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'HermesYamlError';
    this.code = code;
    this.details = details;
  }
}

export interface HermesHookSpec {
  event: 'pre_llm_call' | 'post_tool_call';
  command: string;
  matcher?: string;
  timeout?: number;
}

export interface HermesExternalDirOp {
  action: 'add' | 'remove';
  dir: string;
  /** Exact previously recorded string value to match on remove, if any. */
  ownedValue?: string | null;
}

export interface HermesHookOp {
  action: 'set' | 'remove';
  /** Gskills hooks to ensure present (on set) or remove (on remove). */
  hooks?: readonly HermesHookSpec[];
  /** Specific (event, command) tuples to remove in addition to dispatcher-matched ones. */
  ownedTuples?: readonly { event: string; command: string }[];
  /** Previous app path or commands to replace/prune. */
  appDir?: string;
}

export interface HermesConfigOps {
  externalDir?: HermesExternalDirOp;
  hooks?: HermesHookOp;
}

export interface HermesManagedStatus {
  managed: boolean;
  reason?: 'hermes_managed_env' | 'hermes_managed_marker' | 'managed_overlay';
  detail?: string;
  managedFile?: string;
  lockedKeys?: string[];
}

export interface HermesHookEntryInfo {
  event: string;
  command: string;
  matcher?: string;
  timeout?: number;
  startLine: number;
  endLine: number;
  isGskills: boolean;
  isGbrainResolver: boolean;
  insideGbrainMarker: boolean;
}

export interface HermesConfigInspection {
  exists: boolean;
  valid: boolean;
  error?: { code: HermesYamlErrorCode; message: string };
  gbrainMarker: { present: boolean; damaged: boolean; beginLine: number; endLine: number };
  hasGbrainResolverHook: boolean;
  hasAnyHooksSection: boolean;
  hasCustomHooksOutsideGskills: boolean;
  hooksAutoAccept: boolean;
  externalDirs: Array<{ raw: string; resolved: string; startLine: number; endLine: number }>;
  hooks: HermesHookEntryInfo[];
  disabledSkills: string[];
}

export interface HermesSpliceResult {
  changed: boolean;
  text: string;
  addedExternalDir: boolean;
  externalDirValue: string | null;
  removedExternalDir: boolean;
  hooksAdded: Array<{ event: 'pre_llm_call' | 'post_tool_call'; command: string; matcher?: string; timeout?: number }>;
  hooksRemoved: Array<{ event: string; command: string }>;
  snippet: string;
}

export interface HermesConfigEditResult extends HermesSpliceResult {
  beforeText: string | null;
  afterText: string;
  configPath: string;
  written: boolean;
}

const MANAGED_FALSE = new Set(['false', '0', 'no', 'off', 'brew', 'homebrew']);
const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');

/** Expand ~, ${VAR}, $VAR, and relative-to-hermesHome identically to Hermes agent/skill_utils.py. */
export function resolveHermesPath(entry: string, hermesHome: string, env: NodeJS.ProcessEnv = process.env): string {
  const userHome = env.HOME || homedir();
  let expanded = entry.trim().replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (m, a, b) => {
    const key = a || b;
    return env[key] !== undefined ? String(env[key]) : m;
  });
  if (expanded === '~') expanded = userHome;
  else if (expanded.startsWith('~/') || expanded.startsWith('~\\')) expanded = join(userHome, expanded.slice(2));
  return isAbsolute(expanded) ? resolve(expanded) : resolve(hermesHome, expanded);
}

/** Check real Hermes managed-mode signals: HERMES_MANAGED env, <hermesHome>/.managed, and HERMES_MANAGED_DIR / /etc/hermes overlay. */
export function checkHermesManagedConfig(
  hermesHome: string,
  opts: {
    env?: NodeJS.ProcessEnv;
    managedDirs?: readonly string[];
    touchedKeys?: readonly ('skills.external_dirs' | 'hooks.pre_llm_call' | 'hooks.post_tool_call')[];
  } = {},
): HermesManagedStatus {
  const env = opts.env ?? process.env;
  const envManaged = (env.HERMES_MANAGED ?? '').trim().toLowerCase();
  if (envManaged && !MANAGED_FALSE.has(envManaged)) {
    return {
      managed: true,
      reason: 'hermes_managed_env',
      detail: `HERMES_MANAGED=${env.HERMES_MANAGED} marks this Hermes installation as declaratively managed`,
    };
  }
  const markerPath = join(hermesHome, '.managed');
  if (existsSync(markerPath)) {
    let label = '';
    try {
      label = readFileSync(markerPath, 'utf8').trim().toLowerCase();
    } catch {
      label = 'managed';
    }
    if (!label || !MANAGED_FALSE.has(label)) {
      return {
        managed: true,
        reason: 'hermes_managed_marker',
        detail: `${markerPath} marks this Hermes home as declaratively managed`,
        managedFile: markerPath,
      };
    }
  }

  let candidateDirs: string[];
  if (opts.managedDirs) {
    candidateDirs = [...opts.managedDirs];
  } else {
    const override = (env.HERMES_MANAGED_DIR ?? '').trim();
    if (override) candidateDirs = [override];
    else if (env.GSKILLS_IGNORE_SYSTEM_HERMES_MANAGED === '1') candidateDirs = [];
    else candidateDirs = ['/etc/hermes'];
  }

  const touched = new Set(opts.touchedKeys ?? ['skills.external_dirs', 'hooks.pre_llm_call', 'hooks.post_tool_call']);
  for (const dir of candidateDirs) {
    const cfgPath = join(dir, 'config.yaml');
    let st;
    try {
      st = statSync(cfgPath);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') continue;
      return {
        managed: true,
        reason: 'managed_overlay',
        detail: `Managed Hermes policy at ${cfgPath} cannot be read (${code ?? 'error'})`,
        managedFile: cfgPath,
      };
    }
    if (!st.isFile() || st.size > HERMES_CONFIG_MAX_BYTES) {
      return {
        managed: true,
        reason: 'managed_overlay',
        detail: `Managed Hermes policy at ${cfgPath} is not a readable regular file within size limit`,
        managedFile: cfgPath,
      };
    }
    let doc: unknown;
    try {
      doc = yaml.load(readFileSync(cfgPath, 'utf8'));
    } catch {
      return {
        managed: true,
        reason: 'managed_overlay',
        detail: `Managed Hermes policy at ${cfgPath} could not be parsed as YAML`,
        managedFile: cfgPath,
      };
    }
    if (doc === null || doc === undefined) continue;
    if (typeof doc !== 'object' || Array.isArray(doc)) {
      return {
        managed: true,
        reason: 'managed_overlay',
        detail: `Managed Hermes policy at ${cfgPath} is not a YAML mapping`,
        managedFile: cfgPath,
      };
    }
    const root = doc as Record<string, unknown>;
    const locked: string[] = [];
    const skills = root.skills;
    if (touched.has('skills.external_dirs') && skills && typeof skills === 'object' && !Array.isArray(skills) && Object.hasOwn(skills, 'external_dirs')) {
      locked.push('skills.external_dirs');
    }
    const hooks = root.hooks;
    if (hooks && typeof hooks === 'object' && !Array.isArray(hooks)) {
      if (touched.has('hooks.pre_llm_call') && Object.hasOwn(hooks, 'pre_llm_call')) locked.push('hooks.pre_llm_call');
      if (touched.has('hooks.post_tool_call') && Object.hasOwn(hooks, 'post_tool_call')) locked.push('hooks.post_tool_call');
    } else if (hooks !== undefined && (touched.has('hooks.pre_llm_call') || touched.has('hooks.post_tool_call'))) {
      locked.push('hooks');
    }
    if (locked.length) {
      return {
        managed: true,
        reason: 'managed_overlay',
        detail: `Managed Hermes policy at ${cfgPath} locks ${locked.join(', ')}`,
        managedFile: cfgPath,
        lockedKeys: locked,
      };
    }
  }
  return { managed: false };
}

function findInlineCommentStart(raw: string): number {
  let quote: '"' | "'" | null = null;
  let esc = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (quote === '"') {
      if (esc) { esc = false; continue; }
      if (ch === '\\') { esc = true; continue; }
      if (ch === '"') quote = null;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") {
        if (raw[i + 1] === "'") { i++; continue; }
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '#' && (i === 0 || /\s/.test(raw[i - 1]!))) return i;
  }
  return -1;
}

function stripInlineComment(raw: string): string {
  const idx = findInlineCommentStart(raw);
  return idx === -1 ? raw.trim() : raw.slice(0, idx).trim();
}

function extractInlineComment(raw: string): string {
  const idx = findInlineCommentStart(raw);
  if (idx === -1) return '';
  const tail = raw.slice(idx).trimEnd();
  return tail ? ' ' + tail : '';
}

function unquoteKey(raw: string): string {
  const s = raw.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    try {
      const parsed = yaml.load(s, { schema: yaml.FAILSAFE_SCHEMA });
      if (typeof parsed === 'string') return parsed;
    } catch { /* fall through */ }
    return s.slice(1, -1);
  }
  return s;
}

function leadingSpaces(line: string): number {
  let n = 0;
  while (n < line.length && line[n] === ' ') n++;
  return n;
}

function isBlankOrComment(line: string): boolean {
  const t = line.trim();
  return t.length === 0 || t.startsWith('#');
}

function startsBlockScalar(valuePart: string): { isBlock: boolean; explicitIndent: number | null } {
  const cleaned = stripInlineComment(valuePart);
  const m = /^(?:(?:[&*!][^\s]+)\s+)*([|>])([+-]?)([1-9]?)([+-]?)$/.exec(cleaned);
  if (!m) return { isBlock: false, explicitIndent: null };
  return { isBlock: true, explicitIndent: m[3] ? Number(m[3]) : null };
}

function hasUnsupportedToken(valuePart: string): string | null {
  const cleaned = stripInlineComment(valuePart);
  if (!cleaned) return null;
  if (/^[&*]/.test(cleaned)) return 'YAML anchor or alias';
  if (/^!/.test(cleaned)) return 'YAML custom tag';
  if (cleaned === '[]' || cleaned === '{}') return null;
  if (cleaned.startsWith('[') || cleaned.startsWith('{')) return 'YAML flow collection';
  return null;
}

function hasAnchorOrTagPrefix(valuePart: string): string | null {
  const cleaned = stripInlineComment(valuePart);
  if (!cleaned) return null;
  if (/^[&*]/.test(cleaned)) return 'YAML anchor or alias';
  if (/^!/.test(cleaned)) return 'YAML custom tag';
  return null;
}

interface TopSection {
  key: string;
  startLine: number;
  endLine: number;
  headerRest: string;
  /** Index of the last line inside this section that actually belongs to it (before trailing blank/column-0 banner comments). */
  contentEndLine: number;
}

interface ChildSection {
  key: string;
  indent: number;
  startLine: number;
  endLine: number;
  contentEndLine: number;
  headerRest: string;
}

interface SeqItem {
  startLine: number;
  endLine: number;
  indent: number;
  firstLineAfterDash: string;
  rawText: string;
}

function scanTopSections(lines: readonly string[]): {
  sections: Map<string, TopSection>;
  ordered: TopSection[];
  gbrainMarker: { present: boolean; damaged: boolean; beginLine: number; endLine: number };
} {
  const sections = new Map<string, TopSection>();
  const ordered: TopSection[] = [];
  let inBlockScalar = false;
  let blockParentIndent = -1;
  let blockMinIndent = -1;
  let beginLine = -1;
  let endLine = -1;
  let beginCount = 0;
  let endCount = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (trimmed === GBRAIN_TURN_RULE_BEGIN) { beginCount++; if (beginLine < 0) beginLine = i; }
    if (trimmed === GBRAIN_TURN_RULE_END) { endCount++; endLine = i; }

    if (inBlockScalar) {
      if (trimmed.length === 0) continue;
      const ind = leadingSpaces(line);
      if (ind > blockParentIndent && (blockMinIndent < 0 || ind >= blockMinIndent)) continue;
      inBlockScalar = false;
      blockParentIndent = -1;
      blockMinIndent = -1;
    }

    if (isBlankOrComment(line)) continue;
    if (trimmed === '---' || trimmed === '...') continue;
    if (line.startsWith('\t')) {
      throw new HermesYamlError('GSKILLS_HERMES_CONFIG_REFUSED', `Tab indentation at line ${i + 1} is not valid YAML.`, { line: i + 1 });
    }
    const ind = leadingSpaces(line);
    if (ind === 0) {
      const kv = /^(<<|[A-Za-z0-9_.-]+|"(?:[^"\\]|\\.)*"|'(?:[^']|'')*')(?:\s*):(.*)$/.exec(line);
      if (kv) {
        const key = unquoteKey(kv[1]!);
        if (sections.has(key)) {
          throw new HermesYamlError('GSKILLS_HERMES_CONFIG_REFUSED', `Duplicate top-level key "${key}" in config.yaml (line ${i + 1}).`, { key, line: i + 1 });
        }
        if (ordered.length > 0) ordered[ordered.length - 1]!.endLine = i;
        const sec: TopSection = { key, startLine: i, endLine: lines.length, headerRest: kv[2]!, contentEndLine: i + 1 };
        sections.set(key, sec);
        ordered.push(sec);
        const bs = startsBlockScalar(kv[2]!);
        if (bs.isBlock) {
          inBlockScalar = true;
          blockParentIndent = 0;
          blockMinIndent = bs.explicitIndent ?? -1;
        }
      }
    } else {
      const kv = /^\s*(?:-\s+)?(?:[A-Za-z0-9_.-]+|"(?:[^"\\]|\\.)*"|'(?:[^']|'')*')\s*:(.*)$/.exec(line);
      if (kv) {
        const bs = startsBlockScalar(kv[1]!);
        if (bs.isBlock) {
          inBlockScalar = true;
          blockParentIndent = ind;
          blockMinIndent = bs.explicitIndent ? ind + bs.explicitIndent : -1;
        }
      }
    }
  }

  for (const sec of ordered) {
    // Walk backward from sec.endLine to find last line belonging to this section (exclude trailing blank lines and col-0 comments that introduce the next section)
    let end = sec.endLine;
    while (end > sec.startLine + 1) {
      const prev = lines[end - 1]!;
      if (prev.trim().length === 0) { end--; continue; }
      if (leadingSpaces(prev) === 0 && prev.startsWith('#')) {
        // Only trim col-0 comment if not a gbrain marker end belonging to this section
        if (prev.trim() === GBRAIN_TURN_RULE_END) break;
        end--;
        continue;
      }
      break;
    }
    sec.contentEndLine = end;
  }

  const damaged = (beginCount !== endCount) || (beginCount > 1) || (beginLine >= 0 && endLine >= 0 && endLine < beginLine);
  const present = beginCount === 1 && endCount === 1 && endLine > beginLine;
  return { sections, ordered, gbrainMarker: { present, damaged, beginLine, endLine } };
}

function scanChildSections(lines: readonly string[], section: TopSection): {
  children: Map<string, ChildSection>;
  ordered: ChildSection[];
  childIndent: number;
} {
  const children = new Map<string, ChildSection>();
  const ordered: ChildSection[] = [];
  let childIndent = -1;
  let inBlockScalar = false;
  let blockParentIndent = -1;

  for (let i = section.startLine + 1; i < section.endLine; i++) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (inBlockScalar) {
      if (trimmed.length === 0) continue;
      if (leadingSpaces(line) > blockParentIndent) continue;
      inBlockScalar = false;
      blockParentIndent = -1;
    }
    if (isBlankOrComment(line)) continue;
    const ind = leadingSpaces(line);
    if (ind === 0) break;
    if (childIndent < 0) childIndent = ind;
    if (ind === childIndent) {
      const kv = /^\s*(<<|[A-Za-z0-9_.-]+|"(?:[^"\\]|\\.)*"|'(?:[^']|'')*')(?:\s*):(.*)$/.exec(line);
      if (kv) {
        const key = unquoteKey(kv[1]!);
        if (children.has(key)) {
          throw new HermesYamlError('GSKILLS_HERMES_CONFIG_REFUSED', `Duplicate key "${section.key}.${key}" in config.yaml (line ${i + 1}).`, { key: `${section.key}.${key}`, line: i + 1 });
        }
        if (ordered.length > 0) ordered[ordered.length - 1]!.endLine = i;
        const ch: ChildSection = { key, indent: ind, startLine: i, endLine: section.endLine, contentEndLine: i + 1, headerRest: kv[2]! };
        children.set(key, ch);
        ordered.push(ch);
        const bs = startsBlockScalar(kv[2]!);
        if (bs.isBlock) { inBlockScalar = true; blockParentIndent = ind; }
      }
    } else if (ind > childIndent) {
      const kv = /^\s*(?:-\s+)?(?:[A-Za-z0-9_.-]+|"(?:[^"\\]|\\.)*"|'(?:[^']|'')*')\s*:(.*)$/.exec(line);
      if (kv && startsBlockScalar(kv[1]!).isBlock) {
        inBlockScalar = true;
        blockParentIndent = ind;
      }
    }
  }

  for (const ch of ordered) {
    let end = ch.endLine;
    while (end > ch.startLine + 1) {
      const prev = lines[end - 1]!;
      if (prev.trim().length === 0) { end--; continue; }
      if (prev.trimStart().startsWith('#') && leadingSpaces(prev) <= ch.indent) { end--; continue; }
      break;
    }
    ch.contentEndLine = end;
  }

  return { children, ordered, childIndent: childIndent > 0 ? childIndent : 2 };
}

function scanSequenceItems(lines: readonly string[], child: ChildSection, keyPath: string): {
  items: SeqItem[];
  seqIndent: number;
} {
  const items: SeqItem[] = [];
  let seqIndent = -1;
  let inBlockScalar = false;
  let blockParentIndent = -1;

  for (let i = child.startLine + 1; i < child.contentEndLine; i++) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (inBlockScalar) {
      if (trimmed.length === 0) continue;
      if (leadingSpaces(line) > blockParentIndent) continue;
      inBlockScalar = false;
      blockParentIndent = -1;
    }
    if (isBlankOrComment(line)) continue;
    const ind = leadingSpaces(line);
    if (seqIndent < 0) {
      if (/^\s*-(?:\s|$)/.test(line)) {
        seqIndent = ind;
      } else {
        throw new HermesYamlError('GSKILLS_HERMES_CONFIG_UNSUPPORTED', `Expected a YAML block sequence under ${keyPath} (line ${i + 1}).`, { key: keyPath, line: i + 1 });
      }
    }
    if (ind === seqIndent && /^\s*-(?:\s|$)/.test(line)) {
      if (items.length > 0) items[items.length - 1]!.endLine = i;
      const afterDash = line.slice(ind + 1).trimStart();
      const unsup = hasUnsupportedToken(afterDash);
      if (unsup) {
        throw new HermesYamlError('GSKILLS_HERMES_CONFIG_UNSUPPORTED', `Unsupported ${unsup} in ${keyPath} at line ${i + 1}.`, { key: keyPath, line: i + 1 });
      }
      items.push({ startLine: i, endLine: child.contentEndLine, indent: seqIndent, firstLineAfterDash: afterDash, rawText: '' });
      const kv = /^(?:[A-Za-z0-9_.-]+|"(?:[^"\\]|\\.)*"|'(?:[^']|'')*')\s*:(.*)$/.exec(afterDash);
      if (kv && startsBlockScalar(kv[1]!).isBlock) {
        inBlockScalar = true;
        blockParentIndent = ind + 2;
      }
    } else if (ind > seqIndent) {
      const kv = /^\s*(?:[A-Za-z0-9_.-]+|"(?:[^"\\]|\\.)*"|'(?:[^']|'')*')\s*:(.*)$/.exec(line);
      if (kv) {
        const unsup = hasAnchorOrTagPrefix(kv[1]!);
        if (unsup) {
          throw new HermesYamlError('GSKILLS_HERMES_CONFIG_UNSUPPORTED', `Unsupported ${unsup} in ${keyPath} at line ${i + 1}.`, { key: keyPath, line: i + 1 });
        }
        if (startsBlockScalar(kv[1]!).isBlock) {
          inBlockScalar = true;
          blockParentIndent = ind;
        }
      }
    }
  }

  for (const item of items) {
    let end = item.endLine;
    while (end > item.startLine + 1) {
      const prev = lines[end - 1]!;
      if (prev.trim().length === 0) { end--; continue; }
      if (prev.trimStart().startsWith('#') && leadingSpaces(prev) <= item.indent) { end--; continue; }
      break;
    }
    item.endLine = end;
    item.rawText = lines.slice(item.startLine, item.endLine).join('\n');
  }

  return { items, seqIndent: seqIndent >= 0 ? seqIndent : child.indent + 2 };
}

function parseYamlRootStrict(text: string): Record<string, unknown> {
  const clean = text.startsWith('\uFEFF') ? text.slice(1) : text;
  if (!clean.trim()) return {};
  let parsed: unknown;
  try {
    parsed = yaml.load(clean);
  } catch (e) {
    const ye = e as { reason?: string; mark?: { line?: number; column?: number }; message?: string };
    const reason = typeof ye?.reason === 'string' && ye.reason.trim()
      ? ye.reason.trim()
      : String(ye?.message ?? 'parse error').split('\n')[0]!.trim();
    const loc = typeof ye?.mark?.line === 'number'
      ? ` at line ${ye.mark.line + 1}${typeof ye.mark.column === 'number' ? `, column ${ye.mark.column + 1}` : ''}`
      : '';
    throw new HermesYamlError('GSKILLS_HERMES_CONFIG_REFUSED', `Invalid YAML in config.yaml${loc}: ${reason}`, {
      ...(typeof ye?.mark?.line === 'number' ? { line: ye.mark.line + 1 } : {}),
    });
  }
  if (parsed === null || parsed === undefined) return {};
  if (typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HermesYamlError('GSKILLS_HERMES_CONFIG_REFUSED', 'Hermes config.yaml root must be a YAML mapping, not a scalar or list.');
  }
  return parsed as Record<string, unknown>;
}

function decodeScalarItem(itemText: string): string {
  const parsed = yaml.load(itemText, { schema: yaml.FAILSAFE_SCHEMA });
  if (Array.isArray(parsed) && parsed.length === 1 && typeof parsed[0] === 'string') return parsed[0];
  if (typeof parsed === 'string') return parsed;
  throw new HermesYamlError('GSKILLS_HERMES_CONFIG_UNSUPPORTED', 'skills.external_dirs items must be plain or quoted strings.');
}

function parseHookItem(itemText: string): { command?: string; matcher?: string; timeout?: number } | null {
  try {
    const parsed = yaml.load(itemText);
    const entry = Array.isArray(parsed) ? parsed[0] : parsed;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
    const rec = entry as Record<string, unknown>;
    return {
      command: typeof rec.command === 'string' ? rec.command : undefined,
      matcher: typeof rec.matcher === 'string' ? rec.matcher : undefined,
      timeout: typeof rec.timeout === 'number' ? rec.timeout : undefined,
    };
  } catch {
    return null;
  }
}

export function isGskillsHermesHookCommand(command: string, event: string, appDir?: string): boolean {
  const words = shellWords(command);
  if (!words) return false;
  const sub = event === 'post_tool_call' ? 'post-tool-call' : 'pre-llm-call';
  const script = dispatcherScript(words, sub, 'hermes') ?? (event === 'pre_llm_call' ? dispatcherScript(words, 'user-prompt', 'hermes') : undefined);
  if (!script) return false;
  if (!appDir) return true;
  return resolve(script) === resolve(join(appDir, 'hooks', 'gskills-hook.mjs'));
}

function formatYamlScalar(value: string): string {
  return JSON.stringify(value);
}

function formatHookItemLines(spec: HermesHookSpec, seqIndent: number): string[] {
  const pad = ' '.repeat(seqIndent);
  const subPad = ' '.repeat(seqIndent + 2);
  const out = [`${pad}- command: ${formatYamlScalar(spec.command)}`];
  if (spec.matcher) out.push(`${subPad}matcher: ${formatYamlScalar(spec.matcher)}`);
  if (spec.timeout !== undefined) out.push(`${subPad}timeout: ${spec.timeout}`);
  return out;
}

/** Read-only inspection of Hermes config.yaml. Never writes. */
export function inspectHermesConfig(
  configPath: string,
  opts: { hermesHome?: string; env?: NodeJS.ProcessEnv; appDir?: string } = {},
): HermesConfigInspection {
  const env = opts.env ?? process.env;
  const hermesHome = opts.hermesHome ?? dirname(configPath);
  const emptyResult: HermesConfigInspection = {
    exists: false,
    valid: true,
    gbrainMarker: { present: false, damaged: false, beginLine: -1, endLine: -1 },
    hasGbrainResolverHook: false,
    hasAnyHooksSection: false,
    hasCustomHooksOutsideGskills: false,
    hooksAutoAccept: false,
    externalDirs: [],
    hooks: [],
    disabledSkills: [],
  };
  let lst;
  try {
    lst = lstatSync(configPath);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return emptyResult;
    return { ...emptyResult, exists: true, valid: false, error: { code: 'GSKILLS_HERMES_CONFIG_REFUSED', message: `Cannot stat ${configPath}: ${(e as Error).message}` } };
  }
  if (lst.isSymbolicLink() || !lst.isFile()) {
    return { ...emptyResult, exists: true, valid: false, error: { code: 'GSKILLS_HERMES_CONFIG_REFUSED', message: `${configPath} is a symbolic link or non-regular file.` } };
  }
  if (lst.size > HERMES_CONFIG_MAX_BYTES) {
    return { ...emptyResult, exists: true, valid: false, error: { code: 'GSKILLS_HERMES_CONFIG_REFUSED', message: `${configPath} exceeds the 1 MiB safety limit.` } };
  }
  const raw = readFileSync(configPath, 'utf8');
  return inspectHermesConfigText(raw, { hermesHome, env, appDir: opts.appDir });
}

export function inspectHermesConfigText(
  rawText: string,
  opts: { hermesHome: string; env?: NodeJS.ProcessEnv; appDir?: string },
): HermesConfigInspection {
  const env = opts.env ?? process.env;
  const clean = rawText.startsWith('\uFEFF') ? rawText.slice(1) : rawText;
  const lines = clean.split(/\r?\n/);
  let doc: Record<string, unknown>;
  let scanned: ReturnType<typeof scanTopSections>;
  try {
    doc = parseYamlRootStrict(rawText);
    scanned = scanTopSections(lines);
  } catch (e) {
    const err = e instanceof HermesYamlError ? e : new HermesYamlError('GSKILLS_HERMES_CONFIG_REFUSED', (e as Error).message);
    return {
      exists: true,
      valid: false,
      error: { code: err.code, message: err.message },
      gbrainMarker: { present: false, damaged: false, beginLine: -1, endLine: -1 },
      hasGbrainResolverHook: false,
      hasAnyHooksSection: false,
      hasCustomHooksOutsideGskills: false,
      hooksAutoAccept: false,
      externalDirs: [],
      hooks: [],
      disabledSkills: [],
    };
  }

  const externalDirs: HermesConfigInspection['externalDirs'] = [];
  const skillsSec = scanned.sections.get('skills');
  if (skillsSec) {
    try {
      const { children } = scanChildSections(lines, skillsSec);
      const extChild = children.get('external_dirs');
      if (extChild) {
        const rest = stripInlineComment(extChild.headerRest);
        if (rest && rest !== '[]' && rest !== '~' && rest !== 'null' && !hasUnsupportedToken(rest)) {
          const val = String(yaml.load(rest, { schema: yaml.FAILSAFE_SCHEMA }) ?? '').trim();
          if (val) externalDirs.push({ raw: val, resolved: resolveHermesPath(val, opts.hermesHome, env), startLine: extChild.startLine, endLine: extChild.startLine + 1 });
        } else if (rest && rest !== '[]' && rest !== '~' && rest !== 'null') {
          // Non-empty flow sequence or anchored value: fall back to parsed YAML doc for read-only inspection
          const rawExt = (doc.skills as Record<string, unknown> | undefined)?.external_dirs;
          const list = typeof rawExt === 'string' ? [rawExt] : Array.isArray(rawExt) ? rawExt.filter((x): x is string => typeof x === 'string') : [];
          for (const val of list) {
            if (val.trim()) externalDirs.push({ raw: val.trim(), resolved: resolveHermesPath(val.trim(), opts.hermesHome, env), startLine: extChild.startLine, endLine: extChild.startLine + 1 });
          }
        } else if (!rest) {
          const { items } = scanSequenceItems(lines, extChild, 'skills.external_dirs');
          for (const it of items) {
            const val = decodeScalarItem(it.rawText).trim();
            if (val) externalDirs.push({ raw: val, resolved: resolveHermesPath(val, opts.hermesHome, env), startLine: it.startLine, endLine: it.endLine });
          }
        }
      }
    } catch {
      // Fallback to parsed doc for read-only inspection
      const rawExt = (doc.skills as Record<string, unknown> | undefined)?.external_dirs;
      const list = typeof rawExt === 'string' ? [rawExt] : Array.isArray(rawExt) ? rawExt.filter((x): x is string => typeof x === 'string') : [];
      for (const val of list) {
        if (val.trim()) externalDirs.push({ raw: val.trim(), resolved: resolveHermesPath(val.trim(), opts.hermesHome, env), startLine: -1, endLine: -1 });
      }
    }
  }

  const hooks: HermesHookEntryInfo[] = [];
  const hooksSec = scanned.sections.get('hooks');
  const gm = scanned.gbrainMarker;
  let hasGbrainResolverHook = false;
  let hasCustomHooksOutsideGskills = false;

  if (hooksSec) {
    try {
      const { children } = scanChildSections(lines, hooksSec);
      for (const [evName, ch] of children) {
        if (evName !== 'pre_llm_call' && evName !== 'post_tool_call') continue;
        const rest = stripInlineComment(ch.headerRest);
        if (rest && rest !== '[]') {
          if (rest === '~' || rest === 'null') continue;
          // Non-empty flow sequence or anchored hook list: fall back to parsed YAML doc for read-only inspection
          const docHooks = doc.hooks;
          const rawList = docHooks && typeof docHooks === 'object' && !Array.isArray(docHooks)
            ? (docHooks as Record<string, unknown>)[evName]
            : undefined;
          if (Array.isArray(rawList)) {
            const insideGbrainMarker = gm.present && ch.startLine > gm.beginLine && ch.startLine < gm.endLine;
            for (const rawItem of rawList) {
              const obj = rawItem && typeof rawItem === 'object' ? (rawItem as Record<string, unknown>) : null;
              const cmd = typeof obj?.command === 'string' ? obj.command : undefined;
              if (!cmd) continue;
              const isGskills = isGskillsHermesHookCommand(cmd, evName, opts.appDir);
              const isGbrain = isSkillResolverCommand(cmd);
              if (isGbrain) hasGbrainResolverHook = true;
              if (!isGskills && !insideGbrainMarker) hasCustomHooksOutsideGskills = true;
              hooks.push({
                event: evName,
                command: cmd,
                ...(typeof obj?.matcher === 'string' ? { matcher: obj.matcher } : {}),
                ...(typeof obj?.timeout === 'number' ? { timeout: obj.timeout } : {}),
                startLine: ch.startLine,
                endLine: ch.startLine + 1,
                isGskills,
                isGbrainResolver: isGbrain,
                insideGbrainMarker,
              });
            }
          }
          continue;
        }
        const { items } = scanSequenceItems(lines, ch, `hooks.${evName}`);
        for (const it of items) {
          const entry = parseHookItem(it.rawText);
          if (!entry?.command) continue;
          const isGskills = isGskillsHermesHookCommand(entry.command, evName, opts.appDir);
          const isGbrain = isSkillResolverCommand(entry.command);
          const insideGbrainMarker = gm.present && it.startLine > gm.beginLine && it.endLine <= gm.endLine;
          if (isGbrain) hasGbrainResolverHook = true;
          if (!isGskills && !insideGbrainMarker) hasCustomHooksOutsideGskills = true;
          hooks.push({
            event: evName,
            command: entry.command,
            matcher: entry.matcher,
            timeout: entry.timeout,
            startLine: it.startLine,
            endLine: it.endLine,
            isGskills,
            isGbrainResolver: isGbrain,
            insideGbrainMarker,
          });
        }
      }
    } catch {
      const docHooks = doc.hooks;
      if (docHooks && typeof docHooks === 'object' && !Array.isArray(docHooks)) {
        for (const [evName, rawList] of Object.entries(docHooks as Record<string, unknown>)) {
          if (!Array.isArray(rawList)) continue;
          for (const rawItem of rawList) {
            const cmd = rawItem && typeof rawItem === 'object' ? (rawItem as Record<string, unknown>).command : undefined;
            if (typeof cmd !== 'string') continue;
            const isGskills = isGskillsHermesHookCommand(cmd, evName, opts.appDir);
            const isGbrain = isSkillResolverCommand(cmd);
            if (isGbrain) hasGbrainResolverHook = true;
            if (!isGskills) hasCustomHooksOutsideGskills = true;
            hooks.push({ event: evName, command: cmd, startLine: -1, endLine: -1, isGskills, isGbrainResolver: isGbrain, insideGbrainMarker: false });
          }
        }
      }
    }
  }

  const rawAuto = doc.hooks_auto_accept;
  const hooksAutoAccept = rawAuto === true || (typeof rawAuto === 'string' && ['1', 'true', 'yes', 'on'].includes(rawAuto.trim().toLowerCase()));
  const rawDisabled = (doc.skills as Record<string, unknown> | undefined)?.disabled;
  const disabledSkills = Array.isArray(rawDisabled) ? rawDisabled.filter((x): x is string => typeof x === 'string') : [];

  return {
    exists: true,
    valid: true,
    gbrainMarker: gm,
    hasGbrainResolverHook,
    hasAnyHooksSection: Boolean(hooksSec),
    hasCustomHooksOutsideGskills,
    hooksAutoAccept,
    externalDirs,
    hooks,
    disabledSkills,
  };
}

/**
 * Pure lossless text-splice editor for Hermes config.yaml.
 * Edits ONLY lines belonging to skills.external_dirs, hooks.pre_llm_call, and hooks.post_tool_call.
 * Every untouched line stays byte-identical (preserving comments, YAML 1.1 scalars, anchors, CRLF, BOM, and GBrain markers).
 */
export function spliceHermesConfigText(
  rawText: string,
  ops: HermesConfigOps,
  opts: { hermesHome: string; env?: NodeJS.ProcessEnv },
): HermesSpliceResult {
  const env = opts.env ?? process.env;
  const hasBom = rawText.startsWith('\uFEFF');
  const body = hasBom ? rawText.slice(1) : rawText;
  const eol = body.includes('\r\n') ? '\r\n' : '\n';
  const hadTrailingNewline = body.length === 0 ? true : body.endsWith('\n');

  // Strict pre-parse validation
  parseYamlRootStrict(rawText);

  let lines = body.length === 0 ? [] : body.replace(/\r?\n$/, '').split(/\r?\n/);
  const originalLines = [...lines];

  let addedExternalDir = false;
  let externalDirValue: string | null = null;
  let removedExternalDir = false;
  const hooksAdded: HermesSpliceResult['hooksAdded'] = [];
  const hooksRemoved: HermesSpliceResult['hooksRemoved'] = [];
  const snippetParts: string[] = [];

  // Record original GBrain marker slice so we can assert it stayed 100% byte-identical
  const preScan = scanTopSections(lines);
  const gbrainSliceBefore = preScan.gbrainMarker.present
    ? lines.slice(preScan.gbrainMarker.beginLine, preScan.gbrainMarker.endLine + 1).join('\n')
    : null;

  // --- 1. skills.external_dirs ---
  if (ops.externalDir) {
    const targetDir = ops.externalDir.dir;
    const targetResolved = resolveHermesPath(targetDir, opts.hermesHome, env);
    const scanned = scanTopSections(lines);
    const skillsSec = scanned.sections.get('skills');

    if (ops.externalDir.action === 'add') {
      snippetParts.push(`skills:\n  external_dirs:\n    - ${formatYamlScalar(targetDir)}`);
      if (scanned.sections.has('<<') && !skillsSec) {
        throw new HermesYamlError(
          'GSKILLS_HERMES_CONFIG_UNSUPPORTED',
          'Refusing to append skills: into a config.yaml containing a root YAML merge key ("<<"); use --config-plan.',
          { key: '<<' },
        );
      }
      if (!skillsSec) {
        if (lines.length > 0 && lines[lines.length - 1]!.trim() !== '') lines.push('');
        lines.push('skills:', '  external_dirs:', `    - ${formatYamlScalar(targetDir)}`);
        addedExternalDir = true;
        externalDirValue = targetDir;
      } else {
        const headerUnsup = hasUnsupportedToken(skillsSec.headerRest);
        if (headerUnsup) {
          throw new HermesYamlError('GSKILLS_HERMES_CONFIG_UNSUPPORTED', `Unsupported ${headerUnsup} on skills: section.`, { key: 'skills' });
        }
        const headerRestClean = stripInlineComment(skillsSec.headerRest);
        const skillsComment = extractInlineComment(skillsSec.headerRest);
        if (headerRestClean === '{}' || headerRestClean === '~' || headerRestClean === 'null') {
          lines.splice(skillsSec.startLine, 1, `skills:${skillsComment}`, '  external_dirs:', `    - ${formatYamlScalar(targetDir)}`);
          addedExternalDir = true;
          externalDirValue = targetDir;
        } else if (headerRestClean) {
          throw new HermesYamlError('GSKILLS_HERMES_CONFIG_REFUSED', 'Hermes config.yaml "skills" key must be a YAML mapping.', { key: 'skills' });
        } else {
          const { children, childIndent } = scanChildSections(lines, skillsSec);
          if (children.has('<<')) {
            throw new HermesYamlError(
              'GSKILLS_HERMES_CONFIG_UNSUPPORTED',
              'Refusing to edit skills section containing a YAML merge key ("<<"); use --config-plan.',
              { key: 'skills.<<' },
            );
          }
          const extChild = children.get('external_dirs');
          const pad = ' '.repeat(childIndent);
          const itemPad = ' '.repeat(childIndent + 2);
          if (!extChild) {
            lines.splice(skillsSec.contentEndLine, 0, `${pad}external_dirs:`, `${itemPad}- ${formatYamlScalar(targetDir)}`);
            addedExternalDir = true;
            externalDirValue = targetDir;
          } else {
            const unsup = hasUnsupportedToken(extChild.headerRest);
            if (unsup) {
              throw new HermesYamlError('GSKILLS_HERMES_CONFIG_UNSUPPORTED', `Unsupported ${unsup} in skills.external_dirs (line ${extChild.startLine + 1}). Convert skills.external_dirs to a block sequence.`, { key: 'skills.external_dirs', line: extChild.startLine + 1 });
            }
            const restClean = stripInlineComment(extChild.headerRest);
            const extComment = extractInlineComment(extChild.headerRest);
            if (restClean === '[]' || restClean === '~' || restClean === 'null') {
              lines.splice(extChild.startLine, 1, `${pad}external_dirs:${extComment}`, `${itemPad}- ${formatYamlScalar(targetDir)}`);
              addedExternalDir = true;
              externalDirValue = targetDir;
            } else if (restClean) {
              // Scalar string skills.external_dirs: /some/dir -> normalize to 2-item block sequence keeping original first
              const origVal = String(yaml.load(restClean, { schema: yaml.FAILSAFE_SCHEMA }) ?? '').trim();
              const origResolved = resolveHermesPath(origVal, opts.hermesHome, env);
              if (origResolved === targetResolved) {
                addedExternalDir = false;
                externalDirValue = origVal;
              } else {
                lines.splice(
                  extChild.startLine,
                  1,
                  `${pad}external_dirs:${extComment}`,
                  `${itemPad}- ${formatYamlScalar(origVal)}`,
                  `${itemPad}- ${formatYamlScalar(targetDir)}`,
                );
                addedExternalDir = true;
                externalDirValue = targetDir;
              }
            } else {
              const { items, seqIndent } = scanSequenceItems(lines, extChild, 'skills.external_dirs');
              const existingMatch = items.find((it) => resolveHermesPath(decodeScalarItem(it.rawText), opts.hermesHome, env) === targetResolved);
              if (existingMatch) {
                addedExternalDir = false;
                externalDirValue = decodeScalarItem(existingMatch.rawText);
              } else {
                const insertAt = items.length ? items[items.length - 1]!.endLine : extChild.startLine + 1;
                const seqPad = ' '.repeat(seqIndent);
                lines.splice(insertAt, 0, `${seqPad}- ${formatYamlScalar(targetDir)}`);
                addedExternalDir = true;
                externalDirValue = targetDir;
              }
            }
          }
        }
      }
    } else if (ops.externalDir.action === 'remove' && skillsSec) {
      const headerUnsup = hasUnsupportedToken(skillsSec.headerRest);
      if (headerUnsup) {
        throw new HermesYamlError('GSKILLS_HERMES_CONFIG_UNSUPPORTED', `Unsupported ${headerUnsup} on skills: section.`, { key: 'skills' });
      }
      const { children, ordered: skillChildren } = scanChildSections(lines, skillsSec);
      const extChild = children.get('external_dirs');
      if (extChild) {
        const unsup = hasUnsupportedToken(extChild.headerRest);
        if (unsup) {
          throw new HermesYamlError('GSKILLS_HERMES_CONFIG_UNSUPPORTED', `Unsupported ${unsup} in skills.external_dirs.`, { key: 'skills.external_dirs', line: extChild.startLine + 1 });
        }
        const restClean = stripInlineComment(extChild.headerRest);
        const matchVal = (rawVal: string) =>
          (ops.externalDir!.ownedValue && rawVal === ops.externalDir!.ownedValue) ||
          resolveHermesPath(rawVal, opts.hermesHome, env) === targetResolved;
        if (restClean && restClean !== '[]' && restClean !== '~' && restClean !== 'null') {
          const origVal = String(yaml.load(restClean, { schema: yaml.FAILSAFE_SCHEMA }) ?? '').trim();
          if (matchVal(origVal)) {
            lines.splice(extChild.startLine, 1);
            removedExternalDir = true;
          }
        } else if (!restClean) {
          const { items } = scanSequenceItems(lines, extChild, 'skills.external_dirs');
          const toRemove = items.filter((it) => matchVal(decodeScalarItem(it.rawText)));
          if (toRemove.length) {
            for (const it of [...toRemove].reverse()) {
              lines.splice(it.startLine, it.endLine - it.startLine);
            }
            removedExternalDir = true;
            if (toRemove.length === items.length) {
              // Remove now-empty external_dirs key (unless comments live under it)
              const afterScan = scanTopSections(lines).sections.get('skills');
              if (afterScan) {
                const { children: afterChildren, ordered: afterSkillKids } = scanChildSections(lines, afterScan);
                const emptyExt = afterChildren.get('external_dirs');
                if (emptyExt) {
                  const headerComment = extractInlineComment(emptyExt.headerRest);
                  const hasCommentsUnder = lines.slice(emptyExt.startLine + 1, emptyExt.contentEndLine).some((l) => l.trim().startsWith('#'));
                  if (!hasCommentsUnder && !headerComment) {
                    lines.splice(emptyExt.startLine, emptyExt.contentEndLine - emptyExt.startLine);
                  } else {
                    lines[emptyExt.startLine] = ' '.repeat(emptyExt.indent) + 'external_dirs: []' + headerComment;
                  }
                }
                // Only prune top-level skills: if no other child keys AND no comments remain inside it
                const finalScan = scanTopSections(lines).sections.get('skills');
                if (finalScan && afterSkillKids.length <= 1) {
                  const { ordered: remKids } = scanChildSections(lines, finalScan);
                  const hasRemaining = lines.slice(finalScan.startLine + 1, finalScan.contentEndLine).some((l) => l.trim().length > 0);
                  if (remKids.length === 0 && !hasRemaining) {
                    let rmStart = finalScan.startLine;
                    let rmEnd = finalScan.contentEndLine;
                    if (rmStart > 0 && lines[rmStart - 1]!.trim() === '' && rmEnd >= lines.length) rmStart--;
                    lines.splice(rmStart, rmEnd - rmStart);
                  }
                }
              }
            }
          }
        }
        // Check if skills: became empty after removing scalar external_dirs
        if (removedExternalDir && skillChildren.length === 1) {
          const finalScan = scanTopSections(lines).sections.get('skills');
          if (finalScan) {
            const { ordered: remKids } = scanChildSections(lines, finalScan);
            const hasRemaining = lines.slice(finalScan.startLine + 1, finalScan.contentEndLine).some((l) => l.trim().length > 0);
            if (remKids.length === 0 && !hasRemaining) {
              let rmStart = finalScan.startLine;
              const rmEnd = finalScan.contentEndLine;
              if (rmStart > 0 && lines[rmStart - 1]!.trim() === '' && rmEnd >= lines.length) rmStart--;
              lines.splice(rmStart, rmEnd - rmStart);
            }
          }
        }
      }
    }
  }

  // --- 2. hooks.pre_llm_call / hooks.post_tool_call ---
  if (ops.hooks) {
    const scanned = scanTopSections(lines);
    if (scanned.gbrainMarker.present || scanned.gbrainMarker.damaged) {
      // NEVER unwrap or edit inside # gbrain:turn-rule:begin ... # gbrain:turn-rule:end
      const hooksSec = scanned.sections.get('hooks');
      const hooksInsideMarker = Boolean(
        hooksSec &&
        scanned.gbrainMarker.present &&
        hooksSec.startLine >= scanned.gbrainMarker.beginLine &&
        hooksSec.startLine <= scanned.gbrainMarker.endLine,
      );
      if (hooksInsideMarker || scanned.gbrainMarker.damaged) {
        throw new HermesYamlError(
          'GSKILLS_HERMES_CONFIG_UNSUPPORTED',
          'Hermes hooks: is managed inside GBrain markers (# gbrain:turn-rule:begin/end); gskills leaves hooks: to GBrain in GBrain-managed profiles.',
          { key: 'hooks' },
        );
      }
    }

    const ownedTupleSet = new Set((ops.hooks.ownedTuples ?? []).map((t) => `${t.event}\0${t.command}`));
    const matchesOwnedHook = (event: string, cmd: string) => {
      if (ownedTupleSet.has(`${event}\0${cmd}`)) return true;
      if (ops.hooks!.action === 'remove' && !ops.hooks!.appDir) return false;
      return isGskillsHermesHookCommand(cmd, event, ops.hooks!.appDir);
    };

    if (ops.hooks.action === 'set') {
      const wanted = ops.hooks.hooks ?? [];
      if (wanted.length) {
        const snippetLines = ['hooks:'];
        const byEvent = new Map<'pre_llm_call' | 'post_tool_call', HermesHookSpec[]>();
        for (const spec of wanted) {
          const list = byEvent.get(spec.event) ?? [];
          list.push(spec);
          byEvent.set(spec.event, list);
        }
        for (const [ev, specs] of byEvent) {
          snippetLines.push(`  ${ev}:`);
          for (const s of specs) snippetLines.push(...formatHookItemLines(s, 4));
        }
        snippetParts.push(snippetLines.join('\n'));

        for (const [ev, specs] of byEvent) {
          const curScan = scanTopSections(lines);
          let hooksSec = curScan.sections.get('hooks');
          if (curScan.sections.has('<<') && !hooksSec) {
            throw new HermesYamlError(
              'GSKILLS_HERMES_CONFIG_UNSUPPORTED',
              'Refusing to append hooks: into a config.yaml containing a root YAML merge key ("<<"); use --config-plan.',
              { key: '<<' },
            );
          }
          if (!hooksSec) {
            if (lines.length > 0 && lines[lines.length - 1]!.trim() !== '') lines.push('');
            lines.push('hooks:', `  ${ev}:`, ...specs.flatMap((s) => formatHookItemLines(s, 4)));
            for (const s of specs) hooksAdded.push({ event: s.event, command: s.command, matcher: s.matcher, timeout: s.timeout });
            continue;
          }
          const hUnsup = hasUnsupportedToken(hooksSec.headerRest);
          if (hUnsup) {
            throw new HermesYamlError('GSKILLS_HERMES_CONFIG_UNSUPPORTED', `Unsupported ${hUnsup} on hooks: section.`, { key: 'hooks' });
          }
          const hRest = stripInlineComment(hooksSec.headerRest);
          const hooksComment = extractInlineComment(hooksSec.headerRest);
          if (hRest === '{}' || hRest === '~' || hRest === 'null') {
            lines.splice(hooksSec.startLine, 1, `hooks:${hooksComment}`, `  ${ev}:`, ...specs.flatMap((s) => formatHookItemLines(s, 4)));
            for (const s of specs) hooksAdded.push({ event: s.event, command: s.command, matcher: s.matcher, timeout: s.timeout });
            continue;
          }
          if (hRest) {
            throw new HermesYamlError('GSKILLS_HERMES_CONFIG_REFUSED', 'Hermes config.yaml "hooks" key must be a YAML mapping.', { key: 'hooks' });
          }
          const { children, childIndent } = scanChildSections(lines, hooksSec);
          if (children.has('<<')) {
            throw new HermesYamlError(
              'GSKILLS_HERMES_CONFIG_UNSUPPORTED',
              'Refusing to edit hooks section containing a YAML merge key ("<<"); use --config-plan.',
              { key: 'hooks.<<' },
            );
          }
          const evChild = children.get(ev);
          const pad = ' '.repeat(childIndent);
          if (!evChild) {
            lines.splice(hooksSec.contentEndLine, 0, `${pad}${ev}:`, ...specs.flatMap((s) => formatHookItemLines(s, childIndent + 2)));
            for (const s of specs) hooksAdded.push({ event: s.event, command: s.command, matcher: s.matcher, timeout: s.timeout });
            continue;
          }
          const evUnsup = hasUnsupportedToken(evChild.headerRest);
          if (evUnsup) {
            throw new HermesYamlError('GSKILLS_HERMES_CONFIG_UNSUPPORTED', `Unsupported ${evUnsup} in hooks.${ev} (line ${evChild.startLine + 1}). Convert hooks.${ev} to a block sequence.`, { key: `hooks.${ev}`, line: evChild.startLine + 1 });
          }
          const evRest = stripInlineComment(evChild.headerRest);
          const evComment = extractInlineComment(evChild.headerRest);
          if (evRest === '[]' || evRest === '~' || evRest === 'null') {
            lines.splice(evChild.startLine, 1, `${pad}${ev}:${evComment}`, ...specs.flatMap((s) => formatHookItemLines(s, childIndent + 2)));
            for (const s of specs) hooksAdded.push({ event: s.event, command: s.command, matcher: s.matcher, timeout: s.timeout });
            continue;
          }
          if (evRest) {
            throw new HermesYamlError('GSKILLS_HERMES_CONFIG_UNSUPPORTED', `Unsupported scalar value on hooks.${ev} (line ${evChild.startLine + 1}).`, { key: `hooks.${ev}`, line: evChild.startLine + 1 });
          }
          const { items, seqIndent } = scanSequenceItems(lines, evChild, `hooks.${ev}`);
          // Remove any existing gskills-owned entries for this event, checking if identical already exists
          const existingOwned = items.filter((it) => {
            const p = parseHookItem(it.rawText);
            return Boolean(p?.command && matchesOwnedHook(ev, p.command));
          });
          const desiredLines = specs.flatMap((s) => formatHookItemLines(s, seqIndent));
          const alreadyIdentical =
            existingOwned.length === specs.length &&
            existingOwned.every((it, idx) => {
              const p = parseHookItem(it.rawText);
              const want = specs[idx]!;
              return p?.command === want.command && (p.matcher ?? undefined) === (want.matcher ?? undefined) && (p.timeout ?? undefined) === (want.timeout ?? undefined);
            });
          if (alreadyIdentical) continue;

          if (existingOwned.length) {
            // Replace first owned entry in place, delete extra owned entries
            for (const extra of existingOwned.slice(1).reverse()) {
              const p = parseHookItem(extra.rawText);
              if (p?.command) hooksRemoved.push({ event: ev, command: p.command });
              lines.splice(extra.startLine, extra.endLine - extra.startLine);
            }
            const first = existingOwned[0]!;
            const prevP = parseHookItem(first.rawText);
            if (prevP?.command) hooksRemoved.push({ event: ev, command: prevP.command });
            lines.splice(first.startLine, first.endLine - first.startLine, ...desiredLines);
          } else {
            const insertAt = items.length ? items[items.length - 1]!.endLine : evChild.startLine + 1;
            lines.splice(insertAt, 0, ...desiredLines);
          }
          for (const s of specs) hooksAdded.push({ event: s.event, command: s.command, matcher: s.matcher, timeout: s.timeout });
        }
      }
    } else if (ops.hooks.action === 'remove') {
      const targetEvents: Array<'pre_llm_call' | 'post_tool_call'> = ['pre_llm_call', 'post_tool_call'];
      for (const ev of targetEvents) {
        const curScan = scanTopSections(lines);
        const hooksSec = curScan.sections.get('hooks');
        if (!hooksSec) break;
        const hUnsup = hasUnsupportedToken(hooksSec.headerRest);
        if (hUnsup) {
          throw new HermesYamlError('GSKILLS_HERMES_CONFIG_UNSUPPORTED', `Unsupported ${hUnsup} on hooks: section.`, { key: 'hooks' });
        }
        const { children } = scanChildSections(lines, hooksSec);
        const evChild = children.get(ev);
        if (!evChild) continue;
        const evUnsup = hasUnsupportedToken(evChild.headerRest);
        if (evUnsup) {
          throw new HermesYamlError('GSKILLS_HERMES_CONFIG_UNSUPPORTED', `Unsupported ${evUnsup} in hooks.${ev}.`, { key: `hooks.${ev}`, line: evChild.startLine + 1 });
        }
        const evRest = stripInlineComment(evChild.headerRest);
        if (evRest) continue;
        const { items } = scanSequenceItems(lines, evChild, `hooks.${ev}`);
        const toRemove = items.filter((it) => {
          const p = parseHookItem(it.rawText);
          return Boolean(p?.command && matchesOwnedHook(ev, p.command));
        });
        if (!toRemove.length) continue;
        for (const it of [...toRemove].reverse()) {
          const p = parseHookItem(it.rawText);
          if (p?.command) hooksRemoved.push({ event: ev, command: p.command });
          lines.splice(it.startLine, it.endLine - it.startLine);
        }
        // Only prune empty event key if zero items remain AND no user comments remain under it
        if (toRemove.length === items.length) {
          const afterHooks = scanTopSections(lines).sections.get('hooks');
          if (afterHooks) {
            const { children: afterChildren } = scanChildSections(lines, afterHooks);
            const emptyEv = afterChildren.get(ev);
            if (emptyEv) {
              const hasCommentsUnder = lines.slice(emptyEv.startLine + 1, emptyEv.contentEndLine).some((l) => l.trim().startsWith('#'));
              if (!hasCommentsUnder) {
                lines.splice(emptyEv.startLine, emptyEv.contentEndLine - emptyEv.startLine);
              }
            }
          }
        }
      }
      // Only prune top-level hooks: if NO other hook events AND NO non-event keys (output_spill, outbound, ...) AND no comments remain inside hooks:
      const finalHooks = scanTopSections(lines).sections.get('hooks');
      if (finalHooks && hooksRemoved.length > 0) {
        const { ordered: remKids } = scanChildSections(lines, finalHooks);
        const hasRemaining = lines.slice(finalHooks.startLine + 1, finalHooks.contentEndLine).some((l) => l.trim().length > 0);
        if (remKids.length === 0 && !hasRemaining) {
          let rmStart = finalHooks.startLine;
          const rmEnd = finalHooks.contentEndLine;
          if (rmStart > 0 && lines[rmStart - 1]!.trim() === '' && rmEnd >= lines.length) rmStart--;
          lines.splice(rmStart, rmEnd - rmStart);
        }
      }
    }
  }

  // Clean trailing empty lines only if the whole file became empty
  const allBlank = lines.every((l) => l.trim() === '');
  if (allBlank && originalLines.length === 0) lines = [];

  const nextBody = lines.length === 0 ? '' : lines.join(eol) + (hadTrailingNewline || lines.length !== originalLines.length ? eol : '');
  const nextText = (hasBom ? '\uFEFF' : '') + nextBody;
  const changed = nextText !== rawText;

  // --- 3. Post-edit lossless & structural verification ---
  if (changed) {
    // (a) Valid YAML parse with zero duplicate keys
    parseYamlRootStrict(nextText);
    // (b) Re-scan with our AST scanner (verifies zero duplicate top/child keys)
    const postClean = nextText.startsWith('\uFEFF') ? nextText.slice(1) : nextText;
    const postLines = postClean.length === 0 ? [] : postClean.replace(/\r?\n$/, '').split(/\r?\n/);
    const postScan = scanTopSections(postLines);
    // (c) Verify GBrain turn-rule marker block remained 100% byte-identical
    if (gbrainSliceBefore !== null) {
      const postSlice = postScan.gbrainMarker.present
        ? postLines.slice(postScan.gbrainMarker.beginLine, postScan.gbrainMarker.endLine + 1).join('\n')
        : null;
      if (postSlice !== gbrainSliceBefore) {
        throw new HermesYamlError('GSKILLS_HERMES_CONFIG_REFUSED', 'Internal verification failed: GBrain marker block changed unexpectedly.');
      }
    }
    // (d) Verify targeted mutations landed in post-edit inspection
    const postInspect = inspectHermesConfigText(nextText, { hermesHome: opts.hermesHome, env });
    if (!postInspect.valid) {
      throw new HermesYamlError('GSKILLS_HERMES_CONFIG_REFUSED', `Post-edit verification failed: ${postInspect.error?.message ?? 'invalid YAML'}`);
    }
    if (ops.externalDir?.action === 'add') {
      const wantResolved = resolveHermesPath(ops.externalDir.dir, opts.hermesHome, env);
      if (!postInspect.externalDirs.some((d) => d.resolved === wantResolved)) {
        throw new HermesYamlError('GSKILLS_HERMES_CONFIG_REFUSED', 'Post-edit verification failed: skills.external_dirs missing expected path.');
      }
    }
    if (ops.hooks?.action === 'set') {
      for (const want of ops.hooks.hooks ?? []) {
        if (!postInspect.hooks.some((h) => h.event === want.event && h.command === want.command)) {
          throw new HermesYamlError('GSKILLS_HERMES_CONFIG_REFUSED', `Post-edit verification failed: hooks.${want.event} missing expected entry.`);
        }
      }
    }
  }

  return {
    changed,
    text: nextText,
    addedExternalDir,
    externalDirValue,
    removedExternalDir,
    hooksAdded,
    hooksRemoved,
    snippet: snippetParts.join('\n\n'),
  };
}

/**
 * Atomic CAS file editor for Hermes config.yaml.
 * Checks symlinks, size cap, managed mode, and retries up to maxRetries on concurrent modification.
 */
export function editHermesConfigFile(
  configPath: string,
  ops: HermesConfigOps,
  opts: {
    hermesHome?: string;
    env?: NodeJS.ProcessEnv;
    managedDirs?: readonly string[];
    dryRun?: boolean;
    maxRetries?: number;
    /** Test hook invoked right before CAS re-check and atomic rename. */
    onBeforeCommit?: (attempt: number) => void;
  } = {},
): HermesConfigEditResult {
  const env = opts.env ?? process.env;
  const hermesHome = opts.hermesHome ?? dirname(configPath);
  const maxRetries = opts.maxRetries ?? 3;

  const touchedKeys: Array<'skills.external_dirs' | 'hooks.pre_llm_call' | 'hooks.post_tool_call'> = [];
  if (ops.externalDir) touchedKeys.push('skills.external_dirs');
  if (ops.hooks) {
    touchedKeys.push('hooks.pre_llm_call', 'hooks.post_tool_call');
  }

  if (!opts.dryRun) {
    const managed = checkHermesManagedConfig(hermesHome, { env, managedDirs: opts.managedDirs, touchedKeys });
    if (managed.managed) {
      throw new HermesYamlError('GSKILLS_HERMES_CONFIG_MANAGED', managed.detail ?? 'Hermes config.yaml is managed.', {
        reason: managed.reason,
        managedFile: managed.managedFile,
        lockedKeys: managed.lockedKeys,
      });
    }
  }

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    let beforeStat: ReturnType<typeof lstatSync> | null = null;
    try {
      beforeStat = lstatSync(configPath);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new HermesYamlError('GSKILLS_HERMES_CONFIG_REFUSED', `Cannot access ${configPath}: ${(e as Error).message}`);
      }
    }
    if (beforeStat) {
      if (beforeStat.isSymbolicLink() || !beforeStat.isFile()) {
        throw new HermesYamlError('GSKILLS_HERMES_CONFIG_REFUSED', `Refusing to edit ${configPath}: symbolic links and non-regular files are not supported.`);
      }
      if (beforeStat.size > HERMES_CONFIG_MAX_BYTES) {
        throw new HermesYamlError('GSKILLS_HERMES_CONFIG_REFUSED', `Refusing to edit ${configPath}: file exceeds 1 MiB safety limit.`);
      }
    }

    const beforeBuf = beforeStat ? readFileSync(configPath) : null;
    const beforeHash = beforeBuf ? sha256(beforeBuf) : null;
    const beforeText = beforeBuf ? beforeBuf.toString('utf8') : '';

    const spliced = spliceHermesConfigText(beforeText, ops, { hermesHome, env });
    if (!spliced.changed || opts.dryRun) {
      return { ...spliced, beforeText: beforeStat ? beforeText : null, afterText: spliced.text, configPath, written: false };
    }

    opts.onBeforeCommit?.(attempt);

    // CAS check: re-stat and re-hash before atomic write + rename
    let nowStat: ReturnType<typeof lstatSync> | null = null;
    try {
      nowStat = lstatSync(configPath);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
    if (nowStat && (nowStat.isSymbolicLink() || !nowStat.isFile())) {
      throw new HermesYamlError('GSKILLS_HERMES_CONFIG_REFUSED', `${configPath} changed into a symbolic link or non-regular file during edit.`);
    }
    const nowHash = nowStat ? sha256(readFileSync(configPath)) : null;
    if (nowHash !== beforeHash || (beforeStat && nowStat && (nowStat.ino !== beforeStat.ino || nowStat.size !== beforeStat.size || nowStat.mode !== beforeStat.mode))) {
      if (attempt < maxRetries) continue;
      throw new HermesYamlError(
        'GSKILLS_HERMES_CONFIG_CONFLICT',
        `${configPath} was modified concurrently by another process after ${maxRetries} retries.`,
        { configPath, retries: maxRetries },
      );
    }

    const dir = dirname(configPath);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const mode = beforeStat ? beforeStat.mode & 0o777 : 0o600;
    const tmp = join(dir, `.config.yaml.gskills-tmp-${process.pid}-${randomBytes(6).toString('hex')}`);
    try {
      const fd = openSync(tmp, 'wx', mode);
      try {
        writeSync(fd, spliced.text, null, 'utf8');
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      try { chmodSync(tmp, mode); } catch { /* best-effort on non-POSIX */ }
      renameSync(tmp, configPath);
      try {
        const dirFd = openSync(dir, 'r');
        try { fsyncSync(dirFd); } finally { closeSync(dirFd); }
      } catch { /* best-effort directory fsync */ }
    } catch (e) {
      rmSync(tmp, { force: true });
      throw e;
    }

    return { ...spliced, beforeText: beforeStat ? beforeText : null, afterText: spliced.text, configPath, written: true };
  }

  throw new HermesYamlError('GSKILLS_HERMES_CONFIG_CONFLICT', `${configPath} could not be updated due to concurrent modifications.`, { configPath, retries: maxRetries });
}
