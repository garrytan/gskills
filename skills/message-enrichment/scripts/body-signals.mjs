#!/usr/bin/env node
// Tells a hand-written email from a templated one by how it was built, not by
// what it says: mailing-list headers, sending-platform headers, table layouts,
// tracking pixels and unsubscribe footers on one side; a plain body, a quoted
// reply chain and a phone signature on the other. A personal-sounding subject
// on a templated body is a campaign, not a person waiting for an answer.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const PLATFORMS = /mailchimp|mandrill|hubspot|salesforce|pardot|marketo|sendgrid|klaviyo|braze|customer\.io|iterable|outreach|salesloft|apollo|lemlist|mailshake|reply\.io|constant ?contact|campaign ?monitor|mailgun|postmark|sendinblue|brevo|convertkit|substack|beehiiv/i;

export function splitMessage(raw) {
  const text = raw.replace(/\r\n/g, "\n");
  const cut = text.indexOf("\n\n");
  const head = cut === -1 ? "" : text.slice(0, cut);
  const looksLikeHeaders = /^[A-Za-z][\w-]*:\s/.test(head);
  const headers = {};
  if (looksLikeHeaders) {
    for (const line of head.replace(/\n[ \t]+/g, " ").split("\n")) {
      const m = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(line);
      if (m) headers[m[1].toLowerCase()] = (headers[m[1].toLowerCase()] ? headers[m[1].toLowerCase()] + ", " : "") + m[2];
    }
  }
  return { headers, body: looksLikeHeaders ? text.slice(cut + 2) : text };
}

// Mail is often sent quoted-printable (soft line breaks, =3D for "="); decode it
// so the HTML and link checks see the real markup. Base64 parts are left as they
// are, and the result says so.
export function decodeQuotedPrintable(s) {
  return s.replace(/=\r?\n/g, "").replace(/=([0-9A-F]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
}

export function signals(raw) {
  const split = splitMessage(raw);
  const headers = split.headers;
  const qp = /quoted-printable/i.test(headers["content-transfer-encoding"] ?? "") || /content-transfer-encoding:\s*quoted-printable/i.test(split.body);
  const body = qp ? decodeQuotedPrintable(split.body) : split.body;
  const base64 = /content-transfer-encoding:\s*base64/i.test(split.body) || /base64/i.test(headers["content-transfer-encoding"] ?? "");
  const templated = [], organic = [];
  const add = (list, weight, why) => list.push({ weight, why });
  const lower = body.toLowerCase();
  if (headers["list-unsubscribe"]) add(templated, 3, "List-Unsubscribe header");
  if (headers["list-id"]) add(templated, 3, "List-Id header");
  if (/\b(bulk|list|junk)\b/i.test(headers["precedence"] ?? "")) add(templated, 3, "Precedence: bulk or list");
  if (Object.keys(headers).some((h) => /^x-(mailgun|sg-|ses-|mc-|mailchimp|campaign|hs-|hubspot|sfmc|marketo|pardot|klaviyo|outreach|salesloft|apollo|lemlist)/.test(h))) add(templated, 3, "sending-platform header");
  if (PLATFORMS.test(headers["x-mailer"] ?? "") || PLATFORMS.test(headers["feedback-id"] ?? "")) add(templated, 2, "sent through a bulk-mail or sales platform");
  if (/no-?reply|do-?not-?reply/i.test((headers["reply-to"] ?? "") + " " + (headers["from"] ?? ""))) add(templated, 3, "no-reply sender");
  const tables = (lower.match(/<table\b/g) ?? []).length;
  if (tables >= 2) add(templated, 2, tables + " HTML tables (a layout template)");
  if (/<img\b[^>]*\b(width|height)\s*=\s*["']?[01]["'\s>]/i.test(body)) add(templated, 3, "a 1-pixel image (open tracking)");
  const links = (body.match(/https?:\/\/[^\s"'<>)]+/g) ?? []);
  const tracked = links.filter((u) => /[?&](utm_[a-z]+|mc_eid|_hsenc|_hsmi|mkt_tok)=/i.test(u)).length;
  if (tracked) add(templated, 2, tracked + " tracked links");
  if (links.length >= 8) add(templated, 1, links.length + " links");
  if (/\bunsubscribe\b|manage (your )?(email )?preferences|view (this email )?in (your )?browser|you('re| are) receiving this/i.test(lower)) add(templated, 3, "unsubscribe or view-in-browser footer");
  if (/\{\{\s*\w+\s*\}\}|\*\|[A-Z_]+\|\*|%[A-Z_]+%/.test(body)) add(templated, 3, "an unfilled merge field");
  if (/(^|\n)\s*on .{5,120}wrote:\s*(\n|$)/i.test(body) || /(^|\n)>\s?\S/.test(body)) add(organic, 2, "quotes an earlier message in a reply chain");
  if (/sent from my (iphone|ipad|phone|android|mobile)|sent from (gmail|outlook) for/i.test(lower)) add(organic, 2, "a phone or mail-app signature");
  if (!/<[a-z][^>]*>/i.test(body) && body.trim().length > 0 && body.trim().length < 2500) add(organic, 1, "a short plain-text body");
  if (headers["in-reply-to"] || headers["references"]) add(organic, 2, "part of a thread (In-Reply-To or References)");
  const t = templated.reduce((s, x) => s + x.weight, 0), o = organic.reduce((s, x) => s + x.weight, 0);
  const verdict = t >= 5 && t >= o + 3 ? "templated" : o >= 2 && t <= 2 ? "hand-written" : "unclear";
  return { verdict, templated_score: t, organic_score: o, templated: templated.map((x) => x.why), organic: organic.map((x) => x.why), ...(base64 ? { note: "part of this message is base64-encoded and was not read; judge from what was" } : {}) };
}

export function main(argv = process.argv.slice(2), { write = (s) => process.stdout.write(s + "\n"), readStdin = () => readFileSync(0, "utf8") } = {}) {
  if (argv[0] === "-h" || argv[0] === "--help") { write("usage: body-signals.mjs [<message file>]   (the raw message with headers, or just the body; stdin when no file)"); return 0; }
  if (argv.length > 1) { write("give one message file, or none for stdin"); return 2; }
  let raw;
  try { raw = argv[0] ? readFileSync(argv[0], "utf8") : readStdin(); } catch { write(JSON.stringify({ ok: false, problem: "could not read the message" })); return 1; }
  write(JSON.stringify({ ok: true, ...signals(raw) }, null, 2));
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) process.exitCode = main();
