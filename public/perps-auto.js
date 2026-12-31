/* The Perps page's automatic trading: the user's wallet approves RektBull's agent wallet, and signs its terms (the
 * limits, and the market risks the user chooses to take, each shown with its risk notice first).
 * Hyperliquid enforces that the agent can't withdraw or transfer; the terms are enforced by RektBull's signing
 * service, not onchain, and this section says so. Loaded before perps.js, which calls load(). */
(function () {
  'use strict';
  const { ethers, HLCore: H, RB } = window;
  const $ = id => document.getElementById(id);
  const { el, say, api } = RB;
  const hl = () => RB.state.hl;
  let st = null;

  const usd = v => (v === null || v === undefined ? '—' : `$${Number(v).toLocaleString('en-US', { maximumFractionDigits: 2 })}`);
  // A market as Hyperliquid names it: a HIP-3 dex in lower case before its colon (xyz:TSLA); the name in capitals, but
  // for the k of Hyperliquid's thousand-unit markets (kPEPE).
  const marketName = s => {
    const i = s.indexOf(':');
    const name = i < 0 ? s : s.slice(i + 1);
    const n = /^k[A-Z0-9]{2,}$/.test(name) ? name : name.toUpperCase();
    return i < 0 ? n : `${s.slice(0, i).toLowerCase()}:${n}`;
  };
  const describe = i => (i.side === 'close' ? `Close ${i.coin}` : `${i.side === 'long' ? 'Long' : 'Short'} ${i.coin} ${usd(i.size_usd)} at ${i.leverage}x${i.stop_loss_pct ? `, stop ${i.stop_loss_pct}%` : ''}${i.take_profit_pct ? `, take profit ${i.take_profit_pct}%` : ''}`);
  // A done order's note matters too: an exit not placed yet or not cancelled, and what to do about it.
  const outcome = i => (i.status === 'done' ? `Done${i.filled_usd ? `: ${usd(i.filled_usd)} filled` : ''}${i.error ? `. ${i.error}` : ''}` : i.status === 'failed' ? `Not done: ${i.error}` : i.status === 'cancelled' ? `Cancelled${i.error ? `: ${i.error}` : ''}` : i.status);

  /* The market risks a user may choose (hyperliquid/rules.js OPT_INS), each with its notice. */
  function renderOptIns(box, prefix, chosen = {}) {
    $(box).replaceChildren(...Object.entries(st.opt_ins || {}).map(([k, o]) => el('label', { class: 'optin' },
      el('input', { type: 'checkbox', id: `${prefix}-${k}`, ...(chosen[k] ? { checked: true } : {}) }),
      el('strong', {}, ` ${o.label}. `), el('span', { class: 'small' }, o.notice))));
  }
  const readOptIns = prefix => Object.fromEntries(Object.keys(st.opt_ins || {}).map(k => [k, !!($(`${prefix}-${k}`) || {}).checked]));
  /** Asks once more before risks are taken, naming each. False: the user backed out. */
  function confirmRisks(optIns) {
    const on = Object.keys(optIns).filter(k => optIns[k]);
    if (!on.length) return true;
    return window.confirm(`You're choosing to let automatic trading open in:\n\n${on.map(k => `• ${st.opt_ins[k].label}: ${st.opt_ins[k].notice}`).join('\n\n')}\n\nThe most you can lose is still the margin in your Hyperliquid account. Go ahead?`);
  }

  /**
   * The user's wallet signs the terms (public/hl-core.js termsTypedData), on the chain it's on. The signing service
   * keeps only the latest the user signed for this agent.
   */
  async function signTerms({ agent, validUntil, limits, optIns }) {
    const chainId = Number(BigInt(await RB.request('eth_chainId')));
    const td = H.termsTypedData({
      venue: H.termsVenue(hl().config.network === 'mainnet'), account: RB.state.address, agent, validUntil: Math.floor(validUntil),
      maxTradeUsd: limits.max_trade_usd, maxDayUsd: limits.max_day_usd, maxLeverage: limits.max_leverage, markets: limits.markets || [],
      thinMarkets: !!optIns.thin, exchangePriced: !!optIns.exchange_priced, offHours: !!optIns.off_hours, issuedAt: Date.now(),
    }, chainId);
    const typed = { domain: td.domain, primaryType: td.primaryType, message: td.message, types: { EIP712Domain: [{ name: 'name', type: 'string' }, { name: 'version', type: 'string' }, { name: 'chainId', type: 'uint256' }], ...td.types } };
    const signature = await RB.request('eth_signTypedData_v4', [RB.state.address, JSON.stringify(typed)]);
    return { terms: td.message, chain_id: chainId, signature };
  }

  /* An active grant's terms: none (never, for a grant made here), not with the signing service, or to change. */
  function showTerms(g) {
    $('auto-terms').hidden = !g;
    if (!g) return;
    renderOptIns('t-optins', 't-opt', g.opt_ins || {});
    const [note, cls] = !g.terms ? ['Sign your terms to keep automatic trading opening positions: until you do, RektBull\'s signing service opens nothing (closing still works).', 'bad']
      : !g.terms_delivered ? ['RektBull\'s signing service doesn\'t have your terms yet, so nothing new is opened. Sign them again.', 'bad']
        : ['Your terms are with RektBull\'s signing service. To change the market risks you take, tick or untick them and sign again (same limits and end).', ''];
    say('auto-terms-note', note, cls);
  }
  async function resign() {
    const g = st.grant;
    const btn = $('auto-terms-sign');
    btn.disabled = true;
    try {
      const optIns = readOptIns('t-opt');
      if (!confirmRisks(optIns)) return;
      const limits = { max_trade_usd: g.max_trade_usd, max_day_usd: g.max_day_usd, max_leverage: g.max_leverage, markets: g.markets };
      const body = await signTerms({ agent: g.agent_address, validUntil: new Date(g.valid_until).getTime(), limits, optIns });
      const out = await api('POST', '/v1/hyperliquid/auto/terms', body);
      if (out.terms_error) say('auto-msg', out.terms_error, 'bad'); else say('auto-msg', 'Your new terms are signed and with RektBull\'s signing service.', 'ok');
      await load();
    } catch (err) { say('auto-msg', err.message, 'bad'); } finally { btn.disabled = false; }
  }

  async function load() {
    try {
      st = await api('GET', '/v1/hyperliquid/auto');
    } catch (err) {
      $('auto-card').hidden = false;
      return say('auto-msg', `Automatic trading couldn't be read: ${err.message}`, 'bad');
    }
    $('auto-card').hidden = false;
    $('auto-hl').textContent = st.enforced_by_hyperliquid;
    $('auto-rb').textContent = st.enforced_by_rektbull;
    $('auto-lose').textContent = st.most_you_can_lose;
    $('auto-off').hidden = !st.why_off;
    $('auto-off').textContent = st.why_off || '';
    $('a-lev').max = st.max_leverage;
    const g = st.grant && st.grant.status === 'active' && new Date(st.grant.valid_until) > new Date() ? st.grant : null;
    $('auto-form').hidden = !!g || !st.enabled;
    $('auto-revoke').hidden = !g;
    if (!g && !$('a-optins').childElementCount) renderOptIns('a-optins', 'a-opt');
    showTerms(g);
    say('auto-status', g
      ? `On until ${new Date(g.valid_until).toLocaleString()}: at most ${usd(g.max_trade_usd)} a trade and ${usd(g.max_day_usd)} opened in 24 hours (${usd(st.used_24h_usd)} used), up to ${g.max_leverage}x, ${g.markets ? g.markets.join(', ') : 'any deep market'}.`
      : st.grant ? `Off (${st.grant.status}).` : 'Off.', g ? 'ok' : '');
    loadTelegram(!!g).catch(err => say('tg-msg', `Telegram trading couldn't be read: ${err.message}`, 'bad'));
    $('auto-intents').querySelector('tbody').replaceChildren(...(st.intents.length ? st.intents.map(i => el('tr', {},
      el('td', {}, new Date(i.created_at).toLocaleString()),
      el('td', {}, describe(i), i.reason ? el('div', { class: 'sub' }, i.reason) : ''),
      el('td', {}, outcome(i)),
      el('td', {}, i.status === 'queued' ? el('button', { onclick: () => cancel(i.id) }, 'Cancel') : ''))) : [el('tr', {}, el('td', { colspan: 4, class: 'muted' }, 'No automatic orders yet.'))]));
  }

  /* Trade from Telegram (telegram/perps.js): commands that queue automatic orders within these limits. */
  async function loadTelegram(on) {
    $('tg-wrap').hidden = !on;
    if (!on) return;
    const t = await api('GET', '/v1/hyperliquid/telegram');
    $('tg-on').checked = t.enabled;
    $('tg-on').disabled = !t.linked;
    // Only the chats linked when it was switched on trade; one linked since trades once it's switched on again.
    const from = (t.chats || []).filter(c => c.trades).map(c => c.label);
    const notYet = (t.chats || []).filter(c => !c.trades).map(c => c.label);
    const chats = (t.enabled && from.length ? ` Trades from: ${from.join(', ')}.` : '')
      + (notYet.length ? ` Not trading (linked for alerts${t.enabled ? ' since this was switched on' : ''}): ${notYet.join(', ')}.${t.enabled ? ' Switch this off and on again to trade from it too.' : ''}` : '');
    $('tg-note').textContent = t.linked
      ? `${t.risk} Commands: ${t.commands.join(', ')}.${chats}`
      : 'Link Telegram for alerts first (Connect Telegram on the AI agents page), then you can trade from it.';
  }
  async function setTelegram() {
    const on = $('tg-on').checked;
    if (on && !window.confirm('Trade from Telegram? Anyone who gets into your Telegram could open and close positions within your automatic-trading limits (never withdraw). Every open needs a tap on Confirm.')) { $('tg-on').checked = false; return; }
    let t;
    try { t = await api('PUT', '/v1/hyperliquid/telegram', { enabled: on }); } catch (err) { $('tg-on').checked = !on; return say('tg-msg', err.message, 'bad'); }
    $('tg-on').checked = t.enabled;
    say('tg-msg', t.enabled ? 'On: send /perps to the RektBull bot to start.' : 'Off: Telegram commands no longer trade.', 'ok');
    // The change is made: a refresh that fails only leaves the chat list as it was.
    await loadTelegram(true).catch(err => say('tg-msg', `${t.enabled ? 'On' : 'Off'}, but the chats couldn't be read again: ${err.message}`, 'bad'));
  }

  async function grant() {
    const btn = $('auto-grant');
    btn.disabled = true;
    try {
      const markets = $('a-markets').value.split(/[\s,]+/).map(s => s.trim()).filter(Boolean).map(marketName);
      const limits = { max_trade_usd: Number($('a-trade').value), max_day_usd: Number($('a-day').value), max_leverage: Number($('a-lev').value), markets: markets.length ? markets : null };
      const days = Math.min(Math.max(Math.floor(Number($('a-days').value)) || 30, 1), st.max_days);
      const optIns = readOptIns('a-opt');
      if (!confirmRisks(optIns)) return;
      // This account's own agent key, made for it by RektBull's signing service (it takes a few seconds the first time).
      say('auto-msg', 'Getting your own agent key from RektBull…');
      let key = await api('POST', '/v1/hyperliquid/auto/agent-key', {});
      for (let i = 0; key.status === 'requested' && i < 30; i++) {
        await new Promise(r => setTimeout(r, 2000));
        key = (await api('GET', '/v1/hyperliquid/auto/agent-key')).key || key;
      }
      if (key.status !== 'ready' || !key.agent_address) throw new Error(key.error || 'Your agent key isn\'t ready yet. Try again in a minute.');
      const validUntil = Date.now() + days * 86400000 - 10 * 60000; // the same end for the terms and the approval
      say('auto-msg', 'Your wallet will show your terms first: these limits and the market risks you chose, for RektBull\'s signing service.');
      const terms = await signTerms({ agent: key.agent_address, validUntil, limits, optIns });
      say('auto-msg', `Now the approval: your RektBull agent ${key.agent_address.slice(0, 6)}…${key.agent_address.slice(-4)}, which can trade on Hyperliquid and can't withdraw.`);
      const approval = await hl().walletSign(chainId => H.approveAgentAction({ mainnet: hl().config.network === 'mainnet', signatureChainId: chainId, agentAddress: key.agent_address, name: st.agent_name, validUntilMs: validUntil, nonce: Date.now() }));
      const out = await api('POST', '/v1/hyperliquid/auto/grant', { approval, terms });
      if (out.terms_error) say('auto-msg', `Automatic trading is approved, but ${out.terms_error}`, 'bad'); else say('auto-msg', 'Automatic trading is on.', 'ok');
      await load();
    } catch (err) { say('auto-msg', err.message, 'bad'); } finally { btn.disabled = false; }
  }

  async function revoke() {
    if (!window.confirm('Stop automatic trading now? Your wallet will then sign a replacement, so Hyperliquid drops RektBull\'s agent too. Open positions stay open.')) return;
    const btn = $('auto-revoke');
    btn.disabled = true;
    try {
      // The replacement is an address made here whose key is thrown away at once: nobody can sign as it.
      const dead = ethers.Wallet.createRandom().address;
      window.RBGuard.expect('agent', dead);
      const approval = await hl().walletSign(chainId => H.approveAgentAction({ mainnet: hl().config.network === 'mainnet', signatureChainId: chainId, agentAddress: dead, name: st.agent_name, validUntilMs: Date.now() + 86400000, nonce: Date.now() })).catch(() => null);
      const out = await api('POST', '/v1/hyperliquid/auto/revoke', approval ? { approval } : {});
      say('auto-msg', `Stopped. ${out.on_hyperliquid}`, 'ok');
      await load();
    } catch (err) { say('auto-msg', err.message, 'bad'); } finally { btn.disabled = false; }
  }

  async function cancel(id) {
    try { await api('DELETE', `/v1/hyperliquid/auto/intents/${id}`); await load(); } catch (err) { say('auto-msg', err.message, 'bad'); }
  }

  $('auto-grant').addEventListener('click', grant);
  $('auto-revoke').addEventListener('click', revoke);
  $('auto-terms-sign').addEventListener('click', resign);
  $('tg-on').addEventListener('change', setTelegram);
  RB.state.hlAuto = { load };
})();
