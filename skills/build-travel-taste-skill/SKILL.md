---
name: build-travel-taste-skill
version: 1.0.0
description: "Build a small private skill that knows what particular people enjoy away from home, as a couple, family, group or solo traveler, so planning starts from what they like and improves with use."
triggers:
  - "build a skill that knows our travel taste"
  - "make a travel taste profile for us"
  - "learn what we like when we travel"
  - "make a skill for how we travel together"
  - "remember our travel taste"
tools:
  - read
  - write
mutating: true
proactive: on-request
---

# Build a travel taste skill

Makes a small skill that knows what particular people enjoy on a trip, so any later planning starts from them instead of from a list of famous sights. The result is two files: instructions for using the taste, and the taste itself.

## 1. Agree on the people and the edges

- Find out who travels together, who may read the result, and which sources you may use. Use only sources the owner allows. If a traveler other than the owner hasn't agreed, use only what they said or chose in the shared planning. Tell each traveler the profile exists and that they can read and correct it.
- Decide where it lives. The filled-in skill is about real people, so keep it in a private place; only this method is for sharing.

## 2. Collect evidence, strongest first

1. What each person said they like or dislike, with their reason.
2. What they did: places they returned to, rated, or stayed at longer than planned.
3. What they chose: bookings, votes, saved places.
4. What follows from other interests, such as music, books, sports or work.

Note the person, the date and the source of each piece in a private working file, not in the skill. Keep it next to the skill's private home and outside any repository, and delete it at the end unless the owner wants it. If you can't delete files, tell the owner where it is. With little to go on, ask three questions: the best day of a past trip and why, a famous thing they'd happily skip, and what the other person likes that they don't. Then show about ten varied places you are sure exist and let each person mark definitely, would go, or no.

## 3. Turn it into taste

- Write what the evidence means for the next city. "Loved the button museum in Exampleville" becomes "tiny museums about one odd thing, an hour at most". A place name alone can't be reused.
- Keep a section for each person, one for what they share, and one for where they differ. "Both" needs evidence from each of them.
- Mark each line **confirmed** (said), **chosen** (did or voted) or **guess**. Guesses get tested, never presented as fact.
- Cover pace, mornings, walking distance, food and dislikes, places to stay, culture, shopping, nights, budget, access needs they want remembered, and how they like to receive a plan. Leave a heading out when nothing is known, and list the important gaps at the end.
- Don't count silence as dislike, or one bad visit as a rule.
- Leave out anything intimate, medical, financial or told in confidence, even if it explains the taste. Exception: an allergy, a dietary limit or an access need that person wants remembered, written only as the rule for planning, such as "no nuts". Write as if each person will read it, because they may.

## 4. Write the two files

```
<names>-travel-taste/
  SKILL.md             how to use and update it
  references/
    taste.md           the taste, with a "Checked through" date
```

`SKILL.md` needs these parts and no personal facts beyond names:

- **Frontmatter:** a `name`, and a `description` that says which people and which requests it is for. Agents find a skill by these.
- **When to use it:** a trip, or choosing places, for these people.
- **Load:** read the taste file, then anything new since its date. The newest statement wins, then reviews after a visit, then choices, then guesses.
- **Choose:** give a true reason for a named person; say when only one of them will like it and what the other can do nearby; balance the day between them; offer one labeled stretch per trip.
- **Say:** options are not decisions. Print taste, never proof: no counts, quotes, dates or signs that someone was looked up.
- **Keep private:** write out the exclusions from step 3, with their one exception, and what the three labels mean. Whoever updates the skill later won't have this method.
- **Update:** the same day for a correction; after each reviewed visit; once at the end of a trip. Fix the wrong line instead of adding another, and move the "Checked through" date.

## 5. Connect it to feedback

Point the update step at a real source: votes and reviews in a trip app, a shared note, or one question at the end of each day: "What would you do again, and what would you skip?" If nothing feeds it, say so to the owner, because the profile will go stale.

## 6. Test it before handing it over

1. Put the folder where the owner's agent loads its private skills, never in a public repository. Start a new session, ask for a day plan for these people without naming the skill, and check that it loads. If you can't start one, give the owner that sentence to try, and say this part isn't checked yet.
2. Choose a city that was not used as evidence. Plan one day with the skill and one without it, the second in a session or sub-agent that hasn't seen the taste file. If you can't, say the comparison isn't independent. The day with it should be clearly theirs, and every pick should trace to a line in the taste file. If the two days look alike, the lines are too general: return to step 3.
3. Give it a trap: a famous place that one of them dislikes. The plan should leave it out or say who it's for.
4. Read the plan as each traveler. Remove anything that would make them feel watched.
5. Show the owner the taste file in plain words and ask only about the guesses that would change a plan.

Deliver the skill, the gaps that remain, and how it will be kept current.

Not for: planning one trip (`personalized-travel-atlas`), writing any other kind of skill (`skill-author`), or festival schedules (`festival-guide`).
