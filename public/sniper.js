/* The graduation sniper (docs/SNIPER.md): a budget the user's wallet places in RektBull's order program, automatic
 * buys at graduation of coins that passed the checks, and exits. The wallet signs every placing, cancel and
 * withdrawal; this page never sees a key. */
(function () {
  'use strict';
  const RB = window.RB;
  const { el, say, api, short } = RB;
  const $ = id => document.getElementById(id);
  let solUsd = null;
  let defaults = null;

  const usd = s => (solUsd ? ` (about $${Math.round(s * solUsd).toLocaleString('en-US')})` : '');
  const val = id => ($(id).value === '' ? null : Number($(id).value));

  async function signAndSend(b64) {
    const s = RB.state.sol;
    if (!s) throw new Error('Connect your Solana wallet first (Phantom, Solflare, or MetaMask with Solana).');
    return RB.solSend(b64, { sol: s });
  }

  function worst() {
    const total = val('sn-total') || 0; const day = val('sn-day') || 0; const buy = val('sn-buy') || 0;
    $('sn-worst').textContent = `The most you can lose is your budget: ${total} SOL${usd(total)} in all, at most ${day} SOL${usd(day)} in any 24 hours, ${buy} SOL a buy. Trading is risky: only use money you can afford to lose.`;
    $('sn-any').hidden = $('sn-loss').value !== '100';
  }

  function fill(d) {
    defaults = d;
    $('sn-buy').value = d.buy_sol; $('sn-day').value = d.day_sol; $('sn-buys').value = d.buys_per_day; $('sn-total').value = d.total_sol; $('sn-days').value = d.days;
    $('sn-ceiling').value = d.ceiling_sol ?? '';
    $('sn-ceiling-note').textContent = d.migration_mcap ? `${d.note} Source: ${d.migration_mcap.source}.` : d.note;
    $('sn-kind').onchange = () => {
      const copy = $('sn-kind').value === 'copy';
      $('sn-ceiling').value = copy ? '' : (d.ceiling_sol ?? '');
      $('sn-ceiling-note').textContent = copy ? 'The highest market cap a copied buy may pay: copies come at any stage of a coin, so set your own.' : (d.migration_mcap ? `${d.note} Source: ${d.migration_mcap.source}.` : d.note);
    };
    $('sn-tp').value = d.take_profit_x; $('sn-hold').value = d.max_hold_hours ?? '';
    $('sn-loss').value = String(d.max_loss_pct);
    worst();
  }

  function recentRow(r) {
    const result = r.state === 'sniped' ? 'Bought at graduation' : r.state === 'passed' ? 'Passed; waiting to graduate' : r.state === 'failed' ? `Not bought: ${r.reason}` : r.state === 'skipped' ? `Skipped at graduation: ${r.reason}` : 'Being checked';
    return el('tr', {},
      el('td', {}, el('strong', {}, r.symbol || short(r.mint)), ' ', el('code', { class: 'small' }, short(r.mint))),
      el('td', { class: 'small' }, r.checked_at ? new Date(r.checked_at).toLocaleString() : '–'),
      el('td', { class: 'small' }, result),
      el('td', { class: 'num' }, r.mcap_sol ? `${Math.round(r.mcap_sol)} SOL` : '–'));
  }

  function budgetCard(b) {
    const room = b.room ? ` It can spend ${b.room.now_sol} SOL now (${b.room.buys_left_today} buys left today; ${b.room.used_in_all_sol} of ${b.total_sol} SOL used in all; ${b.room.source}).` : '';
    const card = el('div', { class: 'tile' },
      el('strong', {}, `${b.kind === 'copy' ? 'Copy budget' : 'Sniper budget'}: ${b.buy_sol} SOL a buy, ${b.day_sol} SOL a day, ${b.total_sol} SOL in all`),
      el('p', { class: 'small' }, `Never above a ${b.ceiling_sol} SOL market cap; never sells for less than its cost less ${b.max_loss_pct}%. Until ${new Date(b.valid_until).toLocaleDateString()}.${room}`),
      el('p', { class: 'small notice' }, b.disclosure.worst_case),
      ...(b.dex ? [el('p', { class: 'small' }, `Also copies buys on Raydium, Orca and Meteora, in pools at least ${b.min_pool_sol} SOL deep, each with the signature of RektBull's checks service. ${b.disclosure.dex || ''}`)] : []),
      el('div', { class: 'row small' },
        el('label', {}, 'Sell at (×)', el('input', { type: 'number', min: '1.01', step: '0.1', value: b.take_profit_x, id: `sn-e-tp-${b.id}` })),
        el('label', {}, 'Or after (hours)', el('input', { type: 'number', min: '0.1', step: '1', value: b.max_hold_hours ?? '', id: `sn-e-hold-${b.id}` })),
        el('button', { class: 'btn', type: 'button', onclick: () => saveExits(b.id) }, 'Save exits (no signature)'),
        el('button', { class: 'btn danger', type: 'button', onclick: () => cancel(b.id) }, 'Cancel the budget')));
    return card;
  }

  function positionRow(p) {
    const pl = p.value_sol !== null && p.cost_sol ? ` · now ${p.value_sol} SOL (${p.value_sol >= p.cost_sol ? '+' : ''}${Math.round((p.value_sol / p.cost_sol - 1) * 100)}%)` : '';
    return el('div', { class: 'tile small' },
      el('strong', {}, p.symbol || short(p.mint)), ` · ${p.state === 'open' ? 'held' : p.state === 'closed' ? `sold (${p.exit_reason || 'exit'})` : 'withdrawn'} · cost ${p.cost_sol} SOL${pl}${p.copy_wallet ? ` · copied ${short(p.copy_wallet)}` : ''}${p.venue === 'curve' ? ' · on pump.fun\'s curve' : ''}`,
      p.last_error ? el('div', { class: 'warn' }, p.last_error) : '',
      p.state === 'open' ? el('div', {}, el('button', { class: 'btn', type: 'button', onclick: () => withdraw(p.id) }, 'Withdraw to my wallet')) : '');
  }

  async function load() {
    try {
      const pub = await api('GET', '/v1/solana/sniper/recent');
      $('sn-recent').replaceChildren(...(pub.items.length ? pub.items.map(recentRow) : [el('tr', {}, el('td', { colspan: 4, class: 'small muted' }, 'Nothing checked yet.'))]));
      if (pub.off) { $('sn-off').hidden = false; $('sn-off').textContent = pub.off; }
      solUsd = pub.sol_usd || null;
      if (!defaults) fill(pub.defaults);
      $('sn-form').hidden = !!pub.off; // the settings and the worst case, for anyone; placing needs a signed-in wallet
      if (!RB.signedIn()) return;
      const mine = await api('GET', '/v1/solana/sniper');
      const open = mine.budgets.filter(b => b.state === 'open');
      $('sn-mine').hidden = !(open.length || mine.positions.length);
      $('sn-mine').replaceChildren(...open.map(budgetCard), ...(mine.positions.length ? [el('h3', {}, 'Coins it bought'), ...mine.positions.map(positionRow)] : []));
      // One budget of each kind: the form offers the kind the user hasn't placed yet.
      const kinds = new Set(open.map(b => b.kind));
      for (const o of $('sn-kind').options) o.disabled = kinds.has(o.value);
      if (kinds.has($('sn-kind').value)) $('sn-kind').value = kinds.has('snipe') ? 'copy' : 'snipe';
      if (kinds.size >= 2) $('sn-form').hidden = true;
    } catch (err) { say('sn-msg', err.message, 'bad'); }
  }

  async function place() {
    if (!RB.signedIn()) return say('sn-msg', 'Connect and sign in with your wallet first (top right): the budget is placed from your Solana wallet.', 'bad');
    const loss = Number($('sn-loss').value);
    const body = { kind: $('sn-kind').value, buy_sol: val('sn-buy'), day_sol: val('sn-day'), buys_per_day: val('sn-buys'), total_sol: val('sn-total'), days: val('sn-days'), ceiling_sol: val('sn-ceiling'), max_loss_pct: loss, take_profit_x: val('sn-tp'), max_hold_hours: val('sn-hold') || 'off' };
    try {
      say('sn-msg', 'Preparing your budget and running it in a simulation…');
      const p = await api('POST', '/v1/solana/sniper/budgets', body);
      const d = p.disclosure;
      if (!window.confirm([d.worst_case, d.checks_rule, d.contract, d.dex, d.exits, d.any_price].filter(Boolean).join('\n\n') + '\n\nPlace the budget? Your wallet signs it next.')) return say('sn-msg', 'Not placed.');
      say('sn-msg', 'Confirm it in your wallet…');
      // The limits you typed (an empty field: the default it showed), for the signing guard (GD-8).
      const or = (v, k) => (v === null || v === undefined ? defaults?.[k] : v);
      window.RBGuard?.expect('limits', { venue: 'solana_budget', buy: or(body.buy_sol, 'buy_sol'), day: or(body.day_sol, 'day_sol'), buys_per_day: or(body.buys_per_day, 'buys_per_day'), total: or(body.total_sol, 'total_sol'), days: or(body.days, 'days'), ceiling: or(body.ceiling_sol, 'ceiling_sol'), max_loss_pct: body.max_loss_pct });
      await signAndSend(p.solana.transaction);
      for (let i = 0; i < 20; i++) {
        const c = await api('POST', `/v1/solana/sniper/budgets/${p.budget.id}/confirm`);
        if (c.state === 'open') { say('sn-msg', 'Your budget is placed. It buys at the next graduation that passes the checks.', 'ok'); return load(); }
        await new Promise(r => setTimeout(r, 3000));
      }
      say('sn-msg', 'Sent. It shows here once it lands.');
    } catch (err) { say('sn-msg', err.message, 'bad'); }
  }

  async function saveExits(id) {
    try {
      await api('PUT', `/v1/solana/sniper/budgets/${id}/exits`, { take_profit_x: val(`sn-e-tp-${id}`), max_hold_hours: val(`sn-e-hold-${id}`) || 'off' });
      say('sn-msg', 'Exits saved. Every sale still stays above your budget\'s floor.', 'ok');
    } catch (err) { say('sn-msg', err.message, 'bad'); }
  }

  async function cancel(id) {
    try {
      const c = await api('POST', `/v1/solana/sniper/budgets/${id}/cancel`);
      if (!window.confirm(`${c.note} ${c.positions}\n\nCancel the budget? Your wallet signs it next.`)) return;
      await signAndSend(c.solana.transaction);
      say('sn-msg', 'Cancelled. It shows as cancelled within a minute.', 'ok');
      setTimeout(load, 15000);
    } catch (err) { say('sn-msg', err.message, 'bad'); }
  }

  async function withdraw(id) {
    try {
      const w = await api('POST', `/v1/solana/sniper/positions/${id}/withdraw`);
      await signAndSend(w.solana.transaction);
      say('sn-msg', 'Withdrawn to your wallet. RektBull no longer sells it.', 'ok');
      setTimeout(load, 15000);
    } catch (err) { say('sn-msg', err.message, 'bad'); }
  }

  for (const id of ['sn-buy', 'sn-day', 'sn-total', 'sn-loss']) $(id).addEventListener('input', worst);
  $('sn-place').addEventListener('click', place);
  RB.onSignedIn(load);
  load();
})();
