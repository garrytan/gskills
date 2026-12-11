# Ferrite EMI Suppression & Public Sources Reference

Clean-room lookup tables for frequency-matched ferrite material selection (NiZn vs. MnZn, Fair-Rite Type 31 vs. Type 43), resistive vs. reactive impedance regimes, DC-bias saturation derating, multi-turn parasitic capacitance trade-offs, and cable/enclosure placement rules.

## 1. Ferrite Material Selection Matrix (MnZn vs. NiZn)

Match ferrite chemistry and complex permeability (`mu = mu' - j*mu''`) to the offending noise band, DC current, and insulation needs:

| Material Family / Grade | Effective EMI Band | Initial `mu_i` (`B < 10 G`) | Saturation `B` @ `H` | Curie `T_c` | Volume Resistivity `rho` | Best Use & Isolation Caveat |
|---|---|---:|---|---:|---:|---|
| **Fair-Rite Type 31** (EMI MnZn) | **`1–500 MHz`** broadband | `1,500` | `3,600 G` @ `5 Oe` (`B_r = 2,600 G`, `H_c = 0.34 Oe`) | `> 130 C` | **`3,000 ohm-cm`** | Broadband cable/snap-on suppression (SMPS + VHF) without standard MnZn dimensional resonance; **moderate `rho`—insulate bare leads** |
| **Fair-Rite Type 43** (EMI NiZn) | **`20–250 MHz`** conducted/VHF | `800` | `3,500 G` @ `10 Oe` (`B_r = 2,200 G`, `H_c = 0.36 Oe`) | `> 130 C` | **`1e5 ohm-cm`** | Workhorse beads, cable sleeves, and HF common-mode chokes for clock/digital harmonics; high resistivity |
| **High-Freq NiZn** (e.g., `mu_i ~ 125–300`) | `200 MHz – 1+ GHz` | `125–300` | `~2,400–3,200 G` | `> 130–200 C` | `>= 1e5 ohm-cm` | UHF / high-speed serial harmonic suppression where Type 43 capacitance rolls off |
| **Power / Choke MnZn** (conventional) | `< 1–5 MHz` | `2,000–10,000` | `~4,000–5,000 G` | `> 130–200 C` | `10–500 ohm-cm` | Low-frequency line CM chokes only; suffers dimensional resonance and low resistivity above a few MHz |

## 2. Resistive (`R`) vs. Reactive (`X_L`) Impedance Dominance

Total ferrite impedance is `Z(f) = sqrt(R(f)^2 + X_L(f)^2)`, with `X_L(f) = 2*pi*f*L(f)` governed by real permeability `mu'` and core loss resistance `R(f)` governed by imaginary permeability `mu''`.

| Operating Region | Impedance Character | Circuit Effect & Design Rule |
|---|---|---|
| **Below `R = X_L` crossover** | Inductive (`X_L > R`) | Energy is stored/reflected rather than dissipated; **can resonate with low-ESR MLCCs** (`f_res = 1/(2*pi*sqrt(L*C))`), causing 10–20 dB PDN or EMI gain peaking |
| **Above `R = X_L` crossover** | Resistive (`R > X_L`) | Core loss dissipates RF noise as heat (lower `Q` than below crossover, though moderate peaking can still occur near crossover with low-ESR MLCCs—verify network-level damping across the full band) |
| **Above self-resonant freq (SRF)** | Capacitive (`X_C` dominates) | Inter-winding / stray capacitance shunts RF around the core; impedance falls monotonically with frequency |

- **Board-bead damping check:** When placing a ferrite bead in series with a power rail feeding low-ESR MLCCs, model `L_bead(I_dc)`, `R_bead(f)`, and load `C_eff` in SPICE (or measure with a VNA) and add bulk ESR damping if low-frequency peaking exceeds `2–3 dB`.

## 3. DC Bias Saturation & Temperature Derating

Applied magnetic field scales with net unbalanced current: `H [A/m] = N * I_dc / l_e` (`1 Oe ~= 79.58 A/m`, where `l_e` is effective magnetic path length in meters).

| Wiring Topology | Net DC Flux in Core | Engineering Consequence |
|---|---|---|
| **Single-wire / power-rail bead** | Full `I_dc` biases core toward `B_sat` | Effective `mu` and `Z(f)` can collapse **50–80%+** well below thermal current rating; always verify `Z(f)` at actual `I_dc` |
| **Common-mode (signal + return together)** | Forward and return DC currents cancel (`H_diff ~= 0`) | No differential DC saturation; core retains full `mu` against common-mode EMI currents `I_cm` |
| **Elevated core temperature** | `mu_i` shifts (`~1.25–1.3%/C` for 31/43) then collapses near `T_c` | Keep worst-case core temperature well below `T_c > 130 C` (typically `<= 85–105 C` continuous) |

## 4. Multi-Turn Parasitic Capacitance & SRF Trade-Offs

Increasing turns `N` through a ferrite core raises low-frequency impedance approximately as **`Z ~ N^2`** (below SRF), while inter-winding capacitance `C_p` lowers the self-resonant frequency `SRF = 1 / (2*pi*sqrt(L*C_p))`:

| Target Noise Band | Recommended Turns `N` | Winding & Geometry Rule |
|---|---|---|
| `> 100–300 MHz` (UHF / fast edges) | **`1 turn`** (single pass; stack cores in series if more `Z` needed) | Multi-turn `C_p` shunts VHF/UHF noise; longer sleeve or stacked cores beat extra turns |
| `10–100 MHz` (clock / digital harmonics) | **`2–3 turns`** (separated, non-overlapping) | Strong `4–9x` impedance boost below ~80–100 MHz if entry/exit leads stay separated |
| `1–30 MHz` (SMPS / conducted band) | **`3–5+ turns`** on Type 31 toroid/core | Keep input and output wires on opposite sides of core to minimize stray bypass `C_p` |

## 5. Cable, Enclosure & Split-Core Placement Rules

- **Boundary placement (`< lambda / 20`):** Mount cable ferrites directly at the noise-source connector or metallic enclosure exit bulkhead; leaving an unfiltered stub upstream lets that lead radiate before reaching the core.
- **Common-mode vs. differential pairs:** Pass **all conductors of a cable or differential pair together** through one common-mode core so differential signaling sees zero flux while common-mode current sees full `Z(f)` (never clamp a ferrite onto only one conductor of a differential pair).
- **Split-core (snap-on) air-gap loss:** Even a `25–50 um` dust gap or skewed latch between snap-on halves inserts reluctance `l_g / (mu_0 * A_e)`, depressing low-frequency `mu_e` compared to a solid toroid/sleeve; keep mating faces clean and positively latched, or prefer solid sleeves in production builds.
- **Signal integrity verification:** Verify rise time, insertion loss, mode conversion (`S_cd21`), and eye-diagram margin before freezing any ferrite on high-speed interfaces.

### Worked Check (Cable CM Suppression & Single-Wire Bias)
- A `1 m` power/sensor harness radiates at `3.2 MHz` (SMPS harmonic) and `96 MHz` (clock harmonic): a **Type 31** solid toroid/sleeve covers `1–500 MHz` (`3` separated turns per the 1–30 MHz rule if measured SRF stays above `96 MHz`; otherwise compromise to `2` separated turns, or pair a `3`-turn Type 31 core with a `1`-turn **Type 43** sleeve at the connector for `96 MHz`).
- Passing a `3 A` DC power lead *alone* through a `l_e = 30 mm` core generates `H = 1 * 3 / 0.030 = 100 A/m ~= 1.26 Oe` (significant saturation derating); routing **both `+V` and `GND` return together** cancels DC flux to zero while preserving full CM impedance.

## Public Sources
- Fair-Rite Type 31 Material Datasheet: https://fair-rite.com/31-material-data-sheet/
- Fair-Rite Type 43 Material Datasheet: https://fair-rite.com/43-material-data-sheet/
- Fair-Rite Application Note (*Specifying a Ferrite for EMI Suppression*): https://www.fair-rite.com/wp-content/uploads/2023/06/Specifying-a-Ferrite-for-EMI-Suppression.pdf
