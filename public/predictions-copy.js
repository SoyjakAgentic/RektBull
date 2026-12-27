/* The Predictions page's copy trading (docs/POLYMARKET.md, "Copy trading"): follow Polymarket traders, see their
 * trades, copy one with a tap (the user's own wallet signs, through predictions.js), or let the automatic-trading key
 * copy them within the user's limits. Polymarket's leaderboard is shown to find traders; RektBull doesn't vet them. */
(function () {
  'use strict';
  const RB = window.RB;
  const { el, say, api, short } = RB;
  const $ = id => document.getElementById(id);
  if (!$('copy-card')) return;
  const pm = () => RB.state.pm;
  const LABELS = {
    how: 'How it reads them', one_tap: 'Copying with a tap', automatic: 'Copying automatically', doesnt_copy: 'What isn\'t copied automatically',
    fee: 'What it costs', enforced_by_rektbull: 'Who keeps the rules', most_you_can_lose: 'The most you can lose', not_advice: 'Before you follow anyone',
  };
  const cents = p => `${Math.round(p * 1000) / 10}¢`;
  const usd = v => (v === null || v === undefined ? '—' : `${v < 0 ? '−' : ''}$${Math.abs(Math.round(v)).toLocaleString('en-US')}`);
  const when = t => new Date(t).toLocaleString();
  const msg = (m, k) => say('copy-msg', m, k);
  let o = null;
  const signalId = Number(new URLSearchParams(location.search).get('signal')) || null;

  const nameOf = leader => o?.follows.find(f => f.leader === leader)?.label || short(leader);
  /** Asks once more before thin books are taken (polymarket/copy.js optIns()), naming the risk. False: the user backed out. */
  const confirmThin = () => window.confirm(`You're choosing to copy this trader automatically also where the book is thin:\n\n${o.opt_ins.thin_books.notice}\n\n${o.most_you_can_lose}\n\nGo ahead?`);

  function followCard(f) {
    const id = x => `cp-${x}-${f.id}`;
    return el('div', { class: 'tile small' },
      el('strong', {}, f.label || short(f.leader)), ' ', el('a', { href: `https://polymarket.com/profile/${f.leader}`, target: '_blank', rel: 'noopener' }, short(f.leader)),
      ` · ${f.automatic ? 'copied automatically' : 'copy with a tap'} · $${f.order_usd} a copy, at most ${f.max_over_cents}¢ past their price${f.follow_sells ? ', following their sales' : ''}${f.thin_books ? ', also in thin books' : ''}`,
      el('div', { class: 'row' },
        el('label', { class: 'inline' }, '$', el('input', { type: 'number', min: '5', step: '1', value: f.order_usd, size: '6', id: id('usd') })),
        el('label', { class: 'inline' }, el('input', { type: 'number', min: '0', max: '20', step: '0.5', value: f.max_over_cents, size: '4', id: id('over') }), '¢'),
        el('label', { class: 'inline' }, el('input', { type: 'checkbox', id: id('auto'), ...(f.automatic ? { checked: '' } : {}) }), ' automatic'),
        el('label', { class: 'inline' }, el('input', { type: 'checkbox', id: id('sells'), ...(f.follow_sells ? { checked: '' } : {}) }), ' sales'),
        el('label', { class: 'inline' }, el('input', { type: 'checkbox', id: id('alerts'), ...(f.alerts ? { checked: '' } : {}) }), ' alerts'),
        el('label', { class: 'inline', title: o?.opt_ins?.thin_books?.notice || '' }, el('input', { type: 'checkbox', id: id('thin'), ...(f.thin_books ? { checked: '' } : {}) }), ' thin books'),
        el('button', { type: 'button', onclick: () => save(f) }, 'Save'),
        el('button', { type: 'button', class: 'danger', onclick: () => stop(f) }, 'Stop following')));
  }

  function signalRow(s) {
    const mine = s.id === signalId;
    return el('tr', mine ? { class: 'hl' } : {},
      el('td', {}, when(s.traded_at)), el('td', {}, nameOf(s.leader)),
      el('td', {}, `${s.side === 'BUY' ? 'Bought' : 'Sold'} ${s.outcome || ''}`, el('div', { class: 'sub' }, s.title || s.market_slug || '')),
      el('td', { class: 'num' }, cents(s.price)), el('td', { class: 'num' }, `$${s.usd.toLocaleString('en-US')}`),
      el('td', {}, Date.now() - new Date(s.traded_at) < 86400000 ? el('button', { type: 'button', onclick: () => copyOne(s) }, s.side === 'BUY' ? 'Copy' : 'Sell mine too') : ''));
  }

  async function load() {
    if (!RB.signedIn()) { $('copy-about').textContent = 'Sign in with an EVM wallet to follow Polymarket traders.'; return loadLeaders(); }
    try {
      o = await api('GET', '/v1/polymarket/copy');
      $('copy-about').textContent = `Follow any Polymarket trader: see their trades, copy one with a tap (your wallet signs), or copy them automatically within your automatic-trading limits. ${o.how}`;
      $('copy-off').hidden = !o.why_off; $('copy-off').textContent = o.why_off || '';
      $('copy-form').hidden = !!o.why_off;
      $('copy-disclosures').hidden = false;
      $('copy-disclosures').replaceChildren(...Object.entries(LABELS).filter(([k]) => o[k]).flatMap(([k, n]) => [el('dt', {}, n), el('dd', {}, o[k])]));
      $('cp-auto').disabled = !o.automatic_enabled || o.session?.status !== 'active';
      $('cp-optins-wrap').hidden = !o.opt_ins?.thin_books;
      $('cp-thin-notice').textContent = o.opt_ins?.thin_books?.notice || '';
      $('cp-auto').title = !o.automatic_enabled ? o.automatic_why_off : o.session?.status !== 'active' ? 'Turn on automatic trading below first.' : '';
      const live = o.follows.filter(f => f.status === 'active');
      $('copy-follows').replaceChildren(...live.map(followCard));
      $('copy-signals').replaceChildren(...(o.signals.length ? o.signals.map(signalRow) : [el('tr', {}, el('td', { colspan: 6, class: 'muted' }, live.length ? 'No trades yet since you followed.' : 'Follow a trader to see their trades here.'))]));
      $('copy-orders-wrap').hidden = !o.copies.length;
      $('copy-orders').replaceChildren(...o.copies.map(c => el('tr', {},
        el('td', {}, when(c.created_at)), el('td', {}, `${c.side === 'BUY' ? `Buy $${c.amount_usd ?? '—'}` : `Sell ${c.shares ?? '—'} shares`} of ${c.outcome || ''}`, el('div', { class: 'sub' }, c.market || '')),
        el('td', { class: 'num' }, c.price_limit === null ? '—' : cents(c.price_limit)),
        el('td', { class: 'num' }, c.filled_usd === null ? '—' : `$${c.filled_usd.toFixed(2)}`),
        el('td', {}, c.status, c.error ? el('div', { class: 'sub' }, c.error) : '', retryNote(c)))));
      if (signalId) { const s = o.signals.find(x => x.id === signalId); if (s) $('copy-card').scrollIntoView(); }
    } catch (err) { msg(err.message, 'bad'); }
    await loadLeaders();
  }

  /** Whether a failed copied sale will be tried again (#220 review): its last message alone doesn't say. */
  function retryNote(c) {
    if (c.retry) {
      const at = t => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
      return el('div', { class: 'sub' }, `Trying again: next try about ${at(c.retry.next_at)}, the last by ${at(c.retry.until)}.`);
    }
    if (c.side === 'SELL' && c.status === 'failed' && /RektBull tries again/.test(c.error || '')) return el('div', { class: 'sub' }, 'No more tries: sell it on this page if you want out.');
    return '';
  }

  async function loadLeaders() {
    try {
      const b = await api('GET', `/v1/polymarket/copy/leaders?period=${$('cp-period').value}`);
      $('copy-leaders').replaceChildren(...b.leaders.map(l => el('tr', {},
        el('td', { class: 'num' }, String(l.rank)), el('td', {}, l.name || short(l.address), l.verified ? ' ✓' : '', el('div', { class: 'sub' }, short(l.address))),
        el('td', { class: `num ${l.pnl_usd > 0 ? 'up' : l.pnl_usd < 0 ? 'down' : ''}` }, usd(l.pnl_usd)),
        el('td', {}, el('button', { type: 'button', onclick: () => { $('cp-leader').value = l.address; if (l.name && !$('cp-label').value) $('cp-label').value = l.name.slice(0, 40); look(); } }, 'Look')))));
      $('copy-leaders-note').textContent = `${b.how} ${b.note} Source: ${b.source}.`;
    } catch (err) { $('copy-leaders-note').textContent = `Polymarket's leaderboard couldn't be read: ${err.message}`; }
  }

  // RektBull's own boards (polymarket/rankings.js): by profit from each trader's own positions, by stated rules.
  const BADGES = {
    consistent: ['Consistent', 'ok', 'On the 7-, 30- and 90-day boards at once.'],
    one_big_win: ['One big win', '', 'One market made over half of the profit.'],
  };
  let pmWindow = '7d';
  const pct = v => (v === null || v === undefined ? '—' : `${v > 0 ? '+' : ''}${v}%`);
  const pick = (address, name) => { $('cp-leader').value = address; if (name && !$('cp-label').value) $('cp-label').value = String(name).slice(0, 40); look(); };
  async function loadRanks() {
    // Sent here from another board ("Look" on the Launches page's All venues): that trader, looked up.
  const fromBoard = new URLSearchParams(location.search).get('copy');
  if (/^0x[0-9a-fA-F]{40}$/.test(fromBoard || '')) { $('cp-leader').value = fromBoard.toLowerCase(); look(); }
  for (const b of document.querySelectorAll('#copy-card [data-pm-window]')) b.setAttribute('aria-pressed', String(b.dataset.pmWindow === pmWindow));
    try {
      const r = await api('GET', `/v1/polymarket/rankings?window=${pmWindow}`);
      $('pm-ranks-rules').replaceChildren(...r.rules.map(t => el('li', {}, t)));
      $('pm-ranks').replaceChildren(...r.traders.map(t => el('tr', {},
        el('td', { class: 'num' }, String(t.rank)),
        el('td', {}, el('a', { href: t.profile_url, target: '_blank', rel: 'noopener' }, t.name || short(t.address)), el('div', { class: 'sub' }, short(t.address)),
          t.badges.length ? el('div', {}, ...t.badges.map(b => el('span', { class: `tag ${BADGES[b]?.[1] || ''}`.trim(), style: 'margin-left:0;margin-right:6px', title: BADGES[b]?.[2] || '' }, BADGES[b]?.[0] || b))) : null),
        el('td', { class: `num ${t.profit_usd > 0 ? 'up' : t.profit_usd < 0 ? 'down' : ''}` }, usd(t.profit_usd), el('div', { class: 'sub' }, pct(t.return_pct))),
        el('td', { class: 'num' }, String(t.markets), el('div', { class: 'sub' }, t.win_rate_pct === null ? '—' : `${t.win_rate_pct}% won`)),
        el('td', { class: 'num' }, t.no_losses ? 'no losses' : t.profit_factor === null ? '—' : String(t.profit_factor)),
        el('td', { class: `num ${t.open_loss_usd < 0 ? 'down' : ''}` }, t.open_loss_usd < 0 ? usd(t.open_loss_usd) : '—'),
        el('td', { class: 'num nowrap' }, usd(t.best_usd), t.best_share_pct === null ? '' : el('div', { class: 'sub' }, `${t.best_share_pct}% of profit`)),
        el('td', {}, el('button', { type: 'button', class: 'btn', onclick: () => pick(t.address, t.name) }, 'Look')))));
      const read = r.read ? ` ${r.read.traders} traders read${r.read.unreadable ? `, ${r.read.unreadable} couldn't be (left out)` : ''}, ${new Date(r.computed_at).toLocaleString()}.` : '';
      const failed = r.last_failed ? ` The last refresh failed (${r.last_failed.why}); this is the one before.` : '';
      $('pm-ranks-note').textContent = (r.empty_reason && r.last_failed ? `RektBull's ranking couldn't be worked out yet: ${r.last_failed.why}.` : '') || r.empty_reason
        || `${r.traders.length ? '' : `No trader meets the rules for the last ${{ '24h': '24 hours', '7d': '7 days', '30d': '30 days', '90d': '90 days' }[r.window]}. `}Ranked by their own profit: what a copier would have made isn't worked out on Polymarket (a copy buys after the trader, at the price then).${read}${failed} Source: ${r.source}.`;
    } catch (err) { $('pm-ranks-note').textContent = `RektBull's ranking couldn't be read: ${err.message}`; }
  }

  async function look() {
    try {
      const t = await api('GET', `/v1/polymarket/copy/traders/${encodeURIComponent($('cp-leader').value.trim())}`);
      const r = t.results;
      const line = (n, x) => (x.error ? `${n}: ${x.error}` : x.note ? `${n}: ${x.note}` : `${n}: ${usd(x.pnl_usd)}${x.rank ? ` (#${x.rank})` : ''}`);
      $('cp-trader').replaceChildren(
        el('p', {}, el('strong', {}, t.name || short(t.address)), ' · ', [line('a day', r.day), line('a week', r.week), line('a month', r.month), line('all time', r.all)].join(' · ')),
        el('p', { class: 'muted' }, t.open_positions ? `${t.open_positions.count} open positions worth ${usd(t.open_positions.value_usd)}. ` : `${t.open_positions_error} `, t.results_how, ' ', t.note),
        ...(t.recent_trades?.length ? [el('ul', {}, ...t.recent_trades.slice(0, 8).map(s => el('li', {}, `${when(s.traded_at)}: ${s.side === 'BUY' ? 'bought' : 'sold'} ${s.outcome || ''} at ${cents(s.price)} ($${s.usd}), ${s.title || ''}`)))] : [el('p', { class: 'muted' }, t.recent_trades_error || 'No trades in the last 7 days.')]));
    } catch (err) { msg(err.message, 'bad'); }
  }

  async function follow() {
    try {
      if (!RB.signedIn()) throw new Error('Sign in with your wallet first (the button at the top right).');
      if ($('cp-auto').checked && !window.confirm(`${o.automatic}\n\n${o.enforced_by_rektbull}\n\n${o.fee}\n\n${o.most_you_can_lose}\n\nCopy this trader automatically?`)) return;
      const thin = $('cp-thin').checked;
      if (thin && !confirmThin()) return;
      const r = await api('POST', '/v1/polymarket/copy/follows', {
        thin_books: thin, ...(thin ? { accept_risks: true } : {}),
        leader: $('cp-leader').value.trim(), label: $('cp-label').value.trim() || null, order_usd: Number($('cp-usd').value), max_over_cents: Number($('cp-over').value),
        min_leader_usd: Number($('cp-min-leader').value), min_hours_left: Number($('cp-hours').value), alerts: $('cp-alerts').checked, automatic: $('cp-auto').checked, follow_sells: $('cp-sells').checked,
      });
      msg(`Following. ${r.note}`, 'ok');
      $('cp-leader').value = ''; $('cp-label').value = ''; $('cp-thin').checked = false; $('cp-trader').replaceChildren();
      await load();
    } catch (err) { msg(err.message, 'bad'); }
  }

  async function save(f) {
    const v = x => $(`cp-${x}-${f.id}`);
    try {
      if (v('auto').checked && !f.automatic && !window.confirm(`${o.automatic}\n\n${o.enforced_by_rektbull}\n\n${o.fee}\n\n${o.most_you_can_lose}\n\nCopy this trader automatically?`)) return;
      const thinOn = v('thin').checked && !f.thin_books;
      if (thinOn && !confirmThin()) return;
      await api('PUT', `/v1/polymarket/copy/follows/${f.id}`, {
        order_usd: Number(v('usd').value), max_over_cents: Number(v('over').value), automatic: v('auto').checked, follow_sells: v('sells').checked, alerts: v('alerts').checked,
        thin_books: v('thin').checked, ...(thinOn ? { accept_risks: true } : {}),
        // the follow as this page shows it: a save from a page older than another save is refused, not written over it
        seen: { order_usd: f.order_usd, max_over_cents: f.max_over_cents, automatic: f.automatic, follow_sells: f.follow_sells, alerts: f.alerts, thin_books: f.thin_books,
          min_hours_left: f.min_hours_left, min_leader_usd: f.min_leader_usd, label: f.label },
      });
      msg('Saved.', 'ok');
      await load();
    } catch (err) { msg(err.message, 'bad'); }
  }

  async function stop(f) {
    try {
      const r = await api('POST', `/v1/polymarket/copy/follows/${f.id}/stop`, {});
      msg(`Stopped following. ${r.note || ''}`, 'ok');
      await load();
    } catch (err) { msg(err.message, 'bad'); }
  }

  /** A copy for the user's own wallet: a buy of the follow's amount, or a sale of the same share of their position the trader sold of theirs. */
  async function copyOne(s) {
    try {
      if (!pm()?.wallet?.wallet) throw new Error('Set up your Polymarket wallet first (the card above).');
      if (!RB.state.provider) throw new Error('Connect your wallet first (the button at the top right), so it can sign.');
      const f = o.follows.find(x => x.leader === s.leader && x.status === 'active');
      const body = {};
      if (s.side === 'BUY') {
        const amount = window.prompt(`Copy: buy ${s.outcome || 'it'} at no more than ${cents(Math.min(0.999, s.price + (f?.max_over_cents ?? 3) / 100))}. Spend how many dollars (fees included)?`, String(f?.order_usd ?? 25));
        if (amount === null) return;
        body.amount_usd = amount;
      } else {
        const p = await api('GET', `/v1/polymarket/positions?wallet=${pm().wallet.wallet}`);
        const held = p.positions.find(x => x.asset_id === s.asset_id)?.size || 0;
        if (!(held > 0)) throw new Error('You hold none of this outcome.');
        const size = window.prompt(`The trader sold ${s.outcome || 'it'} at ${cents(s.price)}. You hold ${held} shares. Sell how many (at no less than ${cents(Math.max(0.001, s.price - (f?.max_over_cents ?? 3) / 100))})?`, String(held));
        if (size === null) return;
        body.size = size;
      }
      msg('Preparing the copy from the live book…');
      const p = await api('POST', `/v1/polymarket/copy/signals/${s.id}/order`, body);
      // For the signing guard (GD-5): the outcome and side of the trade you tapped, your amount, the price shown.
      p.chosen = { tokenId: s.asset_id, side: s.side, usd: body.amount_usd ?? null, shares: body.size ?? null, price: String(p.summary.price) };
      $('copy-plan').hidden = false;
      $('copy-plan').replaceChildren(
        el('p', {}, `${p.summary.side === 'BUY' ? 'Buy' : 'Sell'} ${p.summary.shares} shares of "${p.market.outcome}" at ${p.summary.side === 'BUY' ? 'up to' : 'down to'} ${cents(Number(p.summary.price))} (the trader: ${cents(p.copy.trader_price)}).`),
        el('p', { class: 'small' }, `Fees: ${p.fee.how}`), el('p', { class: 'small muted' }, p.not_advice));
      // Its messages name it; its progress stops showing once another copy is started, and its result always shows.
      const label = `Copy: ${p.summary.side === 'BUY' ? 'buy' : 'sell'} "${p.market.outcome}"`;
      const mine = ++copying;
      const answer = await pm().sendOrder(p, (m, k) => { if (copying === mine) msg(`${label}: ${m}`, k); }).catch(err => { throw new Error(`${label}: ${err.message}`); });
      msg(`${label}: ${pm().answered(answer)}${answer.unrecorded ? ' ' + pm().UNRECORDED : ''}`, 'ok');
      await pm().loadPositions();
    } catch (err) { msg(err.message, 'bad'); }
  }
  let copying = 0;

  $('cp-follow').addEventListener('click', follow);
  $('cp-look').addEventListener('click', look);
  $('cp-period').addEventListener('change', loadLeaders);
  for (const b of document.querySelectorAll('#copy-card [data-pm-window]')) b.addEventListener('click', () => { pmWindow = b.dataset.pmWindow; loadRanks(); });
  // Once, when it's near the screen: it changes every 6 hours, not with the user's follows, and sits far down the page.
  if ('IntersectionObserver' in window) {
    const seen = new IntersectionObserver(entries => { if (entries.some(e => e.isIntersecting)) { seen.disconnect(); loadRanks(); } }, { rootMargin: '300px' });
    seen.observe($('pm-ranks'));
  } else loadRanks();
  RB.onSignedIn(load);
  load();
})();
