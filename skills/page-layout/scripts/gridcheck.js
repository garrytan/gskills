// gridcheck.js: runs inside the rendered page after checks.js. Two things, both warnings:
// 1. measure, on every page: running text whose lines average too few or too many words for a reader to follow.
// 2. On a page that declares a grid (data-grid="grid.json", written by grid.mjs; a spread's pages also carry class
//    left or right), where the page leaves it: baselines off the baseline grid, leadings that never come back to it,
//    block edges off the column edges, and pictures whose edges miss the field edges. Mark anything that leaves the
//    grid on purpose with data-grid-free. render.mjs reads each grid file itself and passes them in as
//    [data-grid, { grid } or { shown }] pairs, shown being the address to print when the file could not be read.
//    Returns { issues, pages, overlay }.
(grids => {
  const PT = 0.75, px = pt => pt / PT;
  const pages = [...document.querySelectorAll('.page')];
  const issues = [], stats = [], overlay = [];
  const desc = el => { let s = el.tagName.toLowerCase(); if (el.classList && el.classList.length && typeof el.className === 'string') s += '.' + [...el.classList].join('.'); const t = (el.textContent || '').trim().replace(/\s+/g, ' '); return t ? s + ' "' + t.slice(0, 48) + (t.length > 48 ? '…' : '') + '"' : s; };
  const add = (check, el, msg, page) => issues.push({ sev: 'warn', check, page, where: el ? desc(el) : '', msg });
  const visible = el => { const cs = getComputedStyle(el); return cs.display !== 'none' && cs.visibility !== 'hidden' && parseFloat(cs.opacity) > 0; };
  const directText = el => [...el.childNodes].some(n => n.nodeType === 3 && n.data.trim());
  const blockish = el => !/^inline/.test(getComputedStyle(el).display) && !el.closest('svg');
  const textEls = [...document.querySelectorAll('.page *')].filter(el => visible(el) && blockish(el) && (directText(el) || [...el.children].some(c => /^inline/.test(getComputedStyle(c).display) && directText(c))) && (el.textContent || '').trim());

  // Lines of a text element: for each line its baseline, its left and right ends and its word count. A zero-size
  // inline-block before the first word sits on the baseline; that word's box top plus the same ascent gives each line's.
  function lines(el) {
    const ws = [], walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT); let n;
    while ((n = walker.nextNode())) {
      if (!n.parentElement || !visible(n.parentElement)) continue;
      if (n.parentElement !== el && !/^inline/.test(getComputedStyle(n.parentElement).display)) continue;
      const re = /\S+/g; let m;
      while ((m = re.exec(n.data))) { const r = document.createRange(); r.setStart(n, m.index); r.setEnd(n, m.index + m[0].length); const q = [...r.getClientRects()].filter(x => x.width > 0.5); if (q.length) ws.push({ n, i: m.index, r: q[0], end: q[q.length - 1] }); }
    }
    const ls = [];
    for (const w of ws) { const last = ls[ls.length - 1]; if (!last || w.r.left < last.right - 2 && w.r.top > last.top + 1) ls.push({ first: w, left: w.r.left, right: w.end.right, top: w.r.top, words: 1 }); else { last.right = Math.max(last.right, w.end.right); last.words++; } }
    if (!ls.length) return ls;
    const f = ls[0].first, mk = document.createElement('span'); mk.style.cssText = 'display:inline-block;width:0;height:0;padding:0;margin:0;border:0;vertical-align:baseline';
    const after = f.n.splitText(f.i); after.parentNode.insertBefore(mk, after);
    const ascent = mk.getBoundingClientRect().bottom - f.r.top; const parent = after.parentNode; mk.remove(); parent.normalize();
    for (const l of ls) l.base = l.first.r.top + ascent;
    return ls;
  }
  const lineCache = new Map(); for (const el of textEls) lineCache.set(el, lines(el));

  // 1. measure: running text only (at least four lines, body sizes, not centred); the last line of a paragraph is
  // left out because it is short by nature.
  for (const el of textEls) {
    const ls = lineCache.get(el); const cs = getComputedStyle(el), size = parseFloat(cs.fontSize) * PT;
    if (ls.length < 4 || size > 14 || cs.textAlign === 'center' || el.closest('table, [data-grid-free], svg')) continue;
    const body = ls.slice(0, -1), avg = body.reduce((a, l) => a + l.words, 0) / body.length;
    const pg = pages.indexOf(el.closest('.page')) + 1;
    if (avg < 5) add('measure', el, 'running text averages ' + avg.toFixed(1) + ' words a line; with so few the eye changes line too often and reading breaks up. About 7 is the usual mark: widen the column or set the text smaller', pg);
    else if (avg > 13) add('measure', el, 'running text averages ' + avg.toFixed(1) + ' words a line; on lines that long the eye loses its place going back to the next one. About 7 to 10 is the usual mark: narrow the column, split it, or set the text larger', pg);
  }

  pages.forEach((pg, pi) => {
    const pnum = pi + 1, ref = pg.getAttribute('data-grid');
    if (!ref) return;
    const got = new Map(grids).get(ref) || { shown: ref }, g = got.grid;
    if (!g) { issues.push({ sev: 'warn', check: 'grid-missing', page: pnum, where: '', msg: 'the page declares data-grid="' + got.shown + '" but it cannot be read; run grid.mjs and point data-grid at its grid.json' }); return; }
    const pr = pg.getBoundingClientRect(), tol = px(1);
    const variant = g.spread ? (pg.classList.contains('left') ? 'left' : pg.classList.contains('right') ? 'right' : null) : 'single';
    if (!variant) { issues.push({ sev: 'warn', check: 'grid-missing', page: pnum, where: '', msg: 'the grid is for a spread, so the page needs class left or right' }); return; }
    const L = px(g.body.leading), B0 = px(g.firstBaseline);
    const cols = g.columns[variant].map(([a, b]) => [px(a), px(b)]);
    const xs = [0, pr.width, ...cols.flat()], tops = [0, ...g.fieldTops.map(px)], bottoms = [pr.height, ...g.fieldBottoms.map(px)];
    const on = (v, list) => list.some(x => Math.abs(v - x) <= tol);
    const offBase = y => { const d = ((y - B0) % L + L) % L; return Math.min(d, L - d); };
    const free = el => !!el.closest('[data-grid-free]');
    const ov = { page: pnum, cols, fieldTops: g.fieldTops.map(px), fieldBottoms: g.fieldBottoms.map(px), B0, L, W: pr.width, H: pr.height, bad: [] };
    overlay.push(ov);
    const mark = (el, check) => { const r = el.getBoundingClientRect(); ov.bad.push({ l: r.left - pr.left, t: r.top - pr.top, w: r.width, h: r.height, check }); };
    const st = { page: pnum, grid: ref, lines: 0, linesOnGrid: 0, blocks: 0, blocksOnColumns: 0, pictures: 0, picturesOnFields: 0 };
    const mine = textEls.filter(el => el.closest('.page') === pg && !free(el));

    // Baselines. Body-leading text: every line on the grid. Other leadings: a leading that comes back to the grid every
    // one, two or three of its own lines (6/12, 8/12, 18/12, 24/12 and so on), and at least one line on the grid.
    for (const el of mine) {
      const ls = lineCache.get(el); if (!ls.length) continue;
      const lh = parseFloat(getComputedStyle(el).lineHeight) || 0;
      st.lines += ls.length;
      const off = ls.filter(l => offBase(l.base - pr.top) > tol);
      st.linesOnGrid += ls.length - off.length;
      if (lh && Math.abs(lh - L) > 0.2 && ls.length > 1) {
        const mults = g.preset === 'swiss-editorial' ? [1, 2, 3, 4] : [1, 2, 3];
        const ok = mults.some(q => { const p = lh * q / L; return Math.abs(p - Math.round(p)) < 0.02; });
        if (!ok) { add('grid-leading', el, 'its leading is ' + (lh * PT).toFixed(2) + ' pt on a ' + (L * PT).toFixed(2) + ' pt grid, so its lines never come back to the baseline grid; use a leading that does (grid.mjs lists them)', pnum); mark(el, 'grid-leading'); continue; }
        if (off.length === ls.length) { add('grid-baseline', el, 'none of its lines sits on the baseline grid (the nearest is ' + (Math.min(...ls.map(l => offBase(l.base - pr.top))) * PT).toFixed(1) + ' pt off); put it on whole lines, for example with class sit', pnum); mark(el, 'grid-baseline'); }
        continue;
      }
      if (off.length) { add('grid-baseline', el, off.length + ' of ' + ls.length + ' lines sit off the baseline grid (by up to ' + (Math.max(...off.map(l => offBase(l.base - pr.top))) * PT).toFixed(1) + ' pt); spaces above it must be whole lines and its leading the grid leading', pnum); mark(el, 'grid-baseline'); }
    }
    // Columns: the content edges of each text block, and both edges of each picture, on a column edge (or the trim).
    const content = el => { const r = el.getBoundingClientRect(), cs = getComputedStyle(el); return { l: r.left + parseFloat(cs.paddingLeft) + parseFloat(cs.borderLeftWidth) - pr.left, r: r.right - parseFloat(cs.paddingRight) - parseFloat(cs.borderRightWidth) - pr.left }; };
    const pics = [...pg.querySelectorAll('img, svg, canvas, video, [data-art], .pic')].filter(el => visible(el) && !free(el) && !(el.parentElement && el.parentElement.closest('svg')) && !(el.matches('img, svg') && el.parentElement && el.parentElement.matches('.pic, [data-art]')) && !el.closest('table'));
    const blocks = new Set();
    for (const el of mine) { let b = el; while (b.parentElement && b.parentElement !== pg && !b.parentElement.classList.contains('ta') && content(b.parentElement).l === content(b).l && content(b.parentElement).r === content(b).r) b = b.parentElement; if (!b.closest('table') || b.matches('table')) blocks.add(b.closest('table') || b); }
    for (const el of blocks) {
      st.blocks++;
      // The edges that matter: the side the text is aligned to, and both sides of a block whose lines wrap (its width
      // is then a measure someone chose). A one-line block's free end is wherever its words end.
      const c = content(el), ls = lineCache.get(el) || [], al = getComputedStyle(el).textAlign, multi = ls.length > 1 || el.matches('table');
      const toL = /^(start|left|justify|-webkit-left)$/.test(al), toR = /^(end|right|justify|-webkit-right)$/.test(al);
      const badL = (toL || multi) && !on(c.l, xs), badR = (toR || multi) && !on(c.r, xs);
      if (!toL && !toR && !multi) { st.blocks--; continue; }
      if (!badL && !badR) { st.blocksOnColumns++; continue; }
      add('grid-column', el, 'its ' + (badL && badR ? 'left and right edges are' : badL ? 'left edge is' : 'right edge is') + ' off the column edges (' + (badL ? 'left at ' + (c.l * PT).toFixed(1) + ' pt' : '') + (badL && badR ? ', ' : '') + (badR ? 'right at ' + (c.r * PT).toFixed(1) + ' pt' : '') + ' from the page edge); set blocks on whole columns', pnum); mark(el, 'grid-column');
    }
    // Fields: a picture's top on a field top, its bottom on a field bottom, its sides on column edges; the trim counts.
    for (const el of pics) {
      st.pictures++;
      const r = el.getBoundingClientRect(), t = r.top - pr.top, b = r.bottom - pr.top, l = r.left - pr.left, rr = r.right - pr.left;
      const miss = []; if (!on(t, tops)) miss.push('top'); if (!on(b, bottoms)) miss.push('bottom'); if (!on(l, xs)) miss.push('left'); if (!on(rr, xs)) miss.push('right');
      if (!miss.length) { st.picturesOnFields++; continue; }
      add('grid-field', el, 'the picture\'s ' + miss.join(', ') + ' edge' + (miss.length > 1 ? 's miss' : ' misses') + ' the field edges; size pictures in whole fields (put them in a .pic on whole fields), or let them run to the trim', pnum); mark(el, 'grid-field');
    }
    stats.push(st);
  });
  return { issues, pages: stats, overlay };
})
