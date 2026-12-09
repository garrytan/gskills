---
name: hardware-supply-chain
version: 1.0.0
description: "Live-verified hardware BOM sourcing, vendor datasheet and STEP verification, authorized distributor API lookup, lifecycle and factory leadtime gating, and v0.1-vs-v1 make-vs-buy discipline. Synthesizes practitioner sourcing principles (Huang, NASA RP-1228, Ashby, Hopp & Spearman, SAE AS5553) and optionally composes dfm-bralla."
triggers:
  - "verify hardware bom"
  - "live bom sourcing"
  - "distributor stock and factory leadtimes"
  - "check part lifecycle eol"
  - "make vs buy hardware staging"
  - "verify vendor step and datasheet"
tools:
  - exec
  - read
mutating: false
proactive: on-request
credentials:
  - provider: exa
    kind: api_key
    scopes:
      - search:read
    mutating: false
    offline_capable: true
    optional: true
    via: direct
    env_fallback: EXA_API_KEY
  - provider: digikey-client-id
    kind: oauth2
    scopes:
      - products:read
    mutating: false
    offline_capable: true
    optional: true
    via: direct
    any_of_group: digikey
    any_of_min: 2
    env_fallback: DIGIKEY_CLIENT_ID
  - provider: digikey-client-secret
    kind: oauth2
    scopes:
      - products:read
    mutating: false
    offline_capable: true
    optional: true
    via: direct
    any_of_group: digikey
    any_of_min: 2
    env_fallback: DIGIKEY_CLIENT_SECRET
  - provider: mouser
    kind: api_key
    scopes:
      - catalog:read
    mutating: false
    offline_capable: true
    optional: true
    via: direct
    env_fallback: MOUSER_API_KEY
composes:
  - skill: dfm-bralla
    mode: optional
    sections:
      - "Section 1"
    role: "process-capability and tolerance-cost reality check"
---

# Hardware Supply Chain & Live BOM Verification

## Composed Skills
- `dfm-bralla` (optional, Section 1): process-capability and tolerance-cost reality check for low-volume vs. production sourcing.

## Core Law: Never Trust Memory for Part Numbers, Prices, Stock, or Physical Specs
Every SKU, unit price, stock status, lead time, optical/mechanical dimension, and vendor IP compatibility MUST be live-verified on the vendor or authorized distributor page before entering CAD, a blueprint BOM, or a purchase order. Memorized part numbers frequently hallucinate nonexistent SKUs, stale prices, discontinued accessories, or wrong glass/board thicknesses.

## 1. Mandatory 4-Step Verification Ladder
1. **Exa Neural Search (via the `exa` skill or Exa API):** Discover authorized distributors, official STEP models, mechanical drawings, EOL notices, and FPGA/sensor IP compatibility matrices.
2. **Direct Vendor Fetch:** Read live specs, prices, and lead times on open vendor and distributor pages (e.g., Mouser, Arrow, DigiKey, Pololu, Adafruit, SparkFun, and manufacturer product pages).
3. **Official Distributor APIs & User Browser Fallback (for JS-heavy or rate-limited catalog pages):** Query authorized distributor APIs (Step 4: DigiKey Product Information API v4 or Mouser Search API) when an automated HTTP fetch returns 403/429 or an empty JS shell. If no authorized API covers the vendor, ask the user to verify the page in their own browser rather than guessing a price or SKU.
4. **Live Supply-Chain APIs (use when credentials exist):**
   - **Tier 1 (free, high ROI):** DigiKey Product Information API v4 + Mouser Search API for live stock, volume price breaks, lead times, and parametric filtering.
   - **Tier 2 (spot checks):** Nexar / Octopart GraphQL free evaluation tier.
   - **Tier 3 (restricted silicon/sensors):** Flag human-led NDA + RFQ distributor accounts explicitly as a human gate — never invent public unit prices for NDA-gated silicon.

## 2. Six Hard Pre-CAD / Pre-PO Reality Gates
1. **Exact SKU, Region & Gender Gate:** Verify regional SKUs (e.g., US `-0000` vs EU/UK `-0005` dev kits) and mechanical gender (camera-side female lens mount comes from a *lens-to-camera* adapter, never *camera-to-lens*).
2. **Official Drawing & STEP Before CAD Lock:** Pull the vendor's mechanical drawing and STEP model before freezing enclosure envelopes (check removable knobs/connectors, mounting grids, and real optical glass thickness `t` for `t*(1 - 1/n)` focus shift).
3. **Power & Thermal Headroom Gate (System Peak):** Sum real datasheet peak **power (watts = V × I per rail)** across ALL loads (compute + TEC + actuators + display/fans), divide each regulated rail by its converter efficiency (~85–90%), and convert back to input current (`I_in = P_in / V_in`) before sizing USB-C PD bricks or power modules. Flag any source saturation explicitly.
4. **Lifecycle, Lead-Time & Counterfeit Gate (SAE AS5553):** Check manufacturer EOL notices, 26–52 week factory lead times, vendor holiday closures, and distributor stock. Prefer authorized distributors; mark broker/grey-market quotes explicitly as `BROKER / UNVERIFIED`.
5. **Make-vs-Buy Staging (`v0.1` vs `v1`):** For `v0.1` works-like prototypes, default to COTS off-the-shelf power, motion, and compute modules (zero custom PCB lead time, zero SMD bring-up risk). Reserve custom multi-layer PCBs, qualified dynamic flex, and tight-tolerance (`<= +/-0.020 mm`) CNC housings for `v1` after physical bench validation.
6. **Stock-Tier Manufacturing Reality (Ashby / Bralla / Factory Physics):** Verify whether online fab/CNC shops actually stock the specified material and meet the tolerance tier (e.g., Isola 370HR vs equivalent FR-4, PETG-CF vs MJF PA12, `+/-0.020 mm` optical datums require shimming or custom precision machining, and dynamic flex cycle-life claims require supplier qualification).

## 3. Honest BOM Evidence Contract
Every BOM row MUST carry an explicit status tag:
- `VERIFIED (YYYY-MM-DD, vendor, stock/lead)` — live price and SKU read directly from vendor/distributor page or API.
- `EST.` — placeholder estimate (must be separated from the verified subtotal).
- `RFQ / NDA` — distributor-gated part requiring human quote.
Never emit a purchase order with unverified SKUs, discontinued accessories, or mixed verified/estimated totals.
