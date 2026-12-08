import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, symlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { checkUrl, extractHours, lookupHours } from "../../../skills/business-hours-lookup/scripts/hours.mjs";

const PAGE = "<html><body><h1>Visit</h1><p>Available 7 Days a Week!</p><h2>Hours</h2><ul><li>Monday: Closed</li><li>Tuesday</li><li>Closed</li><li>Wed - Fri 10am - 6pm</li><li>Sat &amp; Sun: 9:00 - 20:00</li></ul><p>Last entry 5:30pm. Closed on public holidays.</p>" + "<p>More about the venue and its exhibits for visitors of all ages.</p>".repeat(4) + "</body></html>";
const publicLookup = async () => [{ address: "203.0.113.10", family: 4 }];

describe("business-hours-lookup", () => {
  test("it maps hours lines onto every day of the week, ranges included", () => {
    const r = extractHours("Monday: Closed\nTuesday\nClosed\nWed - Fri 10am - 6pm\nSat & Sun: 9:00 - 20:00");
    expect(r.days.monday).toEqual(["Monday: Closed"]);
    expect(r.days.tuesday).toEqual(["Tuesday Closed"]);
    expect(r.days.thursday).toEqual(["Wed - Fri 10am - 6pm"]);
    expect(r.days.sunday).toEqual(["Sat & Sun: 9:00 - 20:00"]);
    expect(r.missingDays).toEqual([]);
  });

  test("weekday and weekend lines cover their days; missing days are listed", () => {
    const r = extractHours("Weekdays 9am-5pm\nSaturday 10am-2pm");
    expect(r.days.wednesday).toEqual(["Weekdays 9am-5pm"]);
    expect(r.missingDays).toEqual(["sunday"]);
  });

  test("a daily schedule with times covers every day; a daily promo without times covers none", () => {
    expect(extractHours("Daily: 9am - 5pm").missingDays).toEqual([]);
    expect(extractHours("Open daily for the summer offer").missingDays.length).toBe(7);
  });

  test("a page with no hours is not reported as success", async () => {
    const fetchImpl = async () => new Response("<html><body>" + "<p>About our venue and its history for curious visitors.</p>".repeat(5) + "</body></html>", { status: 200, headers: { "content-type": "text/html" } });
    const r = await lookupHours("https://venue.example.org/about", { fetchImpl, lookup: publicLookup, allowRender: true, render: async () => ({ ok: true, html: "<p>nothing here either</p>" }) });
    expect(r.ok).toBe(false);
    expect(r.unconfirmed).toBe(true);
  });

  test("a refused URL is not echoed back", async () => {
    const r = await lookupHours(["https://user:secret", "venue.example.org/"].join("@"));
    expect(JSON.stringify(r)).not.toContain("secret");
  });

  test("promotional lines and exceptions are flagged", () => {
    const r = extractHours("Open daily for the summer offer\nMonday closed\nLast entry 4pm");
    expect(r.promoLines).toEqual(["Open daily for the summer offer"]);
    expect(r.exceptionLines).toEqual(["Last entry 4pm"]);
  });

  test("a URL with a login or a non-web scheme is refused", () => {
    expect(checkUrl(["https://user:pass", "venue.example.org/"].join("@"))).toContain("login");
    expect(checkUrl("file:///etc/hosts")).toContain("http");
    expect(checkUrl("https://venue.example.org/visit")).toBe(null);
  });

  test("it reads the page and does not open a browser when the hours are in the HTML", async () => {
    let rendered = false;
    const fetchImpl = async () => new Response(PAGE, { status: 200, headers: { "content-type": "text/html" } });
    const r = await lookupHours("https://venue.example.org/visit", { fetchImpl, lookup: publicLookup, render: async () => ((rendered = true), { ok: false }) });
    expect(r.ok).toBe(true);
    expect(r.source).toBe("page");
    expect(rendered).toBe(false);
    expect(r.days.monday[0]).toContain("Closed");
    expect(r.promoLines.length).toBe(1);
  });

  test("an internal address is refused before any request", async () => {
    let fetched = false;
    const r = await lookupHours("https://intranet.example.org/hours", { fetchImpl: async () => ((fetched = true), new Response("")), lookup: async () => [{ address: [10, 0, 0, 5].join("."), family: 4 }] });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("internal-address");
    expect(fetched).toBe(false);
  });

  const scriptOnly = async () => new Response("<html><body><div id=app></div><script>start()</script></body></html>", { status: 200, headers: { "content-type": "text/html" } });

  test("without --render a script-only page opens no browser", async () => {
    let rendered = false;
    const r = await lookupHours("https://venue.example.org/visit", { fetchImpl: scriptOnly, lookup: publicLookup, render: async () => ((rendered = true), { ok: true, html: "" }) });
    expect(r.ok).toBe(false);
    expect(r.needsBrowser).toBe(true);
    expect(r.message).toContain("--render");
    expect(rendered).toBe(false);
  });

  test("a script-only page is rendered and read", async () => {
    const r = await lookupHours("https://venue.example.org/visit", { fetchImpl: scriptOnly, lookup: publicLookup, allowRender: true, render: async () => ({ ok: true, html: "<p>Monday to Friday 9am - 5pm</p>" }) });
    expect(r.ok).toBe(true);
    expect(r.source).toBe("rendered");
    expect(r.days.wednesday).toEqual(["Monday to Friday 9am - 5pm"]);
  });

  test("a bot check after rendering is reported as blocked", async () => {
    const r = await lookupHours("https://venue.example.org/visit", { fetchImpl: scriptOnly, lookup: publicLookup, allowRender: true, render: async () => ({ ok: true, html: "<html><body>Just a moment... checking your browser. Open Monday 9am - 5pm</body></html>" }) });
    expect(r.ok).toBe(false);
    expect(r.blocked).toBe(true);
    expect(r.reason).toBe("bot-check");
  });

  test("a script-only page with no browser is not read live", async () => {
    const r = await lookupHours("https://venue.example.org/visit", { fetchImpl: scriptOnly, lookup: publicLookup, allowRender: true, render: async () => ({ ok: false, error: "no browser" }) });
    expect(r.ok).toBe(false);
    expect(r.error).toBe("no browser");
    expect(r.message).toContain("needs a browser");
  });

  test("a login wall is reported as not read live", async () => {
    const fetchImpl = async () => new Response("Please sign in to continue", { status: 401 });
    const r = await lookupHours("https://venue.example.org/members", { fetchImpl, lookup: publicLookup });
    expect(r.ok).toBe(false);
    expect(r.message).toContain("could not be read live");
  });

  test("a day with no hours does not borrow the next day's line, and split Daily times cover all days", () => {
    const r1 = extractHours("Monday\nTuesday: Closed");
    expect(r1.days.monday).toEqual([]);
    expect(r1.days.tuesday).toEqual(["Tuesday: Closed"]);
    const r2 = extractHours("Open Daily\n10:00 AM - 6:00 PM");
    expect(r2.missingDays).toEqual([]);
    const r3 = extractHours("Open daily for the summer offer\nMonday closed");
    expect(r3.hoursLines).toEqual(["Monday closed"]);
    const r4 = extractHours("Mon-Fri 9-5\nSat 09.00-17.00");
    expect(r4.days.monday).toEqual(["Mon-Fri 9-5"]);
    expect(r4.days.saturday).toEqual(["Sat 09.00-17.00"]);
  });

  test("exception-only lines without mapped weekdays are unconfirmed", async () => {
    const fetchImpl = async () => new Response("<html><body><p>Holiday: Closed. Visit our museum information page for visitor guidelines and access.</p></body></html>", { status: 200, headers: { "content-type": "text/html" } });
    const r = await lookupHours("https://venue.example.org/hours", { fetchImpl, lookup: publicLookup, allowRender: true, render: async () => ({ ok: true, html: "<p>Holiday: Closed</p>" }) });
    expect(r.ok).toBe(false);
    expect(r.unconfirmed).toBe(true);
  });

  test("a failed --render on a non-script-only page surfaces the browser error and propagates blockedRequests", async () => {
    const fetchImpl = async () => new Response("<html><body>" + "<p>About our venue and its history for curious visitors.</p>".repeat(4) + "</body></html>", { status: 200, headers: { "content-type": "text/html" } });
    const r1 = await lookupHours("https://venue.example.org/about", { fetchImpl, lookup: publicLookup, allowRender: true, render: async () => ({ ok: false, missing: "browser", error: "no Chrome found" }) });
    expect(r1.ok).toBe(false);
    expect(r1.missing).toBe("browser");
    expect(r1.error).toBe("no Chrome found");
    const r2 = await lookupHours("https://venue.example.org/about", { fetchImpl, lookup: publicLookup, allowRender: true, render: async () => ({ ok: true, html: "<p>Mon-Sun 9am-5pm</p>", blockedRequests: ["http://127.0.0.1/ (loopback)"] }) });
    expect(r2.ok).toBe(true);
    expect(r2.blockedRequests).toEqual(["http://127.0.0.1/ (loopback)"]);
    expect(r2.scheduleComplete).toBe(true);
  });

  test("promo banner with times never masks an explicit closed day, and 24-hour bare ranges parse", () => {
    const promo = extractHours("Open daily 9am to 5pm\nMonday: Closed\nTuesday - Sunday: 9am - 5pm");
    expect(promo.days.monday).toEqual(["Monday: Closed"]);
    expect(promo.promoLines).toEqual(["Open daily 9am to 5pm"]);
    const bare24 = extractHours("Monday: 9 - 17\nTuesday: 10 to 22");
    expect(bare24.days.monday).toEqual(["Monday: 9 - 17"]);
    expect(bare24.days.tuesday).toEqual(["Tuesday: 10 to 22"]);
  });

  test("main exits 0 on --help/-h, exits 2 on unknown flags, and --dump-text returns bounded text on non-English pages", async () => {
    const { main } = await import("../../../skills/business-hours-lookup/scripts/hours.mjs");
    expect(await main(["--help"])).toBe(0);
    expect(await main(["-h"])).toBe(0);
    expect(await main(["--bogus", "https://venue.example.org/hours"])).toBe(2);
    const fetchImpl = async () => new Response("<html><body><p>Lun-Ven 09:00-18:00, fermé le lundi pour le salon annuel de la ville.</p></body></html>", { status: 200, headers: { "content-type": "text/html" } });
    const r = await lookupHours("https://venue.example.org/horaires", { fetchImpl, lookup: publicLookup, dumpText: true });
    expect(r.ok).toBe(false);
    expect(r.needsBrowser).toBe(true);
    expect(r.pageText).toContain("Lun-Ven 09:00-18:00");
  });

  test("running hours.mjs through a symlink invokes the CLI", () => {
    const dir = mkdtempSync(join(tmpdir(), "gskills-sym-"));
    try {
      const link = join(dir, "hours.mjs");
      symlinkSync(resolve(import.meta.dir, "../../../skills/business-hours-lookup/scripts/hours.mjs"), link);
      let code = 0, stderr = "";
      try { execFileSync(process.execPath, [link], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }); }
      catch (e) { code = e.status; stderr = String(e.stderr || ""); }
      expect(code).toBe(2);
      expect(stderr).toContain("usage:");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Loop 3 regressions: strips URL query/fragment, keeps dated exceptions & last entry, flags promo-only/ambiguous/missingDays", async () => {
    const html = `<!doctype html><html><body>
      <p>Open 7 days a week!</p>
      <p>Monday-Friday: 9:00 AM - 6:00 PM</p>
      <p>Saturday: 10:00 AM - 4:00 PM</p>
      <p>Last entry 30 minutes before closing.</p>
      <p>Closed December 25 for winter holiday.</p>
    </body></html>`;
    const fetchImpl = async () => ({
      ok: true,
      status: 200,
      url: "https://venue.example.org/visit?token=secret123#hours",
      headers: { get: (k) => (k.toLowerCase() === "content-type" ? "text/html" : null) },
      text: async () => html,
    });
    const r = await lookupHours("https://venue.example.org/visit?token=secret123#hours", { fetchImpl, lookup: publicLookup });
    expect(r.ok).toBe(true);
    expect(r.url).toBe("https://venue.example.org/visit");
    expect(r.missingDays).toContain("sunday");
    expect(r.scheduleComplete).toBe(false);
    expect(r.exceptionLines.some((l) => /Last entry/i.test(l))).toBe(true);
    expect(r.exceptionLines.some((l) => /December 25/i.test(l))).toBe(true);
    expect(r.promoLines.length).toBeGreaterThan(0);

    // Promo-only / ambiguous range rejected
    const promoHtml = "<html><body><p>Open 7 days a week! Always open! Last entry 4:30 PM.</p></body></html>";
    const r2 = await lookupHours("https://venue.example.org/promo", {
      fetchImpl: async () => ({ ok: true, status: 200, url: "https://venue.example.org/promo", headers: { get: () => "text/html" }, text: async () => promoHtml }),
      lookup: publicLookup,
    });
    expect(r2.ok).toBe(false);
    expect(r2.unconfirmed).toBe(true);

    // Fix #8: multiple Daily intervals apply to every non-overridden day, and missing rendered r.url sets rendered_url_unverified: true
    const multiDaily = extractHours("Daily 9am-noon\nDaily 2pm-7pm\nClosed Mondays");
    expect(multiDaily.days.monday).toEqual(["Closed Mondays"]);
    expect(multiDaily.days.tuesday).toEqual(["Daily 9am-noon", "Daily 2pm-7pm"]);
    expect(multiDaily.missingDays).toEqual([]);

    const rRend = await lookupHours("https://venue.example.org/spa", {
      fetchImpl: async () => ({ ok: true, status: 200, url: "https://venue.example.org/spa", headers: { get: () => "text/html" }, text: async () => "<html><body><div id='app'></div></body></html>" }),
      lookup: publicLookup,
      allowRender: true,
      render: async () => ({ ok: true, html: "<html><body><p>Daily 9:00 AM - 5:00 PM</p></body></html>" }),
    });
    expect(rRend.ok).toBe(true);
    expect(rRend.rendered_url_unverified).toBe(true);

    // R51 fix: inline exclusion on a daily line ("Open daily 9 am to 5 pm except Sundays") leaves Sunday unconfirmed
    const exDaily = extractHours("Open daily 9 am to 5 pm except Sundays");
    expect(exDaily.days.monday.length).toBeGreaterThan(0);
    expect(exDaily.days.saturday.length).toBeGreaterThan(0);
    expect(exDaily.days.sunday).toEqual([]);
    expect(exDaily.missingDays).toContain("sunday");
  });
});
