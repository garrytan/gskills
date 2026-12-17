// pdf-fonts.mjs: pure-Node, side-effect-free structural PDF font & page inspector.
// Skips % comments, literal/hex strings, and raw stream payloads so PDF keywords inside
// document metadata (<title>, aria-label, etc.) never spoof font, Type 3, or MediaBox checks.

const MAX_DEPTH = 32;
const MAX_PARSE_DEPTH = 64;
const MAX_PAGES = 10000;

const isWs = (b) => b === 0x00 || b === 0x09 || b === 0x0a || b === 0x0c || b === 0x0d || b === 0x20;
const isDelim = (b) =>
  b === 0x28 || b === 0x29 || b === 0x3c || b === 0x3e ||
  b === 0x5b || b === 0x5d || b === 0x7b || b === 0x7d ||
  b === 0x2f || b === 0x25;

function skipWsAndComments(buf, st) {
  const n = buf.length;
  while (st.pos < n) {
    const b = buf[st.pos];
    if (isWs(b)) { st.pos++; continue; }
    if (b === 0x25) {
      st.pos++;
      while (st.pos < n && buf[st.pos] !== 0x0a && buf[st.pos] !== 0x0d) st.pos++;
      continue;
    }
    break;
  }
}

function skipLiteralString(buf, st) {
  const n = buf.length;
  st.pos++; // skip '('
  let depth = 1;
  while (st.pos < n && depth > 0) {
    const b = buf[st.pos++];
    if (b === 0x5c) { // '\'
      if (st.pos < n) {
        if (buf[st.pos] === 0x0d && st.pos + 1 < n && buf[st.pos + 1] === 0x0a) st.pos += 2;
        else st.pos++;
      }
    } else if (b === 0x28) {
      depth++;
    } else if (b === 0x29) {
      depth--;
    }
  }
}

function skipHexString(buf, st) {
  const n = buf.length;
  st.pos++; // skip '<'
  while (st.pos < n && buf[st.pos] !== 0x3e) st.pos++;
  if (st.pos < n) st.pos++;
}

function readName(buf, st) {
  const n = buf.length;
  st.pos++; // skip '/'
  let out = "";
  while (st.pos < n) {
    const b = buf[st.pos];
    if (isWs(b) || isDelim(b)) break;
    if (b === 0x23 && st.pos + 2 < n) {
      const hex = buf.subarray(st.pos + 1, st.pos + 3).toString("latin1");
      if (/^[0-9a-fA-F]{2}$/.test(hex)) {
        out += String.fromCharCode(parseInt(hex, 16));
        st.pos += 3;
        continue;
      }
    }
    out += String.fromCharCode(b);
    st.pos++;
  }
  return out;
}

function readRawToken(buf, st) {
  skipWsAndComments(buf, st);
  const n = buf.length;
  if (st.pos >= n) return null;
  const start = st.pos;
  const b = buf[st.pos];
  if (b === 0x28) { skipLiteralString(buf, st); return { type: "string", start, end: st.pos }; }
  if (b === 0x3c) {
    if (st.pos + 1 < n && buf[st.pos + 1] === 0x3c) { st.pos += 2; return { type: "dict-start", start, end: st.pos }; }
    skipHexString(buf, st);
    return { type: "hexstring", start, end: st.pos };
  }
  if (b === 0x3e && st.pos + 1 < n && buf[st.pos + 1] === 0x3e) { st.pos += 2; return { type: "dict-end", start, end: st.pos }; }
  if (b === 0x5b) { st.pos++; return { type: "arr-start", start, end: st.pos }; }
  if (b === 0x5d) { st.pos++; return { type: "arr-end", start, end: st.pos }; }
  if (b === 0x2f) { return { type: "name", value: readName(buf, st), start, end: st.pos }; }
  if (isDelim(b)) { st.pos++; return { type: "delim", value: String.fromCharCode(b), start, end: st.pos }; }
  while (st.pos < n && !isWs(buf[st.pos]) && !isDelim(buf[st.pos])) st.pos++;
  const raw = buf.subarray(start, st.pos).toString("latin1");
  if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(raw)) return { type: "number", value: Number(raw), raw, start, end: st.pos };
  if (raw === "true") return { type: "bool", value: true, start, end: st.pos };
  if (raw === "false") return { type: "bool", value: false, start, end: st.pos };
  if (raw === "null") return { type: "null", value: null, start, end: st.pos };
  return { type: "keyword", value: raw, start, end: st.pos };
}

function isNonNegIntToken(tok) {
  return tok && tok.type === "number" && Number.isInteger(tok.value) && tok.value >= 0 && !tok.raw.includes(".") && !tok.raw.startsWith("+") && !tok.raw.startsWith("-");
}

function parseValue(buf, st, depth = 0) {
  if (depth > MAX_PARSE_DEPTH) throw new Error("excessive PDF nesting depth");
  const tok = readRawToken(buf, st);
  if (!tok) return null;
  if (tok.type === "dict-start") {
    const map = Object.create(null);
    while (st.pos < buf.length) {
      const saved = st.pos;
      const k = readRawToken(buf, st);
      if (!k || k.type === "dict-end") break;
      if (k.type !== "name") { st.pos = saved; break; }
      const v = parseValue(buf, st, depth + 1);
      if (v === null) break;
      map[k.value] = v;
    }
    return { type: "dict", map };
  }
  if (tok.type === "arr-start") {
    const items = [];
    while (st.pos < buf.length) {
      const saved = st.pos;
      const next = readRawToken(buf, st);
      if (!next || next.type === "arr-end") break;
      st.pos = saved;
      const v = parseValue(buf, st, depth + 1);
      if (v === null) break;
      items.push(v);
    }
    return { type: "array", items };
  }
  if (isNonNegIntToken(tok)) {
    const saved = st.pos;
    const t2 = readRawToken(buf, st);
    if (isNonNegIntToken(t2)) {
      const t3 = readRawToken(buf, st);
      if (t3 && t3.type === "keyword" && t3.value === "R") {
        return { type: "ref", num: tok.value, gen: t2.value };
      }
    }
    st.pos = saved;
  }
  return tok;
}

function parseXrefAndTrailer(buf) {
  const xrefOffsets = new Map();
  const trailer = Object.create(null);
  let hasXRefStream = false;
  let unsupportedReason = null;

  const tailStart = Math.max(0, buf.length - 4096);
  const tail = buf.subarray(tailStart).toString("latin1");
  const idx = tail.lastIndexOf("startxref");
  if (idx < 0) return { xrefOffsets, trailer, hasXRefStream, unsupportedReason };

  const st0 = { pos: tailStart + idx + 9 };
  const offTok = readRawToken(buf, st0);
  if (!isNonNegIntToken(offTok)) return { xrefOffsets, trailer, hasXRefStream, unsupportedReason };

  const visited = new Set();
  let curPos = offTok.value;
  for (let hop = 0; hop < MAX_DEPTH && curPos != null && curPos >= 0 && curPos < buf.length; hop++) {
    if (visited.has(curPos)) break;
    visited.add(curPos);
    const st = { pos: curPos };
    const first = readRawToken(buf, st);
    if (!first) break;
    if (first.type === "keyword" && first.value === "xref") {
      while (st.pos < buf.length) {
        const saved = st.pos;
        const t1 = readRawToken(buf, st);
        if (!t1) break;
        if (t1.type === "keyword" && t1.value === "trailer") {
          const td = parseValue(buf, st, 0);
          if (td && td.type === "dict") {
            for (const [k, v] of Object.entries(td.map)) {
              if (!(k in trailer)) trailer[k] = v;
            }
            if (td.map.Encrypt) unsupportedReason = "encrypted";
            curPos = td.map.Prev && td.map.Prev.type === "number" ? td.map.Prev.value : null;
          } else {
            curPos = null;
          }
          break;
        }
        const t2 = readRawToken(buf, st);
        if (!isNonNegIntToken(t1) || !isNonNegIntToken(t2)) { st.pos = saved; curPos = null; break; }
        const startObj = t1.value, count = t2.value;
        for (let i = 0; i < count; i++) {
          const oTok = readRawToken(buf, st);
          const gTok = readRawToken(buf, st);
          const fTok = readRawToken(buf, st);
          if (!oTok || !gTok || !fTok) break;
          if (fTok.type === "keyword" && fTok.value === "n" && isNonNegIntToken(oTok)) {
            const objNum = startObj + i;
            if (!xrefOffsets.has(objNum)) xrefOffsets.set(objNum, oTok.value);
          }
        }
      }
    } else if (isNonNegIntToken(first)) {
      const gTok = readRawToken(buf, st);
      const oTok = readRawToken(buf, st);
      if (isNonNegIntToken(gTok) && oTok && oTok.type === "keyword" && oTok.value === "obj") {
        const dict = parseValue(buf, st, 0);
        if (dict && dict.type === "dict" && dict.map.Type?.type === "name" && dict.map.Type.value === "XRef") {
          hasXRefStream = true;
          for (const [k, v] of Object.entries(dict.map)) {
            if (!(k in trailer)) trailer[k] = v;
          }
          if (dict.map.Encrypt) unsupportedReason = "encrypted";
          curPos = dict.map.Prev && dict.map.Prev.type === "number" ? dict.map.Prev.value : null;
          continue;
        }
      }
      break;
    } else {
      break;
    }
  }
  return { xrefOffsets, trailer, hasXRefStream, unsupportedReason };
}

function findEndstream(buf, from) {
  const needle = Buffer.from("endstream", "latin1");
  let pos = from;
  while (pos < buf.length) {
    const hit = buf.indexOf(needle, pos);
    if (hit < 0) return -1;
    const before = hit > 0 ? buf[hit - 1] : 0x0a;
    const after = hit + needle.length < buf.length ? buf[hit + needle.length] : 0x0a;
    if ((isWs(before) || hit === from) && (isWs(after) || isDelim(after))) return hit;
    pos = hit + 1;
  }
  return -1;
}

function verifyEndstreamAt(buf, streamEnd) {
  let p = streamEnd;
  while (p < buf.length && (buf[p] === 0x0d || buf[p] === 0x0a || buf[p] === 0x20 || buf[p] === 0x09)) p++;
  if (p + 9 <= buf.length && buf.subarray(p, p + 9).toString("latin1") === "endstream") {
    const after = p + 9 < buf.length ? buf[p + 9] : 0x0a;
    if (isWs(after) || isDelim(after)) return p + 9;
  }
  return -1;
}

function stripSubsetPrefix(name) {
  return String(name || "").replace(/^[A-Z]{6}\+/, "");
}

function nameOf(v) {
  return v && v.type === "name" ? v.value : null;
}

export function inspectPdfFonts(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  const empty = (extra) => ({
    pages: 0,
    mediaBoxes: [],
    fonts: [],
    fontNames: [],
    hasType3: false,
    allEmbedded: null,
    unembeddedFonts: [],
    parseError: null,
    unsupportedReason: null,
    ...extra,
  });

  if (buf.subarray(0, Math.min(1024, buf.length)).indexOf(Buffer.from("%PDF-", "latin1")) < 0) {
    return empty({ parseError: "missing %PDF- header" });
  }

  let xrefInfo;
  try {
    xrefInfo = parseXrefAndTrailer(buf);
  } catch (e) {
    return empty({ parseError: "xref parse error: " + e.message });
  }
  if (xrefInfo.unsupportedReason) {
    return empty({ unsupportedReason: xrefInfo.unsupportedReason });
  }

  const objects = new Map();
  const { xrefOffsets, trailer } = xrefInfo;
  let unsupportedReason = null;

  const resolveIndirectLength = (refNum) => {
    const existing = objects.get(refNum);
    if (existing && existing.value?.type === "number" && Number.isInteger(existing.value.value) && existing.value.value >= 0) {
      return existing.value.value;
    }
    const off = xrefOffsets.get(refNum);
    if (off == null || off < 0 || off >= buf.length) return null;
    try {
      const st = { pos: off };
      const t1 = readRawToken(buf, st);
      const t2 = readRawToken(buf, st);
      const t3 = readRawToken(buf, st);
      if (!isNonNegIntToken(t1) || t1.value !== refNum || !isNonNegIntToken(t2) || !t3 || t3.type !== "keyword" || t3.value !== "obj") {
        return null;
      }
      const v = parseValue(buf, st, 0);
      if (v && v.type === "number" && Number.isInteger(v.value) && v.value >= 0) return v.value;
    } catch {}
    return null;
  };

  // Single O(N) structural scan skipping comments, strings, hex strings, and stream bodies.
  const st = { pos: 0 };
  let catalogFallbackNum = null;
  try {
    while (st.pos < buf.length) {
      const tok = readRawToken(buf, st);
      if (!tok) break;
      if (tok.type === "keyword" && tok.value === "xref") {
        // Skip xref table up through trailer dict.
        while (st.pos < buf.length) {
          const t = readRawToken(buf, st);
          if (!t) break;
          if (t.type === "keyword" && t.value === "trailer") {
            const td = parseValue(buf, st, 0);
            if (td && td.type === "dict") {
              if (td.map.Encrypt) unsupportedReason = "encrypted";
              if (!trailer.Root && td.map.Root) trailer.Root = td.map.Root;
            }
            break;
          }
        }
        continue;
      }
      if (isNonNegIntToken(tok)) {
        const objStart = tok.start;
        const saved = st.pos;
        const t2 = readRawToken(buf, st);
        const t3 = isNonNegIntToken(t2) ? readRawToken(buf, st) : null;
        if (t3 && t3.type === "keyword" && t3.value === "obj") {
          const num = tok.value, gen = t2.value;
          const value = parseValue(buf, st, 0);
          let hasStream = false, streamLength = 0;
          const afterValPos = st.pos;
          const next = readRawToken(buf, st);
          if (next && next.type === "keyword" && next.value === "stream") {
            hasStream = true;
            if (st.pos < buf.length && buf[st.pos] === 0x0d && buf[st.pos + 1] === 0x0a) st.pos += 2;
            else if (st.pos < buf.length && (buf[st.pos] === 0x0a || buf[st.pos] === 0x0d)) st.pos += 1;
            const streamStart = st.pos;
            let declaredLen = null;
            if (value && value.type === "dict" && value.map.Length) {
              const lv = value.map.Length;
              if (lv.type === "number" && Number.isInteger(lv.value) && lv.value >= 0) declaredLen = lv.value;
              else if (lv.type === "ref") declaredLen = resolveIndirectLength(lv.num);
            }
            const verifiedEnd = declaredLen != null && streamStart + declaredLen <= buf.length
              ? verifyEndstreamAt(buf, streamStart + declaredLen)
              : -1;
            if (verifiedEnd >= 0) {
              streamLength = declaredLen;
              st.pos = verifiedEnd;
            } else {
              const hit = findEndstream(buf, streamStart);
              if (hit < 0) return empty({ parseError: "unterminated stream in object " + num });
              let rawEnd = hit;
              if (rawEnd > streamStart && buf[rawEnd - 1] === 0x0a) rawEnd--;
              if (rawEnd > streamStart && buf[rawEnd - 1] === 0x0d) rawEnd--;
              streamLength = Math.max(0, rawEnd - streamStart);
              st.pos = hit + 9;
            }
            const endTok = readRawToken(buf, st);
            if (endTok && !(endTok.type === "keyword" && endTok.value === "endobj")) {
              st.pos = endTok.start;
            }
          } else if (next && !(next.type === "keyword" && next.value === "endobj")) {
            st.pos = afterValPos;
          }

          if (value && value.type === "dict") {
            const typeName = nameOf(value.map.Type);
            if (typeName === "ObjStm") unsupportedReason = "objstm";
            if (value.map.Encrypt) unsupportedReason = "encrypted";
            if (typeName === "Catalog") catalogFallbackNum = num;
          }
          const prev = objects.get(num);
          const xOff = xrefOffsets.get(num);
          if (!prev || xOff == null || xOff === objStart) {
            objects.set(num, { num, gen, value, hasStream, streamLength, offset: objStart });
          }
          continue;
        }
        st.pos = saved;
      }
    }
  } catch (e) {
    return empty({ parseError: e.message });
  }

  if (unsupportedReason) return empty({ unsupportedReason });
  if (trailer.Encrypt) return empty({ unsupportedReason: "encrypted" });
  if (xrefInfo.hasXRefStream && !trailer.Root && catalogFallbackNum == null) {
    return empty({ unsupportedReason: "xref-stream" });
  }

  const resolveObj = (v, depth = 0, seen = new Set()) => {
    let cur = v;
    while (cur && cur.type === "ref") {
      if (depth++ > MAX_DEPTH || seen.has(cur.num)) return null;
      seen.add(cur.num);
      const entry = objects.get(cur.num);
      if (!entry) return null;
      cur = entry.value;
    }
    return cur;
  };

  const resolveEntry = (v, depth = 0, seen = new Set()) => {
    let cur = v;
    let entry = null;
    while (cur && cur.type === "ref") {
      if (depth++ > MAX_DEPTH || seen.has(cur.num)) return null;
      seen.add(cur.num);
      entry = objects.get(cur.num);
      if (!entry) return null;
      cur = entry.value;
    }
    return entry;
  };

  const rootRef = trailer.Root || (catalogFallbackNum != null ? { type: "ref", num: catalogFallbackNum, gen: 0 } : null);
  const root = resolveObj(rootRef);
  if (!root || root.type !== "dict") {
    return empty({ parseError: "missing /Root catalog" });
  }
  const pagesNodeRef = root.map.Pages;
  if (!pagesNodeRef) {
    return empty({ parseError: "missing /Pages in /Root catalog" });
  }

  const parseMediaBox = (val) => {
    const arr = resolveObj(val);
    if (!arr || arr.type !== "array" || arr.items.length < 4) return null;
    const nums = arr.items.slice(0, 4).map((it) => resolveObj(it));
    if (nums.some((x) => !x || x.type !== "number" || !Number.isFinite(x.value))) return null;
    return nums.map((x) => x.value);
  };

  const mergeDictEntry = (parentDict, childDict, key) => {
    const pRaw = parentDict ? parentDict.map[key] : undefined;
    const cRaw = childDict ? childDict.map[key] : undefined;
    const p = pRaw != null ? resolveObj(pRaw) : null;
    const c = cRaw != null ? resolveObj(cRaw) : null;
    if ((pRaw != null && (!p || p.type !== "dict")) || (cRaw != null && (!c || c.type !== "dict"))) {
      parseError = "unresolvable /" + key + " resource dictionary";
      return null;
    }
    if (!p && !c) return null;
    const merged = Object.create(null);
    if (p) Object.assign(merged, p.map);
    if (c) Object.assign(merged, c.map);
    return { type: "dict", map: merged };
  };

  const mergeResources = (parentRes, childResRaw) => {
    if (parseError || childResRaw == null) return parentRes;
    const childRes = resolveObj(childResRaw);
    if (!childRes || childRes.type !== "dict") {
      parseError = "unresolvable /Resources dictionary";
      return parentRes;
    }
    if (!parentRes) return childRes;
    const map = Object.assign(Object.create(null), parentRes.map, childRes.map);
    for (const key of ["Font", "XObject", "Pattern"]) {
      const merged = mergeDictEntry(parentRes, childRes, key);
      if (parseError) return null;
      if (merged) map[key] = merged;
    }
    return { type: "dict", map };
  };

  const hasNonEmptyFontStream = (desc) => {
    if (!desc || desc.type !== "dict") return false;
    for (const key of ["FontFile", "FontFile2", "FontFile3"]) {
      if (!desc.map[key]) continue;
      const entry = resolveEntry(desc.map[key]);
      if (entry && entry.hasStream && entry.streamLength > 0) return true;
    }
    return false;
  };

  const fonts = [];
  const seenFontIds = new Set();
  let hasType3 = false;
  let parseError = null;

  const inspectFont = (fontRef) => {
    if (parseError) return;
    const key = fontRef?.type === "ref" ? "ref:" + fontRef.num : null;
    if (key && seenFontIds.has(key)) return;
    if (key) seenFontIds.add(key);
    const fontDict = resolveObj(fontRef);
    if (!fontDict || fontDict.type !== "dict") {
      parseError = "unresolvable font dictionary";
      return;
    }
    const subtype = nameOf(fontDict.map.Subtype) || "Unknown";
    let baseFont = nameOf(fontDict.map.BaseFont) || "";

    if (subtype === "Type3") {
      hasType3 = true;
      fonts.push({ name: stripSubsetPrefix(baseFont) || "Type3", baseFont, subtype: "Type3", embedded: true, isType3: true });
      return;
    }

    if (subtype === "Type0") {
      const descArr = resolveObj(fontDict.map.DescendantFonts);
      let embedded = false;
      if (descArr && descArr.type === "array" && descArr.items.length > 0) {
        const cidFont = resolveObj(descArr.items[0]);
        if (cidFont && cidFont.type === "dict") {
          if (!baseFont && cidFont.map.BaseFont) baseFont = nameOf(cidFont.map.BaseFont) || "";
          const desc = resolveObj(cidFont.map.FontDescriptor);
          embedded = hasNonEmptyFontStream(desc);
        }
      }
      fonts.push({ name: stripSubsetPrefix(baseFont), baseFont, subtype: "Type0", embedded, isType3: false });
      return;
    }

    const desc = resolveObj(fontDict.map.FontDescriptor);
    const embedded = hasNonEmptyFontStream(desc);
    fonts.push({ name: stripSubsetPrefix(baseFont), baseFont, subtype, embedded, isType3: false });
  };

  const seenXObj = new Set();
  const seenPattern = new Set();
  const inspectResources = (resRaw, depth) => {
    if (parseError || resRaw == null) return;
    if (depth > MAX_DEPTH) { parseError = "excessive resource nesting depth"; return; }
    const res = resolveObj(resRaw);
    if (!res || res.type !== "dict") { parseError = "unresolvable /Resources dictionary"; return; }

    if (res.map.Font != null) {
      const fontDict = resolveObj(res.map.Font);
      if (!fontDict || fontDict.type !== "dict") { parseError = "unresolvable /Font resource dictionary"; return; }
      for (const fontRef of Object.values(fontDict.map)) {
        inspectFont(fontRef);
        if (parseError) return;
      }
    }

    if (res.map.XObject != null) {
      const xobjDict = resolveObj(res.map.XObject);
      if (!xobjDict || xobjDict.type !== "dict") { parseError = "unresolvable /XObject resource dictionary"; return; }
      for (const xRef of Object.values(xobjDict.map)) {
        const xKey = xRef?.type === "ref" ? xRef.num : null;
        if (xKey != null && seenXObj.has(xKey)) continue;
        const xObj = resolveObj(xRef);
        if (!xObj || xObj.type !== "dict") { parseError = "unresolvable /XObject reference"; return; }
        if (nameOf(xObj.map.Subtype) === "Form" && xObj.map.Resources != null) {
          if (depth >= MAX_DEPTH) { parseError = "excessive Form XObject depth"; return; }
          if (xKey != null) seenXObj.add(xKey);
          inspectResources(xObj.map.Resources, depth + 1);
          if (parseError) return;
        } else if (xKey != null) {
          seenXObj.add(xKey);
        }
      }
    }

    if (res.map.Pattern != null) {
      const patDict = resolveObj(res.map.Pattern);
      if (!patDict || patDict.type !== "dict") { parseError = "unresolvable /Pattern resource dictionary"; return; }
      for (const pRef of Object.values(patDict.map)) {
        const pKey = pRef?.type === "ref" ? pRef.num : null;
        if (pKey != null && seenPattern.has(pKey)) continue;
        const pObj = resolveObj(pRef);
        if (!pObj || pObj.type !== "dict") { parseError = "unresolvable /Pattern reference"; return; }
        if (pObj.map.Resources != null) {
          if (depth >= MAX_DEPTH) { parseError = "excessive Pattern resource depth"; return; }
          if (pKey != null) seenPattern.add(pKey);
          inspectResources(pObj.map.Resources, depth + 1);
          if (parseError) return;
        } else if (pKey != null) {
          seenPattern.add(pKey);
        }
      }
    }
  };

  let pages = 0;
  let visitedPageNodes = 0;
  const MAX_PAGE_NODES = 10000;
  const mediaBoxes = [];

  const walkPages = (nodeRef, inheritedRes, inheritedMediaBox, ancestors, depth) => {
    if (parseError) return;
    if (++visitedPageNodes > MAX_PAGE_NODES) { parseError = "excessive /Pages node count"; return; }
    if (depth > MAX_DEPTH) { parseError = "excessive /Pages tree depth"; return; }
    const refKey = nodeRef?.type === "ref" ? nodeRef.num : null;
    if (refKey != null && ancestors.has(refKey)) { parseError = "cycle in /Pages tree"; return; }
    const node = resolveObj(nodeRef);
    if (!node || node.type !== "dict") { parseError = "unresolvable /Pages node"; return; }

    const nextAncestors = refKey != null ? new Set([...ancestors, refKey]) : ancestors;
    const curRes = mergeResources(inheritedRes, node.map.Resources);
    if (parseError) return;
    const curBox = parseMediaBox(node.map.MediaBox) || inheritedMediaBox;
    const typeName = nameOf(node.map.Type);

    if (typeName === "Pages" || node.map.Kids) {
      const kids = resolveObj(node.map.Kids);
      if (!kids || kids.type !== "array") { parseError = "invalid /Kids array in /Pages"; return; }
      for (const kid of kids.items) {
        if (pages >= MAX_PAGES) { parseError = "page count exceeds limit"; return; }
        walkPages(kid, curRes, curBox, nextAncestors, depth + 1);
      }
      return;
    }

    if (typeName === "Page") {
      pages++;
      mediaBoxes.push(curBox);
      inspectResources(curRes, 0);
    }
  };

  walkPages(pagesNodeRef, null, null, new Set(), 0);
  if (parseError) return empty({ parseError });

  const nonType3 = fonts.filter((f) => !f.isType3);
  const unembeddedFonts = [...new Set(nonType3.filter((f) => !f.embedded).map((f) => f.name || f.baseFont || f.subtype))].sort();
  const fontNames = [...new Set(fonts.map((f) => f.name).filter(Boolean))].sort();
  return {
    pages,
    mediaBoxes,
    fonts,
    fontNames,
    hasType3,
    allEmbedded: unembeddedFonts.length === 0,
    unembeddedFonts,
    parseError: null,
    unsupportedReason: null,
  };
}

// Parse Poppler `pdffonts` stdout table into the same summary shape for cross-verification.
// Parses the fixed trailing columns (emb, sub, uni, object ID) from the right so font names > 36 chars never shift columns.
export function parsePdffontsOutput(stdout) {
  const lines = String(stdout || "").split(/\r?\n/);
  const sepIdx = lines.findIndex((l) => /^-{3,}(\s+-{2,})+/.test(l.trim()));
  if (sepIdx < 0) return null;
  const fonts = [];
  let hasType3 = false;
  const TYPE_TOKEN_RE = /(?:^|\s)(CID TrueType \(OT\)|CID TrueType|CID Type 0C \(OT\)|CID Type 0C|CID Type 0|CID Type 2|Type 1C \(OT\)|Type 1C|Type 1|Type 3|TrueType \(OT\)|TrueType|Unknown)(?=\s+\S)/gi;
  for (let i = sepIdx + 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    const tail = line.match(/^(.*?)\s+(yes|no)\s+(yes|no)\s+(yes|no)\s+(?:\d+\s+\d+|\[none\])\s*$/i);
    if (!tail) return null;
    const prefix = tail[1].trim();
    const emb = tail[2].toLowerCase() === "yes";
    let baseFont = "";
    let type = "";
    const matches = [...prefix.matchAll(TYPE_TOKEN_RE)];
    if (matches.length) {
      const last = matches[matches.length - 1];
      baseFont = prefix.slice(0, last.index).trim();
      type = last[1].trim();
    } else {
      const parts = prefix.split(/\s+/);
      baseFont = parts[0] || "";
      type = parts.slice(1, -1).join(" ");
    }
    const isType3 = /\btype\s*3\b/i.test(type);
    if (isType3) hasType3 = true;
    fonts.push({
      name: stripSubsetPrefix(baseFont),
      baseFont,
      subtype: type,
      embedded: isType3 ? true : emb,
      isType3,
    });
  }
  const unembeddedFonts = [...new Set(fonts.filter((f) => !f.isType3 && !f.embedded).map((f) => f.name || f.baseFont || f.subtype))].sort();
  const fontNames = [...new Set(fonts.map((f) => f.name).filter(Boolean))].sort();
  return {
    fonts,
    fontNames,
    hasType3,
    allEmbedded: unembeddedFonts.length === 0,
    unembeddedFonts,
  };
}

// Parse Poppler `pdfinfo` stdout for fallback page count and page MediaBoxes when /ObjStm prevents pure-Node parsing.
export function parsePdfinfoOutput(stdout) {
  const text = String(stdout || "");
  const pm = text.match(/^Pages:\s*(\d+)\s*$/m);
  const pages = pm ? Number(pm[1]) : 0;
  const mediaBoxes = [];
  const perPage = [...text.matchAll(/^Page\s+(\d+)\s+size:\s*([\d.]+)\s*x\s*([\d.]+)\s*pts/gm)];
  if (perPage.length) {
    for (const m of perPage) {
      const idx = Number(m[1]) - 1;
      const w = Number(m[2]), h = Number(m[3]);
      if (idx >= 0 && w > 0 && h > 0) mediaBoxes[idx] = [0, 0, w, h];
    }
  } else {
    const sm = text.match(/^Page size:\s*([\d.]+)\s*x\s*([\d.]+)\s*pts/m);
    if (sm) {
      const w = Number(sm[1]), h = Number(sm[2]);
      if (w > 0 && h > 0) {
        const count = Math.max(1, pages);
        for (let i = 0; i < count; i++) mediaBoxes.push([0, 0, w, h]);
      }
    }
  }
  return pages > 0 || mediaBoxes.length > 0 ? { pages, mediaBoxes } : null;
}
