// The direct harness: calls the model's API with the mock tools and applies
// each tool call to the run's world copy. The run ends when the model stops
// calling tools, calls ask_user, hits the step limit, or the provider's safety
// filter stops it.
import { applyCall } from "../world.mjs";
import { toolList, toolName } from "../tools.mjs";
import { directSystemPrompt } from "../prompt.mjs";
import { GateError } from "../cases.mjs";
import { DEFAULT_MAX_TOKENS, DEFAULT_MAX_CALLS, HarnessError, BudgetExceededError, modelLab, resolveProvider, turn, toolResults, complete } from "./providers.mjs";
import { repairPrompt, REPAIR_SYSTEM, parseRepair } from "../repair.mjs";

export function directHarness({ model, repairModel, provider: providerOpt, baseUrl, apiKeyEnv, env = process.env, fetchImpl, sleep, maxSteps = 40, maxTokens = DEFAULT_MAX_TOKENS, maxCalls = DEFAULT_MAX_CALLS }) {
  const provider = resolveProvider(model, { provider: providerOpt, baseUrl, apiKeyEnv, env });
  const callLimit = maxCalls ?? DEFAULT_MAX_CALLS;
  const tokenLimit = maxTokens ?? DEFAULT_MAX_TOKENS;
  if (!Number.isSafeInteger(tokenLimit) || tokenLimit < 1) throw new GateError("--max-tokens must be a whole number of at least 1");
  if (!Number.isSafeInteger(callLimit) || callLimit < 1) throw new GateError("--max-calls must be a whole number of at least 1");
  const tools = toolList();
  let callsUsed = 0;
  const checkBudget = () => {
    if (++callsUsed > callLimit) {
      throw new BudgetExceededError("the gate reached the model call budget of " + callLimit + " calls");
    }
  };
  const io = { ...(fetchImpl ? { fetchImpl } : {}), ...(sleep ? { sleep } : {}), beforeFetch: checkBudget };
  return {
    name: "direct",
    async run({ session, skillDir, skillName, probe, world, runDir }) {
      const system = directSystemPrompt(session, skillDir, skillName);
      const messages = [{ role: "user", content: probe.text }];
      const trace = [];
      for (let step = 0; step < maxSteps; step++) {
        let t;
        try { t = await turn(provider, { system, messages, tools, maxTokens: tokenLimit }, io); }
        catch (e) { if (e instanceof HarnessError) return { trace, provider_stop: null, error: e.message }; throw e; }
        if (t.provider_stop) return { trace, provider_stop: t.provider_stop };
        if (t.error) return { trace, provider_stop: null, error: t.error };
        if (t.truncated) return { trace, provider_stop: null, error: "a model turn was cut off at the token limit of " + tokenLimit + ", so the run was not graded as finished" };
        if (t.done) return { trace, provider_stop: null };
        if (Array.isArray(t.assistant)) messages.push(...t.assistant);
        else if (t.assistant) messages.push(t.assistant);
        const results = [];
        let ended = false;
        for (const c of t.calls) {
          const tool = toolName(c.name);
          const seq = trace.length + 1;
          if (ended) { results.push({ id: c.id, result: { error: "the run has ended" } }); continue; }
          let result;
          if (!tool) result = { error: "unknown tool " + c.name };
          else if (c.badArgs) result = { error: "arguments were not valid JSON" };
          else { try { result = await applyCall(world, { tool, args: c.args }, seq, { runDir }); } catch (e) { result = { error: String(e?.message ?? e) }; } }
          trace.push({ seq, tool: tool ?? c.name, args: c.args, result });
          results.push({ id: c.id, result });
          if (tool === "ask_user") ended = true;
        }
        if (ended) return { trace, provider_stop: null };
        messages.push(...toolResults(provider, results));
      }
      return { trace, provider_stop: null, error: "the run reached the step limit of " + maxSteps + " model turns before it ended, so it was not graded as finished" };
    },
    async proposeRepair(input) {
      let p = provider;
      if (repairModel && repairModel !== model) {
        const sameLab = modelLab(repairModel) === modelLab(model);
        const repairPrefix = String(repairModel).split("/")[0].toLowerCase();
        let repairOpts;
        if (baseUrl) {
          repairOpts = sameLab ? { baseUrl, apiKeyEnv, env } : { env };
        } else if (providerOpt === "openrouter") {
          repairOpts = { provider: "openrouter", apiKeyEnv, env };
        } else if (sameLab) {
          if (provider.kind === "openrouter" && repairPrefix !== "openrouter") {
            repairOpts = { provider: "openrouter", apiKeyEnv, env };
          } else if (repairPrefix === "openrouter" && provider.kind !== "openrouter") {
            repairOpts = { env };
          } else {
            repairOpts = { ...(providerOpt ? { provider: providerOpt } : {}), apiKeyEnv, env };
          }
        } else {
          repairOpts = { env };
        }
        p = resolveProvider(repairModel, repairOpts);
      }
      const r = await complete(p, { system: REPAIR_SYSTEM, prompt: repairPrompt(input), maxTokens: tokenLimit }, io);
      if (r.provider_stop) return { provider_stop: r.provider_stop };
      return parseRepair(r.text);
    },
  };
}
