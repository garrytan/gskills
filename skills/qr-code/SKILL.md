---
name: qr-code
version: 1.0.0
description: |
  Generate a scannable QR code for a link, text, Wi-Fi network or contact card
  as PNG, SVG or block-character text art. Runs locally on Node 20+ with zero
  packages and no network.
triggers:
  - "make a qr code"
  - "qr code for this link"
  - "wifi qr code"
  - "scannable qr code"
  - "qr code as text"
tools:
  - exec
mutating: false
proactive: on-request
---

# QR code

Encodes UTF-8 text as a standard QR code (byte mode) and outputs PNG, SVG or
monospace block-character text art. Needs **Node.js 20+** and nothing else;
data never leaves the machine. Generates QR codes only (does not decode
existing QR images or create 1D retail barcodes).

## Make one

```bash
S=<this skill's folder>/scripts
node "$S/qr.mjs" "https://example.com/rsvp"                          # text art on stdout
node "$S/qr.mjs" "https://example.com/rsvp" --png rsvp.png           # PNG file
node "$S/qr.mjs" "https://example.com/rsvp" --svg rsvp.svg --text    # SVG + text art
node "$S/qr.mjs" -- "--literal-payload-starting-with-dashes"         # literal payload
```

- Prints a JSON summary (`version`, `level`, `size`, `png`, `svg`) on stderr.
- Writes via exclusive temp file and atomic no-replace publication, pre-checking all requested output files and refusing to overwrite an existing `--png` or `--svg` unless `--overwrite` is passed (and refusing identical `--png`/`--svg` paths).
- Refuses URLs carrying a login before `@` so credentials never leak into scannable codes.
- Exit codes: `0` success, `2` invalid arguments/options (including invalid `--level`, unknown `-`/`--` flags, or extra positional args with `--wifi`/`--stdin`), `1` write or encoding failure.

| Option | Use it for |
|---|---|
| `--level L\|M\|Q\|H` | Error correction (`M` default; use `H` for small print or overlays) |
| `--border n` | Quiet zone in modules (`4` default per QR spec; smaller margins like `2` are non-standard for compact terminals) |
| `--scale n` | Pixels per module in PNG/SVG (default `10`) |
| `--invert` | Light-on-dark block text art for dark terminals |
| `--stdin` | Read the payload from stdin instead of command-line arguments (recommended for vCards or private text) |
| `--overwrite` | Explicitly replace an existing output file |
| `--` | Stop option parsing so payloads starting with `-` or `--` encode literally |

## Wi-Fi QR codes

```bash
printf "%s" "$WIFI_PASSWORD" | node "$S/qr.mjs" --wifi "Guest Network" --password-stdin --png guest-wifi.png
```

- `--password-stdin` reads the password from stdin (already set in an env var or local file); `--password` CLI args are refused. If the user only typed the password in chat, hand them the command to run locally instead of embedding the literal secret in a shell command.
- `--security` accepts `WPA` (default, covers WPA2/WPA3), `WEP`, or `none`; add `--hidden` for hidden SSIDs. `WPA`/`WEP` require a non-empty password.
- Protected Wi-Fi codes are written owner-only (`0600`) to `--png`/`--svg` and never printed as `--text`. Open (`--security none`) codes may use `--text`.
- Remind the user that a Wi-Fi QR code encodes the password in plain text.

## Contact cards and multi-line payloads

Pipe a multi-line vCard or contact payload via `--stdin` so personal addresses and phone numbers never appear in process arguments or command logs:

```bash
node "$S/qr.mjs" --stdin --png card.png < card.vcf
```

Other common payloads: `mailto:name@example.com`, `tel:+15550100`, `geo:40.7128,-74.0060`, `SMSTO:+15550100:message`. Only encode contact details the user owns or explicitly supplied.

## Deliver

- Wrap text art in a fenced code block so monospace columns align.
- Send PNG for print/email and SVG for scalable assets; inspect PNGs before handing over when image viewing is available.
- Capacity limit: 2,331 bytes at level `M` (2,953 at `L`).
