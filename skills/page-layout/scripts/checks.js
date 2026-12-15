// checks.js: runs inside the rendered page (print media, isolated world) and returns faults a reader or printer would hit, as JSON.
// Injected by render.mjs with grids loaded from data-grid files. Units: CSS px (96 per inch); pt = px * 0.75. No check here judges style.
(grids => {
  const PT = 0.75;
  const gridMap = new Map(Array.isArray(grids) ? grids : []);
  const pages = [...document.querySelectorAll('.page')];
  const issues = [];
  const stats = { pages: [], presetPages: [], hasPreset: false, hasVisibleText: false };
  const desc = el => {
    if (!el || !el.tagName) return '';
    let s = el.tagName.toLowerCase();
    if (el.id) s += '#' + el.id;
    if (el.classList && el.classList.length && typeof el.className === 'string') s += '.' + [...el.classList].join('.');
    const t = (el.textContent || '').trim().replace(/\s+/g, ' ');
    return t ? s + ' "' + t.slice(0, 48) + (t.length > 48 ? '…' : '') + '"' : s;
  };
  const pageNo = el => pages.indexOf(el.closest('.page')) + 1;
  const add = (sev, check, el, msg) => issues.push({ sev, check, page: el ? pageNo(el) : 0, where: desc(el), msg });
  const visible = el => {
    const selfCs = getComputedStyle(el);
    if (selfCs.visibility === 'hidden' || selfCs.visibility === 'collapse') return false;
    for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
      const cs = cur === el ? selfCs : getComputedStyle(cur);
      if (cs.display === 'none' || parseFloat(cs.opacity) <= 0) return false;
    }
    return true;
  };
  const fs = el => parseFloat(getComputedStyle(el).fontSize);

  const gridOf = pg => {
    if (!pg) return null;
    const ref = pg.getAttribute('data-grid');
    return ref ? (gridMap.get(ref)?.grid || null) : null;
  };
  const isPresetPage = pg => {
    if (!pg) return false;
    const g = gridOf(pg);
    if (g && g.preset === 'swiss-editorial') return true;
    if (pg.classList.contains('se-page') || pg.getAttribute('data-preset') === 'swiss-editorial') return true;
    return getComputedStyle(pg).getPropertyValue('--se-preset').trim() === '1';
  };
  const presetSet = new Set();
  pages.forEach((pg, i) => {
    if (isPresetPage(pg)) {
      presetSet.add(pg);
      stats.presetPages.push(i + 1);
    }
  });
  stats.hasPreset = stats.presetPages.length > 0;

  const parseCssScale = val => {
    if (!val || val === 'none') return 1;
    const nums = val.trim().split(/\s+/).map(Number).filter(n => Number.isFinite(n));
    if (!nums.length) return 1;
    if (nums.length === 1) return Math.abs(nums[0]);
    return Math.min(Math.abs(nums[0]), Math.abs(nums[1]));
  };
  const parseTransformScale = val => {
    if (!val || val === 'none') return 1;
    try {
      const m = new DOMMatrixReadOnly(val);
      const sx = Math.hypot(m.m11, m.m12, m.m13);
      const sy = Math.hypot(m.m21, m.m22, m.m23);
      return Math.min(sx, sy);
    } catch {
      return 1;
    }
  };
  const effectiveScale = el => {
    let zoom = typeof el.currentCSSZoom === 'number' && Number.isFinite(el.currentCSSZoom) ? el.currentCSSZoom : 1;
    if (typeof el.currentCSSZoom !== 'number') {
      for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
        const z = parseFloat(getComputedStyle(cur).zoom);
        if (Number.isFinite(z) && z > 0) zoom *= z;
      }
    }
    let scaleProd = 1;
    for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
      const cs = getComputedStyle(cur);
      scaleProd *= parseTransformScale(cs.transform) * parseCssScale(cs.scale);
    }
    return zoom * scaleProd;
  };
  const bodyFloorPt = pg => {
    const g = gridOf(pg);
    if (g?.preset === 'swiss-editorial' && g?.body?.size > 0) return Math.max(12, g.body.size);
    if (pg.classList.contains('se-body-13')) return 13;
    return 12;
  };
  const overflowHint = (pg, overYpx) => {
    const g = gridOf(pg);
    const lead = g?.body?.leading > 0 ? g.body.leading : (pg.classList.contains('se-body-13') ? 18 : 16);
    const linesOver = Math.max(1, Math.ceil((overYpx * PT) / lead));
    return ' (~' + linesOver + ' grid line' + (linesOver === 1 ? '' : 's') + ' over; move the last ' + linesOver + ' line' + (linesOver === 1 ? '' : 's') + ' to a new .page)';
  };
  const countWords = text => (text || '').trim().split(/\s+/).filter(Boolean).length;

  function words(el) {
    const out = [];
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let n;
    while ((n = walker.nextNode())) {
      if (!n.parentElement || n.parentElement.closest('svg, style, script, title') || !visible(n.parentElement) || ownedByOther(el, n.parentElement)) continue;
      const re = /\S+/g; let m;
      while ((m = re.exec(n.data))) {
        const r = document.createRange();
        r.setStart(n, m.index); r.setEnd(n, m.index + m[0].length);
        const rects = [...r.getClientRects()].filter(q => q.width > 0.5 && q.height > 0.5);
        if (rects.length) out.push({ text: m[0], rects });
      }
    }
    return out;
  }
  function lines(el) {
    const ws = words(el), ls = [];
    let cur = null;
    for (const w of ws) for (const r of w.rects) {
      const newLine = !cur || Math.abs(r.top - cur.top) > Math.max(2, r.height * 0.4) && !(r.top > cur.top && r.top < cur.bottom - 2 && r.left >= cur.right - 1) || r.left < cur.right - 1 - r.height;
      if (newLine) { cur = { top: r.top, bottom: r.bottom, left: r.left, right: r.right, words: [] }; ls.push(cur); }
      cur.words.push(w.text);
      cur.right = Math.max(cur.right, r.right); cur.bottom = Math.max(cur.bottom, r.bottom); cur.left = Math.min(cur.left, r.left);
    }
    return { ws, ls };
  }
  const directText = el => [...el.childNodes].some(n => n.nodeType === 3 && n.data.trim());
  const isPureInline = el => /^(?:inline|contents)$/.test(getComputedStyle(el).display);
  const blockOf = nodeEl => {
    let cur = nodeEl;
    while (cur && cur !== document.body && isPureInline(cur)) cur = cur.parentElement;
    return cur || nodeEl;
  };
  const countVisibleWords = el => {
    const chunks = [];
    let lastBlock = null;
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
    let n;
    while ((n = walker.nextNode())) {
      if (n.nodeType === 1) {
        if (n.localName === 'br' && visible(n) && !n.closest('svg, style, script, title')) chunks.push(' ');
        continue;
      }
      const pe = n.parentElement;
      if (!pe || pe.closest('svg, style, script, title') || !visible(pe)) continue;
      const bl = blockOf(pe);
      if (lastBlock && bl !== lastBlock) chunks.push(' ');
      if (!/\S/.test(n.data)) {
        if (n.data) chunks.push(' ');
        lastBlock = bl;
        continue;
      }
      const r = document.createRange();
      r.selectNodeContents(n);
      if ([...r.getClientRects()].some(q => q.width > 0.5 && q.height > 0.5)) {
        chunks.push(n.data);
        lastBlock = bl;
      }
    }
    return countWords(chunks.join(''));
  };
  const hasInlineText = el => directText(el) || [...el.children].some(c => !c.matches('svg, style, script, title') && visible(c) && isPureInline(c) && hasInlineText(c));
  const baseTextEls = [...new Set([...document.querySelectorAll('.page p, .page h1, .page h2, .page h3, .page h4, .page h5, .page h6, .page li, .page figcaption, .page blockquote, .page dt, .page dd, .page td, .page th'),
    ...[...document.querySelectorAll('.page *')].filter(el => hasInlineText(el) && !isPureInline(el) && !el.closest('svg'))])]
    .filter(el => visible(el) && (el.textContent || '').trim() && !el.querySelector('p, h1, h2, h3, h4, li, blockquote'))
    .filter(el => directText(el) || ![...el.children].some(c => hasInlineText(c) && !isPureInline(c)));
  const textElSet = new Set(baseTextEls);
  for (const pg of pages) {
    const tw = document.createTreeWalker(pg, NodeFilter.SHOW_TEXT); let tn;
    while ((tn = tw.nextNode())) {
      if (!tn.data.trim()) continue;
      const pe = tn.parentElement;
      if (!pe || pe.closest('svg, style, script, title') || !visible(pe)) continue;
      let covered = false;
      for (let cur = pe; cur && cur !== pg.parentElement; cur = cur.parentElement) {
        if (textElSet.has(cur)) { covered = true; break; }
      }
      if (!covered) textElSet.add(pe);
    }
  }
  const textEls = [...textElSet];
  const ownedByOther = (root, nodeEl) => {
    for (let cur = nodeEl; cur && cur !== root; cur = cur.parentElement) if (textElSet.has(cur)) return true;
    return false;
  };

  stats.hasVisibleText = textEls.length > 0 || [...document.querySelectorAll('.page svg text')].some(t => visible(t) && (t.textContent || '').trim());

  const lineCache = new Map();
  for (const el of textEls) {
    const { ws, ls } = lines(el);
    lineCache.set(el, ls);
    if (!ls.length) continue;
    // A word cut in two with no hyphen: the reader sees two non-words.
    for (const w of ws) {
      const tops = new Set(w.rects.map(r => Math.round(r.top / 3)));
      if (tops.size < 2) continue;
      if (w.rects[0].height > w.rects[w.rects.length - 1].height * 1.8) continue;
      if (getComputedStyle(el).hyphens === 'auto' && !/anywhere|break-word/.test(getComputedStyle(el).overflowWrap + getComputedStyle(el).wordBreak)) continue;
      if (!w.text.includes('\u00AD') && !/[-–—/]/.test(w.text)) add('error', 'broken-word', el, 'word "' + w.text + '" is split across lines with no hyphen');
    }
    // Text too small to read. Inline spans count too: the smallest size in the block is the one tested.
    let size = fs(el) * PT;
    for (const s of el.querySelectorAll('*')) if (visible(s) && directText(s) && !ownedByOther(el, s)) size = Math.min(size, fs(s) * PT);
    if (size < 6.45) add('error', 'min-size', el, 'text at ' + size.toFixed(1) + ' pt; under 6.5 pt it does not print legibly');
  }
  for (const t of document.querySelectorAll('.page svg text')) {
    if (!visible(t) || !(t.textContent || '').trim() || typeof t.getScreenCTM !== 'function') continue;
    const m = t.getScreenCTM(); if (!m) continue;
    const ctmScale = Math.min(Math.hypot(m.a, m.b), Math.hypot(m.c, m.d));
    const size = parseFloat(getComputedStyle(t).fontSize) * ctmScale * PT;
    if (size < 6.45) add('error', 'min-size', t, 'chart or diagram text prints at ' + size.toFixed(1) + ' pt (its font size times the drawing\'s scale); under 6.5 pt it does not print legibly');
  }

  // A spread can be built as two pages that each hold the whole spread, shifted: then text cut off at one page's
  // inner edge prints on the other page. Text whose words are shown on another page counts as shown.
  const pageOf = el => el.closest('.page');
  const inPage = (el, pg) => { const pr = pg.getBoundingClientRect(); return (lineCache.get(el) || []).some(l => l.left >= pr.left - 1 && l.right <= pr.right + 1 && l.top >= pr.top - 1 && l.bottom <= pr.bottom + 1); };
  const keyOf = el => (el.textContent || '').replace(/\s+/g, ' ').trim();
  const shownOn = new Map();
  for (const el of textEls) { const pg = pageOf(el); if (pg && inPage(el, pg)) { const k = keyOf(el); if (!shownOn.has(k)) shownOn.set(k, new Set()); shownOn.get(k).add(pg); } }
  const shownElsewhere = el => [...(shownOn.get(keyOf(el)) || [])].some(pg => pg !== pageOf(el));

  // Overset: a box that clips must hold its content, or the reader loses words.
  for (const el of document.querySelectorAll('.page, .page *')) {
    if (!visible(el) || el.closest('svg')) continue;
    const cs = getComputedStyle(el);
    if (!/hidden|clip/.test(cs.overflow + cs.overflowX + cs.overflowY) && !el.hasAttribute('data-frame')) continue;
    if (!el.textContent.trim() && !el.matches('.page')) continue;
    const r = el.getBoundingClientRect();
    let overX = 0, overY = 0;
    for (const t of textEls) if (el.contains(t) && !shownElsewhere(t)) for (const l of lineCache.get(t) || []) {
      const inset = (l.bottom - l.top) * 0.22;
      overY = Math.max(overY, l.bottom - inset - r.bottom - 1, r.top - l.top - inset - 1);
      overX = Math.max(overX, l.right - r.right - 1, r.left - l.left - 1);
    }
    if (!el.matches('.page')) {
      overY = Math.max(overY, el.scrollHeight - el.clientHeight - 2);
      overX = Math.max(overX, el.scrollWidth - el.clientWidth - 2);
    }
    const over = Math.max(overX, overY);
    if (over > 1) {
      const pg = el.matches('.page') ? el : pageOf(el);
      const hint = pg && presetSet.has(pg) && overY > 1 ? overflowHint(pg, overY) : '';
      add('error', 'overset', el, 'text runs ' + (over * PT).toFixed(1) + ' pt past the box that clips it, so some of it is hidden' + hint);
    }
  }

  // Grid and flex items whose content runs past their area or box land on what sits below or beside them (a flex
  // item squeezed by flex: 1 and min-height: 0 keeps its height while its content spills out).
  for (const el of document.querySelectorAll('.page *')) {
    const p = el.parentElement; if (!p || !visible(el) || el.closest('svg')) continue;
    const pd = getComputedStyle(p).display;
    if (!/grid|flex/.test(pd)) continue;
    const flex = /flex/.test(pd);
    const r0 = el.getBoundingClientRect(); if (r0.height < 2) continue;
    let bottom = r0.bottom, right = r0.right;
    for (const t of textEls) if (el.contains(t)) for (const l of lineCache.get(t) || []) { const inset = (l.bottom - l.top) * 0.22; bottom = Math.max(bottom, l.bottom - inset); right = Math.max(right, l.right); }
    const overY = bottom - r0.bottom, overX = right - r0.right, over = Math.max(overX, overY);
    if (over > 2) {
      const pg = pageOf(el);
      const hint = pg && presetSet.has(pg) && overY > 2 ? overflowHint(pg, overY) : '';
      add('error', 'area-overflow', el, 'content runs ' + (over * PT).toFixed(1) + ' pt past its ' + (flex ? 'flex box' : 'grid area') + ' and onto whatever sits below or beside it' + hint);
    }
  }

  // Swiss editorial preset guards (auto-activated by grid.json preset, --se-preset: 1, .se-page, or data-preset).
  const isSecondaryRole = el => !!el.closest('.se-note, .se-caption, .se-meta, .se-denom, .se-kicker, .se-time, .se-folio, .se-running-head, .se-attribution, .se-decision-label, .se-table, h1, h2, h3, h4, h5, h6, .se-display, .se-title, .se-subhead, figcaption, th');
  for (const pg of pages) {
    if (!presetSet.has(pg)) continue;
    const floor = bodyFloorPt(pg);
    const pgTextEls = textEls.filter(el => pageOf(el) === pg);

    for (const el of pgTextEls) {
      const sc = effectiveScale(el);
      let minEffPt = fs(el) * PT * sc;
      for (const s of el.querySelectorAll('*')) {
        if (s.closest('svg') || s.matches('style, script, title')) continue;
        if (visible(s) && directText(s) && !ownedByOther(el, s)) minEffPt = Math.min(minEffPt, fs(s) * PT * effectiveScale(s));
      }

      // Reject data-fit on running prose.
      const isRunningProse = !!el.closest('p, li, blockquote, dd, .se-body') && !el.closest('.se-display, .se-title, .se-subhead, h1, h2, h3, h4, h5, h6');
      if (isRunningProse && (el.hasAttribute('data-fit') || !!el.closest('[data-fit]'))) {
        add('error', 'preset-shrink', el, 'running prose uses data-fit (' + minEffPt.toFixed(1) + ' pt vs body floor ' + floor + ' pt); remove data-fit and reflow overflow onto a new .page');
      }

      // Reject CSS transform/scale/zoom shrinking anywhere on preset pages.
      if (sc < 0.98) {
        add('error', 'preset-shrink', el, 'effective scale is ' + sc.toFixed(2) + ' (' + minEffPt.toFixed(1) + ' pt vs scale 1.00 / body floor ' + floor + ' pt) via CSS scale, transform, or zoom; remove scaling and reflow overflow onto a new .page');
      } else {
        // Reject direct font-size shrinking on body prose (p, li, blockquote, td outside .se-table, dd, .ta prose, or any element inside .se-body/.se-decision/.se-explanation/.se-event/.se-evidence-block).
        const isBodyProse = !!el.closest('p, li, blockquote, td, dd, .ta, .se-body, .se-decision, .se-explanation, .se-event, .se-evidence-block') && !isSecondaryRole(el);
        if (isBodyProse && minEffPt < floor - 0.1) {
          add('error', 'preset-shrink', el, 'body prose prints at ' + minEffPt.toFixed(1) + ' pt (below preset body floor ' + floor + ' pt); keep body prose at ' + floor + ' pt and reflow overflow onto a new .page');
        }
      }

      // Phone-width legibility floor (>= 8.5 pt; >= 8.0 pt for .se-folio).
      const phoneFloor = el.closest('.se-folio') ? 8.0 : 8.5;
      if (minEffPt < phoneFloor - 0.05) {
        add('error', 'preset-phone-size', el, 'text prints at ' + minEffPt.toFixed(1) + ' pt (floor ' + phoneFloor.toFixed(1) + ' pt for 390 px phone legibility); raise font size or remove scaling');
      }
    }

    // Reject .se-note blocks exceeding 30 words (prevents hiding body prose inside 9/12 notes).
    for (const note of pg.querySelectorAll('.se-note')) {
      if (!visible(note) || (note.parentElement && note.parentElement.closest('.se-note'))) continue;
      const wc = countWords(note.textContent);
      if (wc > 30) {
        const notePt = fs(note) * PT * effectiveScale(note);
        add('error', 'preset-shrink', note, '.se-note block has ' + wc + ' words (cap 30 words at ' + notePt.toFixed(1) + ' pt; body floor ' + floor + ' pt); promote running prose to body scale and reflow onto a new .page');
      }
    }

    // Check SVG <text> on preset pages for >= 8.5 pt phone legibility and CSS scale shrinking.
    for (const svg of pg.querySelectorAll('svg')) {
      if (!visible(svg)) continue;
      const sc = effectiveScale(svg);
      if (sc < 0.98) {
        add('error', 'preset-shrink', svg, 'SVG effective CSS scale is ' + sc.toFixed(2) + ' (< 1.00); size the graphic to its grid field instead of shrinking with CSS scale or zoom');
      }
    }
    for (const t of pg.querySelectorAll('svg text')) {
      if (!visible(t) || !(t.textContent || '').trim() || typeof t.getScreenCTM !== 'function') continue;
      const m = t.getScreenCTM(); if (!m) continue;
      const ctmScale = Math.min(Math.hypot(m.a, m.b), Math.hypot(m.c, m.d));
      const effPt = parseFloat(getComputedStyle(t).fontSize) * ctmScale * PT;
      if (effPt < 8.45) {
        add('error', 'preset-phone-size', t, 'chart or diagram text prints at ' + effPt.toFixed(1) + ' pt (floor 8.5 pt for 390 px phone legibility); raise SVG label size to at least 8.5 pt at printed scale');
      }
    }
  }

  // Mode guard: Memo requires a visible .se-decision (>= 10 words, non-empty box) starting in the upper half of Page 1 (defeats non-preset cover-before-memo bypass).
  if (pages.length && pages.some(p => presetSet.has(p) && p.classList.contains('se-mode-memo'))) {
    const pg = pages[0];
    const ta = pg.querySelector('.ta') || pg;
    const taRect = ta.getBoundingClientRect();
    const halfY = taRect.top + taRect.height * 0.5;
    const decs = [...pg.querySelectorAll('.se-decision')].filter(el => {
      if (!visible(el)) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    });
    if (!decs.length) {
      add('error', 'preset-mode-memo', pg, 'missing visible .se-decision on Page 1 (expected >= 10 words starting in the upper half of .ta); open the memo with the decision on Page 1 and no cover');
    } else {
      const dec = decs[0];
      const wc = countVisibleWords(dec);
      const dr = dec.getBoundingClientRect();
      if (wc < 10) {
        add('error', 'preset-mode-memo', dec, '.se-decision has ' + wc + ' words (minimum 10 words); state the decision directly in the upper half of Page 1');
      }
      if (dr.top >= halfY) {
        add('error', 'preset-mode-memo', dec, '.se-decision starts at ' + ((dr.top - taRect.top) * PT).toFixed(1) + ' pt from top of .ta (must start above ' + (taRect.height * 0.5 * PT).toFixed(1) + ' pt upper-half mark); place the decision first on Page 1 with no cover');
      }
    }
  }

  // Rules drawn with ::before or ::after are invisible to the collision test, so test them against each line of text.
  for (const el of document.querySelectorAll('.page *')) {
    if (!visible(el)) continue;
    for (const pseudo of ['::before', '::after']) {
      const ps = getComputedStyle(el, pseudo);
      if (ps.content === 'none' || ps.position !== 'absolute') continue;
      const bw = parseFloat(ps.borderTopWidth) || 0, hh = parseFloat(ps.height) || 0;
      if (!(bw > 0 || (hh > 0 && hh < 6 && ps.backgroundColor !== 'rgba(0, 0, 0, 0)'))) continue;
      const box = el.getBoundingClientRect();
      const y = box.top + (parseFloat(ps.top) || 0), h = bw || hh;
      const R = { y, h, left: box.left + (parseFloat(ps.left) || 0), right: box.right - (parseFloat(ps.right) || 0) };
      let hit = null;
      for (const t of textEls) { if (t.closest('.page') !== el.closest('.page')) continue;
        for (const l of lineCache.get(t) || []) { const inset = (l.bottom - l.top) * 0.3; if (Math.min(l.right, R.right) - Math.max(l.left, R.left) > 2 && R.y + R.h > l.top + inset && R.y < l.bottom - inset) { hit = t; break; } }
        if (hit) break; }
      if (hit) add('error', 'rule-strike', el, 'a rule drawn by ' + pseudo + ' runs through the text of ' + desc(hit));
    }
  }

  pages.forEach((pg, i) => {
    const pr = pg.getBoundingClientRect();
    const info = { page: i + 1, widthIn: +(pr.width / 96).toFixed(3), heightIn: +(pr.height / 96).toFixed(3) };
    const safety = 0.125 * 96;
    const blocks = [];
    for (const el of textEls.filter(e => e.closest('.page') === pg)) {
      const rects = (lineCache.get(el) || []).map(l => { const inset = (l.bottom - l.top) * 0.22; return { left: l.left, right: l.right, top: l.top + inset, bottom: l.bottom - inset }; });
      if (rects.length) blocks.push({ el, rects });
      const twin = shownElsewhere(el);
      for (const r of rects) {
        if (twin && (r.right < pr.left || r.left > pr.right || r.left < pr.left + safety || r.right > pr.right - safety) && r.top >= pr.top + safety && r.bottom <= pr.bottom - safety) continue;
        if (r.right < pr.left || r.left > pr.right || r.bottom < pr.top || r.top > pr.bottom) { add('error', 'off-page', el, 'text sits outside the page and will not print'); break; }
        if (r.left < pr.left + safety || r.right > pr.right - safety || r.top < pr.top + safety || r.bottom > pr.bottom - safety) { add('error', 'trim-safety', el, 'text within 0.125 in of the trim (or past it); the guillotine can cut it off'); break; }
      }
    }
    for (const el of pg.querySelectorAll('img, svg, canvas, video, [data-art]')) {
      if (!visible(el) || el.closest('svg') && el.tagName.toLowerCase() !== 'svg') continue;
      const r = el.getBoundingClientRect(); if (r.width < 2 || r.height < 2) continue;
      blocks.push({ el, rects: [r], art: true });
    }
    const coveredEls = new Set();
    const inter = (a, b) => { const w = Math.min(a.right, b.right) - Math.max(a.left, b.left), h = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top); return w > 2 && h > 1.5 ? w * h : 0; };
    for (let a = 0; a < blocks.length; a++) for (let b = a + 1; b < blocks.length; b++) {
      const A = blocks[a], B = blocks[b];
      if (A.el.contains(B.el) || B.el.contains(A.el)) continue;
      if (A.art && B.art) continue;
      let hit = 0;
      for (const ra of A.rects) for (const rb of B.rects) hit = Math.max(hit, inter(ra, rb));
      if (hit <= 4) continue;
      // Type on a picture is a choice, not a fault: it gets the contrast test instead (render.mjs, overlap.js).
      if (A.art || B.art) {
        // Unless the picture is painted over the type: then the reader never sees those words.
        const T = A.art ? B : A, R = A.art ? A : B;
        let covered = false;
        for (const rt of T.rects) for (const rr of R.rects) { if (covered || !inter(rt, rr)) continue;
          const x = (Math.max(rt.left, rr.left) + Math.min(rt.right, rr.right)) / 2, y = (Math.max(rt.top, rr.top) + Math.min(rt.bottom, rr.bottom)) / 2;
          const top = document.elementFromPoint(x, y); if (top && (R.el === top || R.el.contains(top)) && !T.el.contains(top)) covered = true; }
        if (covered && coveredEls.has(T.el)) continue;
        if (covered) { coveredEls.add(T.el); add('error', 'covered', T.el, 'a picture is painted over this text (' + desc(R.el) + '), so some of its words are hidden; move one of them or put the text above it'); continue; }
        T.el.setAttribute('data-pl-on-art', ''); continue;
      }
      add('error', 'collision', A.el, 'overlaps ' + desc(B.el));
    }
    stats.pages.push(info);
  });

  for (const img of document.querySelectorAll('.page img')) {
    if (!visible(img)) continue;
    const r = img.getBoundingClientRect();
    if (!img.naturalWidth) { const src = img.getAttribute('src') || ''; add('error', 'image-missing', img, 'image did not load: ' + (src.startsWith('data:') ? 'an inline data: image' : src.replace(/[?#].*$/, '').replace(/\/\/[^/@]*@/, '//'))); continue; }
    const cs = getComputedStyle(img);
    const nat = img.naturalWidth / img.naturalHeight, box = r.width / r.height;
    if ((cs.objectFit === 'fill' || cs.objectFit === '') && Math.abs(nat / box - 1) > 0.02) add('error', 'image-stretched', img, 'image is stretched out of its proportions; use object-fit: cover (crop) or contain');
    if (/\.svg(\?|$)/i.test(img.currentSrc || '')) continue;
    let shownW = img.naturalWidth;
    if (cs.objectFit === 'cover') shownW = nat > box ? img.naturalHeight * box : img.naturalWidth;
    const ppi = shownW / (r.width / 96);
    if (ppi < 120) add('error', 'image-ppi', img, 'image prints at ' + Math.round(ppi) + ' ppi; under 120 it is visibly soft');
  }

  const loaded = new Set([...document.fonts].filter(f => f.status === 'loaded').map(f => f.family.replace(/["']/g, '')));
  const families = new Map();
  for (const el of [...textEls, ...document.querySelectorAll('.page svg text')]) {
    if (!visible(el) || !(el.textContent || '').trim()) continue;
    const fam = getComputedStyle(el).fontFamily.split(',')[0].trim().replace(/["']/g, '');
    families.set(fam, (families.get(fam) || 0) + 1);
    if (!loaded.has(fam)) add('error', 'font-fallback', el, 'font "' + fam + '" is not a loaded webfont, so the page is set in whatever the machine has; use a face from assets/fonts.css or load your own static font file');
  }
  stats.families = Object.fromEntries(families);
  const seen = new Set();
  const dedup = issues.filter(x => { const k = x.check + x.page + x.where + x.msg; if (seen.has(k)) return false; seen.add(k); return true; });
  return { issues: dedup, stats };
})
