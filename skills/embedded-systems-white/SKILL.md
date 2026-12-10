---
name: embedded-systems-white
version: 1.0.0
description: "Embedded firmware architecture, microcontroller board bring-up, ISRs, watchdogs, DMA ping-pong and ring buffers, bootloaders, fixed-point math, and low-power design from Elecia White's Making Embedded Systems. Optionally composes art-of-electronics."
triggers:
  - "embedded firmware architecture"
  - "mcu board bring-up checklist"
  - "isr watchdog and critical sections"
  - "dma ping-pong ring buffer"
  - "embedded fixed-point and stack watermark"
  - "low-power sleep and back-powering"
tools:
  - read
mutating: false
proactive: on-request
composes:
  - skill: art-of-electronics
    mode: optional
    sections:
      - "Section 2"
      - "Section 3"
    role: "logic-level safety, I2C pull-up bounds, and hardware switch debounce"
---

# Embedded Systems Firmware Engineering Standard (Elecia White)

**Source authority:** *Making Embedded Systems: Design Patterns for Great Software* (Elecia White, O'Reilly Media, 2011).

## Composed Skills
- `art-of-electronics` (optional, Sections 2–3): logic-level voltage domains, I2C pull-up sizing, and hardware switch debounce/ESD boundaries.

## Composability Contract
- **Standalone mode:** Load directly for microcontroller firmware architecture, HAL/driver design, PCB bring-up, interrupt/state-machine concurrency, watchdog hygiene, SPI/I2C/UART/DMA buffering, bootloader/OTA safety, RAM/flash/speed profiling, fixed-point math, and battery power budgeting.
- **Companion mode (with hardware-firmware and blueprint workflows):** Governs MCU-to-peripheral pin/bus contracts, 3-GPIO hardware revision strapping, DMA ping-pong sizing, power-gating back-power prevention, and bring-up/manufacturing test plans.

## Section 1. System Architecture, HALs & Hardware Bring-Up
1. **Three-View Architecture Before Coding:** Draw (a) **Architecture Block Diagram** (MCU center, buses inside, peripherals outside, separating bus drivers from device drivers), (b) **Hierarchy of Control** (flags shared-resource contention across unrelated branches), and (c) **Layered View** (box width scales with complexity and caller fan-in; shared drivers stretch wide automatically).
2. **Imaginary Deficient Minion Rule:** Design every module boundary as if handing that whole subtree to a slightly deficient collaborator whose bad code must not corrupt yours. Minimize state crossing boundaries and delegate owned subtrees, not isolated test/doc chores.
3. **MVC PC Sandbox:** Route all core algorithm inputs and outputs through a single interface so timestamped host script files act as the View and platform glue as the Controller—enabling deterministic PC regression testing before custom PCBs arrive.
4. **Datasheet 88/10/2 & Backwards-Read Protocol:** For a new MCU, skip the electrical datasheet and generic ARM core manual initially (88% extraneous, 10% duplicated) and go straight to the silicon vendor's family User Manual. For peripheral chips, check errata first, skip front-page summaries, read *Description* deeply, then *Theory of Operation* and timing diagrams; read the front-page summary only after the driver works.
5. **Bring-Up Hygiene & Diagnostics:**
   - **Three-Board Tie-Breaker:** Always request 3 boards (1 active, 1 compare, 1 tie-breaker for microscopic solder defects).
   - **Hardware Self-Versioning:** Strap 3 GPIOs to pull-down resistors (8 board revisions); enable weak internal pull-ups at boot, read the ID, then match pulls to observed levels so they stop bleeding current.
   - **Serial Scope Bring-Up ("UU3"):** Transmit `"UU3"` (`0x55` = alternating `01010101` clock, `0x33` = half-speed `00110011` clock) to verify baud rate, polarity, and framing on a scope in one glance.
   - **Version & Checksum Everything:** Use `A.B.C` (1B major, 1B minor, 2B build) auto-printed at boot; independently version and CRC firmware, external flash assets, EEPROM layouts, and wire protocols.

## Section 2. Real-Time Flow, Interrupts, Timers & Watchdogs
1. **State Machines:** Choose the smallest, least-duplicated form (state-centric `switch`, hidden-transition `NextState()`, event-centric `switch`, OO State pattern, or CSV-generated `state × event` table). Always handle every cell—including "impossible" events—and include safety timeouts.
2. **`volatile` & Critical Sections:**
   - Mark every memory-mapped register and every ISR-shared global `volatile`. If firmware works at `-O0` and hangs at `-O2`, check missing `volatile` and uninitialized variables first.
   - **Save-and-Restore Interrupt Masking:** Never use bare `disable_irq()` / `enable_irq()`; return prior interrupt state from `disable_interrupts()` and pass it to `enable_interrupts(prev)` so nested helper critical sections cannot re-enable interrupts early.
   - **Prevent Bare-Metal Priority Inversion:** Never mask *only* one high-priority IRQ in `main()` while leaving medium-priority IRQs (like debug UART) enabled—mask all interrupts at or below the resource's highest user priority (e.g., via `BASEPRI` on Cortex-M).
3. **Timers, Debouncing & Rollover Safety:**
   - **Perceptual Debounce Budget:** >250 ms feels broken, 100 ms noticeable, <50 ms snappy. Never interrupt directly on a bouncy switch; poll at ~10 ms (100 Hz) requiring 3–5 consecutive identical readings.
   - **49.7-Day Rollover Guard:** Unsigned 32-bit 1 ms ticks wrap every 49.7 days. Never compare raw `TimeNow()` directly; compute all elapsed intervals via branchless unsigned subtraction `(uint32_t)(now - since)`.
   - **Prescaler-Compare Sizing:** Solving `f_timer = clockIn / (prescaler * compareReg)` is NP-complete in integers; factor `clockIn / f_timer` or brute-force over valid hardware prescaler taps on the host.
4. **Watchdog Discipline:** Never kick a hardware watchdog in a timer ISR, inside `DelayMs()`, or scattered across subroutines. Kick it in **one choke point** in the main loop proving whole-system liveness (or use a task-heartbeat bitmask under an RTOS). Log a boot banner when enabled so production never ships with WDT off.

## Section 3. Peripherals, Buffering & Firmware Updaters
1. **Four-Tier Buffering Ladder (8,197× Overhead Gap):** On a 1 MHz SPI stream, interrupt context-switch cost drops from 20 MHz (bit-bang) → 1.25 MHz (byte IRQ) → 156 kHz (16B FIFO) → 2.44 kHz (512B DMA ping-pong). Default to DMA ping-pong for any sustained stream (>16 bytes) and keep the ISR to pointer-swap + flag.
2. **FIFO Watermark Formula:** `bytes_needed = ceil(max_interrupt_latency / time_per_byte)`.
3. **Lockless SPSC Circular Buffers:** Firmware spends 50% of its life with pointers wrapped around. Force buffer size to a power of two (`((write - read) & (size - 1))`), reserve 1 blank sentinel slot, and let producer touch only `write` and consumer touch only `read`.
4. **Bootloader & Brick-Loader Safety:**
   - Prefer **onboard ROM bootloaders** or **dual-bank A/B flash** with automatic rollback.
   - If forced into a **RAM-resident brick loader**, minimize the unrecoverable "dangerous time" (between flash erase and verified rewrite): download the full image into scratch RAM, verify cryptographic signature (e.g., Ed25519/ECDSA over SHA-256), target-hardware/version metadata, and transfer CRC integrity (a CRC alone never authorizes flashing), verify the loader's own integrity, mask interrupts, and erase+program in one uninterrupted pass. Prove RAM execution first with a tiny "RAM Blinky."
   - Copy the vendor default `.ld` linker script and make small incremental edits verified in the `.map` file.

## Section 4. Resource Budgets, Profiling, Fixed-Point Math & Low Power
1. **Stack Watermarking:** Pre-fill an oversized debug stack with `0xDEADC0DE`, torture-test all paths and worst-case IRQ nesting, measure undisturbed bytes, and ship with **≥25% headroom**.
2. **Four-Tool Profiling & Timing-Neutral Tracing:**
   - Use **4–16 byte RAM trace buffers** (1–2B event codes dumped outside hot paths) or **spare GPIO + scope** for timing Heisenbugs.
   - For CPU hotspots without hardware trace, run an **asynchronous sampling profiler**: a high-priority nested timer ISR at a frequency **non-divisible** into any system tick (e.g., 1.7 Hz against 10/15 Hz) logging interrupted PCs to RAM and binning against the `.map` file.
   - Audit `.map` "Archive member included because of" to catch accidental pulls (`printf`, 64-bit `__aeabi_ldivmod`, software floats).
3. **Fixed-Point & Math Hygiene:**
   - On FPU-less MCUs, even one `float` add pulls ≥532B of software emulation; on single-precision FPUs (Cortex-M4F), always suffix literals with `f` (`3.14f`) to prevent silent software `double` pulls.
   - Never divide a small integer delta by a large divisor (truncates to 0); widen *before* multiplying (`int64_t`); replace constant division `1/D` with `(x * MULT) >> SHIFT`; use power-of-two implicit LUT steps with half-step center biasing and strict bounds checks.
4. **Low-Power & Battery Engineering:**
   - **Prevent Back-Powering:** Before cutting power to an external chip (or holding it in reset), set connected MCU pins to input+pull-down or output-low—never high/pull-up, or current flows through the chip's internal ESD protection diodes and damages it.
   - **Sleep-Veto Callback Table:** Let active peripherals register veto callbacks queried before entering deeper sleep modes.
   - **Time-Base Compensation:** Discipline cheap 32.768 kHz sleep crystals periodically against a fast precision crystal or GPS PPS.
   - **Current Measurement:** Disconnect debug probes before measuring; use an auto-ranging profiler (PPK2/Otii/Joulescope) or scope across a shunt (beware high-ohm shunt burden voltage browning out active wake bursts).
   - **RF Reality:** Never roll a custom wireless stack on v1 (environmental physics like spring tree leaves absorbing 2.4 GHz will blindside bench tests); buy a certified module first.

## Section 5. Modern Cortex-M / RISC-V Calibration Notes
- **ISRs & Atomicity:** On Cortex-M3/M4/M7/M33+, avoid global `__disable_irq()` inside ISRs and use NVIC priority grouping with `BASEPRI`; on Cortex-M0/M0+ (which lack `BASEPRI`), use brief save-and-restore `PRIMASK` critical sections. On load-store RISC/ARM cores, `REG |= BIT` is 3 instructions (not atomic)—use hardware `BSRR`/`SET`/`CLR` registers, C11 `<stdatomic.h>`, and `__DMB()` + D-cache maintenance around DMA buffers.
- **Sleep Entry Race:** On Cortex-M, execute `WFI` with `PRIMASK` set (or MSP430 atomic `LPM3 | GIE`) so an interrupt cannot slip between checking `gInterruptCause == 0` and entering sleep.
- **Cryptography:** Ignore legacy references to DES or short keys; use AES-128/256, ChaCha20-Poly1305, Ed25519/ECDSA, SHA-256, and MCUboot or hardware secure elements.
