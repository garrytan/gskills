// Shared isolated LibreOffice sandbox configuration for gskills converters.
// Disables macros, external links, and outbound network access via a dead proxy,
// and forces full OOXML formula recalculation on load (OOXMLRecalcMode=0).
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export const LO_SAFE_REGISTRY_XCU = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<oor:items xmlns:oor="http://openoffice.org/2001/registry" xmlns:xs="http://www.w3.org/2001/XMLSchema">',
  '  <item oor:path="/org.openoffice.Office.Common/Security/Scripting">',
  '    <prop oor:name="MacroSecurityLevel" oor:op="fuse"><value>3</value></prop>',
  '    <prop oor:name="DisableMacrosExecution" oor:op="fuse"><value>true</value></prop>',
  '    <prop oor:name="BlockUntrustedRefererLinks" oor:op="fuse"><value>true</value></prop>',
  '  </item>',
  '  <item oor:path="/org.openoffice.Office.Calc/Content/Update">',
  '    <prop oor:name="Link" oor:op="fuse"><value>1</value></prop>',
  '  </item>',
  '  <item oor:path="/org.openoffice.Office.Calc/Formula/Load">',
  '    <prop oor:name="OOXMLRecalcMode" oor:op="fuse"><value>0</value></prop>',
  '  </item>',
  '</oor:items>',
].join("\n");

export function prepareLibreOfficeSandbox(workDir, { pathEnv = process.env.PATH || "" } = {}) {
  const profileDir = join(workDir, "lo-profile");
  const userDir = join(profileDir, "user");
  const homeDir = join(workDir, "lo-home");
  const xdgConfig = join(workDir, "lo-xdg-config");
  const xdgCache = join(workDir, "lo-xdg-cache");
  const xdgData = join(workDir, "lo-xdg-data");

  mkdirSync(userDir, { recursive: true });
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(xdgConfig, { recursive: true });
  mkdirSync(xdgCache, { recursive: true });
  mkdirSync(xdgData, { recursive: true });
  writeFileSync(join(userDir, "registrymodifications.xcu"), LO_SAFE_REGISTRY_XCU);

  return {
    profileDir,
    profileUrl: pathToFileURL(profileDir).href,
    env: {
      PATH: pathEnv,
      HOME: homeDir,
      TMPDIR: workDir,
      XDG_CONFIG_HOME: xdgConfig,
      XDG_CACHE_HOME: xdgCache,
      XDG_DATA_HOME: xdgData,
      SAL_USE_VCLPLUGIN: "svp",
      http_proxy: "http://127.0.0.1:1",
      https_proxy: "http://127.0.0.1:1",
      HTTP_PROXY: "http://127.0.0.1:1",
      HTTPS_PROXY: "http://127.0.0.1:1",
      NO_PROXY: "",
      no_proxy: "",
    },
  };
}
