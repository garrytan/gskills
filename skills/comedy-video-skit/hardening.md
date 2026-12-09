# Hardening notes: comedy-video-skit

- **Scope & boundaries:** Standalone (Node.js >= 18 for `scripts/beats.mjs`; no GBrain or video API keys required). Writes ready-to-paste comedy skit prompts only (does not invoke video generators); use `comedy-punch-up` for written text jokes, `launch-video` for product launches, and `video-clip` for cutting existing recordings.
- **Timing & beat-table validation:** Supports 6 to 60 second skits (typically 10 to 30 seconds) with a 1-second silent beat before the reveal. `scripts/beats.mjs` validates strictly positive numeric durations, rejects unknown flags and overlapping/negative beats, enforces exact total-duration checks, and checks minimum deadpan pause timing.
- **Prompt safety:** Keep real private individuals and unapproved likenesses out of prompts; keep camera/tone deadpan through the punchline and include an explicit do-not-do block for the video model.
