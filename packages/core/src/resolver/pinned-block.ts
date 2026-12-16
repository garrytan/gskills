/**
 * pinned-block.ts — renders an operator's pinned skills
 * (`skills.resolver.pins.<catalog>`, written by `gbrain skills pin`,
 * src/core/setup/skill-pins.ts) against a built catalog's index. It reads
 * no config and writes nothing, so the hook lane's worker (hook-worker.ts)
 * renders the Claude Code and Codex SessionStart block with it without the
 * setup module graph.
 *
 * Each pin is a skill id that must be in the catalog's index and an optional
 * trigger-first line (one line, at most PIN_LINE_MAX characters, no angle
 * brackets). Rendering drops any pin the catalog no longer holds and reports
 * it, so an unknown name never reaches the model, and cuts the block at whole
 * lines to PIN_BLOCK_TOKEN_CAP. The same pins always render the same bytes,
 * which keeps the host's prompt cache warm.
 */
import { estimateTokens, loadLine, OPENCLAW_SKILL_DIR_NOTE, quoted, SKILL_DIR_FOOTER_NOTE, SKILL_DIR_FOOTER_NOTE_NATIVE, type Harness } from './block.js';
import { realpathSync } from 'node:fs';
import { sep } from 'node:path';
import { IndexReader } from './index-format.js';
import { catalogFile, validCatalogName } from './paths.js';
import { canonicalPluginSkillId } from './sources.js';

export const PIN_LINE_MAX = 100;
export const PIN_BLOCK_TOKEN_CAP = 600;

/** The OpenClaw session classes a pin shows in: the owner's own sessions (the default) and conversations (groups, channels, other people's DMs). */
export type PinClass = 'owner' | 'conversation';
export const PIN_CLASSES: readonly PinClass[] = ['owner', 'conversation'];
/** brief: OpenClaw shows the pin once per owner session (the session-start brief) instead of on every turn. */
export interface Pin { name: string; line?: string; classes?: PinClass[]; brief?: true }
export interface PinnedBlock { block: string; tokens: number; ids: string[]; unknown: string[]; cut: string[] }

/** Why a pin is not valid as written, or null. */
export function pinProblem(pin: Pin): string | null {
  if (!pin.name || pin.name.length > 256 || /[\u0000-\u001f\u007f<>]/.test(pin.name)) return 'the skill name must be 1-256 visible characters with no < or >';
  if (pin.line !== undefined && (pin.line.length === 0 || pin.line.length > PIN_LINE_MAX || /[\u0000-\u001f\u007f<>]/.test(pin.line))) return `--line must be one line of 1-${PIN_LINE_MAX} characters with no < or >`;
  return null;
}

/** One catalog's stored pins, in the operator's order; malformed entries are skipped. */
export function parsePins(raw: unknown): Pin[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((p): Pin[] => {
    if (!p || typeof p !== 'object') return [];
    const { name, line, classes, brief } = p as { name?: unknown; line?: unknown; classes?: unknown; brief?: unknown };
    if (typeof name !== 'string') return [];
    const cls = Array.isArray(classes) ? PIN_CLASSES.filter((c) => classes.includes(c)) : [];
    const pin: Pin = { name, ...(typeof line === 'string' ? { line } : {}), ...(cls.length && (cls.length !== 1 || cls[0] !== 'owner') ? { classes: cls } : {}), ...(brief === true ? { brief: true as const } : {}) };
    return pinProblem(pin) ? [] : [pin];
  });
}

/** The skill ids a built catalog holds, or null when it has no readable index. */
export function catalogSkillIds(home: string, catalog: string): Set<string> | null {
  const paths = catalogSkillPaths(home, catalog);
  return paths ? new Set(paths.keys()) : null;
}

/** Each skill id a built catalog holds with its SKILL.md path ('' when the index has none), or null when it has no readable index. */
export function catalogSkillPaths(home: string, catalog: string): Map<string, string> | null {
  return catalogSkills(home, catalog)?.paths ?? null;
}

/** A built catalog's skill paths, `audience: owner` ids, and optional composed child ids, or null when it has no readable index. */
export function catalogSkills(home: string, catalog: string): { paths: Map<string, string>; ownerOnly: Set<string>; composes: Map<string, string[]>; requiredComposes: Map<string, string[]>; canonicalIds: Map<string, string> } | null {
  if (!validCatalogName(catalog)) return null;
  let ix: IndexReader | null = null;
  try {
    ix = IndexReader.openMeta(catalogFile(home, catalog, 'index.bin'));
    const paths = new Map<string, string>();
    const ownerOnly = new Set<string>();
    const composes = new Map<string, string[]>();
    const requiredComposes = new Map<string, string[]>();
    const canonicalIds = new Map<string, string>();
    for (let d = 0; d < ix.n; d++) {
      const m = ix.meta(d);
      paths.set(m.id, m.path ?? '');
      if (m.aud) ownerOnly.add(m.id);
      const canon = canonicalPluginSkillId(m);
      if (canon) canonicalIds.set(m.id, canon);
      if (m.cmp?.length) {
        composes.set(m.id, m.cmp.map(c => c.id));
        const req = m.cmp.filter(c => c.req === 1).map(c => c.id);
        if (req.length) requiredComposes.set(m.id, req);
      }
    }
    return { paths, ownerOnly, composes, requiredComposes, canonicalIds };
  } catch { return null; } finally { ix?.close(); }
}

/**
 * The pinned block for one harness. With `known` set, a pin the catalog does
 * not hold is left out and listed in `unknown`; with null (no index yet)
 * nothing renders, because an unchecked name must never reach the model.
 * With paths, each line also names the skill's SKILL.md, for a harness
 * that loads a skill by reading its file. With brief, it renders OpenClaw's
 * once-per-session list (<session_brief>) instead of the every-turn block.
 */
function isHostShadowedId(id: string, shadowed?: ReadonlySet<string>): boolean {
  if (!shadowed?.size) return false;
  if (shadowed.has(id)) return true;
  if (id.startsWith('gsk:') && shadowed.has(id.slice(4))) return true;
  if (!id.includes(':') && shadowed.has(`gsk:${id}`)) return true;
  return false;
}

export function renderPinnedBlock(pins: readonly Pin[], opts: { harness?: string; known: Set<string> | null; cap?: number; paths?: ReadonlyMap<string, string>; readRoot?: string; pathRouted?: boolean; brief?: boolean; pinClass?: PinClass; ownerOnly?: ReadonlySet<string>; hostShadowed?: ReadonlySet<string>; composes?: ReadonlyMap<string, readonly string[]>; requiredComposes?: ReadonlyMap<string, readonly string[]> }): PinnedBlock {
  const cap = opts.cap ?? PIN_BLOCK_TOKEN_CAP;
  if (!opts.known) return { block: '', tokens: 0, ids: [], unknown: pins.map((p) => p.name), cut: [] };
  const nonOwner = opts.pinClass === 'conversation';
  const isOwnerOnly = (id: string, parentNs?: string): boolean => {
    if (!opts.ownerOnly?.size) return false;
    if (opts.ownerOnly.has(id)) return true;
    const colon = id.indexOf(':');
    if (colon > 0) {
      if (id.startsWith('gsk:') && opts.ownerOnly.has(id.slice(4))) return true;
      return false;
    }
    if (parentNs && opts.ownerOnly.has(`${parentNs}:${id}`)) return true;
    if (opts.ownerOnly.has(`gsk:${id}`)) return true;
    // Fail closed if bare ref matches an owner-only skill in any namespace and is not explicitly a known non-owner bare skill.
    if (!opts.known?.has(id)) {
      const suffix = `:${id}`;
      for (const ownerId of opts.ownerOnly) {
        if (ownerId.endsWith(suffix)) return true;
      }
    }
    return false;
  };
  const isDepHostShadowed = (dep: string, parentNs?: string): boolean => {
    if (!opts.hostShadowed?.size) return false;
    if (dep.includes(':')) return isHostShadowedId(dep, opts.hostShadowed);
    if (parentNs && parentNs !== 'gsk') {
      if (opts.known?.has(`${parentNs}:${dep}`) || !opts.known?.has(dep)) return false;
    }
    return isHostShadowedId(dep, opts.hostShadowed);
  };
  const reqMap = opts.requiredComposes;
  const resolveNextKey = (dep: string, parentNs?: string): string | null => {
    if (!reqMap) return null;
    if (dep.includes(':')) {
      if (reqMap.has(dep)) return dep;
      if (dep.startsWith('gsk:')) {
        const bare = dep.slice(4);
        if (reqMap.has(bare)) return bare;
      }
      return null;
    }
    if (parentNs && parentNs !== 'gsk') {
      const sameNs = `${parentNs}:${dep}`;
      if (reqMap.has(sameNs)) return sameNs;
      if (opts.known?.has(sameNs)) return null;
    } else if (parentNs === 'gsk') {
      if (reqMap.has(`gsk:${dep}`)) return `gsk:${dep}`;
    }
    if (reqMap.has(dep)) return dep;
    if (!parentNs && reqMap.has(`gsk:${dep}`)) return `gsk:${dep}`;
    return null;
  };
  const hasShadowedRequiredDep = (p: Pin): boolean => {
    if (!opts.hostShadowed?.size || !reqMap?.size) return false;
    const visited = new Set<string>([p.name]);
    const stack: string[] = [p.name];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      const curNs = cur.includes(':') ? cur.slice(0, cur.indexOf(':')) : undefined;
      for (const d of reqMap.get(cur) ?? []) {
        if (isDepHostShadowed(d, curNs)) return true;
        const nextKey = resolveNextKey(d, curNs);
        if (nextKey && !visited.has(nextKey)) {
          visited.add(nextKey);
          stack.push(nextKey);
        }
      }
    }
    return false;
  };
  const visible = (p: Pin) => opts.known!.has(p.name) && !isHostShadowedId(p.name, opts.hostShadowed) && !hasShadowedRequiredDep(p) && !(nonOwner && isOwnerOnly(p.name));
  const valid = pins.filter(visible);
  const unknown = pins.filter((p) => !opts.known!.has(p.name)).map((p) => p.name);
  const lines = valid.map((p) => {
    const parentNs = p.name.includes(':') ? p.name.slice(0, p.name.indexOf(':')) : undefined;
    const rawDeps = opts.composes?.get(p.name) ?? [];
    const unshadowedDeps = rawDeps.filter((d) => !isDepHostShadowed(d, parentNs));
    const safeDeps = nonOwner ? unshadowedDeps.filter((d) => !isOwnerOnly(d, parentNs)) : unshadowedDeps;
    const depPart = safeDeps.length ? ` composes: [${safeDeps.map(quoted).join(',')}]` : '';
    return `- id: ${quoted(p.name)}${p.line ? ` when: ${quoted(p.line)}` : ''}${opts.paths?.get(p.name) ? ` path: ${quoted(opts.paths.get(p.name)!)}` : ''}${depPart}`;
  });
  const anyPath = valid.some((p) => Boolean(opts.paths?.get(p.name)));
  const pathed = opts.harness === 'claude-code' && !opts.pathRouted && anyPath;
  const dirNote = opts.harness === 'openclaw' ? OPENCLAW_SKILL_DIR_NOTE : (anyPath ? SKILL_DIR_FOOTER_NOTE : SKILL_DIR_FOOTER_NOTE_NATIVE);
  const head = `${opts.brief ? 'Skills for this session, chosen by this agent\'s operator, whether or not a skill list shows them.' : 'Always-available skills, chosen by this agent\'s operator, whether or not a skill list shows them.'} ${loadLine(opts.harness, undefined, { readRoot: opts.readRoot, paths: valid.map((p) => opts.paths?.get(p.name)), pathRouted: opts.pathRouted })} ${dirNote}${pathed ? ' A skill listed with a path is outside Claude Code\'s skills folder: read the SKILL.md at its path instead.' : ''}`;
  const tag = opts.brief ? 'session_brief' : 'pinned_skills';
  const wrap = (body: string[]) => [`<${tag}>`, head, ...body, `</${tag}>`].join('\n');
  const kept: number[] = [];
  lines.forEach((line, i) => { if (estimateTokens(wrap([...kept.map((k) => lines[k]), line])) <= cap) kept.push(i); });
  if (!kept.length) return { block: '', tokens: 0, ids: [], unknown, cut: valid.map((p) => p.name) };
  const block = wrap(kept.map((k) => lines[k]));
  return { block, tokens: estimateTokens(block), ids: kept.map((k) => valid[k].name), unknown, cut: valid.filter((_, i) => !kept.includes(i)).map((p) => p.name) };
}

/**
 * The pinned block the Claude Code and Codex hook lane prints at SessionStart, from <harness>-user's pins; Codex's lines
 * also name each SKILL.md, as its load line opens the file. A Claude Code pin from a configured extra directory names its
 * SKILL.md too, because the Skill tool loads only skills in Claude Code's own skills folder.
 */
export function sessionStartPinnedBlock(
  home: string,
  harness: Harness,
  pins: readonly Pin[],
  dir: string,
  opts: { pathRouted?: boolean; catalog?: string; hostShadowed?: readonly string[] } = {},
): PinnedBlock {
  const catalog = opts.catalog ?? (harness === 'pi' ? 'gskills-pi-user' : `${harness}-user`);
  const cat = catalogSkills(home, catalog);
  const paths = cat?.paths ?? null;
  const hostShadowed = opts.hostShadowed?.length ? new Set(opts.hostShadowed) : undefined;
  const reqComp = hostShadowed && cat ? cat.requiredComposes : undefined;
  if (harness === 'claude-code' && !opts.pathRouted) {
    const native = (() => { try { return realpathSync(dir); } catch { return dir; } })() + sep;
    const outside = paths ? new Map([...paths].filter(([, path]) => path && !path.startsWith(native))) : null;
    return renderPinnedBlock(pins, { harness, known: paths ? new Set(paths.keys()) : null, ...(outside?.size ? { paths: outside } : {}), ...(hostShadowed ? { hostShadowed } : {}), ...(reqComp ? { requiredComposes: reqComp } : {}) });
  }
  return renderPinnedBlock(pins, {
    harness,
    known: paths ? new Set(paths.keys()) : null,
    ...(paths ? { paths } : {}),
    ...(opts.pathRouted ? { pathRouted: true } : {}),
    ...(hostShadowed ? { hostShadowed } : {}),
    ...(reqComp ? { requiredComposes: reqComp } : {}),
  });
}
