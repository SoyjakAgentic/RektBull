/* RektBull Aster page: automatic trading through RektBull's own Aster key, and copying Hyperliquid traders onto Aster
 * (docs/ASTER.md). The user's wallet approves the key (perps only, never withdrawals, locked to RektBull's trade
 * service's addresses, up to 30 days) and RektBull's fees on the trades it decides; the limits are enforced by
 * RektBull's trade service, not onchain, and the card says so. */
(function () {
  'use strict';
  const { AsterCore: A, RB } = window;
  const { el, say, api, short } = RB;
  const $ = id => document.getElementById(id);
  const s = { ov: null, copy: null };
  const pct = rate => `${Number(rate) * 100}%`;

  /* The market risks a user may choose (aster/auto.js optIns()), each with its notice; asked once more before they're taken. */
  function renderOptIns() {
    if ($('a-optins').childElementCount) return;
    $('a-optins').replaceChildren(...Object.entries(s.ov.opt_ins || {}).map(([k, o]) => el('label', { class: 'optin' },
      el('input', { type: 'checkbox', id: `a-opt-${k}` }), el('strong', {}, ` ${o.label}. `), el('span', { class: 'small' }, o.notice))));
  }
  const chosenOptIns = () => Object.keys(s.ov.opt_ins || {}).filter(k => ($(`a-opt-${k}`) || {}).checked);
  function confirmRisks(on) {
    if (!on.length) return true;
    return window.confirm(`You're choosing to let automatic trading, copy trading included, open in:\n\n${on.map(k => `• ${s.ov.opt_ins[k].label}: ${s.ov.opt_ins[k].notice}`).join('\n\n')}\n\nThe most you can lose is still the margin in your Aster account. Go ahead?`);
  }

  async function load() {
    const aster = RB.state.aster;
    if (!aster?.st.wallet || !aster.st.config?.auto) return;
    $('auto-card').hidden = false;
    try {
      s.ov = await api('GET', '/v1/aster/auto');
      render();
      s.copy = await api('GET', '/v1/aster/copy');
      renderCopy();
    } catch (err) { say('a-msg', err.message, 'bad'); }
  }

  function render() {
    const o = s.ov;
    $('auto-terms').replaceChildren(...[
      ['What Aster enforces', o.enforced_by_aster], ['What RektBull enforces, not onchain', o.enforced_by_rektbull], ['The most you can lose', o.most_you_can_lose],
      ...(o.fee ? [['RektBull\'s fees', `On the trades RektBull decides (copy trading): ${pct(o.fee.decided.open_rate)} to open, ${pct(o.fee.decided.profit_close_rate)} to close at a profit, nothing at a loss. On orders you queue: ${pct(o.fee.own_orders_rate)}. Taken by Aster from fills only.`]] : []),
    ].map(([k, v]) => el('li', {}, el('strong', {}, `${k}: `), v)));
    $('auto-off').hidden = o.enabled; $('auto-off').textContent = o.why_off || '';
    const g = o.grant?.status === 'active' ? o.grant : null;
    $('auto-setup').hidden = $('a-grant-row').hidden = !o.enabled || !!g;
    renderOptIns();
    // While the key is on, its market risks can be changed without approving it again (copy trading carries on).
    $('a-optins-wrap').hidden = !o.enabled && !g;
    $('a-risks-save').hidden = !g;
    if (g) for (const k of Object.keys(o.opt_ins || {})) { const box = $(`a-opt-${k}`); if (box) box.checked = (g.opt_ins || []).includes(k); }
    $('a-revoke').hidden = !g;
    const needFee = g && o.fee && !o.fee_approval?.decided_approved;
    $('a-fee').hidden = !needFee;
    say('a-status', g
      ? `On until ${new Date(g.valid_until).toLocaleDateString()}: up to $${g.max_trade_usd} a trade and $${g.max_day_usd} in 24 hours ($${o.used_24h_usd} used), ${g.max_leverage}x at most, ${g.markets ? g.markets.join(', ') : 'any deep market'}${(g.opt_ins || []).length ? `; you chose: ${g.opt_ins.map(k => o.opt_ins?.[k]?.label || k).join(', ')}` : ''}.${o.fee_approval?.error ? ` ${o.fee_approval.error}` : needFee ? ' Approve RektBull\'s fees on the trades it decides before copy trading can start.' : ''}`
      : o.enabled ? 'Off.' : '', g ? 'ok' : '');
    $('a-intents').replaceChildren(...(o.intents || []).slice(0, 20).map(i => el('tr', {},
      el('td', {}, new Date(i.created_at).toLocaleString()), el('td', {}, i.symbol), el('td', {}, i.side + (i.source === 'agent' ? ' (copy)' : '')),
      el('td', { class: 'num' }, i.filled_usd ? `$${i.filled_usd}` : i.size_usd ? `$${i.size_usd}` : '–'),
      el('td', { class: 'small' }, i.status, i.error ? el('div', { class: 'muted' }, i.error) : ''))));
    $('copy-card').hidden = !g;
  }

  async function grant() {
    const btn = $('a-grant'); btn.disabled = true;
    try {
      const o = s.ov;
      const markets = $('a-markets').value.split(/[\s,]+/).map(x => x.trim().toUpperCase()).filter(Boolean);
      const optIns = chosenOptIns();
      if (!confirmRisks(optIns)) return;
      const limits = { max_trade_usd: Number($('a-trade').value), max_day_usd: Number($('a-day').value), max_leverage: Number($('a-lev').value), markets: markets.length ? markets : null,
        opt_ins: optIns, ...(optIns.length ? { accept_risks: true } : {}) };
      say('a-msg', `Your wallet will show the approval: RektBull's key ${short(o.agent_address)} for Aster perps only, never withdrawals, usable only from ${o.ip_whitelist}, for ${o.max_days} days.`);
      const params = A.approveAgentParams({ agentAddress: o.agent_address, expired: Date.now() + o.max_days * 86400000 - 60000, name: o.agent_name, ipWhitelist: o.ip_whitelist });
      const signed = await signed_('ApproveAgent', params);
      await api('POST', '/v1/aster/auto/grant', { limits, signed });
      say('a-msg', 'Automatic trading is on.', 'ok');
      await load();
    } catch (err) { say('a-msg', err.message, 'bad'); } finally { btn.disabled = false; }
  }
  async function saveRisks() {
    const btn = $('a-risks-save'); btn.disabled = true;
    try {
      const had = s.ov.grant?.opt_ins || [];
      const on = chosenOptIns();
      const added = on.filter(k => !had.includes(k));
      if (!confirmRisks(added)) return;
      await api('POST', '/v1/aster/auto/opt-ins', { grant_id: s.ov.grant.id, opt_ins: on, ...(added.length ? { accept_risks: true } : {}) });
      say('a-msg', on.length ? `Saved: automatic trading may now open in ${on.map(k => s.ov.opt_ins[k].label.toLowerCase()).join(', ')}.` : 'Saved: automatic trading takes no market risks you can opt into.', 'ok');
      await load();
    } catch (err) { say('a-msg', err.message, 'bad'); } finally { btn.disabled = false; }
  }
  /** The user's wallet signs an account change; returned as the relay takes it (not sent from here). */
  async function signed_(primary, params) {
    const { st } = RB.state.aster;
    if (!RB.state.provider) throw new Error('Connect your wallet first (the button at the top right), so it can sign.');
    if (String(RB.state.address).toLowerCase() !== st.wallet) throw new Error(`Switch your wallet to ${short(st.wallet)}, the one you signed in with.`);
    await RB.switchChain('0x38');
    const r = A.userRequest(primary, params, { user: st.wallet, network: st.config.network });
    const sig = await RB.request('eth_signTypedData_v4', [RB.state.address, A.forWallet(r.typed)]);
    return A.userBody(r.params, sig);
  }

  async function approveFee() {
    const btn = $('a-fee'); btn.disabled = true;
    try {
      const f = s.ov.fee;
      say('a-msg', `Your wallet will show the fee approval: at most ${pct(f.approve_rate)} of each fill, for RektBull's builder ${short(f.builder)}. Your own orders still carry ${pct(f.own_orders_rate)}.`);
      // Raising an existing approval is UpdateBuilder; a first one is ApproveBuilder.
      const had = Number(s.ov.fee_approval?.approved_rate || 0) > 0;
      if (had) await RB.state.aster.walletCall('updateBuilder', 'UpdateBuilder', A.updateBuilderParams({ builder: f.builder, maxFeeRate: f.approve_rate }));
      else await RB.state.aster.walletCall('approveBuilder', 'ApproveBuilder', A.approveBuilderParams({ builder: f.builder, maxFeeRate: f.approve_rate }));
      say('a-msg', 'Fees approved.', 'ok');
      await load();
    } catch (err) { say('a-msg', err.message, 'bad'); } finally { btn.disabled = false; }
  }

  async function revoke() {
    const btn = $('a-revoke'); btn.disabled = true;
    try {
      let signed = null;
      if (confirm('Also remove RektBull\'s key from your Aster account? Your wallet will sign the removal. (Cancel stops RektBull using it now, without signing.)')) {
        signed = await signed_('DelAgent', A.delAgentParams({ agentAddress: s.ov.agent_address }));
      }
      const out = await api('POST', '/v1/aster/auto/revoke', signed ? { signed } : {});
      say('a-msg', `Automatic trading is off. ${out.on_aster}`, 'ok');
      await load();
    } catch (err) { say('a-msg', err.message, 'bad'); } finally { btn.disabled = false; }
  }

  /* ── copy trading onto Aster ── */

  function renderCopy() {
    const c = s.copy;
    $('c-terms').replaceChildren(...[['What\'s copied', c.copies], ['What isn\'t', c.doesnt_copy], ['Markets', c.markets], ['Timing', c.delay], ['Note', c.not_advice]]
      .filter(([, v]) => v).map(([k, v]) => el('li', {}, el('strong', {}, `${k}: `), v)));
    $('c-follows').replaceChildren(...(c.follows || []).filter(f => f.status === 'active').map(f => el('div', { class: 'row small' },
      `Copying ${short(f.leader)}: $${f.trade_usd} a copy, up to ${f.max_leverage}x, stop-loss ${f.stop_loss_pct}%${f.take_profit_pct ? `, take-profit ${f.take_profit_pct}%` : ''}. `,
      el('button', { class: 'btn', type: 'button', onclick: () => stop(f, false) }, 'Stop'),
      el('button', { class: 'link', type: 'button', onclick: () => stop(f, true) }, 'Stop and close its copies'))));
  }
  async function follow() {
    const btn = $('c-go'); btn.disabled = true;
    try {
      const body = { leader: $('c-leader').value.trim(), trade_usd: Number($('c-trade').value), max_leverage: Number($('c-lev').value), stop_loss_pct: Number($('c-sl').value), take_profit_pct: $('c-tp').value ? Number($('c-tp').value) : null };
      const out = await api('POST', '/v1/aster/copy', body);
      say('c-msg', `Copying ${short(out.follow.leader)} onto Aster.${out.note ? ` ${out.note}` : ''}`, 'ok');
      await load();
    } catch (err) { say('c-msg', err.message, 'bad'); } finally { btn.disabled = false; }
  }
  async function stop(f, close) {
    try {
      const out = await api('POST', `/v1/aster/copy/${f.id}/stop`, { close });
      say('c-msg', `Stopped copying ${short(f.leader)}.${out.closes?.length ? ` Closing ${out.closes.length} cop${out.closes.length === 1 ? 'y' : 'ies'}.` : ''}`, 'ok');
      await load();
    } catch (err) { say('c-msg', err.message, 'bad'); }
  }

  $('a-grant').addEventListener('click', grant);
  $('a-fee').addEventListener('click', approveFee);
  $('a-revoke').addEventListener('click', revoke);
  $('a-risks-save').addEventListener('click', saveRisks);
  $('c-go').addEventListener('click', follow);
  RB.state.asterAuto = { load };
})();
