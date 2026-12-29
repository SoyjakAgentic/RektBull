/* RektBull trading page. The wallet signs everything; this page never sees a key. */
(function () {
  'use strict';
  const { ethers } = window;
  const $ = id => document.getElementById(id);
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const DEFAULT_LIMITS = { trade: 500, day: 10000 };
  const ROUTER_ABI = [
    'function setLimits(uint128 perTradeUsd, uint128 perPeriodUsd, uint32 periodSeconds, uint64 validUntil)',
    'function revoke()',
    'function limits(address) view returns (uint128 perTradeUsd, uint128 perPeriodUsd, uint32 periodSeconds, uint64 validUntil)',
  ];

  // The wallet connection and sign-in are the shared ones (common.js); this page adds its own state.
  const RB = window.RB;
  const state = Object.assign(RB.state, { config: null, proposal: null });
  const { el, say, api, short, switchChain } = RB;
  const req = RB.request;

  RB.onSignedIn(afterSignIn);
  async function afterSignIn() {
    if (!state.provider && !state.sol) return; // signed in on an earlier page: wait until a wallet is connected here
    state.config = await api('GET', '/v1/trading/config');
    state.ordersOn = !!state.config.solana_orders; // exits with a Solana buy need the order program (off until it's deployed)
    state.evmOrdersOn = !!state.config.evm_orders; // and on BNB Chain and Base, the Meme Router (off until it's deployed)
    for (const id of ['trade-card', 'protect-card', 'history-card', 'settings-card']) $(id).hidden = false; // the automatic-trading card waits for the account (below): only an EVM wallet sees it
    if (!state.config.enabled) say('trade-msg', 'Trading is switched off on this server for now.', 'bad');
    showChains();
    prefill();
    showSide();
    showProtect();
    showAutoNetwork();
    // Automatic trading is EVM-only for now: an account with no EVM wallet doesn't see its card.
    const me = await api('GET', '/v1/me').catch(() => null);
    state.solanaWallet = me?.account?.solana_wallet || null;
    $('limits-card').hidden = !me?.account?.wallet;
    if (!me?.account?.wallet && state.config.chains.solana) { $('chain').value = 'solana'; showBases(); showProtect(); }
    await Promise.all([loadSettings(), loadHistory(), me?.account?.wallet ? loadLimits().catch(() => {}) : null]);
  }

  /* The networks for trades the user signs, and each one's base assets (from the server's config). */
  const chainHex = name => '0x' + Number(state.config.chains[name].chain_id).toString(16);
  function showChains() {
    const chains = state.config?.chains || {};
    const keep = $('chain').value;
    $('chain').replaceChildren(...Object.entries(chains).map(([k, c]) => el('option', { value: k }, c.label || k)));
    if (chains[keep]) $('chain').value = keep;
    showBases();
  }
  function showBases() {
    const c = state.config?.chains?.[$('chain').value];
    if (!c) return;
    const keep = $('base').value;
    $('base').replaceChildren(...c.bases.map(b => el('option', {}, b)));
    $('base').value = c.bases.includes(keep) ? keep : c.default_base;
  }
  $('chain').addEventListener('change', () => { showBases(); showProtect(); $('token').placeholder = isSolanaChain() ? 'The token\'s mint address' : '0x…'; });
  const isSolanaChain = () => $('chain').value === 'solana';

  /* ── Protected sending: private networks that keep trades out of the public mempool, and what each speed pays ── */
  const gwei = hex => { const g = Number(BigInt(hex)) / 1e9; return `${g < 0.01 ? g.toFixed(4) : g < 1 ? g.toFixed(3) : g.toFixed(2)} gwei`; };
  async function showProtect() {
    const chain = $('chain').value;
    const p = state.config?.protected_networks?.[chain];
    if (!p) return;
    if (chain === 'solana') {
      // No networks to add: the priority fee goes in the transaction itself, by the speed setting.
      $('p-chain').textContent = 'Solana';
      $('p-note').textContent = p.note;
      $('p-networks').replaceChildren();
      $('p-fees').textContent = '';
      say('p-msg', '');
      return;
    }
    $('p-chain').textContent = state.config.chains[chain]?.label || chain;
    $('p-note').textContent = p.note || 'Trades you sign go to the public mempool unless your wallet uses a private network, where front-running and sandwich bots can\'t see them coming. Add one with a click; your wallet asks you to confirm.';
    say('p-msg', '');
    $('p-networks').replaceChildren(...p.networks.map(n => el('div', { class: 'protect-net' },
      el('p', {}, el('strong', {}, n.name), ' — ', n.what, ' ', el('a', { href: n.docs, rel: 'noopener', target: '_blank' }, 'Its documentation')),
      n.caveats.length ? el('ul', { class: 'small' }, n.caveats.map(c => el('li', {}, c))) : '',
      el('p', { class: 'small muted' }, 'RPC: ', el('code', {}, n.rpc), ` · chain ID ${parseInt(n.chain_id, 16)}`),
      el('button', { type: 'button', onclick: () => addNetwork(n) }, `Add ${n.name} to my wallet`),
      el('span', { class: 'small ok', id: `p-on-${n.id}`, hidden: true }, ' ✓ your wallet sends through it now'))));
    detectProtected(chain, p);
    try {
      const f = await api('GET', `/v1/trading/fees?chain=${chain}`);
      if ($('chain').value !== chain) return;
      const line = s => { const x = f.speeds[s]; return x.none ? `${s[0].toUpperCase() + s.slice(1)}: ${x.none}` : `${s[0].toUpperCase() + s.slice(1)}: ${gwei(x.max_priority_fee_per_gas)} priority fee (at most ${gwei(x.max_fee_per_gas)} in all)`; };
      $('p-fees').textContent = `Now: ${line('fast')} ${line('fastest')}`;
    } catch (err) { $('p-fees').textContent = `The fees couldn't be read: ${err.message}`; }
  }
  /** 48 Club's own check: an eth_call to 0x…0048 answers 0x30 only through its RPC (asked of the wallet, on that chain). */
  async function detectProtected(chain, p) {
    if (!p.detect) return;
    try {
      if (await req('eth_chainId') !== '0x' + Number(state.config.chains[chain].chain_id).toString(16)) return;
      const r = await req('eth_call', [p.detect.call, 'latest']);
      const on = $(`p-on-${p.detect.network}`);
      if (on) on.hidden = r !== p.detect.answer;
    } catch { /* any other RPC answers with an error: not 48 Club */ }
  }
  async function addNetwork(n) {
    try {
      await req('wallet_addEthereumChain', [{ chainId: n.chain_id, chainName: n.chain_name, rpcUrls: [n.rpc], nativeCurrency: n.currency, blockExplorerUrls: [n.explorer] }]);
      say('p-msg', `Added. Check that ${n.name} is the network your wallet uses for ${state.config.chains[$('chain').value].label}.`, 'ok');
      detectProtected($('chain').value, state.config.protected_networks[$('chain').value]);
    } catch (err) {
      say('p-msg', err.code === 4001 ? 'You declined it in your wallet.'
        : `Your wallet didn't add it (${err.message}). Add it by hand in your wallet's network settings: name ${n.name}, RPC ${n.rpc}, chain ID ${parseInt(n.chain_id, 16)}, currency ${n.currency.symbol}, explorer ${n.explorer}.`, err.code === 4001 ? null : 'bad');
    }
  }

  /** ?chain=&token=&side=&fraction= (a Meme Watch alert's ready-made sell, or a buy from the Launches desk). */
  function prefill() {
    const q = new URLSearchParams(location.search);
    if (q.get('chain') && state.config?.chains?.[q.get('chain')]) { $('chain').value = q.get('chain'); showBases(); }
    if (/^0x[0-9a-fA-F]{40}$/.test(q.get('token') || '') || (q.get('chain') === 'solana' && SOL_MINT.test(q.get('token') || ''))) $('token').value = q.get('token');
    if (['buy', 'sell'].includes(q.get('side'))) { $('side').value = q.get('side'); $('side').dispatchEvent(new Event('change')); }
    const f = Number(q.get('fraction'));
    if (f > 0 && f <= 100) $('fraction').value = String(f);
    const a = Number(q.get('amount')); // a buy button on the token page, or a copy's preset
    if (a > 0 && a <= 1000000) $('amount').value = String(a);
    // A copy of a followed wallet's buy (its alert): the exits from the copy settings, applied once the user's own
    // settings are loaded (applyCopy). The user's wallet still signs it: RektBull never buys from an alert.
    const copy = q.get('copy') || '';
    if (q.get('side') === 'buy' && (/^0x[0-9a-fA-F]{40}$/.test(copy) || SOL_MINT.test(copy))) {
      tradeState.copy = { wallet: copy, stop: Number(q.get('stop')) || null, take: Number(q.get('take')) || null, sellWith: q.get('sell_with') !== '0' };
    }
    // "Snipe now" from the Launches page (Solana): the buy goes before RektBull's checks, after a plain warning to confirm.
    if (q.get('snipe') === '1' && q.get('chain') === 'solana' && q.get('side') === 'buy') {
      tradeState.snipe = true;
      say('trade-msg', 'Snipe now: this buy goes before RektBull\'s checks finish (no token check, no bundle check, no check that it can be sold back). You\'ll be asked to confirm that. The checks run right after, and their result comes to you as an alert.', 'warn');
    }
    if (q.get('token')) { $('trade-card').scrollIntoView({ block: 'start' }); changed(); }
  }

  /* ── 2. trade: checked before the click, one click to the wallet ── */
  // A preview (every check on a firm price) runs as soon as a token is picked, and again when the
  // trade changes. Clicking within 30 seconds of it sends the trade straight to the wallet; the server
  // checks everything again on a fresh price, and refuses if the price is now past the preview's worst case.
  const FRESH_MS = 28 * 1000; // a little under the server's 30 seconds, for the round trip
  const tradeState = { preview: null, previewing: null, seq: 0, edits: 0, ack: [], presets: { buy: [25, 50, 100], sell: [25, 50, 100] } };
  const isSell = () => $('side').value === 'sell';
  const SOL_MINT = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
  const tokenOk = () => (isSolanaChain() ? SOL_MINT : /^0x[0-9a-fA-F]{40}$/).test($('token').value.trim());
  const input = () => ({
    chain: $('chain').value, side: $('side').value, base: $('base').value, token: $('token').value.trim(),
    ...(isSell() ? { sell_fraction: Number($('fraction').value) / 100 } : { amount_usd: Number($('amount').value) }),
    // The risks confirmed, by id: only those the page showed (a risk found since is asked again).
    ...(tradeState.ack.length ? { acknowledge_risks: tradeState.ack } : {}),
    ...(tradeState.snipe && isSolanaChain() && !isSell() ? { snipe: true } : {}),
    // The wallet can sign without sending: the server adds the user's tip, and sends it through Jito or Helius Sender.
    ...(isSolanaChain() && RB.solCanSign() ? { sign_only: true } : {}),
    ...(exitsAsked() ? { exits: { stop_loss: $('x-stop').checked, take_profit: $('x-take').checked, stop_pct: Number($('x-stop-pct').value), take_pct: Number($('x-take-pct').value),
      ...($('x-stop').checked && $('x-trail').checked ? { trail_pct: Number($('x-stop-pct').value) } : {}),
      ...($('x-stop').checked && tradeState.copy && $('x-copy').checked ? { copy_wallet: tradeState.copy.wallet } : {}) } } : {}),
  });
  // Exits with a buy: on Solana in RektBull's order program, in the same transaction; on BNB Chain and Base, Meme Router
  // orders the wallet signs right after it sends the buy.
  const exitChain = () => (isSolanaChain() ? state.ordersOn : ['base', 'bsc'].includes($('chain').value) && state.evmOrdersOn);
  const exitsAsked = () => exitChain() && !isSell() && ($('x-stop').checked || $('x-take').checked);
  // Solana mints are case-sensitive.
  const sameToken = (a, b, chain) => (chain === 'solana' ? a === b : a.toLowerCase() === b.toLowerCase());
  const matches = (pv, i) => pv && pv.chain === i.chain && pv.side === i.side && pv.base === i.base && sameToken(pv.token, i.token, i.chain);
  const fresh = pv => pv && Date.now() - Date.parse(pv.quoted_at) < FRESH_MS;

  function showSide() {
    const sell = isSell();
    $('amount-wrap').hidden = sell; $('fraction-wrap').hidden = !sell;
    $('exits-wrap').hidden = sell || !exitChain();
    $('exits-label').textContent = isSolanaChain() ? 'With this buy, in the same transaction:' : 'With this buy (signed right after it):';
    showPresets(); labelGo();
  }
  function showPresets() {
    const sell = isSell();
    const list = sell ? tradeState.presets.sell : tradeState.presets.buy;
    $('presets').replaceChildren(...list.map(v => el('button', { class: 'preset', onclick: () => {
      $(sell ? 'fraction' : 'amount').value = String(v);
      // An edit too: a click still waiting on a check sends only the trade as it was when it began, so it mustn't send the
      // earlier amount or fraction now (#249 review); this preset's own click trades what it set.
      tradeState.edits++;
      // And a check still on its way is of the earlier amount or fraction: it isn't shown, so the page never shows one
      // trade while the form says another, and this click checks what it set (#249 review).
      tradeState.seq++;
      labelGo();
      go();
    } }, sell ? `Sell ${v}%` : `Buy $${v}`)));
  }
  function labelGo() {
    $('go').textContent = isSell() ? `Sell ${Number($('fraction').value) || 0}%` : `${tradeState.copy ? 'Copy: buy' : 'Buy'} $${Number($('amount').value) || 0}`;
  }

  /** A copy's settings on the form: its stop-loss (which can also sell with the copied wallet) and take-profit. */
  function applyCopy() {
    const c = tradeState.copy;
    if (!c) return;
    $('copy-banner').hidden = false;
    $('copy-banner').textContent = `Copying ${short(c.wallet)}'s buy with your copy settings. Check the plan below: your wallet signs the buy, and RektBull never buys for you.`;
    if (c.stop) { $('x-stop').checked = true; $('x-stop-pct').value = String(c.stop); $('x-trail').checked = false; }
    if (c.take) { $('x-take').checked = true; $('x-take-pct').value = String(c.take); }
    $('x-copy-wrap').hidden = false;
    $('x-copy-who').textContent = short(c.wallet);
    $('x-copy').checked = c.sellWith;
    $('x-copy').disabled = !$('x-stop').checked;
    changed();
  }

  // The token's chart (docs/CHARTS.md): the token page's candles, from its most liquid pool, on the networks the token
  // page covers; with a buy's stop-loss and take-profit drawn where they'd be if it filled at the last price.
  const CHART_CHAINS = { base: 'Base', ethereum: 'Ethereum', arbitrum: 'Arbitrum', bsc: 'BNB Chain', solana: 'Solana' };
  // The token as the token page takes it: a Solana mint as given (base58 is case-sensitive), an EVM address lowercased.
  const pageToken = () => ($('chain').value === 'solana' ? $('token').value.trim() : $('token').value.trim().toLowerCase());
  const chartToken = () => (tokenOk() && Object.hasOwn(CHART_CHAINS, $('chain').value) ? pageToken() : null);
  const chart = RBChart.mount($('t-chart'), {
    api, sizes: ['1m', '5m', '1h', '1d'], volume: 'usd',
    // GeckoTerminal's own cache times for each size (providers/geckoterminal.js), so a read is never wasted.
    every: { '1m': 20000, '5m': 60000, '1h': 300000, '1d': 1800000 },
    market: chartToken,
    key: () => `${$('chain').value}:${chartToken()}`, // the same address on two networks is two tokens
    path: (token, size) => `/v1/tokens/${encodeURIComponent($('chain').value)}/${encodeURIComponent(token)}/candles?size=${size}`,
    title: () => (Object.hasOwn(CHART_CHAINS, $('chain').value) ? `Its price on ${CHART_CHAINS[$('chain').value]}` : 'Its price'),
    empty: () => (tokenOk() ? `Charts here cover ${Object.values(CHART_CHAINS).join(', ')} so far.` : 'Enter a token to see its chart.'),
    lines: last => {
      if (isSell() || $('exits-wrap').hidden || !(last > 0)) return [];
      const out = [];
      const stop = Number($('x-stop-pct').value); const take = Number($('x-take-pct').value);
      if ($('x-stop').checked && stop > 0 && stop < 100) out.push({ kind: 'stop', price: last * (1 - stop / 100), label: `Stop-loss −${stop}% if bought now` });
      if ($('x-take').checked && take > 0) out.push({ kind: 'tp', price: last * (1 + take / 100), label: `Take-profit +${take}% if bought now` });
      return out;
    },
  });
  let chartFor = null; let chartWait = null;
  function showChart() {
    const key = `${$('chain').value}:${chartToken()}`;
    $('t-chart').hidden = !tokenOk();
    if (key === chartFor) return chart.redraw();
    chartFor = key;
    chart.redraw(); // takes the last selection's chart off at once (public/chart.js); only the read waits
    clearTimeout(chartWait);
    chartWait = setTimeout(() => chart.load(), 400); // once the address stops changing
  }

  let debounce = null;
  function changed({ keepAck = false } = {}) {
    if (!keepAck) tradeState.ack = [];
    tradeState.refreshOff = false;
    labelGo();
    clearTimeout(debounce);
    tradeState.preview = null;
    tradeState.edits++; // a click waiting on a preview no longer trades on the one it saw (go)
    tradeState.seq++; // a preview still on its way is for the trade as it was
    $('go').disabled = !(isSell() && tokenOk());
    $('token-link').hidden = !tokenOk() || !Object.hasOwn(CHART_CHAINS, $('chain').value);
    $('token-link').href = `/token?chain=${encodeURIComponent($('chain').value)}&token=${encodeURIComponent(pageToken())}`;
    showChart();
    if (!tokenOk()) { $('plan').hidden = true; say('trade-msg', ''); return; }
    debounce = setTimeout(previewNow, 500);
  }
  $('side').addEventListener('change', () => { showSide(); changed(); });
  for (const id of ['token', 'amount', 'fraction']) $(id).addEventListener('input', () => changed({ keepAck: id !== 'token' }));
  for (const id of ['chain', 'base']) $(id).addEventListener('change', () => { showSide(); changed({ keepAck: true }); });
  for (const id of ['x-stop', 'x-take', 'x-trail', 'x-copy']) $(id).addEventListener('change', () => changed({ keepAck: true }));
  // Selling with the copied wallet is the stop-loss's second trigger: it needs the stop-loss.
  $('x-stop').addEventListener('change', () => { $('x-copy').disabled = !$('x-stop').checked; });
  for (const id of ['x-stop-pct', 'x-take-pct']) $(id).addEventListener('input', () => changed({ keepAck: true }));

  /**
   * Runs every check on a firm price and shows it. Resolves to the preview, or null if the trade can't go ahead.
   * `quiet`: a background refresh (keepFresh below), which leaves the page's message alone and, if it fails, keeps the
   * preview shown until it's too old to trade on (a click then checks it again the usual way, and shows why).
   */
  async function previewNow({ quiet = false } = {}) {
    if (!tokenOk() || !state.config?.enabled) return null;
    clearTimeout(debounce);
    const seq = ++tradeState.seq;
    const i = input();
    if (!quiet) say('trade-msg', 'Checking…');
    // A background refresh says so: it isn't a sale the user asked for, so it doesn't take the capacity kept for exits
    // (src/lib/protective.js) (#249 review).
    const run = api('POST', '/v1/trading/preview', quiet ? { ...i, refresh: true } : i).then(pv => {
      if (seq !== tradeState.seq) return null;
      tradeState.preview = pv;
      showPlan(pv);
      $('go').disabled = false;
      if (!quiet) say('trade-msg', '');
      return pv;
    }, err => {
      if (seq !== tradeState.seq) return null;
      if (quiet) { tradeState.refreshOff = true; return null; } // tried again only once the trade changes (changed)
      tradeState.preview = null;
      if (err.data?.needs_acknowledgement) showRisks(err.data);
      else { $('plan').hidden = true; say('trade-msg', err.message, 'bad'); }
      // A sale is how you get out: its button stays on even when the preview couldn't run.
      $('go').disabled = !isSell();
      return null;
    }).finally(() => { if (tradeState.previewing === run) tradeState.previewing = null; });
    tradeState.previewing = run;
    return run;
  }

  function showRisks(data) {
    $('plan').hidden = false;
    $('plan').replaceChildren(
      el('p', { class: 'risk' }, data.message),
      el('ul', {}, (data.risks || []).map(r => el('li', { class: 'risk' }, r.title, ' — ', r.evidence || ''))),
      el('label', {}, el('span', {}, 'I\'ve read these risks and want to go ahead'), el('input', { type: 'checkbox', id: 'ack', onchange: e => { if (e.target.checked) { tradeState.ack = [...new Set([...tradeState.ack, ...(data.risks || []).map(r => r.id)])]; previewNow(); } } })),
    );
    say('trade-msg', 'Tick the box to confirm you\'ve read the risks, then trade.', 'bad');
  }

  function showPlan(pv) {
    const s = pv.plan.summary;
    $('plan').hidden = false;
    $('plan').replaceChildren(
      el('p', {}, el('strong', {}, s.text)),
      el('ul', {}, pv.plan.checks.map(c => el('li', { class: c.ok === false ? 'check-warn' : 'check-ok' }, c.detail))),
      el('p', {}, s.fee ? `RektBull fee: ${s.fee.amount} ${s.fee.asset} (${s.fee.pct}%), ${s.fee.taken_by || 'taken inside the swap'}.` : 'No RektBull fee on this trade.'),
      ...exitsView(s.exits),
      ...tipView(s.tip),
      el('p', { class: 'muted small', id: 'plan-age' }),
    );
    showAge();
  }
  /** Your tip on a Solana trade: to whom, in SOL and dollars, and when it's paid; or why it's left out. */
  function tipView(t) {
    if (!t) return [];
    if (t.none) return [el('p', { class: 'warn small' }, t.none)];
    const each = t.routes.map(r => `${r.route === 'jito' ? 'Jito' : 'Helius Sender'} ${r.sol} SOL`).join(' + ');
    return [el('p', {}, `Your tip: ${t.sol} SOL (about $${t.usd}): ${each}. `, el('span', { class: 'small muted' }, t.note))];
  }
  /** The exits placed with the buy: what they are, their worst case, their costs; or why none were added. */
  function exitsView(x) {
    if (!x) return [];
    if (x.none) return [el('p', { class: 'warn' }, x.none)];
    if (x.native) {
      // BNB Chain and Base: Meme Router orders, signed right after the buy.
      return [el('div', { class: 'worst' },
        el('strong', {}, `Exits: ${x.orders.map(o => `${o.kind_name.toLowerCase()} (fires at ${o.trigger_native} ${x.native}, never below ${o.floor_native} ${x.native})`).join('; ')}`),
        el('p', { class: 'small' }, `For ${x.covers}. ${x.how}`),
        ...(x.copy_note ? [el('p', { class: 'warn small' }, x.copy_note)] : []),
        ...x.worst_case.map(t => el('p', { class: 'small' }, t)),
        el('p', { class: 'small muted' }, `${x.costs.deposit} ${x.costs.fee}`))];
    }
    return [el('div', { class: 'worst' },
      el('strong', {}, `Exits, in the same transaction: ${x.orders.map(o => `${o.kind_name.toLowerCase()} (fires at ${o.trigger_sol} SOL, never below ${o.floor_sol} SOL)`).join('; ')}`),
      el('p', { class: 'small' }, `For ${x.covers}.`),
      ...(x.copy_note ? [el('p', { class: 'warn small' }, x.copy_note)] : []),
      ...x.worst_case.map(t => el('p', { class: 'small' }, t)),
      el('p', { class: 'small muted' }, `Deposits: ${x.costs.order_deposits_sol} SOL, returned when they're filled or cancelled.${x.costs.volume_accounts_sol ? ` Once: ${x.costs.volume_accounts_sol} SOL for pump.fun's volume accounts.` : ''} ${x.costs.fee}`),
      ...(x.setup_sol ? [el('p', { class: 'small' }, `Your wallet will ask twice: first a one-time setup (${x.setup_sol} SOL, your own pump.fun volume accounts, once per wallet), then the buy with its exits.`)] : []),
      ...(x.note ? [el('p', { class: 'warn small' }, x.note)] : []))];
  }
  function showAge() {
    const pv = tradeState.preview;
    if (!pv || !$('plan-age')) return;
    const secs = Math.max(0, Math.round((Date.now() - Date.parse(pv.quoted_at)) / 1000));
    $('plan-age').textContent = fresh(pv)
      ? `Checked ${secs} s ago. A click checks everything again on a fresh price, then your wallet shows the exact transactions to sign.`
      : `Checked ${secs} s ago, so the price is old: a click checks it again first, then asks you to click once more.`;
  }
  setInterval(showAge, 1000);

  /*
   * Kept fresh (a fast click): while this tab is visible and the user has been active on it in the last two minutes, a
   * preview REFRESH_AT_MS old is checked again quietly, so a click trades on it straight away instead of checking again
   * and asking for a second click. Each refresh is a whole preview (its quotes, its reads), so none runs on a hidden or
   * idle tab: free data plans first. The click's own checks still run on the server, on a fresh price. Never for
   * Snipe now: each of its previews starts the checks it skipped and their alert (solana.checkAfterSnipe), which a timer
   * mustn't do for a coin the user may not buy; it has no token checks to wait for anyway (#249 review).
   */
  const REFRESH_AT_MS = 20 * 1000; // under FRESH_MS, with room for the preview itself
  const IDLE_MS = 2 * 60 * 1000;
  let activeAt = Date.now();
  for (const ev of ['pointermove', 'pointerdown', 'keydown', 'wheel', 'focusin']) document.addEventListener(ev, () => { activeAt = Date.now(); }, { passive: true });
  function keepFresh() {
    const pv = tradeState.preview;
    if (!pv || trading || tradeState.previewing || tradeState.refreshOff) return;
    if (document.visibilityState !== 'visible' || Date.now() - activeAt > IDLE_MS) return;
    const i = input();
    if (i.snipe || !matches(pv, i) || Date.now() - Date.parse(pv.quoted_at) < REFRESH_AT_MS) return;
    previewNow({ quiet: true });
  }
  setInterval(keepFresh, 1000);

  $('go').addEventListener('click', () => go());

  /** One click: the checked trade straight to the wallet, on a preview under 30 seconds old. */
  let trading = false; // one trade at a time, from the main button or a preset
  let latestTrade = null; // the trade whose settlement the message shows (pollUntilDone)
  async function go() {
    const clickAt = performance.now();
    if (!tokenOk()) return say('trade-msg', 'Paste the token\'s address first.', 'bad');
    // The terms on screen when the click began, and whether the form changes while the click waits: only those terms,
    // for the trade as it was, are traded on at once. A preview landing meanwhile (a quiet refresh, or the first check
    // of this trade) is shown and needs another click; so does any edit made during the wait (#249 review).
    const shown = tradeState.preview;
    const editsAt = tradeState.edits;
    if (tradeState.previewing) await tradeState.previewing;
    const i = input();
    if (i.chain === 'solana' && !state.sol) return say('trade-msg', 'Connect your Solana wallet first (above: Phantom, Solflare, or MetaMask with Solana).', 'bad');
    if (i.chain === 'solana' && state.solanaWallet && state.sol.address !== state.solanaWallet) return say('trade-msg', `Your account's Solana wallet is ${short(state.solanaWallet)}, but ${short(state.sol.address)} is connected. Switch accounts in your wallet.`, 'bad');
    let pv = tradeState.edits === editsAt && matches(shown, i) && fresh(shown) ? shown : null;
    if (!pv) {
      // Not a preview of this trade, or an old one: check it now (unless the check that landed meanwhile already did),
      // and let the user look before trading.
      const landed = tradeState.preview;
      pv = landed && landed !== shown && matches(landed, i) && fresh(landed) ? landed : await previewNow();
      if (pv) say('trade-msg', 'Checked again on the current price. Click again to trade.');
      // A sale goes ahead when its check can't run (it's how you get out), but only the sale as it was when this click
      // began: one changed while the click waited needs another click, whether or not its new check ran (#249 review).
      if (!pv && isSell() && tradeState.edits !== editsAt) return say('trade-msg', 'You changed this sale while it was being checked, and the new check couldn\'t run. Click again to sell as it is now.', 'warn');
      if (pv || !isSell()) return;
    }
    // Checked and set with no wait in between, so two clicks (the button, a preset) can't both send.
    if (trading) return say('trade-msg', 'A trade is already on its way to your wallet: finish or reject it there first.', 'bad');
    trading = true;
    latestTrade = null; // a newer trade: an older one's settlement no longer writes over the message
    $('go').disabled = true;
    let t = null, txHash = null;
    const run = { steps: null, sent: [], stopped: null }; // this trade's own record of what it sent (sendCalls)
    // How long this click took, step by step, for the owner's click-speed view: the checks as this page waited for them,
    // the signing guard, and the moment the wallet was asked (common.js signClock).
    RB.signClock.reset();
    let checksMs = null, toPrompt = null;
    const checked = async body => { const at = performance.now(); try { return await api('POST', '/v1/trading/trades', body); } finally { checksMs = Math.round(performance.now() - at); } };
    const timed = () => {
      const c = RB.signClock.read();
      return { click_to_prompt_ms: c.askedAt !== null ? Math.round(c.askedAt - clickAt) : toPrompt, page_timing: { checks_ms: checksMs, ...(c.guardMs !== null ? { guard_ms: c.guardMs } : {}) } };
    };
    try {
      say('trade-msg', 'Checking again on a fresh price…');
      t = await checked({ ...i, ...(pv ? { seen: pv.seen } : {}) });
      // Your tip changed since the check you saw (a settings change in another tab): show the new one first (#207 review).
      const tipNow = tipsKey(t.plan?.summary?.tip?.routes), tipSeen = tipsKey(pv?.plan?.summary?.tip?.routes);
      if (pv && tipNow !== tipSeen) {
        await api('POST', `/v1/trading/proposals/${t.id}/cancel`).catch(() => {});
        t = null;
        await previewNow();
        return say('trade-msg', 'Your tip changed since this trade was checked: it\'s shown again above. Click again to trade.', 'warn');
      }
      // This browser can't sign the tip this trade carries (none saved here, or another one): asked before the wallet, with
      // the trade offered without a tip, the usual way, rather than refused (a sale included) (#207 review).
      const wrongTip = t.calls?.private ? tipMismatch(t.calls.private.tips) : null;
      if (wrongTip) {
        await api('POST', `/v1/trading/proposals/${t.id}/cancel`).catch(() => {});
        t = null;
        if (!window.confirm(`${wrongTip}\n\nSend this trade without a tip instead, the usual way (your wallet sends it)?`)) return say('trade-msg', wrongTip, 'bad');
        const { sign_only: _signOnly, ...untipped } = i;
        say('trade-msg', 'Checking again without a tip…');
        t = await checked({ ...untipped, ...(pv ? { seen: pv.seen } : {}) });
      }
      say('trade-msg', 'Confirm in your wallet…');
      toPrompt = Math.round(performance.now() - clickAt); // stands in if the wallet was never asked through RB (common.js)
      if (t.chain === 'solana' && t.calls.private) txHash = await sendTipped(t, timed);
      else if (t.chain === 'solana') txHash = await sendSolana(t.calls);
      else {
        await switchChain(chainHex(t.chain || i.chain));
        txHash = await sendCalls(t.calls, t.fees, run);
      }
      if (!t.calls.private) await api('POST', `/v1/trading/proposals/${t.id}/submitted`, { tx_hash: txHash, ...timed(), ...(t.chain !== 'solana' && run.steps ? { step_hashes: run.steps } : {}) });
      const note = run.stopped ? stoppedNote(run) : '';
      say('trade-msg', `Sent: ${short(txHash)}. RektBull will confirm it onchain.${note ? ' ' + note : ''}`, note ? 'warn' : 'ok');
      if (t.exit_orders?.length) await signExits(t.exit_orders);
      await loadHistory();
      latestTrade = t.id;
      pollUntilDone(t.id, note);
    } catch (err) {
      if (t && !txHash) await api('POST', `/v1/trading/proposals/${t.id}/cancel`).catch(() => {}); // not sent: nothing is left waiting
      // Steps sent before the trade's own one (an approval) stay sent: say so, so the user knows to look in the wallet.
      const before = t && !txHash ? run.sent : [];
      if (before.length) err.message += ` Already sent before it stopped: ${before.map(x => `${stepName(x.step)} (${short(x.hash)})`).join(', ')}. See your wallet; an approval can be cleared on the Safety page.`;
      if (['preview_stale', 'price_moved'].includes(err.data?.error)) { await previewNow(); say('trade-msg', err.message, 'bad'); }
      else if (err.data?.needs_acknowledgement) showRisks(err.data);
      else say('trade-msg', err.message, 'bad');
      loadHistory();
    } finally {
      trading = false;
      $('go').disabled = !tradeState.preview && !isSell();
    }
  }

  /**
   * The exits with a buy on BNB Chain or Base: each a Meme Router order the wallet signs (a signature only), after
   * the buy is on its way. They open when the buy lands. Declining one only leaves that exit out.
   */
  async function signExits(list) {
    let placed = 0;
    for (const o of list) {
      try {
        say('trade-msg', `Sent. Now sign the ${o.kind_name.toLowerCase()} in your wallet (a signature only, nothing is sent)…`);
        const signature = await req('eth_signTypedData_v4', [state.address, JSON.stringify(o.typed_data)]);
        await api('POST', `/v1/evm/orders/${o.id}/sign`, { signature });
        placed++;
      } catch (err) {
        if (err.code !== 4001) say('trade-msg', `The ${o.kind_name.toLowerCase()} wasn't placed: ${err.message}`, 'bad');
      }
    }
    say('trade-msg', placed === list.length ? `Sent, with ${placed === 1 ? 'its exit' : 'its exits'}: ${placed === 1 ? 'it opens' : 'they open'} when the buy lands. See them under Orders on BNB Chain and Base.`
      : placed ? `Sent, with ${placed} of its ${list.length} exits. Place the other from Orders on BNB Chain and Base.` : 'Sent, without exits: you can place them from Orders on BNB Chain and Base once the buy has landed.', placed ? 'ok' : 'warn');
  }

  /**
   * Sends the calls: as one batch where the wallet supports it (EIP-5792), else one by one. Returns the swap's hash.
   * With fees (Fast or Fastest), one by one, each with that fee: a batch leaves the fee to the wallet.
   */
  /**
   * `run` is the caller's own record, filled when sent one by one: `steps` (the first transaction of each step: where
   * the trade service looks for the fee), `sent` (every transaction, in order) and `stopped` (where a run stopped after
   * the trade's own step was sent).
   */
  async function sendCalls(bundle, fees = null, run = { steps: null, sent: [], stopped: null }) {
    const calls = bundle.calls.map(c => ({ to: c.to, data: c.data, value: c.value }));
    const fee = fees?.max_fee_per_gas ? { maxFeePerGas: fees.max_fee_per_gas, maxPriorityFeePerGas: fees.max_priority_fee_per_gas } : null;
    if (!fee) try {
      const res = await req('wallet_sendCalls', [{ version: '2.0.0', chainId: bundle.chainId, from: state.address, atomicRequired: true, calls }]);
      const id = typeof res === 'string' ? res : res.id;
      for (let i = 0; i < 120; i++) {
        const st = await req('wallet_getCallsStatus', [id]);
        const receipts = st.receipts || [];
        if (receipts.length) return receipts[receipts.length - 1].transactionHash;
        if (st.status >= 400) throw new Error('your wallet reported the batch failed');
        await new Promise(r => setTimeout(r, 1500));
      }
      throw new Error('the wallet has not sent the trade yet');
    } catch (err) {
      if (!/method|support|4200|-32601|unsupported/i.test(String(err.code) + ' ' + err.message)) throw err;
      RB.signClock.again();
    }
    // One at a time: each step waits for the one before it (a curve buy spends what the swap before it delivered).
    // Every step is checked by the guard first, so one it would refuse stops the trade before anything is sent.
    await RB.check('wallet_sendCalls', [{ version: '2.0.0', chainId: bundle.chainId, from: state.address, calls }]);
    let last = null, confirm = null;
    run.steps = {};
    for (const [i, c] of bundle.calls.entries()) {
      let hash = null;
      try {
        hash = last = await req('eth_sendTransaction', [{ from: state.address, to: c.to, data: c.data, value: c.value, ...(c.gas ? { gas: c.gas } : {}), ...(fee || {}) }]);
        run.sent.push({ step: c.step, hash, after: !!confirm });
        if (c.step && !run.steps[c.step]) run.steps[c.step] = hash;
        if (c.step === (bundle.confirm_step || 'swap')) confirm = hash;
        if (i < bundle.calls.length - 1) await waitFor(hash);
      } catch (err) {
        // After the trade's own step (a curve sale before its conversion out of VIRTUAL), a step that stops is no
        // reason to drop the trade: it's recorded as sent, and the page says what happened to each step after it.
        if (!confirm) throw err;
        run.stopped = { step: c.step, hash, message: err.message, isTrade: hash === confirm };
        break;
      }
    }
    return confirm || last;
  }
  const stepName = s => ({ approve: 'an approval', swap: 'the trade', to_virtual: 'the swap into VIRTUAL', from_virtual: 'the swap out of VIRTUAL', to_bnb: 'the swap into BNB', from_bnb: 'the swap out of BNB', fee: 'the fee' })[s] || s || 'a step';
  /** What the user needs to know when a run stopped after the trade's own step: sent or not, and what's left behind. */
  function stoppedNote(run) {
    const x = run.stopped;
    const what = x.hash
      ? `${x.isTrade ? 'It' : `Its next step, ${stepName(x.step)} (${short(x.hash)}),`} was sent, but ${x.message}: check it in your wallet.`
      : `Its next step, ${stepName(x.step)}, wasn't sent: ${x.message.replace(/\.$/, '')}. What it would have swapped is still in your wallet.`;
    // An approval sent after the trade that went through (the one the run stopped at may not have): it lets 0x spend
    // that token until it's used or cleared.
    const approvals = run.sent.filter(s => s.after && s.step === 'approve');
    const through = approvals.filter(s => s.hash !== x.hash), unsure = approvals.filter(s => s.hash === x.hash);
    return what
      + (through.length ? ` An approval sent after the trade (${through.map(s => short(s.hash)).join(', ')}) went through and is still active: clear it on the Safety page if you won't finish the swap.` : '')
      + (unsure.length ? ` If that approval went through after all, clear it on the Safety page.` : '');
  }

  /**
   * The Solana transaction, signed and sent by the wallet (Wallet Standard). Returns its signature. With exits on a
   * first pump.fun buy, the wallet first signs a small one-time setup (its own volume accounts, paid by the user).
   */
  async function sendSolana(calls) {
    if (calls.setup) {
      say('trade-msg', `First, a one-time setup for your exits (about ${calls.setup.sol} SOL, once per wallet): confirm it in your wallet, then the buy.`);
      await RB.solSend(calls.setup.transaction);
    }
    return RB.solSend(calls.transaction);
  }

  /*
   * Your tip as you saved it in this browser (#207 review): the page's own record, never the server's answer, so a tip the
   * API slips into a trade (a changed amount or route) is refused before your wallet is asked, and the guard checks it too.
   */
  const TIP_KEY = 'rb_tip';
  const routeName = r => ({ jito: 'Jito', sender: 'Helius Sender', both: 'Jito and Helius Sender' }[r] || r);
  function tipHere() {
    try {
      const t = JSON.parse(localStorage.getItem(TIP_KEY) || 'null');
      return t && Number.isSafeInteger(t.lamports) && ['jito', 'sender', 'both'].includes(t.route) ? t : null;
    } catch { return null; }
  }
  function keepTipHere(tip) { try { localStorage.setItem(TIP_KEY, JSON.stringify(tip)); } catch { /* then tipped trades are refused here */ } }
  /** The tips a trade carries, by route, for comparing two of them: 'jito:100000+sender:5000', or '' for none. */
  const tipsKey = tips => (tips || []).map(x => `${x.route}:${x.lamports}`).sort().join('+');
  /** Why this trade's tips aren't the tip you saved in this browser, or null when they are. */
  function tipMismatch(tips) {
    const here = tipHere();
    const said = tips.map(x => `${Number(x.lamports) / 1e9} SOL to ${routeName(x.route)}`).join(' and ');
    if (!here || !here.lamports) return `This trade tips ${said}, but no tip is saved in this browser. Save your settings here (Settings: Solana tip) to tip from this browser, or set the tip to 0.`;
    const ok = tips.every(x => Number(x.lamports) === here.lamports && (here.route === 'both' || x.route === here.route));
    return ok ? null : `This trade tips ${said}, but the tip saved in this browser is ${here.lamports / 1e9} SOL to ${routeName(here.route)}. Save your settings here to use the new tip.`;
  }

  /**
   * A Solana trade with your tip: the wallet signs it (only), and RektBull sends it to the routes it tips, which marks it
   * sent. If it hasn't landed after the grace period, the same signed transaction goes the usual way too (it lands once).
   */
  async function sendTipped(t, timed) {
    const calls = t.calls;
    // Checked before the setup too, so nothing is paid for a trade the page would refuse (#207 review), and again after
    // it: the tip saved here can change in another tab while the wallet asks.
    const wrongFirst = tipMismatch(calls.private.tips);
    if (wrongFirst) throw new Error(wrongFirst);
    if (calls.setup) {
      say('trade-msg', `First, a one-time setup for your exits (about ${calls.setup.sol} SOL, once per wallet): confirm it in your wallet, then the buy.`);
      await RB.solSend(calls.setup.transaction);
    }
    const wrong = tipMismatch(calls.private.tips);
    if (wrong) throw new Error(wrong);
    const signed = await RB.solSign(calls.transaction, { tips: tipHere() });
    say('trade-msg', 'Signed. Sending it with your tip…');
    // Sending again is safe (the same transaction, which lands once): tried again when the answer was lost or the server
    // couldn't send it just then (#207 review).
    let r;
    for (let i = 0; ; i++) {
      try { r = await api('POST', `/v1/trading/proposals/${t.id}/send`, { transaction: signed, ...timed() }); break; } catch (err) {
        if (i >= 2 || (err.status && err.status < 500)) throw err;
        await sleep(1000 * 2 ** i);
      }
    }
    if (r.grace_ms) setTimeout(() => sendUsualWay(t.id, signed), r.grace_ms);
    return r.signature;
  }
  /** After the grace period, the same signed transaction the usual way too, while it's still sent and not landed. */
  async function sendUsualWay(id, signed) {
    for (let i = 0; i < 6; i++) {
      const p = await api('GET', `/v1/trading/proposals/${id}`).catch(() => null);
      if (p && p.status !== 'submitted') return;
      if (p) {
        try { return await api('POST', `/v1/trading/proposals/${id}/send`, { transaction: signed, public: true }); } catch (err) {
          if (err.status && err.status < 500 && err.status !== 425) return; // refused for good (not merely too early)
        }
      }
      await sleep(Math.min(16000, 2000 * 2 ** i));
    }
  }

  async function waitFor(hash) {
    for (let i = 0; i < 120; i++) {
      const r = await req('eth_getTransactionReceipt', [hash]);
      if (r) { if (r.status !== '0x1') throw new Error('a step of this trade failed onchain; nothing after it was sent'); return r; }
      await new Promise(res => setTimeout(res, 1500));
    }
    throw new Error('a step of this trade is taking too long; check your wallet');
  }

  /** Follows the trade until the trade service settles it. `note`: what a stopped run left behind, kept in the message. */
  async function pollUntilDone(id, note = '') {
    for (let i = 0; i < 60; i++) {
      const p = await api('GET', `/v1/trading/proposals/${id}`).catch(() => null);
      if (p && ['confirmed', 'failed', 'unverified'].includes(p.status)) {
        if (id !== latestTrade) return loadHistory(); // a newer trade owns the message; history shows this one
        const msg = p.status === 'confirmed' ? 'Trade confirmed onchain.' : p.status === 'unverified' ? `Sent, but not verified: ${p.error}` : `Trade failed: ${p.error}`;
        say('trade-msg', note ? `${msg} ${note}` : msg, p.status === 'failed' ? 'bad' : p.status === 'confirmed' && !note ? 'ok' : 'warn');
        return loadHistory();
      }
      await new Promise(r => setTimeout(r, 5000));
    }
  }

  async function loadHistory() {
    const [{ proposals }, { positions }] = await Promise.all([api('GET', '/v1/trading/proposals'), api('GET', '/v1/trading/positions')]);
    $('history').replaceChildren(...proposals.map(p => el('tr', {},
      el('td', {}, new Date(p.created_at).toLocaleString()), el('td', {}, p.plan?.summary?.text || `${p.side} ${p.token}`), el('td', { class: p.error ? '' : 'status' }, p.status + (p.error ? `: ${p.error}` : '')))));
    $('positions').replaceChildren(...positions.map(p => el('tr', {}, el('td', {}, p.token), el('td', {}, p.amount_raw), el('td', {}, '$' + p.cost_usd.toFixed(2)))));
  }

  /* ── safety settings ── */
  async function loadSettings() {
    const s = await api('GET', '/v1/trading/settings');
    $('s-max').value = s.max_trade_usd; $('s-tax').value = s.max_tax_bps / 100; $('s-loss').value = s.max_round_trip_loss_pct; $('s-slip').value = s.slippage_bps / 100;
    $('s-stop').value = s.stop_loss_pct; $('s-tp').value = s.take_profit_pct; $('s-auto').value = String(s.auto_exit);
    $('x-stop-pct').value = s.stop_loss_pct; $('x-take-pct').value = s.take_profit_pct; // exits with a Solana buy start from your settings
    $('s-buys').value = s.buy_presets_usd.join(', '); $('s-sells').value = s.sell_presets_pct.join(', ');
    $('s-speed').value = s.send_speed || 'standard';
    $('s-tip').value = s.send_tip_lamports ? String(s.send_tip_lamports / 1e9) : '0'; $('s-tip-route').value = s.send_tip_route || 'jito';
    const here = tipHere();
    const sameHere = !s.send_tip_lamports || (here && here.lamports === s.send_tip_lamports && here.route === s.send_tip_route);
    $('s-tip-here').hidden = !!sameHere;
    if (!sameHere) $('s-tip-here').textContent = `Your tip was set on another device or tab${here ? ` (this browser has ${here.lamports / 1e9} SOL, ${routeName(here.route)})` : ''}. Save settings here to tip ${s.send_tip_lamports / 1e9} SOL (${routeName(s.send_tip_route)}) from this browser; until then, Solana trades with a tip are refused here before your wallet is asked.`;
    tradeState.presets = { buy: s.buy_presets_usd, sell: s.sell_presets_pct };
    showPresets();
    applyCopy();
  }
  const list = v => String(v).split(/[\s,]+/).filter(Boolean).map(Number);
  $('s-save').addEventListener('click', async () => {
    try {
      const tip = { lamports: Math.round(Number($('s-tip').value || 0) * 1e9), route: $('s-tip-route').value };
      await api('PUT', '/v1/trading/settings', {
        max_trade_usd: Number($('s-max').value), max_tax_bps: Math.round(Number($('s-tax').value) * 100),
        max_round_trip_loss_pct: Number($('s-loss').value), slippage_bps: Math.round(Number($('s-slip').value) * 100),
        stop_loss_pct: Number($('s-stop').value), take_profit_pct: Number($('s-tp').value), auto_exit: $('s-auto').value === 'true',
        buy_presets_usd: list($('s-buys').value), sell_presets_pct: list($('s-sells').value), send_speed: $('s-speed').value,
        send_tip_lamports: tip.lamports, send_tip_route: tip.route,
      });
      keepTipHere(tip); // what you typed here, not what the server answers: the tip your wallet may be asked to sign
      say('settings-msg', 'Saved.', 'ok');
      await loadSettings();
      changed({ keepAck: true }); // the limits a preview checked against may have changed
    } catch (err) { say('settings-msg', err.message, 'bad'); }
  });

  /* ── automatic trading limits (written onchain by the user's wallet) ── */
  // Base once the audited router is deployed there (AUTO_TRADING_NETWORKS), else the test network.
  let AUTO_CHAIN = null;
  const net = () => state.config?.automatic_trading?.networks?.[AUTO_CHAIN];
  const autoHex = () => '0x' + Number(AUTO_CHAIN).toString(16);
  const testnet = () => /test/i.test(net()?.label || '');
  function showAutoNetwork() {
    const nets = state.config?.automatic_trading?.networks || {};
    const ids = Object.keys(nets);
    if (!AUTO_CHAIN || !ids.includes(AUTO_CHAIN)) AUTO_CHAIN = ids.includes('8453') ? '8453' : ids[0] || null;
    // One Trade Router per network: with more than one open, the user picks where to trade.
    $('auto-chain').hidden = ids.length < 2;
    $('auto-net').hidden = ids.length >= 2;
    if (ids.length >= 2) {
      $('auto-chain').replaceChildren(...ids.map(id => el('option', { value: id }, nets[id].label)));
      $('auto-chain').value = AUTO_CHAIN;
    }
    $('auto-net').textContent = net() ? net().label : 'not open yet';
    $('auto-gas').textContent = net()?.private_send
      ? `On ${net().label}, automatic trades are sent privately through Flashbots Protect, so nobody can trade ahead of them. RektBull pays the network fee, so an automatic buy has to be large enough for its 1% fee to cover it; you'll be told the minimum.`
      : '';
    $('auto-where').textContent = !net()
      ? 'Automatic trading opens when the audited Trade Router is deployed. Trades you sign yourself work now.'
      : testnet() ? 'Until the audited router is deployed on Base, this runs on the test network with test tokens.' : '';
    $('auto-steps').hidden = !net();
    for (const e of document.querySelectorAll('.only-testnet')) e.hidden = !testnet();
  }
  const router = () => net()?.router;
  const ERC20 = ['function approve(address spender, uint256 amount)', 'function mint(address to, uint256 amount)'];

  function updateWorst() {
    const trade = Number($('l-trade').value), day = Number($('l-day').value), days = Number($('l-days').value);
    const until = new Date(Date.now() + days * 86400000).toLocaleDateString();
    $('worst').textContent = `At most $${day.toLocaleString()} a day can be bought, at most $${trade.toLocaleString()} per trade, only through the RektBull Trade Router, only back into this wallet, until ${until}. Until then, selling what it bought for you doesn't count toward the limits: one sale of everything it bought can be larger than the per-trade and daily limits, and over the whole permission up to twice ($${(day * days * 2).toLocaleString()}) can change hands, more if you renew it (what it bought under earlier renewals can still be sold that way). Once it ends nothing trades, sales included, until you set new limits; an exit also sells only what your wallet's approval allows at the time. Each trade can be at most 2% under the market price, plus RektBull's 1% fee, which the router can't raise. Saving limits starts a new day's count at once. Renewing before it ends at the same or higher limits keeps open positions sellable; lower limits count those sales again. "Stop all automatic trading" ends it onchain, from your wallet.`;
    $('confirm-wrap').hidden = !(trade > DEFAULT_LIMITS.trade || day > DEFAULT_LIMITS.day);
  }
  for (const id of ['l-trade', 'l-day', 'l-days']) $(id).addEventListener('input', updateWorst);
  updateWorst();

  async function loadLimits() {
    if (!router()) { $('limits-now').textContent = 'Automatic trading isn\'t set up on this server yet.'; return; }
    try {
      const l = await api('GET', '/v1/trading/limits?chain_id=' + AUTO_CHAIN);
      $('smart-status').textContent = l.smart_account ? `✓ This wallet is a MetaMask smart account on ${net().label}.` : `Not yet: this wallet is a plain account on ${net().label}.`;
      $('limits-now').textContent = l.active
        ? `Now: $${l.per_trade_usd.toLocaleString()} per trade, $${l.per_day_usd.toLocaleString()} per day, until ${new Date(l.valid_until * 1000).toLocaleString()}.`
        : 'No limits set: automatic trading is off for this wallet.';
    } catch { $('limits-now').textContent = `Couldn't read your current limits from ${net().label}.`; }
    await loadAuto();
  }
  $('smart-refresh').addEventListener('click', () => loadLimits());
  $('auto-chain').addEventListener('change', () => { AUTO_CHAIN = $('auto-chain').value; showAutoNetwork(); loadLimits(); });

  async function sendTo(to, data, label, chainHex = autoHex()) {
    await switchChain(chainHex);
    const hash = await req('eth_sendTransaction', [{ from: state.address, to, data }]);
    say('limits-msg', `${label}: sent ${short(hash)}…`);
    await waitFor(hash);
    return hash;
  }

  $('faucet').addEventListener('click', async () => {
    try {
      const t = net().tokens.tUSDC;
      await sendTo(t.address, new ethers.Interface(ERC20).encodeFunctionData('mint', [state.address, 1000n * 10n ** BigInt(t.decimals)]), 'Test tokens');
      say('limits-msg', 'You have 1,000 more test tUSDC.', 'ok');
    } catch (err) { say('limits-msg', err.message, 'bad'); }
  });

  $('allow').addEventListener('click', async () => {
    try {
      const a = await api('GET', '/v1/trading/auto/allowances?chain_id=' + AUTO_CHAIN);
      if (!(a.covers_usd > 0)) throw new Error('Save your limits first: the approvals are sized to them.');
      for (const t of a.tokens) {
        if (!t.amount) continue;
        await sendTo(t.address, new ethers.Interface(ERC20).encodeFunctionData('approve', [a.router, BigInt(t.amount)]), `Allow ${t.symbol}`);
      }
      $('allow-status').textContent = `The router may spend up to $${a.covers_usd.toLocaleString()} of your base asset (your daily limit times the days left), and twice that of each token it buys, so a position can be sold in one exit after a fall. It still enforces your limits on every trade.`;
      say('limits-msg', 'Approvals done.', 'ok');
    } catch (err) { say('limits-msg', err.message, 'bad'); }
  });

  $('grant').addEventListener('click', async () => {
    try {
      const tpl = await api('GET', '/v1/trading/auto/delegation?chain_id=' + AUTO_CHAIN);
      await switchChain(autoHex());
      say('limits-msg', 'Check the permission in your wallet, then sign…');
      const signature = await req('eth_signTypedData_v4', [state.address, JSON.stringify(tpl.typed_data)]);
      const out = await api('POST', '/v1/trading/permissions', { chain_id: Number(AUTO_CHAIN), wallet_type: 'metamask', delegation: { ...tpl.delegation, signature } });
      say('limits-msg', `Permission granted until ${new Date(out.expires_at).toLocaleString()}.`, 'ok');
      await loadAuto();
    } catch (err) { say('limits-msg', err.message, 'bad'); }
  });

  $('a-buy').addEventListener('click', async () => {
    try {
      await api('POST', '/v1/trading/auto/intents', { chain_id: Number(AUTO_CHAIN), side: 'buy', token: $('a-token').value, amount_usd: Number($('a-amount').value) });
      say('limits-msg', 'Queued: RektBull will make this trade shortly, within your limits.', 'ok');
      await loadAuto();
    } catch (err) { say('limits-msg', err.message, 'bad'); }
  });

  // ── Wallet type: MetaMask, Safe or Coinbase Smart Wallet ──
  const walletType = () => $('w-type').value;
  function showWalletType() {
    for (const t of ['metamask', 'safe', 'coinbase']) {
      for (const e of document.querySelectorAll('.only-' + t)) e.hidden = walletType() !== t;
    }
  }
  $('w-type').addEventListener('change', showWalletType);
  showWalletType();
  const limitsQuery = () => `per_trade_usd=${Number($('l-trade').value)}&per_day_usd=${Number($('l-day').value)}&days=${Number($('l-days').value)}`;
  function checkTypedConfirmation() {
    const trade = Number($('l-trade').value), day = Number($('l-day').value);
    if ((trade > DEFAULT_LIMITS.trade || day > DEFAULT_LIMITS.day) && Number($('l-confirm').value) !== day) {
      throw new Error(`Type ${day} in the box to confirm you understand that much can be traded in a day.`);
    }
  }

  $('safe-setup').addEventListener('click', async () => {
    try {
      checkTypedConfirmation();
      const safe = $('safe-addr').value.trim();
      const r = await api('GET', `/v1/trading/auto/setup?chain_id=${AUTO_CHAIN}&wallet_type=safe&safe=${encodeURIComponent(safe)}&${limitsQuery()}`);
      $('safe-calls').replaceChildren(...r.calls.map(c => el('li', {}, el('strong', {}, c.step), el('br', {}), 'to ', el('code', {}, c.to), el('br', {}), 'data ', el('code', { class: 'data' }, c.data))));
      say('limits-msg', 'Submit these from your Safe, in this order, then press "Link my Safe".', 'ok');
    } catch (err) { say('limits-msg', err.message, 'bad'); }
  });

  $('safe-link').addEventListener('click', async () => {
    try {
      const out = await api('POST', '/v1/trading/permissions', { chain_id: Number(AUTO_CHAIN), wallet_type: 'safe', safe: $('safe-addr').value.trim() });
      say('limits-msg', `Safe linked: RektBull may trade for it until ${new Date(out.expires_at).toLocaleString()}.`, 'ok');
      await loadAuto();
    } catch (err) { say('limits-msg', err.message, 'bad'); }
  });

  let cbSetup = null;
  $('cb-setup').addEventListener('click', async () => {
    try {
      checkTypedConfirmation();
      cbSetup = await api('GET', `/v1/trading/auto/setup?chain_id=${AUTO_CHAIN}&wallet_type=coinbase&${limitsQuery()}`);
      await switchChain(autoHex());
      say('limits-msg', 'Confirm the setup in your wallet…');
      await sendCalls({ chainId: autoHex(), calls: cbSetup.calls });
      say('limits-msg', 'Setup sent. Now press "Link my wallet".', 'ok');
    } catch (err) { say('limits-msg', err.message, 'bad'); }
  });

  $('cb-link').addEventListener('click', async () => {
    try {
      if (!cbSetup) throw new Error('Run "Set up from my wallet" first.');
      const out = await api('POST', '/v1/trading/permissions', { chain_id: Number(AUTO_CHAIN), wallet_type: 'coinbase', spend_permissions: cbSetup.spend_permissions });
      say('limits-msg', `Linked: RektBull may trade for this wallet until ${new Date(out.expires_at).toLocaleString()}.`, 'ok');
      await loadAuto();
    } catch (err) { say('limits-msg', err.message, 'bad'); }
  });

  async function loadAuto() {
    if (!net()) return;
    const tokens = Object.keys(net().tokens).filter(k => k !== net().default_base);
    if (!$('a-token').options.length) $('a-token').replaceChildren(...tokens.map(k => el('option', { value: k }, k)));
    const [{ permissions }, { intents }] = await Promise.all([api('GET', '/v1/trading/permissions'), api('GET', '/v1/trading/auto/intents')]);
    const active = permissions.find(p => p.status === 'active' && String(p.chain_id) === AUTO_CHAIN);
    $('perm-status').textContent = active ? `✓ Granted (${active.wallet_type}), until ${new Date(active.expires_at).toLocaleString()}.` : 'Not granted.';
    const symbol = addr => Object.entries(net().tokens).find(([, t]) => t.address.toLowerCase() === String(addr).toLowerCase())?.[0] || short(addr);
    $('auto-history').replaceChildren(...intents.map(i => el('tr', {},
      el('td', {}, new Date(i.created_at).toLocaleString()),
      el('td', {}, i.side === 'buy' ? `Buy $${i.amount_usd} of ${symbol(i.token)}` : `Sell ${symbol(i.token)}${i.reason ? ' — ' + i.reason : ''}`),
      el('td', {}, i.status + (i.error ? `: ${i.error}` : ''), i.result?.explorer ? el('a', { href: i.result.explorer, target: '_blank', rel: 'noopener' }, ' ↗') : ''))));
  }

  async function routerTx(data) {
    await switchChain(autoHex());
    const hash = await req('eth_sendTransaction', [{ from: state.address, to: router(), data }]);
    say('limits-msg', `Sent ${short(hash)}…`);
    await waitFor(hash);
    await loadLimits();
    return hash;
  }

  $('l-save').addEventListener('click', async () => {
    try {
      const trade = Number($('l-trade').value), day = Number($('l-day').value), days = Number($('l-days').value);
      if (!(trade > 0 && day >= trade && days >= 1 && days <= 30)) throw new Error('Per trade must be above 0, per day at least per trade, and 1 to 30 days.');
      if ((trade > DEFAULT_LIMITS.trade || day > DEFAULT_LIMITS.day) && Number($('l-confirm').value) !== day) {
        throw new Error(`Type ${day} in the box to confirm you understand that much can be traded in a day.`);
      }
      const iface = new ethers.Interface(ROUTER_ABI);
      const data = iface.encodeFunctionData('setLimits', [BigInt(Math.round(trade * 1e8)), BigInt(Math.round(day * 1e8)), 86400, Math.floor(Date.now() / 1000) + days * 86400 - 600]); // 10 minutes short: a clock ahead of the chain mustn't push it past 30 days
      await routerTx(data);
      say('limits-msg', 'Limits saved onchain from your wallet.', 'ok');
    } catch (err) { say('limits-msg', err.message, 'bad'); }
  });

  // "Stop all automatic trading": RektBull stops at once, then this wallet sends what stops the session key onchain
  // (permissions.stop): its own limits cleared, a MetaMask account's delegations ended for good (its nonce), and each
  // linked Safe's session ended. What only a Safe itself can send is listed for its owners.
  $('l-revoke').addEventListener('click', async () => {
    try {
      const plan = await api('POST', '/v1/trading/auto/stop', { chain_id: Number(AUTO_CHAIN) });
      // Every step on the network RektBull read, whatever the selector says by the time the wallet is asked.
      const hex = '0x' + Number(plan.chain_id).toString(16);
      const label = state.config?.automatic_trading?.networks?.[String(plan.chain_id)]?.label || `network ${plan.chain_id}`;
      say('limits-msg', `RektBull has stopped trading for you. Now confirm each step on ${label} in your wallet…`);
      for (const c of plan.calls) await sendTo(c.to, c.data, c.step, hex);
      await loadLimits();
      // What only a Safe or its other owners can send, shown whichever wallet type is selected.
      $('stop-calls').replaceChildren(...plan.safe_calls.map(c => el('li', {}, el('strong', {}, c.step), el('br', {}), 'Safe ', el('code', {}, c.safe), el('br', {}), 'to ', el('code', {}, c.to), el('br', {}), 'data ', el('code', { class: 'data' }, c.data))));
      const byOwner = plan.safe_calls.filter(c => c.by === 'owner');
      const others = (plan.other_chains || []).map(id => state.config?.automatic_trading?.networks?.[String(id)]?.label || `network ${id}`);
      const msg = [byOwner.length
        ? `Not finished on ${label}: a Safe you linked still has a live session. One of its current owners must send the step listed below from their own wallet; until then RektBull's key can still trade for it.`
        : plan.calls.length ? `Automatic trading stopped onchain on ${label}: RektBull's key can't trade for you there any more.` : `Automatic trading stopped on ${label}: nothing onchain was left to end.`];
      if (plan.safe_calls.some(c => c.by === 'safe')) msg.push('Your Safe still has limits on the router: submit the step listed below from the Safe itself to clear them too.');
      if (others.length) msg.push(`You also had automatic trading on ${others.join(', ')}: RektBull has stopped it there, but to end it onchain, choose that network above and press Stop there too.`);
      say('limits-msg', msg.join(' '), byOwner.length ? 'bad' : 'ok');
    } catch (err) { say('limits-msg', err.message, 'bad'); }
  });
})();
