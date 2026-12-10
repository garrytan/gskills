---
skill: qr-code
tier: full
last_researched: 2026-12-10
refresh_cadence_days: 90
research_scope: "QR byte-mode capacity limits, quiet zones, Wi-Fi escaping, and vCard payload rules"
sources:
  - url: "https://www.qrcode.com/en/about/standards.html"
    title: "QR Code Standards (ISO/IEC 18004) — DENSO WAVE"
    checked_at: 2026-12-10
    license_class: official_docs
  - url: "https://www.qrcode.com/en/about/version.html"
    title: "Information Capacity and Versions of QR Code — DENSO WAVE"
    checked_at: 2026-12-10
    license_class: official_docs
  - url: "https://datatracker.ietf.org/doc/html/rfc6350"
    title: "RFC 6350: vCard Format Specification"
    checked_at: 2026-12-10
    license_class: public_spec
  - url: "https://www.rfc-editor.org/info/rfc3986/"
    title: "RFC 3986: Uniform Resource Identifier (URI) Generic Syntax"
    checked_at: 2026-12-10
    license_class: public_spec
---

# qr-code — Research Notes

## Current State of the Art

- ISO/IEC 18004:2024 (4th edition) defines 40 QR symbol versions (21x21 to 177x177 modules) and four Reed-Solomon error-correction levels (L 7%, M 15%, Q 25%, H 30%).
- Byte-mode UTF-8 capacity peaks at 2,953 bytes at level L and 2,331 bytes at level M (version 40); dense high-version symbols degrade mobile camera scan reliability.
- Standard optical scanners require a quiet zone of at least 4 modules around file exports (PNG/SVG) and at least 2 modules for monospace terminal block-character output.
- RFC 3986 section 3.2.1 deprecates embedded user:password userinfo in URIs; encoding credentials in a scannable QR exposes them in plaintext to any camera.

## Edge Cases & Failure Modes

- **EC-1 (Quiet zone, scaling, and dark-terminal inversion):** File outputs (PNG/SVG) need a 4-module quiet zone (--border 4) and crisp module scaling; dark terminals require --invert so light ink renders against dark backgrounds inside a fenced code block.
- **EC-2 (Wi-Fi credential isolation and payload escaping):** Wi-Fi QR payloads (WIFI:T:<sec>;S:<ssid>;P:<pass>;;) carry passwords in plaintext; read secrets only via --password-stdin, write only to owner-readable image files (never text art), and escape special delimiters (\\ ; , : ").
- **EC-3 (Byte-mode capacity ceiling and embedded URL credentials):** Fail closed when UTF-8 payloads exceed 2,331 bytes at level M (2,953 at level L) instead of silently truncating; refuse URIs carrying userinfo credentials before @ and avoid third-party redirect shorteners.
- **EC-4 (Contact card (vCard) payload structure and user consent):** Format contact payloads as standards-compliant vCard blocks (BEGIN:VCARD / VERSION / N / FN / TEL / EMAIL / END:VCARD) and include contact details only when user-supplied for that QR code.

## Practical Reference & Guardrails

- Run local zero-dependency encoding (skills/qr-code/scripts/qr.mjs) with atomic temp-file writes so payload data never leaves the machine.
- Never pass Wi-Fi passwords as CLI arguments or emit Wi-Fi codes as text art; warn recipients that Wi-Fi QR codes store credentials in plaintext.
- Use error-correction level H for small print, lamination, or logo overlays, and inspect generated PNGs before handing them over.

## Verified Primary Sources

- [QR Code Standards (ISO/IEC 18004) — DENSO WAVE](https://www.qrcode.com/en/about/standards.html) — official_docs, verified 2026-12-10
- [Information Capacity and Versions of QR Code — DENSO WAVE](https://www.qrcode.com/en/about/version.html) — official_docs, verified 2026-12-10
- [RFC 6350: vCard Format Specification](https://datatracker.ietf.org/doc/html/rfc6350) — public_spec, verified 2026-12-10
- [RFC 3986: Uniform Resource Identifier (URI) Generic Syntax](https://www.rfc-editor.org/info/rfc3986/) — public_spec, verified 2026-12-10
