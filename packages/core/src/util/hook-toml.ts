export function tokenize(text: string) {
  let pos = 0;
  let line = 0;
  let lineStart = 0;
  const err = (kind: string) => new Error(`Invalid hook configuration at line ${line + 1}: ${kind}`);
  const at = (s: string) => text.startsWith(s, pos);
  const nl = () => {
    line++;
    pos++;
    lineStart = pos;
  };
  const ws = () => {
    while (
      pos < text.length &&
      (text[pos] === ' ' || text[pos] === '\t' || (text[pos] === '\r' && text[pos + 1] === '\n'))
    )
      pos++;
  };
  const comment = () => {
    if (text[pos] === '#') while (pos < text.length && text[pos] !== '\n') pos++;
  };
  const eol = () => {
    ws();
    comment();
    if (pos < text.length && text[pos] !== '\n') throw err('unexpected text after a statement');
    if (pos < text.length) nl();
  };
  const basic = () => {
    pos++;
    let out = '';
    while (pos < text.length && text[pos] !== '"') {
      if (text[pos] === '\n') throw err('unterminated string');
      if (text[pos] === '\\') {
        const c = text[pos + 1];
        const simple: Record<string, string> = { b: '\b', t: '\t', n: '\n', f: '\f', r: '\r', '"': '"', '\\': '\\' };
        if (Object.hasOwn(simple, c)) {
          out += simple[c];
          pos += 2;
          continue;
        }
        const m = (c === 'u' ? /^[0-9A-Fa-f]{4}/ : c === 'U' ? /^[0-9A-Fa-f]{8}/ : null)?.exec(text.slice(pos + 2));
        if (!m) throw err('invalid escape');
        out += String.fromCodePoint(parseInt(m[0], 16));
        pos += 2 + m[0].length;
        continue;
      }
      out += text[pos++];
    }
    if (pos >= text.length) throw err('unterminated string');
    pos++;
    return out;
  };
  const literal = () => {
    const end = text.indexOf("'", pos + 1);
    const nlAt = text.indexOf('\n', pos + 1);
    if (end < 0 || (nlAt >= 0 && nlAt < end)) throw err('unterminated string');
    const out = text.slice(pos + 1, end);
    pos = end + 1;
    return out;
  };
  const key = () => {
    const segs: string[] = [];
    let quotedLiteral = false;
    for (;;) {
      ws();
      if (text[pos] === '"') segs.push(basic());
      else if (text[pos] === "'") {
        segs.push(literal());
        quotedLiteral = true;
      } else {
        const bare = /[A-Za-z0-9_-]+/y;
        bare.lastIndex = pos;
        if (!bare.test(text)) throw err('invalid key');
        segs.push(text.slice(pos, bare.lastIndex));
        pos = bare.lastIndex;
      }
      ws();
      if (text[pos] !== '.') return { segs, literal: quotedLiteral };
      pos++;
    }
  };
  let multiline = false;
  const value = (): void => {
    if (at('"""') || at("'''")) {
      const q = text.slice(pos, pos + 3);
      pos += 3;
      for (;;) {
        if (pos >= text.length) throw err('unterminated string');
        if (q === '"""' && text[pos] === '\\') {
          if (text[pos + 1] === '\n') {
            pos++;
            nl();
          } else pos += 2;
          continue;
        }
        if (at(q)) {
          pos += 3;
          let extra = 0;
          while (extra < 2 && text[pos] === q[0]) {
            pos++;
            extra++;
          }
          return;
        }
        if (text[pos] === '\n') {
          multiline = true;
          nl();
        } else pos++;
      }
    }
    if (text[pos] === '"') return void basic();
    if (text[pos] === "'") return void literal();
    if (text[pos] === '[' || text[pos] === '{') {
      const close = text[pos] === '[' ? ']' : '}';
      pos++;
      for (;;) {
        while (pos < text.length && /[ \t\r\n,]/.test(text[pos])) {
          if (text[pos] === '\n') nl();
          else pos++;
        }
        if (text[pos] === '#') {
          comment();
          continue;
        }
        if (pos >= text.length) throw err('unterminated ' + (close === ']' ? 'array' : 'inline table'));
        if (text[pos] === close) {
          pos++;
          return;
        }
        if (close === '}') {
          key();
          ws();
          if (text[pos] !== '=') throw err('expected =');
          pos++;
          ws();
        }
        value();
      }
    }
    const m = /^(?:\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}:\d{2})?|[^\s#,\]}]+)/.exec(
      text.slice(pos, pos + 256),
    );
    if (!m) throw err('expected a value');
    pos += m[0].length;
  };
  const stmts: (
    | { type: 'header'; path: string[]; literal: boolean; array: boolean; start: number; end: number }
    | {
        type: 'kv';
        key: string[];
        literal: boolean;
        value: string;
        inline: boolean;
        multiline: boolean;
        start: number;
        end: number;
      }
  )[] = [];
  while (pos < text.length) {
    ws();
    if (text[pos] === '\n') {
      nl();
      continue;
    }
    if (text[pos] === '#') {
      comment();
      continue;
    }
    if (pos >= text.length) break;
    const start = line;
    if (text[pos] === '[') {
      const array = text[pos + 1] === '[';
      pos += array ? 2 : 1;
      const k = key();
      if (!at(array ? ']]' : ']')) throw err('unterminated table header');
      pos += array ? 2 : 1;
      stmts.push({ type: 'header', path: k.segs, literal: k.literal, array, start, end: line });
      eol();
      continue;
    }
    const k = key();
    if (text[pos] !== '=') throw err('expected =');
    pos++;
    ws();
    const from = pos;
    multiline = false;
    value();
    stmts.push({
      type: 'kv',
      key: k.segs,
      literal: k.literal,
      value: text.slice(from, pos),
      inline: text[from] === '{',
      multiline,
      start,
      end: line,
    });
    eol();
  }
  return stmts;
}
