# Synthetic Telemetry & Durability Mini-Handbook

*Clean-room demonstration fixture bundled for zero-cost `book-to-skills --demo` verification.*

## Chapter 1: Atomic Durability Before Acknowledgment

Never report a durable state transition as complete until the replacement payload has been written to a sibling temporary file, flushed to storage, and atomically renamed over the target path. In-place truncation exposes readers to partial JSON payloads whenever a process receives SIGKILL mid-write.

### Operating Envelope and Trade-Offs

For high-frequency telemetry counters where losing the last two seconds of samples is acceptable, buffered periodic flushes reduce storage wear by 10x. For financial ledgers, lease locks, and completion registries, synchronous rename-after-fsync is mandatory regardless of write amplification.

## Chapter 2: Fenced Leases Over Bare PID Files

Short-lived command-line workers must never rely solely on operating-system process IDs to detect stale locks. Process identifiers wrap and short CLI processes exit normally while downstream pipeline stages remain in flight. Instead, issue a UUID lease token with an explicit wall-clock expiry timestamp, renew it with bounded heartbeats between work chunks, and require every commit or release operation to present the live lease token inside a serialized mutex.

## Chapter 3: Bounded Subprocess Quotas

Every external parser or rasterizer invoked on untrusted input must execute with shell disabled, bounded stdout and stderr buffers, a hard per-item wall-clock deadline, and a live scratch-directory disk quota check. Checking disk usage only after a subprocess exits allows a malformed archive or image stream to exhaust local storage before the guard ever triggers.

### Reference Limits Matrix

| Resource Guard | Default Ceiling | Enforcement Mode | Recovery Action |
| --- | --- | --- | --- |
| Subprocess stdout | 4 MiB | Streaming byte counter | Kill process group; fail closed |
| Scratch disk quota | 256 MiB | Live 50 ms polling interval | Terminate child tree; clean scratch |
| Lease TTL | 30 minutes | Wall-clock expiry + fenced token | Renew via heartbeat or atomic takeover |

## Chapter 4: Deep-Dive Provenance Chains

Compact operational rules work best when routine in-envelope checks stay shallow at zero extra hops, while boundary derivations, apparent contradictions between chapters, or "why" questions escalate cleanly from the rule to its verified atom slug, book digest, and exact normalized source offset.
