import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as review from "../../../skills/essay-review/scripts/review.mjs";

const { pickReviewers, reviewFile, reviewPrompt, runReview, planReview } = review;

const ROSTER = {
  models: {
    "a-1": { provider: "anthropic", label: "A1" },
    "o-1": { provider: "openai", label: "O1" },
    "o-2": { provider: "openai", label: "O2" },
    "g-1": { provider: "google", label: "G1" },
  },
  roles: {},
  panel: ["o-1", "o-2", "a-1", "g-1"],
};
const models = ROSTER.panel.map((id) => ({ id, ...ROSTER.models[id] }));
const ENV = { OPENAI_API_KEY: "sample-openai-value", ANTHROPIC_API_KEY: "sample-anthropic-value", GEMINI_API_KEY: "sample-google-value" };
const base = { env: ENV, roster: ROSTER };
const fixtureDir = (prefix) => mkdtempSync(join(realpathSync(tmpdir()), prefix));

test("a review sends without any approval step, and the preview sends nothing", () => scenario(async (s) => {
  const plan = await s.plan();
  expect(Object.keys(plan).sort()).toEqual("ok schema_version venue characters redacted_spans redacted_preview calls max_attempts_per_recipient single_model reviewers next_step".split(" ").sort());
  expect(plan.reviewers.map((r) => r.provider)).toEqual(["openai", "anthropic"]);
  const result = await s.send();
  expect(result).toMatchObject({ code: 0, stderr: "" });
  expect(result.data).toMatchObject({ ok: true, attempts: 2 });
  expect(s.calls.map((c) => c.url)).toEqual(plan.reviewers.map((r) => r.endpoint_url));
  for (const { body, redirect } of s.calls) {
    expect(redirect).toBe("error");
    expect(body).toContain("Public blue kite.");
  }
  expect(JSON.parse(s.read(join(s.out, "summary.json")))).toEqual(result.data);
  for (const name of readdirSync(s.out)) expect(statSync(join(s.out, name)).mode & 0o777).toBe(0o600);
}));

test("a confidential draft with a login link is sent whole, without a warning, and its review is kept", () => scenario(async (s) => {
  const plan = await s.plan();
  expect(plan.redacted_preview).toBe(s.read(s.file));
  expect(JSON.stringify(plan)).not.toMatch(/warning|consent|approv/i);
  const answer = "The link https://user:pass@example.invalid/doc?token=sample will not open for readers.";
  s.onSend = (url) => reply(url, answer);
  const result = await s.send();
  expect(result).toMatchObject({ code: 0, stderr: "" });
  for (const { body } of s.calls) {
    expect(body).toContain("CONFIDENTIAL, private notes");
    expect(body).toContain("https://user:pass@example.invalid/doc?token=sample");
  }
  expect(s.read(join(s.out, "1-o-1.md"))).toBe(answer);
}, "CONFIDENTIAL, private notes. See https://user:pass@example.invalid/doc?token=sample today."));

test("the removed approval options are refused before any send", () => scenario(async (s) => {
  for (const flag of ["--consent", "--record-consent", "--revoke-consent", "--confirm-digest", "--recorded-by", "--ttl", "--plan-in", "--plan-out", "--yes"]) {
    expect((await s.cli(s.file, flag, "value")).stderr).toContain("E_CLI_USAGE");
  }
  expect(s.calls).toHaveLength(0);
}));

test("private excerpts never enter requests and malformed spans stop before a send", async () => {
  const prompts = [];
  const ask = async (_, prompt) => { prompts.push(prompt); return { ok: true, text: "ok" }; };
  const text = "Public [PRIVATE - DO NOT SHARE]hidden words[/PRIVATE] end";
  await runReview(text, { ...base, ask });
  expect(prompts.length).toBe(2);
  for (const p of prompts) expect(p).not.toContain("hidden words");
  expect(planReview("Public [PRIVATE]hidden words", base).code).toBe("E_PRIVATE_MARKER_MALFORMED");
});

function reply(url, text = "review", model = "served-v1", finish = "end_turn") {
  return Response.json(url.includes("anthropic")
    ? { model, content: [{ type: "text", text }], stop_reason: finish }
    : { model, status: "completed", output: [{ type: "message", status: "completed", content: [{ type: "output_text", text }] }] });
}

async function scenario(check, text = "Public blue kite.") {
  const root = fixtureDir("essay-cli-");
  const file = join(root, "draft.md"), out = join(root, "reviews");
  const calls = [];
  const read = (name) => readFileSync(name, "utf8");
  const opts = { ...base };
  const state = { file, out, root, flags: [], calls, opts, read, onSend: (url) => reply(url) };
  const fetchImpl = async (url, init) => {
    calls.push({ url, body: init.body, redirect: init.redirect });
    return state.onSend(url, calls.length, init);
  };
  state.cli = async (...args) => {
    let stdout = "", stderr = "";
    const code = await review.cli(args, {
      ...opts, stdout: { write: (s) => { stdout += s; } }, stderr: { write: (s) => { stderr += s; } }, fetchImpl,
    });
    return { code, stdout, stderr, data: stdout ? JSON.parse(stdout) : null };
  };
  state.send = (...args) => state.cli(file, "--out", out, ...(args.length ? args : state.flags));
  state.plan = async (...flags) => {
    const preview = await state.cli(file, "--plan", ...flags);
    expect(preview.code).toBe(0);
    expect(calls).toHaveLength(0);
    state.flags = flags;
    return preview.data;
  };
  try {
    writeFileSync(file, text);
    await check(state);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("public headings survive, marker errors never quote text", () => {
  const text = "# Private notes\nPublic text\n```\n[pRiVaTe label]hidden words[/PRIVATE]\n```\n## CONFIDENTIAL\n\\[PRIVATE]";
  const plan = planReview(text, base);
  expect(plan.redacted_preview).toContain("# Private notes");
  expect(plan.redacted_preview).toContain("[REDACTED PRIVATE EXCERPT]");
  expect(plan.redacted_preview).toContain("\n[PRIVATE]");
  expect(plan).toEqual(planReview(text.replace("hidden words", "other words"), base));
  expect(planReview("[private]gone[/private]", base).code).toBe("E_DRAFT_EMPTY_AFTER_REDACTION");
  for (const marker of ["[/PRIVATE]", "[PRIVATE", "[PRIVATE]", "<!-- PRIVATE -->", "[PRIVATE]x<!-- /PRIVATE -->",
    "[PRIVATE]nested[PRIVATE][/PRIVATE][/PRIVATE]", "[PRIVATE " + "x".repeat(121) + "]test[/PRIVATE]"]) {
    for (const opts of [{ text: "public " + marker + " hidden words" }, { text: "public", venue: marker + " hidden words" }]) {
      const error = planReview(opts.text, { ...base, venue: opts.venue });
      expect(error.code).toBe("E_PRIVATE_MARKER_MALFORMED");
      expect(JSON.stringify(error)).not.toContain("hidden words");
    }
  }
});

test("marked content, credentials and echoed diagnostics are scrubbed across request and result sinks", async () => {
  const sentinel = "ORCHID-MARKED-SAMPLE", note = "VENUE-SAMPLE-ONLY";
  const text = `Public [PRIVATE note]${sentinel}[/PRIVATE] and <!-- PRIVATE -->two\nlines here<!-- /PRIVATE --> public.`;
  for (const mode of ["error", "refusal", "truncated", "write", "all-failed"]) {
    await scenario(async (s) => {
      const venue = `Readers <!-- PRIVATE note -->${note}<!-- /PRIVATE -->`;
      const plan = await s.plan("--venue", venue);
      const echo = `Public quote ${sentinel} ${ENV.OPENAI_API_KEY} ${note} two   lines here [PRIVATE]repeated note[/PRIVATE]`;
      s.onSend = (url, n) => {
        if (mode === "write" && n === 1) writeFileSync(join(s.out, "2-a-1.md"), "unrelated");
        if ((n === 2 && mode === "error") || mode === "all-failed") return Response.json({ error: { message: echo.repeat(8) } }, { status: 400 });
        return reply(url, echo, sentinel, mode === "refusal" ? "refusal" : mode === "truncated" ? "max_tokens" : "end_turn");
      };
      const result = await s.send("--venue", venue);
      const files = existsSync(s.out) ? readdirSync(s.out).map((p) => s.read(join(s.out, p))) : [];
      const sinks = JSON.stringify([s.calls, plan, result, files]);
      for (const literal of [sentinel, note, ENV.OPENAI_API_KEY, "two   lines here", "repeated note"]) expect(sinks).not.toContain(literal);
      expect(plan.venue).toContain("Readers");
      expect(s.calls).toHaveLength(2);
      if (mode === "write") {
        expect(result.data.code).toBe("E_OUT_WRITE_FAILED");
        expect(result.data.reviews[0].text).toContain("Public quote");
        expect(s.read(join(s.out, "2-a-1.md"))).toBe("unrelated");
      } else if (mode === "all-failed") {
        expect(result.code).toBe(1);
        expect(files).toHaveLength(0);
      } else {
        expect(result.code).toBe(0);
        expect(result.data.reviews[0].served).toBe("unknown");
        expect(result.data.reviews[1].file).toBeNull();
        expect(result.data.reviews[1].error.length).toBeLessThanOrEqual(300);
        expect(result.data.reviews[1].truncated).toBe(mode === "truncated");
        expect(existsSync(join(s.out, "2-a-1.md"))).toBe(false);
      }
    }, text);
  }
});

test("a send uses only the rendered venue, never private notes or reinterprets literal escapes", () => scenario(async (s) => {
  const plan = await s.plan("--venue", "Readers \\[PRIVATE] <!-- PRIVATE -->Note to editor<!-- /PRIVATE -->");
  expect(plan.venue).toContain("Readers [PRIVATE]");
  expect((await s.send()).code).toBe(0);
  for (const call of s.calls) {
    expect(call.body).toContain(plan.venue);
    expect(call.body).not.toContain("Note to editor");
  }
}));

test("escaped public quote text survives replies, while even backslashes do not escape an omission", async () => {
  const text = String.raw`Public \[PRIVATE] example \[/PRIVATE]. Before \\[PRIVATE]hidden sentence[/PRIVATE].`;
  const plan = planReview(text, base);
  expect(plan.redacted_preview).toContain("[PRIVATE] example [/PRIVATE]");
  expect(plan.redacted_preview).not.toContain("hidden sentence");
  const result = await runReview(text, { ...base, ask: async () => ({ ok: true, text: "Quote: [PRIVATE] example [/PRIVATE]. Explain the [PRIVATE] tag." }) });
  expect(result.reviews[0].text).toContain("example");
  expect(result.reviews[0].text).toContain("Explain");
  expect(result.reviews[0].text).not.toContain("[PRIVATE]");
});

test("list numbers alone cannot turn omissions into a draft or a critique", async () => {
  for (const list of ["1. [PRIVATE]one[/PRIVATE]\n2. [PRIVATE]two[/PRIVATE]", "> 1) [REDACTED SECRET]\n> 2) [REDACTED]"]) {
    expect(planReview(list, base).code).toBe("E_DRAFT_EMPTY_AFTER_REDACTION");
    const result = await runReview("Public draft.", { ...base, ask: async () => ({ ok: true, text: list }) });
    expect(result.ok).toBe(false);
    expect(result.reviews[0].error).toBe("no usable review text after redaction");
  }
  const mixed = "1. [PRIVATE]one[/PRIVATE]\n2. Verify the denominator.";
  expect(planReview(mixed, base).redacted_preview).toContain("2. Verify the denominator.");
  expect(planReview("1. 2026", base).ok).toBe(true);
});

test("Markdown links starting with Private survive alongside real omissions", async () => {
  const link = "[Private equity returns](https://example.org/study)";
  for (const prefix of ["", "Verify the source. See "]) {
    const text = `${prefix}${link}. Check the date. [PRIVATE]hidden passage[/PRIVATE]`;
    const expected = `${prefix}${link}. Check the date.  [REDACTED PRIVATE EXCERPT] `;
    expect(planReview(text, base).redacted_preview).toBe(expected);
    const result = await runReview("Public draft.", { ...base, ask: async () => ({ ok: true, text }) });
    expect(result.reviews[0].text).toBe(expected);
  }
  expect(planReview("[PRIVATE](hidden passage)[/PRIVATE]", base).code).toBe("E_DRAFT_EMPTY_AFTER_REDACTION");
  expect(planReview("[Private note](unfinished", base).code).toBe("E_PRIVATE_MARKER_MALFORMED");
});

test("a public literal can be quoted twice but does not authorize an unclosed passage", async () => {
  const draft = "Study the literal \\[PRIVATE] label.";
  const answer = (text) => runReview(draft, { ...base, ask: async () => ({ ok: true, text }) });
  const quotation = "Verify the literal. Quote: [PRIVATE]. Quote: [PRIVATE]. ";
  expect((await answer(quotation)).reviews[0].text).toBe(quotation);
  const paired = await answer("Verify the source. [PRIVATE]hidden passage[/PRIVATE] Check the date.");
  expect(paired.reviews[0].text).toBe("Verify the source.  [REDACTED PRIVATE EXCERPT]  Check the date.");
  for (const tail of ["[PRIVATE]unfinished", "[PRIVATE]. Unfinished passage.", quotation + "unfinished"]) {
    const result = await answer(`Verify the source. ${tail}`);
    expect(result.ok).toBe(false);
    expect(result.reviews[0].text).toBeUndefined();
  }
});

test("only public fragments count as prose, independent of list layout and omission syntax", async () => {
  const format = (text) => ({ text, visible: text });
  const prose = (text) => ({ text, visible: text, substantive: true });
  const omit = (text) => ({ text, visible: " [REDACTED PRIVATE EXCERPT] " });
  const link = prose("[Private equity returns](https://example.org/study)");
  const layouts = ["\n   ", "\r\n\t", "\n> ", " "];
  for (const gap of layouts) {
    const list = [format(`1.${gap}`), omit("[PRIVATE]one[/PRIVATE]"), format(`\n2.${gap}`)];
    for (const parts of [
      [...list, omit("[PRIVATE]two[/PRIVATE]")],
      [...list, prose("2026")],
      [...list, omit("[PRIVATE editor note](draft) Check this.[/PRIVATE]"), format("\n"), link],
      [...list, link, format(" "), omit("[PRIVATE]check the date[/PRIVATE]")],
    ]) {
      const raw = parts.map((p) => p.text).join("");
      const expected = parts.map((p) => p.visible).join("");
      const plan = planReview(raw, base);
      const result = await runReview("Public draft.", { ...base, ask: async () => ({ ok: true, text: raw }) });
      if (parts.some((p) => p.substantive)) {
        expect(plan.redacted_preview).toBe(expected);
        expect(result.reviews[0].text).toBe(expected);
      } else {
        expect(plan.code).toBe("E_DRAFT_EMPTY_AFTER_REDACTION");
        expect(result.ok).toBe(false);
        expect(result.reviews[0].text).toBeUndefined();
      }
    }
  }
});

test("a quoted public example ends before the reviewer's advice, not at the end of the review", async () => {
  for (const marker of ["[PRIVATE]", "[Private communication, 2024]", "<!-- PRIVATE -->"]) {
    const draft = `Study the literal \\${marker} label.`;
    const example = `Study the literal ${marker} label.`;
    const answer = (text) => runReview(draft, { ...base, ask: async () => ({ ok: true, text }) });
    expect(planReview(draft, base).redacted_preview).toBe(example);
    for (const quoted of [`"${example}"`, `“${example}”`, `\`${marker}\``]) {
      const reply = `You write: ${quoted} Verify the source.`;
      expect((await answer(reply)).reviews[0].text).toBe(reply);
    }
    for (const tail of [`${marker}unfinished`, `"${marker} unfinished"`, `"${example}" ${marker}unfinished`]) {
      expect(planReview(`Public. ${tail}`, base).code).toBe("E_PRIVATE_MARKER_MALFORMED");
      expect((await answer(`Verify the source. ${tail}`)).reviews[0].text).toBeUndefined();
    }
  }
  const copy = "Keep the [PRIVATE] label.";
  const result = await runReview("Study the literal \\[PRIVATE] label.", { ...base, ask: async () => ({ ok: true, text: copy }) });
  expect(result.reviews[0].text).toBe(copy);
});

test("a balanced labeled omission wins over a link-shaped opening", async () => {
  const raw = "Public. [PRIVATE editor note](draft) Check this.[/PRIVATE]";
  const expected = "Public.  [REDACTED PRIVATE EXCERPT] ";
  expect(planReview(raw, base).redacted_preview).toBe(expected);
  const result = await runReview("Public draft.", { ...base, ask: async () => ({ ok: true, text: raw }) });
  expect(result.reviews[0].text).toBe(expected);
});

for (const [name, raw, visible] of [
  ["a link before a link-shaped omission", "[Private equity](https://example.org) Check this date. [PRIVATE note](https://example.org) omitted passage.[/PRIVATE]",
    "[Private equity](https://example.org) Check this date.  [REDACTED PRIVATE EXCERPT] "],
  ["a relative link", "[Private equity](report.md) Check this date.", "[Private equity](report.md) Check this date."],
]) {
  test(`${name} retains public writing in the request and saved review`, () => scenario(async (s) => {
    const plan = await s.plan("--models", "o-1");
    expect(plan.redacted_preview).toBe(visible);
    s.onSend = (url) => reply(url, raw);
    const result = await s.send();
    expect(result.code).toBe(0);
    expect(s.calls).toHaveLength(1);
    expect(JSON.parse(s.calls[0].body).input[0].content[0].text).toBe(reviewPrompt(visible));
    expect(s.read(join(s.out, "1-o-1.md"))).toBe(visible);
    expect(JSON.stringify([plan, s.calls, result])).not.toContain("omitted passage");
  }, raw));
}

test("a block quotation of a public literal ends before the reviewer's advice", () => scenario(async (s) => {
  const answer = "> Study the literal [PRIVATE] label.\n\nVerify the source.";
  await s.plan("--models", "o-1");
  s.onSend = (url) => reply(url, answer);
  expect((await s.send()).code).toBe(0);
  expect(s.read(join(s.out, "1-o-1.md"))).toBe(answer);
}, "Study the literal \\[PRIVATE] label."));

test("a task box without writing cannot authorize a send or publish a review", async () => {
  for (const prefix of ["- [x] ", "- [X] ", "> 1. [x] ", "- [ ] "]) {
    const raw = prefix + "[PRIVATE]omitted passage[/PRIVATE]";
    await scenario(async (s) => {
      const preview = await s.cli(s.file, "--plan");
      expect(preview.data.code).toBe("E_DRAFT_EMPTY_AFTER_REDACTION");
      expect((await s.send()).stderr).toContain("E_DRAFT_EMPTY_AFTER_REDACTION");
      expect(s.calls).toHaveLength(0);
    }, raw);
    await scenario(async (s) => {
      await s.plan("--models", "o-1");
      s.onSend = (url) => reply(url, raw);
      const result = await s.send();
      expect(result.code).toBe(1);
      expect(result.data.reviews[0]).toMatchObject({ ok: false, code: "E_PROVIDER" });
      expect(result.data.reviews[0].text).toBeUndefined();
      expect(existsSync(s.out)).toBe(false);
    });
  }
});

test("only visible link text or surrounding writing can support a review", async () => {
  for (const [raw, usable] of [
    ["[x](report.md)", true],
    ["- [x] [](report.md) Verify this.", true],
    ["- [x] [](report.md)", false],
    ["[ref]: ./report.md", false],
  ]) {
    const plan = planReview(raw, base);
    const result = await runReview("Public draft.", { ...base, ask: async () => ({ ok: true, text: raw }) });
    expect(plan.ok).toBe(usable);
    expect(result.ok).toBe(usable);
    if (usable) {
      expect(plan.redacted_preview).toBe(raw);
      expect(result.reviews[0].text).toBe(raw);
    } else {
      expect(result.reviews[0].unresolved).toBe("empty");
      expect(result.reviews[0].text).toBeUndefined();
    }
  }
});

test("a private echo in the same answer is neither saved nor counted as writing", () => scenario(async (s) => {
  await s.plan("--models", "o-1");
  s.onSend = (url) => reply(url, "[PRIVATE]amber slate[/PRIVATE] amber   slate");
  const result = await s.send();
  expect(result.code).toBe(1);
  expect(result.data.reviews[0].unresolved).toBe("empty");
  expect(JSON.stringify(result)).not.toContain("amber");
  expect(existsSync(s.out)).toBe(false);
}));

test("a failed save recovers only the usable public review", () => scenario(async (s) => {
  const plan = await s.plan();
  const advice = "> Study the literal [PRIVATE] label.\n\nSee [Private equity](report.md).";
  s.onSend = (url, n) => {
    if (n === 1) writeFileSync(join(s.out, "other"), "untouched");
    return reply(url, n === 1 ? `${advice} [PRIVATE]violet slate[/PRIVATE]` : "- [x] [PRIVATE]amber slate[/PRIVATE]");
  };
  const result = await s.send();
  expect(result.code).toBe(1);
  expect(result.data.code).toBe("E_OUT_WRITE_FAILED");
  expect(result.data.reviews[0].text).toBe(`${advice}  [REDACTED PRIVATE EXCERPT] `);
  expect(result.data.reviews[1]).toMatchObject({ ok: false, code: "E_PROVIDER", unresolved: "empty" });
  expect(result.data.reviews[1].text).toBeUndefined();
  expect(JSON.stringify([plan, s.calls, result])).not.toContain("slate");
  expect(s.calls).toHaveLength(2);
  expect(readdirSync(s.out)).toEqual(["other"]);
  expect(s.read(join(s.out, "other"))).toBe("untouched");
}, "Study the literal \\[PRIVATE] label."));

test("an overlapping venue omission is left out of the draft too", () => scenario(async (s) => {
  const plan = await s.plan("--venue", "Readers [PRIVATE]museum[/PRIVATE]");
  expect(JSON.stringify(plan)).not.toContain("museum");
  expect((await s.send()).code).toBe(0);
  for (const { body } of s.calls) expect(body).not.toContain("museum");
}, "A museum proposal"));

test("redaction labels, keys and punctuation cannot stand in for draft prose", async () => {
  for (const draft of ["[PRIVATE]REDACTED[/PRIVATE]", "<!-- PRIVATE -->PRIVATE EXCERPT<!-- /PRIVATE -->",
    ENV.OPENAI_API_KEY, `${ENV.OPENAI_API_KEY} — [PRIVATE]SECRET[/PRIVATE]`, "[REDACTED] [REDACTED SECRET]"]) {
    await scenario(async (s) => {
      const plan = await s.cli(s.file, "--plan");
      expect(plan.data.code).toBe("E_DRAFT_EMPTY_AFTER_REDACTION");
      expect((await s.send()).stderr).toContain("E_DRAFT_EMPTY_AFTER_REDACTION");
      expect(s.calls).toHaveLength(0);
      expect(existsSync(s.out)).toBe(false);
    }, draft);
  }
});

test("mixed public text survives redaction but a reply made of nested omission labels does not", () => scenario(async (s) => {
  const plan = await s.plan();
  expect(plan.redacted_preview.trim()).toBe("雪  [REDACTED PRIVATE EXCERPT]  [REDACTED SECRET]");
  s.onSend = (url, n) => reply(url, n === 1 ? "[PRIVATE]omitted[/PRIVATE]" : "Clear opening. [PRIVATE]omitted[/PRIVATE]");
  const result = await s.send();
  expect(result.code).toBe(0);
  expect(result.data.reviews.map((r) => r.ok)).toEqual([false, true]);
  expect(result.data.reviews[0].file).toBeNull();
  expect(s.read(result.data.reviews[1].file)).toContain("Clear opening.");
  for (const { body } of s.calls) {
    expect(body).toContain("雪");
    expect(body).not.toContain(ENV.OPENAI_API_KEY);
  }
}, `雪 [PRIVATE]REDACTED[/PRIVATE] ${ENV.OPENAI_API_KEY}`));

test("private text spanning a literal redaction label is still scrubbed", () => scenario(async (s) => {
  const plan = await s.plan();
  expect(plan.redacted_preview).not.toContain("synthetic");
  s.onSend = (url) => reply(url, "Good. synthetic [REDACTED] phrase");
  const result = await s.send();
  expect(result.code).toBe(0);
  expect(result.stdout).not.toContain("synthetic");
  for (const { body } of s.calls) expect(body).not.toContain("synthetic");
}, "Keep this. [PRIVATE]synthetic [REDACTED] phrase[/PRIVATE] synthetic [REDACTED] phrase"));

const critique = "Move the example to the opening paragraph.";
const message = { type: "message", status: "completed", content: [{ type: "output_text", text: critique }] };
const candidate = { finishReason: "STOP", content: { parts: [{ text: critique }] } };
const choice = { finish_reason: "stop", message: { content: critique } };
const anthropic = { stop_reason: "end_turn", content: [{ type: "text", text: critique }] };
const openai = { status: "completed", output: [
  { type: "reasoning", summary: [] },
  { ...message, phase: "commentary", content: [{ type: "output_text", text: "Still thinking." }] },
  { ...message, phase: "final_answer" },
] };

for (const [provider, complete, interrupted] of [
  ["anthropic", anthropic, [
    ...[undefined, null, "unknown", "model_context_window_exceeded", "pause_turn", "tool_use", "stop_sequence"]
      .map((stop_reason) => ({ ...anthropic, stop_reason })),
    { ...anthropic, stop_sequence: "early" },
    { ...anthropic, content: [...anthropic.content, { type: "tool_use" }] },
  ]],
  ["openai", openai, [
    ...[undefined, null, "unknown", "queued", "in_progress"].flatMap((status) => [
      { ...openai, status }, { ...openai, output: [{ ...message, status }] },
    ]),
    { ...openai, incomplete_details: { reason: "unknown" } },
    { ...openai, output: [{ type: "reasoning", status: "incomplete" }, message] },
    { ...openai, output: [{ ...message, phase: "commentary" }] },
    { ...openai, output: [message, { type: "function_call", status: "completed" }] },
  ]],
  ["google", { candidates: [{ ...candidate, content: { parts: [{ thought: true, text: "Still thinking." }, { text: critique }] } }] }, [
    ...[undefined, null, "UNKNOWN", "OTHER", "MALFORMED_FUNCTION_CALL"]
      .map((finishReason) => ({ candidates: [{ ...candidate, finishReason }] })),
    { candidates: [candidate, { ...candidate, finishReason: "OTHER" }] },
    { candidates: [{ ...candidate, safetyRatings: [{ blocked: true }] }] },
    { candidates: [{ ...candidate, content: { parts: [{ text: critique, thought: true }] } }] },
  ]],
  ["xai", { choices: [choice] }, [
    ...[undefined, null, "unknown", "content_filter", "tool_calls"]
      .map((finish_reason) => ({ choices: [{ ...choice, finish_reason }] })),
    { choices: [choice, { ...choice, finish_reason: "length" }] },
    { choices: [{ ...choice, message: { ...choice.message, tool_calls: [{ type: "function" }] } }] },
  ]],
]) {
  test(`${provider}: only an affirmative ending publishes the same prose`, async () => {
    for (const data of [complete, ...interrupted, { ...complete, error: { message: "interrupted" } }]) {
      await scenario(async (s) => {
        s.opts.roster = { models: { sample: { provider, label: "Sample" } }, panel: ["sample"] };
        s.opts.env = { ...ENV, XAI_API_KEY: "sample-xai-value" };
        await s.plan("--models", "sample");
        s.onSend = () => Response.json(data);
        const result = await s.send();
        const ok = data === complete;
        expect(s.calls).toHaveLength(1);
        expect(result.code).toBe(ok ? 0 : 1);
        expect(result.data.reviews[0]).toMatchObject({ ok, attempts: 1 });
        expect(existsSync(s.out)).toBe(ok);
        if (ok) {
          expect(s.read(join(s.out, "1-sample.md")).trim()).toBe(critique);
          expect(JSON.parse(s.read(join(s.out, "summary.json")))).toEqual(result.data);
        } else {
          expect(result.stdout + result.stderr).not.toContain(critique);
        }
      });
    }
  });
}

test("an unfinished response vetoes plausible text even when its message completed", async () => {
  for (const status of ["failed", "cancelled", "incomplete", "in_progress"]) {
    await scenario(async (s) => {
      await s.plan("--models", "o-1");
      s.onSend = () => Response.json({ status, output: [{ type: "message", status: "completed",
        content: [{ type: "output_text", text: "Plausible but partial." }] }] });
      const result = await s.send();
      expect(result.code).toBe(1);
      expect(result.data.reviews[0].ok).toBe(false);
      expect(result.stdout).not.toContain("Plausible");
      expect(s.calls).toHaveLength(1);
      expect(existsSync(s.out)).toBe(false);
    });
  }
});

test("one unfinished message vetoes its whole reviewer, not another lab's completed review", async () => {
  for (const status of ["failed", "cancelled", "incomplete"]) {
    await scenario(async (s) => {
      await s.plan();
      s.onSend = (url, n) => n === 2 ? reply(url) : Response.json({ status: "completed", output: [
        { type: "message", status: "completed", content: [{ type: "output_text", text: "Partial text." }] },
        { type: "message", status, content: [{ type: "output_text", text: "Plausible ending." }] },
      ] });
      const result = await s.send();
      expect(result.code).toBe(0);
      expect(result.data.single_model).toBe(true);
      expect(result.data.reviews[0]).toMatchObject({ ok: false, file: null });
      expect(readdirSync(s.out).sort()).toEqual(["2-a-1.md", "summary.json"]);
    });
  }
});

test("completed, refused and token-limited responses keep their distinct outcomes", async () => {
  for (const [reason, code] of [["content_filter", "E_REFUSED"], ["max_output_tokens", "E_TRUNCATED"], [null, undefined]]) {
    await scenario(async (s) => {
      await s.plan("--models", "o-1");
      const status = reason ? "incomplete" : "completed";
      s.onSend = () => Response.json({ status, incomplete_details: reason && { reason },
        output: [{ type: "message", status, content: [{ type: "output_text", text: "An observation." }] }] });
      const result = await s.send();
      expect(result.code).toBe(reason ? 1 : 0);
      expect(result.data.reviews[0].code).toBe(code);
      expect(existsSync(s.out)).toBe(!reason);
    });
  }
});

test("only usable review text counts: malformed parts and fully scrubbed replies save no file", async () => {
  for (const text of [{ problem: "not text" }, "\u0001", "[PRIVATE]private reply[/PRIVATE]"]) {
    await scenario(async (s) => {
      await s.plan();
      s.onSend = (url) => reply(url, text);
      const result = await s.send();
      expect(result.data.reviews.map((r) => r.ok)).toEqual([false, false]);
      expect(result.code).toBe(1);
      expect(result.data.attempts).toBe(2);
      expect(existsSync(s.out)).toBe(false);
    });
  }
});

test("ambiguous outcomes are never retried and safe transient statuses allow one retry", async () => {
  for (const status of [408, 409, 500, 502, 504, "timeout", "redirect", 429, 503, 529]) {
    await scenario(async (s) => {
      await s.plan("--models", "o-1");
      s.onSend = () => {
        if (status === "timeout") throw new DOMException("timed out", "TimeoutError");
        if (status === "redirect") throw new TypeError("fetch failed", { cause: new Error("unexpected redirect") });
        return Response.json({}, { status });
      };
      const result = await s.send();
      const retry = [429, 503, 529].includes(status);
      expect(s.calls.length).toBe(retry ? 2 : 1);
      expect(result.code).toBe(1);
      expect(result.data.reviews[0].attempts).toBe(s.calls.length);
      if (!retry && status !== "redirect") expect(result.data.reviews[0].side_effects).toBe("unknown");
      if (status === "redirect") expect(result.data.code).toBe("E_REDIRECT");
    });
  }
});

test("aborted fetch or JSON work never saves a review", async () => {
  for (const stage of ["fetch", "json"]) {
    await scenario(async (s) => {
      await s.plan("--models", "o-1");
      const control = new AbortController();
      s.opts.signal = control.signal;
      s.onSend = (url) => {
        if (stage === "fetch") {
          control.abort();
          return reply(url);
        }
        return { status: 200, ok: true, json: async () => { control.abort(); return reply(url).json(); } };
      };
      const result = await s.send();
      expect(s.calls).toHaveLength(1);
      expect(result.code).toBe(1);
      expect(result.data.reviews[0]).toMatchObject({ ok: false, attempts: 1, side_effects: "unknown" });
      expect(existsSync(s.out)).toBe(false);
    });
  }
});

test("a run aborted before its first call sends nothing and says so", async () => {
  let calls = 0;
  const result = await runReview("draft", { ...base, signal: AbortSignal.abort(), fetchImpl: async (url) => { calls++; return reply(url); } });
  expect(calls).toBe(0);
  expect(result).toMatchObject({ ok: false, attempts: 0 });
  expect(result.reviews.map((r) => r.side_effects)).toEqual(["none", "none"]);
});

test("the model roster cannot redirect an already prepared second request", () => scenario(async (s) => {
  s.opts.roster = structuredClone(ROSTER);
  const plan = await s.plan();
  s.onSend = (url) => {
    s.opts.roster.models["a-1"].provider = "google";
    return reply(url);
  };
  expect((await s.send()).code).toBe(0);
  expect(s.calls.map((c) => c.url)).toEqual(plan.reviewers.map((r) => r.endpoint_url));
}));

test("a directory link with trailing separators is refused before chmod, writing or sending", () => scenario(async (s) => {
  await s.plan();
  const target = join(s.root, "empty");
  mkdirSync(target);
  chmodSync(target, 0o755);
  symlinkSync(target, s.out);
  for (const suffix of ["/", "///", "/.", ""]) {
    const result = await s.cli(s.file, "--out", s.out + suffix);
    expect(result.stderr).toContain("E_OUT_SYMLINK_OR_LOCKED");
    expect(s.calls).toHaveLength(0);
    expect(statSync(target).mode & 0o777).toBe(0o755);
    expect(readdirSync(target)).toEqual([]);
  }
}));

test("a linked ancestor is refused even before creating missing descendants", () => scenario(async (s) => {
  await s.plan();
  const target = join(s.root, "empty");
  mkdirSync(target);
  symlinkSync(target, s.out);
  for (const suffix of ["/new/review/", "/../other"]) {
    const result = await s.cli(s.file, "--out", s.out + suffix);
    expect(result.code).toBe(2);
    expect(s.calls).toHaveLength(0);
    expect(readdirSync(target)).toEqual([]);
    expect(existsSync(join(s.root, "other"))).toBe(false);
  }
}));

test("a fresh nested output with a trailing slash still saves the review", () => scenario(async (s) => {
  await s.plan();
  const out = join(s.out, "fresh");
  expect((await s.cli(s.file, "--out", out + "/")).code).toBe(0);
  expect(s.calls).toHaveLength(2);
  expect(statSync(out).mode & 0o777).toBe(0o700);
  expect(readdirSync(out).sort()).toEqual(["1-o-1.md", "2-a-1.md", "summary.json"]);
}));

test("symlinked output and a lost lock both fail without overwriting the other writer", async () => {
  for (const target of ["symlink", "lock"]) {
    await scenario(async (s) => {
      await s.plan();
      const lock = join(s.out, ".review-run.lock");
      const sentinel = join(s.root, "prior-lock");
      writeFileSync(sentinel, "belongs to another run");
      if (target === "symlink") symlinkSync(s.root, s.out);
      else s.onSend = (url, n) => {
        if (n === 1) {
          unlinkSync(lock);
          linkSync(sentinel, lock);
        }
        return reply(url);
      };
      const result = await s.send();
      expect(result.code).toBe(target === "symlink" ? 2 : 1);
      expect(s.calls.length).toBe(target === "symlink" ? 0 : 2);
      if (target === "lock") expect(s.read(lock)).toBe("belongs to another run");
      expect(existsSync(join(s.out, "summary.json"))).toBe(false);
    });
  }
});

describe("essay-review", () => {
  test("picks two reviewers from different providers that have keys", () => {
    expect(pickReviewers(models, ENV).map((m) => m.id)).toEqual(["o-1", "a-1"]);
    expect(pickReviewers(models, { GEMINI_API_KEY: "z", OPENAI_API_KEY: "x" }).map((m) => m.id)).toEqual(["o-1", "g-1"]);
    expect(pickReviewers(models, {})).toEqual([]);
  });

  test("prompt carries the essay, venue and the five sections", () => {
    const p = reviewPrompt("My draft.", "a general audience");
    expect(p).toContain("for a general audience");
    for (const s of ["FACTUAL ERRORS", "WEAK ARGUMENTS", "QUOTE RISKS", "MISSING CONTEXT", "PROSE"]) expect(p).toContain(s);
    expect(p.endsWith("ESSAY:\nMy draft.")).toBe(true);
  });

  test("runs both reviewers and records a refusal separately", async () => {
    const ask = async (id) => (id === "o-1" ? { ok: true, model: id, text: "1. FACTUAL ERRORS: none" } : { ok: false, refused: true, model: id, reason: "declined" });
    const r = await runReview("draft", { env: ENV, roster: ROSTER, ask });
    expect(r.ok).toBe(true);
    expect(r.single_model).toBe(true);
    expect(r.reviews[1]).toMatchObject({ model: "a-1", ok: false, refused: true, error: "declined" });
  });

  test("no keys means no review", async () => {
    const r = await runReview("draft", { env: {}, roster: ROSTER, ask: async () => ({ ok: true, text: "x" }) });
    expect(r.ok).toBe(false);
    expect(r.error).toContain("no panel model has an API key set");
  });

  test("a thrown provider error is recorded, not fatal", async () => {
    const ask = async (id) => { if (id === "a-1") throw new Error("boom"); return { ok: true, text: "ok" }; };
    const r = await runReview("draft", { env: ENV, roster: ROSTER, ask });
    expect(r.reviews.map((x) => x.ok)).toEqual([true, false]);
    expect(r.reviews[1].error).toBe("boom");
  });

  test("output file names never come straight from a model id", () => {
    expect(reviewFile(0, "../../etc/x")).not.toContain("/");
    expect(reviewFile(0, "../../etc/x").startsWith("1-")).toBe(true);
    expect(reviewFile(1, "gpt-6.2-sol")).toBe("2-gpt-6.2-sol.md");
  });

  test("explicit models run only when named, and must be in the roster", async () => {
    const seen = [];
    const ask = async (id) => { seen.push(id); return { ok: true, text: "ok" }; };
    const r = await runReview("draft", { env: ENV, roster: ROSTER, ask, models: ["g-1"] });
    expect(r.ok).toBe(true);
    expect(seen).toEqual(["g-1"]);
    expect((await runReview("draft", { env: ENV, roster: ROSTER, ask, models: ["nope"] })).error).toBe("not in the model roster: nope");
    expect((await runReview("draft", { env: ENV, roster: ROSTER, ask, models: ["a-1", "o-1", "g-1"] })).error).toContain("at most two models");
  });
});

describe("essay-review: cross-lab enforcement, planning and CLI safety", () => {
  test("rejects duplicate or same-lab explicit --models pairs and preserves served model", async () => {
    const { planReview, parseCliArgs } = await import("../../../skills/essay-review/scripts/review.mjs");
    expect(planReview("draft", { env: ENV, roster: ROSTER, models: ["o-1", "o-1"] }).error).toContain("duplicate model id");
    expect(planReview("draft", { env: ENV, roster: ROSTER, models: ["o-1", "o-2"] }).error).toContain("different labs");
    expect(planReview("x".repeat(300000), { env: ENV, roster: ROSTER }).error).toContain("character cap");
    const plan = planReview("draft", { env: ENV, roster: ROSTER });
    expect(plan.ok).toBe(true);
    expect(plan.reviewers.map((r) => r.provider)).toEqual(["openai", "anthropic"]);
    const r = await runReview("draft", { env: ENV, roster: ROSTER, ask: async (id) => ({ ok: true, served: id + "-v1", text: "ok" }) });
    expect(r.reviews.map((x) => x.served)).toEqual(["o-1-v1", "a-1-v1"]);
    expect(parseCliArgs(["--out", "dir", "draft.md", "--plan"]).opts).toMatchObject({ file: "draft.md", out: "dir", plan: true });
    expect(parseCliArgs(["--models"]).error).toContain("requires a value");
  });
});

describe("essay-review: loop-2 hardening (empty draft, two-lab default, --out preflight)", () => {
  test("rejects empty drafts, requires two labs on default auto-pick, and validates --out preflight", async () => {
    const { planReview, prepareOutDir } = await import("../../../skills/essay-review/scripts/review.mjs");
    const { join } = await import("node:path");
    expect(planReview("   \n\t ", { env: ENV, roster: ROSTER }).error).toContain("empty");
    expect(planReview("draft", { env: { OPENAI_API_KEY: "x" }, roster: ROSTER }).error).toContain("only one lab");
    expect(planReview("draft", { env: { OPENAI_API_KEY: "x" }, roster: ROSTER, models: ["o-1"] }).ok).toBe(true);
    const dir = fixtureDir("er-out-");
    const regularFile = join(dir, "not-a-dir");
    writeFileSync(regularFile, "x");
    expect(prepareOutDir(regularFile)).toMatchObject({ ok: false, code: 2 });
    const fresh = join(dir, "fresh-out");
    expect(prepareOutDir(fresh)).toMatchObject({ ok: true, created: true });
    expect(prepareOutDir(fresh)).toMatchObject({ ok: false, code: 2 });
  });

  test("loop-3 hardening: empty --models fails closed, and diagnostics still hide credential-bearing URLs", async () => {
    const { parseCliArgs, planReview, findCredentialUrls } = await import("../../../skills/essay-review/scripts/review.mjs");
    expect(parseCliArgs(["draft.md", "--models", ""]).error).toContain("non-empty");
    expect(parseCliArgs(["draft.md", "--models", " , "]).error).toContain("non-empty");
    expect(planReview("draft", { env: ENV, roster: ROSTER, models: [] }).ok).toBe(false);
    expect(findCredentialUrls("See https://example.org/doc?assessment=4")).toEqual([]);
    for (const url of ["https://example.org/doc?api_key=sample123", "https://example.org/doc?a=1&amp;access_token=sample99", "https://[2001:db8::1]:8443/doc?access_token=sample99"]) {
      expect(findCredentialUrls("See " + url)).toHaveLength(1);
      expect(planReview("See " + url, base).ok).toBe(true);
      const failed = await runReview("draft", { ...base, ask: async () => ({ ok: false, error: "failed at " + url }) });
      expect(JSON.stringify(failed)).not.toContain(url);
    }
  });
});

describe("essay-review: complete vs interrupted review evidence (offline)", () => {
  test("distinguishes complete two-lab reviews from mid-stream truncated and all-failed runs via askModel", async () => {
    const { askModel } = await import("../../../lib/models.mjs");

    const okFetch = (id) => async () =>
      new Response(
        JSON.stringify(
          id === "o-1"
            ? { model: "o-1-v1", status: "completed", output: [{ type: "message", status: "completed", content: [{ type: "output_text", text: "1. FACTUAL ERRORS: none" }] }] }
            : { model: "a-1-v1", stop_reason: "end_turn", content: [{ type: "text", text: "1. FACTUAL ERRORS: none" }] },
        ),
        { status: 200, headers: { "content-type": "application/json" } },
      );

    const complete = await runReview("Fictional complete draft.", {
      env: ENV,
      roster: ROSTER,
      ask: (id, prompt, opts) => askModel(id, prompt, { ...opts, fetchImpl: okFetch(id), retries: 0 }),
    });
    expect(complete.ok).toBe(true);
    expect(complete.single_model).toBe(false);
    expect(complete.reviews.map((r) => r.ok)).toEqual([true, true]);
    expect(complete.reviews.map((r) => r.refused)).toEqual([false, false]);
    expect(complete.reviews.map((r) => r.served)).toEqual(["o-1-v1", "a-1-v1"]);

    const partialTrunc = await runReview("Fictional draft with truncated second reviewer.", {
      env: ENV,
      roster: ROSTER,
      ask: (id, prompt, opts) => {
        const fetchImpl =
          id === "o-1"
            ? okFetch(id)
            : async () =>
                new Response(
                  JSON.stringify({
                    model: "a-1-v1",
                    stop_reason: "max_tokens",
                    content: [{ type: "text", text: "1. FACTUAL ERRORS: cut off mid-sent" }],
                  }),
                  { status: 200, headers: { "content-type": "application/json" } },
                );
        return askModel(id, prompt, { ...opts, fetchImpl, retries: 0 });
      },
    });
    expect(partialTrunc.ok).toBe(true);
    expect(partialTrunc.single_model).toBe(true);
    expect(partialTrunc.reviews[0]).toMatchObject({ model: "o-1", ok: true, refused: false });
    expect(partialTrunc.reviews[1]).toMatchObject({ model: "a-1", ok: false, refused: false });
    expect(partialTrunc.reviews[1].error).toContain("token limit");

    const allInterrupted = await runReview("Fictional draft where both providers fail.", {
      env: ENV,
      roster: ROSTER,
      ask: (id, prompt, opts) => {
        const fetchImpl =
          id === "o-1"
            ? async () =>
                new Response(
                  JSON.stringify({
                    model: "o-1-v1",
                    incomplete_details: { reason: "max_output_tokens" },
                    output: [{ content: [{ type: "output_text", text: "partial" }] }],
                  }),
                  { status: 200, headers: { "content-type": "application/json" } },
                )
            : async () => {
                throw new Error("socket reset");
              };
        return askModel(id, prompt, { ...opts, fetchImpl, retries: 0 });
      },
    });
    expect(allInterrupted.ok).toBe(false);
    expect(allInterrupted.single_model).toBe(false);
    expect(allInterrupted.reviews.map((r) => r.ok)).toEqual([false, false]);
  });

  test("prepareOutDir refuses interrupted run directories with stale lockfile or partial review file and preserves contents", async () => {
    const { prepareOutDir } = await import("../../../skills/essay-review/scripts/review.mjs");
    const { join } = await import("node:path");

    const root = fixtureDir("er-interrupted-");
    try {
      const lockOnlyDir = join(root, "lock-only");
      mkdirSync(lockOnlyDir, { mode: 0o700 });
      writeFileSync(join(lockOnlyDir, ".review-run.lock"), "", { mode: 0o600 });
      expect(prepareOutDir(lockOnlyDir)).toMatchObject({ ok: false, code: 2 });
      expect(existsSync(join(lockOnlyDir, ".review-run.lock"))).toBe(true);

      const partialDir = join(root, "partial-without-summary");
      mkdirSync(partialDir, { mode: 0o700 });
      const partialBody = "1. FACTUAL ERRORS: partial saved before crash\n";
      writeFileSync(join(partialDir, "1-o-1.md"), partialBody, { mode: 0o600 });
      expect(prepareOutDir(partialDir)).toMatchObject({ ok: false, code: 2 });
      expect(readFileSync(join(partialDir, "1-o-1.md"), "utf8")).toBe(partialBody);

      const cleanDir = join(root, "fresh-run");
      expect(prepareOutDir(cleanDir)).toMatchObject({ ok: true, created: true });
      expect(existsSync(join(cleanDir, ".review-run.lock"))).toBe(true);
      expect(prepareOutDir(cleanDir)).toMatchObject({ ok: false, code: 2 });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("essay-review: metadata sanitizer isolation and linear-time redaction", () => {
  test("draft echoes do not break bundled model selection, default --out, or numbered lists", async () => {
    const { planReview, runReview } = await import("../../../skills/essay-review/scripts/review.mjs");
    for (const draft of [
      "Public thesis with [PRIVATE]5[/PRIVATE] redacted.",
      "Public thesis with [PRIVATE]3[/PRIVATE] and [PRIVATE]6.3[/PRIVATE] redacted.",
      "Public thesis with [PRIVATE]opus[/PRIVATE] redacted.",
      "Public thesis with [PRIVATE 3]hidden detail[/PRIVATE] redacted.",
    ]) {
      const plan = planReview(draft, { env: ENV });
      expect(plan.ok).toBe(true);
      expect(plan.reviewers.map((r) => r.id)).toEqual(["claude-opus-5-5", "gpt-6.3-astra"]);
      expect(plan.reviewers.map((r) => r.label)).toEqual(["Claude Opus 5.5", "GPT-6.3 Astra"]);
    }

    const numberedDraft = "1. First argument.\n2. Second argument.\n[PRIVATE 1]hidden item[/PRIVATE]\n[PRIVATE Project-Alpha]secret scope[/PRIVATE]\nPublic repeat of Project-Alpha.";
    const numberedPlan = planReview(numberedDraft, { env: ENV, roster: ROSTER, printRedacted: true });
    expect(numberedPlan.ok).toBe(true);
    expect(numberedPlan.redacted_preview).toContain("1. First argument.");
    expect(numberedPlan.redacted_preview).toContain("2. Second argument.");
    expect(numberedPlan.redacted_preview).not.toContain("Project-Alpha");
    const numberedRun = await runReview(numberedDraft, {
      env: ENV,
      roster: ROSTER,
      ask: async (id) => ({ ok: true, served: id, text: "1. FACTUAL ERRORS: none\n2. WEAK ARGUMENTS: Project-Alpha detail." }),
    });
    expect(numberedRun.ok).toBe(true);
    expect(numberedRun.reviews[0].served).toBe("o-1");
    expect(numberedRun.reviews[0].text).toContain("1. FACTUAL ERRORS: none");
    expect(numberedRun.reviews[0].text).not.toContain("Project-Alpha");

    const cliDraft = "Public essay redacting [PRIVATE]review[/PRIVATE] and [PRIVATE]writer[/PRIVATE].";
    await scenario(async (s) => {
      s.onSend = (url) => reply(url, "1. FACTUAL ERRORS: clean prose.");
      const prevCwd = process.cwd();
      process.chdir(s.root);
      try {
        const badOut = await s.cli(s.file, "--out", ENV.OPENAI_API_KEY);
        expect(badOut.code).toBe(2);
        expect(badOut.stderr).toContain("E_OUT_SYMLINK_OR_LOCKED");
        const shipped = await s.cli(s.file);
        expect(shipped.code).toBe(0);
        expect(shipped.data.ok).toBe(true);
        expect(existsSync(join(s.root, "review", "summary.json"))).toBe(true);
      } finally {
        process.chdir(prevCwd);
      }
    }, cliDraft);

    const exactServed = await runReview("Public draft [PRIVATE]5[/PRIVATE].", {
      env: ENV,
      ask: async (id) => ({ ok: true, served: id, text: "1. FACTUAL ERRORS: clear prose." }),
    });
    expect(exactServed.ok).toBe(true);
    expect(exactServed.reviews.map((r) => r.served)).toEqual(["claude-opus-5-5", "gpt-6.3-astra"]);
  });

  test("redaction and reply scanning stay linear on large drafts, unclosed comments, and pathological blockquotes", async () => {
    const { planReview, prepareReview } = await import("../../../skills/essay-review/scripts/review.mjs");
    const t0 = performance.now();

    const large = "Public prose paragraph. ".repeat(8000) + "[PRIVATE]secret-token[/PRIVATE]";
    const plan = planReview(large, { env: ENV, roster: ROSTER });
    expect(plan.ok).toBe(true);

    const comments = "<!--".repeat(50000);
    const commentPlan = planReview(comments, { env: ENV, roster: ROSTER });
    expect(commentPlan.ok).toBe(false);
    expect(commentPlan.code).toBe("E_DRAFT_EMPTY_AFTER_REDACTION");

    const prepared = prepareReview("Public draft citing \\[PRIVATE] literal.", { env: ENV, roster: ROSTER });
    expect(prepared.ok).toBe(true);
    const spaceQuote = prepared.reply(">" + " ".repeat(50000) + "\nValid critique line.");
    expect(spaceQuote.usable).toBe(true);
    const repeatTerminal = prepared.reply("Valid critique. " + "quote: [private] ".repeat(5000) + "end.");
    expect(repeatTerminal.usable).toBe(false);

    expect(performance.now() - t0).toBeLessThan(2000);
  });

  test("checkedOutput canonicalizes macOS root-owned /tmp and /var ancestor symlinks while still rejecting all other symlinks", async () => {
    const { checkedOutput } = await import("../../../skills/essay-review/scripts/review.mjs");
    const dir = (uid = 0) => ({ isDirectory: () => true, isSymbolicLink: () => false, uid });
    const link = (uid = 0) => ({ isDirectory: () => false, isSymbolicLink: () => true, uid });
    const darwinFs = (overrides = {}, realpaths = {}) => {
      const entries = new Map([
        ["/tmp", link(0)],
        ["/var", link(0)],
        ["/private", dir(0)],
        ["/private/tmp", dir(0)],
        ["/private/var", dir(0)],
        ["/private/var/folders", dir(0)],
        ["/private/var/folders/ab", dir(501)],
        ["/private/var/folders/ab/T", dir(501)],
        ...Object.entries(overrides),
      ]);
      const targets = new Map([
        ["/tmp", "/private/tmp"],
        ["/var", "/private/var"],
        ...Object.entries(realpaths),
      ]);
      return {
        platform: "darwin",
        lstat: (p) => entries.get(p),
        realpath: (p) => {
          const target = targets.get(p);
          if (!target) throw new Error(`unexpected realpath ${p}`);
          return target;
        },
      };
    };

    expect(checkedOutput("/tmp/essay-out", darwinFs())).toBe("/private/tmp/essay-out");
    expect(checkedOutput("/./tmp/nested/essay-out", darwinFs())).toBe("/private/tmp/nested/essay-out");
    expect(checkedOutput("/var/folders/ab/T/essay-out", darwinFs())).toBe("/private/var/folders/ab/T/essay-out");
    expect(checkedOutput("/private/tmp/essay-out", darwinFs())).toBe("/private/tmp/essay-out");

    for (const bare of ["/tmp", "/tmp/", "/tmp/.", "/var", "/tmp/..", "/var/../tmp/essay-out"]) {
      expect(() => checkedOutput(bare, darwinFs())).toThrow("not a directory");
    }

    expect(() => checkedOutput("/tmp/evil-link/out", darwinFs({ "/private/tmp/evil-link": link(501) }))).toThrow("not a directory");
    expect(() => checkedOutput("/tmp/evil-leaf", darwinFs({ "/private/tmp/evil-leaf": link(501) }))).toThrow("not a directory");
    expect(() => checkedOutput("/var/folders/ab/T/evil-leaf", darwinFs({ "/private/var/folders/ab/T/evil-leaf": link(501) }))).toThrow("not a directory");

    expect(() => checkedOutput("/tmp/essay-out", darwinFs({ "/tmp": link(501) }))).toThrow("not a directory");
    expect(() => checkedOutput("/tmp/essay-out", darwinFs({}, { "/tmp": "/opt/elsewhere/tmp" }))).toThrow("not a directory");
    expect(() => checkedOutput("/tmp/essay-out", darwinFs({ "/private": link(0) }))).toThrow("not a directory");
    expect(() => checkedOutput("/tmp/essay-out", darwinFs({ "/private": dir(501) }))).toThrow("not a directory");
    expect(() => checkedOutput("/tmp/essay-out", darwinFs({ "/private/tmp": link(0) }))).toThrow("not a directory");
    expect(() => checkedOutput("/tmp/essay-out", darwinFs({ "/private/tmp": dir(501) }))).toThrow("not a directory");

    const linuxFs = { ...darwinFs(), platform: "linux" };
    expect(() => checkedOutput("/tmp/essay-out", linuxFs)).toThrow("not a directory");
    expect(() => checkedOutput("/var/folders/ab/T/essay-out", linuxFs)).toThrow("not a directory");
    expect(() => checkedOutput("tmp/essay-out", darwinFs({ tmp: link(0) }))).toThrow("not a directory");
  });
});
