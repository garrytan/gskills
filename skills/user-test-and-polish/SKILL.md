---
name: user-test-and-polish
version: 1.0.0
description: "Use a finished app or site the way strangers would, on twelve screen shapes from small phone to large monitor, then sort out what stops, trips or cheapens it and test again until only matters of taste are left."
triggers:
  - "user test this app"
  - "sand down the rough edges"
  - "use it like a first-time user"
  - "walk through my app as a first-time user"
  - "test it on every screen size"
  - "polish this app until it's great"
  - "do black-box QA on this site"
anti_triggers:
  - "audit this css file for visual polish"
  - "check the QA test results for this release"
tools:
  - exec
  - read
  - write
mutating: true
proactive: on-request
env:
  - GSKILLS_BROWSER
  - PLAYWRIGHT_BROWSERS_PATH
---

# User test and polish

Use a finished app or site as strangers would, on every screen it will meet, fix what you find, and repeat until nothing
worth fixing is left. The result is a better product with proof, not a list of bugs. Say plainly what ran only in a
simulated browser.

If the user asked only for a list of problems, do steps 1 to 4 without the Fixer, change nothing in the product, then report and stop the test
servers as in step 7.

## 1. Set up a copy

1. Keep the current version as `base`. Every comparison is against it.
2. Run a copy of the app with a copy of its data, on another port, with outgoing messages, notifications, payments and paid
   keys off. Testing posts comments and places orders, and on the live app real people see those. Use made-up records when real
   ones aren't needed: pictures and reports show whatever is on the screen, so check them before you share any.
   If you can't get a copy, look at public pages only, submit nothing, and report which jobs you couldn't try.
3. Write down which addresses are live and put them in `never`, so the scripts refuse them. Check whether saving a source file
   publishes it at once. If it does, edit only the copy.
4. List the outside servers the app needs, such as fonts or map tiles, in `allowOrigins`. The test browser refuses all others,
   and a page missing its map or fonts looks broken for the wrong reason.

## 2. Learn the product before judging it

- Who uses it, where they are when they do, and the 5 things they come to do.
- Every screen, every way in (link, notification, search, return visit), and every condition: first visit, empty, one item, too many,
  long names, wrong input, slow, offline, signed out, permission refused.
- The clock and time zone it runs in, and the times that change what it shows, such as just after midnight.

## 3. Test in four roles

The instructions for each role are in `references/roles.md`. With few screens, one agent does them in order. With many, split by
role, never by file, and let one agent merge.

1. **Newcomer** does the 5 jobs using only what is visible, and never reads the code first.
2. **Picky designer** looks at every picture at full size against `references/design-bar.md`.
3. **Breaker** tries wrong input, double taps, turning the phone while typing, leaving in the middle, no network.
4. **Fixer** finds the cause, repairs it and returns it to whoever found it.

Both scripts below need Node 20 or newer and Chrome or Chromium, and download nothing. In a container or as root, Chrome may
need `--no-sandbox`. They are in this skill's folder (or `${GSKILLS_HOME:-$HOME/.gskills}/skills/user-test-and-polish`).

### Walk every screen

```bash
node <this skill's folder>/scripts/walk.mjs CONFIG.json OUT_DIR [shape,shape]
```

Use a new `OUT_DIR` for each round, so the before and after pictures both survive. A shape can also be a size, such as `758x1000`, or
`1000x800-mouse` for a computer window.

It opens each screen on twelve shapes, takes pictures from the top down, six at most, and notes what can be measured: sideways scrolling, small
tap areas, missing names, cut or tiny text, broken pictures, script errors, failed loads. Copy `examples/walk.json`:

| Field | Meaning |
|---|---|
| `start`, `never` | The test copy, and the live addresses to refuse. Both are required; use `[]` if nothing is live yet. |
| `screens` | A name and a place for each screen. Each is opened from `start`, so `#settings` and `/items/3` both work. |
| `tap` | Buttons to tap until they are gone, for a welcome screen or a cookie notice. |
| `ready`, `wait` | A selector to wait for, then the milliseconds to let the page settle. |
| `scroll`, `geo`, `ignore` | A pane that scrolls instead of the page; a location; words of notes to leave out. |

- Look at every picture. A sheet of thumbnails is for spotting the odd one out; open the full size before judging text.
- "SAME PICTURE AS" or "STILL COVERING" means the run tested the welcome screen, not the app. Fix the run first.
- A note is a lead. Keep it only if it would bother a person. The script notes tap areas under 32 px, the ones people miss; the goal in
  `references/design-bar.md` is 44.

Sizes and what each one tends to break are in `references/devices.md`.

### Use it, tap by tap

```bash
node <this skill's folder>/scripts/flow.mjs FLOW.mjs OUT_DIR [shape,shape | all]
```

Copy `examples/flow.mjs`, which uses the small shopping list next to it, and replace the steps with this product's five jobs. A step
gets a `page` with `tapText`, `tap`, `fill`, `type`, `press`, `text`, `value`, `count`, `back`, `reload`, `offline`, `slow` and `evaluate`; `turn()` turns the
device, and `another()` opens the test copy as a second person. Message boxes are answered OK and printed; set `page.dialogs.accept = false` to
test Cancel.

- To see the app at another time or with bigger text, export `init`, a function that runs before the page's own scripts (for example one
  that replaces `Date.now` and `Date`), or `zoom`, such as `1.5`. A time that comes from the server has to be changed in the test copy.
- Tap by the words a person would read, not by internal names. If the script can't find it by its words, a person may not.
- Read the picture after every step. A passing step only means no error was thrown.
- When a step fails, check the one before it. One wrong tap early can leave the rest testing a different screen.
- Check what was saved as well as what was shown, then reload and check again.

### On the devices themselves

A browser can't show the notch, the keyboard, swipes, permission questions, links from other apps, or sleep and wake. If it is
also a native app and you have a simulator, run it for each device family, one at a time.

## 4. Decide what matters

- **Stops them:** can't finish, loses what they typed, blank, wrong fact. Fix now.
- **Trips them:** wrong guess about what to tap, unclear answer, cut text, no reply to a tap. Fix now.
- **Cheapens it:** uneven spacing, a gray box, an awkward line break, leftover wording. Fix in the same pass.
- **Taste only:** leave it, or bring the user one choice with pictures.

Record the screen, device, what happened, what was expected, the picture and the cause. Two pictures of one cause are one finding.

## 5. Fix, then prove it

1. Find the cause before touching the look. A blank pane is usually order or timing, and extra waiting hides it.
2. Fix the cause everywhere it occurs, with the smallest change. Prefer removing something to adding a control or an explanation.
3. Someone else may change the source meanwhile. Before publishing, compare it with `base`; if it moved, reapply and retest.
4. Repeat the exact steps that failed, on the shape that failed, then on the narrowest and widest.
5. Walk everything again and put before and after side by side. A fix for one width often breaks another.
6. Run the existing tests on `base` and on the new version the same way. Report tests that already failed on `base` as old, and
   don't call that run a pass.

## 6. Stop at the right time

Stop when all five jobs work on every shape, a full walk finds nothing that stops, trips or cheapens, and the tests match
`base`. If two rounds find only taste, stop. If round three still finds things that stop people, the design is wrong; say so
and propose a simpler one.

## 7. Report

- Publish only if the user asked you to. Then load the live product without changing anything in it and confirm the new version is served.
- Tell the user what feels different, worst problem first, with two or three before and after pictures, and what is still open.
- Counts of screens or checks don't prove quality. Don't ask the user to test it for you.
- Stop the test servers.

Not for: scoring pictures of a finished design (`visual-design-eval`, `screenshot-eval`), checking style code (`ui-craft`), a page
that should sell better (`landing-page-cro`), a new one-file page (`web-artifact`), or a security review (`code-security-audit`).
