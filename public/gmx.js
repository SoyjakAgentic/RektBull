/* RektBull GMX page (docs/GMX.md): GMX v2's perp markets on Arbitrum, and trading them from the user's own wallet.
 * RektBull prepares each order (POST /v1/gmx/orders); the wallet sends it to GMX's contracts. Nothing here signs
 * anything but what the wallet shows. */
(function () {
  'use strict';
  const { RB } = window;
  const { el, say, api, short } = RB;
  const $ = id => document.getElementById(id);
  const st = { config: null, markets: [], byMarket: new Map(), wallet: null, timer: null };
  const usdFmt = v => (v === null || v === undefined || Number.isNaN(Number(v)) ? '–' : `$${Number(v).toLocaleString('en-US', { maximumFractionDigits: Math.abs(v) >= 100 ? 0 : 2 })}`);
  const price = v => (v === null || v === undefined ? '–' : Number(v).toLocaleString('en-US', { maximumSignificantDigits: 6 }));
  const signed = v => (v === null || v === undefined ? '–' : `${v >= 0 ? '+' : '−'}${usdFmt(Math.abs(v))}`);

  /* ── the chart (public/chart.js): the market picked for an order, by its token, with the user's positions and orders on it ── */

  const KIND = { StopLossDecrease: ['stop', 'Stop-loss'], LimitDecrease: ['tp', 'Take-profit'], LimitIncrease: ['order', 'Limit order'], StopIncrease: ['order', 'Stop order'] };
  function chartLines(symbol) {
    const a = st.account;
    if (!a || !symbol) return [];
    const lines = a.positions.filter(p => p.symbol === symbol && p.entry_price).map(p => ({ price: p.entry_price, kind: 'entry', label: `Your ${p.side} entry` }));
    for (const o of a.orders) {
      if (o.symbol !== symbol || !o.trigger_price || !KIND[o.type]) continue;
      const [kind, label] = KIND[o.type];
      lines.push({ price: o.trigger_price, kind, label: `${label} (${o.side})` });
    }
    return lines;
  }
  let chartFor = null;
  const chart = window.RBChart.mount($('gmx-chart'), {
    venue: 'gmx', api,
    market: () => chartFor,
    title: () => (chartFor ? `${chartFor} on GMX` : 'Price'),
    lines: () => chartLines(chartFor),
  });
  /** The chart follows the market picked for an order: GMX's candles are by its token, the same in each of its pools. */
  function chartMarket() {
    const symbol = st.byMarket.get($('o-market').value)?.symbol || null;
    if (symbol === chartFor) return;
    chartFor = symbol;
    chart.load();
  }

  /* ── markets ── */

  async function loadMarkets() {
    try {
      const out = await api('GET', '/v1/gmx/markets');
      st.markets = out.markets;
      st.byMarket = new Map(out.markets.map(m => [m.market, m]));
      renderMarkets();
      say('markets-msg', `${out.markets.length} markets with USDC collateral, from ${out.source}, read ${new Date(out.read_at).toLocaleTimeString()}.`);
      $('o-market').replaceChildren(...out.markets.map(m => el('option', { value: m.market }, m.name)));
      showPlan();
    } catch (err) { $('markets').replaceChildren(); say('markets-msg', err.message, 'bad'); }
  }
  function renderMarkets() {
    const q = $('m-filter').value.trim().toUpperCase();
    const rows = st.markets.filter(m => !q || m.name.toUpperCase().includes(q)).slice(0, 120);
    $('markets').replaceChildren(...rows.map(m => el('tr', {},
      el('td', {}, el('button', { class: 'link', type: 'button', onclick: () => { $('o-market').value = m.market; showPlan(); $('order-card').scrollIntoView({ behavior: 'smooth' }); } }, m.symbol), el('span', { class: 'muted small' }, ` ${m.name}`)),
      el('td', { class: 'num' }, price(m.price)),
      el('td', { class: 'num' }, `${usdFmt(m.oi_long_usd)} / ${usdFmt(m.oi_short_usd)}`),
      el('td', { class: 'num' }, `${usdFmt(m.liquidity_long_usd)} / ${usdFmt(m.liquidity_short_usd)}`))));
  }
  $('m-filter').addEventListener('input', renderMarkets);

  /* ── sending what RektBull prepared, from the signed-in wallet ── */

  async function send(body, msgId, path = '/v1/gmx/orders', usdc = body.collateral) {
    if (!RB.state.provider) throw new Error('Connect your wallet first (the button at the top right), so it can send.');
    // The collateral you chose, for the signing guard: an approval to GMX's Router is held to it (audit GD-9).
    window.RBGuard.expect('allowance', { venue: 'gmx', usdc: usdc ?? null });
    if (String(RB.state.address).toLowerCase() !== st.wallet) throw new Error(`Switch your wallet to ${short(st.wallet)}, the one you signed in with.`);
    say(msgId, 'Preparing…');
    const prep = await api('POST', path, body);
    await RB.switchChain(prep.chain_id);
    // Again: another account may have been connected while the order was prepared, and it must not send this one.
    if (String(RB.state.address).toLowerCase() !== st.wallet) throw new Error(`Switch your wallet to ${short(st.wallet)}, the one you signed in with.`);
    say(msgId, `Your wallet will show ${prep.calls.length === 1 ? 'one step' : `${prep.calls.length} steps`}: ${prep.calls.map(c => c.label).join('; then ')}.`);
    await RB.sendCalls(prep, m => say(msgId, m));
    return prep;
  }

  /* ── the account: positions, orders and balances on Arbitrum ── */

  async function loadAccount() {
    try {
      const a = await api('GET', '/v1/gmx/account');
      st.account = a;
      $('balance').textContent = `${a.balances.usdc.toLocaleString('en-US', { maximumFractionDigits: 2 })} USDC and ${a.balances.eth.toLocaleString('en-US', { maximumFractionDigits: 5 })} ETH on Arbitrum.`;
      $('positions').replaceChildren(...(a.positions.length ? a.positions.map(p => el('tr', {},
        el('td', {}, `${p.symbol || short(p.market)} `, el('span', { class: p.side === 'long' ? 'ok' : 'bad' }, p.side), p.leverage ? el('span', { class: 'muted small' }, ` ${p.leverage.toFixed(1)}×`) : ''),
        el('td', { class: 'num' }, usdFmt(p.size_usd)),
        el('td', { class: 'num' }, p.collateral_usdc === null ? 'not USDC' : usdFmt(p.collateral_usdc)),
        el('td', { class: 'num' }, price(p.entry_price)), el('td', { class: 'num' }, price(p.price)),
        el('td', { class: 'num' }, signed(p.pnl_usd)),
        el('td', {}, p.managed_here
          ? [el('button', { type: 'button', onclick: () => closePosition(p, 100) }, 'Close'), ' ', el('button', { type: 'button', class: 'link', onclick: () => closePosition(p, 50) }, 'Close half'), ' ',
            el('button', { type: 'button', class: 'link', onclick: () => protect(p, 'take_profit') }, 'Take-profit'), ' ', el('button', { type: 'button', class: 'link', onclick: () => protect(p, 'stop_loss') }, 'Stop-loss')]
          : el('a', { href: st.config.app_url, target: '_blank', rel: 'noopener' }, 'On GMX'))))
        : [el('tr', {}, el('td', { colspan: 7, class: 'muted' }, 'No GMX positions in this wallet.'))]));
      $('orders').replaceChildren(...(a.orders.length ? a.orders.map(o => el('tr', {},
        el('td', {}, o.symbol || short(o.market)), el('td', {}, o.side), el('td', {}, o.type + (o.frozen ? ' (frozen)' : '')),
        el('td', { class: 'num' }, usdFmt(o.size_usd)), el('td', { class: 'num' }, price(o.trigger_price)),
        el('td', {}, el('button', { type: 'button', class: 'link', onclick: () => cancel(o) }, 'Cancel'))))
        : [el('tr', {}, el('td', { colspan: 6, class: 'muted' }, 'No open orders.'))]),
        ...(a.orders_note ? [el('tr', {}, el('td', { colspan: 6, class: 'muted' }, a.orders_note))] : []));
      $('account-note').textContent = a.note;
      say('account-msg', `Read from ${a.source} at ${new Date(a.read_at).toLocaleTimeString()}.`);
      chart.redraw();
    } catch (err) { say('account-msg', err.message, 'bad'); }
  }
  // GMX's keepers fill an order within seconds of it confirming: read the account again shortly after.
  const reloadSoon = () => { setTimeout(loadAccount, 4000); setTimeout(loadAccount, 12000); };

  async function closePosition(p, percent) {
    if (!confirm(`Close ${percent === 100 ? 'all' : `${percent}%`} of your ${p.side} on ${p.symbol} at GMX's price (within ${st.config.default_slippage_bps / 100}%)?`)) return;
    try {
      await send({ action: 'close', market: p.market, side: p.side, percent }, 'account-msg');
      say('account-msg', 'Sent. GMX\'s keepers close it within seconds; the USDC comes back to your wallet.', 'ok');
      reloadSoon();
    } catch (err) { say('account-msg', err.message, 'bad'); }
  }
  async function protect(p, kind) {
    const what = kind === 'take_profit' ? 'take-profit' : 'stop-loss';
    const v = prompt(`The ${what} price for your ${p.side} on ${p.symbol} (now ${price(p.price)}):`);
    if (!v) return;
    try {
      await send({ action: kind, market: p.market, side: p.side, price: v.trim() }, 'account-msg');
      say('account-msg', `The ${what} is set. GMX closes the whole position when the price reaches it, and cancels it if the position closes first.`, 'ok');
      reloadSoon();
    } catch (err) { say('account-msg', err.message, 'bad'); }
  }
  async function cancel(o) {
    try {
      await send({ action: 'cancel', key: o.key }, 'account-msg');
      say('account-msg', 'Cancelled. GMX sends back what the order held.', 'ok');
      reloadSoon();
    } catch (err) { say('account-msg', err.message, 'bad'); }
  }

  /* ── opening a position ── */

  function showPlan() {
    chartMarket();
    const m = st.byMarket.get($('o-market').value);
    const c = Number($('o-collateral').value);
    const lev = Number($('o-lev').value);
    const fee = st.config?.fee;
    if (!m || !(c > 0) || !(lev > 0)) return say('o-plan', '');
    const size = c * lev;
    const room = $('o-side').value === 'long' ? m.liquidity_long_usd : m.liquidity_short_usd;
    const tight = room !== null && size > room;
    say('o-plan', `${$('o-side').value === 'long' ? 'Long' : 'Short'} ${m.symbol}: about $${size.toFixed(2)} of position on ${c} USDC (${lev}×), at GMX's price now (${price(m.price)}).${fee?.receiver && fee.max_pct ? ` RektBull's fee: at most ${fee.max_pct}% of the size (about $${(size * fee.max_pct / 100).toFixed(2)}), on top of GMX's own.` : ''}${tight ? ` GMX has room for only ${usdFmt(room)} more ${$('o-side').value} here.` : ''}`, tight ? 'bad' : '');
  }
  for (const id of ['o-market', 'o-side', 'o-collateral', 'o-lev']) $(id).addEventListener('input', showPlan);

  async function open() {
    const btn = $('o-go'); btn.disabled = true;
    try {
      const body = {
        action: 'open', market: $('o-market').value, side: $('o-side').value, collateral: $('o-collateral').value.trim(),
        leverage: Number($('o-lev').value), slippage_bps: Math.round(Number($('o-slip').value) * 100),
      };
      if ($('o-tp').value.trim()) body.take_profit = $('o-tp').value.trim();
      if ($('o-sl').value.trim()) body.stop_loss = $('o-sl').value.trim();
      const prep = await send(body, 'order-msg');
      say('order-msg', `Sent: a ${prep.summary.leverage}× ${prep.summary.side} on ${prep.summary.symbol}, about ${usdFmt(prep.summary.size_usd)}. GMX's keepers fill it within seconds (or cancel it, and the USDC comes back). ${prep.summary.fee.note}${prep.summary.referral ? ' ' + prep.summary.referral.note : ''}`, 'ok');
      reloadSoon();
    } catch (err) { say('order-msg', err.message, 'bad'); } finally { btn.disabled = false; }
  }
  $('o-go').addEventListener('click', open);

  /* ── GMX traders: RektBull's board, following, one-tap copies (gmx/rankings.js, gmx/copy.js) ── */

  const params = new URLSearchParams(location.search);
  let tWindow = '7d';
  const WINDOW_NAMES = { '24h': '24 hours', '7d': '7 days', '30d': '30 days', '90d': '90 days' };
  const pct = v => (v === null || v === undefined ? '–' : `${v > 0 ? '+' : ''}${v}%`);

  function followTrader(t) {
    $('c-leader').value = t.address;
    $('c-label').value = `GMX top #${t.rank} (${tWindow})`;
    if (!RB.signedIn() || $('copy-card').hidden) {
      say('connect-msg', 'Sign in with your wallet to follow this trader: their address is filled in below once you have.');
      $('connect-card').scrollIntoView({ behavior: 'smooth' });
      return;
    }
    $('copy-card').scrollIntoView({ behavior: 'smooth' });
    $('c-form').requestSubmit();
  }

  async function loadTraders() {
    for (const b of document.querySelectorAll('[data-gwindow]')) b.setAttribute('aria-pressed', String(b.dataset.gwindow === tWindow));
    let r;
    try { r = await api('GET', `/v1/gmx/traders?window=${tWindow}`); } catch (err) {
      $('t-list').replaceChildren(el('tr', {}, el('td', { colspan: 7, class: 'muted' }, err.message)));
      return;
    }
    if (r.window !== tWindow) return; // switched meanwhile
    $('t-rules').replaceChildren(...r.rules.map(t => el('li', {}, t)));
    $('t-src').textContent = `Source: ${r.source}. Worked out ${new Date(r.computed_at).toLocaleString()}.`;
    $('t-list').replaceChildren(...(r.traders.length ? r.traders.map(t => el('tr', {},
      el('td', {}, String(t.rank)),
      el('td', { class: 'nowrap' }, el('a', { href: t.link, target: '_blank', rel: 'noopener' }, short(t.address)),
        t.badges.includes('consistent') ? el('span', { class: 'tag ok', title: 'On the 7-, 30- and 90-day boards at once.' }, 'Consistent') : ''),
      el('td', { class: 'num' }, usdFmt(t.profit_usd), t.open_profit_usd ? el('div', { class: 'small muted' }, `${signed(t.open_profit_usd)} of it open now`) : null),
      el('td', { class: 'num' }, pct(t.return_pct)),
      el('td', { class: 'num' }, `${t.closed} (${t.win_rate_pct ?? '?'}%)`),
      el('td', { class: 'num' }, usdFmt(t.max_capital_usd)),
      el('td', {}, el('button', { type: 'button', class: 'btn', onclick: () => followTrader(t) }, 'Follow'))))
      : [el('tr', {}, el('td', { colspan: 7, class: 'muted' }, `No GMX trader meets the rules for the last ${WINDOW_NAMES[r.window]}.`))]));
  }
  for (const b of document.querySelectorAll('[data-gwindow]')) b.addEventListener('click', () => { tWindow = b.dataset.gwindow; loadTraders(); });

  const when = t => new Date(t).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  async function loadCopy() {
    let r;
    try { r = await api('GET', '/v1/gmx/copy'); } catch (err) { return say('c-msg', err.message, 'bad'); }
    $('c-how').textContent = `${r.how} ${r.one_tap} Not copied: ${r.doesnt_copy}`;
    $('c-never').textContent = `${r.never_automatic} ${r.not_advice}`;
    const names = new Map(r.follows.map(f => [f.leader, f.label || short(f.leader)]));
    const active = r.follows.filter(f => f.status === 'active');
    $('c-follows').replaceChildren(...(active.length ? active.map(f => el('tr', {},
      el('td', {}, f.label ? `${f.label} ` : '', el('span', { class: 'muted small' }, short(f.leader))),
      el('td', { class: 'num' }, `${f.collateral_usdc} USDC`), el('td', { class: 'num' }, `${f.max_leverage}×`),
      el('td', { class: 'num' }, f.stop_loss_pct === null ? 'none' : `${f.stop_loss_pct}%`), el('td', { class: 'num' }, `${f.max_drift_pct}%`),
      el('td', { class: 'small' }, f.automatic ? 'automatically ' : 'one tap each ',
        el('button', { type: 'button', class: 'link', onclick: () => setAutomatic(f, !f.automatic) }, f.automatic ? 'make one tap' : 'make automatic')),
      el('td', { class: 'small' }, f.read_error ? el('span', { class: 'bad' }, f.read_error) : f.read_at ? `read ${new Date(f.read_at).toLocaleTimeString()}` : 'first read pending'),
      el('td', {}, el('button', { type: 'button', class: 'link', onclick: () => stopFollow(f) }, 'Stop'))))
      : [el('tr', {}, el('td', { colspan: 8, class: 'muted' }, 'You don\'t follow any GMX trader yet: pick one from the board above, or paste an address.'))]));
    $('c-signals').replaceChildren(...(r.signals.length ? r.signals.map(s => {
      const what = `${s.kind === 'open' ? 'Opened' : 'Closed'} a ${s.side} on ${s.symbol || s.name || short(s.market)}${s.leverage ? ` at ${s.leverage}×` : ''}`;
      const btn = !s.copyable
        ? el('span', { class: 'small muted' }, !s.traded_here ? 'on GMX only' : s.closed_since ? 'closed since' : 'too old')
        : el('button', { type: 'button', class: 'btn', onclick: () => copySignal(s) }, s.kind === 'open' ? 'Copy' : 'Close mine');
      return el('tr', { id: `signal-${s.id}`, class: String(s.id) === params.get('signal') ? 'hl' : '' },
        el('td', { class: 'small nowrap' }, when(s.seen_at)), el('td', {}, names.get(s.leader) || short(s.leader)),
        el('td', {}, what), el('td', { class: 'num' }, usdFmt(s.size_usd)), el('td', { class: 'num' }, price(s.entry_price)), el('td', {}, btn));
    }) : [el('tr', {}, el('td', { colspan: 6, class: 'muted' }, 'Nothing yet: opens and closes show here as RektBull reads them.'))]));
  }

  async function copySignal(s) {
    const f = (await api('GET', '/v1/gmx/copy')).follows.find(x => x.leader === s.leader && x.status === 'active');
    const sure = s.kind === 'open'
      ? `Copy: open a ${s.side} on ${s.symbol} with ${f?.collateral_usdc ?? '?'} USDC, at the trader's leverage up to ${f?.max_leverage ?? '?'}×${f?.stop_loss_pct ? `, with a ${f.stop_loss_pct}% stop-loss` : ''}? Your wallet shows the exact order before anything is sent.`
      : `Close your ${s.side} on ${s.symbol}, as the trader did? Your wallet shows the exact order before anything is sent.`;
    if (!confirm(sure)) return;
    try {
      const prep = await send({}, 'c-msg', `/v1/gmx/copy/signals/${s.id}/order`, s.kind === 'open' ? f?.collateral_usdc : null);
      say('c-msg', s.kind === 'open'
        ? `Sent: a ${prep.summary.leverage}× ${prep.summary.side} on ${prep.summary.symbol}, about ${usdFmt(prep.summary.size_usd)} (the price had moved ${prep.copy.moved_pct}% since the trader's entry). GMX's keepers fill it within seconds. ${prep.summary.fee.note}`
        : `Sent: closing your ${prep.summary.side} on ${prep.summary.symbol}. GMX's keepers close it within seconds; the USDC comes back to your wallet.`, 'ok');
      reloadSoon();
    } catch (err) { say('c-msg', err.message, 'bad'); }
  }

  /** Copies of this trader sent automatically (under the automatic GMX approval, while it's on), or one tap each. */
  async function setAutomatic(f, automatic) {
    try {
      await api('PATCH', `/v1/gmx/copy/follows/${f.id}`, { automatic });
      say('c-msg', automatic
        ? `${f.label || short(f.leader)} is now copied automatically while automatic trading is on (below), within the terms you signed.`
        : `${f.label || short(f.leader)} is copied one tap at a time again.`, 'ok');
      loadCopy();
    } catch (err) { say('c-msg', err.message, 'bad'); }
  }

  async function stopFollow(f) {
    try { const r = await api('POST', `/v1/gmx/copy/follows/${f.id}/stop`); say('c-msg', r.note || 'Stopped.', 'ok'); loadCopy(); } catch (err) { say('c-msg', err.message, 'bad'); }
  }

  $('c-form').addEventListener('submit', async e => {
    e.preventDefault();
    const sl = $('c-sl').value.trim();
    try {
      const r = await api('POST', '/v1/gmx/copy/follows', {
        leader: $('c-leader').value.trim(), label: $('c-label').value.trim() || null, collateral_usdc: Number($('c-collateral').value),
        max_leverage: Number($('c-lev').value), stop_loss_pct: sl ? Number(sl) : null, max_drift_pct: Number($('c-drift').value),
        automatic: $('c-auto').checked,
      });
      say('c-form-msg', `Following ${r.follow.label || short(r.follow.leader)}. ${r.note}`, 'ok');
      $('c-leader').value = ''; $('c-label').value = '';
      loadCopy();
    } catch (err) { say('c-form-msg', err.message, 'bad'); }
  });

  /* ── start ── */

  // The account waits for the config to settle (however long it takes), not a fixed time.
  const configReady = (async () => {
    try {
      st.config = await api('GET', '/v1/gmx/config');
      $('gmx-link').href = st.config.app_url;
      $('o-lev').max = String(st.config.max_leverage);
      $('fee-note').textContent = st.config.fee.note + (st.config.referral?.note ? ' ' + st.config.referral.note : '');
      if (!st.config.enabled) { $('off').hidden = false; $('off').textContent = 'GMX perps aren\'t switched on on this server yet.'; return; }
      if (st.config.region.blocked) { $('region-msg').hidden = false; $('region-msg').textContent = st.config.region.message; }
      loadTraders();
    } catch (err) { say('markets-msg', err.message, 'bad'); }
  })();
  // The market list loads on its own: the account (and its close controls) never waits for it.
  configReady.then(() => (st.config?.enabled ? loadMarkets() : null)).catch(err => say('markets-msg', err.message, 'bad'));
  if (/^0x[0-9a-fA-F]{40}$/.test(params.get('trader') || '')) $('c-leader').value = params.get('trader');
  // For the automatic-trading cards (gmx-auto.js): the wallet signed in with, and GMX's markets.
  RB.state.gmx = { st };
  RB.onSignedIn(async () => {
    await configReady;
    if (!st.config?.enabled || !RB.signedIn()) return;
    const me = await api('GET', '/v1/me').catch(() => null);
    st.wallet = me?.account?.wallet ? me.account.wallet.toLowerCase() : null;
    if (!st.wallet) return say('connect-msg', 'GMX trades from an EVM wallet. Link one to your account (the Account menu at the top right) to trade here.', 'bad');
    $('account-card').hidden = false;
    $('order-card').hidden = false;
    $('copy-card').hidden = false;
    const autoLoad = () => RB.state.gmxAuto?.load();
    await Promise.all([loadAccount(), loadCopy(), autoLoad()]);
    if (params.get('signal') || params.get('trader')) $('copy-card').scrollIntoView({ behavior: 'smooth' });
    clearInterval(st.timer);
    st.timer = setInterval(() => { if (!document.hidden) { loadAccount(); loadCopy(); autoLoad(); } }, 30000);
  });
})();
