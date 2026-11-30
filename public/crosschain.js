/* Cross-chain swaps (trade page): RektBull checks a Relay or LI.FI quote, and the user's own wallet sends it.
   What arrives goes only to the user's own wallet on the other chain. This page never sees a key. */
(function () {
  'use strict';
  const RB = window.RB;
  const { el, say, api, short, switchChain } = RB;
  const $ = id => document.getElementById(id);
  const state = RB.state;
  const OTHER = '__other__';
  let config = null;
  let quote = null;
  let quotedAt = 0;
  const QUOTE_FRESH_MS = 60 * 1000;

  RB.onSignedIn(load);
  document.addEventListener('DOMContentLoaded', () => {
    $('xc-from-chain').addEventListener('change', () => { showTokens('from'); reset(); });
    $('xc-to-chain').addEventListener('change', () => { showTokens('to'); reset(); });
    for (const side of ['from', 'to']) $(`xc-${side}-token`).addEventListener('change', () => { $(`xc-${side}-addr-wrap`).hidden = $(`xc-${side}-token`).value !== OTHER; reset(); });
    for (const id of ['xc-amount', 'xc-from-addr', 'xc-to-addr']) $(id).addEventListener('input', reset);
    $('xc-quote').addEventListener('click', getQuote);
    $('xc-go').addEventListener('click', go);
  });

  async function load() {
    if (!state.provider && !state.sol) return;
    config = await api('GET', '/v1/crosschain/config').catch(() => null);
    if (!config) return;
    $('xc-card').hidden = false;
    const opts = () => Object.entries(config.chains).map(([k, c]) => el('option', { value: k }, c.label));
    $('xc-from-chain').replaceChildren(...opts());
    $('xc-to-chain').replaceChildren(...opts());
    $('xc-from-chain').value = state.provider ? 'base' : 'solana';
    $('xc-to-chain').value = state.provider ? 'arbitrum' : 'base';
    showTokens('from'); showTokens('to');
    $('xc-fee-note').textContent = `RektBull's fee is ${config.fee_bps / 100}% of what you send, on top of Relay's or LI.FI's own, and it's shown in every quote before you sign.${config.providers.relay ? '' : ' (Relay isn\'t set up on this server yet, so quotes come from LI.FI, from EVM chains only.)'}`;
    await history();
  }

  function showTokens(side) {
    const c = config.chains[$(`xc-${side}-chain`).value];
    const keep = $(`xc-${side}-token`).value;
    $(`xc-${side}-token`).replaceChildren(...c.tokens.map(t => el('option', { value: t }, t)), el('option', { value: OTHER }, 'Another token…'));
    $(`xc-${side}-token`).value = c.tokens.includes(keep) ? keep : (side === 'from' && c.tokens.includes('USDC') ? 'USDC' : c.native);
    $(`xc-${side}-addr-wrap`).hidden = true;
  }

  function reset() { quote = null; $('xc-plan').hidden = true; $('xc-go').hidden = true; say('xc-msg', ''); }

  const tokenInput = side => ($(`xc-${side}-token`).value === OTHER ? $(`xc-${side}-addr`).value.trim() : $(`xc-${side}-token`).value);
  const input = () => ({ from_chain: $('xc-from-chain').value, to_chain: $('xc-to-chain').value, from_token: tokenInput('from'), to_token: tokenInput('to'), amount: $('xc-amount').value });
  const money = v => (v === null || v === undefined ? '' : `$${Number(v).toLocaleString('en-US', { maximumFractionDigits: v < 1 ? 3 : 2 })}`);
  const amountOf = (raw, decimals) => (decimals === null || decimals === undefined ? raw : window.ethers.formatUnits(BigInt(raw), decimals));
  const NAME = { relay: 'Relay', lifi: 'LI.FI' };
  // At most 6 significant digits, for reading (the exact amounts are in the quote).
  const nice = v => { if (v === null || v === undefined || v === '') return ''; const n = Number(v); return Number.isFinite(n) ? n.toLocaleString('en-US', { maximumSignificantDigits: 6 }) : String(v); };

  async function getQuote() {
    reset();
    const i = input();
    if (i.from_chain === i.to_chain) return say('xc-msg', 'Pick two different chains (for one chain, use the Trade card above).', 'bad');
    $('xc-quote').disabled = true;
    say('xc-msg', 'Asking Relay and LI.FI, and checking the quote…');
    try {
      quote = await api('POST', '/v1/crosschain/quotes', i);
      quotedAt = Date.now();
      showPlan(quote);
      say('xc-msg', '');
      $('xc-go').hidden = false;
    } catch (err) {
      say('xc-msg', err.message, 'bad');
    } finally { $('xc-quote').disabled = false; }
  }

  function showPlan(q) {
    const c = config.chains;
    const rb = q.fees.rektbull;
    const lines = [
      el('p', {}, el('strong', {}, `Through ${NAME[q.provider]}`), ` · ${q.why}`),
      el('p', {}, `You send ${$('xc-amount').value} ${q.from_symbol || 'tokens'} on ${c[q.from_chain].label}${q.amount_in_usd ? ` (${money(q.amount_in_usd)})` : ''}.`),
      el('p', {}, `You receive about ${nice(q.expected_out_formatted ?? q.expected_out)} ${q.to_symbol || ''} on ${c[q.to_chain].label}${q.out_usd ? ` (${money(q.out_usd)})` : ''}, at least ${nice(q.min_out_formatted ?? q.min_out)}, at your own wallet ${short(q.recipient)}${q.time_seconds ? `, in about ${q.time_seconds < 90 ? `${Math.max(1, Math.round(q.time_seconds))} seconds` : `${Math.round(q.time_seconds / 60)} minutes`}` : ''}.`),
      el('p', { class: 'small' }, `Fees: RektBull ${rb.bps / 100}% (${rb.usd !== null && rb.usd !== undefined ? money(rb.usd) : `${rb.amount} of ${rb.symbol || 'the token'}'s smallest units`}) · ${NAME[q.provider]} ${money(q.fees.provider.usd)} (${q.fees.provider.detail}). ${rb.how}`),
      el('ul', { class: 'small' }, ...(q.checks || []).map(ch => el('li', {}, `✓ ${ch.detail} `, el('span', { class: 'muted' }, `(${ch.source})`)))),
    ];
    if (q.other) {
      lines.push(el('p', { class: 'small muted' }, q.other.why
        ? `${NAME[q.other.provider]}: ${q.other.why}.`
        : `${NAME[q.other.provider]} quoted ${nice(amountOf(q.other.expected_out, q.out_decimals))} ${q.to_symbol || ''}${q.other.out_usd ? ` (${money(q.other.out_usd)})` : ''}.`));
    }
    $('xc-plan').replaceChildren(...lines);
    $('xc-plan').hidden = false;
  }

  async function go() {
    if (!quote) return;
    if (Date.now() - quotedAt > QUOTE_FRESH_MS) { say('xc-msg', 'That quote is over a minute old: getting a fresh one. Look at it, then click again.'); return getQuote(); }
    const q = quote;
    const evm = config.chains[q.from_chain].evm;
    if (evm && (!state.provider || String(state.address).toLowerCase() !== q.sender)) return say('xc-msg', `Connect your wallet ${short(q.sender)} first (above).`, 'bad');
    if (!evm && (!state.sol || state.sol.address !== q.sender)) return say('xc-msg', `Connect your Solana wallet ${short(q.sender)} first (above).`, 'bad');
    $('xc-go').disabled = true;
    try {
      let hash;
      say('xc-msg', 'Confirm in your wallet…');
      if (evm) {
        await switchChain(q.calls.chain_id);
        const hashes = await RB.sendCalls(q.calls, m => say('xc-msg', m));
        hash = hashes[hashes.length - 1];
      } else {
        const send = state.sol.wallet.features['solana:signAndSendTransaction'];
        if (!send) throw new Error('This wallet can\'t send Solana transactions from a web page. Try Phantom, Solflare or MetaMask.');
        const transaction = Uint8Array.from(atob(q.calls.transaction), ch => ch.charCodeAt(0));
        const [out] = await send.signAndSendTransaction({ account: state.sol.account, chain: RB.SOL_CHAIN, transaction, options: { preflightCommitment: 'confirmed' } });
        hash = RB.base58(out.signature);
      }
      await api('POST', `/v1/crosschain/swaps/${q.id}/submitted`, { tx_hash: hash });
      quote = null; $('xc-go').hidden = true;
      say('xc-msg', `Sent: ${short(hash)}. ${NAME[q.provider]} delivers it on ${config.chains[q.to_chain].label}; this page follows it.`, 'ok');
      follow(q.id);
    } catch (err) {
      say('xc-msg', err.message || String(err), 'bad');
    } finally { $('xc-go').disabled = false; }
  }

  async function follow(id) {
    for (let n = 0; n < 120; n++) {
      await RB.sleep(5000);
      const s = await api('GET', `/v1/crosschain/swaps/${id}`).catch(() => null);
      if (!s) continue;
      await history();
      if (s.status === 'success') return say('xc-msg', `Arrived on ${config.chains[s.to_chain].label}.`, 'ok');
      if (s.status === 'refunded') return say('xc-msg', `It was refunded to your wallet: ${s.status_detail || ''}`, 'bad');
      if (s.status === 'failed') return say('xc-msg', `It failed: ${s.status_detail || ''}`, 'bad');
    }
  }

  const STATUS = { quoted: 'quoted, not sent', submitted: 'on its way', success: 'arrived', refunded: 'refunded', failed: 'failed', expired: 'quote expired' };
  async function history() {
    const r = await api('GET', '/v1/crosschain/swaps').catch(() => null);
    const rows = (r?.swaps || []).filter(s => s.status !== 'quoted' && s.status !== 'expired').slice(0, 10);
    if (!rows.length) return $('xc-history').replaceChildren();
    $('xc-history').replaceChildren(el('h3', {}, 'Your cross-chain swaps'), el('ul', { class: 'small' }, ...rows.map(s => el('li', {},
      `${config.chains[s.from_chain]?.label} → ${config.chains[s.to_chain]?.label}: ${s.from_symbol || ''} → ${nice(s.expected_out_formatted)} ${s.to_symbol || ''} via ${NAME[s.provider]}, ${STATUS[s.status] || s.status}`,
      s.tx_url ? el('span', {}, ' · ', el('a', { href: s.tx_url, target: '_blank', rel: 'noopener' }, 'sent')) : '',
      s.dest_tx_url ? el('span', {}, ' · ', el('a', { href: s.dest_tx_url, target: '_blank', rel: 'noopener' }, 'arrived')) : '',
    ))));
  }
})();
