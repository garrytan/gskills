#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { fetchPage } from "../../../lib/fetch-page.mjs";

const FEED = "https://www.techmeme.com/feed.xml";

const unescape = (s) => s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").replace(/&apos;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#(x[0-9a-f]+|\d+);/gi, (m, n) => { const c = n[0].toLowerCase() === "x" ? parseInt(n.slice(1), 16) : Number(n); return c <= 0x10ffff ? String.fromCodePoint(c) : m; }).replace(/&amp;/g, "&").trim();
const tag = (xml, name) => { const m = xml.match(new RegExp("<" + name + "\\b[^>]*>([\\s\\S]*?)</" + name + ">", "i")); return m ? unescape(m[1]) : ""; };

export function parseFeed(xml) {
  if (!/<rss\b/i.test(xml) || !/<channel\b/i.test(xml) || !/<\/channel>/i.test(xml)) throw new Error("the response is not a complete RSS feed");
  return [...xml.matchAll(/<item\b[\s\S]*?<\/item>/gi)].map((m) => {
    const item = m[0];
    const rawTitle = tag(item, "title");
    const pub = rawTitle.match(/\(([^()]+)\)\s*$/);
    const desc = tag(item, "description");
    const original = desc.match(/<A HREF="(https?:\/\/[^"]+)">(?:(?!<IMG)[^<])+<\/A><\/B>/i)?.[1] || desc.match(/<B><A HREF="(https?:\/\/[^"]+)"/i)?.[1] || null;
    const date = new Date(tag(item, "pubDate"));
    return {
      title: pub ? rawTitle.slice(0, pub.index).trim() : rawTitle,
      source: pub ? pub[1] : null,
      url: original ? original.replace(/&amp;/g, "&") : null,
      discussion: tag(item, "link"),
      published: Number.isNaN(date.getTime()) ? null : date.toISOString(),
    };
  });
}

export function parseSince(s, now = Date.now()) {
  const m = String(s).match(/^(\d+)\s*([mhd])$/);
  if (!m) throw new Error("since takes a duration like 30m, 6h or 2d");
  return now - Number(m[1]) * { m: 60e3, h: 3600e3, d: 86400e3 }[m[2]];
}

export function select(items, command, args, { now = Date.now() } = {}) {
  if (command === "headlines") {
    const i = args.indexOf("--n");
    const n = i >= 0 ? Number(args[i + 1]) : 10;
    if (!Number.isInteger(n) || n < 1) throw new Error("--n takes a whole number");
    return items.slice(0, n);
  }
  if (command === "since") {
    const cut = parseSince(args[0], now);
    return items.filter((x) => x.published && Date.parse(x.published) >= cut);
  }
  if (command === "search") {
    const terms = args.map((a) => a.toLowerCase()).filter(Boolean);
    if (!terms.length) throw new Error("search needs at least one word or phrase");
    return items.filter((x) => terms.some((t) => (x.title + " " + (x.source || "")).toLowerCase().includes(t)));
  }
  throw new Error("commands: headlines [--n 10] | since <30m|6h|2d> | search <word...>");
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  const page = await fetchPage(FEED, { minTextChars: 0 });
  if (!page.ok) { console.error(JSON.stringify(page)); process.exit(1); }
  if (page.truncated) { console.error("the feed was cut off before the end; try again later"); process.exit(1); }
  console.log(JSON.stringify(select(parseFeed(page.body), command, args), null, 2));
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
