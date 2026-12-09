import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateSync } from "node:zlib";
import { carriesLogin, dataCapacity, encode, parseArgs, toPng, toSvg, toText, wifiPayload, writeSafely } from "../../../skills/qr-code/scripts/qr.mjs";

const hash = (modules) => createHash("sha256").update(modules.map((r) => r.map((x) => (x ? 1 : 0)).join("")).join("\n")).digest("hex");

describe("qr-code", () => {
  test("matches matrices from an independent QR library for fixed masks", () => {
    expect(hash(encode("https://example.com", { ecl: "M", mask: 2 }).modules)).toBe("74d9360c7e51b43c69bef31f279072356f072b3f482fcbe6e62084c8d5797624");
    const big = encode("x".repeat(300), { ecl: "Q", mask: 6 });
    expect(big.version).toBe(16);
    expect(hash(big.modules)).toBe("d1b52ad0df65af7e5179458885a2729c86332f0585adbf4420872d525b55be28");
    expect(hash(encode("\u00dcn\u00efc\u00f8d\u00e9 \u2713", { ecl: "H", mask: 4 }).modules)).toBe("86fbf7804ec58b6b767ea67f4f64f2b61bbd63993953f16e8e5f1517a0a91a01");
  });

  test("picks the smallest version that fits and refuses too much data", () => {
    expect(encode("hi").version).toBe(1);
    expect(encode("hi").modules.length).toBe(21);
    expect(dataCapacity(40, "L")).toBe(2956);
    expect(() => encode("a".repeat(3000), { ecl: "L" })).toThrow(/too much data/);
    expect(() => encode("a", { ecl: "X" })).toThrow();
  });

  test("escapes Wi-Fi fields and supports open networks", () => {
    expect(wifiPayload({ ssid: "Cafe;Guest", password: 'p:a"s,s' })).toBe('WIFI:T:WPA;S:Cafe\\;Guest;P:p\\:a\\"s\\,s;;');
    expect(wifiPayload({ ssid: "Open", security: "none", hidden: true })).toBe("WIFI:T:nopass;S:Open;H:true;;");
    expect(() => wifiPayload({ ssid: "" })).toThrow();
  });

  test("renders text art two rows per line with a quiet zone", () => {
    const m = encode("hi").modules;
    const lines = toText(m, { border: 2 }).split("\n");
    expect(lines.length).toBe(Math.ceil((21 + 4) / 2));
    expect(lines[0].length).toBe(25);
    expect(lines[0].trim()).toBe("");
    expect(toText(m, { border: 2, invert: true })).not.toBe(toText(m, { border: 2 }));
  });

  test("writes a valid grayscale PNG with dark modules where the matrix says", () => {
    const m = encode("hi").modules;
    const png = toPng(m, { border: 1, scale: 2 });
    expect([...png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const width = png.readUInt32BE(16);
    expect(width).toBe((21 + 2) * 2);
    const idatStart = png.indexOf(Buffer.from("IDAT")) + 4;
    const idatLen = png.readUInt32BE(idatStart - 8);
    const raw = inflateSync(png.subarray(idatStart, idatStart + idatLen));
    const px = (x, y) => raw[y * (width + 1) + 1 + x];
    expect(px(0, 0)).toBe(255);
    expect(px(2, 2)).toBe(0);
  });

  test("makes an SVG with one path", () => {
    const svg = toSvg(encode("hi").modules);
    expect(svg).toStartWith("<svg");
    expect(svg.match(/<path/g).length).toBe(1);
  });

  test("parses options and defaults to text art", () => {
    for (const args of [["--wifi", "Home", "--password=hunter22", "--png", "w.png"], ["--wifi", "Home", "--pass=hunter22", "--png", "w.png"]]) {
      let message = "";
      try { parseArgs(args); } catch (e) { message = e.message; }
      expect(message).not.toBe("");
      expect(message).not.toContain("hunter22");
    }
    expect(parseArgs(["https://example.com"])).toMatchObject({ data: "https://example.com", text: true, level: "M" });
    expect(parseArgs(["x", "--png", "a.png", "--level", "h"])).toMatchObject({ png: "a.png", text: false, level: "H" });
    expect(parseArgs(["--wifi", "Home", "--password-stdin", "--png", "w.png"], { readStdin: () => "pw" }).data).toBe("WIFI:T:WPA;S:Home;P:pw;;");
    expect(() => parseArgs([])).toThrow();
    expect(() => parseArgs(["x", "--bogus"])).toThrow();
  });

  test("refuses an address that carries a login without repeating it", () => {
    const secret = ["s3", "cr", "et"].join("");
    let err;
    try { parseArgs(["https://user:" + secret + "@example.com/x"]); } catch (e) { err = e; }
    expect(err?.message).toMatch(/carries a login/);
    expect(err.message).not.toContain(secret);
    expect(carriesLogin("ftp://name@example.com")).toBe(true);
    expect(carriesLogin("https://example.com/@handle")).toBe(false);
    expect(carriesLogin("mailto:someone@example.com")).toBe(false);
    expect(carriesLogin("//name@example.com/x")).toBe(true);
    expect(() => parseArgs(["x", "--border", "2.5"])).toThrow(/whole number/);
    expect(() => parseArgs(["x", "--scale", "0"])).toThrow(/whole number/);
    expect(parseArgs(["--wifi", "Home", "--password-stdin", "--svg", "w.svg"], { readStdin: () => "pw\n" }).data).toBe("WIFI:T:WPA;S:Home;P:pw;;");
  });
});

describe("qr-code follow-up fixes", () => {
  test("a Wi-Fi code is never printed and its file is readable by the owner only", () => {
    const pw = ["p", "w", "1"].join("");
    const stdin = { readStdin: () => pw };
    expect(() => parseArgs(["--wifi", "Guest", "--password-stdin"], stdin)).toThrow(/only written to a file/);
    expect(() => parseArgs(["--wifi", "Guest", "--password-stdin", "--png", "a.png", "--text"], stdin)).toThrow(/only written to a file/);
    expect(parseArgs(["--wifi", "Guest", "--password-stdin", "--png", "a.png"], stdin).text).toBe(false);
    const dir = mkdtempSync(join(tmpdir(), "qr-fix-"));
    const file = join(dir, "wifi.png");
    writeFileSync(file, "old");
    writeSafely(file, "new", { ownerOnly: true });
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  test("a Wi-Fi payload typed as plain text gets the same protection", () => {
    const payload = "WIFI:T:WPA;S:Home;P:" + ["pass", "word"].join("") + ";;";
    expect(() => parseArgs([payload])).toThrow(/only written to a file/);
    expect(() => parseArgs([payload, "--text", "--png", "w.png"])).toThrow(/only written to a file/);
    expect(parseArgs([payload, "--png", "w.png"])).toMatchObject({ secret: true, text: false });
    expect(parseArgs(["https://example.com/menu"]).secret).toBe(false);
  });

  test("supports -- literal payloads, open Wi-Fi text mode, non-empty WPA password, and no-clobber default", () => {
    expect(parseArgs(["--", "--literal"]).data).toBe("--literal");
    expect(parseArgs(["--wifi", "CafeOpen", "--security", "none", "--text"]).secret).toBe(false);
    expect(() => parseArgs(["--wifi", "SecureNet", "--png", "a.png"])).toThrow(/non-empty password/);
    expect(() => parseArgs(["hi", "--png", "same.out", "--svg", "same.out"])).toThrow(/different file paths/);
    const dir = mkdtempSync(join(tmpdir(), "qr-noclobber-"));
    const f = join(dir, "out.png");
    writeFileSync(f, "keep");
    expect(() => writeSafely(f, "new", { overwrite: false })).toThrow(/already exists/);
    expect(readFileSync(f, "utf8")).toBe("keep");
  });
});

describe("qr-code: temporary files and logins", () => {
  test("never writes through a file planted at the temporary name", () => {
    const dir = mkdtempSync(join(tmpdir(), "qr-tmp-"));
    const file = join(dir, "wifi.png");
    symlinkSync(join(dir, "elsewhere"), file + ".tmp-" + process.pid);
    writeSafely(file, "secret", { ownerOnly: true });
    expect(existsSync(join(dir, "elsewhere"))).toBe(false);
    expect(readFileSync(file, "utf8")).toBe("secret");
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  test("finds a login anywhere in the text", () => {
    expect(carriesLogin("see https://user" + ":pw@example.com for the list")).toBe(true);
    expect(carriesLogin("Use //@ts-check at the top")).toBe(false);
  });
});

describe("qr-code: a login is looked for only where an address starts", () => {
  test("a double slash and an @ later in a path are not a login", () => {
    expect(carriesLogin("https://example.com/archive//team@example.org")).toBe(false);
    for (const lead of ["see ", "href=", "[", "a,"]) expect(carriesLogin(lead + "//user" + ":pw@example.com")).toBe(true);
  });
});

describe("qr-code: a failed write leaves nothing behind", () => {
  test("no temporary file is left when the target is a folder", () => {
    const d = mkdtempSync(join(tmpdir(), "qr-dir-"));
    mkdirSync(join(d, "code.png"));
    expect(() => writeSafely(join(d, "code.png"), Buffer.from("x"), { ownerOnly: true })).toThrow();
    expect(readdirSync(d)).toEqual(["code.png"]);
  });
});

describe("qr-code: the Wi-Fi password never goes in an argument", () => {
  test("--password is refused, and the error does not repeat the password", () => {
    const pw = ["guest", "pass", "1"].join("-");
    let err;
    try { parseArgs(["--wifi", "Guest", "--password", pw, "--png", "a.png"]); } catch (e) { err = e; }
    expect(err?.message).toMatch(/--password-stdin/);
    expect(err.message).not.toContain(pw);
  });
});

describe("qr-code licence notice", () => {
  test("the script's header carries the full MIT notice from THIRD_PARTY_NOTICES.md", () => {
    const root = new URL("../../../", import.meta.url);
    const notices = readFileSync(new URL("THIRD_PARTY_NOTICES.md", root), "utf8");
    const block = notices.slice(notices.indexOf("## QR Code generator library")).split("```text\n")[1].split("```")[0].trim();
    const script = readFileSync(new URL("skills/qr-code/scripts/qr.mjs", root), "utf8");
    const header = script.slice(0, script.indexOf("\nimport ")).split("\n").map((l) => l.replace(/^\/\/ ?/, "")).join("\n");
    expect(block).toContain("Permission is hereby granted");
    expect(header).toContain(block);
  });

  test("validates --level in parseArgs, supports --flag=value and --stdin, rejects single-dash flags and extra --wifi text", () => {
    expect(() => parseArgs(["--level", "Z", "hi"])).toThrow(/--level/);
    expect(() => parseArgs(["-h", "hi"])).toThrow(/unknown option/);
    expect(() => parseArgs(["--wifi", "Guest", "--security", "none", "extra", "--png", "a.png"])).toThrow(/positional/);
    expect(parseArgs(["--level=H", "--png=out.png", "hello"])).toMatchObject({ level: "H", png: "out.png", data: "hello" });
    expect(parseArgs(["--stdin", "--png", "card.png"], { readStdin: () => "BEGIN:VCARD\nFN:Ada\nEND:VCARD\n" }).data).toContain("BEGIN:VCARD");
    expect(() => parseArgs(["https://example.com/r?access_token=abc123"])).toThrow(/secret token/);
    expect(() => parseArgs(["https://example.com/r?X-Amz-Signature=deadbeef"])).toThrow(/secret token/);
    expect(() => parseArgs(["https://example.com/r#token=abc123"])).toThrow(/secret token/);
    expect(() => parseArgs(["https://example.com/r?accessToken=abc123"])).toThrow(/secret token/);
    expect(() => parseArgs(["https://example.com/r?clientSecret=abc123"])).toThrow(/secret token/);
    expect(() => parseArgs(["https://example.com/r?idToken=abc123"])).toThrow(/secret token/);
    expect(() => parseArgs(["https://example.com/r?sig=deadbeef"])).toThrow(/secret token/);
    expect(() => parseArgs(["https://example.com/r?access%5Ftoken=abc123"])).toThrow(/secret token/);
    expect(parseArgs(["https://example.com/r?page=1&sort=asc"]).data).toBe("https://example.com/r?page=1&sort=asc");
  });
});
