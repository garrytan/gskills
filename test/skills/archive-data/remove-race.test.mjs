import { afterEach, beforeEach, expect, test } from "bun:test";
import * as real from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeRestic } from "./fake-restic.mjs";

import { archive, remove } from "../../../skills/archive-data/scripts/archive.mjs";

let onRemove = null;
const rm = (p, o) => { if (onRemove && String(p).startsWith(shed)) { const f = onRemove; onRemove = null; f(); } return real.rmSync(p, o); };

const KEYS = ["GSKILLS_HOME", "GSKILLS_ARCHIVE_MANIFEST", "RESTIC_REPOSITORY", "RESTIC_PASSWORD_FILE"];
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
let root, shed;
beforeEach(() => {
  root = real.mkdtempSync(join(tmpdir(), "archive-race-"));
  for (const k of KEYS) delete process.env[k];
  process.env.GSKILLS_HOME = join(root, "gs");
  process.env.RESTIC_REPOSITORY = join(root, "repo");
  process.env.RESTIC_PASSWORD_FILE = join(root, "pw");
  shed = join(root, "data", "shed");
  real.mkdirSync(shed, { recursive: true });
  real.writeFileSync(join(shed, "a.txt"), "hello");
});
afterEach(() => { onRemove = null; for (const k of KEYS) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; });

test("--remove never deletes a file written to the folder after its last check", async () => {
  const fake = fakeRestic();
  await archive({ path: shed, id: "shed", run: true }, { run: fake.run });
  onRemove = () => { real.mkdirSync(shed, { recursive: true }); real.writeFileSync(join(shed, "late.txt"), "new"); };
  const r = await remove({ id: "shed" }, { run: fake.run, rm });
  expect(r.ok).toBe(true);
  expect(real.readFileSync(join(shed, "late.txt"), "utf8")).toBe("new");
  expect(real.existsSync(join(shed, "a.txt"))).toBe(false);
});
