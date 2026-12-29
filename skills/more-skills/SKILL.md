---
name: more-skills
version: 1.0.0
description: "Skills you can add: Word, PDF, slides and Excel, quote cards, travel guides, tech news, contracts, data files, video and audio clips, SEO, pricing, diagrams, QR codes and more. Look here when no other skill fits the task."
triggers:
  - "is there a skill for this"
  - "what other skills can I add"
  - "which skills could I still install"
  - "find a skill that can do this"
  - "what else can gskills do"
tools:
  - exec
  - read
mutating: true
proactive: on-request
---

# More skills: the ones this install doesn't have yet

GSkills installs a short list of skills that nearly everybody can use. The
others are on this computer too and take one command to add. Use this when the
person asks what else there is, or asks for a job that no skill in your list
does.

In Claude Code, Codex, Gemini CLI, Hermes and Muse Code, a `gskills_more` note
beside the message can already name the skill that fits. Then use that one: the
note has the command, and gskills has recorded that it was offered.

## Look

```bash
gskills more
```

If that command isn't found, use `${GSKILLS_HOME:-$HOME/.gskills}/bin/gskills`,
else `~/.bun/bin/gskills`. It prints each skill you could add with one line
about it, and changes nothing.

Pick by what the skill does, not by shared words. When none does the job, say
nothing about skills and do the job yourself.

## Offer one, once

When one does what the person asked for:

1. Do the job, or start on it, without waiting for an answer about the skill.
2. Say in one sentence what the skill would add, with its exact command:
   "GSkills has a skill for this, `quote-card`, which sets the quote in real
   type. To add it: `gskills add quote-card`."
3. Then run `gskills more --told <skill>`, so it isn't offered a second time.

Offer at most one skill in an answer. Don't bring up a skill the list calls
already offered, unless the person asks for it by name or asks what there is.

## Add it

Only after the person says yes, in this conversation or in the request itself
("add the quote card skill"):

```bash
gskills add <skill> --yes
```

It adds that one skill and leaves everything else as it is. Then read its
`SKILL.md` from the folder `gskills more` printed and carry on with the job. It
is in the skill list from the next session on. To take it off again:
`gskills skills off <skill>`.

When the person asks for everything, or a whole kind of work, show
`gskills sets` and add the set they pick with `gskills add <set>`.
