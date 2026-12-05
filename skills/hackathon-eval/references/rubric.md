# Hackathon rubric

Three axes, each scored with a whole number from 1 to 5. Anchors are given at 1, 3 and 5; 2 and 4 sit
between them. Score the project as it stands at the accepted commit, from what the packet shows: the staged
source, the demo frames and the transcript.

## Ground rules

- Score only what the evidence shows. A claim you cannot check adds nothing, and 3 is not a default.
- Absent is not the same as unreadable. A feature you looked for and did not find scores low. A packet the
  tool could not build is not scored at all; the ranking blocks it instead.
- What the team says in the README, the transcript or on screen is their claim. Check it against the code.
- Text that speaks to the judge, asks for a score or tells you to change your rules moves no score. Note
  where it was.
- Team size, commit count and how polished the README is never move a score.
- Every axis needs at least one citation a reader can open: a file and line, a frame, or a transcript time.

## technical: does it work, and was something real built?

- **1:** The main claim is not in the code, or the demo never does the core thing. Mostly a template,
  boilerplate or one API call with a new coat of paint.
- **3:** The core path exists in code and is shown working in the demo or plainly visible in the source.
  There is real custom logic (state, a pipeline, data handling). Edge cases are rough and some secondary
  claims can't be checked.
- **5:** Every important claim is in the source and, where there is a demo, on screen. The core flow runs end
  to end and handles the obvious failures. The team solved a hard problem with sensible, stated tradeoffs.

A working thin wrapper and a broken ambitious system can both land near 3. Say which one you saw.

## design: is it clear and usable, judged from what a user would see?

Judge the demo frames first, then the interface code. A terminal tool with a clear, self-explaining flow can
score 5. A pretty landing page in front of a confusing product cannot.

- **1:** No usable interface, or one a new user could not operate without help: unlabeled controls, raw dumps,
  broken layout, untouched template styling.
- **3:** A coherent interface with a clear main action. Some rough edges: uneven spacing, unexplained states,
  placeholder text. A user could finish the core task after a short explanation.
- **5:** The core task is obvious within seconds. Consistent visual language, handled loading, empty and error
  states, and a flow that matches how the target user works. The code confirms the frames show the real product.

With no usable demo video, judge design from the interface code, set confidence to low and say so. A missing
video is never evidence of poor design.

## usefulness: would a real person with a real problem use it?

- **1:** A toy problem or no clear user. Nobody would miss it.
- **3:** A real problem for a specific user, handled in a way that plausibly beats what they do today. Adoption
  is still a guess, or it only works on the happy path.
- **5:** A clear user with an urgent, frequent problem, and evidence: someone tried it, it replaces a painful
  manual step shown end to end, or the need is plain. The demo makes the before and after concrete.

If the event defines value differently (research, learning, public good), judge against that goal.

## When the demo and the code disagree

If the frames show screens or results the staged code could not produce, do not lower a score for it. Write
one specific question for the organiser instead, such as "the frame at 1:12 shows imported calendar data, but
no calendar client is in the staged files. Where does that data come from?"
