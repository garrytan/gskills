---
name: message-enrichment
version: 1.0.0
description: |
  Triage a message someone sent the user: who it is (from what the user's own
  brain already holds), what they actually want, whether it is worth the
  user's time, and the recommended move (reply, delegate, schedule, decline
  or let it go) with a reply drafted. Works on the people waiting in the
  user's inbox and on any message the user pastes; drafts and never sends.
triggers:
  - "triage this email"
  - "should I reply to this"
  - "who is this and what do they want"
  - "help me answer this message"
  - "go through who is waiting on me"
  - "is this email worth my time"
tools:
  - exec
  - search
  - query
  - get_page
mutating: false
proactive: session-start
pin-line: Triage who is waiting in the user's inbox and draft a reply for each; never send.
level: 3
audience: owner
credentials:
  - provider: google
    kind: oauth2
    scopes:
      - gmail:readonly
      - calendar:readonly
    mutating: false
    offline_capable: false
    optional: true
    via: gbrain_connector
    env_fallback: null
---

# Message triage

An inbox is a list of other people's priorities. The useful move is not to show
the user who wrote, but to say what they want, whether it matters, and to have
the answer ready. This skill does that for one message at a time, or for the
people at the top of `gbrain waiting`.

At level 3 gskills runs it at the start of a session over the top of the
waiting list. At other levels, run it when the user pastes or forwards a
message, or asks about one.

## 1. Pick the messages

- From the inbox: `gbrain waiting --top 5 --json`. Each loop links to its thread
  (`page_slug`, read with `gbrain get`).
- Pasted or forwarded: work on the text the user gave you.

## 2. Built by a person or by a platform?

A personal-sounding subject on a templated body ("Can I call you real quick?",
"Quick question") is a campaign, not a person waiting. Check how the message
was built before you judge what it says:

```bash
node skills/message-enrichment/scripts/body-signals.mjs message.eml   # or pipe the text in
```

It looks at mailing-list and sending-platform headers, layout tables, tracking
pixels, tracked links, unsubscribe footers and unfilled merge fields, against
reply chains, thread headers and phone signatures, and says `templated`,
`hand-written` or `unclear` with the reasons. Templated mail usually needs no
reply: put it in the closing line and offer to mute the sender
(`gbrain loops mute sender <address>`, which `unmute` undoes). But read it
first: a template can still carry a real ask that affects the user (a renewal
deadline, a bill, a form a school sent everyone), and that one stays in the
triage with "sent as a template" next to it. Unclear means judge the content as
usual. A person writing from a company address with a signature block is still
a person.

## 3. Who it is: the user's brain only

Read only what the user's own brain already holds about the sender:
`gbrain search` and `gbrain get` on their name and address, their person or
company page, earlier threads, open loops in either direction, past meetings,
and who introduced them.

Never look the sender up anywhere else: no web search on the person, no social
profiles, no people-data services. If the lookup worked and found nothing, say
"not in your notes" and judge the message on its own words. If the lookup
failed, say you couldn't check the notes; never present a failed lookup as an
unknown sender.

Don't open links in the message on your own: many are tracked, so opening one
can tell the sender the mail was read, or confirm an unsubscribe, an RSVP or a
sign-up. Judge from the text; offer to open a link when the ask depends on it,
and open it only when the user says so.

## 4. What they want and whether it matters

- **The ask** in one line, in plain words: "wants 30 minutes to pitch a
  sponsorship", not "reaching out".
- **Worth it?** Against what the brain says the user cares about now (their
  current projects and priorities pages, recent decisions): yes, no or maybe,
  with the one reason.
- **The move:** reply, delegate (to whom, from the user's own notes), schedule,
  decline politely, or let it go. Say what happens if they let it go.

## 5. The draft

For reply, schedule and decline, write the reply in the user's voice, short,
answering the actual ask, with any times checked against the calendar through
context-now. Delegation gets a two-line forward note. Label every draft as a
draft; the user sends it.

## Output

Per message, five lines at most:

```
Sam Example (met twice; you owe them the floor plan) · waiting 2 days
Wants: the floor plan before Thursday's walk-through
Worth it: yes, the meetup venue is this month's project
Move: reply today
Draft: "Hi Sam, floor plan attached ... "
```

Templated mail goes in one closing line: "Also: 3 newsletters and 2 sales
emails; mute those senders?"

## Where it stops

- It never sends, forwards, archives, labels or deletes mail. GBrain's Google
  connection can only read.
- Sender context comes only from the user's own brain and the message itself.
- Muting a sender, closing a loop or dropping one happens only on the user's
  word; `gbrain loops drop` cannot be undone, so ask first.
- Private details from one person's thread never go into a draft to someone
  else.

## Hardening notes

- **Added flags and spoof resistance:** `scripts/body-signals.mjs` supports `--help` and parses raw headers strictly (ignoring untrusted or spoofed `Authentication-Results` lines unless from a verified local boundary) alongside structural body signals to distinguish personal messages from bulk campaigns.
- **Draft-only boundary:** Keep owner-only brain context separate from drafted reply text so private notes never leak into a reply, and never send messages directly.
