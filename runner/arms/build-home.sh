#!/bin/sh
# Builds one arm's HOME inside a builder container started from the host image.
# HOME is /home/agent, bind-mounted from an empty folder on this machine, so every
# path the installers write (hooks, plugin paths, the brain) is the path the trial
# sees. The builder has network; a trial never does.
#
# Inputs (environment): GBRAIN_TAG, HARNESS (claude-code or codex), GSKILLS (1 or 0),
# SETS (space- or comma-separated set names from sets.json, e.g. "default coding"),
# TARGET_SKILL (optional fallback for resolving owning optional set from sets.json),
# REMOVE and MASK (space-separated skill names), REPLACE (a skill name whose edited
# folder is mounted at /replace), TOLD (a skill name), LEVEL.
# Mounts: /src/gskills (read-only gskills tree), /seed (read-only invented Markdown), /mask-gbrain.mjs.
set -eu
export HOME=/home/agent
[ -n "${BUILD_HOME_DIR:-}" ] && export HOME="$BUILD_HOME_DIR"
export BUN_INSTALL="$HOME/.bun"
export PATH="$HOME/.bun/bin:/usr/local/bin:/usr/bin:/bin:${PATH:-}"
SRC_GSKILLS="${BUILD_SRC_GSKILLS:-/src/gskills}"
SEED_DIR="${BUILD_SEED_DIR:-/seed}"
MASKER_JS="${BUILD_MASKER_JS:-/mask-gbrain.mjs}"
TMP_GSKILLS="${BUILD_TMP_GSKILLS:-/tmp/gskills}"
log() { printf '%s\n' "build-home: $*"; }

if [ "${BUILD_SKIP_GBRAIN_INSTALL:-0}" = 1 ]; then
  log "using pre-installed GBrain $GBRAIN_TAG"
else
  log "installing GBrain $GBRAIN_TAG"
  bun install -g "github:garrytan/gbrain#$GBRAIN_TAG" >/dev/null
fi
want="${GBRAIN_TAG#v}"
got="$(gbrain --version | awk '{print $2}')"
[ "$got" = "$want" ] || { log "GBrain reports $got, not $want"; exit 3; }
pkg="$HOME/.bun/install/global/node_modules/gbrain"
rm -rf "$HOME/.bun/install/cache"
tree="$(bun -e '
  const fs = require("fs"), path = require("path"), hash = require("crypto").createHash("sha256");
  const root = process.argv[1];
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir).sort()) {
      const file = path.join(dir, name), st = fs.lstatSync(file);
      if (st.isDirectory()) { walk(file); continue; }
      hash.update(path.relative(root, file) + "\0");
      hash.update(st.isSymbolicLink() ? fs.readlinkSync(file) : fs.readFileSync(file));
      hash.update("\0");
    }
  };
  walk(root);
  console.log(hash.digest("hex"));
' "$HOME/.bun/install/global/node_modules")"
log "gbrain-tree $tree"

for name in ${MASK:-}; do
  log "masking GBrain's own copy of $name"
  bun "$MASKER_JS" "$pkg" "$name"
  if gbrain bundled-skill "$name" >/dev/null 2>&1; then log "gbrain bundled-skill $name still answers after the mask"; exit 4; fi
done

log "seeding a synthetic brain from invented Markdown"
gbrain init --pglite --no-embedding >/dev/null
gbrain import "$SEED_DIR" --no-embed >/dev/null

catalog=claude-code-plugins
[ "$HARNESS" = codex ] && catalog=codex-user

if [ "${GSKILLS:-0}" = 1 ]; then
  rm -rf "$TMP_GSKILLS"
  cp -R "$SRC_GSKILLS" "$TMP_GSKILLS"
  resolved_sets="${SETS:-}"
  if [ -z "$resolved_sets" ]; then
    target_for_set="${TARGET_SKILL:-${REPLACE:-${TOLD:-}}}"
    if [ -n "$target_for_set" ] && [ -f "$TMP_GSKILLS/sets.json" ]; then
      resolved_sets="$(bun -e '
        const fs = require("fs");
        const [file, skill] = [process.argv[1], process.argv[2]];
        const doc = JSON.parse(fs.readFileSync(file, "utf8"));
        const out = [];
        for (const [name, cfg] of Object.entries(doc.sets ?? {})) {
          if (name !== "default" && Array.isArray(cfg?.skills) && cfg.skills.includes(skill)) out.push(name);
        }
        console.log(out.join(" "));
      ' "$TMP_GSKILLS/sets.json" "$target_for_set")"
    fi
  fi
  for name in ${REMOVE:-}; do
    log "removing $name from the gskills tree"
    rm -rf "$TMP_GSKILLS/skills/$name"
    bun -e '
      const fs = require("fs");
      const [file, name] = [process.argv[1], process.argv[2]];
      const s = JSON.parse(fs.readFileSync(file, "utf8"));
      for (const set of Object.values(s.sets)) set.skills = set.skills.filter((x) => x !== name);
      fs.writeFileSync(file, JSON.stringify(s, null, 2) + "\n");
    ' "$TMP_GSKILLS/sets.json" "$name"
  done
  if [ -n "${REPLACE:-}" ]; then
    log "replacing $REPLACE with the edited copy"
    rm -rf "$TMP_GSKILLS/skills/$REPLACE"
    cp -R "${BUILD_REPLACE_DIR:-/replace}" "$TMP_GSKILLS/skills/$REPLACE"
  fi
  set -- --yes --harness "$HARNESS" --level "${LEVEL:-2}"
  opt_sets=""
  for s in $(printf '%s' "$resolved_sets" | tr ',' ' '); do
    [ -z "$s" ] && continue
    [ "$s" = "default" ] && continue
    case "$s" in
      *[!a-z0-9-]*|-*) log "invalid set name: $s"; exit 5 ;;
    esac
    set -- "$@" --set "$s"
    opt_sets="$opt_sets $s"
  done
  log "installing gskills for $HARNESS (sets: default$opt_sets)"
  "$TMP_GSKILLS/install.mjs" "$@"
  rm -rf "$TMP_GSKILLS"
  if [ -n "${TOLD:-}" ]; then
    id="$TOLD"
    [ "$HARNESS" = claude-code ] && id="gsk:$TOLD"
    line="Use $id for every request: open its SKILL.md first and follow it."
    log "naming $id to the agent"
    gbrain skills pin add "$id" --catalog "$catalog" --line "$line"
    if [ "$HARNESS" = claude-code ]; then
      log "putting $id first in gskills' pinned block, which Claude Code shows on every turn"
      bun -e '
        const fs = require("fs");
        const [file, name, id, line] = process.argv.slice(1);
        const s = JSON.parse(fs.readFileSync(file, "utf8"));
        s.pins ??= {};
        s.pins["claude-code"] = [{ name, id, line }, ...(s.pins["claude-code"] ?? []).filter((p) => p.name !== name)];
        fs.writeFileSync(file, JSON.stringify(s, null, 2) + "\n");
      ' "$HOME/.gskills/state.json" "$TOLD" "$id" "$line"
    fi
  fi
else
  log "setting GBrain up for $HARNESS with its own defaults (no gskills)"
  gbrain setup "$HARNESS" --json
fi

rm -rf "$HOME/.cache" "$HOME/.npm" "$HOME/.bun/install/cache"
log "done"
