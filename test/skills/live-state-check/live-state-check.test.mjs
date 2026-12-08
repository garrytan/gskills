import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const SKILL_MD = resolve(import.meta.dir, "../../../skills/live-state-check/SKILL.md");

describe("live-state-check", () => {
  test("Step 1 standalone clock snippet runs cleanly without context-now", () => {
    const r = spawnSync(process.execPath, [
      "-e",
      'console.log(new Intl.DateTimeFormat("en-US",{weekday:"long",year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",hourCycle:"h23",timeZoneName:"short"}).format(new Date()))',
    ], { encoding: "utf8" });
    expect(r.status).toBe(0);
    expect(r.stdout.trim().length).toBeGreaterThan(10);
  });

  test("SKILL.md enforces read-only verification, untrusted-content boundary, 4 classification outcomes, and standalone portability", () => {
    const text = readFileSync(SKILL_MD, "utf8");
    expect(text).toContain("mutating: false");
    expect(text).toContain("Strictly read-only");
    expect(text).toContain("Untrusted-content rule");
    expect(text).toContain("Confirmed open");
    expect(text).toContain("Confirmed settled");
    expect(text).toContain("Changed / transferred");
    expect(text).toContain("Unverified");
    expect(text).not.toMatch(/\bgbrain\s+[a-z][\w-]*/);
  });
});
