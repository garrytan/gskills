import { test, expect } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { scan, check, checkUrls, downloadImage, main } from "../../../skills/brain-image-embed/scripts/check-images.mjs";

const publicLookup = async () => [{ address: "203.0.113.10", family: 4 }];

const page = [
  "# Acme office",
  "![Front entrance with the blue sign](attachments/acme/front.jpg)",
  "[Open full image](attachments/acme/front.jpg)",
  "[Photo](https://files.example.com/acme/lobby.png)",
  "![image 2](https://files.example.com/acme/desk.png)",
  "![Floor plan](https://storage.example.com/notes/plan.png?X-Amz-Expires=600&X-Amz-Signature=abc)",
  "![Missing chart](attachments/acme/chart.png)",
  "```",
  "[Photo](https://files.example.com/in-code.png)",
  "```",
].join("\n");

function onDisk() {
  const dir = mkdtempSync(join(tmpdir(), "notes-"));
  mkdirSync(join(dir, "attachments", "acme"), { recursive: true });
  writeFileSync(join(dir, "attachments", "acme", "front.jpg"), "jpg");
  writeFileSync(join(dir, "acme.md"), page);
  return join(dir, "acme.md");
}

test("scan separates embeds from links and ignores code blocks", () => {
  const { embeds, links } = scan(page);
  expect(embeds.length).toBe(4);
  expect(links.map((l) => l.url)).toEqual(["attachments/acme/front.jpg", "https://files.example.com/acme/lobby.png"]);
});

test("check flags bare links, weak alt text, expiring links and missing files", () => {
  const p = onDisk();
  const rules = check(page, p).findings.map((f) => f.rule + ":" + f.line);
  expect(rules.sort()).toEqual(["bare-link:4", "expiring-link:6", "missing-file:7", "weak-alt:5"]);
});

test("checkUrls reports images that do not load, falling back from HEAD to GET", async () => {
  const calls = [];
  const headers = (t) => ({ get: () => t });
  const fetchImpl = async (url, opts) => { calls.push(opts.method); if (url.includes("desk")) return { status: 404, headers: headers("") }; if (url.includes("plan")) return { status: 200, headers: headers("text/html; charset=utf-8") }; if (opts.method === "HEAD") return { status: 405, headers: headers("") }; return { status: 200, headers: headers("image/png") }; };
  const f = await checkUrls(page, { fetchFor: () => fetchImpl, lookup: publicLookup });
  expect(f.map((x) => x.rule + ":" + x.status).sort()).toEqual(["broken:404", "not-an-image:200"]);
  const viaGet = await checkUrls("![Team photo](https://files.example.com/team.png)", { fetchFor: () => fetchImpl, lookup: publicLookup });
  expect(viaGet).toEqual([]);
  expect(calls).toContain("GET");
});

test("main exits 0 on a clean page and 1 with findings", async () => {
  const dir = mkdtempSync(join(tmpdir(), "notes-"));
  writeFileSync(join(dir, "clean.md"), "# Clean\n![Team at the offsite](https://files.example.com/team.jpg)\n[Open full image](https://files.example.com/team.jpg)\n");
  const o = console.log; console.log = () => {};
  try {
    expect(await main([join(dir, "clean.md")])).toBe(0);
    expect(await main([onDisk()])).toBe(1);
    expect(await main([])).toBe(2);
  } finally { console.log = o; }
});

test("main prints only a link's origin and path, and hides a link it can't read", async () => {
  const dir = mkdtempSync(join(tmpdir(), "notes-"));
  const links = [...["p@ss", "pa#ss", "pa?ss", "pa/ss"].map((pw) => ["https://user", pw + "@files.example.com/a.png"].join(":")), "https://files.example.com?a=x&b=c@d.example&sig=SECRET", "//" + ["user", "pw@files.example.com/b.png"].join(":"), '"' + ["https://user", "pw2@files.example.com/a.png"].join(":") + '"', ["https:user", "pw3@files.example.com/a.png"].join(":"), "attachments/@2x/logo.png", ...["\"https:", "'https:", "(https:", "\\\\", "/\\"].map((p) => p + ["user", "pw4@files.example.com/a.png"].join(":")), ...["user:12#pw5", "a@b:12#pw6", "user:12/pw7"].map((l) => "https://" + l + "@files.example.com/a.png"), "attachments/a.png#pw8", "//pw9@/x.png", "//pw10@999.1.1.1/x.png", "//pw11&#64;files.example.com/b.png", "https://user:pw12&#X0040;files.example.com/a.png", "https://pw13&commat;files.example.com/a.png", "//pw14&#00064files.example.com/b.png", "pw15&#64;/x.png"];
  writeFileSync(join(dir, "login.md"), links.map((l) => "![image 2](" + l + ")").join("\n") + "\n");
  const printed = [];
  const o = console.log; console.log = (s) => printed.push(s);
  try { expect(await main([join(dir, "login.md"), "--json"])).toBe(1); } finally { console.log = o; }
  const hidden = "(link hidden: it can't be read safely)";
  const urls = (line) => [...new Set(JSON.parse(printed[0]).findings.filter((f) => f.line === line).map((f) => f.url))];
  expect([1, 2, 3, 4, 5, 6, 7, 8, 9].map(urls)).toEqual([["https://files.example.com/a.png"], [hidden], [hidden], [hidden], [hidden], ["//files.example.com/b.png"], [hidden], ["https://files.example.com/a.png"], ["attachments/@2x/logo.png"]]);
  for (const line of [10, 11, 12, 13, 14, 15, 16, 17]) expect(urls(line)).toEqual([hidden]);
  expect(urls(18)).toEqual(["attachments/a.png"]);
  for (const line of [19, 20, 25]) expect(urls(line)).toEqual([hidden]);
  expect([21, 22, 23, 24].map(urls)).toEqual([["//files.example.com/b.png"], ["https://files.example.com/a.png"], ["https://files.example.com/a.png"], ["//files.example.com/b.png"]]);
  const output = printed[0].split(JSON.stringify(dir).slice(1, -1)).join("<dir>");
  for (const secret of ["ss@", "user", "pw", "SECRET", "d.example"]) expect(output).not.toContain(secret);
});

test("checkUrls never requests a private address, directly or through a redirect", async () => {
  const seen = [];
  const fetchImpl = async (url) => { seen.push(url); return url.includes("files.example.com") ? { status: 302, headers: { get: (h) => (h === "location" ? "http://metadata.internal/latest" : null) } } : { status: 200, headers: { get: () => "image/png" } }; };
  const f = await checkUrls("![a](http://localhost/a.png)\n![b](https://files.example.com/b.png)", { fetchFor: () => fetchImpl, lookup: publicLookup });
  expect(f.map((x) => x.rule)).toEqual(["private-address", "private-address"]);
  expect(seen).toEqual(["https://files.example.com/b.png"]);
});

test("checkUrls resolves each host, so a public-looking name that points inside the network is never requested", async () => {
  const seen = [];
  const lookup = async (host) => [{ address: host === "cdn.example.com" ? [10, 0, 0, 5].join(".") : host === "hop.example.com" ? "fd00::7" : "203.0.113.10", family: 4 }];
  const fetchImpl = async (url) => { seen.push(url); return url.includes("files.example.com") ? { status: 302, headers: { get: (h) => (h === "location" ? "https://hop.example.com/x.png" : null) } } : { status: 200, headers: { get: () => "image/png" } }; };
  const f = await checkUrls("![a](https://cdn.example.com/a.png)\n![b](https://files.example.com/b.png)", { fetchFor: () => fetchImpl, lookup });
  expect(f.map((x) => x.rule)).toEqual(["private-address", "private-address"]);
  expect(seen).toEqual(["https://files.example.com/b.png"]);
});

test("checkUrls connects only to the address it checked, so a second lookup that answers with a private address is never used", async () => {
  const answers = ["203.0.113.10", [10, 0, 0, 5].join(".")];
  let lookups = 0;
  const lookup = async () => [{ address: answers[Math.min(lookups++, 1)], family: 4 }];
  const pinned = [];
  const fetchFor = (addresses) => { pinned.push(addresses.map((a) => a.address)); return async () => ({ status: 200, headers: { get: () => "image/png" } }); };
  expect(await checkUrls("![Team photo](https://files.example.com/team.png)", { fetchFor, lookup })).toEqual([]);
  expect(pinned).toEqual([["203.0.113.10"]]);
  expect(lookups).toBe(1);
});

test("checkUrls never sends a login from a link or a redirect, and cancels a redirect's body", async () => {
  const lookup = async () => [{ address: "203.0.113.10", family: 4 }];
  const login = ["https://user", "pw@files.example.com/a.png"].join(":");
  let cancelled = 0;
  const seen = [];
  const fetchFor = () => async (url) => { seen.push(url); return url.includes("hop") ? { status: 302, body: { cancel: async () => cancelled++ }, headers: { get: (h) => (h === "location" ? login : null) } } : { status: 200, headers: { get: () => "image/png" } }; };
  const f = await checkUrls("![a](" + login + ")\n![b](https://hop.example.com/b.png)", { fetchFor, lookup });
  expect(f.map((x) => x.rule)).toEqual(["login-in-link", "login-in-link"]);
  expect(seen).toEqual(["https://hop.example.com/b.png"]);
  expect(cancelled).toBe(1);
});

test("checkFullLinks flags embeds missing a companion link and check flags expiring image links", () => {
  const md = "![Kitchen shelf](../attachments/acme/kitchen.jpg)\n\nSee [Photo](https://storage.example.com/a.png?X-Amz-Signature=abc)\n";
  const r = check(md, null, { checkFullLinks: true });
  expect(r.findings.map((f) => f.rule).sort()).toEqual(["bare-link", "expiring-link", "missing-full-link"]);
  const okMd = "![Kitchen shelf](../attachments/acme/kitchen.jpg)\n[Open full image](../attachments/acme/kitchen.jpg)\n";
  expect(check(okMd, null, { checkFullLinks: true }).findings).toEqual([]);
});

test("checkUrls rejects 204 and untyped 200 responses as not-an-image", async () => {
  const fetchImpl = async (url) => (url.includes("empty") ? { status: 204, headers: { get: () => "" } } : { status: 200, headers: { get: () => "" } });
  const f = await checkUrls("![A](https://files.example.com/empty.png)\n![B](https://files.example.com/untyped.png)", { fetchFor: () => fetchImpl, lookup: publicLookup });
  expect(f.map((x) => x.rule + ":" + x.status)).toEqual(["not-an-image:204", "not-an-image:200"]);
});

test("two-file preview plus distinct full-size link and bucket-key fallback both pass --check-full-links", async () => {
  const previewAndFull = "![Kitchen shelf](../attachments/acme/kitchen-preview.jpg)\n[Open full image](https://files.example.com/acme/kitchen-full.jpg)\n";
  expect(check(previewAndFull, null, { checkFullLinks: true }).findings).toEqual([]);
  const bucketKeyFallback = "![Kitchen shelf](../attachments/acme/kitchen-preview.jpg)\nFull-size key: `acme/kitchen-full.jpg`\n";
  expect(check(bucketKeyFallback, null, { checkFullLinks: true }).findings).toEqual([]);
  const brokenFull = await checkUrls(previewAndFull, { fetchFor: () => async () => ({ status: 404, headers: { get: () => "" } }), lookup: publicLookup });
  expect(brokenFull.map((f) => f.rule + ":" + f.status)).toEqual(["broken:404"]);
});

test("checkUrls flags unapproved cross-host redirects and downloadImage refuses non-HTTPS or unapproved redirects", async () => {
  const lookup = async () => [{ address: [93, 184, 216, 34].join("."), family: 4 }];
  const fetchFor = () => async (u) => u.includes("cdn.example.com") ? new Response(null, { status: 302, headers: { location: "https://other.example.org/pic.png" } }) : new Response("ok", { status: 200, headers: { "content-type": "image/png" } });
  const f = await checkUrls("![Chart](https://cdn.example.com/pic.png)", { fetchFor, lookup, allowHosts: ["cdn.example.com"] });
  expect(f.some((x) => x.rule === "unapproved-redirect")).toBe(true);
  const d1 = await downloadImage("http://cdn.example.com/pic.png", "/tmp/never-written-bie.png", { fetchFor, lookup });
  expect(d1.ok).toBe(false); expect(d1.error).toContain("HTTPS");
  const d2 = await downloadImage("https://cdn.example.com/pic.png", "/tmp/never-written-bie.png", { fetchFor, lookup });
  expect(d2.ok).toBe(false); expect(d2.error).toContain("unapproved host");
});

test("review fixes: downloadImage validates magic bytes/extension and uses atomic no-overwrite link", async () => {
  const { mkdtempSync, writeFileSync, readFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { detectImageFormat } = await import("../../../skills/brain-image-embed/scripts/check-images.mjs");
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
  const jpgBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
  expect(detectImageFormat(pngBytes)).toBe("png");
  expect(detectImageFormat(jpgBytes)).toBe("jpeg");
  expect(detectImageFormat(Buffer.from("not an image"))).toBeNull();

  const dir = mkdtempSync(join(tmpdir(), "bie-rev-"));
  const lookup = async () => [{ address: [93, 184, 216, 34].join("."), family: 4 }];
  try {
    const fakeFetch = () => async () => new Response("<html>login</html>", { status: 200, headers: { "content-type": "image/png" } });
    const bad = await downloadImage("https://cdn.example.com/a.png", join(dir, "a.png"), { fetchFor: fakeFetch, lookup });
    expect(bad.ok).toBe(false);
    expect(bad.error).toContain("recognized image format");

    const jpgFetch = () => async () => new Response(jpgBytes, { status: 200, headers: { "content-type": "image/jpeg" } });
    const mis = await downloadImage("https://cdn.example.com/b.jpg", join(dir, "b.png"), { fetchFor: jpgFetch, lookup });
    expect(mis.ok).toBe(false);
    expect(mis.error).toContain("does not match destination extension");

    const dest = join(dir, "race.png");
    const racingFetch = () => async () => {
      writeFileSync(dest, "existing-owner-file");
      return new Response(pngBytes, { status: 200, headers: { "content-type": "image/png" } });
    };
    const raced = await downloadImage("https://cdn.example.com/race.png", dest, { fetchFor: racingFetch, lookup, overwrite: false });
    expect(raced.ok).toBe(false);
    expect(raced.error).toContain("refusing to overwrite");
    expect(readFileSync(dest, "utf8")).toBe("existing-owner-file");

    const tiffLe = Buffer.from([0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00]);
    const tiffBe = Buffer.from([0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x00, 0x00, 0x08]);
    const bigTiff = Buffer.from([0x49, 0x49, 0x2b, 0x00, 0x08, 0x00, 0x00, 0x00]);
    expect(detectImageFormat(tiffLe)).toBe("tiff");
    expect(detectImageFormat(tiffBe)).toBe("tiff");
    expect(detectImageFormat(bigTiff)).toBe("tiff");
    const tiffFetch = () => async () => new Response(tiffLe, { status: 200, headers: { "content-type": "image/tiff" } });
    const tiffOk = await downloadImage("https://cdn.example.com/scan.tiff", join(dir, "scan.tiff"), { fetchFor: tiffFetch, lookup });
    expect(tiffOk.ok).toBe(true);
    const tiffMis = await downloadImage("https://cdn.example.com/scan.tiff", join(dir, "scan.png"), { fetchFor: tiffFetch, lookup });
    expect(tiffMis.ok).toBe(false);
    expect(tiffMis.error).toContain("does not match destination extension");

    const svgDoc = Buffer.from('<?xml version="1.0"?>\n<!-- ' + "x".repeat(700) + ' -->\n<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">\n<svg xmlns="http://www.w3.org/2000/svg"></svg>');
    expect(detectImageFormat(svgDoc)).toBe("svg");

    const enotsupLink = () => { const err = new Error("hard links unsupported"); err.code = "ENOTSUP"; throw err; };
    const pngFetch = () => async () => new Response(pngBytes, { status: 200, headers: { "content-type": "image/png" } });
    const fbDest = join(dir, "exfat.png");
    const fbOk = await downloadImage("https://cdn.example.com/exfat.png", fbDest, { fetchFor: pngFetch, lookup, linkFn: enotsupLink });
    expect(fbOk.ok).toBe(true);
    const fbExists = await downloadImage("https://cdn.example.com/exfat.png", fbDest, { fetchFor: pngFetch, lookup, linkFn: enotsupLink, overwrite: false });
    expect(fbExists.ok).toBe(false);
    expect(fbExists.error).toContain("refusing to overwrite");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
