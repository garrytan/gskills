---
name: ui-craft
version: 1.0.0
description: "Static source audit for web UI stylesheets and components (CSS, HTML, JSX, Vue, Svelte) via scripts/ui-audit.mjs: flags WCAG colour contrast failures, stripped focus outlines, animations missing prefers-reduced-motion, timing anomalies, inconsistent spacing/typography scales, and boilerplate styling with file:line findings. Read-only; defers live-browser review to gstack design skills."
triggers:
  - "audit this css"
  - "review the stylesheet"
  - "read the component and its css"
  - "find contrast problems in the css"
  - "which buttons have no focus style"
  - "why does this ui look like a template"
  - "check the spacing and type scale in the styles"
tools:
  - exec
  - read
  - write
mutating: false
proactive: on-request
env:
  - GSKILLS_TRACES_DIR
---

# Interface craft audit

Most interface faults are visible in the source before anyone opens a
browser: a colour pair that cannot pass contrast, an `outline: none` with
nothing in its place, eleven different paddings. This skill finds those with
a fixed set of rules and gives each a file, a line and a fix.

It is the quick source check, not a design review. If gstack's design skills
are installed (the audit output says when they are), use them for anything
that needs a running page, a design system, variants or motion work. Use `visual-design-eval` to grade a finished page from rendered
images and `pixel-match` to match a reference screenshot.

## 1. Run the audit

```bash
node skills/ui-craft/scripts/ui-audit.mjs audit src/styles src/components/Account.tsx
```

Pass files or folders. Exit 0 is clean, 3 is findings below `--fail-on`
(default `high`), 5 is a finding at or above it. `--json` gives the same
findings with `rule_id`, `severity`, `file`, `line` and `fix`.

```bash
node skills/ui-craft/scripts/ui-audit.mjs tokens src/styles
node skills/ui-craft/scripts/ui-audit.mjs rules
```

`tokens` lists every colour, size, spacing step, radius, duration and easing
in use, most used first: the fastest way to see that a file has no scale.
`rules` lists each rule, its severity and whether source alone settles it.

## 2. Read the result honestly

- A source-only run never says "pass". With no finding the verdict is
  `static_clean`, and the checks that need a rendered page (focus rings,
  contrast over layered backgrounds, touch target size, overflow on a phone)
  are listed as not run. Repeat that list to the user.
- Contrast is computed only where a selector's text colour and background
  can both be read from the source. Pairs it could not resolve are counted,
  not guessed.
- A rule can be wrong for a project. Turn it off with `--disable` or change a
  threshold with `--config`, and say that you did.

## 3. Report

Lead with the few findings that do the most damage, highest severity first,
each with its file and line and the fix in one line. Group repeats ("14
paddings off the 4px scale") instead of listing them all. Do not edit the
code unless the user asked for fixes; when they do, change the source, run
the audit again, and show the before and after counts.

Every error code, its exit status and its fix is in [ERRORS.md](ERRORS.md).
