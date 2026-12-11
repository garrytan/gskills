# Closed-Loop Actuator State Machines & Deterministic CI Transport Fakes

Design contract and offline CI verification tables for firmware controlling closed-loop physical actuators (linear stages, focus actuators, gimbals, valves) over serial or fieldbus transports, using generic protocols and scripted fakes.

## Closed-Loop Actuator Move State Machine & Read-Back Contract

**Core invariant:** Never declare a move complete on an open-loop timer or transport `ACK` alone. An `ACK` proves only that bytes reached the controller buffer—not that motion finished or settled. Always query and parse explicit position and motion-status read-back over the bus, verify stopped status plus deadband tolerance, and **discard at least 1 post-move mechanical settle frame/sample** before releasing measurements or captures.

#### Generic Wire Read-Back Pattern (Protocol-Agnostic Example)

```text
Host -> Bus:  MOVE A0 1250          # Command axis A0 to 1250 um
Bus  -> Host: ACK                   # Transport receipt ONLY (not move-complete)
Host -> Bus:  STAT? A0              # Explicit status + position read-back poll
Bus  -> Host: OK POS=1180 MOVING=1 ERR=0x00
Host -> Bus:  STAT? A0
Bus  -> Host: OK POS=1250 MOVING=0 ERR=0x00   # Stopped & |1250 - 1250| <= tol
# Enter SETTLING -> discard >= 1 post-move frame/sample -> emit MOVE_COMPLETE
```

#### Exhaustive State x Event Transition Table

| State | `CMD_MOVE` | `TX_ACK` | `POLL_TICK` / `BUSY` | `READBACK_IN_BAND` (`MOVING=0`, `abs(err) <= tol`) | `SETTLE_DROPPED` (`>= N_settle`) | `TIMEOUT` / `ERR` | `CMD_RESET_FAULT` |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `IDLE` | Save `target`, `t0`, send `MOVE` -> `COMMANDING` | Log spurious | No-op | Ignore | Ignore | Latch -> `FAULT` | No-op (`OK`) |
| `COMMANDING` | `ERR_BUSY` | Arm poll -> `MOVING_POLL` | Check `(uint32_t)(now-t0)` | Wait ACK/poll | Ignore | Send `STOP` -> `FAULT` | `ERR_BUSY` |
| `MOVING_POLL` | `ERR_BUSY` | Ignore | Send `STAT?`, parse | `dropped=0` -> `SETTLING` | Ignore | Send `STOP` -> `FAULT` | `ERR_BUSY` |
| `SETTLING` | `ERR_BUSY` | Ignore | Check timeout | Stay `SETTLING` | Emit `MOVE_COMPLETE` -> `IDLE` | Send `STOP` -> `FAULT` | `ERR_BUSY` |
| `FAULT` | `ERR_FAULT` | Ignore | Diag `STAT?` only | Ignore | Ignore | Keep stop latched | Clear -> `HOMING` |
| `HOMING` | `ERR_BUSY` | Poll home | Check home reply | Home OK -> `IDLE` | Ignore | Send `STOP` -> `FAULT` | `ERR_BUSY` |

- **Post-move settle frame discard (`N_settle >= 1`):** Residual mechanical ring-down, rolling-shutter overlap, and queued DMA/pipeline frames corrupt the first post-move readout. Discard `>= 1` complete post-move frame/sample (more if step-response ring-down exceeds 1 frame period) before signaling capture readiness.
- **Rollover-safe timing, homing & watchdog honesty:** Require verified `HOMING` after cold boot on incremental encoders before absolute moves. Compute deadlines via `(uint32_t)(now_ms - move_start_ms) >= move_timeout_ms` and advance the FSM via non-blocking main-loop ticks so the watchdog stays honest—never block in `delay_ms()`.

## Timeout, Retry & Fault-Recovery Transition Rules

| Fault Condition | Detection Criterion | Bounded Response | Recovery Contract |
| --- | --- | --- | --- |
| Transient bus framing / CRC / short read | Truncated line, bad checksum, missing token, or invalid int | Reject reply (never default `pos` to `0`); retry `STAT?` up to `max_retries` (2-3) within `move_timeout_ms` | Escalate to `FAULT` when retries or deadline expire |
| Move timeout (jam / stall / unplugged) | `(uint32_t)(now_ms - move_start_ms) >= move_timeout_ms` while `MOVING=1` or silent | Immediately transmit `STOP`, log `target` vs last valid `pos`, enter `FAULT` | Forbid silent retry; require `CMD_RESET_FAULT` + `HOMING` |
| Stopped out of deadband (slip) | `MOVING=0` with `abs(pos_actual - pos_target) > tol_deadband` | Never coerce to success; latch `ERR_FOLLOWING` -> `FAULT` | Require re-home before trusting absolute position |
| Controller fault / hard limit | Non-zero `ERR` bitmask or limit flag in `STAT?` | Transmit `STOP`, latch error code -> `FAULT` | Clear only via `CMD_RESET_FAULT` + verified homing |
| Command while busy | `CMD_MOVE` arrives outside `IDLE` | Return `ERR_BUSY` without mutating `target` or `move_start_ms` | Caller waits for completion or sends explicit abort |

## Deterministic Scripted-Transport Fakes for Offline CI

Isolate physical buses behind a narrow `Transport` interface (`write(bytes)`, `read(max_len, timeout_ms)`) and injected monotonic `Clock` (`now_ms()`, `advance_ms(dt)`). Forbid real wall-clock `sleep()` in offline unit/integration suites so tests run deterministically in milliseconds without hardware.

| Required CI Fake Scenario | Scripted Transport & Clock Behavior | Required Assertions |
| --- | --- | --- |
| 1. Nominal move + settle discard | Reply `ACK`, `MOVING=1` x3, `MOVING=0 POS=target`; stream `F0, F1, F2` | `STAT?` polls occurred, `F0` (`>= 1` post-move frame) discarded in `SETTLING`, capture used `>= F1` |
| 2. Fragmented / noisy bytes | Split `OK POS=1250 MOVING=0 ERR=0x00` into 1-byte chunks with interleaved async log | Parser reassembles full frame without dropping tokens or false matches |
| 3. Malformed / wrong-axis reply | Inject bad CRC, `POS=???`, missing newline, or wrong axis ID | Parser rejects, increments bounded retry, never coerces `POS=0`, recovers or faults |
| 4. Move timeout + tick wrap | Script `MOVING=1` indefinitely; advance clock past `move_timeout_ms` across `0xFFFFFF00 -> 0x00000100` | Sends `STOP`, enters `FAULT`, returns `ERR_TIMEOUT` in `< 10 ms` wall time |
| 5. Stopped short of deadband | Script `MOVING=0 POS=target - 5*tol` | Refuses `MOVE_COMPLETE`, transitions to `FAULT` (`ERR_FOLLOWING`) |
| 6. Fault lock & re-home gate | Send `CMD_MOVE` in `FAULT`, then `CMD_RESET_FAULT` + scripted `HOMING` | `CMD_MOVE` rejected while faulted; succeeds only after reset + home returns `IDLE` |

## Mutation-Kill Verification Discipline in CI

Line coverage alone cannot prove safety gates execute. Run automated mutation testing (or a CI mutant-injection pass) on the state machine and parser, requiring **100% mutant kill** on safety transitions:

| Safety-Critical Mutant | Expected Failing Test | Risk if Mutant Survives |
| --- | --- | --- |
| Skip `STAT?` read-back (complete on `TX_ACK`) | Nominal move & timeout tests fail | Suite passes open-loop blind moves |
| Set `N_settle = 0` (drop settle discard) | Settle-frame discard test fails | Stale mid-motion / ring-down frames leak into capture |
| Invert or delete `move_timeout_ms` guard | Virtual-clock timeout & wrap tests fail | Stalled actuator hangs firmware forever |
| Bypass deadband (`abs(pos - target) <= tol` -> `true`) | Stopped-short / slip test fails | Slipped steps report false `MOVE_COMPLETE` |
| Default bad parse to `pos = 0` / ignore CRC | Malformed-reply test fails | Bus corruption spoofs home position `0` |
| Drop `STOP` on `FAULT` transition | Fault wire-transcript test fails | Actuator stays energized driving into hard stop |

## Troubleshooting

| Observed Failure | Primary Root Cause | Corrective Action |
| --- | --- | --- |
| First post-move frame blurred | Missing `>= 1` settle discard or mid-move buffered frame | Enforce `SETTLING` discarding `>= 1` complete post-move frame |
| CI tests flake on busy runners | Wall-clock `sleep()` or OS timer jitter | Replace with injected `Clock` + scripted `Transport` fake |
| Reports success on stalled axis | Completed on `ACK`/timer instead of `STAT?` + deadband | Gate strictly on parsed `MOVING=0` and `abs(pos - target) <= tol` |
| High coverage yet protocol bugs slip | Tests check "no crash" instead of transcripts/guards | Enforce CI mutation-kill matrix on read-back, settle, timeout, deadband, and `STOP` |
