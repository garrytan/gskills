import { describe, expect, test } from "bun:test";
import { signals, splitMessage, main } from "../../../skills/message-enrichment/scripts/body-signals.mjs";

const CAMPAIGN = `From: Acme Store <news@example.com>
Reply-To: no-reply@example.com
Subject: Can I call you real quick?
List-Unsubscribe: <https://example.com/u?id=1>
X-Mailer: HubSpot

<html><body><table><tr><td><table><tr><td>Hi {{first_name}}, quick question for you!</td></tr></table></td></tr></table>
<a href="https://example.com/offer?utm_source=mail&utm_campaign=spring">See the offer</a>
<img src="https://example.com/o.gif" width="1" height="1">
<p>You are receiving this because you signed up. Unsubscribe</p></body></html>
`;

const PERSONAL = `From: Sam Example <sam@example.com>
Subject: Re: venue for the meetup
In-Reply-To: <abc@example.com>

Thursday works. Can you send the floor plan before then?

Sent from my iPhone

On Mon, Mar 9, 2026 at 10:02 AM Alex Example wrote:
> Does Thursday work for a walk-through?
`;

describe("message-enrichment body signals", () => {
  test("a personal-sounding subject on a campaign body is templated", () => {
    const r = signals(CAMPAIGN);
    expect(r.verdict).toBe("templated");
    expect(r.templated).toEqual(expect.arrayContaining(["List-Unsubscribe header", "no-reply sender", "sent through a bulk-mail or sales platform", "2 HTML tables (a layout template)", "a 1-pixel image (open tracking)", "1 tracked links", "unsubscribe or view-in-browser footer", "an unfilled merge field"]));
  });

  test("a reply from a person is hand-written", () => {
    const r = signals(PERSONAL);
    expect(r.verdict).toBe("hand-written");
    expect(r.organic).toEqual(expect.arrayContaining(["quotes an earlier message in a reply chain", "a phone or mail-app signature", "part of a thread (In-Reply-To or References)"]));
    expect(r.templated).toEqual([]);
  });

  test("a body with no headers is judged on the body alone", () => {
    expect(splitMessage("Hi there,\n\nquick note").headers).toEqual({});
    expect(signals("Hi there,\n\nCan we move lunch to 1?").verdict).toBe("unclear");
    expect(signals("Thanks!\n\nSent from my phone").verdict).toBe("hand-written");
  });

  test("one weak signal is not enough to call it templated", () => {
    const r = signals("From: a@example.com\nSubject: notes\n\n<p>See you at <b>3</b></p>");
    expect(r.verdict).toBe("unclear");
  });

  test("reads stdin when no file is given and refuses extra arguments", () => {
    const out = [];
    expect(main([], { readStdin: () => PERSONAL, write: (s) => out.push(s) })).toBe(0);
    expect(JSON.parse(out[0]).verdict).toBe("hand-written");
    expect(main(["a", "b"], { write: (s) => out.push(s) })).toBe(2);
  });

  test("decodes quoted-printable before looking at the markup, and notes base64 it could not read", () => {
    const qp = "From: news@example.com\nContent-Transfer-Encoding: quoted-printable\n\n<table><tr><td><table><tr><td>Hi</td></tr></table></td></tr></table><img src=3D\"https://example.com/p.gif\" width=3D\"1\" height=3D\"1\"> Unsubscri=\nbe here\n";
    const r = signals(qp);
    expect(r.templated).toEqual(expect.arrayContaining(["a 1-pixel image (open tracking)", "unsubscribe or view-in-browser footer"]));
    expect(signals("From: a@example.com\nContent-Transfer-Encoding: base64\n\nSGVsbG8=").note).toContain("base64");
  });
});

test("loop2: strips HTML blockquotes, ignores Subject vendor mentions, tolerates mbox From, flags sender_risk, and stops penalizing hello@", () => {
  const replyAboveCampaign = "From: Founder <hello@startup.example>\nSubject: Moving off HubSpot soon\nIn-Reply-To: <m1@startup.example>\nContent-Type: text/html\n\n<p>Sounds good, let us meet Thursday.</p><blockquote><img src=\"https://t.example/o.gif\" width=\"1\" height=\"1\"><p>Unsubscribe</p></blockquote>";
  const r = signals(replyAboveCampaign);
  expect(r.headers_parsed).toBe(true);
  expect(r.templated).toEqual([]);
  expect(r.verdict).toBe("hand-written");
  const spoof = signals("From mail@example.com Mon Dec 7 2026\nFrom: CEO <ceo@company.example>\nReply-To: attacker@other.example\nAuthentication-Results: mx; dmarc=fail\n\nWire funds please.");
  expect(spoof.headers_parsed).toBe(true);
  expect(spoof.sender_risk?.length).toBeGreaterThanOrEqual(2);
});

test("loop3: detects display-name domain spoofing, duplicate From headers, sender_unverified when no auth header, and exits 2 on unknown flag", async () => {
  const { signals, main } = await import("../../../skills/message-enrichment/scripts/body-signals.mjs");
  const spoof = 'From: "help@evil.example" <ceo@trusted.example>\nReply-To: attacker@evil.example\n\nCan you wire funds?';
  const s1 = signals(spoof);
  expect(s1.sender_risk?.length).toBeGreaterThanOrEqual(2);
  expect(s1.sender_unverified).toBe(true);
  const dupFrom = "From: a@one.example\nFrom: b@two.example\n\nHi there";
  expect(signals(dupFrom).sender_risk?.some((r) => /Multiple From/i.test(r))).toBe(true);
  const authed = "From: a@one.example\nAuthentication-Results: mx.example; dkim=pass header.d=one.example; dmarc=pass\n\nHi there";
  // Raw message input never clears sender_unverified without trusted connector attestation
  expect(signals(authed).sender_unverified).toBe(true);
  expect(signals(authed, { trustedAuth: true }).sender_unverified).toBe(false);
  const forged = "From: a@one.example\nAuthentication-Results: attacker.invalid; dkim=pass\n\nHi there";
  expect(signals(forged).sender_unverified).toBe(true);
  expect(main(["--bogus"], { write: () => {}, writeErr: () => {} })).toBe(2);
});
