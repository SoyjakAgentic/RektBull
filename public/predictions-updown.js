/* The Predictions page's Up or Down card (docs/POLYMARKET.md, "Up or Down"): Polymarket's short crypto markets. RektBull
 * finds the open window and the next one and shows their prices, fees and rules; a bet is an ordinary Polymarket market
 * order, prepared by RektBull for the user's own Polymarket wallet, signed by their wallet and sent from this browser
 * (predictions.js). Coinbase's price is shown for reference only: Chainlink's 60-second average decides. */
(function () {
  'use strict';
  const RB = window.RB;
  const { el, say, api } = RB;
  const $ = id => document.getElementById(id);
  if (!$('updown-card')) return;
  const pm = () => RB.state.pm;
  const ud = { data: null, which: 'current', prepared: null, timer: null, tick: null, open: new Set() };
  const cents = p => (p === null || p === undefined ? '—' : `${Math.round(p * 1000) / 10}¢`);
  const usd = (v, d = 2) => (v === null || v === undefined ? '—' : `$${Number(v).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d })}`);
  const price = v => usd(v, v >= 100 ? 2 : v >= 1 ? 4 : 6);
  const time = iso => new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const msg = (m, k) => say('ud-msg', m, k);
  function left(iso) {
    const s = Math.max(0, Math.round((new Date(iso).getTime() - Date.now()) / 1000));
    const h = Math.floor(s / 3600); const m = Math.floor((s % 3600) / 60); const r = String(s % 60).padStart(2, '0');
    return h ? `${h}:${String(m).padStart(2, '0')}:${r}` : `${m}:${r}`;
  }
  const chosen = () => (ud.data ? ud.data[ud.which] : null);

  /** Polymarket's own taker fee at price p, as a share of what's paid: rate × (p × (1 − p))^exponent ÷ p. */
  const feePct = (f, p) => (f && p > 0 ? Math.round(f.rate * (p * (1 - p)) ** (f.exponent || 1) / p * 1000) / 10 : 0);

  /** RektBull's builder fee on a market order (it takes from the book), charged by Polymarket on fills only. */
  function builderFee() {
    const f = pm()?.config?.fee;
    return f ? `${f.taker_bps / 100}% of what fills, charged by Polymarket on fills only.` : 'shown when you prepare an order.';
  }

  function windowView(w, label) {
    const up = w.outcomes.find(o => o.name === 'Up'); const down = w.outcomes.find(o => o.name === 'Down');
    const ask = o => o?.best_ask ?? o?.price;
    const when = w.status === 'upcoming' ? `opens in ${left(w.starts_at)}` : w.status === 'ended' ? 'ended, waiting for Polymarket to resolve it' : `ends in ${left(w.ends_at)}`;
    const fee = w.platform_fee ? `Polymarket's fee on this market: ${w.platform_fee.rate * 100}% × price × (1 − price) a share, on orders that take from the book (${w.platform_fee.exponent && w.platform_fee.exponent !== 1 ? `to the power ${w.platform_fee.exponent}, ` : ''}about ${feePct(w.platform_fee, ask(up))}% of what you pay for Up at ${cents(ask(up))}, ${feePct(w.platform_fee, ask(down))}% for Down at ${cents(ask(down))}).` : 'Polymarket charges no fee of its own on this market.';
    const bookNote = w.outcomes.map(o => o.book_error).filter(Boolean)[0];
    return el('div', { class: 'tile' },
      el('div', {}, el('strong', {}, `${label}: ${time(w.starts_at)} to ${time(w.ends_at)}`), ' ', el('span', { class: 'tag', ...(w.status === 'ended' ? {} : { 'data-ud-left': w.status === 'upcoming' ? w.starts_at : w.ends_at, 'data-ud-status': w.status }) }, when)),
      el('div', { class: 'grid' },
        el('div', {}, el('div', { class: 'sub' }, 'Up'), el('strong', {}, cents(ask(up))), el('div', { class: 'small muted' }, up?.best_bid !== null && up?.best_bid !== undefined ? `bid ${cents(up.best_bid)}` : 'Gamma\'s last price')),
        el('div', {}, el('div', { class: 'sub' }, 'Down'), el('strong', {}, cents(ask(down))), el('div', { class: 'small muted' }, down?.best_bid !== null && down?.best_bid !== undefined ? `bid ${cents(down.best_bid)}` : 'Gamma\'s last price'))),
      el('p', { class: 'small muted' }, `${w.title}. ${w.accepting_orders ? `Smallest order ${w.min_order_size} shares; prices in ${w.tick_size} steps.` : 'Not accepting orders right now.'}${bookNote ? ` ${bookNote}` : ''}`),
      el('p', { class: 'small' }, fee, ` RektBull's builder fee comes on top: ${builderFee()}`),
      // Kept open across the 5-second refresh once the user opens it.
      el('details', { class: 'small', ...(ud.open.has(w.slug) ? { open: '' } : {}), ontoggle: e => (e.target.open ? ud.open.add(w.slug) : ud.open.delete(w.slug)) }, el('summary', {}, 'Polymarket\'s rules for this window'),
        el('p', {}, w.rules || 'Polymarket gave no rules text for this window.'),
        w.resolution_source ? el('p', {}, 'Resolution source: ', el('a', { href: w.resolution_source, target: '_blank', rel: 'noopener' }, w.resolution_source)) : '',
        el('p', {}, el('a', { href: w.url, target: '_blank', rel: 'noopener' }, 'This window on Polymarket'))));
  }

  function referenceView(r, tickerName) {
    const parts = [];
    if (r.now?.price) parts.push(`${tickerName} on Coinbase now: ${price(r.now.price)}`); else if (r.now?.error) parts.push(r.now.error);
    if (r.at_start?.price) parts.push(`when the window opened: ${price(r.at_start.price)}${r.change_pct !== undefined ? ` (${r.change_pct >= 0 ? '+' : ''}${r.change_pct}%)` : ''}`); else if (r.at_start?.error) parts.push(r.at_start.error);
    return el('div', {}, el('p', {}, parts.join(' · ')), el('p', { class: 'small muted' }, r.note));
  }

  function render() {
    const d = ud.data;
    if (!d) return;
    const tiles = [];
    if (d.current) tiles.push(windowView(d.current, 'This window'));
    else tiles.push(el('p', { class: 'muted' }, d.none));
    if (d.next) tiles.push(windowView(d.next, 'Next window'));
    tiles.push(referenceView(d.reference, d.ticker));
    const pick = el('div', { class: 'row small' }, 'Bet on ',
      ...['current', 'next'].filter(k => d[k]?.accepting_orders).map(k => el('label', {}, el('input', { type: 'radio', name: 'ud-which', value: k, ...(ud.which === k ? { checked: '' } : {}), onchange: () => { ud.which = k; clearPlan(); } }), k === 'current' ? ' this window' : ' the next window')));
    tiles.push(pick);
    tiles.push(el('p', { class: 'small' }, d.how_it_resolves), el('p', { class: 'small muted' }, `${d.not_advice} Source: ${d.source}, read at ${new Date(d.read_at).toLocaleTimeString()}.`));
    $('ud-window').replaceChildren(...tiles);
    const w = chosen();
    $('ud-bet').hidden = !w?.accepting_orders;
  }

  /** Counts down without reading again; a window that ends or opens is read afresh, once. */
  function countdown() {
    let reread = false;
    for (const n of document.querySelectorAll('[data-ud-left]')) {
      const iso = n.getAttribute('data-ud-left');
      if (new Date(iso).getTime() <= Date.now()) { reread = true; n.removeAttribute('data-ud-left'); }
      n.textContent = n.getAttribute('data-ud-status') === 'upcoming' ? `opens in ${left(iso)}` : `ends in ${left(iso)}`;
    }
    if (reread) load();
  }

  /** Reads the chosen coin and interval (the first time, the link's or Bitcoin's 15 minutes), filling the choices once. */
  async function load(first = false) {
    const q = new URLSearchParams(location.search);
    const coin = first ? q.get('coin') || 'btc' : $('ud-coin').value;
    const interval = first ? q.get('interval') || '15m' : $('ud-interval').value;
    try {
      const d = await api('GET', `/v1/polymarket/updown?coin=${encodeURIComponent(coin)}&interval=${encodeURIComponent(interval)}`);
      if (first) {
        $('ud-coin').replaceChildren(...d.choices.coins.map(x => el('option', { value: x.id }, `${x.name} (${x.ticker})`)));
        $('ud-interval').replaceChildren(...d.choices.intervals.map(x => el('option', { value: x.id }, x.label)));
        $('ud-coin').value = d.coin; $('ud-interval').value = d.interval;
      }
      const was = chosen()?.slug;
      ud.data = d;
      if (!d[ud.which]?.accepting_orders) ud.which = d.current?.accepting_orders ? 'current' : 'next';
      if (ud.prepared && chosen()?.slug !== was) clearPlan('The window changed: prepare the order again.');
      render();
      return true;
    } catch (err) {
      if (first && (q.get('coin') || q.get('interval'))) { history.replaceState(null, '', location.pathname); return load(true); } // a link's coin or interval that isn't offered
      $('ud-window').replaceChildren(el('p', { class: 'bad' }, `Polymarket's windows couldn't be read: ${err.message}`));
      $('ud-bet').hidden = true;
      return false;
    }
  }

  function clearPlan(why = '') {
    ud.prepared = null; $('ud-plan').hidden = true; $('ud-go').hidden = true;
    msg(why);
  }

  async function prepare(side) {
    try {
      if (!RB.signedIn()) throw new Error('Sign in with your wallet first (the button at the top right).');
      const w = chosen();
      if (!w?.accepting_orders) throw new Error('That window isn\'t accepting orders.');
      const o = w.outcomes.find(x => x.name === side);
      const p = ud.prepared = await api('POST', '/v1/polymarket/orders', { asset_id: o.asset_id, market_slug: w.slug, side: 'BUY', order_type: 'FAK', amount_usd: $('ud-usd').value });
      const s = p.summary;
      $('ud-plan').hidden = false;
      $('ud-plan').replaceChildren(
        el('p', {}, `Buy ${s.shares} "${side}" shares at up to ${cents(Number(s.price))}: about ${usd(s.notional_usd)}. If ${d().name} ends this window ${side === 'Up' ? 'at or above' : 'below'} where it began (by Chainlink's average), each share pays $1.`),
        el('p', { class: 'small' }, `Fees: ${p.fee.how}`),
        el('p', { class: 'small muted' }, `${p.not_advice} Signed by your wallet; sent from this browser to Polymarket (${p.send.note}).`));
      $('ud-go').hidden = false;
      msg('');
    } catch (err) { msg(err.message, 'bad'); }
  }
  const d = () => ud.data;

  async function go() {
    const p = ud.prepared;
    if (!p) return;
    try {
      $('ud-go').disabled = true;
      await pm().sendOrder(p, 'ud-msg');
      clearPlan();
      msg('Sent. Your position is under "Your positions" once Polymarket records it.', 'ok');
      pm().loadPositions?.();
    } catch (err) { msg(err.message, 'bad'); } finally { $('ud-go').disabled = false; }
  }

  async function init() {
    await load(true);
    for (const id of ['ud-coin', 'ud-interval']) $(id).addEventListener('change', () => { ud.which = 'current'; clearPlan(); load(); });
    $('ud-usd').addEventListener('input', () => clearPlan());
    $('ud-up').addEventListener('click', () => prepare('Up'));
    $('ud-down').addEventListener('click', () => prepare('Down'));
    $('ud-go').addEventListener('click', go);
    // Prices are read again every 5 seconds while the card is on screen (the API's per-visitor limit is shared with the
    // rest of the page); the clock ticks every second.
    let onScreen = true;
    if ('IntersectionObserver' in window) new IntersectionObserver(es => { onScreen = es.some(e => e.isIntersecting); }).observe($('updown-card'));
    ud.timer = setInterval(() => { if (!document.hidden && onScreen) load(!$('ud-coin').options.length); }, 5000);
    ud.tick = setInterval(countdown, 1000);
  }
  init();
})();
