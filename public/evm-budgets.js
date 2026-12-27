/* Budgets on BNB Chain and Base (docs/BUDGET_ORDERS.md "BNB Chain and Base", docs/SNIPER.md): a budget the user's
 * wallet opens in RektBull's Meme Budgets contract, automatic buys of coins that passed the checks (at graduation, or
 * copying wallets they follow), and exits. The wallet sends every opening, cancel and withdrawal; this page never sees
 * a key. */
(function () {
  'use strict';
  const RB = window.RB;
  const { el, say, api, short } = RB;
  const $ = id => document.getElementById(id);
  if (!$('evm-budgets')) return;
  let d = null; // the defaults for the chosen chain, kind and asset
  const QUOTES = { bsc: [['WBNB', 'WBNB (wrapped BNB)']], base: [['VIRTUAL', 'VIRTUAL (Virtuals coins)'], ['WETH', 'WETH (Clanker coins)']] };
  const val = id => ($(id).value === '' ? null : Number($(id).value));
  const usd = n => (d?.quote_usd ? ` (about $${Math.round(n * d.quote_usd).toLocaleString('en-US')})` : '');

  function quotes() {
    const chain = $('eb-chain').value;
    const kind = $('eb-kind').value;
    // The sniper on Base buys Virtuals graduations only: in VIRTUAL. Clanker coins never graduate.
    const list = QUOTES[chain].filter(([s]) => !(chain === 'base' && kind === 'snipe' && s !== 'VIRTUAL'));
    $('eb-quote').replaceChildren(...list.map(([s, label]) => el('option', { value: s }, label)));
  }

  function worst() {
    if (!d) return;
    const s = d.quote_symbol;
    const total = val('eb-total') || 0; const day = val('eb-day') || 0; const buy = val('eb-buy') || 0;
    $('eb-worst').textContent = `The most you can lose is your budget: ${total} ${s}${usd(total)} in all, at most ${day} ${s}${usd(day)} in any 24 hours, ${buy} ${s} a buy. Trading is risky: only use money you can afford to lose.`;
    $('eb-any').hidden = $('eb-loss').value !== '100';
    $('eb-pads').textContent = $('eb-chain').value === 'bsc'
      ? 'Before a coin graduates, four.meme controls how it can be transferred, for every holder, yours included: coins on its curve move only as four.meme allows.'
      : "Virtuals coins' own code lets Virtuals, at any time, before and after graduation, block an address from receiving the coin and tax a contract's transfers of it at any rate. Your hold is a contract that sends only to you, so Virtuals coins in it could be frozen there or taken by that tax: a coin in your own wallet is less exposed. This is what the coin's code allows, not a claim that Virtuals has done it or would. RektBull reads these controls from the coin before each buy and while it holds one: if Virtuals blocks your wallet or your hold, makes your hold a \"liquidity pool\", or raises the tax above its usual 1%, budgets stop buying that coin and sell what your hold has of it, never below your floor, and you're told. That watch is RektBull's service, not the contract, and it can't stop Virtuals acting faster than a sale lands. Clanker coins have no such control.";
  }

  async function refresh() {
    const chain = $('eb-chain').value; const kind = $('eb-kind').value;
    try {
      const pub = await api('GET', `/v1/evm/budgets/recent?chain=${chain}&kind=${kind}&quote_symbol=${encodeURIComponent($('eb-quote').value)}`);
      if (pub.off) { $('eb-off').hidden = false; $('eb-off').textContent = pub.off; }
      $('eb-form').hidden = !!pub.off;
      d = pub.defaults;
      for (const [id, v] of [['eb-buy', d.buy], ['eb-day', d.day], ['eb-total', d.total], ['eb-buys', d.buys_per_day], ['eb-days', d.days], ['eb-ceiling', d.ceiling], ['eb-tp', d.take_profit_x], ['eb-hold', d.max_hold_hours]]) $(id).value = v ?? '';
      $('eb-loss').value = String(d.max_loss_pct);
      for (const id of ['eb-buy', 'eb-day', 'eb-total', 'eb-ceiling']) $(id).closest('label').firstChild.textContent = `${{ 'eb-buy': 'Each buy', 'eb-day': 'At most a day', 'eb-total': 'In all', 'eb-ceiling': 'Never above a market cap of' }[id]} (${d.quote_symbol})`;
      $('eb-note').textContent = [d.amounts_note, d.graduation_mcap ? `${d.note} Source: ${d.graduation_mcap.source}.` : d.note].join(' ');
      $('eb-recent').replaceChildren(...(pub.items.length ? pub.items.map(recentRow) : [el('tr', {}, el('td', { colspan: 4, class: 'small muted' }, 'Nothing checked yet.'))]));
      worst();
    } catch (err) { say('eb-msg', err.message, 'bad'); }
  }

  function recentRow(r) {
    const result = r.state === 'sniped' ? 'Bought at graduation' : r.state === 'passed' ? 'Passed; waiting to graduate' : r.state === 'failed' ? `Not bought: ${r.reason}` : r.state === 'skipped' ? `Skipped at graduation: ${r.reason}` : 'Being checked';
    return el('tr', {},
      el('td', {}, el('strong', {}, r.symbol || short(r.token)), ' ', el('code', { class: 'small' }, short(r.token))),
      el('td', { class: 'small' }, r.checked_at ? new Date(r.checked_at).toLocaleString() : '–'),
      el('td', { class: 'small' }, result),
      el('td', { class: 'num' }, r.mcap ? `${Math.round(r.mcap).toLocaleString('en-US')}` : '–'));
  }

  function budgetCard(b) {
    const s = b.quote_symbol;
    const room = b.room ? ` It can spend ${b.room.now} ${s} now (${b.room.buys_left_today} buys left today; ${b.room.used_in_all} of ${b.total} ${s} used in all; ${b.room.source}).` : '';
    return el('div', { class: 'tile' },
      el('strong', {}, `${b.kind === 'copy' ? 'Copy budget' : 'Sniper budget'} on ${b.chain_name}: ${b.buy} ${s} a buy, ${b.day} ${s} a day, ${b.total} ${s} in all`),
      el('p', { class: 'small' }, `Never above a ${b.ceiling} ${s} market cap; never sells for less than its cost less ${b.max_loss_pct}%. Until ${new Date(b.valid_until).toLocaleDateString()}.${room}`),
      el('p', { class: 'small notice' }, b.disclosure.worst_case),
      el('p', { class: 'small muted' }, b.disclosure.launchpads),
      el('div', { class: 'row small' },
        el('label', {}, 'Sell at (×)', el('input', { type: 'number', min: '1.01', step: '0.1', value: b.take_profit_x, id: `eb-e-tp-${b.id}` })),
        el('label', {}, 'Or after (hours)', el('input', { type: 'number', min: '0.1', step: '1', value: b.max_hold_hours ?? '', id: `eb-e-hold-${b.id}` })),
        el('button', { class: 'btn', type: 'button', onclick: () => saveExits(b.id) }, 'Save exits (no signature)'),
        el('button', { class: 'btn danger', type: 'button', onclick: () => cancel(b.id) }, 'Cancel the budget')));
  }

  function positionRow(p) {
    const pl = p.value !== null && p.cost ? ` · now ${p.value} ${p.quote_symbol} (${p.value >= p.cost ? '+' : ''}${Math.round((p.value / p.cost - 1) * 100)}%)` : '';
    return el('div', { class: 'tile small' },
      el('strong', {}, p.symbol || short(p.token)), ` · ${p.state === 'open' ? 'held' : p.state === 'closed' ? `sold (${p.exit_reason || 'exit'})` : 'withdrawn'} · cost ${p.cost} ${p.quote_symbol}${pl} · ${p.venue}${p.copy_wallet ? ` · copied ${short(p.copy_wallet)}` : ''}`,
      p.last_error ? el('div', { class: 'warn' }, p.last_error) : '',
      p.state === 'open' ? el('div', {}, el('button', { class: 'btn', type: 'button', onclick: () => withdraw(p.id) }, 'Withdraw to my wallet')) : '');
  }

  async function load() {
    await refresh();
    if (!RB.signedIn()) return;
    try {
      const mine = await api('GET', '/v1/evm/budgets');
      const open = mine.budgets.filter(b => b.state === 'open');
      $('eb-mine').hidden = !(open.length || mine.positions.length);
      $('eb-mine').replaceChildren(...open.map(budgetCard), ...(mine.positions.length ? [el('h3', {}, 'Coins they bought'), ...mine.positions.map(positionRow)] : []));
    } catch (err) { say('eb-msg', err.message, 'bad'); }
  }

  async function send(calls) {
    if (!calls.calls.length) return [];
    await RB.switchChain(calls.chain_id);
    say('eb-msg', `Waiting for your wallet: ${calls.calls.map(c => c.label.toLowerCase()).join(', then ')}.`);
    return RB.sendCalls({ chain_id: calls.chain_id, atomic: false, calls: calls.calls }, m => say('eb-msg', m));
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
    if (!RB.signedIn()) return say('eb-msg', 'Connect and sign in with your wallet first (top right): the budget is opened from your wallet.', 'bad');
    const body = resolved({
      chain: $('eb-chain').value, kind: $('eb-kind').value, quote_symbol: $('eb-quote').value, buy: val('eb-buy'), day: val('eb-day'), buys_per_day: val('eb-buys'), total: val('eb-total'),
      days: val('eb-days'), ceiling: val('eb-ceiling'), max_loss_pct: Number($('eb-loss').value), take_profit_x: val('eb-tp'), max_hold_hours: val('eb-hold') || 'off',
    }, ['buy', 'day', 'buys_per_day', 'total', 'days', 'ceiling']);
    try {
      say('eb-msg', 'Preparing your budget and checking it with the contract…');
      const p = await api('POST', '/v1/evm/budgets', body);
      const x = p.disclosure;
      if (!window.confirm([x.worst_case, x.checks_rule, x.contract, x.launchpads, x.exits, x.any_price, p.costs.fee].filter(Boolean).join('\n\n') + '\n\nOpen the budget? Your wallet sends it next.')) return say('eb-msg', 'Not opened.');
      // The limits as sent (an empty field: the default it showed), for the signing guard (GD-8).
      window.RBGuard?.expect('limits', { venue: 'meme_budget', quote: body.quote_symbol, buy: body.buy, day: body.day, buys_per_day: body.buys_per_day, total: body.total, days: body.days, ceiling: body.ceiling, max_loss_pct: body.max_loss_pct });
      const hashes = await send(p.calls);
      const hash = hashes[hashes.length - 1];
      for (let i = 0; i < 20; i++) {
        const c = await api('POST', `/v1/evm/budgets/${p.budget.id}/confirm`, { tx_hash: hash });
        if (c.state === 'open') { say('eb-msg', 'Your budget is open. It buys the next coin that passes the checks.', 'ok'); return load(); }
        await new Promise(r => setTimeout(r, 3000));
      }
      say('eb-msg', 'Sent. It shows here once it lands.');
    } catch (err) { say('eb-msg', err.message, 'bad'); }
  }

  async function saveExits(id) {
    try {
      await api('PUT', `/v1/evm/budgets/${id}/exits`, { take_profit_x: val(`eb-e-tp-${id}`), max_hold_hours: val(`eb-e-hold-${id}`) || 'off' });
      say('eb-msg', 'Exits saved. Every sale still stays above your budget\'s floor.', 'ok');
    } catch (err) { say('eb-msg', err.message, 'bad'); }
  }

  async function cancel(id) {
    try {
      const c = await api('POST', `/v1/evm/budgets/${id}/cancel`);
      if (c.cancelled) return load();
      if (!window.confirm(`${c.note} ${c.positions}\n\nCancel the budget? Your wallet sends it next.`)) return;
      await send(c.calls);
      say('eb-msg', 'Cancelled. It shows as cancelled within a minute.', 'ok');
      setTimeout(load, 15000);
    } catch (err) { say('eb-msg', err.message, 'bad'); }
  }

  async function withdraw(id) {
    try {
      const w = await api('POST', `/v1/evm/budgets/positions/${id}/withdraw`);
      await send(w.calls);
      say('eb-msg', 'Withdrawn to your wallet. RektBull no longer sells it.', 'ok');
      setTimeout(load, 15000);
    } catch (err) { say('eb-msg', err.message, 'bad'); }
  }

  quotes();
  $('eb-chain').addEventListener('change', () => { quotes(); refresh(); });
  $('eb-kind').addEventListener('change', () => { quotes(); refresh(); });
  $('eb-quote').addEventListener('change', refresh);
  for (const id of ['eb-buy', 'eb-day', 'eb-total', 'eb-loss']) $(id).addEventListener('input', worst);
  $('eb-place').addEventListener('click', place);
  RB.onSignedIn(load);
  load();
})();
