/* RektBull GMX page: automatic trading through a GMX subaccount key RektBull makes for one approval, and copying
 * Hyperliquid traders onto GMX (docs/GMX.md, "Automatic trading"). The user's wallet signs the terms for the key
 * (public/gmx-auto-core.js) and sends the one transaction that adds it on GMX, funding its gas from the wallet; the
 * terms are enforced by RektBull's signing service, not onchain and not by GMX, and the card says so. */
(function () {
  'use strict';
  const { RB } = window;
  const { el, say, api, short } = RB;
  const $ = id => document.getElementById(id);
  const ARBITRUM = '0xa4b1';
  const s = { ov: null, hl: null, remove: null };
  const gmx = () => RB.state.gmx;
  const usd = v => `$${Number(v).toLocaleString('en-US', { maximumFractionDigits: 2 })}`;
  const day = t => new Date(t).toLocaleDateString();
  const when = t => new Date(t).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });

  function sameWallet() {
    const { st } = gmx();
    if (!RB.state.provider) throw new Error('Connect your wallet first (the button at the top right), so it can sign.');
    if (String(RB.state.address).toLowerCase() !== st.wallet) throw new Error(`Switch your wallet to ${short(st.wallet)}, the one you signed in with.`);
  }
  /** One transaction to GMX on Arbitrum, from the signed-in wallet (checked by the signing guard first). */
  async function sendOne(t, label, msgId) {
    await RB.switchChain(ARBITRUM);
    sameWallet();
    return RB.sendCalls({ chain_id: ARBITRUM, atomic: true, calls: [{ to: t.to, data: t.data, value: `0x${BigInt(t.value || 0).toString(16)}`, label }] }, m => say(msgId, m));
  }

  async function load() {
    if (!gmx()?.st.wallet) return;
    $('auto-card').hidden = false;
    try { s.ov = await api('GET', '/v1/gmx/auto'); render(); } catch (err) { return say('a-msg', err.message, 'bad'); }
    if (s.ov.grant?.status !== 'active') { $('hlcopy-card').hidden = true; return; }
    try { s.hl = await api('GET', '/v1/gmx/hl-copy'); renderHl(); } catch (err) { say('h-msg', err.message, 'bad'); }
  }

  /* ── the approval ── */

  function render() {
    const o = s.ov, t = o.status;
    $('auto-terms').replaceChildren(...[
      ['How it works', t.how], ['What GMX enforces', t.gmx_enforces], ['What RektBull enforces, not onchain', t.not_onchain],
      ['The most you can lose', t.most_you_can_lose], ['RektBull\'s fee', t.fee], ['Gas', t.gas], ['Which trades', t.copies],
    ].filter(([, v]) => v).map(([k, v]) => el('li', {}, el('strong', {}, `${k}: `), v)));
    $('auto-off').hidden = t.enabled; $('auto-off').textContent = t.why_off || '';
    if (t.thin_markets) { $('a-thin-label').textContent = `${t.thin_markets.label}.`; $('a-thin-notice').textContent = t.thin_markets.notice; }
    $('a-lev').max = String(t.max_leverage); $('a-days').max = String(t.max_days);
    const g = o.grant;
    const active = g?.status === 'active';
    $('auto-setup').hidden = !t.enabled || active;
    $('a-stop').hidden = !g;
    // Removing the key on GMX is offered once RektBull has stopped using it (stopped, or an approval never finished).
    $('a-remove').hidden = active || !(o.remove || s.remove);
    $('a-funds-wrap').hidden = !active;
    if (active) {
      say('a-status', `On until ${day(g.valid_until)}, with the key ${short(g.subaccount)}: up to ${usd(g.max_trade_usd)} a trade and ${usd(g.max_day_usd)} in 24 hours, ${g.max_leverage}× at most, ${g.markets ? `${g.markets.length} market${g.markets.length === 1 ? '' : 's'}` : 'any market the rules allow'}${g.thin_markets ? ', thin markets included (you chose them)' : ''}, at most ${g.max_orders} orders on GMX.`, 'ok');
      const f = o.funds;
      $('a-funds').textContent = !f ? '' : f.error ? f.error
        : `Your wallet holds ${f.usdc} USDC (${f.usdc_approved} approved to GMX's Router), ${f.weth} WETH (${f.weth_approved} approved) and ${f.eth.toFixed(5)} ETH. Copies need their collateral in USDC, approved to GMX's Router; GMX tops the key's gas up from the approved WETH.`;
      if ($('a-usdc').value === '' && f && !f.error) $('a-usdc').value = String(Math.round(Math.max(f.usdc_approved, Math.min(g.max_day_usd, f.usdc)) * 100) / 100);
      if ($('a-weth').value === '' && f && !f.error) $('a-weth').value = String(Math.max(f.weth_approved, 0.005));
    } else if (g?.status === 'pending') {
      $('a-status').replaceChildren(g.terms_signed
        ? el('span', {}, 'Your terms are signed. Once your wallet\'s approval of the key confirms on Arbitrum, turn it on: ', el('button', { type: 'button', class: 'btn', onclick: () => activate(g.id) }, 'Turn it on'))
        : 'An approval was started and not finished: start again below.');
    } else say('a-status', t.enabled ? 'Off.' : '');
    $('a-orders-list').replaceChildren(...(o.orders.length ? o.orders.map(r => el('tr', {},
      el('td', { class: 'small nowrap' }, when(r.created_at)),
      el('td', {}, `${r.kind === 'stop' ? 'Stop-loss' : r.kind === 'cancel' ? 'Cancel stop-loss' : r.kind === 'close' ? 'Close' : 'Open'} ${r.side}`),
      el('td', {}, gmx().st.byMarket.get(r.market)?.symbol || short(r.market)),
      el('td', { class: 'num' }, r.size_usd ? usd(r.size_usd) : '–'),
      el('td', { class: 'small' }, r.source === 'hl_copy' ? `Hyperliquid (${r.hl_coin})` : 'GMX trader'),
      el('td', { class: 'small' }, r.status, r.error ? el('div', { class: 'muted' }, r.error) : '')))
      : [el('tr', {}, el('td', { colspan: 6, class: 'muted' }, 'No automatic orders yet.'))]));
  }

  /** GMX market addresses for the symbols typed (every USDC market of that coin); none typed: null (any). */
  function marketsFor(text) {
    const want = text.split(/[\s,]+/).map(x => x.trim().toUpperCase()).filter(Boolean);
    if (!want.length) return null;
    const all = gmx().st.markets;
    if (!all.length) throw new Error('GMX\'s markets haven\'t loaded yet: try again in a moment, or leave Markets empty.');
    const out = [];
    for (const w of want) {
      const found = all.filter(m => String(m.symbol).toUpperCase() === w);
      if (!found.length) throw new Error(`GMX has no market with USDC collateral for ${w}.`);
      out.push(...found.map(m => m.market));
    }
    return [...new Set(out)];
  }

  async function grant() {
    const btn = $('a-go'); btn.disabled = true;
    try {
      sameWallet();
      const t = s.ov.status;
      const thin = $('a-thin').checked;
      if (thin && !confirm(`You're choosing to let automatic trading open in thin markets:\n\n${t.thin_markets.notice}\n\n${t.most_you_can_lose} Go ahead?`)) return;
      const body = {
        max_trade_usd: Number($('a-trade').value), max_day_usd: Number($('a-day').value), max_leverage: Number($('a-lev').value),
        days: Number($('a-days').value), max_orders: Number($('a-orders').value), float_eth: Number($('a-float').value), top_up_eth: Number($('a-topup').value),
        markets: marketsFor($('a-markets').value), thin_markets: thin, ...(thin ? { accept_risks: true } : {}),
      };
      say('a-msg', 'Preparing the key…');
      // What you typed, for the signing guard: the terms and the approval are held to it (GD-8).
      window.RBGuard.expect('limits', { venue: 'gmx', ...body });
      const prep = await api('POST', '/v1/gmx/auto/prepare', body);
      const g = prep.grant;
      // The key RektBull made for this approval: the signing guard accepts terms and an approval for it, and no other.
      window.RBGuard.expect('given', g.subaccount);
      await RB.switchChain(ARBITRUM);
      sameWallet();
      say('a-msg', `First your wallet signs your terms for the key ${short(g.subaccount)} (a message, not a transaction): up to ${usd(g.max_trade_usd)} a trade, ${usd(g.max_day_usd)} in 24 hours, ${g.max_leverage}× at most, until ${day(g.valid_until)}.`);
      const td = prep.typed_data;
      const typed = { domain: td.domain, primaryType: td.primaryType, message: td.message, types: { EIP712Domain: [{ name: 'name', type: 'string' }, { name: 'version', type: 'string' }, { name: 'chainId', type: 'uint256' }], ...td.types } };
      const signature = await RB.request('eth_signTypedData_v4', [RB.state.address, JSON.stringify(typed)]);
      const signed = await api('POST', '/v1/gmx/auto/terms', { grant_id: g.id, issued_at: td.message.issuedAt, signature });
      say('a-msg', `Now your wallet sends one transaction to GMX's SubaccountRouter: it adds the key on GMX until ${day(g.valid_until)}, for at most ${g.max_orders} orders, sends the key ${g.float_eth} ETH from your wallet for gas, and lets GMX top it up by up to ${g.top_up_eth} ETH of your WETH after each order.`);
      await sendOne(signed.approval, 'Add the key on GMX', 'a-msg');
      await activate(g.id);
    } catch (err) { say('a-msg', err.message, 'bad'); } finally { btn.disabled = false; }
  }

  /** Turns the grant on once GMX shows the key (a node may be a block behind the wallet's receipt: tried a few times). */
  async function activate(id) {
    for (let i = 0; ; i++) {
      try {
        await api('POST', '/v1/gmx/auto/activate', { grant_id: id });
        say('a-msg', 'Automatic trading is on. Approve the USDC your copies may use (and WETH for the key\'s gas) below.', 'ok');
        return load();
      } catch (err) {
        if (err.data?.error !== 'not_approved_yet' || i >= 4) throw err;
        say('a-msg', 'Waiting for GMX to show the key…');
        await RB.sleep(3000);
      }
    }
  }

  async function approve() {
    const btn = $('a-approve'); btn.disabled = true;
    try {
      sameWallet();
      // Cut to 6 decimals, never rounded up: the precision the approvals are encoded in, so what's sent, what the guard
      // holds them to and what the wallet approves are the same amount (#259 review).
      // Cut the typed digits before they become a number: Number() and toFixed both round (0.0049999999999999999 → 0.005).
      // Only plain decimals are taken: an exponent (4.9999999999999999e-3) would round as it's read.
      const six = v => {
        const typed = String(v).trim();
        if (!/^\d*\.?\d*$/.test(typed) || !/\d/.test(typed)) throw new Error('Type each amount as a plain number, like 250 or 0.005.');
        return Number(typed.includes('.') ? typed.slice(0, typed.indexOf('.') + 7) : typed);
      };
      const body = {};
      if ($('a-usdc').value !== '') body.usdc = six($('a-usdc').value);
      if ($('a-weth').value !== '') body.weth = six($('a-weth').value);
      // What you typed, for the signing guard: the approvals to GMX's Router are held to it (audit GD-9).
      window.RBGuard.expect('allowance', { venue: 'gmx', usdc: body.usdc ?? null, weth: body.weth ?? null });
      const prep = await api('POST', '/v1/gmx/auto/allowances', body);
      await RB.switchChain(prep.chain_id);
      sameWallet();
      say('a-msg', `Your wallet will show ${prep.calls.map(c => c.label).join('; then ')}.`);
      await RB.sendCalls(prep, m => say('a-msg', m));
      say('a-msg', 'Approved.', 'ok');
      await load();
    } catch (err) { say('a-msg', err.message, 'bad'); } finally { btn.disabled = false; }
  }

  async function stop() {
    const btn = $('a-stop'); btn.disabled = true;
    try {
      const out = await api('POST', '/v1/gmx/auto/stop');
      s.remove = out.remove || null;
      say('a-msg', out.note, 'ok');
      await load();
      if (s.remove && confirm('Also remove the key on GMX now? Your wallet sends one transaction to GMX\'s SubaccountRouter. (Cancel: RektBull already sends nothing more; the key ends on GMX at its end date.)')) await remove();
    } catch (err) { say('a-msg', err.message, 'bad'); } finally { btn.disabled = false; }
  }
  async function remove() {
    try {
      sameWallet();
      await sendOne(s.remove || s.ov.remove, 'Remove the key on GMX', 'a-msg');
      s.remove = null;
      say('a-msg', 'The key is removed on GMX: it can\'t place any order for you.', 'ok');
      await load();
    } catch (err) { say('a-msg', err.message, 'bad'); }
  }

  /* ── copying Hyperliquid traders onto GMX ── */

  function renderHl() {
    const c = s.hl;
    $('hlcopy-card').hidden = false;
    $('h-terms').replaceChildren(...[
      ['What\'s copied', c.copies], ['What isn\'t', c.doesnt_copy], ['Markets', c.markets], ['What GMX enforces', c.enforced_by_gmx],
      ['What RektBull enforces, not onchain', c.enforced_by_rektbull], ['Which trades', c.copies_by], ['Timing', c.delay], ['The most you can lose', c.most_you_can_lose], ['Note', c.not_advice],
    ].filter(([, v]) => v).map(([k, v]) => el('li', {}, el('strong', {}, `${k}: `), v)));
    $('h-follows').replaceChildren(...c.follows.filter(f => f.status === 'active').map(f => el('div', { class: 'row small' },
      `Copying ${short(f.leader)}: ${usd(f.trade_usd)} a copy, up to ${f.max_leverage}×, stop-loss ${f.stop_loss_pct}%. `,
      el('button', { class: 'btn', type: 'button', onclick: () => stopHl(f, false) }, 'Stop'),
      el('button', { class: 'link', type: 'button', onclick: () => stopHl(f, true) }, 'Stop and close its copies'))));
    $('h-trades').replaceChildren(...(c.trades.length ? c.trades.map(t => el('tr', {},
      el('td', { class: 'small nowrap' }, when(t.created_at)), el('td', {}, short(t.leader)), el('td', {}, t.coin), el('td', {}, t.side),
      el('td', { class: 'small' }, t.status, t.reason ? el('div', { class: 'muted' }, t.reason) : '')))
      : [el('tr', {}, el('td', { colspan: 5, class: 'muted' }, 'No copies yet: they show here as the traders you copy open and close.'))]));
  }
  async function followHl() {
    const btn = $('h-go'); btn.disabled = true;
    try {
      const out = await api('POST', '/v1/gmx/hl-copy', { leader: $('h-leader').value.trim(), trade_usd: Number($('h-trade').value), max_leverage: Number($('h-lev').value), stop_loss_pct: Number($('h-sl').value) });
      say('h-msg', `Copying ${short(out.follow.leader)} onto GMX.${out.note ? ` ${out.note}` : ''}`, 'ok');
      $('h-leader').value = '';
      await load();
    } catch (err) { say('h-msg', err.message, 'bad'); } finally { btn.disabled = false; }
  }
  async function stopHl(f, close) {
    try {
      const out = await api('POST', `/v1/gmx/hl-copy/${f.id}/stop`, { close });
      say('h-msg', `Stopped copying ${short(f.leader)}.${out.closes?.length ? ` Closing ${out.closes.length} cop${out.closes.length === 1 ? 'y' : 'ies'}.` : ''}`, 'ok');
      await load();
    } catch (err) { say('h-msg', err.message, 'bad'); }
  }

  $('a-go').addEventListener('click', grant);
  $('a-approve').addEventListener('click', approve);
  $('a-stop').addEventListener('click', stop);
  $('a-remove').addEventListener('click', remove);
  $('h-go').addEventListener('click', followHl);
  RB.state.gmxAuto = { load };
})();
