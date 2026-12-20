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
import { estimateTokens, LESSON_CITE_FOOTER, loadLine, OPENCLAW_SKILL_DIR_NOTE, quoted, SKILL_DIR_FOOTER_NOTE, SKILL_DIR_FOOTER_NOTE_NATIVE, type Harness } from './block.js';
import { evaluateLessonBoundary, loadRevocationStore, type CallerScope, type RevocationSnapshot } from './lesson-policy.js';
import { realpathSync } from 'node:fs';
import { sep } from 'node:path';
import { readReceipt } from './catalog-files.js';
import { classifySkillTrust, isHostShadowedId, isMarketplaceDisambiguatedRecord } from './host-shadowed.js';
import { IndexReader, type SkillMeta } from './index-format.js';
import { catalogFile, CLAUDE_PLUGINS_CATALOG, validCatalogName } from './paths.js';
import { canonicalPluginSkillId, createDisabledClaudePluginChecker, expandStockSkillIds, isShadowedByLivePluginSibling, readDisabledClaudePlugins } from './sources.js';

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

/** A built catalog's skill paths, `audience: owner` ids, composed child ids, required composed child ids, canonical plugin ids, and metadata, or null when it has no readable index. */
export function catalogSkills(home: string, catalog: string): { paths: Map<string, string>; ownerOnly: Set<string>; composes: Map<string, string[]>; requiredComposes: Map<string, string[]>; canonicalIds: Map<string, string>; metas: Map<string, SkillMeta> } | null {
  if (!validCatalogName(catalog)) return null;
  let ix: IndexReader | null = null;
  try {
    ix = IndexReader.openMeta(catalogFile(home, catalog, 'index.bin'));
    const paths = new Map<string, string>();
    const ownerOnly = new Set<string>();
    const composes = new Map<string, string[]>();
    const requiredComposes = new Map<string, string[]>();
    const canonicalIds = new Map<string, string>();
    const metas = new Map<string, SkillMeta>();
    for (let d = 0; d < ix.n; d++) {
      const m = ix.meta(d);
      paths.set(m.id, m.path ?? '');
      metas.set(m.id, m);
      if (m.aud) ownerOnly.add(m.id);
      const canon = canonicalPluginSkillId(m);
      if (canon) canonicalIds.set(m.id, canon);
      if (m.cmp?.length) {
        composes.set(m.id, m.cmp.map(c => c.id));
        const req = m.cmp.filter(c => c.req === 1).map(c => c.id);
        if (req.length) requiredComposes.set(m.id, req);
      }
    }
    return { paths, ownerOnly, composes, requiredComposes, canonicalIds, metas };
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
export function renderPinnedBlock(pins: readonly Pin[], opts: { harness?: string; known: Set<string> | null; depKnown?: ReadonlySet<string> | null; cap?: number; paths?: ReadonlyMap<string, string>; readRoot?: string; pathRouted?: boolean; brief?: boolean; pinClass?: PinClass; ownerOnly?: ReadonlySet<string>; hostShadowed?: ReadonlySet<string>; untrustedIds?: ReadonlySet<string>; depUntrustedIds?: ReadonlySet<string>; composes?: ReadonlyMap<string, readonly string[]>; requiredComposes?: ReadonlyMap<string, readonly string[]>; canonicalIds?: ReadonlyMap<string, string>; lessonRevs?: ReadonlyMap<string, string>; vaultedIds?: ReadonlySet<string>; lessonDenied?: ReadonlySet<string> }): PinnedBlock {
  const cap = opts.cap ?? PIN_BLOCK_TOKEN_CAP;
  if (!opts.known) return { block: '', tokens: 0, ids: [], unknown: pins.map((p) => p.name), cut: [] };
  const nonOwner = opts.pinClass === 'conversation';
  const depKnown = opts.depKnown ?? opts.known;
  const untrustedIds = opts.untrustedIds;
  const depUntrustedIds = opts.depUntrustedIds ?? opts.untrustedIds;
  const canonOf = (id: string): string | null =>
    opts.canonicalIds !== undefined
      ? (opts.canonicalIds.get(id) ?? null)
      : canonicalPluginSkillId({ id, name: '' });
  const rawNsOf = (id: string): string | undefined => {
    const col = id.indexOf(':');
    return col > 0 ? id.slice(0, col) : undefined;
  };
  const bareNsOf = (id: string): string | undefined => {
    const canon = canonOf(id);
    if (canon) {
      const col = canon.indexOf(':');
      if (col > 0) return canon.slice(0, col);
    }
    const raw = rawNsOf(id);
    if (!raw) return undefined;
    if (opts.canonicalIds !== undefined) return raw;
    const at = raw.indexOf('@');
    return at > 0 ? raw.slice(0, at) : raw;
  };
  const expandedShadowed = opts.hostShadowed?.size ? expandStockSkillIds(opts.hostShadowed) : undefined;
  if (expandedShadowed && opts.hostShadowed && opts.canonicalIds?.size) {
    for (const s of opts.hostShadowed) {
      if (depUntrustedIds?.has(s) || untrustedIds?.has(s)) continue;
      const sc = opts.canonicalIds.get(s);
      if (sc) {
        expandedShadowed.add(sc);
        if (sc.startsWith('gsk:')) expandedShadowed.add(sc.slice(4));
      }
    }
  }
  const depKnownByCanon = new Set<string>();
  for (const k of depKnown) {
    const c = canonOf(k);
    if (c) depKnownByCanon.add(c);
  }
  const ownerByCanon = new Set<string>();
  if (opts.ownerOnly?.size) {
    for (const o of opts.ownerOnly) {
      const c = canonOf(o);
      if (c) ownerByCanon.add(c);
    }
  }
  const isOwnerOnly = (id: string, parentId?: string): boolean => {
    if (!opts.ownerOnly?.size) return false;
    if (opts.ownerOnly.has(id) || ownerByCanon.has(id)) return true;
    const idCanon = canonOf(id);
    if (idCanon && (opts.ownerOnly.has(idCanon) || ownerByCanon.has(idCanon))) return true;
    const colon = id.indexOf(':');
    if (colon > 0) {
      const eff = idCanon ?? id;
      if (eff.startsWith('gsk:') && opts.ownerOnly.has(eff.slice(4))) return true;
      return false;
    }
    const rawNs = parentId ? rawNsOf(parentId) : undefined;
    const bareNs = parentId ? bareNsOf(parentId) : undefined;
    if (rawNs && opts.ownerOnly.has(`${rawNs}:${id}`)) return true;
    if (bareNs && (opts.ownerOnly.has(`${bareNs}:${id}`) || ownerByCanon.has(`${bareNs}:${id}`))) return true;
    if (opts.ownerOnly.has(`gsk:${id}`) || ownerByCanon.has(`gsk:${id}`)) return true;
    // Fail closed if bare ref matches an owner-only skill in any namespace and is not explicitly a known non-owner bare skill.
    if (!opts.known?.has(id)) {
      const suffix = `:${id}`;
      for (const ownerId of opts.ownerOnly) {
        if (ownerId.endsWith(suffix)) return true;
      }
    }
    return false;
  };
  const hasKnownInNs = (rawNs: string | undefined, bareNs: string | undefined, dep: string): boolean => {
    if (rawNs && depKnown.has(`${rawNs}:${dep}`)) return true;
    if (bareNs && (depKnown.has(`${bareNs}:${dep}`) || depKnownByCanon.has(`${bareNs}:${dep}`))) return true;
    return false;
  };
  const isDepHostShadowed = (dep: string, parentId?: string, parentUntrusted?: ReadonlySet<string>): boolean => {
    if (!expandedShadowed?.size) return false;
    if (parentId && parentUntrusted?.has(parentId)) return false;
    if (dep.includes(':')) {
      return isHostShadowedId(dep, expandedShadowed, opts.canonicalIds);
    }
    const rawNs = parentId ? rawNsOf(parentId) : undefined;
    const bareNs = parentId ? bareNsOf(parentId) : undefined;
    if (bareNs && bareNs !== 'gsk') {
      if (hasKnownInNs(rawNs, bareNs, dep) || !depKnown.has(dep)) return false;
    }
    return isHostShadowedId(dep, expandedShadowed, opts.canonicalIds);
  };
  const reqMap = opts.requiredComposes;
  const isTrustedReq = (k: string): boolean => Boolean(reqMap?.has(k) && !depUntrustedIds?.has(k));
  const isTrustedKnown = (k: string): boolean => depKnown.has(k) && !depUntrustedIds?.has(k);
  const trustedDepKnownByCanon = new Set<string>();
  for (const k of depKnown) {
    if (depUntrustedIds?.has(k)) continue;
    const c = canonOf(k);
    if (c) trustedDepKnownByCanon.add(c);
  }
  const trustedReqByCanon = new Map<string, string[]>();
  if (reqMap?.size) {
    for (const k of reqMap.keys()) {
      if (depUntrustedIds?.has(k)) continue;
      const c = canonOf(k);
      if (!c) continue;
      let arr = trustedReqByCanon.get(c);
      if (!arr) { arr = []; trustedReqByCanon.set(c, arr); }
      arr.push(k);
    }
  }
  const hasTrustedKnownInNs = (rawNs: string | undefined, bareNs: string | undefined, dep: string): boolean => {
    if (rawNs && isTrustedKnown(`${rawNs}:${dep}`)) return true;
    if (bareNs && (isTrustedKnown(`${bareNs}:${dep}`) || trustedDepKnownByCanon.has(`${bareNs}:${dep}`))) return true;
    return false;
  };
  const resolveNextKeys = (dep: string, curId?: string): string[] => {
    if (!reqMap) return [];
    if (dep.includes(':')) {
      if (isTrustedReq(dep)) return [dep];
      if (isTrustedKnown(dep)) return [];
      const byC = trustedReqByCanon.get(dep);
      if (byC?.length) return byC;
      const depCanon = canonOf(dep);
      if (depCanon) {
        if (isTrustedReq(depCanon)) return [depCanon];
        if (isTrustedKnown(depCanon)) return [];
        const byDepC = trustedReqByCanon.get(depCanon);
        if (byDepC?.length) return byDepC;
        if (trustedDepKnownByCanon.has(dep) || trustedDepKnownByCanon.has(depCanon)) return [];
        if (depCanon.startsWith('gsk:') && isTrustedReq(depCanon.slice(4))) return [depCanon.slice(4)];
      }
      if (trustedDepKnownByCanon.has(dep)) return [];
      if (dep.startsWith('gsk:')) {
        const bare = dep.slice(4);
        if (isTrustedReq(bare)) return [bare];
      }
      return [];
    }
    const rawNs = curId ? rawNsOf(curId) : undefined;
    const bareNs = curId ? bareNsOf(curId) : undefined;
    if (bareNs && bareNs !== 'gsk') {
      if (rawNs) {
        const sameRaw = `${rawNs}:${dep}`;
        if (isTrustedReq(sameRaw)) return [sameRaw];
        if (isTrustedKnown(sameRaw)) return [];
      }
      const sameBare = `${bareNs}:${dep}`;
      if (isTrustedReq(sameBare)) return [sameBare];
      if (isTrustedKnown(sameBare)) return [];
      const bySame = trustedReqByCanon.get(sameBare);
      if (bySame?.length) return bySame;
      if (hasTrustedKnownInNs(rawNs, bareNs, dep)) return [];
    } else if (bareNs === 'gsk') {
      if (rawNs) {
        const sameRaw = `${rawNs}:${dep}`;
        if (isTrustedReq(sameRaw)) return [sameRaw];
        if (isTrustedKnown(sameRaw)) return [];
      }
      if (isTrustedReq(`gsk:${dep}`)) return [`gsk:${dep}`];
      if (isTrustedKnown(`gsk:${dep}`)) return [];
      const byGsk = trustedReqByCanon.get(`gsk:${dep}`);
      if (byGsk?.length) return byGsk;
      if (hasTrustedKnownInNs(rawNs, bareNs, dep)) return [];
    }
    if (isTrustedReq(dep)) return [dep];
    if (!bareNs) {
      if (isTrustedKnown(dep)) return [];
      if (isTrustedReq(`gsk:${dep}`)) return [`gsk:${dep}`];
      if (isTrustedKnown(`gsk:${dep}`)) return [];
      const byGsk = trustedReqByCanon.get(`gsk:${dep}`);
      if (byGsk?.length) return byGsk;
    }
    return [];
  };
  const hasShadowedRequiredDep = (p: Pin): boolean => {
    if (!expandedShadowed?.size || !reqMap?.size) return false;
    if (untrustedIds?.has(p.name)) return false;
    const visited = new Set<string>([p.name]);
    const stack: string[] = [p.name];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      for (const d of reqMap.get(cur) ?? []) {
        if (isDepHostShadowed(d, cur)) return true;
        for (const nextKey of resolveNextKeys(d, cur)) {
          if (depUntrustedIds?.has(nextKey)) continue;
          if (!visited.has(nextKey)) {
            visited.add(nextKey);
            stack.push(nextKey);
          }
        }
      }
    }
    return false;
  };
  const visible = (p: Pin) =>
    opts.known!.has(p.name)
    && !opts.lessonDenied?.has(p.name)
    && (untrustedIds?.has(p.name) || !isHostShadowedId(p.name, expandedShadowed, opts.canonicalIds))
    && !hasShadowedRequiredDep(p)
    && !(nonOwner && isOwnerOnly(p.name));
  const valid = pins.filter(visible);
  const unknown = pins.filter((p) => !opts.known!.has(p.name) || Boolean(opts.lessonDenied?.has(p.name))).map((p) => p.name);
  const lines = valid.map((p) => {
    const rawDeps = opts.composes?.get(p.name) ?? [];
    const unshadowedDeps = untrustedIds?.has(p.name) ? rawDeps : rawDeps.filter((d) => !isDepHostShadowed(d, p.name, untrustedIds));
    const lessonSafeDeps = opts.lessonDenied?.size ? unshadowedDeps.filter((d) => !opts.lessonDenied!.has(d)) : unshadowedDeps;
    const safeDeps = nonOwner ? lessonSafeDeps.filter((d) => !isOwnerOnly(d, p.name)) : lessonSafeDeps;
    const depPart = safeDeps.length ? ` composes: [${safeDeps.map(quoted).join(',')}]` : '';
    const rev = opts.lessonRevs?.get(p.name);
    const revPart = rev ? ` rev: ${quoted(rev)}` : '';
    const showPath = !opts.vaultedIds?.has(p.name) && Boolean(opts.paths?.get(p.name));
    return `- id: ${quoted(p.name)}${revPart}${p.line ? ` when: ${quoted(p.line)}` : ''}${showPath ? ` path: ${quoted(opts.paths!.get(p.name)!)}` : ''}${depPart}`;
  });
  const tag = opts.brief ? 'session_brief' : 'pinned_skills';
  const intro = opts.brief
    ? 'Skills for this session, chosen by this agent\'s operator, whether or not a skill list shows them.'
    : 'Always-available skills, chosen by this agent\'s operator, whether or not a skill list shows them.';
  const wrap = (idxs: readonly number[]) => {
    const slice = idxs.map((k) => valid[k]!);
    const anyVaulted = slice.some((p) => Boolean(opts.vaultedIds?.has(p.name)));
    const anyRev = slice.some((p) => Boolean(opts.lessonRevs?.has(p.name)));
    const anyPath = slice.some((p) => !opts.vaultedIds?.has(p.name) && Boolean(opts.paths?.get(p.name)));
    const pathed = opts.harness === 'claude-code' && !opts.pathRouted && anyPath;
    const dirNote = anyPath ? SKILL_DIR_FOOTER_NOTE : SKILL_DIR_FOOTER_NOTE_NATIVE;
    const citeNote = anyRev ? ` ${LESSON_CITE_FOOTER}` : '';
    const head = `${intro} ${loadLine(opts.harness, undefined, { readRoot: opts.readRoot, paths: slice.map((p) => (opts.vaultedIds?.has(p.name) ? undefined : opts.paths?.get(p.name))), pathRouted: opts.pathRouted, hasVaultedLesson: anyVaulted, hasPathSkill: anyPath })} ${dirNote}${citeNote}${pathed ? ' A skill listed with a path is outside Claude Code\'s skills folder: read the SKILL.md at its path instead.' : ''}`;
    return [`<${tag}>`, head, ...idxs.map((k) => lines[k]!), `</${tag}>`].join('\n');
  };
  const kept: number[] = [];
  lines.forEach((_, i) => { if (estimateTokens(wrap([...kept, i])) <= cap) kept.push(i); });
  if (!kept.length) return { block: '', tokens: 0, ids: [], unknown, cut: valid.map((p) => p.name) };
  const block = wrap(kept);
  return { block, tokens: estimateTokens(block), ids: kept.map((k) => valid[k].name), unknown, cut: valid.filter((_, i) => !kept.includes(i)).map((p) => p.name) };
}

/**
 * The pinned block the Claude Code and Codex hook lane prints at SessionStart, from <harness>-user's pins; Codex's lines
 * also name each SKILL.md, as its load line opens the file. A Claude Code pin from a configured extra directory names its
 * SKILL.md too, because the Skill tool loads only skills in Claude Code's own skills folder.
 */
function inspectCatalogForPins(
  home: string,
  catalogName: string,
  preloaded?: ReturnType<typeof catalogSkills>,
  disabledClaudePlugins?: readonly string[],
  preloadedReceipt?: ReturnType<typeof readReceipt>,
): {
  isClaudePlugins: boolean;
  liveIds: Set<string>;
  untrustedIds: Set<string>;
  requiredComposes: Map<string, string[]>;
  canonicalIds: Map<string, string>;
} | null {
  const cat = preloaded ?? catalogSkills(home, catalogName);
  if (!cat) return null;
  const rc = preloadedReceipt !== undefined ? preloadedReceipt : readReceipt(home, catalogName);
  if (!rc) return null;
  const sourceKind = rc.catalog.source.kind;
  const isClaudePlugins = sourceKind === 'claude_plugins';
  const metaList = [...cat.metas.values()];
  const idToDoc = new Map<string, number>();
  metaList.forEach((m, i) => { idToDoc.set(m.id, i); });
  const ixView = {
    n: metaList.length,
    meta: (d: number) => metaList[d]!,
    docOfId: (id: string) => idToDoc.get(id) ?? -1,
    claudePluginProvidersCache: undefined as Array<{ realRoot: string; provider: string }> | null | undefined,
  };
  const catView = { name: catalogName, receipt: rc, ix: ixView as unknown as IndexReader };
  const disabledPlugins = disabledClaudePlugins !== undefined
    ? disabledClaudePlugins
    : (isClaudePlugins && rc.catalog.source.claude_dir
        ? readDisabledClaudePlugins('', { claudeDir: rc.catalog.source.claude_dir })
        : []);
  const isDisabled = disabledPlugins.length
    ? createDisabledClaudePluginChecker([catView], disabledPlugins)
    : undefined;
  const liveIds = new Set<string>();
  const untrustedIds = new Set<string>();
  const requiredComposes = new Map<string, string[]>();
  const canonicalIds = new Map<string, string>();
  for (let d = 0; d < metaList.length; d++) {
    const m = metaList[d]!;
    if (isDisabled?.(0, d)) continue;
    if (isClaudePlugins && isShadowedByLivePluginSibling(catView, 0, d, isDisabled)) continue;
    const canon = cat.canonicalIds.get(m.id);
    const trusted = classifySkillTrust(m, catView).trusted;
    const isJsonMarketplaceAlt =
      isMarketplaceDisambiguatedRecord(m, catView)
      || Boolean(m.ns && !m.ns.includes('@'))
      || Boolean(canon && m.name === canon);
    if (
      sourceKind === 'json'
      && isJsonMarketplaceAlt
      && canon
      && canon !== m.id
      && idToDoc.has(canon)
    ) {
      const canonDoc = idToDoc.get(canon)!;
      const canonTrusted = classifySkillTrust(metaList[canonDoc]!, catView).trusted;
      if (!isDisabled?.(0, canonDoc) && (!trusted || canonTrusted)) continue;
    }
    liveIds.add(m.id);
    if (!trusted) {
      untrustedIds.add(m.id);
    }
    const req = cat.requiredComposes.get(m.id);
    if (req?.length) requiredComposes.set(m.id, req);
    if (canon && (isClaudePlugins || (sourceKind === 'json' && isJsonMarketplaceAlt && trusted))) canonicalIds.set(m.id, canon);
  }
  return { isClaudePlugins, liveIds, untrustedIds, requiredComposes, canonicalIds };
}

export function sessionStartPinnedBlock(
  home: string,
  harness: Harness,
  pins: readonly Pin[],
  dir: string,
  opts: { pathRouted?: boolean; catalog?: string; hostShadowed?: readonly string[]; disabledClaudePlugins?: readonly string[]; callerScope?: CallerScope; audience?: 'owner' | 'others'; revocations?: RevocationSnapshot; env?: NodeJS.ProcessEnv; now?: () => number } = {},
): PinnedBlock {
  const defaultUserCatalog = harness === 'pi' ? 'gskills-pi-user' : `${harness}-user`;
  const catalog = opts.catalog ?? defaultUserCatalog;
  const cat = catalogSkills(home, catalog);
  const rawPaths = cat?.paths ?? null;
  const hostShadowed = opts.hostShadowed?.length ? new Set(opts.hostShadowed) : undefined;
  const isDefaultUserCatalog = catalog === defaultUserCatalog;
  const needReceiptCheck = Boolean(cat && (hostShadowed || catalog === CLAUDE_PLUGINS_CATALOG || !isDefaultUserCatalog));
  const preloadedReceipt = needReceiptCheck ? readReceipt(home, catalog) : undefined;
  const isPluginCatalog = catalog === CLAUDE_PLUGINS_CATALOG
    || preloadedReceipt?.catalog.source.kind === 'claude_plugins'
    || Boolean(opts.disabledClaudePlugins !== undefined && !isDefaultUserCatalog);
  const shouldInspect = Boolean(cat && (hostShadowed || isPluginCatalog || (needReceiptCheck && !preloadedReceipt)));
  const inspected = shouldInspect ? inspectCatalogForPins(home, catalog, cat!, opts.disabledClaudePlugins, preloadedReceipt) : null;
  let paths: Map<string, string> | null = shouldInspect && !inspected ? null : rawPaths;
  let reqComp = inspected ? new Map(inspected.requiredComposes) : undefined;
  const keepRawCanonical = preloadedReceipt?.catalog.source.kind === 'json' || preloadedReceipt?.catalog.source.kind === 'claude_plugins';
  let canonicalIds = inspected
    ? new Map(inspected.canonicalIds)
    : (shouldInspect ? undefined : (keepRawCanonical ? cat?.canonicalIds : new Map<string, string>()));
  let depKnown: Set<string> | undefined = inspected ? new Set(inspected.liveIds) : undefined;
  const untrustedIds = inspected ? new Set(inspected.untrustedIds) : new Set<string>();
  const depUntrustedIds = new Set(untrustedIds);
  if (inspected && rawPaths) {
    const livePaths = new Map<string, string>();
    for (const id of inspected.liveIds) {
      livePaths.set(id, rawPaths.get(id) ?? '');
    }
    if (inspected.isClaudePlugins) {
      for (const id of inspected.liveIds) {
        const canon = inspected.canonicalIds.get(id);
        if (!canon || canon === id || livePaths.has(canon)) continue;
        livePaths.set(canon, rawPaths.get(id) ?? '');
        depKnown?.add(canon);
        if (inspected.untrustedIds.has(id)) {
          untrustedIds.add(canon);
          depUntrustedIds.add(canon);
        }
        const req = inspected.requiredComposes.get(id);
        if (req?.length && reqComp && !reqComp.has(canon)) reqComp.set(canon, req);
      }
    }
    paths = livePaths;
  }
  if (harness === 'claude-code' && !opts.pathRouted && hostShadowed && catalog === 'claude-code-user' && inspected) {
    const plugView = inspectCatalogForPins(home, CLAUDE_PLUGINS_CATALOG, undefined, opts.disabledClaudePlugins);
    if (plugView) {
      const userTrusted = (id: string) => Boolean(inspected.liveIds.has(id) && !inspected.untrustedIds.has(id));
      if (plugView.liveIds.size) {
        depKnown = new Set(depKnown ?? paths?.keys() ?? []);
        for (const id of plugView.liveIds) depKnown.add(id);
      }
      for (const id of plugView.liveIds) {
        if (!plugView.untrustedIds.has(id)) {
          depUntrustedIds.delete(id);
          if (!userTrusted(id)) {
            reqComp?.delete(id);
            canonicalIds?.delete(id);
          }
          const plugCanon = plugView.canonicalIds.get(id);
          if (plugCanon && plugCanon !== id && !plugView.liveIds.has(plugCanon) && !userTrusted(plugCanon)) {
            reqComp?.delete(plugCanon);
            canonicalIds?.delete(plugCanon);
          }
        }
      }
      for (const id of plugView.untrustedIds) {
        if (!paths?.has(id)) depUntrustedIds.add(id);
      }
      if (plugView.requiredComposes.size) {
        const mergedReq = new Map(reqComp ?? []);
        for (const [k, v] of plugView.requiredComposes) {
          const plugTrusted = !plugView.untrustedIds.has(k);
          if (!userTrusted(k) && (!mergedReq.has(k) || plugTrusted)) mergedReq.set(k, v);
        }
        reqComp = mergedReq;
      }
      if (plugView.canonicalIds.size) {
        const mergedCanon = new Map(canonicalIds ?? []);
        for (const [k, v] of plugView.canonicalIds) {
          const plugTrusted = !plugView.untrustedIds.has(k);
          if (!userTrusted(k) && (!mergedCanon.has(k) || plugTrusted)) mergedCanon.set(k, v);
        }
        canonicalIds = mergedCanon;
      }
    }
  }
  const lessonRevs = new Map<string, string>();
  const vaultedIds = new Set<string>();
  const lessonDenied = new Set<string>();
  if (cat) {
    const hasAnyLesson = [...cat.metas.values()].some(m => Boolean(m.les));
    if (hasAnyLesson) {
      const pinReceipt = preloadedReceipt !== undefined ? preloadedReceipt : readReceipt(home, catalog);
      const revSnap = opts.revocations ?? loadRevocationStore(home, {
        path: opts.callerScope?.revocations_path,
        maxAgeS: opts.callerScope?.revocations_max_age_s,
        authorityId: opts.callerScope?.authority_id,
        now: opts.now,
      });
      for (const [id, m] of cat.metas) {
        if (!m.les) continue;
        const dec = evaluateLessonBoundary(m, {
          callerScope: opts.callerScope,
          audience: opts.audience,
          revocations: revSnap,
          receipt: pinReceipt,
          env: opts.env,
          now: opts.now,
        });
        if (!dec.allow) {
          lessonDenied.add(id);
          paths?.delete(id);
          depKnown?.delete(id);
        } else if (dec.isLesson) {
          lessonRevs.set(id, dec.rev);
          if (dec.vaulted) {
            vaultedIds.add(id);
            paths?.set(id, '');
          }
        }
      }
    }
  }
  const sharedOpts = {
    harness,
    known: paths ? new Set(paths.keys()) : null,
    ...(depKnown ? { depKnown } : {}),
    ...(hostShadowed ? { hostShadowed } : {}),
    ...(untrustedIds.size ? { untrustedIds } : {}),
    ...(untrustedIds.size || depUntrustedIds.size ? { depUntrustedIds } : {}),
    ...(reqComp ? { requiredComposes: reqComp } : {}),
    ...(canonicalIds !== undefined ? { canonicalIds } : {}),
    ...(lessonRevs.size ? { lessonRevs } : {}),
    ...(vaultedIds.size ? { vaultedIds } : {}),
    ...(lessonDenied.size ? { lessonDenied } : {}),
  };
  if (harness === 'claude-code' && !opts.pathRouted) {
    const native = (() => { try { return realpathSync(dir); } catch { return dir; } })() + sep;
    const outside = paths ? new Map([...paths].filter(([, path]) => path && !path.startsWith(native))) : null;
    return renderPinnedBlock(pins, {
      ...sharedOpts,
      ...(outside?.size ? { paths: outside } : {}),
    });
  }
  return renderPinnedBlock(pins, {
    ...sharedOpts,
    ...(paths ? { paths } : {}),
    ...(opts.pathRouted ? { pathRouted: true } : {}),
  });
}
