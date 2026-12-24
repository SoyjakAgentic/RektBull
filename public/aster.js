/* RektBull Aster page (docs/ASTER.md): Aster's perp markets, and trading from the user's own Aster account through a
 * trading key made and kept in this browser. The user's wallet approves the key (perps only, never withdrawals) and
 * RektBull's builder fee; every request is signed here and passed on by RektBull's relay, which never signs. */
(function () {
  'use strict';
  const { ethers, AsterCore: A, RB } = window;
  const { el, say, api, short } = RB;
  const $ = id => document.getElementById(id);
  const st = { config: null, markets: [], bySymbol: new Map(), wallet: null, agents: null, builders: null, positions: [], timer: null };
  const usdFmt = v => (v === null || v === undefined || Number.isNaN(Number(v)) ? '–' : `$${Number(v).toLocaleString('en-US', { maximumFractionDigits: Math.abs(v) >= 100 ? 0 : 2 })}`);
  const price = v => (v === null || v === undefined ? '–' : Number(v).toLocaleString('en-US', { maximumSignificantDigits: 6 }));
  const pct = v => (v === null || v === undefined ? '–' : `${v > 0 ? '+' : ''}${Number(v).toFixed(2)}%`);
  const needWallet = () => { if (!RB.state.provider) throw new Error('Connect your wallet first (the button at the top right), so it can sign.'); };

  /* ── the chart (public/chart.js): the market picked for an order, with the user's position and orders on it ── */

  function chartLines(symbol) {
    const lines = [];
    const p = st.positions.find(x => x.symbol === symbol);
    if (p) {
      lines.push({ price: Number(p.entryPrice), kind: 'entry', label: `Your ${Number(p.positionAmt) > 0 ? 'long' : 'short'} entry` });
      if (Number(p.liquidationPrice)) lines.push({ price: Number(p.liquidationPrice), kind: 'liq', label: 'Liquidation' });
    }
    for (const o of st.orders || []) {
      if (o.symbol !== symbol) continue;
      if (/^TAKE_PROFIT/.test(o.type)) lines.push({ price: Number(o.stopPrice), kind: 'tp', label: 'Take-profit' });
      else if (/^STOP/.test(o.type)) lines.push({ price: Number(o.stopPrice), kind: 'stop', label: o.reduceOnly || o.closePosition ? 'Stop-loss' : 'Stop order' });
      else if (o.type === 'LIMIT') lines.push({ price: Number(o.price), kind: 'order', label: `Limit ${String(o.side).toLowerCase()}` });
    }
    return lines;
  }
  let chartFor = null;
  const chart = window.RBChart.mount($('aster-chart'), {
    venue: 'aster', api,
    market: () => chartFor,
    title: () => (chartFor ? `${st.bySymbol.get(chartFor)?.base || chartFor} on Aster` : 'Price'),
    lines: () => chartLines(chartFor),
  });
  /** The chart follows the market picked for an order. */
  function chartMarket() {
    const symbol = $('o-market').value || null;
    if (symbol === chartFor) return;
    chartFor = symbol;
    chart.load();
  }

  /* ── markets ── */

  async function loadMarkets() {
    try {
      const out = await api('GET', '/v1/aster/markets');
      st.markets = out.markets;
      st.bySymbol = new Map(out.markets.map(m => [m.symbol, m]));
      renderMarkets();
      say('markets-msg', `${out.markets.length} perps, from ${out.source}, read ${new Date(out.read_at).toLocaleTimeString()}.`);
      $('o-market').replaceChildren(...out.markets.map(m => el('option', { value: m.symbol }, `${m.base} (${m.symbol})`)));
      showPlan();
    } catch (err) { $('markets').replaceChildren(); say('markets-msg', err.message, 'bad'); }
  }
  function renderMarkets() {
    const q = $('m-filter').value.trim().toUpperCase();
    const rows = st.markets.filter(m => !q || m.symbol.includes(q)).slice(0, 100);
    $('markets').replaceChildren(...rows.map(m => el('tr', {},
      el('td', {}, el('button', { class: 'link', type: 'button', onclick: () => { $('o-market').value = m.symbol; showPlan(); $('order-card').scrollIntoView({ behavior: 'smooth' }); } }, m.base), el('span', { class: 'muted small' }, ` ${m.symbol}`)),
      el('td', { class: 'num' }, price(m.mark)), el('td', { class: 'num' }, pct(m.change_pct)),
      el('td', { class: 'num' }, m.funding === null ? '–' : `${(m.funding * 100).toFixed(4)}%`), el('td', { class: 'num' }, usdFmt(m.volume_usd)))));
  }
  $('m-filter').addEventListener('input', renderMarkets);

  /* ── the trading key: made here, kept here, approved by the wallet ── */

  const keyName = () => `rb_aster_agent:${st.config.network}:${st.wallet}`;
  function storedAgent() {
    try { const a = JSON.parse(localStorage.getItem(keyName()) || 'null'); return a && a.key && a.address ? a : null; } catch { return null; }
  }
  /** The key, when it's here, approved on Aster (as far as read) and not expired. */
  function agentWallet() {
    const a = storedAgent();
    if (!a || a.expired <= Date.now()) return null;
    if (st.agents && !st.agents.some(x => String(x.agentAddress).toLowerCase() === a.address.toLowerCase())) return null;
    return new ethers.Wallet(a.key);
  }
  const opts = () => ({ user: st.wallet, network: st.config.network });

  /** A request signed by the trading key, through the relay. */
  async function agentCall(action, params = {}) {
    const w = agentWallet();
    if (!w) throw new Error('Make and approve a trading key first (above).');
    const signed = await A.signAgent(w, params, opts());
    return (await api('POST', '/v1/aster/relay', { action, signed })).result;
  }
  /** An account change signed by the user's own wallet (on BNB Chain's id, as Aster asks), through the relay. */
  async function walletCall(action, primary, params) {
    needWallet();
    if (String(RB.state.address).toLowerCase() !== st.wallet) throw new Error(`Switch your wallet to ${short(st.wallet)}, the one you signed in with.`);
    await RB.switchChain('0x38');
    const r = A.userRequest(primary, params, opts());
    const sig = await RB.request('eth_signTypedData_v4', [RB.state.address, A.forWallet(r.typed)]);
    return (await api('POST', '/v1/aster/relay', { action, signed: A.userBody(r.params, sig) })).result;
  }

  async function approveAgent() {
    const btn = $('agent-approve'); btn.disabled = true;
    try {
      const key = ethers.Wallet.createRandom();
      window.RBGuard.expect('agent', key.address); // made here: the signing guard accepts approving it
      const expired = Date.now() + st.config.agent.days * 86400000;
      say('setup-msg', 'Your wallet will show the approval: a trading key for Aster perps only, with withdrawals off.');
      await walletCall('approveAgent', 'ApproveAgent', A.approveAgentParams({ agentAddress: key.address, expired, name: st.config.agent.name }));
      // Kept only once Aster has accepted it, and only here.
      localStorage.setItem(keyName(), JSON.stringify({ key: key.privateKey, address: key.address, expired }));
      say('setup-msg', 'Approved. The key is stored in this browser only.', 'ok');
      st.agents = null;
      await loadAccount();
    } catch (err) { say('setup-msg', err.message, 'bad'); } finally { btn.disabled = false; }
  }
  async function revokeAgent() {
    const a = storedAgent();
    if (!a) return;
    const btn = $('agent-revoke'); btn.disabled = true;
    try {
      say('setup-msg', 'Your wallet will show the revocation.');
      await walletCall('delAgent', 'DelAgent', A.delAgentParams({ agentAddress: a.address }));
      localStorage.removeItem(keyName());
      say('setup-msg', 'The trading key is ended and removed from this browser.', 'ok');
      st.agents = null; showSetup();
    } catch (err) { say('setup-msg', err.message, 'bad'); } finally { btn.disabled = false; }
  }
  $('agent-approve').addEventListener('click', approveAgent);
  $('agent-revoke').addEventListener('click', revokeAgent);

  /* ── the fee: a most-per-fill rate the wallet approves once for RektBull's builder address ── */

  const feeApproved = () => {
    const b = st.config.builder;
    return !!b.address && !!st.builders?.some(x => String(x.builderAddress).toLowerCase() === b.address && Number(x.maxFeeRate) >= Number(b.fee_rate));
  };
  // Any approval of RektBull's builder, even one below today's rate (set before the fee changed): it can still be removed here.
  const feeHeld = () => {
    const b = st.config.builder;
    return st.builders?.find(x => String(x.builderAddress).toLowerCase() === b.address) || null;
  };
  async function approveFee() {
    const b = st.config.builder; const btn = $('fee-approve'); btn.disabled = true;
    try {
      say('setup-msg', `Your wallet will show the fee approval: at most ${b.fee_pct}% of each fill, for RektBull's builder ${short(b.address)}.`);
      // Raising an earlier, lower approval (a rate set before the fee changed) is UpdateBuilder; a first one is ApproveBuilder.
      if (feeHeld()) await walletCall('updateBuilder', 'UpdateBuilder', A.updateBuilderParams({ builder: b.address, maxFeeRate: b.fee_rate }));
      else await walletCall('approveBuilder', 'ApproveBuilder', A.approveBuilderParams({ builder: b.address, maxFeeRate: b.fee_rate, builderName: b.name }));
      say('setup-msg', 'Fee approved.', 'ok');
      await loadAccount();
    } catch (err) { say('setup-msg', err.message, 'bad'); } finally { btn.disabled = false; }
  }
  async function revokeFee() {
    const b = st.config.builder; const btn = $('fee-revoke'); btn.disabled = true;
    try {
      await walletCall('delBuilder', 'DelBuilder', A.delBuilderParams({ builder: b.address }));
      say('setup-msg', 'The fee approval is removed. Orders through RektBull need it; closing a position doesn\'t.', 'ok');
      await loadAccount();
    } catch (err) { say('setup-msg', err.message, 'bad'); } finally { btn.disabled = false; }
  }
  $('fee-approve').addEventListener('click', approveFee);
  $('fee-revoke').addEventListener('click', revokeFee);

  function showSetup() {
    const a = storedAgent();
    const on = a && agentWallet();
    let text = 'No trading key yet.'; let kind = '';
    if (a && !on) text = `This browser holds a key (${short(a.address)}) that Aster doesn't list as approved any more: it expired or was ended. Make a new one.`;
    else if (on) { text = `Trading key ${short(a.address)} is approved until ${new Date(a.expired).toLocaleDateString()}. It can trade perps; it can't withdraw.`; kind = 'ok'; }
    say('agent-status', text, kind);
    $('agent-approve').textContent = on ? 'Replace it with a new key' : 'Make a trading key and approve it';
    $('agent-revoke').hidden = !on;
    const b = st.config.builder;
    $('fee-note').textContent = b.note;
    $('fee-approve').hidden = !b.address || !on || feeApproved();
    const held = b.address && feeHeld();
    $('fee-revoke').hidden = !held;
    say('fee-status', !b.address ? '' : feeApproved() ? `Approved: at most ${b.fee_pct}% of each fill.`
      : held ? `Your earlier approval (at most ${+(Number(held.maxFeeRate) * 100).toPrecision(6)}% of each fill) is below the ${b.fee_pct}% orders through RektBull carry now: raise it to place them, or remove it (closing a position needs neither).`
      : on ? 'Not approved yet: orders through RektBull need it (closing a position doesn\'t).' : '');
    $('order-card').hidden = !on;
    $('account-card').hidden = !on;
    showPlan();
  }

  /* ── the account, read with the trading key ── */

  async function loadAccount() {
    if (!storedAgent()) return showSetup();
    try {
      // Aster refusing the key's own read (4xx) means it isn't approved any more; anything else is a blip.
      const gone = err => (err.status >= 400 && err.status < 500 && err.status !== 429 ? [] : null);
      const [agents, builders] = await Promise.all([agentCall('agents').catch(gone), agentCall('builders').catch(() => null)]);
      // A key Aster no longer lists can't read; a read that failed for another reason leaves what's known as it was.
      const list = v => (Array.isArray(v) ? v : v ? [v] : []);
      if (agents !== null) st.agents = list(agents);
      if (builders !== null) st.builders = list(builders);
    } catch { /* kept as known */ }
    showSetup();
    if (!agentWallet()) return;
    try {
      const [bal, pos, orders] = await Promise.all([agentCall('balance'), agentCall('positions'), agentCall('openOrders')]);
      const usdt = (bal || []).find(b => b.asset === 'USDT') || (bal || [])[0];
      $('balance').textContent = usdt ? `${usdt.asset}: ${Number(usdt.balance).toFixed(2)} in the account, ${Number(usdt.availableBalance).toFixed(2)} available. Unrealised: ${Number(usdt.crossUnPnl || 0).toFixed(2)}.` : 'No balance yet: deposit on Aster.';
      st.positions = (pos || []).filter(p => Number(p.positionAmt) !== 0);
      st.orders = orders || [];
      $('positions').replaceChildren(...(st.positions.length ? st.positions.map(p => el('tr', {},
        el('td', {}, p.symbol, el('span', { class: 'muted small' }, ` ${p.leverage}x ${String(p.marginType || '').toLowerCase()}`)),
        el('td', { class: 'num' }, p.positionAmt), el('td', { class: 'num' }, price(p.entryPrice)), el('td', { class: 'num' }, price(p.markPrice)),
        el('td', { class: 'num' }, usdFmt(Number(p.unRealizedProfit))), el('td', { class: 'num' }, Number(p.liquidationPrice) ? price(p.liquidationPrice) : '–'),
        el('td', {}, el('button', { class: 'btn', type: 'button', onclick: () => closePosition(p) }, 'Close')))) : [el('tr', {}, el('td', { colspan: '7', class: 'muted' }, 'No open positions.'))]));
      $('orders').replaceChildren(...((orders || []).length ? orders.map(o => el('tr', {},
        el('td', {}, o.symbol), el('td', {}, o.side), el('td', {}, o.type + (o.reduceOnly ? ' (reduce)' : '')), el('td', { class: 'num' }, o.origQty),
        el('td', { class: 'num' }, price(o.price !== '0' ? o.price : o.stopPrice)),
        el('td', {}, el('button', { class: 'link', type: 'button', onclick: () => cancel(o) }, 'Cancel')))) : [el('tr', {}, el('td', { colspan: '6', class: 'muted' }, 'No open orders.'))]));
      say('account-msg', `Read from ${st.config.source} at ${new Date().toLocaleTimeString()}.`);
      chart.redraw();
    } catch (err) { say('account-msg', err.message, 'bad'); }
  }

  /* ── orders ── */

  const feeParams = () => (st.config.builder.address && feeApproved() ? { builder: st.config.builder.address, feeRate: st.config.builder.fee_rate } : {});
  function plan() {
    const m = st.bySymbol.get($('o-market').value);
    const usd = Number($('o-usd').value);
    if (!m || !(usd > 0) || !m.mark) return null;
    const type = $('o-type').value;
    const px = type === 'LIMIT' ? Number($('o-price').value) : m.mark;
    if (!(px > 0)) return null;
    const qty = A.toStep(usd / px, type === 'MARKET' ? m.market_step : m.step);
    return { m, type, qty, px, notional: Number(qty) * px };
  }
  function showPlan() {
    chartMarket();
    $('o-price-label').hidden = $('o-type').value !== 'LIMIT';
    const p = plan();
    const b = st.config?.builder;
    if (!p) return say('o-plan', '');
    const fee = b?.address ? ` RektBull's fee: ${b.fee_pct}% of what fills (about $${(p.notional * Number(b.fee_rate)).toFixed(2)}), on top of Aster's own.` : '';
    const small = p.m.min_notional && p.notional < p.m.min_notional ? ` Aster's smallest order here is $${p.m.min_notional}.` : '';
    say('o-plan', `${$('o-side').value === 'BUY' ? 'Long' : 'Short'} ${p.qty} ${p.m.base} (about $${p.notional.toFixed(2)}) at ${p.type === 'MARKET' ? 'the market' : price(p.px)}, ${$('o-lev').value}x ${$('o-margin').value.toLowerCase()}.${fee}${small}`, small ? 'bad' : '');
  }
  for (const id of ['o-market', 'o-side', 'o-type', 'o-usd', 'o-price', 'o-lev', 'o-margin']) $(id).addEventListener('input', showPlan);

  async function placeOrder() {
    const btn = $('o-go'); btn.disabled = true;
    try {
      const p = plan();
      if (!p) throw new Error('Choose a market and a size.');
      if (!(Number(p.qty) > 0)) throw new Error(`That's less than one step of ${p.m.base} on Aster (${p.m.market_step || p.m.step}). Choose a larger size.`);
      if (p.m.min_notional && p.notional < p.m.min_notional) throw new Error(`Aster's smallest order in ${p.m.symbol} is $${p.m.min_notional}.`);
      const reduce = $('o-reduce').checked;
      if (!reduce && st.config.builder.address && !feeApproved()) throw new Error('Approve RektBull\'s fee first (above): orders through RektBull carry it. Closing a position doesn\'t need it.');
      say('order-msg', 'Signing with this browser\'s trading key…');
      if (!reduce) {
        await agentCall('marginType', { symbol: p.m.symbol, marginType: $('o-margin').value }).catch(err => { if (err.data?.aster_code !== -4046) throw err; }); // -4046: already so
        await agentCall('leverage', { symbol: p.m.symbol, leverage: String(Math.round(Number($('o-lev').value))) });
      }
      const params = { symbol: p.m.symbol, side: $('o-side').value, type: p.type, quantity: p.qty };
      if (p.type === 'LIMIT') Object.assign(params, { price: A.toStep(p.px, p.m.tick), timeInForce: 'GTC' });
      if (reduce) params.reduceOnly = 'true';
      Object.assign(params, feeParams());
      const out = await agentCall('order', params);
      say('order-msg', `${out.status === 'FILLED' ? 'Filled' : out.status === 'NEW' ? 'Placed' : out.status}: ${out.side} ${out.origQty} ${out.symbol}${Number(out.avgPrice) ? ` at ${price(out.avgPrice)}` : ''}.`, 'ok');
      await loadAccount();
    } catch (err) { say('order-msg', err.message, 'bad'); } finally { btn.disabled = false; }
  }
  $('o-go').addEventListener('click', placeOrder);

  async function closePosition(pos) {
    if (!confirm(`Close ${pos.positionAmt} ${pos.symbol} at the market?`)) return;
    try {
      const amt = Number(pos.positionAmt);
      // Reduce-only, so it can only close: it goes through even where opening is blocked, and without the fee approval.
      await agentCall('order', { symbol: pos.symbol, side: amt > 0 ? 'SELL' : 'BUY', type: 'MARKET', quantity: String(Math.abs(amt)), reduceOnly: 'true', ...feeParams() });
      // Read the account first: its own "read from" line would otherwise replace the confirmation.
      await loadAccount();
      say('account-msg', `Closed ${pos.symbol}.`, 'ok');
    } catch (err) { say('account-msg', err.message, 'bad'); }
  }
  async function cancel(o) {
    try {
      await agentCall('cancel', { symbol: o.symbol, orderId: String(o.orderId) });
      await loadAccount();
    } catch (err) { say('account-msg', err.message, 'bad'); }
  }

  // For the automatic-trading and copy sections (aster-auto.js).
  RB.state.aster = { st, walletCall };

  /* ── start ── */

  (async () => {
    try {
      st.config = await api('GET', '/v1/aster/config');
      $('aster-link').href = st.config.app_url;
      if (!st.config.enabled) { $('off').hidden = false; $('off').textContent = 'Aster perps aren\'t switched on on this server yet.'; return; }
      if (st.config.region.blocked) { $('region-msg').hidden = false; $('region-msg').textContent = st.config.region.message; }
      await loadMarkets();
    } catch (err) { say('markets-msg', err.message, 'bad'); }
  })();
  RB.onSignedIn(async () => {
    for (let i = 0; i < 50 && !st.config; i++) await RB.sleep(100);
    if (!st.config?.enabled || !RB.signedIn()) return;
    const me = await api('GET', '/v1/me').catch(() => null);
    st.wallet = me?.account?.wallet ? me.account.wallet.toLowerCase() : null;
    if (!st.wallet) return say('setup-msg', 'Aster accounts belong to EVM wallets. Link one to your account (the Account menu at the top right) to trade here.', 'bad');
    $('setup-card').hidden = false;
    await loadAccount();
    if (RB.state.asterAuto) await RB.state.asterAuto.load();
    clearInterval(st.timer);
    st.timer = setInterval(() => { if (!document.hidden && agentWallet()) loadAccount(); }, 30000);
  });
})();
