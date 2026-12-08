import { createHash } from "node:crypto";

export const SLUG_WORD_CHARS = "\\p{Ll}\\p{Lm}\\p{Lo}\\p{M}\\p{N}";
export const SLUG_VARIATION_SELECTORS_RE = /[\uFE00-\uFE0F\u{E0100}-\u{E01EF}]/gu;
const SLUGIFY_KEEP_RE = new RegExp(`[^${SLUG_WORD_CHARS}.\\s_\\-]`, "gu");

function foldSegmentHyphens(segment) {
  return segment.replace(/-+/g, "-").replace(/^-|-$/g, "");
}

export function slugifySegment(segment) {
  return foldSegmentHyphens(
    String(segment ?? "")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[\u0591-\u05c7]/g, "")
      .normalize("NFC")
      .replace(SLUG_VARIATION_SELECTORS_RE, "")
      .toLowerCase()
      .replace(SLUGIFY_KEEP_RE, "")
      .replace(/[\s]+/g, "-"),
  );
}

export function atomSlugStem(title) {
  return slugifySegment(title).replace(/^[.-]+/, "").slice(0, 60).replace(/-+$/g, "") || "untitled";
}

export function sourceDate(ref, undatedDate = "undated") {
  const s = String(ref ?? "");
  const base = s.split("/").pop() ?? s;
  const m = base.match(/(\d{4}-\d{2}-\d{2})/) ?? s.match(/(\d{4}-\d{2}-\d{2})/);
  return m ? m[1] : undatedDate;
}

export function canonicalBookSourceSlug(shelf, bookSlug) {
  const cleanShelf = slugifySegment(shelf).replace(/^[.-]+/, "") || "inbox";
  const cleanBook = slugifySegment(bookSlug).replace(/^[.-]+/, "") || "untitled";
  return `media/books/${cleanShelf}/${cleanBook}`;
}

export function atomSlug(title, srcRef, sourcePageSlug, undatedDate = "undated") {
  const rawTitle = String(title ?? "");
  const hash = sourcePageSlug !== undefined
    ? createHash("sha256").update(`${sourcePageSlug}\0${rawTitle}`).digest("hex").slice(0, 8)
    : createHash("sha256").update(rawTitle).digest("hex").slice(0, 6);
  return `atoms/${sourceDate(srcRef, undatedDate)}/${atomSlugStem(rawTitle)}-${hash}`;
}
