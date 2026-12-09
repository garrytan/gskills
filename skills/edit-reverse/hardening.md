# Hardening notes: edit-reverse

- **Scope & boundaries:** Standalone (Node.js >= 18, `ffmpeg`, and `ffprobe` on `PATH`). Works strictly on local user-owned media (refuses remote URLs and never downloads footage). Use `video-clip` for single timestamped cuts and `launch-video` for scripting product demos.
- **Safe path & FFmpeg handling:** `scripts/edit.mjs` enforces `protocol_whitelist`, properly escapes single quotes (`'\''`) in FFmpeg concat/filter paths, validates `--reference` existence and prevents output aliasing with any source or reference file (even through symlinks/hard links), and scales vertical 9:16 caption sizing cleanly.
- **No-clobber & verification:** Refuses to overwrite existing outputs unless `--overwrite` is explicitly passed, writes via atomic temp files, verifies cut durations against the recipe, and exits non-zero on validation/usage errors.
