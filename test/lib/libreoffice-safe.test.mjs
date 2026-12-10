import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LO_SAFE_REGISTRY_XCU, prepareLibreOfficeSandbox } from "../../lib/libreoffice-safe.mjs";

describe("lib/libreoffice-safe", () => {
  test("registry disables macros/links and forces OOXMLRecalcMode=0", () => {
    expect(LO_SAFE_REGISTRY_XCU).toContain('<prop oor:name="MacroSecurityLevel" oor:op="fuse"><value>3</value></prop>');
    expect(LO_SAFE_REGISTRY_XCU).toContain('<prop oor:name="DisableMacrosExecution" oor:op="fuse"><value>true</value></prop>');
    expect(LO_SAFE_REGISTRY_XCU).toContain('<prop oor:name="BlockUntrustedRefererLinks" oor:op="fuse"><value>true</value></prop>');
    expect(LO_SAFE_REGISTRY_XCU).toContain('<prop oor:name="Link" oor:op="fuse"><value>2</value></prop>');
    expect(LO_SAFE_REGISTRY_XCU).toContain('<prop oor:name="OOXMLRecalcMode" oor:op="fuse"><value>0</value></prop>');
  });

  test("prepareLibreOfficeSandbox creates isolated dirs, profile URL, registrymodifications.xcu, and dead proxy env", () => {
    const dir = mkdtempSync(join(tmpdir(), "gskills-lo-safe-"));
    try {
      const sb = prepareLibreOfficeSandbox(dir, { pathEnv: "/usr/bin" });
      expect(sb.profileUrl.startsWith("file://")).toBe(true);
      const reg = join(sb.profileDir, "user", "registrymodifications.xcu");
      expect(existsSync(reg)).toBe(true);
      expect(readFileSync(reg, "utf8")).toBe(LO_SAFE_REGISTRY_XCU);
      expect(sb.env.PATH).toBe("/usr/bin");
      expect(sb.env.HOME).toBe(join(dir, "lo-home"));
      expect(sb.env.TMPDIR).toBe(dir);
      expect(sb.env.SAL_USE_VCLPLUGIN).toBe("svp");
      expect(sb.env.http_proxy).toBe("http://127.0.0.1:1");
      expect(sb.env.https_proxy).toBe("http://127.0.0.1:1");
      expect(sb.env.NO_PROXY).toBe("");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
