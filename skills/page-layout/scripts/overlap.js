// overlap.js: runs inside the page; lists every piece of type set on a picture (marked data-overlap, or found
// overlapping art by checks.js) with its colour, size and line boxes, so render.mjs can test its contrast.
[...document.querySelectorAll('.page')].map(pg => { const pr = pg.getBoundingClientRect(); const out = [];
    const tags = 'p, h1, h2, h3, h4, h5, h6, span, li, blockquote, figcaption, div, b, strong, em, i, td, th, dt, dd';
    const els = new Set([...pg.querySelectorAll('[data-pl-on-art]'), ...[...pg.querySelectorAll('[data-overlap]')].flatMap(o => [o, ...o.querySelectorAll(tags)])]);
    for (const el of els) {
      if (!el.matches(tags) && !el.hasAttribute('data-pl-on-art')) continue;
      if (![...el.childNodes].some(n => n.nodeType === 3 && n.data.trim())) continue;
      const cs = getComputedStyle(el); if (cs.visibility === 'hidden' || cs.display === 'none') continue;
      const rects = [];
      for (const n of el.childNodes) { if (n.nodeType !== 3 || !n.data.trim()) continue; const r = document.createRange(); r.selectNodeContents(n);
        for (const q of r.getClientRects()) if (q.width > 2 && q.height > 2) rects.push({ l: q.left - pr.left, t: q.top - pr.top, w: q.width, h: q.height }); }
      if (!rects.length) continue;
      const m = cs.color.match(/[\d.]+/g).map(Number);
      if (m.length > 3 && m[3] === 0) continue;
      out.push({ text: el.textContent.trim().replace(/\s+/g, ' ').slice(0, 40), rgb: m.slice(0, 3), pt: parseFloat(cs.fontSize) * 0.75, bold: parseInt(cs.fontWeight) >= 600, rects });
    } return out; })
