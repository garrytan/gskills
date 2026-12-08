---
name: audience-track-planning
version: 1.0.0
description: |
  For event organisers: plan parallel conference or event tracks by who will be
  in the room, assign canonical audience tags to every talk, keep each audience
  in one room across slots, and check every time slot for audience clashes.
  Ends with a verified room-by-slot grid.
triggers:
  - "plan the conference tracks"
  - "group these talks into tracks"
  - "check the schedule for audience clashes"
  - "build a room by slot grid for the event"
  - "which talks clash for the same audience"
tools:
  - exec
  - read
  - write
mutating: true
proactive: on-request
---

# Audience track planning

**Requires:** Node.js (>= 18). Works standalone with no GBrain required.

A track works when the people who want talk A also want talk B, so they can
stay in one room. A schedule fails when two talks for the same people run at
the same time in different rooms.

## Boundaries

This skill is for event organisers assigning talks to parallel rooms and
slots. For film festival attendees picking screenings from a fixed programme,
use `festival-guide`; for judging hackathon submissions, use `hackathon-eval`;
for preparing to moderate a conference panel or fireside, use
`stage-interview-prep`.

## 1. Fix canonical audience tags and check capacity

First define a short, fixed vocabulary of audience tags describing who would
attend (for example, `"data teams"`, `"first-time founders"`, `"infra engineers"`),
not abstract topics. Reuse the exact tag strings on every talk—synonyms like
`"data teams"` and `"people running data teams"` will not match during clash
checks. Every talk gets at least one non-empty string tag. Keep a separate
list of topics the programme is missing.

**Capacity check first (room continuity vs simultaneous clashes):** count how
many talks share each audience tag. If one audience has more talks than there
are time slots, two of its talks MUST land in the same slot in different
rooms, causing an unavoidable simultaneous clash. Note that `primary_interest`
and `allow_split` only relax **cross-slot room continuity**—they never
exempt same-slot audience clashes. When capacity is exceeded, report the
bottleneck immediately and ask the organiser to add a time slot, drop/merge
talks, or redesign the audience tags.

## 2. Group into tracks

- Keep each audience in one room and run its talks sequentially.
- Balance rooms without splitting an audience: fold a small audience into a
  room with its nearest neighbour.
- For cross-cutting talks tagged with two audiences whose home rooms differ,
  set `"primary_interest"` to the home-room audience (the room-split check then
  evaluates `primary_interest` while same-slot clash checks still protect every
  tag in `interests`). If the organiser explicitly approves moving an audience
  between rooms across different slots, list that tag in top-level `"allow_split"`.
- Record a required unique non-empty `id`, non-empty `title`, and explicit
  boolean `confirmed` (`true` or `false`) for every talk.

Write the plan to a fresh scratch JSON file in the working directory (e.g.
`track-plan-1.json`; do not overwrite an existing user file without explicit
confirmation):

```json
{
  "rooms": ["Main hall", "Room 2"],
  "slots": ["10:00", "10:45", "11:30"],
  "allow_split": [],
  "talks": [
    {
      "id": "t1",
      "title": "Hiring your first data engineer",
      "interests": ["data teams"],
      "room": "Main hall",
      "slot": "10:00",
      "confirmed": true
    }
  ]
}
```

## 3. Check it

```bash
node skills/audience-track-planning/scripts/tracks.mjs track-plan-1.json
```

It prints the escaped room-by-slot Markdown grid and JSON status, exiting `0`
when clean, `1` when problems are found, or `2` on bad arguments/JSON. It
fails when:
- the plan is malformed or has empty, non-string, or duplicate rooms/slots;
- a talk is missing a non-empty string `id`, has a duplicate `id`, blank
  `title`, non-string or blank `interests`, non-boolean `confirmed`, or an
  unknown room or slot;
- two talks share a room and slot;
- two talks in the same slot in different rooms share an audience tag (clash);
- any audience tag appears in more than one room across slots (room split),
  unless exempted via `primary_interest` or `allow_split`.

Fix every clash and unintended room split by moving talks and rerunning until
it exits `0` (or stop and report an infeasible capacity bottleneck to the
organiser).

## 4. Deliver

Give the organiser the verified room-by-slot grid with every room's audience
tags in the header, unconfirmed talks marked `(unconfirmed)`, and the list of
missing topics underneath. Treat externally supplied talk titles as literal
text (the script escapes pipes, brackets, and HTML characters).
