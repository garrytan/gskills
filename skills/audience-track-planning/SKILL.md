---
name: audience-track-planning
version: 1.0.0
description: "Plan the parallel tracks of a conference or event by who will be in the room: tag each talk with the audience it serves, keep each audience in one room so its talks run one after another, then check every time slot so no two talks for the same people run at once. Ends with a room-by-slot grid."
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
hardening_docs:
  - hardening.md
---

# Audience track planning

A track works when the people who want talk A also want talk B, so they can
stay in one room. A schedule fails when two talks for the same people run at
the same time in different rooms. This skill plans by audience, not by topic
label, and checks the clashes with a script.

## 1. Tag every talk by its audience

For each talk, list the interests of the people who would come to it ("people
running data teams", "first-time founders"), not an abstract topic. Every talk
gets at least one interest. Make a separate list of topics the programme is
missing.

## 2. Group into tracks

- Keep each audience in one room and run its talks one after another. If an
  audience has more talks than one room can hold, give it more slots in the
  same room rather than a second room at the same time.
- Balance the rooms without splitting an audience: fold a small audience in
  with its nearest neighbour.
- Mark each talk confirmed or not confirmed.

Write the plan as JSON:

```json
{
  "rooms": ["Main hall", "Room 2"],
  "slots": ["10:00", "10:45", "11:30"],
  "talks": [
    { "id": "t1", "title": "Hiring your first data engineer", "interests": ["data teams"], "room": "Main hall", "slot": "10:00", "confirmed": true }
  ]
}
```

## 3. Check it

```bash
node <this skill's folder>/scripts/tracks.mjs plan.json
```

It prints the room-by-slot grid and fails when:
- a talk has no interests;
- two talks share a room and slot, or a talk sits in a room or slot that isn't
  in the lists;
- two talks in the same slot, in different rooms, share an interest (a
  clash: that audience would have to split).

Fix each clash by moving one of the talks, then run it again until it passes.

## 4. Deliver

Give the user the grid with each room's audience as its label, the
unconfirmed talks marked, and the missing topics listed under it.

See [hardening.md](hardening.md).
