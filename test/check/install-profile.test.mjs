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

  // Fix 9: strings containing /* or // (globs, refspecs, URLs) must not blind the comment stripper
  const afterGlob = run({
    "lib/install/glob.mjs": "const ref = 'refs/heads/*:refs/remotes/origin/*';\nconst url = 'https://example.test/mcp';\nexport const leak = (s) => s?.install_profile === 'remote';\n",
  }, "install-profile");
  expect(afterGlob.map((f) => f.path + ":" + f.line)).toEqual(["lib/install/glob.mjs:3"]);
});
