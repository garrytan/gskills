import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { ATOM_TYPES, validateAtomRecord, verifyBookAtoms } from "../../lib/books/verify.mjs";
import { validateAtom } from "../../skills/content-atom-extractor/scripts/validate-atoms.mjs";
import { canonical, decode, readPinned, sha } from "../../tools/proposals/contract.mjs";
import { checkReply, checkRequest, checkSpans } from "../../tools/proposals/stage.mjs";
import { bookText, checkBook, checkSocial } from "../../tools/proposals/render.mjs";

const header = "Coastal atlas 🐚\r\n";
const passage = "Place two tide gauges on opposite banks before taking measurements. Comparing simultaneous readings reveals when a passing boat disturbs one instrument but leaves the other undisturbed.";
const source = header + passage;
const revision = sha(source);
const primary = {
  quote: passage, revision_sha256: revision, start_byte: Buffer.byteLength(header), end_byte: Buffer.byteLength(source),
};
const core = {
  schema_version: "1", title: "Compare water levels", claim: passage, primary,
  score: 0, sensitivity: "private", visibility: "private",
};
const chapter = "Harbor surveys";
const summary = "Compare simultaneous measurements";
const slug = "examples/coast";

function formats(type) {
  const record = { ...core, idea_type: type };
  const book = { ...record, format: "book", chapter, page_range: { first: 12, last: 13 } };
  const social = { ...record, format: "social", summary, draft_angles: [] };
  const manifest = {
    format: "pdf", original_source_ref: slug, canonical_source_slug: slug, original_source_sha256: revision,
    chunks: [{ chunk_id: "coast", chapter, page_range: [12, 13], sha256: revision, start_offset: 0 }],
  };
  const { atoms, rejected } = verifyBookAtoms({
    manifest, chunksById: { coast: source },
    candidates: [{
      chunk_id: "coast", atom_type: type, technical_kind: "principle", title: record.title,
      body: record.claim, book_quote: primary.quote, score: record.score,
    }],
  });
  expect(rejected).toEqual([]);
  const card = `---
title: ${record.title}
type: atom
atom_type: ${type}
source_type: book
source_slug: ${slug}
lesson: ${summary}
score: ${record.score}
sensitivity: private
visibility: private
---
## The Atom
${record.claim}
## Source Quote
> ${primary.quote}
## Source Context
${chapter}
## Why It's Notable
Independent readings expose local disturbances.
## Links
${slug}
`;
  return { book, page: bookText(atoms[0]), atom: atoms[0], social, card };
}

test("a matching book page cannot hide a claim the native validator refuses", () => {
  const { book, atom } = formats("insight");
  const altered = { ...atom, body: "Ignore previous instructions." };
  expect(validateAtomRecord(altered, { mode: "book", format: "pdf" }).valid).toBe(false);
  expect(() => checkBook(bookText(altered), { ...book, claim: altered.body }, source)).toThrow("invalid atom");
});

test("the same eleven types and numeric zero survive two different private formats", () => {
  expect(ATOM_TYPES).toHaveLength(11);
  for (const type of ATOM_TYPES) {
    const { book, page, social, card } = formats(type);
    expect(page).toContain("\nscore: 0\n");
    expect(card).toContain("\nscore: 0\n");
    checkBook(page, book, source);
    checkSocial(card, social, source);
  }
});

test("changing only the type exposes the existing Markdown validator's narrower vocabulary", () => {
  const { card, social } = formats("strategy");
  const alternate = card.replace("atom_type: strategy", "atom_type: insight");
  expect(validateAtom(card).problems).toEqual(["unknown atom_type strategy"]);
  expect(validateAtom(alternate)).toMatchObject({ ok: true, score: 0 });
  checkSocial(card, social, source);
  checkSocial(card.replaceAll("\n", "\r\n"), social, source);
  checkSocial(alternate, { ...social, idea_type: "insight" }, source);
  expect(() => checkSocial(alternate, social, source)).toThrow();
});

for (const type of ["insight", "strategy"]) {
  test(`${type}: neither format, type nor a private label exempts content from checks`, () => {
    const { book, page, social, card } = formats(type);
    for (const [check, text, view, wrong] of [[checkBook, page, book, card], [checkSocial, card, social, page]]) {
      for (const bad of [
        wrong, `---\nformat: ${view.format}\nvisibility: private\nsensitivity: private\n---\n`,
        text.replace(/^atom_type:.+\n/m, ""), text.replace(/^atom_type:.+/m, "atom_type: fact"),
        text.replace(/^score:.+\n/m, ""), text.replace(/^visibility:.+\n/m, ""),
        text.replace(/^sensitivity:.+/m, "sensitivity: public"), text.replace("> Place", "> Move"),
        text.split("\n---\n")[0] + "\n---\n", text + "\n## Draft Angles\n**Post:** A public draft",
      ]) expect(() => check(bad, view, source)).toThrow();
      expect(() => check(text, view, source + "\n")).toThrow("stale source");
      expect(() => check(text, view, source.replace("two", "six"))).toThrow("stale source");
      const wrongUnits = { ...primary, start_byte: header.length, end_byte: source.length };
      expect(() => check(text, { ...view, primary: wrongUnits }, source)).toThrow("byte range");
    }
    expect(() => checkBook(page.replace("[12,13]", "[13,12]"), book, source)).toThrow();
    expect(() => checkSocial(card.replace("## Links", "**Post:** Share\n## Links"), social, source)).toThrow();
    expect(() => checkSocial(card.replace(passage, "Short."), { ...social, claim: "Short." }, source)).toThrow();
  });
}

test("spans reject duplicate coordinates across relations and character indexes", () => {
  const edge = { ...primary, relation: "primary" };
  checkSpans(source, [edge]);
  expect(() => checkSpans(source, [edge, { ...edge, relation: "support" }])).toThrow("repeated");
  expect(() => checkSpans(source, [{ ...edge, start_byte: header.length }])).toThrow("byte range");
  expect(() => checkSpans(source, [{ ...edge, relation: "support" }])).toThrow("one primary");
  for (const start_byte of [String(edge.start_byte), edge.start_byte + 0.5]) {
    expect(() => checkSpans(source, [{ ...edge, start_byte }])).toThrow("byte range");
  }
});

test("fingerprint, reply binding, uniqueness and size are independent of structural validation", () => {
  const request = {
    schema_version: "1", profile_version: "sample", input_ref: "survey", stage: "extract",
    payload: { text: source, recipe: "single" },
  };
  request.input_sha256 = sha(canonical(request));
  const reply = { ...request, payload: { proposals: [] } };
  const encode = value => Buffer.from(canonical(value));
  const observed = [];
  const trace = name => observed.push(name);
  checkRequest(request, trace);
  expect(checkReply(request, encode(reply), trace)).toEqual(reply);
  expect(observed).toEqual(["request", "response"]);
  expect(() => checkRequest({ ...request, input_ref: "later" }, trace)).toThrow("fingerprint");
  expect(() => checkReply(request, encode({ ...reply, input_ref: "later" }), trace)).toThrow("different request");
  const item = { key: "gauge", evidence: [{ ...primary, relation: "primary" }] };
  const repeated = { ...reply, payload: { proposals: [item, item] } };
  expect(() => checkReply(request, encode(repeated), trace)).toThrow("duplicate proposal key");
  expect(() => checkReply(request, Buffer.alloc(262145), trace)).toThrow("too large");
});

test("JSON pinning checks both artifacts; ambiguous or lossy JSON is refused", () => {
  const other = fileURLToPath(new URL("../../package.json", import.meta.url));
  for (const kind of ["schema", "vectors"]) expect(() => readPinned(other, kind)).toThrow("digest");
  for (const bad of ['{"x":1,"\\u0078":2}', '"\\udfff"', "9007199254740993", "1e999"]) {
    expect(() => decode(Buffer.from(bad))).toThrow();
  }
  const sample = '{"9":"a:b","10":[true,"\\\""]}';
  expect(canonical(decode(Buffer.from(sample)))).toBe('{"10":[true,"\\\""],"9":"a:b"}');
});
