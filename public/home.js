/* Home: one box. A token or contract is sent to the desk that checks it; a
 * wallet, to its portfolio and the money it may be owed. */
(function () {
  'use strict';
  const { el, say, api, state, catalog } = window.RB;
  const $ = id => document.getElementById(id);
  const CHAIN_NAMES = { ethereum: 'Ethereum', base: 'Base', arbitrum: 'Arbitrum', optimism: 'Optimism', polygon: 'Polygon', bsc: 'BNB Chain', solana: 'Solana' };
  const nameOf = c => CHAIN_NAMES[c] || c;

  /* ── fees, from the catalog and the trade desk's settings ── */
  const pct = bps => `${bps / 100}%`;
  const set = (id, text) => { const e = $(id); if (e && text) e.textContent = text; };
  catalog.ready.then(() => {
    const claim = catalog.products.airdrop_claim;
    if (claim) {
      set('p-find', `Free to check; ${pct(claim.fee_bps)} of what you claim`);
      $('pr-claim').replaceChildren(pct(claim.fee_bps), ' ', el('small', {}, 'of a claim'));
    }
  });
  api('GET', '/v1/trading/config').then(c => {
    set('p-trade', `${c.fee_pct}% per trade, capped onchain at 1%`);
    set('pr-trade', `${c.fee_pct}% of each trade, set in the Trade Router, which can't charge more than 1%`);
    $('b-trade').hidden = !!c.enabled;
  }).catch(() => {});

  /* ── the box ── */
  const mine = $('ask-mine');
  const showMine = () => { mine.hidden = !state.address; };
  window.RB.onSignedIn(showMine);
  setTimeout(showMine, 500);
  mine.addEventListener('click', () => { $('ask').value = state.address; ask(); });
  $('ask-form').addEventListener('submit', e => { e.preventDefault(); ask(); });

  let busy = false;
  async function ask() {
    const query = $('ask').value.trim();
    if (busy) return;
    if (!query) return say('ask-msg', 'Paste an address first.', 'bad');
    busy = true; $('ask-go').disabled = true;
    $('ask-result').hidden = true; $('results').hidden = true;
    say('ask-msg', 'Looking it up on every chain…');
    try {
      const r = await api('POST', '/v1/lookup', { query });
      say('ask-msg', '');
      renderLookup(r);
    } catch (err) {
      say('ask-msg', err.message, 'bad');
    } finally { busy = false; $('ask-go').disabled = false; }
  }

  function chainLine(c) {
    const what = {
      token: () => `a token${c.symbol ? `: ${c.name ? `${c.name} (${c.symbol})` : c.symbol}` : ''}`,
      nft: () => `an NFT collection (${c.standard})${c.name ? `: ${c.name}` : ''}`,
      governor: () => `a DAO governor${c.name ? `: ${c.name}` : ''}`,
      safe: () => c.note,
      wallet: () => c.note || 'a wallet',
      contract: () => (c.name ? `a contract, verified as ${c.name}` : `a contract (${c.name_not_read || 'name unknown'})`),
      account: () => 'an account, not a token mint',
      none: () => 'nothing at this address yet',
    }[c.kind];
    return el('li', {}, el('strong', {}, nameOf(c.chain) + ': '), what ? what() : c.kind);
  }

  function renderLookup(r) {
    const box = $('ask-result');
    const nodes = [el('p', { class: 'lookup-summary' }, el('strong', {}, r.summary))];
    if (r.chains?.length) nodes.push(el('ul', { class: 'plain small' }, r.chains.map(chainLine)));
    if (r.note && !r.not_read?.length) nodes.push(el('p', { class: 'small muted' }, r.note));
    const links = (r.next || []).filter(n => n.href);
    if (links.length) nodes.push(el('div', { class: 'next' }, links.map(n => el('a', { class: 'go', href: n.href }, el('span', { class: 'tag-desk' }, n.desk), n.label))));
    if (r.not_read?.length) nodes.push(el('p', { class: 'small muted' }, 'Not read: ', r.not_read.map(n => `${nameOf(n.chain)} (${n.reason})`).join('; ')));
    nodes.push(el('p', { class: 'source' }, 'Source: ', r.source));
    box.replaceChildren(...nodes);
    box.hidden = false;
    $('results').hidden = false;
    $('results').scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' });
  }

  /* A link to …/?q=0x… (or ?wallet=) runs the box. */
  const q = new URLSearchParams(location.search);
  const fromLink = q.get('q') || q.get('wallet');
  if (fromLink) { $('ask').value = fromLink; ask(); }
})();
