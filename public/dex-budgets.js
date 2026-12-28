/* Copy budgets in DEX pools on Ethereum, Arbitrum, Base, BNB Chain and Robinhood Chain (docs/BUDGET_ORDERS.md "DEX pools", docs/SNIPER.md
 * "Copy buys on any venue"): a budget the user's wallet opens in RektBull's DEX Budgets contract, automatic copies of the
 * wallets they follow, the copy settings and exits. The wallet sends every opening, cancel and withdrawal; this page
 * never sees a key. */
(function () {
  'use strict';
  const RB = window.RB;
  const { el, say, api, short } = RB;
  const $ = id => document.getElementById(id);
  if (!$('dex-budgets')) return;
  let d = null;
  const QUOTES = { ethereum: ['WETH', 'USDC', 'USDT'], arbitrum: ['WETH', 'USDC', 'USDT'], base: ['WETH', 'USDC'], bsc: ['WBNB', 'USDT', 'USDC'], robinhood: ['WETH', 'USDG'] };
  const val = id => ($(id).value === '' ? null : Number($(id).value));
  const usd = n => (d?.quote_usd ? ` (about $${Math.round(n * d.quote_usd).toLocaleString('en-US')})` : '');
  const msg = (m, k) => say('db-msg', m, k);

  function quotes() {
    $('db-quote').replaceChildren(...QUOTES[$('db-chain').value].map(s => el('option', { value: s }, s)));
  }

  function worst() {
    if (!d) return;
    const s = d.quote_symbol;
    const total = val('db-total') || 0; const day = val('db-day') || 0; const buy = val('db-buy') || 0;
    $('db-worst').textContent = `The most you can lose is your budget: ${total} ${s}${usd(total)} in all, at most ${day} ${s}${usd(day)} in any 24 hours, ${buy} ${s} a buy. Trading is risky: only use money you can afford to lose.`;
  }

  async function refresh() {
    try {
      const pub = await api('GET', `/v1/dex/budgets/defaults?chain=${$('db-chain').value}&quote_symbol=${encodeURIComponent($('db-quote').value)}`);
      if (pub.off) { $('db-off').hidden = false; $('db-off').textContent = pub.off; }
      $('db-form').hidden = !!pub.off;
      d = pub.defaults;
      for (const [id, v] of [['db-buy', d.buy], ['db-day', d.day], ['db-total', d.total], ['db-buys', d.buys_per_day], ['db-days', d.days], ['db-ceiling', d.ceiling],
        ['db-slip', d.max_slip_pct], ['db-pool', d.min_pool], ['db-impact', d.max_impact_pct], ['db-tp', d.take_profit_x], ['db-hold', d.max_hold_hours]]) $(id).value = v ?? '';
      $('db-loss').value = String(d.max_loss_pct);
      const names = { 'db-buy': 'Each buy', 'db-day': 'At most a day', 'db-total': 'In all', 'db-ceiling': 'Never above a market cap of', 'db-pool': 'Pools at least this deep' };
      for (const [id, n] of Object.entries(names)) $(id).closest('label').firstChild.textContent = `${n} (${d.quote_symbol})`;
      $('db-note').textContent = `${d.amounts_note} ${d.note} The pool depth is ${d.quote_symbol} on your side of the pool ($${d.min_pool_usd.toLocaleString('en-US')} by default).`;
      worst();
    } catch (err) { msg(err.message, 'bad'); }
  }

  function budgetCard(b) {
    const s = b.quote_symbol;
    const room = b.room ? ` It can spend ${b.room.now} ${s} now (${b.room.buys_left_today} buys left today; ${b.room.used_in_all} of ${b.total} ${s} used in all; ${b.room.source}).` : '';
    return el('div', { class: 'tile' },
      el('strong', {}, `Copy budget in DEX pools on ${b.chain_name}: ${b.buy} ${s} a buy, ${b.day} ${s} a day, ${b.total} ${s} in all`),
      el('p', { class: 'small' }, `Never above a ${b.ceiling} ${s} market cap, pools at least ${b.min_pool} ${s} deep, at most ${b.max_impact_pct}% price impact; never sells for less than its cost less ${b.max_loss_pct}%. Until ${new Date(b.valid_until).toLocaleDateString()}.${room}`),
      el('p', { class: 'small notice' }, b.disclosure.worst_case),
      el('p', { class: 'small notice' }, b.disclosure.dex),
      b.disclosure.zero_ex ? el('p', { class: 'small muted' }, b.disclosure.zero_ex) : null,
      el('div', { class: 'row small' },
        el('label', {}, 'Over the wallet\'s price (%)', el('input', { type: 'number', min: '0', max: '100', step: '1', value: b.max_slip_pct, id: `db-e-slip-${b.id}` })),
        el('label', {}, 'Sell at (×)', el('input', { type: 'number', min: '1.01', step: '0.1', value: b.take_profit_x, id: `db-e-tp-${b.id}` })),
        el('label', {}, 'Or after (hours)', el('input', { type: 'number', min: '0.1', step: '1', value: b.max_hold_hours ?? '', id: `db-e-hold-${b.id}` })),
        el('button', { class: 'btn', type: 'button', onclick: () => save(b.id) }, 'Save (no signature)'),
        el('button', { class: 'btn danger', type: 'button', onclick: () => cancel(b.id) }, 'Cancel the budget')));
  }

  function positionRow(p) {
    const pl = p.value !== null && p.cost ? ` · about ${p.value} ${p.quote_symbol} now (${p.value >= p.cost ? '+' : ''}${Math.round((p.value / p.cost - 1) * 100)}%)` : '';
    return el('div', { class: 'tile small' },
      el('strong', {}, p.symbol || short(p.token)), ` · ${p.state === 'open' ? 'held' : p.state === 'closed' ? `sold (${p.exit_reason || 'exit'})` : 'withdrawn'} · cost ${p.cost} ${p.quote_symbol}${pl} · ${p.venue}${p.copy_wallet ? ` · copied ${short(p.copy_wallet)}` : ''}`,
      p.last_error ? el('div', { class: 'warn' }, p.last_error) : '',
      p.state === 'open' ? el('div', {}, el('button', { class: 'btn', type: 'button', onclick: () => withdraw(p.id) }, 'Withdraw to my wallet')) : '');
  }

  async function load() {
    await refresh();
    if (!RB.signedIn()) return;
    try {
      const mine = await api('GET', '/v1/dex/budgets');
      const open = mine.budgets.filter(b => b.state === 'open');
      $('db-mine').hidden = !(open.length || mine.positions.length);
      $('db-mine').replaceChildren(...open.map(budgetCard), ...(mine.positions.length ? [el('h3', {}, 'Coins they bought'), ...mine.positions.map(positionRow)] : []));
    } catch (err) { msg(err.message, 'bad'); }
  }

  async function send(calls) {
    if (!calls.calls.length) return [];
    await RB.switchChain(calls.chain_id);
    msg(`Waiting for your wallet: ${calls.calls.map(c => c.label.toLowerCase()).join(', then ')}.`);
    return RB.sendCalls({ chain_id: calls.chain_id, atomic: false, calls: calls.calls }, m => msg(m));
  }

  /** An empty field: the default this page showed, with the server's own floors (a day at least a buy, the total at least
   * a day). Sent as typed, so the server prepares exactly these and the signing guard checks exactly these (#259 review). */
  function resolved(body, keys) {
    const out = { ...body };
    for (const k of keys) if (out[k] === null || out[k] === undefined) out[k] = d?.[k] ?? null;
    if (body.day == null && out.day != null && out.buy != null) out.day = Math.max(out.day, out.buy);
    if (body.total == null && out.total != null && out.day != null) out.total = Math.max(out.total, out.day);
    return out;
  }

  async function place() {
    if (!RB.signedIn()) return msg('Connect and sign in with your wallet first (top right): the budget is opened from your wallet.', 'bad');
    const body = resolved({
      chain: $('db-chain').value, quote_symbol: $('db-quote').value, buy: val('db-buy'), day: val('db-day'), buys_per_day: val('db-buys'), total: val('db-total'), days: val('db-days'),
      ceiling: val('db-ceiling'), max_slip_pct: val('db-slip'), min_pool: val('db-pool'), max_impact_pct: val('db-impact'),
      max_loss_pct: Number($('db-loss').value), take_profit_x: val('db-tp'), max_hold_hours: val('db-hold') || 'off',
    }, ['buy', 'day', 'buys_per_day', 'total', 'days', 'ceiling', 'min_pool', 'max_impact_pct']);
    try {
      msg('Preparing your budget and checking it with the contract…');
      const p = await api('POST', '/v1/dex/budgets', body);
      const x = p.disclosure;
      if (!window.confirm([x.worst_case, x.dex, x.checks_rule, x.contract, x.zero_ex, x.exits, x.any_price, p.costs.fee].filter(Boolean).join('\n\n') + '\n\nOpen the budget? Your wallet sends it next.')) return msg('Not opened.');
      // The limits as sent (an empty field: the default it showed), for the signing guard (GD-8).
      window.RBGuard?.expect('limits', { venue: 'dex_budget', quote: body.quote_symbol, buy: body.buy, day: body.day, buys_per_day: body.buys_per_day, total: body.total, days: body.days, ceiling: body.ceiling, max_loss_pct: body.max_loss_pct, min_pool: body.min_pool, max_impact_pct: body.max_impact_pct });
      const hashes = await send(p.calls);
      const hash = hashes[hashes.length - 1];
      for (let i = 0; i < 20; i++) {
        const c = await api('POST', `/v1/dex/budgets/${p.budget.id}/confirm`, { tx_hash: hash });
        if (c.state === 'open') { msg('Your budget is open. It copies the next buy that passes the checks.', 'ok'); return load(); }
        await new Promise(r => setTimeout(r, 3000));
      }
      msg('Sent. It shows here once it lands.');
    } catch (err) { msg(err.message, 'bad'); }
  }

  async function save(id) {
    try {
      await api('PUT', `/v1/dex/budgets/${id}/settings`, { max_slip_pct: val(`db-e-slip-${id}`), take_profit_x: val(`db-e-tp-${id}`), max_hold_hours: val(`db-e-hold-${id}`) || 'off' });
      msg('Saved. Every sale still stays above your budget\'s floor.', 'ok');
    } catch (err) { msg(err.message, 'bad'); }
  }

  async function cancel(id) {
    try {
      const c = await api('POST', `/v1/dex/budgets/${id}/cancel`);
      if (c.cancelled) return load();
      if (!window.confirm(`${c.note} ${c.positions}\n\nCancel the budget? Your wallet sends it next.`)) return;
      await send(c.calls);
      msg('Cancelled. It shows as cancelled within a minute.', 'ok');
      setTimeout(load, 15000);
    } catch (err) { msg(err.message, 'bad'); }
  }

  async function withdraw(id) {
    try {
      const w = await api('POST', `/v1/dex/budgets/positions/${id}/withdraw`);
      await send(w.calls);
      msg('Withdrawn to your wallet. RektBull no longer sells it.', 'ok');
      setTimeout(load, 15000);
    } catch (err) { msg(err.message, 'bad'); }
  }

  quotes();
  $('db-chain').addEventListener('change', () => { quotes(); refresh(); });
  $('db-quote').addEventListener('change', refresh);
  for (const id of ['db-buy', 'db-day', 'db-total']) $(id).addEventListener('input', worst);
  $('db-place').addEventListener('click', place);
  RB.onSignedIn(load);
  load();
})();
