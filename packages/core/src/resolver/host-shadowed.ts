import { realpathSync } from 'node:fs';
import type { HostShadowedReason } from '../host.js';
import type { BuildReceipt } from './build.js';
import { formatCliPrefix, shellQuote } from './errors.js';
import type { SkillMeta } from './index-format.js';
import { canonicalPluginSkillId, claudePluginRoots, expandStockSkillIds } from './sources.js';

export interface SkillTrust {
  trusted: boolean;
  provider: string;
}

export interface TrustCatalogView {
  name: string;
  receipt: BuildReceipt;
  ix?: {
    claudePluginProvidersCache?: Array<{ realRoot: string; provider: string }> | null;
  };
}

/** Determine whether a catalog/record carries a Claude plugin marketplace disambiguator. */
export function isMarketplaceDisambiguatedRecord(
  meta: Pick<SkillMeta, 'prov' | 'path'>,
  catalog?: TrustCatalogView | null,
): boolean {
  return (
    catalog?.receipt.catalog.source.kind === 'claude_plugins'
    || meta.prov === 'bundled:gsk'
    || Boolean(meta.prov?.startsWith('plugin:'))
    || Boolean(
      (!catalog || catalog.receipt.catalog.source.kind === 'json')
      && meta.path
      && /(?:^|\/)plugins\/(?:cache|marketplaces)\//.test(meta.path.replace(/\\/g, '/')),
    )
  );
}

/** Determine whether an unreceipted catalog name matches a standard harness project catalog prefix. */
export function isUnreceiptedProjectCatalog(catalog: string): boolean {
  return /^(?:claude-code|codex|pi|cursor|gemini|muse|hermes|openclaw|gbrain)-project-/.test(catalog);
}

/**
 * Return a skill's namespace, stripping an `@<marketplace>` disambiguator only
 * when the catalog or provenance establishes a Claude plugin marketplace suffix
 * (preserving literal `@` directory namespaces such as `team@v2:deploy`).
 */
export function namespaceOf(
  meta: Pick<SkillMeta, 'id' | 'ns' | 'prov' | 'path'>,
  catalog?: TrustCatalogView | null,
): string | undefined {
  const raw = meta.ns || (meta.id.indexOf(':') > 0 ? meta.id.slice(0, meta.id.indexOf(':')) : undefined);
  if (!raw) return undefined;
  if (isMarketplaceDisambiguatedRecord(meta, catalog)) {
    const at = raw.indexOf('@');
    if (at > 0) return raw.slice(0, at);
  }
  return raw;
}

/**
 * Determine a skill's provider and trust class. Works on both namespaced
 * (Claude Code plugins) and namespace-less (Codex/Hermes) catalogs by
 * combining explicit `meta.prov`, on-disk followed paths, catalog scope,
 * and plugin namespace.
 */
export function classifySkillTrust(meta: SkillMeta, catalog: TrustCatalogView | null): SkillTrust {
  // Host-controlled project scope always wins: record metadata can never elevate trust.
  if (catalog?.receipt.catalog.scope === 'project') {
    return { trusted: false, provider: `project:${catalog.name}` };
  }
  if (meta.prov && meta.prov.startsWith('followed:')) {
    return { trusted: false, provider: meta.prov };
  }
  if (meta.path) {
    const norm = meta.path.replace(/\\/g, '/');
    const fol = /(?:^|\/)((?:hermes-)?followed)\/skills\/([^/]+)\//.exec(norm);
    if (fol) return { trusted: false, provider: `followed:${fol[2]}` };
    const mkt = /(?:^|\/)follow\/claude-marketplace\/(?:plugins\/)?([^/]+)\//.exec(norm);
    if (mkt) return { trusted: false, provider: `followed:${meta.ns ?? mkt[1]}` };
  }
  if (meta.prov) {
    // Allowlist only host-verified bundled gskills provenance; every other explicit tag stays untrusted.
    if (meta.prov === 'bundled:gsk') return { trusted: true, provider: 'bundled:gsk' };
    return { trusted: false, provider: meta.prov };
  }
  if (catalog?.receipt.catalog.source.kind === 'bundled') {
    return { trusted: true, provider: 'bundled:gsk' };
  }
  // For leaf-only claude_plugins catalogs (where meta.prov is omitted for index parity),
  // lazily map each skill path against installed_plugins.json so gsk@gsk-local trust and
  // distinct plugin@marketplace identities work identically to composable catalogs.
  if (catalog?.receipt.catalog.source.kind === 'claude_plugins' && catalog.receipt.catalog.source.claude_dir && meta.path) {
    let entries = catalog.ix?.claudePluginProvidersCache;
    if (entries === undefined) {
      try {
        const { roots, providers } = claudePluginRoots(catalog.receipt.catalog.source.claude_dir);
        const built: Array<{ realRoot: string; provider: string }> = [];
        for (let i = 0; i < roots.length; i++) {
          const prov = providers[i];
          if (!prov) continue;
          let realRoot = roots[i]!;
          try { realRoot = realpathSync(realRoot); } catch { /* keep given root */ }
          built.push({ realRoot: realRoot.replace(/\\/g, '/').replace(/\/+$/, ''), provider: prov });
        }
        built.sort((a, b) => b.realRoot.length - a.realRoot.length);
        entries = built;
      } catch {
        entries = null;
      }
      if (catalog.ix) catalog.ix.claudePluginProvidersCache = entries;
    }
    if (entries?.length) {
      let normPath = meta.path;
      try { normPath = realpathSync(normPath); } catch { /* keep indexed path */ }
      normPath = normPath.replace(/\\/g, '/');
      for (const entry of entries) {
        if (normPath === entry.realRoot || normPath.startsWith(`${entry.realRoot}/`)) {
          return entry.provider === 'bundled:gsk'
            ? { trusted: true, provider: 'bundled:gsk' }
            : { trusted: false, provider: entry.provider };
        }
      }
    }
  }
  const ns = meta.ns ?? (meta.id.includes(':') ? meta.id.slice(0, meta.id.indexOf(':')) : undefined);
  if (ns) {
    // Fallback if installed_plugins.json is unavailable: trust gsk only from gskills' local marketplace path.
    if (namespaceOf(meta, catalog) === 'gsk' && meta.path) {
      const norm = meta.path.replace(/\\/g, '/');
      if (/(?:^|\/)plugins\/(?:cache|marketplaces)\/gsk-local\//.test(norm)) {
        return { trusted: true, provider: 'bundled:gsk' };
      }
    }
    return { trusted: false, provider: `plugin:${ns}` };
  }
  return { trusted: true, provider: catalog ? `local:${catalog.name}` : 'local:unknown' };
}

/** Check whether a skill ID (raw, canonical `ns:slug`, or bare/`gsk:` alias) matches an expanded host-shadowed set. */
export function isHostShadowedId(
  id: string | null | undefined,
  shadowed?: ReadonlySet<string>,
  canonicalIds?: ReadonlyMap<string, string>,
): boolean {
  if (!id || !shadowed?.size) return false;
  const checkOne = (candidate: string): boolean => {
    if (shadowed.has(candidate)) return true;
    if (candidate.startsWith('gsk@gsk-local:')) {
      const slug = candidate.slice('gsk@gsk-local:'.length);
      if (slug && (shadowed.has(`gsk:${slug}`) || shadowed.has(slug))) return true;
    }
    if (candidate.startsWith('gsk:') && shadowed.has(candidate.slice(4))) return true;
    if (!candidate.includes(':') && shadowed.has(`gsk:${candidate}`)) return true;
    return false;
  };
  if (checkOne(id)) return true;
  const mappedCanon = canonicalIds?.get(id);
  if (mappedCanon && checkOne(mappedCanon)) return true;
  if (canonicalIds === undefined) {
    const parsedCanon = canonicalPluginSkillId({ id, name: '' });
    if (parsedCanon && checkOne(parsedCanon)) return true;
  }
  return false;
}

/**
 * Unified trust-gated host-shadowed predicate shared across resolve, compose,
 * Claude activation, worker readSkill, path activation, and pinned-block surfaces.
 * Untrusted skills (project, followed, third-party plugins) are never suppressed
 * by hostShadowedSkills; only trusted stock/local skills matching the shadowed set are.
 */
export function isTrustedHostShadowedSkill(
  meta: SkillMeta,
  catalog: TrustCatalogView | null,
  shadowed?: ReadonlySet<string>,
  extraIds?: readonly (string | null | undefined)[],
): boolean {
  if (!shadowed?.size) return false;
  let matched = isHostShadowedId(meta.id, shadowed);
  if (!matched) {
    const canon = canonicalPluginSkillId(meta);
    if (canon !== null && isHostShadowedId(canon, shadowed)) matched = true;
  }
  if (!matched && extraIds) {
    for (const extra of extraIds) {
      if (isHostShadowedId(extra, shadowed)) { matched = true; break; }
    }
  }
  if (!matched) return false;
  return classifySkillTrust(meta, catalog).trusted;
}

/** Look up per-skill host-shadowed metadata by raw, canonical, or bare/`gsk:` alias. */
export function lookupHostShadowedReason(
  reasons: Readonly<Record<string, HostShadowedReason>> | undefined,
  ...ids: (string | null | undefined)[]
): HostShadowedReason | undefined {
  if (!reasons) return undefined;
  const wanted = expandStockSkillIds(ids.filter((x): x is string => typeof x === 'string' && x.length > 0));
  if (!wanted.size) return undefined;
  for (const key of wanted) {
    if (Object.prototype.hasOwnProperty.call(reasons, key)) return reasons[key];
  }
  for (const [k, v] of Object.entries(reasons)) {
    if (k.startsWith('gsk@gsk-local:')) {
      const slug = k.slice('gsk@gsk-local:'.length);
      if (slug && (wanted.has(`gsk:${slug}`) || wanted.has(slug))) return v;
    }
  }
  return undefined;
}

/** Build a branching runnable fix for a host-shadowed required dependency (redacted when target is omitted). */
export function composeHostShadowedFix(
  target: string | undefined,
  opts: { stockInstalled?: boolean; catalog?: string; cliPrefix?: readonly string[]; parent?: string } = {},
): string {
  if (!target) return 'this prerequisite is shadowed by a local skill in the current host configuration';
  const prefix = formatCliPrefix(opts.cliPrefix?.length ? opts.cliPrefix : ['gskills']);
  const parentLabel = opts.parent ? `${opts.parent} cannot run without stock ${target}` : 'keeping your personal folder requires no action';
  if (opts.stockInstalled === false) {
    return `move or rename your personal ${target} folder outside host discovery, then run gskills sync to restore stock ${target} and refresh the catalog (or keep your personal folder; ${parentLabel})`;
  }
  const cat = opts.catalog ? shellQuote(opts.catalog) : '<catalog>';
  return `move or rename your personal ${target} folder outside host discovery, then run ${prefix}skills index build --catalog ${cat} (or keep your personal folder; ${parentLabel})`;
}
