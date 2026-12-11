# Closed-Loop Actuator State Machines & Deterministic CI Transport Fakes

Design contract and offline CI verification tables for firmware controlling closed-loop physical actuators (linear stages, focus actuators, gimbals, valves) over serial or fieldbus transports, using generic protocols and scripted fakes.

## Closed-Loop Actuator Move State Machine & Read-Back Contract

**Core invariant:** Never declare a move complete on open-loop timers or transport `ACK` alone (`ACK` proves only buffer receipt). Query and parse explicit position and status read-back (correlated by axis and `SEQ` ID on shared buses, or an explicit single-axis point-to-point transport guarantee), verify stopped status plus deadband, and **discard at least 1 post-move settle frame** while polling read-back before capture.

#### Generic Wire Read-Back Pattern (Protocol-Agnostic Example)

```text
Host -> Bus:  MOVE A0 1250 SEQ=42              # Command axis A0 to 1250 um
Bus  -> Host: ACK A0 SEQ=42                    # Transport receipt ONLY (not move-complete)
Host -> Bus:  STAT? A0 SEQ=43                  # Explicit status + position read-back poll
Bus  -> Host: OK A0 SEQ=43 POS=1180 MOVING=1 ERR=0x00
Host -> Bus:  STAT? A0 SEQ=44
Bus  -> Host: OK A0 SEQ=44 POS=1250 MOVING=0 ERR=0x00   # Stopped & |1250 - 1250| <= tol
# Enter SETTLING -> poll STAT? while discarding >= 1 frame -> fresh in-band check -> MOVE_COMPLETE
```

#### Exhaustive State x Event Transition Table

| State | `CMD_MOVE` | `TX_ACK` | `POLL_TICK` / `BUSY` | `READBACK_IN_BAND` (`MOVING=0`, `abs(err) <= tol`) | `SETTLE_DROPPED` (`>= N_settle`) | `TIMEOUT` / `ERR` | `CMD_RESET_FAULT` |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `IDLE` | Save `target`, `t0`, send `MOVE` -> `COMMANDING` | Log spurious | No-op | Ignore | Ignore | Latch -> `FAULT` | No-op (`OK`) |
| `COMMANDING` | `ERR_BUSY` | Arm poll -> `MOVING_POLL` | Check `(uint32_t)(now-t0)` | Wait ACK/poll | Ignore | Safe-stop -> `FAULT` | `ERR_BUSY` |
| `MOVING_POLL` | `ERR_BUSY` | Ignore | Send `STAT?`, parse | `dropped=0` -> `SETTLING` | Ignore | Safe-stop -> `FAULT` | `ERR_BUSY` |
| `SETTLING` | `ERR_BUSY` | Ignore | Poll `STAT?`; if `BUSY`/out-of-band reset `dropped=0` -> `MOVING_POLL` | Stay `SETTLING` | Fresh in-band check -> `MOVE_COMPLETE` -> `IDLE` | Safe-stop -> `FAULT` | `ERR_BUSY` |
| `FAULT` | `ERR_FAULT` | Ignore | Diag `STAT?` only | Ignore | Ignore | Keep stop latched | Clear -> `HOMING` |
| `HOMING` | `ERR_BUSY` | Poll home | Check home reply | Home OK -> `IDLE` | Ignore | Safe-stop -> `FAULT` | `ERR_BUSY` |

- **Settle discard (`N_settle >= 1`):** Ring-down, rolling-shutter overlap, and queued pipeline frames corrupt the first post-move frame. Keep polling `STAT?` in `SETTLING`; if `MOVING=1` or out-of-band recurs, reset `dropped=0` -> `MOVING_POLL`, requiring a fresh in-band read-back post-discard before signaling ready.
- **Timing, homing & watchdog:** Require verified `HOMING` after cold boot on incremental encoders. Compute deadlines via `(uint32_t)(now_ms - move_start_ms) >= move_timeout_ms` and tick non-blockingly from the main loop—never `delay_ms()`.

## Timeout, Retry & Fault-Recovery Transition Rules

| Fault Condition | Detection Criterion | Bounded Safe-Stop Response | Recovery Contract |
| --- | --- | --- | --- |
| Transient framing / CRC / mismatch | Truncated line, bad CRC, bad int, or wrong axis/`SEQ` | Reject reply (never default `pos` to `0`); retry `STAT?` up to `max_retries` (2-3) inside `move_timeout_ms` | Escalate to `FAULT` when retries or deadline exhaust |
| Move timeout / disconnected bus | `(uint32_t)(now_ms - move_start_ms) >= move_timeout_ms` while `MOVING=1` or bus silent | Attempt bus `STOP` **and** de-assert independent HW disable (STO/enable GPIO); require controller-side comm watchdog for unplugged bus (never assume `STOP` arrived without ACK) | Latch `FAULT` + stop-ACK status; forbid silent retry; require `CMD_RESET_FAULT` + `HOMING` |
| Stopped out of deadband (slip) | `MOVING=0` with `abs(pos_actual - pos_target) > tol_deadband` | Never coerce to success; latch `ERR_FOLLOWING` -> `FAULT` | Require re-home before trusting absolute coordinates |
| Controller fault / hard limit | Non-zero `ERR` bitmask or limit flag in `STAT?` | Safe-stop (bus `STOP` + HW disable), latch error -> `FAULT` | Clear only via `CMD_RESET_FAULT` + verified homing |
| Command while busy | `CMD_MOVE` arrives outside `IDLE` | Return `ERR_BUSY` without mutating `target` or `move_start_ms` | Caller waits for completion or issues explicit abort |

## Deterministic Scripted-Transport Fakes for Offline CI

Isolate buses behind `Transport` (`write`, `read`), optional HW-disable hook, and injected monotonic `Clock` (`now_ms()`, `advance_ms(dt)`). Forbid wall-clock `sleep()` and wall-time assertions so CI stays scheduler-independent.

| Required CI Fake Scenario | Scripted Transport & Clock Behavior | Required Assertions |
| --- | --- | --- |
| 1. Nominal move, settle & re-motion | Reply `ACK`, `MOVING=1` x3, `MOVING=0 POS=target`, then inject `MOVING=1` mid-`SETTLING` before final `MOVING=0`; stream `F0, F1, F2` | `SETTLING` resets to `MOVING_POLL` on resumed motion, discards `>= 1` post-stop frame, confirms fresh in-band status |
| 2. Fragmented / noisy bytes | Split `OK A0 SEQ=44 POS=1250 MOVING=0 ERR=0x00` into 1-byte chunks with async log line | Parser reassembles full frame without dropping tokens or false matches |
| 3. Malformed / wrong-axis/`SEQ` | Inject bad CRC, `POS=???`, missing newline, wrong axis `A1`, or stale `SEQ` | Rejects reply, retries bounded times, never defaults `POS=0`, recovers or faults |
| 4. Timeout, tick wrap & lost `STOP` | Script unplugged bus across `0xFFFFFF00 -> 0x00000100` and drop `STOP` reply | Faults at exact virtual deadline in bounded ticks (no wall-time check), de-asserts HW disable & records unacked `STOP` |
| 5. Stopped short of deadband | Script `MOVING=0 POS=target - 5*tol` | Refuses `MOVE_COMPLETE`, transitions to `FAULT` (`ERR_FOLLOWING`) |
| 6. Fault lock & re-home gate | Send `CMD_MOVE` in `FAULT`, then `CMD_RESET_FAULT` + scripted `HOMING` | `CMD_MOVE` rejected while faulted; succeeds only after reset + home -> `IDLE` |

## Mutation-Kill Verification Discipline in CI

Line coverage alone cannot prove safety gates run. Execute automated mutation checks on the FSM and parser, requiring **100% mutant kill** on safety transitions:

| Safety-Critical Mutant | Expected Failing Test | Risk if Mutant Survives |
| --- | --- | --- |
| Skip `STAT?` read-back (complete on `TX_ACK`) | Nominal move & timeout tests fail | Suite passes open-loop blind moves |
| Set `N_settle = 0` or ignore `BUSY` in `SETTLING` | Settle & mid-settle re-motion test fails | Stale mid-motion frames leak into capture |
| Invert or delete `move_timeout_ms` guard | Virtual-clock timeout & wrap tests fail | Stalled actuator hangs firmware forever |
| Bypass deadband (`abs(pos - target) <= tol` -> `true`) | Stopped-short / slip test fails | Slipped steps report false `MOVE_COMPLETE` |
| Ignore axis/`SEQ`/CRC or default bad parse to `pos=0` | Malformed / wrong-axis test fails | Delayed other-axis or corrupt bytes spoof target |
| Drop HW-disable / unacked-`STOP` path on `FAULT` | Disconnected-bus timeout test fails | Unplugged powered actuator keeps driving unseen |

## Troubleshooting

| Observed Failure | Primary Root Cause | Corrective Action |
| --- | --- | --- |
| First post-move frame blurred | Missing `>= 1` settle discard or motion resumed in `SETTLING` | Poll `STAT?` in `SETTLING`, reset on `BUSY`, verify fresh in-band post-discard |
| CI tests flake under load | Wall-clock `sleep()` or wall-time assertions | Assert virtual `Clock` deadline + bounded ticks with scripted `Transport` |
| Unplugged actuator keeps driving | Relied solely on bus `STOP` over dead link | Add controller comm watchdog + HW disable line; test lost-`STOP` path |
| Other-axis reply completes move | Replies omit axis/`SEQ` on shared bus | Include axis + `SEQ` in replies (or dedicated point-to-point transport) |
