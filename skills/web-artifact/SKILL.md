---
name: web-artifact
version: 1.0.0
description: "Build a self-contained interactive calculator, planner, what-if tool or small dashboard as an HTML page that loads nothing from other sites and has been used in a real browser, on small and large screens, before anyone opens it."
triggers:
  - "build a calculator I can play with"
  - "make an interactive page for this"
  - "make a planner page with sliders"
  - "make a what-if page"
  - "build a one-page dashboard from these numbers"
  - "make a page where I can change the numbers"
anti_triggers:
  - "turn this document into a web page"
  - "one file web page to open on my phone"
  - "build a web app with sign-in"
tools:
  - exec
  - read
  - write
mutating: false
proactive: on-request
env:
  - GSKILLS_BROWSER
  - PLAYWRIGHT_BROWSERS_PATH
---

# Web artifact

One HTML file the user can touch: change a number, see the answer move. The page is a single file with nothing loaded
from other sites, and a script has opened it, used it and checked an answer before the user sees it.

## 1. Pick the right thing

- One number or a short answer: say it in chat. One fixed chart: send a picture.
- The user would change the inputs, compare cases or return to it: a page, made here.
- A document to read: `make-html`. A choice the user has to make: `choice-page`.
- Data saved for several people, sign-in or background jobs: that is an app with a server, not this.

## 2. Build one file

Scripts are in this skill's folder (or `${GSKILLS_HOME:-$HOME/.gskills}/skills/web-artifact`). Copy `template.html`, a working
example with made-up numbers, into the user's project and change it there.

- Keep `<style data-house></style>` in the head for the built-in look and read `references/style.md`. Use the user's own brand
  when they have one. Give the page one big, bold illustration of its own subject, drawn from its numbers when it can be.
- Everything goes inside the file: styles, script, data, and images as `data:` addresses.
- Plain JavaScript, with no framework or build step unless the page truly needs one.
- Phone first. The answer sits at the top in words and stays in view while the user drags things. Make controls at least 44 px tall; the script
  only refuses those under 24.
- Open on the most likely case, already filled in. Say what the page assumes, on the page.
- Write it for someone who never saw the chat.
- Put in only the data the page needs. Never a password or key, even hidden in the code: anyone with the file can read it.
- Text that came from email, the web or another person goes in with `textContent`, never `innerHTML`.
- The starter forgets the settings on reload. To keep them, use `localStorage` inside `try/catch` under a name only this page
  uses, and save settings only, never records or notes. Test the reload.

## 3. Write a check that uses it

Copy `template-check.mjs`. Touch a real control, start over, and compare what the screen says. Work out at least one expected
number separately from the page's own code. A check that only confirms the page opened proves nothing.

The check gets `expect(condition, message)` and a `page` with `tap`, `tapText`, `fill`, `set` (a slider or drop-down), `text` (only what is visible), `value`,
`press`, `reload`, `wait`, `waitFor`, `count` and `evaluate`. A tap fails when something covers the control, as it would for a person.

## 4. Test, look, build

```bash
node <this skill's folder>/scripts/web-artifact.mjs test PAGE.html --check CHECK.mjs --shots SHOTS_DIR
node <this skill's folder>/scripts/web-artifact.mjs build PAGE.html --out FINISHED.html --check CHECK.mjs --shots SHOTS_DIR
```

It needs Node 20 or newer and Chrome or Chromium, and downloads nothing. In a container or as root, Chrome may need `--no-sandbox`;
use it only on a page you wrote.

The command refuses pages that load outside files, use inline handlers or hold common key formats, and points out email
addresses, phone numbers and folder paths. It adds a browser policy that lets only this page's own script run and blocks
outside scripts, images, fonts, requests and form posts; ordinary links still work. Then it opens the page at two phone sizes and on a computer, with storage blocked once, and runs your
check. If a step fails, fix the cause. Private facts in plain words are yours to catch; the script can't recognize them.

**Look at the pictures before you hand it over.** The command can't see an ugly chart, cut-off words or a confusing label.

## 5. Hand it over

- Put the finished file where the user asked, or on the private host they already use, and give them that path or link.
- Many phones and chat apps won't run an attached HTML file. If they need it on a phone and have no host, say so and offer the choices.
- Don't put it on a public address unless they ask for public. Before you do, read it as a stranger and name anything private.
- Say the main result in the message, so they don't have to open the page, and the assumptions that could change it.
- If it holds someone's real numbers, check the pictures for them too before showing those to anyone else.
- Be exact about proof: it was tested in a simulated phone browser, not on their phone.
- To change a page they already have, edit your source, run `build` again and replace the same file.

Not for: documents (`make-html`, `single-page-html`), picking between options (`choice-page`), print layouts (`page-layout`), testing an
app that already exists (`user-test-and-polish`), or a site with a server.
