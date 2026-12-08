# Hardening notes: system-load

- **Scope & anti-triggers:** Standalone (Node.js 20.11+). Use for checking CPU/memory headroom before launching heavy local builds or waiting for capacity; not for scheduled job health (`cron-doctor`) or disk cleanup (`scratch-space`).
- **Linux guest-tick accuracy & macOS headroom:** `node <this skill's folder>/scripts/load.mjs` parses 8-column Linux `/proc/stat` lines cleanly (excluding `guest` and `guest_nice` double-counted ticks), documents macOS `--min-mem 0` when inactive file cache inflates reported pressure, and provides a skip-when-busy wrapper while preserving the bounded `waitForCapacity` timeout contract.
- **Non-blocking defaults:** Always bound wait loops with an explicit timeout and report exact load/memory readings when refusing or deferring heavy work.
