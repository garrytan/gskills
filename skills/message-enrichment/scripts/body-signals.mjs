#!/usr/bin/env node
// Tells a hand-written email from a templated one by structural signals:
// mailing-list/platform transport headers, multipart/base64/QP decoded HTML layout,
// tracking pixels, unsubscribe footers, sender authenticity, vs plain reply chains.
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

const PLATFORMS = /mailchimp|mandrill|hubspot|salesforce|pardot|marketo|sendgrid|klaviyo|braze|customer\.io|iterable|outreach|salesloft|apollo|lemlist|mailshake|reply\.io|constant ?contact|campaign ?monitor|mailgun|postmark|sendinblue|brevo|convertkit|substack|beehiiv/i;
const TRANSPORT_HEADERS = new Set(["received", "x-mailer", "list-id", "dkim-signature", "return-path", "message-id", "feedback-id", "sender", "x-sg-eid", "x-mc-user", "x-campaign", "x-campaignid", "x-mailgun-variables", "x-postmark-server", "x-ses-outgoing", "x-hubspot-email-id"]);
const RFC822_HEAD = /^(?:from|to|cc|bcc|subject|date|reply-to|return-path|message-id|in-reply-to|references|mime-version|content-type|content-transfer-encoding|content-disposition|list-unsubscribe|list-id|precedence|received|delivered-to|feedback-id|sender|authentication-results|dkim-signature|arc-[a-z-]+|x-[a-z0-9-]+)$/i;

export function splitMessage(raw) {
  let text = raw.replace(/\r\n/g, "\n");
  if (/^From \S+ /.test(text)) {
    const nl = text.indexOf("\n");
    if (nl !== -1) text = text.slice(nl + 1);
  }
  const cut = text.indexOf("\n\n");
  const head = cut === -1 ? "" : text.slice(0, cut);
  const unfolded = head ? head.replace(/\n[ \t]+/g, " ").split("\n") : [];
  const parsed = [];
  let stray = 0;
  for (const line of unfolded) {
    const m = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(line);
    if (m) parsed.push([m[1].toLowerCase(), m[2]]);
    else if (line.trim()) stray++;
  }
  const knownCount = parsed.filter(([k]) => RFC822_HEAD.test(k)).length;
  const looksLikeHeaders = knownCount > 0 && stray <= 1;
  const headers = {};
  const firstHeaders = {};
  const headerCounts = {};
  if (looksLikeHeaders) {
    for (const [k, v] of parsed) {
      headerCounts[k] = (headerCounts[k] || 0) + 1;
      if (!(k in firstHeaders)) firstHeaders[k] = v;
      headers[k] = (headers[k] ? headers[k] + ", " : "") + v;
    }
  }
  return { headers, firstHeaders, headerCounts, headers_parsed: looksLikeHeaders, body: looksLikeHeaders ? text.slice(cut + 2) : text };
}

export function decodeQuotedPrintable(s, charset = "utf-8") {
  const bytes = [];
  const cleaned = s.replace(/=\r?\n/g, "");
  for (let i = 0; i < cleaned.length; i++) {
    if (cleaned[i] === "=" && /^[0-9A-Fa-f]{2}/.test(cleaned.slice(i + 1, i + 3))) {
      bytes.push(parseInt(cleaned.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      bytes.push(cleaned.charCodeAt(i) & 0xff);
    }
  }
  try { return new TextDecoder(charset).decode(Uint8Array.from(bytes)); } catch { return Buffer.from(bytes).toString("utf8"); }
}

function decodeMimePart(headers, body) {
  const cte = (headers["content-transfer-encoding"] || "").toLowerCase();
  const ctRaw = headers["content-type"] || "text/plain";
  const ct = ctRaw.toLowerCase();
  const disp = (headers["content-disposition"] || "").toLowerCase();
  const charset = (/charset=(?:"([^"]+)"|([^;\s]+))/i.exec(ctRaw) || [])[1] || (/charset=(?:"([^"]+)"|([^;\s]+))/i.exec(ctRaw) || [])[2] || "utf-8";
  if (disp.startsWith("attachment")) return { plain: [], html: [], sawBase64: false };
  if (ct.startsWith("multipart/")) {
    const bm = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(ctRaw);
    const boundary = bm && (bm[1] || bm[2]);
    if (!boundary) return { plain: [body], html: [], sawBase64: false };
    const chunks = body.split("--" + boundary).slice(1);
    const plain = [], html = [];
    let sawBase64 = false;
    for (const chunk of chunks) {
      if (chunk.startsWith("--")) break;
      const sub = splitMessage(chunk.replace(/^\n/, ""));
      const r = decodeMimePart(sub.headers, sub.body);
      plain.push(...r.plain);
      html.push(...r.html);
      if (r.sawBase64) sawBase64 = true;
    }
    return { plain, html, sawBase64 };
  }
  if (!ct.startsWith("text/")) return { plain: [], html: [], sawBase64: false };
  let text;
  let sawBase64 = false;
  if (cte.includes("base64")) {
    const buf = Buffer.from(body.replace(/\s+/g, ""), "base64");
    try { text = new TextDecoder(charset).decode(buf); } catch { text = buf.toString("utf8"); }
    sawBase64 = true;
  } else if (cte.includes("quoted-printable")) {
    text = decodeQuotedPrintable(body, charset);
  } else {
    text = body;
  }
  return ct.startsWith("text/html") ? { plain: [], html: [text], sawBase64 } : { plain: [text], html: [], sawBase64 };
}

function stripHtmlQuotes(html) {
  return html
    .replace(/<div\b[^>]*class\s*=\s*["'][^"']*(?:gmail_quote|yahoo_quoted|OutlookMessageHeader)[^"']*["'][^>]*>[\s\S]*$/gi, "")
    .replace(/<blockquote\b[^>]*>[\s\S]*?<\/blockquote>/gi, "");
}

function stripQuotedReply(text) {
  const lines = text.split("\n");
  const out = [];
  for (const line of lines) {
    if (/^\s*on .{5,120}wrote:\s*$/i.test(line)) break;
    if (/^\s*>/.test(line)) continue;
    out.push(line);
  }
  return out.join("\n");
}

function extractAddrSpec(headerVal) {
  const raw = String(headerVal || "");
  const angle = /<\s*([^<>\s]+@[^<>\s]+)\s*>/.exec(raw);
  if (angle) return angle[1].toLowerCase();
  const stripped = raw.replace(/"(?:\\.|[^"\\])*"/g, " ");
  const bare = /([a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,})/i.exec(stripped);
  return bare ? bare[1].toLowerCase() : null;
}

function extractDomain(headerVal) {
  const addr = extractAddrSpec(headerVal);
  if (!addr) return null;
  const idx = addr.lastIndexOf("@");
  return idx === -1 ? null : addr.slice(idx + 1).toLowerCase();
}

function displayNameDomain(headerVal) {
  const raw = String(headerVal || "");
  const angleIdx = raw.indexOf("<");
  if (angleIdx === -1) return null;
  const display = raw.slice(0, angleIdx);
  const m = /@([a-z0-9.-]+\.[a-z]{2,})/i.exec(display);
  return m ? m[1].toLowerCase() : null;
}

function senderRisks(headers, headerCounts = {}) {
  const risks = [];
  if ((headerCounts["from"] || 0) > 1) risks.push("Multiple From headers present (possible header spoofing)");
  const fromDom = extractDomain(headers["from"]);
  const dispDom = displayNameDomain(headers["from"]);
  if (fromDom && dispDom && fromDom !== dispDom && !dispDom.endsWith("." + fromDom) && !fromDom.endsWith("." + dispDom)) {
    risks.push("From display name references domain (" + dispDom + ") differing from actual From domain (" + fromDom + ")");
  }
  const replyDom = extractDomain(headers["reply-to"]);
  const returnDom = extractDomain(headers["return-path"]);
  if (fromDom && replyDom && fromDom !== replyDom && !replyDom.endsWith("." + fromDom) && !fromDom.endsWith("." + replyDom)) {
    risks.push("From domain (" + fromDom + ") differs from Reply-To domain (" + replyDom + ")");
  }
  const auth = headers["authentication-results"] || "";
  if (/\b(?:spf|dkim|dmarc)=(?:fail|softfail|permerror)\b/i.test(auth)) {
    risks.push("Authentication-Results reports failed SPF/DKIM/DMARC");
  }
  if (fromDom && returnDom && fromDom !== returnDom && !returnDom.endsWith("." + fromDom) && !fromDom.endsWith("." + returnDom) && /\b(?:spf|dmarc)=fail\b/i.test(auth)) {
    risks.push("Return-Path domain (" + returnDom + ") mismatches From domain with failed auth");
  }
  return risks;
}

export function signals(raw, { trustedAuth = false } = {}) {
  const split = splitMessage(raw);
  const headers = split.headers;
  const decoded = decodeMimePart(headers, split.body);
  const hasPlain = decoded.plain.length > 0;
  const hasHtml = decoded.html.length > 0;
  const plainRaw = hasPlain ? decoded.plain.join("\n") : (!hasHtml ? (/quoted-printable/i.test(split.body) ? decodeQuotedPrintable(split.body) : split.body) : "");
  const htmlRaw = hasHtml ? decoded.html.join("\n") : "";
  const sawBase64 = decoded.sawBase64 || /content-transfer-encoding:\s*base64/i.test(split.body);
  const hasPlainQuote = /(^|\n)\s*on .{5,120}wrote:\s*(\n|$)/i.test(plainRaw) || /(^|\n)>\s?\S/.test(plainRaw);
  const hasHtmlQuote = /<blockquote\b/i.test(htmlRaw) || /class\s*=\s*["'][^"']*(?:gmail_quote|yahoo_quoted)/i.test(htmlRaw);
  const hasQuote = hasPlainQuote || hasHtmlQuote;
  const plainBody = hasPlainQuote ? stripQuotedReply(plainRaw) : plainRaw;
  const htmlBody = hasHtmlQuote ? stripHtmlQuotes(htmlRaw) : htmlRaw;
  const scoringHtml = htmlBody || (/<[a-z][^>]*>/i.test(plainBody) ? plainBody : "");
  const scoringText = plainBody || htmlBody;
  const templated = [], organic = [];
  const add = (list, weight, why) => list.push({ weight, why });
  const lowerAll = (scoringText + "\n" + scoringHtml).toLowerCase();
  if (headers["list-unsubscribe"]) add(templated, 3, "List-Unsubscribe header");
  if (headers["list-id"]) add(templated, 3, "List-Id header");
  if (/\b(bulk|list|junk)\b/i.test(headers["precedence"] ?? "")) add(templated, 3, "Precedence: bulk or list");
  if (headers["x-campaign"] || headers["x-campaignid"] || headers["x-mc-user"] || headers["x-sg-eid"] || headers["feedback-id"]) add(templated, 2, "campaign or bulk-mail tracking header");
  if (/\b(no-?reply|donotreply|mailer-daemon|notifications?|newsletter|updates|marketing)@/i.test((headers["from"] ?? "") + " " + (headers["reply-to"] ?? ""))) add(templated, 2, "no-reply sender");
  const transportVals = Object.entries(headers).filter(([k]) => TRANSPORT_HEADERS.has(k) || k.startsWith("x-")).map(([, v]) => v).join(" ");
  if (PLATFORMS.test(transportVals)) add(templated, 3, "sent through a bulk-mail or sales platform");
  const tables = (scoringHtml.match(/<table\b/gi) ?? []).length;
  if (tables >= 2) add(templated, 2, tables + " HTML tables (a layout template)");
  else if (tables >= 1 && /<style\b|@media/i.test(scoringHtml)) add(templated, 2, "styled HTML table layout");
  if (/<img\b[^>]*(width|height)\s*=\s*["']?[01]["']?/i.test(scoringHtml) || /\/(open|track|pixel|beacon)\b[^"'\s>]*\.(gif|png)/i.test(scoringHtml)) add(templated, 2, "a 1-pixel image (open tracking)");
  if (/\b(unsubscribe|manage (your )?(email )?preferences|opt[ -]out|view (this email )?in (your )?browser|update your preferences|why am i getting this)\b/i.test(lowerAll)) add(templated, 2, "unsubscribe or view-in-browser footer");
  const trackedLinks = (scoringHtml || scoringText).match(/https?:\/\/[^\s"'<>]+[?&](?:utm_source|utm_campaign|utm_medium|mc_cid|mc_eid|mkt_tok|_hsenc)=/gi) ?? [];
  if (trackedLinks.length) add(templated, 2, trackedLinks.length + " tracked links");
  if (/\{\{\s*[a-z_][a-z0-9_.-]*\s*\}\}|\*\|[A-Z0-9_]+\|\*/.test(scoringText + "\n" + scoringHtml)) add(templated, 2, "an unfilled merge field");
  if (hasQuote) add(organic, 2, "quotes an earlier message in a reply chain");
  if (/sent from my (iphone|ipad|phone|android|mobile)|sent from (gmail|outlook) for/i.test(lowerAll)) add(organic, 2, "a phone or mail-app signature");
  if ((!hasHtml || (hasPlain && tables === 0)) && !/<[a-z][^>]*>/i.test(plainBody) && plainBody.trim().length > 0 && plainBody.trim().length < 2500) add(organic, 1, "a short plain-text body");
  if (headers["in-reply-to"] || headers["references"]) add(organic, 2, "part of a thread (In-Reply-To or References)");
  const t = templated.reduce((s, x) => s + x.weight, 0), o = organic.reduce((s, x) => s + x.weight, 0);
  const verdict = t >= 5 && t >= o + 3 ? "templated" : o >= 2 && t <= 2 ? "hand-written" : "unclear";
  const risks = senderRisks(headers, split.headerCounts);
  const topAuth = split.firstHeaders["authentication-results"] || "";
  const allAuth = headers["authentication-results"] || "";
  const fromDom = extractDomain(headers["from"]);
  const domAligned = (d) => Boolean(fromDom && d && (d === fromDom || d.endsWith("." + fromDom) || fromDom.endsWith("." + d)));
  const dkimDom = (/\bheader\.d=([^;\s]+)/i.exec(topAuth) || [])[1]?.toLowerCase().replace(/^@/, "") || "";
  const spfDom = (/\bsmtp\.mailfrom=([^;\s]+)/i.exec(topAuth) || [])[1]?.toLowerCase().split("@").pop() || "";
  const anyAuthFail = /\b(?:spf|dkim|dmarc)=(?:fail|softfail|permerror)\b/i.test(allAuth);
  const dmarcPass = /\bdmarc=pass\b/i.test(topAuth);
  const dkimAlignedPass = /\bdkim=pass\b/i.test(topAuth) && domAligned(dkimDom);
  const spfAlignedPass = /\bspf=pass\b/i.test(topAuth) && domAligned(spfDom);
  const authPass = Boolean(trustedAuth) && !anyAuthFail && (dmarcPass || dkimAlignedPass || spfAlignedPass);
  const sender_unverified = !split.headers_parsed || !authPass;
  const from_address = extractAddrSpec(headers["from"]);
  return { verdict, headers_parsed: split.headers_parsed, ...(from_address ? { from_address } : {}), sender_unverified, templated_score: t, organic_score: o, templated: templated.map((x) => x.why), organic: organic.map((x) => x.why), ...(risks.length ? { sender_risk: risks } : {}), ...(sawBase64 ? { note: "decoded base64 MIME part(s) before scoring" } : {}) };
}

export function main(argv = process.argv.slice(2), { write = (s) => process.stdout.write(s + "\n"), writeErr = (s) => process.stderr.write(s + "\n"), readStdin = () => readFileSync(0, "utf8") } = {}) {
  if (argv[0] === "-h" || argv[0] === "--help") { write("usage: body-signals.mjs [<message file>]   (the raw message with headers, or just the body; stdin when no file)"); return 0; }
  if (argv.length > 1) { writeErr("give one message file, or none for stdin"); return 2; }
  if (argv[0] && argv[0] !== "-" && argv[0].startsWith("-")) { writeErr("unknown option: " + argv[0]); return 2; }
  let raw;
  try { raw = argv[0] && argv[0] !== "-" ? readFileSync(argv[0], "utf8") : readStdin(); } catch { write(JSON.stringify({ ok: false, problem: "could not read the message" })); return 1; }
  write(JSON.stringify({ ok: true, ...signals(raw) }, null, 2));
  return 0;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main();
