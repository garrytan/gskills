#!/bin/sh
# Builds one arm's HOME inside a builder container started from the host image.
# HOME is /home/agent, bind-mounted from an empty folder on this machine, so every
# path the installers write (hooks, plugin paths, the brain) is the path the trial
# sees. The builder has network; a trial never does.
#
# Inputs (environment): GBRAIN_TAG, HARNESS (claude-code or codex), GSKILLS (1 or 0),
# REMOVE and MASK (space-separated skill names), REPLACE (a skill name whose edited
# folder is mounted at /replace), TOLD (a skill name), LEVEL.
# Mounts: /src/gskills (read-only gskills tree), /seed (read-only invented Markdown), /mask-gbrain.mjs.
set -eu
export HOME=/home/agent
export BUN_INSTALL="$HOME/.bun"
export PATH="$HOME/.bun/bin:/usr/local/bin:/usr/bin:/bin"
log() { printf '%s\n' "build-home: $*"; }

log "installing GBrain $GBRAIN_TAG"
bun install -g "github:garrytan/gbrain#$GBRAIN_TAG" >/dev/null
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
  bun /mask-gbrain.mjs "$pkg" "$name"
  if gbrain bundled-skill "$name" >/dev/null 2>&1; then log "gbrain bundled-skill $name still answers after the mask"; exit 4; fi
done

log "seeding a synthetic brain from invented Markdown"
gbrain init --pglite --no-embedding >/dev/null
gbrain import /seed --no-embed >/dev/null

catalog=claude-code-plugins
[ "$HARNESS" = codex ] && catalog=codex-user

if [ "${GSKILLS:-0}" = 1 ]; then
  cp -R /src/gskills /tmp/gskills
  for name in ${REMOVE:-}; do
    log "removing $name from the gskills tree"
    rm -rf "/tmp/gskills/skills/$name"
    bun -e '
      const fs = require("fs");
      const [file, name] = [process.argv[1], process.argv[2]];
      const s = JSON.parse(fs.readFileSync(file, "utf8"));
      for (const set of Object.values(s.sets)) set.skills = set.skills.filter((x) => x !== name);
      fs.writeFileSync(file, JSON.stringify(s, null, 2) + "\n");
    ' /tmp/gskills/sets.json "$name"
  done
  if [ -n "${REPLACE:-}" ]; then
    log "replacing $REPLACE with the edited copy"
    rm -rf "/tmp/gskills/skills/$REPLACE"
    cp -R /replace "/tmp/gskills/skills/$REPLACE"
  fi
  log "installing gskills for $HARNESS"
  /tmp/gskills/install.mjs --yes --harness "$HARNESS" --level "${LEVEL:-2}"
  rm -rf /tmp/gskills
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
