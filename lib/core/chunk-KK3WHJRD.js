// dist/resolver/hook-input.js
var HOOK_FIELD_CAP = 8192;
var KEY_CAP_BYTES = 256;
var COMMA = 44;
var QUOTE = 34;
var BACKSLASH = 92;
var OPEN_OBJECT = 123;
var CLOSE_OBJECT = 125;
var OPEN_ARRAY = 91;
var CLOSE_ARRAY = 93;
function skipScan(t, i, s) {
  const open = s.open, n = t.length, count = s.count;
  let inStr = s.inStr, esc = s.esc, nb = -1;
  if (count && count.any === null) {
    while (i < n && isSpace(t[i]))
      i++;
    if (i === n)
      return -1;
    count.any = t[i] !== CLOSE_ARRAY;
  }
  while (i < n) {
    if (esc) {
      esc = false;
      i++;
      continue;
    }
    if (inStr) {
      if (nb < i) {
        nb = t.indexOf(BACKSLASH, i);
        if (nb < 0)
          nb = n;
      }
      const q = t.indexOf(QUOTE, i);
      i = Math.min(q < 0 ? n : q, nb);
      if (i === n)
        break;
      if (t[i++] === BACKSLASH)
        esc = true;
      else
        inStr = false;
      continue;
    }
    let c = 0;
    for (; i < n; i++) {
      c = t[i];
      if (c === QUOTE || c === OPEN_OBJECT || c === CLOSE_OBJECT || c === OPEN_ARRAY || c === CLOSE_ARRAY || count && c === COMMA)
        break;
    }
    if (i === n)
      break;
    i++;
    if (c === COMMA) {
      if (open.length === 1)
        count.commas++;
    } else if (c === QUOTE)
      inStr = true;
    else if (c === OPEN_OBJECT || c === OPEN_ARRAY)
      open.push(c);
    else if (open.pop() !== (c === CLOSE_OBJECT ? OPEN_OBJECT : OPEN_ARRAY))
      return -2;
    else if (open.length === 0)
      return i;
  }
  s.inStr = inStr;
  s.esc = esc;
  return -1;
}
function stringStop(t, i) {
  for (; i < t.length; i++) {
    const c = t[i];
    if (c === QUOTE || c === BACKSLASH)
      return i;
  }
  return i;
}
var NUMBER_END = /* @__PURE__ */ new Set(["zero", "int", "frac", "exp"]);
var isSpace = (c) => c === 32 || c === 10 || c === 13 || c === 9;
var isDigit = (c) => c >= 48 && c <= 57;
function numberStep(n, c) {
  const digit = isDigit(c);
  const exp = c === 101 || c === 69;
  switch (n) {
    case "sign":
      return c === 48 ? "zero" : digit ? "int" : null;
    case "zero":
      return c === 46 ? "dot" : exp ? "e" : void 0;
    case "int":
      return digit ? "int" : c === 46 ? "dot" : exp ? "e" : void 0;
    case "dot":
      return digit ? "frac" : null;
    case "frac":
      return digit ? "frac" : exp ? "e" : void 0;
    case "e":
      return digit ? "exp" : c === 43 || c === 45 ? "esign" : null;
    case "esign":
      return digit ? "exp" : null;
    case "exp":
      return digit ? "exp" : void 0;
  }
}
function decodeKept(s) {
  let raw = Buffer.concat(s.raw).toString("utf8");
  if (s.over) {
    const m = /(\\+)(u[0-9a-fA-F]{0,3})?$/.exec(raw);
    if (m && m[1].length % 2 === 1)
      raw = raw.slice(0, m.index + m[1].length - 1);
  }
  try {
    return JSON.parse(`"${raw}"`);
  } catch {
    return void 0;
  }
}
async function readJsonFields(stream, paths, cap) {
  return (await readHookFields(stream, { strings: paths }, cap))?.strings ?? null;
}
async function readHookFields(stream, spec, cap) {
  if (stream.isTTY)
    return null;
  const wanted = new Set(spec.strings);
  const counted = new Set(spec.counts ?? []);
  const flagged = new Set(spec.flags ?? []);
  const paths = [...wanted, ...counted, ...flagged];
  const leaves = new Set(paths);
  const prefixes = new Set(paths.flatMap((p) => p.split(".").slice(0, -1).map((_, i, a) => a.slice(0, i + 1).join("."))));
  const out = {};
  const counts = {};
  const flags = {};
  const stack = [];
  let mode = "value";
  let keyPath = null;
  let str = null;
  let skip = null;
  let literal = "";
  let num = null;
  const endValue = () => {
    mode = stack.length ? "after" : "done";
  };
  const endString = (s) => {
    str = null;
    const value = s.keep ? decodeKept(s) : "";
    if (value === void 0)
      return false;
    if (s.key) {
      const parent = stack.at(-1);
      const p = parent ? `${parent}.${value}` : value;
      keyPath = s.keep && !s.over && (leaves.has(p) || prefixes.has(p)) ? p : null;
      mode = "colon";
      return true;
    }
    if (s.keep)
      out[s.path] = value.slice(0, cap);
    endValue();
    return true;
  };
  const feed = (t) => {
    const gather = (s, from, to) => {
      if (!s.keep || to <= from)
        return;
      const n = Math.min(to - from, s.room);
      if (n > 0) {
        s.raw.push(Buffer.from(t.subarray(from, from + n)));
        s.room -= n;
      }
      if (n < to - from)
        s.over = true;
    };
    let i = 0;
    while (i < t.length) {
      if (skip) {
        const end = skipScan(t, i, skip);
        if (end === -1)
          return true;
        if (end === -2)
          return false;
        if (skip.count)
          counts[skip.count.path] = skip.count.any ? skip.count.commas + 1 : 0;
        skip = null;
        i = end;
        endValue();
        continue;
      }
      if (str) {
        if (str.esc) {
          str.esc = false;
          gather(str, i, i + 1);
          i++;
          continue;
        }
        const stop = stringStop(t, i);
        gather(str, i, stop);
        if (stop >= t.length)
          return true;
        i = stop + 1;
        if (t[stop] === BACKSLASH) {
          gather(str, stop, i);
          str.esc = true;
          continue;
        }
        if (!endString(str))
          return false;
        continue;
      }
      const c = t[i];
      if (literal) {
        if (c !== literal.charCodeAt(0))
          return false;
        literal = literal.slice(1);
        i++;
        if (!literal)
          endValue();
        continue;
      }
      if (num !== null) {
        const step = numberStep(num, c);
        if (step === null)
          return false;
        if (step !== void 0) {
          num = step;
          i++;
          continue;
        }
        if (!NUMBER_END.has(num))
          return false;
        num = null;
        endValue();
        continue;
      }
      i++;
      if (isSpace(c))
        continue;
      if (mode === "done")
        return false;
      if (mode === "colon") {
        if (c !== 58)
          return false;
        mode = "value";
        continue;
      }
      if (mode === "after") {
        if (c === 44) {
          mode = "key";
          continue;
        }
        if (c !== CLOSE_OBJECT)
          return false;
        stack.pop();
        endValue();
        continue;
      }
      if (mode === "key" || mode === "key-or-end") {
        if (c === CLOSE_OBJECT && mode === "key-or-end") {
          stack.pop();
          endValue();
          continue;
        }
        if (c !== QUOTE)
          return false;
        str = { key: true, path: null, keep: true, raw: [], room: KEY_CAP_BYTES, over: false, esc: false };
        continue;
      }
      const root = stack.length === 0;
      if (root && c !== OPEN_OBJECT)
        return false;
      const path = root ? "" : keyPath;
      if (c === OPEN_OBJECT && path !== null) {
        stack.push(path);
        mode = "key-or-end";
      } else if (c === OPEN_ARRAY && path !== null && counted.has(path))
        skip = { open: [c], inStr: false, esc: false, count: { path, commas: 0, any: null } };
      else if (c === OPEN_OBJECT || c === OPEN_ARRAY)
        skip = { open: [c], inStr: false, esc: false };
      else if (c === QUOTE) {
        const keep = path !== null && wanted.has(path);
        str = { key: false, path, keep, raw: [], room: keep ? cap * 6 + 12 : 0, over: false, esc: false };
      } else if (c === 116) {
        literal = "rue";
        if (path !== null && flagged.has(path))
          flags[path] = true;
      } else if (c === 102) {
        literal = "alse";
        if (path !== null && flagged.has(path))
          flags[path] = false;
      } else if (c === 110)
        literal = "ull";
      else if (c === 45)
        num = "sign";
      else if (isDigit(c))
        num = c === 48 ? "zero" : "int";
      else
        return false;
    }
    return true;
  };
  let bad = false;
  try {
    for await (const chunk of stream) {
      if (!bad)
        bad = !feed(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    }
  } catch {
    return null;
  }
  return bad || mode !== "done" || str || skip || literal || num !== null ? null : { strings: out, counts, flags };
}

export {
  HOOK_FIELD_CAP,
  readJsonFields,
  readHookFields
};
