---
name: qr-code
version: 1.0.0
description: "Make a scannable QR code for a link, any text, Wi-Fi login details or a contact card, as a PNG or SVG file or as text art made of block characters that can be pasted into a chat, a terminal or a code block. Runs locally with no packages and no network."
triggers:
  - "make a qr code"
  - "qr code for this link"
  - "wifi qr code"
  - "scannable code"
  - "qr code as text"
tools:
  - exec
mutating: false
proactive: on-request
hardening_docs:
  - hardening.md
---

# QR code

Encodes any text as a standard QR code (byte mode, UTF-8) and writes it as a
PNG, an SVG or block-character text art. The encoder is in the skill's own
script, so it needs Node 20 or newer and nothing else, and the data never
leaves the machine.

## Make one

```bash
node skills/qr-code/scripts/qr.mjs "https://example.com/rsvp"                 # text art on stdout
node skills/qr-code/scripts/qr.mjs "https://example.com/rsvp" --png rsvp.png   # image file
node skills/qr-code/scripts/qr.mjs "https://example.com/rsvp" --svg rsvp.svg --text
```

A summary line on stderr gives the QR version, the error-correction level and
the size in modules. An output file is written to a temporary name first and
moved into place only when it is complete. A link that carries a login (a name
or password written into the address before an `@`) is refused, since anyone
who scans the code would read it; ask for a link that needs no sign-in.

| Option | Use it for |
|---|---|
| `--level L\|M\|Q\|H` | error correction; `M` by default. Use `H` when the code will be printed small, laminated or partly covered by a logo |
| `--border n` | quiet zone in modules: 4 by default for files, 2 for text art. Scanners need at least 2 |
| `--scale n` | pixels per module in a PNG or SVG (default 10) |
| `--invert` | text art for a dark terminal, where light characters print as ink |

## Wi-Fi

```bash
printf '%s' "$WIFI_PASSWORD" | node skills/qr-code/scripts/qr.mjs --wifi "Guest Network" --password-stdin --png guest-wifi.png
```

`--password-stdin` reads the password from standard input, so it never shows up
in the process list, shell history or the agent's tool log. There is no option
that takes the password as an argument; `--password <p>` is refused.

A Wi-Fi code is only written to a file (`--png` or `--svg`) that only your
user can read; it is never printed as text art, so the password can't end up
in a terminal or chat log.

`--security` is `WPA` (the default, which also covers WPA2 and WPA3), `WEP`
or `none`; add `--hidden` for a network that does not broadcast its name.
Special characters in the name or password are escaped for you. A Wi-Fi code
carries the password in plain text, so say so when you hand it over, and do
not post it anywhere public unless the user says to.

## Contact cards and other payloads

Write the payload yourself and pass it as the text. A contact card is a vCard:

```text
BEGIN:VCARD
VERSION:3.0
N:Rivera;Sam
FN:Sam Rivera
TEL:+1-555-0100
EMAIL:sam@example.com
END:VCARD
```

Other common forms: `mailto:name@example.com`, `tel:+15550100`,
`geo:40.7128,-74.0060`, `SMSTO:+15550100:message`. Only put contact details in
a code when they are the user's own or the user gave them for that purpose.

## Delivering it

- In a chat or terminal, wrap the text art in a code block so the monospace grid
  holds; phone cameras read it from a screen.
- For print or email, send the PNG; for anything that will be resized, the SVG.
- Long payloads make dense codes. If a URL is long, offer a shorter link the user
  controls rather than a third-party shortener that could later redirect it.
- After making a PNG, look at it once before sending it if you can view images.

The most a code can hold is 2,331 bytes at level M (2,953 at L); the script
says so and stops when the text is longer.

See [hardening.md](hardening.md).
