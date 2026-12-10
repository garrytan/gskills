import { test, expect } from "bun:test";
import { run, skill } from "./_import.mjs";
import { brainMode } from "../../tools/check/rules/brain-modes.mjs";

const remotePassRead = {
  brain_ops: ["read"],
  remote_status: "pass",
  remote_mcp: {
    supported: true,
    requires_gbrain_cli: false,
    required_ops: ["search", "get_page"],
    optional_ops: [],
    requires_unconstrained_write: false,
    expected_after: null,
  },
};

const remotePassReadWrite = {
  brain_ops: ["read", "write"],
  remote_status: "pass",
  remote_mcp: {
    supported: true,
    requires_gbrain_cli: false,
    required_ops: ["query", "put_page"],
    optional_ops: [],
    requires_unconstrained_write: true,
    expected_after: null,
  },
};

test("brainMode ignores boilerplate extraction cost-warning and error-footer prose", () => {
  expect(brainMode("Turn off extraction with gbrain config set facts.extraction_enabled false.")).toBe("none");
  expect(brainMode("Follow the protocol for any gbrain error code or a gbrain call.")).toBe("none");
  expect(brainMode("Run gbrain call custom_tool to fetch pages.")).toBe("required");
  expect(brainMode("Run gbrain search before fetching externally.")).toBe("required");
  expect(brainMode("Save back with put_page or append_page.")).toBe("required");
});

test("brain-modes rule accepts optional, none, and required with strict remote metadata and catches misclassifications", () => {
  const ok = run({
    "skills/standalone/SKILL.md": skill("standalone", "", "# Demo\n\nNo brain needed. gbrain config set facts.extraction_enabled false.\n"),
    "skills/hybrid/SKILL.md": skill("hybrid", "mutating: false\n", "# Hybrid\n\nCheck gbrain search first when linked.\n"),
    "skills/linked/SKILL.md": skill("linked", "mutating: true\nwrites_pages: true\n", "# Linked\n\nRequires gbrain query and _brain-filing-rules.md.\n"),
    "brain-modes.json": JSON.stringify({
      skills: {
        standalone: { brain_mode: "none" },
        hybrid: { brain_mode: "optional", ...remotePassRead },
        linked: { brain_mode: "required", ...remotePassReadWrite },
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
        "false-pos": { brain_mode: "required", ...remotePassRead },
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

test("brain-modes strict validation enforces mutating: false, writes_pages: true, host-only symmetry, and script CLI flag", () => {
  const findings = run({
    "skills/mut-false-write/SKILL.md": skill("mut-false-write", "mutating: false\n", "# Read\n\nCalls gbrain search.\n"),
    "skills/writes-pages-read-only/SKILL.md": skill("writes-pages-read-only", "mutating: true\nwrites_pages: true\n", "# Writer\n\nCalls gbrain query.\n"),
    "skills/host-mismatch/SKILL.md": skill("host-mismatch", "mutating: true\n", "# Host\n\nCalls gbrain storage.\n"),
    "skills/cli-flag-missing/SKILL.md": skill("cli-flag-missing", "mutating: false\n", "# CLI\n\nCalls gbrain search.\n"),
    "skills/cli-flag-missing/scripts/run.mjs": 'spawnSync("gbrain", ["search", "x"]);\n',
    "skills/none-extra/SKILL.md": skill("none-extra", "", "# Offline\n"),
    "brain-modes.json": JSON.stringify({
      skills: {
        "mut-false-write": { brain_mode: "required", ...remotePassReadWrite },
        "writes-pages-read-only": { brain_mode: "required", ...remotePassRead },
        "host-mismatch": {
          brain_mode: "required",
          brain_ops: ["read"],
          remote_status: "host-only",
          remote_mcp: { supported: true, requires_gbrain_cli: false, required_ops: [], optional_ops: [], requires_unconstrained_write: false, expected_after: null },
        },
        "cli-flag-missing": { brain_mode: "required", ...remotePassRead },
        "none-extra": { brain_mode: "none", remote_status: "pass" },
      },
    }),
  }, "brain-modes");
  const msgs = findings.map((f) => f.message).join("\n");
  expect(msgs).toContain("mut-false-write has mutating: false in SKILL.md and must not include write in brain_ops");
  expect(msgs).toContain("writes-pages-read-only has writes_pages: true in SKILL.md and must include write or host in brain_ops");
  expect(msgs).toContain("host-mismatch with remote_status: host-only must set remote_mcp.supported: false and include host in brain_ops");
  expect(msgs).toContain("cli-flag-missing spawns gbrain from scripts/ and must set remote_mcp.requires_gbrain_cli: true");
  expect(msgs).toContain("none-extra has brain_mode: none and must not declare remote metadata");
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
          brain_ops: ["read"],
          remote_status: "pass",
          remote_mcp: { supported: true, required_ops: ["query"], optional_ops: [], requires_gbrain_cli: false, requires_unconstrained_write: false, expected_after: null, reason: null },
        },
        "remote-no": {
          brain_mode: "required",
          brain_ops: ["host"],
          remote_status: "host-only",
          remote_mcp: { supported: false, required_ops: [], optional_ops: [], requires_gbrain_cli: false, requires_unconstrained_write: false, expected_after: null, reason: "requires host-only admin commands" },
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
        "bad-ops": { brain_mode: "required", brain_ops: ["read"], remote_status: "pass", remote_mcp: { supported: true, required_ops: [], optional_ops: [], requires_gbrain_cli: "no", requires_unconstrained_write: false, expected_after: null, reason: null } },
        "bad-reason": { brain_mode: "required", brain_ops: ["host"], remote_status: "host-only", remote_mcp: { supported: false, required_ops: [], optional_ops: [], requires_gbrain_cli: false, requires_unconstrained_write: false, expected_after: null } },
      },
    }),
  }, "brain-modes");
  const msgs = bad.map((f) => f.message).join("\n");
  expect(msgs).toContain("bad-nonreq declares remote_mcp");
  expect(msgs).toContain("bad-ops remote_mcp.required_ops");
  expect(msgs).toContain("bad-ops remote_mcp.requires_gbrain_cli");
  expect(msgs).toContain("bad-reason remote_mcp.reason");
});
