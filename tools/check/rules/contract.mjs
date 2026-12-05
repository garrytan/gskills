import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { finding } from "../lib.mjs";

export const id = "contract";
export const description = "gskills.json states which GBrain release gskills needs, and release builds refuse a pre-release floor";

const VERSION = /^\d+\.\d+\.\d+(\.\d+)?$/;
const CHANNELS = ["stable", "pre-release"];

export function readContract(root) {
  const path = join(root, "gskills.json");
  if (!existsSync(path)) return { error: "gskills.json is missing" };
  try { return { contract: JSON.parse(readFileSync(path, "utf8")) }; } catch (e) { return { error: "gskills.json is not valid JSON: " + e.message }; }
}

export function run(ctx) {
  const out = [];
  const add = (msg) => out.push(finding(id, "gskills.json", 0, msg));
  const { contract, error } = readContract(ctx.root);
  if (error) { add(error); return out; }
  if (contract.name !== "gskills") add('"name" must be "gskills"');
  const g = contract.requires?.gbrain;
  if (!g || typeof g !== "object") { add('"requires.gbrain" must be an object'); return out; }
  if (typeof g.version !== "string" || !VERSION.test(g.version)) add('"requires.gbrain.version" must be a dotted version number like the GBrain release tags use');
  if (g.tag !== "v" + g.version) add('"requires.gbrain.tag" must be "v" followed by requires.gbrain.version');
  if (!CHANNELS.includes(g.channel)) add('"requires.gbrain.channel" must be one of ' + CHANNELS.join(", "));
  if (!Array.isArray(g.includes) || !g.includes.every((s) => typeof s === "string" && /^https:\/\/github\.com\/garrytan\/gbrain\/pull\/\d+$/.test(s))) add('"requires.gbrain.includes" must list GBrain pull request URLs the floor must contain');
  if (typeof g.floor !== "string" || !g.floor.trim()) add('"requires.gbrain.floor" must say in words which release the floor is');
  if (ctx.options.release && g.channel !== "stable") add("release builds need a stable GBrain floor, but requires.gbrain.channel is " + JSON.stringify(g.channel) + "; move the floor to the first stable release that includes " + (g.includes || []).join(", "));
  return out;
}
