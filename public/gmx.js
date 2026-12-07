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

  async function send(body, msgId) {
    if (!RB.state.provider) throw new Error('Connect your wallet first (the button at the top right), so it can send.');
    if (String(RB.state.address).toLowerCase() !== st.wallet) throw new Error(`Switch your wallet to ${short(st.wallet)}, the one you signed in with.`);
    say(msgId, 'Preparing…');
    const prep = await api('POST', '/v1/gmx/orders', body);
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
        : [el('tr', {}, el('td', { colspan: 6, class: 'muted' }, 'No open orders.'))]));
      $('account-note').textContent = a.note;
      say('account-msg', `Read from ${a.source} at ${new Date(a.read_at).toLocaleTimeString()}.`);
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
    } catch (err) { say('markets-msg', err.message, 'bad'); }
  })();
  // The market list loads on its own: the account (and its close controls) never waits for it.
  configReady.then(() => (st.config?.enabled ? loadMarkets() : null)).catch(err => say('markets-msg', err.message, 'bad'));
  RB.onSignedIn(async () => {
    await configReady;
    if (!st.config?.enabled || !RB.signedIn()) return;
    const me = await api('GET', '/v1/me').catch(() => null);
    st.wallet = me?.account?.wallet ? me.account.wallet.toLowerCase() : null;
    if (!st.wallet) return say('connect-msg', 'GMX trades from an EVM wallet. Link one to your account (the Account menu at the top right) to trade here.', 'bad');
    $('account-card').hidden = false;
    $('order-card').hidden = false;
    await loadAccount();
    clearInterval(st.timer);
    st.timer = setInterval(() => { if (!document.hidden) loadAccount(); }, 30000);
  });
})();
