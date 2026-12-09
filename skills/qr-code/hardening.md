# Hardening notes: qr-code

- **Scope & boundaries:** Standalone (Node.js >= 18; zero npm packages). Encodes URLs, Wi-Fi credentials, vCards, or short text into PNG, SVG, or terminal/Unicode text QR codes.
- **Secret & credential protection:** `scripts/qr.mjs` rejects URLs containing sensitive query parameters (tokens/keys/passwords), validates `--wifi` flags strictly (auth type, SSID/password escaping), encourages `--stdin` instead of shell history for secrets, and writes sensitive `--stdin` / Wi-Fi / vCard outputs with `0600` permissions.
- **No-clobber & safe writes:** Refuses to overwrite existing output files without `--overwrite`, uses atomic temp-file publish with `COPYFILE_EXCL` fallback, and refuses unknown CLI flags with exit code 2.
