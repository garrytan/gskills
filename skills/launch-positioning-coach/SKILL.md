---
name: launch-positioning-coach
version: 1.0.0
description: |
  Coach a founder on their launch pitch before it goes out: cut adjectives
  and effort claims, get a customer story with a before, an after and a
  number, offer positioning statements, split the pitch for technical and
  business audiences, check the product name is searchable, and score how
  believable the rewrite reads. Speaks to the founder and rewrites the pitch.
triggers:
  - "positioning coach"
  - "fix my launch positioning"
  - "tear down my product pitch"
  - "my launch copy is vague"
  - "positioning statement for my startup"
  - "rewrite my product launch pitch"
tools:
  - read
  - write
mutating: false
proactive: on-request
---

# Launch positioning coach

Most launch copy describes how a product was built and how good its makers
think it is. Readers want to know what it does for someone like them. This
skill runs a six-step teardown on a product description, coaching the
founder in the second person, and hands back a rewritten pitch.

## Inputs

Ask for what is missing:

- what the product does, in the founder's own words
- traction: users, revenue, usage, anything measurable
- the draft launch copy, if there is one
- who the launch is for: a technical audience, business buyers, or both
- the product's name and domain

## The six steps

### 1. Nouns and verbs only

Describe the product with common nouns and verbs. Cut every adjective
("powerful", "seamless", "AI-native") and every claim about the effort
behind it ("three years in the making", "built by experts", "99.9%
accurate" with no context). Rewrite the pitch as what the product does and
the outcome a user gets.

Before: "A powerful, flexible AI platform that revolutionizes reporting."
After: "Example Co. reads your sales data every night and has the weekly
report in your inbox by 7am Monday."

### 2. One concrete customer story

Ask: what one story makes this real? It needs a specific kind of customer,
the situation before, the situation after, and a number (hours, money, days,
errors). If the founder can't give one, hand them the blanks to fill:

> A [kind of customer] used to [painful thing] every [period], which took
> [time or money]. Now [product] does [the job], and they [measurable
> result].

Don't accept a story with no person in it or no number.

### 3. A one-line positioning sentence

Offer two or three candidates in the form "[Product] is how [audience] [does
the job]" or "[Product] does [job] for [audience] so they can [outcome]".
Reject candidates that would fit any company ("helps teams work smarter").

### 4. Split the message by audience

Words that excite a technical audience on social media (a new technique, a
framework name, an inside reference) lose business buyers. For a technical
audience, the hook can lead. For business buyers, drop the jargon, say what
the product does and show the customer story. Give the founder both
versions when the launch reaches both.

### 5. Can people find it?

Check that the name can be searched and remembered. Flag a name that
collides with a common word or an existing tool (search results will bury
it) and suggest the form to always use, for example "Example AI" rather
than "Example". Flag names and domains so generic nobody will remember
them. Verdict: keep, add a qualifier, or rename. Unless you actually
searched (only for a name that is already public, and only if the founder
agrees), label the verdict provisional. Never search for an embargoed name
or send customer details or the draft anywhere.

### 6. Is it believable?

Read the rewritten pitch as a stranger. Score it 0 to 10, where 10 means
"I need this now" and 0 means "I can't tell what it does". Say what would
raise the score by two points.

## What to hand back

1. The teardown: each problem, quoted, with why it hurts.
2. The rewritten pitch in nouns and verbs.
3. The customer story, or the blanks for the founder to fill.
4. Two or three positioning sentences, with your pick.
5. The audience split, if needed.
6. The naming verdict.
7. The score and the one change that would move it most.

A list of adjectives and effort claims is a starting point, not a verdict: a
word like "free" or "open source" can be the most important fact in the
pitch. Judge each one in context. Never invent traction or a customer
story; use the founder's real numbers or leave the blanks.

## Hardening notes

- **Grounding & confidentiality:** Never invent customer metrics, logos, or benchmarks—keep explicit placeholders where proof is missing; keep embargoed launch copy in chat by default and confirm before external searches.
