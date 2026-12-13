import { isDeepStrictEqual } from "node:util";
import {
  parseBoundedFrontmatter, renderAtomMarkdown, validateAtomRecord, verifyQuoteInChunk,
} from "../../lib/books/verify.mjs";
import {
  findSecretIssues, frontmatter, section, SECTIONS,
} from "../../skills/content-atom-extractor/scripts/validate-atoms.mjs";
import { requireValid, sha } from "./contract.mjs";
import { checkSpans } from "./stage.mjs";

function privateOnly(fields) {
  requireValid(fields?.visibility === "private" && fields.sensitivity === "private", "private labels required");
}

export function checkProjection(format, view, source) {
  privateOnly(view);
  requireValid(view.format === format, "wrong format");
  requireValid(view.primary.revision_sha256 === sha(source), "stale source");
  checkSpans(source, [{ ...view.primary, relation: "primary" }]);
  if (format === "book") {
    requireValid(view.chapter.trim() && view.page_range.first <= view.page_range.last, "invalid locator");
  } else {
    requireValid(format === "social" && view.summary.trim() && view.draft_angles.length === 0, "invalid summary or drafts");
  }
}

function matchRecord(fields, view, mode) {
  privateOnly(fields);
  requireValid(fields.type === "atom" && fields.title === view.title && fields.atom_type === view.idea_type,
    "atom identity differs");
  requireValid(validateAtomRecord(fields, { mode, format: mode === "book" ? "pdf" : null }).valid, "invalid atom");
  requireValid(Number.isInteger(view.score) && view.score >= 0 && view.score <= 100 &&
    String(view.score) === String(fields.score), "missing or changed score");
}

export function bookText(atom) {
  privateOnly(atom);
  requireValid(Number.isInteger(atom.score), "missing score");
  return renderAtomMarkdown(atom).replace(/^---\n/, `---\nscore: ${atom.score}\n`);
}

export function checkBook(markdown, view, source) {
  checkProjection("book", view, source);
  const { ok, frontmatter: fields } = parseBoundedFrontmatter(markdown);
  requireValid(ok, "bad book header");
  matchRecord({ ...fields, body: view.claim }, view, "book");
  requireValid(!/^## Draft Angles\b/im.test(markdown), "private draft");
  const { quote, revision_sha256, start_byte, end_byte } = view.primary;
  const match = verifyQuoteInChunk(quote, source);
  requireValid(match.verified, match.reason);
  const bytes = Buffer.from(source);
  const units = [start_byte, end_byte].map(n => bytes.subarray(0, n).toString().length);
  requireValid(fields.book_quote === quote && match.verbatim_quote === quote &&
    fields.original_source_sha256 === revision_sha256 && fields.book_chunk_sha256 === revision_sha256 &&
    isDeepStrictEqual(fields.book_quote_offset, units) && isDeepStrictEqual(fields.source_offset, units) &&
    isDeepStrictEqual(match.source_offset, units), "book trace mismatch");
  requireValid(fields.chapter === view.chapter &&
    isDeepStrictEqual(fields.page_range, [view.page_range.first, view.page_range.last]), "wrong book locator");
  requireValid(markdown === bookText({ ...fields, body: view.claim }), "unexpected book content");
}

export function checkSocial(markdown, view, source) {
  checkProjection("social", view, source);
  markdown = markdown.replace(/\r\n?/g, "\n");
  const fields = frontmatter(markdown);
  const body = section(markdown, "The Atom");
  matchRecord({ ...fields, body }, view, "social");
  const keys = markdown.split("\n---\n")[0].split("\n").slice(1).map(line => line.split(":")[0]);
  const allowed = ["title", "type", "atom_type", "subtype", "source_type", "source_slug", "lesson", "score",
    "sensitivity", "visibility"];
  requireValid(keys.length === new Set(keys).size && keys.every(key => allowed.includes(key)), "unexpected card field");
  requireValid(fields.source_slug?.trim() && fields.lesson === view.summary &&
    ["book", "article", "meeting"].includes(fields.source_type), "invalid source or lesson");
  requireValid(!fields.subtype || ["manual", "extraction", "lore"].includes(fields.subtype), "invalid subtype");
  requireValid(!findSecretIssues(markdown).length, "unsafe content");
  const headings = [...markdown.matchAll(/^## (.+)$/gm)].map(m => m[1]);
  const expected = SECTIONS.filter(name => name !== "Draft Angles");
  requireValid(isDeepStrictEqual(headings, expected) && expected.every(name => section(markdown, name)),
    "missing or unexpected card section");
  requireValid(!/\*\*(?:Post|Thread opener|Essay hook|Video cold open)(?:\*\*:|:\*\*)/i.test(markdown),
    "private draft");
  requireValid(body === view.claim && body.length >= 140, "short or changed card");
  requireValid(section(markdown, "Source Quote") === `> ${view.primary.quote}`, "changed quotation");
}
