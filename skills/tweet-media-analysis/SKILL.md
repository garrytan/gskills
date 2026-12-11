---
name: tweet-media-analysis
version: 1.0.0
description: "Look at the images and video stills attached to an X post before summarising, quoting, judging or filing it. The picture is often the actual claim (a screenshot of a headline, a chart, another post), and a read of the text alone gets it wrong. Fetches the post and its media with the user's own X API token, or works from images the user pastes."
triggers:
  - "what's in the image on this post"
  - "analyze this tweet"
  - "read the screenshot in this tweet"
  - "what is this post responding to"
  - "file this tweet with its images"
tools:
  - exec
  - read
  - write
mutating: false
proactive: event
env:
  - X_BEARER_TOKEN
credentials:
  - provider: x
    kind: bearer
    scopes:
      - tweets:read
    mutating: false
    offline_capable: true
    via: direct
    env_fallback: X_BEARER_TOKEN
hardening_docs:
  - hardening.md
---

# Look at a post's media first

When a post has an image or video, the attachment is part of the text. A post
that says "this is the dumbest take of the year" means nothing until you read
the screenshot it's responding to. Never deliver a summary, a mood read, a
"best of" pick or an archive entry for a post whose media you haven't looked at.
If you can't see it, say "image not inspected" in the answer.

## Does it have media?

Any of these means yes: the post JSON has `attachments.media_keys`; a link
ends in `/photo/N` or `/video/N`; the text or an archived copy shows
`pic.x.com` or `pic.twitter.com`.

## Get the media

```bash
node skills/tweet-media-analysis/scripts/post-media.mjs https://x.com/someone/status/1234567890 /tmp/post-media
```

This reads the post through the X API with `X_BEARER_TOKEN` (the user's own
token), saves each photo at full size and the still frame of each video or
GIF, and prints the post text, author, date, alt text and saved files as
JSON. It downloads only from X's image host and never downloads video itself.
Exit 3 means some item couldn't be saved; the JSON says which.

Without a token, or for a protected post, ask the user for a screenshot or the
image itself.

## Read it

Open each image with a model that can see, and ask a question tied to the
task, for example: "This image is attached to a post that says: <text>. What
is in it? Copy any text in it exactly. What is the post responding to?"

- Copy text inside images word for word: headlines, captions, screenshots of
  other posts. That's usually the target of the post.
- For charts, write down the title, axes, units and source line.
- For a video, the still is only the first frame. Say so, and don't describe
  what happens in the video from it.

## Use it

- Cite what came from the image as from the image ("the attached screenshot
  reads: ...").
- If the image changes a read you already gave, say so plainly and correct it.
- When filing the post in the brain, keep the image beside the page (or in
  the user's storage) and note the post id and media key as the source.

See [hardening.md](hardening.md).
