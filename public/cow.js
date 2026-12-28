/* CoW Swap (trade page): RektBull checks the trade and builds a CoW order; the user's own wallet approves exactly what
   it sells (once, if needed) and signs the order, a message, not a transaction. What's bought goes only to the user's
   own wallet. Cancelling is a second signature. This page never sees a key. */
(function () {
  'use strict';
  const RB = window.RB;
  const { el, say, api, short, switchChain } = RB;
  const $ = id => document.getElementById(id);
  const state = RB.state;
  let config = null;
  let quote = null;
  let quotedAt = 0;
  let acknowledged = []; // the ids of the risks shown and confirmed
  const FRESH_MS = 150 * 1000; // CoW's quote is signed within 3 minutes; past 2.5, a fresh one is asked for

  RB.onSignedIn(load);
  document.addEventListener('DOMContentLoaded', () => {
    $('cow-chain').addEventListener('change', () => { showBases(); reset(); });
    $('cow-side').addEventListener('change', () => { showSide(); reset(); });
    for (const id of ['cow-base', 'cow-token', 'cow-amount', 'cow-fraction']) $(id).addEventListener('input', () => { acknowledged = []; reset(); });
    $('cow-quote').addEventListener('click', getQuote);
    $('cow-go').addEventListener('click', go);
  });

  async function load() {
    if (!state.provider) return;
    config = await api('GET', '/v1/cow/config').catch(() => null);
    if (!config) return;
    $('cow-card').hidden = false;
    $('cow-chain').replaceChildren(...Object.entries(config.chains).map(([k, c]) => el('option', { value: k }, c.label)));
    $('cow-chain').value = 'base';
    showBases(); showSide();
    $('cow-fee-note').textContent = `RektBull's fee is ${config.fee_bps / 100}% of the trade, a CoW partner fee taken only if your order fills, and shown in every quote before you sign. Orders last ${Math.round(config.order_valid_seconds / 60)} minutes; one that isn't filled by then sells nothing.`;
    await history();
  }

  function showBases() {
    const c = config.chains[$('cow-chain').value];
    const keep = $('cow-base').value;
    $('cow-base').replaceChildren(...c.bases.map(b => el('option', { value: b }, b)));
    $('cow-base').value = c.bases.includes(keep) ? keep : c.default_base;
  }

  function showSide() {
    const sell = $('cow-side').value === 'sell';
    $('cow-amount-wrap').hidden = sell;
    $('cow-fraction-wrap').hidden = !sell;
    $('cow-go').textContent = sell ? 'Sign the sell order' : 'Sign the buy order';
  }

  function reset() { quote = null; $('cow-plan').hidden = true; $('cow-go').hidden = true; $('cow-risks').hidden = true; say('cow-msg', ''); }

  const input = () => {
    const side = $('cow-side').value;
    return {
      chain: $('cow-chain').value, side, token: $('cow-token').value.trim(), base: $('cow-base').value,
      ...(side === 'buy' ? { amount_usd: Number($('cow-amount').value) } : { sell_fraction: Number($('cow-fraction').value) / 100 }),
      ...(acknowledged.length ? { acknowledge_risks: acknowledged } : {}),
    };
  };
  const money = v => (v === null || v === undefined ? '' : `$${Number(v).toLocaleString('en-US', { maximumFractionDigits: v < 1 ? 3 : 2 })}`);
  const nice = v => { if (v === null || v === undefined || v === '') return ''; const n = Number(v); return Number.isFinite(n) ? n.toLocaleString('en-US', { maximumSignificantDigits: 6 }) : String(v); };

  async function getQuote() {
    reset();
    $('cow-quote').disabled = true;
    say('cow-msg', 'Checking the token and asking CoW for a price…');
    try {
      const asked = input();
      quote = await api('POST', '/v1/cow/quotes', asked);
      quote.asked = asked; // what you typed and picked: the signing guard holds the order to it
      quotedAt = Date.now();
      showPlan(quote);
      say('cow-msg', '');
      $('cow-go').hidden = false;
    } catch (err) {
      if (err.data?.needs_acknowledgement) showRisks(err.data);
      say('cow-msg', err.message, 'bad');
    } finally { $('cow-quote').disabled = false; }
  }

  function showRisks(d) {
    const ok = el('button', { class: 'btn' }, 'I\'ve read them: quote anyway');
    ok.addEventListener('click', () => { acknowledged = [...new Set([...acknowledged, ...(d.risks || []).map(r => r.id)])]; getQuote(); });
    $('cow-risks').replaceChildren(
      el('p', {}, el('strong', {}, 'RektBull\'s checks found risks')),
      el('ul', { class: 'small' }, ...(d.risks || []).map(r => el('li', {}, `${r.title}${r.evidence ? ` (${r.evidence})` : ''} `, r.source ? el('span', { class: 'muted' }, `(${r.source})`) : ''))),
      ok,
    );
    $('cow-risks').hidden = false;
  }

  function showPlan(q) {
    const label = config.chains[q.chain].label;
    const f = q.fees;
    const lines = [
      el('p', {}, el('strong', {}, q.side === 'buy' ? `Buy with ${money(q.value_usd)} of ${q.sell_symbol} on ${label}` : `Sell ${nice(q.sell_formatted)} ${q.sell_symbol || 'tokens'} for ${q.buy_symbol} on ${label}`)),
      el('p', {}, `You get about ${nice(q.expected_buy_formatted)} ${q.buy_symbol || ''}, and at least ${nice(q.min_buy_formatted)} (your ${q.slippage_bps / 100}% slippage), at your own wallet ${short(q.wallet)}. If no solver can fill it at that within ${Math.round(config.order_valid_seconds / 60)} minutes, nothing is sold.`),
      el('p', { class: 'small' }, `Fees: RektBull ${f.rektbull.bps / 100}% (${money(f.rektbull.usd)}${f.rektbull.how ? `, ${f.rektbull.how}` : ''}) · network ${nice(f.network.amount)} ${f.network.symbol || ''} (${money(f.network.usd)}, ${f.network.how})${f.protocol_bps ? ` · CoW ${f.protocol_bps / 100}%` : ''}.`),
      q.approval ? el('p', { class: 'small' }, `First, your wallet approves exactly ${nice(q.sell_formatted)} ${q.sell_symbol || ''} for CoW's vault relayer (a transaction), then signs the order (a signature only).`) : el('p', { class: 'small' }, 'Your wallet signs the order: a signature only, nothing is sent from it.'),
      el('ul', { class: 'small' }, ...(q.checks || []).map(ch => el('li', ch.ok === false ? { class: 'risk' } : {}, `${ch.ok === false ? '⚠ Not checked:' : '✓'} ${ch.detail} `, ch.source ? el('span', { class: 'muted' }, `(${ch.source})`) : ''))),
    ];
    $('cow-plan').replaceChildren(...lines);
    $('cow-plan').hidden = false;
  }

  async function go() {
    if (!quote) return;
    if (Date.now() - quotedAt > FRESH_MS) { say('cow-msg', 'That quote is too old to sign: getting a fresh one. Look at it, then click again.'); return getQuote(); }
    const q = quote;
    if (!state.provider || String(state.address).toLowerCase() !== q.wallet) return say('cow-msg', `Connect your wallet ${short(q.wallet)} first (above).`, 'bad');
    $('cow-go').disabled = true;
    try {
      await switchChain('0x' + q.chain_id.toString(16));
      // The order you chose, for the signing guard: the coin and base you picked, the amounts the plan shows (GD-5).
      window.RBGuard?.expect('order', { venue: 'cow', chainId: q.chain_id, side: q.asked.side, token: q.asked.token, base: q.asked.base, sellAmount: q.sell_amount, minBuy: q.min_buy_amount, appData: q.app_data });
      if (q.approval) {
        // The order is checked before its approval goes out: an approval for an order the guard would refuse would stay.
        await window.RBGuard?.typed?.(q.typed_data, { address: state.address, chainId: q.chain_id });
        say('cow-msg', 'Confirm the approval in your wallet…');
        await RB.sendCalls(q.approval, m => say('cow-msg', m));
      }
      say('cow-msg', 'Sign the order in your wallet (a signature only, nothing is sent)…');
      const signature = await RB.request('eth_signTypedData_v4', [state.address, JSON.stringify(q.typed_data)]);
      const placed = await api('POST', `/v1/cow/orders/${q.id}/sign`, { signature });
      quote = null; $('cow-go').hidden = true;
      say('cow-msg', 'Order placed: CoW\'s solvers are filling it. This page follows it.', 'ok');
      await history();
      follow(placed.id);
    } catch (err) {
      say('cow-msg', err.message || String(err), 'bad');
    } finally { $('cow-go').disabled = false; }
  }

  async function follow(id) {
    for (let n = 0; n < 160; n++) {
      await RB.sleep(5000);
      const o = await api('GET', `/v1/cow/orders/${id}`).catch(() => null);
      if (!o || o.status === 'open') continue;
      await history();
      if (o.status === 'filled') return say('cow-msg', `Filled: ${nice(o.executed_buy_formatted)} ${o.buy_symbol || ''} arrived in your wallet.`, 'ok');
      return say('cow-msg', `The order ${o.status === 'cancelled' ? 'was cancelled' : 'expired'}: nothing was sold.`, 'bad');
    }
  }

  async function cancel(o) {
    try {
      const c = await api('POST', `/v1/cow/orders/${o.id}/cancel`);
      await switchChain('0x' + o.chain_id.toString(16));
      say('cow-msg', 'Sign the cancellation in your wallet (a signature only)…');
      const signature = await RB.request('eth_signTypedData_v4', [state.address, JSON.stringify(c.typed_data)]);
      const r = await api('POST', `/v1/cow/orders/${o.id}/cancel/signed`, { signature });
      await history(); // the list first, so the message never shows over a list that hasn't caught up
      say('cow-msg', r.status === 'filled' ? 'It was filled before the cancellation arrived.' : 'Cancelled: nothing was sold.', r.status === 'filled' ? '' : 'ok');
    } catch (err) { say('cow-msg', err.message, 'bad'); }
  }

  const STATUS = { open: 'waiting for a solver', filled: 'filled', cancelled: 'cancelled', expired: 'expired, nothing sold', failed: 'failed' };
  async function history() {
    const r = await api('GET', '/v1/cow/orders').catch(() => null);
    const rows = (r?.orders || []).filter(o => o.uid).slice(0, 10);
    if (!rows.length) return $('cow-history').replaceChildren();
    $('cow-history').replaceChildren(el('h3', {}, 'Your CoW orders'), el('ul', { class: 'small' }, ...rows.map(o => {
      const what = o.side === 'buy'
        ? `Buy ${o.buy_symbol || short(o.token)} with ${nice(o.sell_formatted)} ${o.sell_symbol || ''}`
        : `Sell ${nice(o.sell_formatted)} ${o.sell_symbol || short(o.token)} for ${o.buy_symbol || ''}`;
      const li = el('li', {}, `${config.chains[o.chain]?.label}: ${what}, ${STATUS[o.status] || o.status}${o.status === 'filled' && o.executed_buy_formatted ? ` (${nice(o.executed_buy_formatted)} ${o.buy_symbol || ''})` : ''}`,
        o.explorer_url ? el('span', {}, ' · ', el('a', { href: o.explorer_url, target: '_blank', rel: 'noopener' }, 'on CoW Explorer')) : '',
        o.tx_url ? el('span', {}, ' · ', el('a', { href: o.tx_url, target: '_blank', rel: 'noopener' }, 'settlement')) : '');
      if (o.status === 'open') {
        const b = el('button', { class: 'btn small' }, 'Cancel');
        b.addEventListener('click', () => cancel(o));
        li.append(' ', b);
      }
      return li;
    })));
  }
})();
