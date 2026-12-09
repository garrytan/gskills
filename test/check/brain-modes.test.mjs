import { test, expect } from "bun:test";
import { run, skill } from "./_import.mjs";
import { brainMode } from "../../tools/check/rules/brain-modes.mjs";

test("brainMode ignores boilerplate extraction cost-warning and error-footer prose", () => {
  expect(brainMode("Turn off extraction with gbrain config set facts.extraction_enabled false.")).toBe("none");
  expect(brainMode("Follow the protocol for any gbrain error code or a gbrain call.")).toBe("none");
  expect(brainMode("Run gbrain call custom_tool to fetch pages.")).toBe("required");
  expect(brainMode("Run gbrain search before fetching externally.")).toBe("required");
  expect(brainMode("Save back with put_page or append_page.")).toBe("required");
});

test("brain-modes rule accepts optional, none, and required and catches misclassifications", () => {
  const ok = run({
    "skills/standalone/SKILL.md": skill("standalone", "", "# Demo\n\nNo brain needed. gbrain config set facts.extraction_enabled false.\n"),
    "skills/hybrid/SKILL.md": skill("hybrid", "", "# Hybrid\n\nCheck gbrain search first when linked.\n"),
    "skills/linked/SKILL.md": skill("linked", "", "# Linked\n\nRequires gbrain query and _brain-filing-rules.md.\n"),
    "brain-modes.json": JSON.stringify({
      skills: {
        standalone: { brain_mode: "none" },
        hybrid: { brain_mode: "optional" },
        linked: { brain_mode: "required" },
      },
    }),
  }, "brain-modes");
  expect(ok).toEqual([]);

  const bad = run({
    "skills/false-pos/SKILL.md": skill("false-pos", "", "# Pure\n\nOnly notes gbrain error handling.\n"),
    "skills/false-neg/SKILL.md": skill("false-neg", "", "# Uses brain\n\nCalls gbrain query.\n"),
    "skills/bad-mode/SKILL.md": skill("bad-mode", "", "# Bad\n"),
    "brain-modes.json": JSON.stringify({
      skills: {
        "false-pos": { brain_mode: "required" },
        "false-neg": { brain_mode: "none" },
        "bad-mode": { brain_mode: "maybe" },
      },
    }),
  }, "brain-modes");
  const msgs = bad.map((f) => f.message).join("\n");
  expect(msgs).toContain("false-pos does not use GBrain and must declare brain_mode: none");
  expect(msgs).toContain("false-neg uses GBrain and must declare brain_mode: required or optional");
  expect(msgs).toContain("bad-mode must declare brain_mode as none, optional, or required");
});

test("brain-modes rule ignores non-distributed skills/<slug>/evals/ files", () => {
  const ok = run({
    "skills/standalone/SKILL.md": skill("standalone", "", "# Standalone\n\nWorks completely offline.\n"),
    "skills/standalone/evals/tasks/t01.json": JSON.stringify({ prompt: "Compare against gbrain search output." }) + "\n",
    "brain-modes.json": JSON.stringify({ skills: { standalone: { brain_mode: "none" } } }),
  }, "brain-modes");
  expect(ok).toEqual([]);
});

test("brain-modes rule validates optional remote_mcp schema", () => {
  const ok = run({
    "skills/remote-ok/SKILL.md": skill("remote-ok", "", "# Remote\n\nRuns gbrain query.\n"),
    "skills/remote-no/SKILL.md": skill("remote-no", "", "# Host only\n\nRuns gbrain doctor.\n"),
    "brain-modes.json": JSON.stringify({
      skills: {
        "remote-ok": {
          brain_mode: "required",
          remote_mcp: { supported: true, required_ops: ["query"], requires_gbrain_cli: false, reason: null },
        },
        "remote-no": {
          brain_mode: "required",
          remote_mcp: { supported: false, required_ops: [], requires_gbrain_cli: false, reason: "requires host-only admin commands" },
        },
      },
    }),
  }, "brain-modes");
  expect(ok).toEqual([]);

  const bad = run({
    "skills/bad-nonreq/SKILL.md": skill("bad-nonreq", "", "# Standalone\n\nOffline only.\n"),
    "skills/bad-ops/SKILL.md": skill("bad-ops", "", "# Remote\n\nRuns gbrain query.\n"),
    "skills/bad-reason/SKILL.md": skill("bad-reason", "", "# Host only\n\nRuns gbrain doctor.\n"),
    "brain-modes.json": JSON.stringify({
      skills: {
        "bad-nonreq": { brain_mode: "none", remote_mcp: { supported: true, required_ops: ["query"], requires_gbrain_cli: false } },
        "bad-ops": { brain_mode: "required", remote_mcp: { supported: true, required_ops: [], requires_gbrain_cli: "no" } },
        "bad-reason": { brain_mode: "required", remote_mcp: { supported: false } },
      },
    }),
  }, "brain-modes");
  const msgs = bad.map((f) => f.message).join("\n");
  expect(msgs).toContain("bad-nonreq declares remote_mcp");
  expect(msgs).toContain("bad-ops remote_mcp.required_ops");
  expect(msgs).toContain("bad-ops remote_mcp.requires_gbrain_cli");
  expect(msgs).toContain("bad-reason remote_mcp.reason");
});
