/* RektBull's candle charts (docs/CHARTS.md): drawn on the page, as SVG, from the figures RektBull's API reads from each
 * venue; no third-party frame or script. Used by the token page and the perps pages (Hyperliquid, Aster, GMX).
 *
 *   RBChart.draw(plot, rows, opts)   draws candles [[time (s), open, high, low, close, volume]] into a .plot element,
 *                                    with the user's lines (entry, liquidation, stop-loss, take-profit, orders).
 *   RBChart.mount(box, opts)         a live chart: candle sizes, refreshed while the page is in view, the last
 *                                    candle moved by the page's own live price between reads, and its source. The
 *                                    perps pages read /v1/charts/:venue/candles; the Trade desk names its own path
 *                                    (the token page's candles) and sizes. */
(function (root) {
  'use strict';
  const NS = 'http://www.w3.org/2000/svg';
  const W = 1000; const H = 260; const PAD = 10;
  const plainPrice = v => (v === null || v === undefined ? '–' : Number(v).toLocaleString('en-US', { maximumSignificantDigits: 6 }));
  const KINDS = { entry: 'Entry', liq: 'Liquidation', stop: 'Stop-loss', tp: 'Take-profit', order: 'Order' };

  function node(tag, attrs = {}, ...kids) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v === null || v === undefined || v === false) continue;
      if (k === 'class') e.className = v;
      else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
      else e.setAttribute(k, v === true ? '' : v);
    }
    for (const k of kids.flat()) if (k !== null && k !== undefined && k !== false) e.append(k);
    return e;
  }

  /**
   * opts: { when(t) -> text, price(v) -> text, tip(row) -> text (the hover line), lines: [{ price, kind, label? }],
   *         label: what the chart shows, for screen readers }.
   * Lines outside the candles' range sit on the edge they're beyond, with an arrow; the scale stays the candles'.
   */
  function draw(plot, rows, opts = {}) {
    const price = opts.price || plainPrice;
    const when = opts.when || (t => new Date(t * 1000).toLocaleString());
    const lines = (opts.lines || []).filter(l => Number.isFinite(Number(l.price)) && Number(l.price) > 0);
    const lo = Math.min(...rows.map(r => r[3])); const hi = Math.max(...rows.map(r => r[2])); const span = hi - lo || hi || 1;
    const step = (W - 2 * PAD) / rows.length;
    const x = i => PAD + (i + 0.5) * step;
    const y = v => PAD + (1 - (v - lo) / span) * (H - 2 * PAD);
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`); svg.setAttribute('preserveAspectRatio', 'none'); svg.setAttribute('aria-hidden', 'true');
    const mk = (tag, attrs) => { const e = document.createElementNS(NS, tag); for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v); svg.append(e); return e; };
    for (const f of [0, 0.5, 1]) mk('line', { x1: 0, x2: W, y1: PAD + f * (H - 2 * PAD), y2: PAD + f * (H - 2 * PAD), class: 'grid' });
    const body = Math.max(1, step * 0.6);
    rows.forEach(([, o, h, l, c], i) => {
      const cls = c >= o ? 'up' : 'down';
      mk('line', { x1: x(i), x2: x(i), y1: y(h), y2: y(l), class: `wick ${cls}` });
      const top = y(Math.max(o, c)); const bottom = y(Math.min(o, c));
      mk('rect', { x: x(i) - body / 2, y: top, width: body, height: Math.max(1, bottom - top), class: `body ${cls}` });
    });
    // Each line's label sits in a gutter right of the candles (so it never covers the newest ones), pushed apart from
    // its neighbours so none overlap; the line itself stays at its price.
    const marks = lines.map(l => {
      const p = Number(l.price);
      const edge = p > hi ? 'above' : p < lo ? 'below' : null;
      const at = edge === 'above' ? PAD : edge === 'below' ? H - PAD : y(p);
      if (!edge) mk('line', { x1: 0, x2: W, y1: at, y2: at, class: `level ${l.kind || ''}` });
      return { l, p, edge, at: (at / H) * 100 };
    }).sort((a, b) => a.at - b.at);
    const GAP = 13; // per cent of the height: a two-line label
    for (let i = 1; i < marks.length; i++) marks[i].at = Math.max(marks[i].at, marks[i - 1].at + GAP);
    if (marks.length) marks[marks.length - 1].at = Math.min(marks[marks.length - 1].at, 100);
    for (let i = marks.length - 2; i >= 0; i--) marks[i].at = Math.min(marks[i].at, marks[i + 1].at - GAP, 100 - GAP * (marks.length - 1 - i));
    const tags = marks.map(({ l, p, edge, at }) => node('span', { class: `lvl ${l.kind || ''}${edge ? ' off' : ''}`, style: `top:${Math.max(0, at)}%` },
      `${l.label || KINDS[l.kind] || 'Line'} `, node('b', {}, `${price(p)}${edge === 'above' ? ' ↑' : edge === 'below' ? ' ↓' : ''}`)));
    plot.classList.toggle('has-lines', tags.length > 0);
    const cross = mk('line', { y1: 0, y2: H, class: 'cross', visibility: 'hidden' });
    plot.replaceChildren(svg);
    for (const f of [0, 0.5, 1]) plot.append(node('span', { class: 'ylab', style: `top:${((PAD + f * (H - 2 * PAD)) / H) * 100}%` }, price(hi - f * span)));
    plot.append(...tags);
    const tip = node('div', { class: 'tip', hidden: true }); plot.append(tip);
    let at = rows.length - 1;
    const show = i => {
      at = Math.max(0, Math.min(rows.length - 1, i));
      cross.setAttribute('x1', x(at)); cross.setAttribute('x2', x(at)); cross.setAttribute('visibility', 'visible');
      const [t, o, h, l, c] = rows[at];
      tip.textContent = opts.tip ? opts.tip(rows[at]) : `${when(t)} · open ${price(o)} · high ${price(h)} · low ${price(l)} · close ${price(c)}`;
      tip.style.left = `${Math.min(55, Math.max(0, (x(at) / W) * 100 - 20))}%`; tip.hidden = false;
    };
    const hide = () => { cross.setAttribute('visibility', 'hidden'); tip.hidden = true; };
    plot.onpointermove = e => { const r = svg.getBoundingClientRect(); show(Math.floor(((e.clientX - r.left) / r.width * W - PAD) / step)); };
    plot.onpointerleave = hide;
    plot.onblur = hide;
    plot.onkeydown = e => {
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') { e.preventDefault(); show(at + (e.key === 'ArrowLeft' ? -1 : 1)); }
    };
    const said = lines.length ? ` Marked: ${lines.map(l => `${l.label || KINDS[l.kind] || 'line'} at ${price(l.price)}`).join(', ')}.` : '';
    plot.setAttribute('aria-label', `${opts.label || 'The price'} from ${when(rows[0][0])} to ${when(rows[rows.length - 1][0])}: from ${price(rows[0][1])} to ${price(rows[rows.length - 1][4])}, between ${price(lo)} and ${price(hi)}.${said} Arrow keys step through the candles.`);
    return { lo, hi };
  }

  /* ── a perps chart ── */

  const SIZES = [['1m', '1 min'], ['5m', '5 min'], ['15m', '15 min'], ['1h', '1 hour'], ['4h', '4 hours'], ['1d', '1 day']];
  const SECONDS = { '1m': 60, '5m': 300, '15m': 900, '1h': 3600, '4h': 14400, '1d': 86400 };
  // Read again as often as the server keeps a read (src/charts/candles.js, CACHE_SECONDS).
  const EVERY = { '1m': 15000, '5m': 30000, '15m': 60000, '1h': 120000, '4h': 300000, '1d': 600000 };
  const SIZE_KEY = 'rb_chart_size';

  /**
   * box: an empty element. opts: { venue: 'hyperliquid' | 'aster' | 'gmx', market() -> the market's name for the
   * chart API (or null), title() -> heading text, lines() -> [{ price, kind, label? }], live() -> the page's latest
   * price for the market (or null), api: RB.api, volume(v, unit) -> text }.
   * Returns { load(), redraw(), tick() }: load() reads the candles (say on a market change), redraw() redraws them
   * (new lines), tick() moves the last candle to live() (after the page's own price refresh).
   */
  function mount(box, opts) {
    const sizes = opts.sizes ? SIZES.filter(([s]) => opts.sizes.includes(s)) : SIZES;
    const every = { ...EVERY, ...(opts.every || {}) };
    const path = opts.path || ((market, s) => `/v1/charts/${opts.venue}/candles?market=${encodeURIComponent(market)}&size=${s}`);
    let size = sizes.some(([s]) => s === localStorage.getItem(SIZE_KEY)) ? localStorage.getItem(SIZE_KEY) : '1h';
    let rows = []; let meta = null; let shownFor = null; let seq = 0; let timer = null;
    // What's selected, as one key: the market and the size, and whatever else opts.key() adds (the Trade desk's network:
    // the same address on two networks is two tokens). A chart is only ever shown under the key it was read for.
    const selected = () => `${opts.key ? opts.key() : opts.market()}:${size}`;
    const title = node('h3', {});
    const buttons = sizes.map(([s, label]) => node('button', { type: 'button', 'data-size': s, 'aria-pressed': String(s === size), onclick: () => {
      size = s; localStorage.setItem(SIZE_KEY, s);
      for (const b of buttons) b.setAttribute('aria-pressed', String(b.dataset.size === s));
      load(); schedule();
    } }, label));
    const plot = node('div', { class: 'plot candles', tabindex: '0', role: 'img', 'aria-label': 'The market\'s price in candles' });
    const from = node('span', {}); const range = node('span', {}); const to = node('span', {});
    const msg = node('p', { class: 'msg' }); const src = node('p', { class: 'source' });
    box.classList.add('chart');
    box.replaceChildren(node('div', { class: 'chart-head' }, title, node('div', { class: 'row filters seg', role: 'group', 'aria-label': 'Candle size' }, buttons)),
      plot, node('div', { class: 'axis-x small muted' }, from, range, to), msg, src);
    const say = (text, cls) => { msg.textContent = text || ''; msg.className = `msg${cls ? ' ' + cls : ''}`; };
    const when = t => new Date(t * 1000).toLocaleString(undefined, size === '1d' ? { month: 'short', day: 'numeric' } : { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
    const volume = v => (v === null || v === undefined ? '' : (meta?.volume || opts.volume) === 'usd' ? ` · $${Math.round(v).toLocaleString('en-US')} traded`
      : (meta?.volume || opts.volume) === 'base' ? ` · ${Number(v).toLocaleString('en-US', { maximumSignificantDigits: 5 })} traded` : '');

    /** Takes the candles, their axis and source off the page (and out of memory), so nothing read for another selection stays. */
    function clear() {
      rows = []; shownFor = null; plot.replaceChildren(); from.textContent = ''; to.textContent = ''; range.textContent = ''; src.textContent = '';
    }
    function redraw() {
      const market = opts.market();
      title.textContent = opts.title ? opts.title() : market ? `${market} price` : 'Price';
      if (shownFor !== null && shownFor !== selected()) { clear(); say(''); } // the selection changed: its candles aren't these
      if (!rows.length) return;
      draw(plot, rows, {
        when, label: `${market}'s price`, lines: opts.lines ? opts.lines(rows[rows.length - 1][4]) : [],
        tip: ([t, o, h, l, c, v]) => `${when(t)} · open ${plainPrice(o)} · high ${plainPrice(h)} · low ${plainPrice(l)} · close ${plainPrice(c)}${volume(v)}`,
      });
      from.textContent = when(rows[0][0]);
      to.textContent = `${when(rows[rows.length - 1][0])}: ${plainPrice(rows[rows.length - 1][4])}`;
      range.textContent = 'Scale: the period\'s low to high, not from zero';
    }
    async function load({ quiet = false } = {}) {
      const market = opts.market();
      const key = selected();
      const mine = ++seq;
      if (shownFor !== key) clear(); // another selection's candles never wait beside this one
      if (!market) {
        clear();
        return say(opts.empty ? opts.empty() : 'Pick a market to see its chart.');
      }
      if (!quiet || shownFor !== key) say('Reading its price history…');
      try {
        const out = await opts.api('GET', path(market, size));
        if (mine !== seq || key !== selected()) return; // a newer read has started, or the selection has moved on
        meta = out;
        src.textContent = `Source: ${out.source}${out.as_of ? `, read ${new Date(out.as_of).toLocaleTimeString()}` : ''}.${opts.live ? ' Between reads, the last candle follows the price this page shows.' : ''}`;
        if (out.not_checked || out.candles.length < 2) {
          const source = src.textContent;
          clear(); src.textContent = source;
          return say(out.not_checked ? `No chart: ${out.not_checked}` : 'Not enough trading yet to draw a chart.');
        }
        rows = out.candles.map(r => r.slice());
        shownFor = key;
        say(out.stale ? `These are the last candles read: ${out.stale_why}.` : '');
        tick();
      } catch (err) {
        if (mine !== seq || key !== selected()) return;
        if (shownFor !== key) clear(); // a failed read for a new selection leaves no old chart behind it
        say(err.message, 'bad');
      }
    }
    /** Moves the last candle to the page's latest price, or starts the next one once its time has come. */
    function tick() {
      const p = opts.live ? Number(opts.live()) : NaN;
      if (rows.length && Number.isFinite(p) && p > 0 && shownFor === selected()) {
        const sec = SECONDS[size];
        const now = Math.floor(Date.now() / 1000);
        let lastRow = rows[rows.length - 1];
        if (now >= lastRow[0] + sec) {
          rows.push([Math.floor(now / sec) * sec, lastRow[4], lastRow[4], lastRow[4], lastRow[4], null]);
          if (rows.length > 150) rows.shift();
          lastRow = rows[rows.length - 1];
        }
        lastRow[4] = p; lastRow[2] = Math.max(lastRow[2], p); lastRow[3] = Math.min(lastRow[3], p);
      }
      redraw();
    }
    function schedule() {
      clearInterval(timer);
      if (document.visibilityState === 'visible') timer = setInterval(() => load({ quiet: true }), every[size]);
    }
    document.addEventListener('visibilitychange', () => { schedule(); if (document.visibilityState === 'visible') load({ quiet: true }); });
    schedule();
    return { load, redraw, tick };
  }

  root.RBChart = { draw, mount, SIZES, KINDS };
})(typeof window !== 'undefined' ? window : globalThis);
