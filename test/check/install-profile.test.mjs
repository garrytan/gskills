import { test, expect } from "bun:test";
import { run } from "./_import.mjs";

test("install-profile rule bans raw install_profile comparisons outside lib/install/profile.mjs", () => {
  const clean = run({
    "lib/install/profile.mjs": "export const isStandaloneProfile = (s) => s?.install_profile === 'standalone';\n",
    "lib/install/example.mjs": "import { isStandaloneProfile } from './profile.mjs';\n// state.install_profile === 'standalone'\nexport const ok = (s) => isStandaloneProfile(s);\n",
  }, "install-profile");
  expect(clean).toEqual([]);

  const bad = run({
    "lib/install/bad.mjs": "export const a = (s) => s?.install_profile === 'standalone';\nexport const b = (s) => s?.install_profile !== 'gbrain';\n",
    "lib/follow/bad-follow.mjs": "export const c = (s) => 'remote' === s.install_profile;\n",
  }, "install-profile");
  expect(bad.map((f) => f.path + ":" + f.line)).toEqual([
    "lib/follow/bad-follow.mjs:1",
    "lib/install/bad.mjs:1",
    "lib/install/bad.mjs:2",
  ]);
});
