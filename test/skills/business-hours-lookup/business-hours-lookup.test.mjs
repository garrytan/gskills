import { describe, expect, test } from "bun:test";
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
});
