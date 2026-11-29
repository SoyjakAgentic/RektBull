/* Launches page: the wallets you follow (the Wallet Tracker) and their latest
 * trades. The worker reads the chains and sends the alerts; this card lists
 * what it saw, refreshed every 10 seconds while it's on screen. */
(function () {
  'use strict';
  const { el, say, api, short } = window.RB;
  const $ = id => document.getElementById(id);
  const ago = t => {
    const s = Math.round((Date.now() - new Date(t)) / 1000);
    return s < 60 ? `${Math.max(s, 0)} s ago` : s < 3600 ? `${Math.round(s / 60)} min ago` : s < 86400 ? `${Math.round(s / 3600)} h ago` : new Date(t).toLocaleDateString();
  };
  const num = n => (n === null || n === undefined ? '?' : n >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : n >= 1000 ? Math.round(n).toLocaleString('en-US') : String(Number(Number(n).toPrecision(4))));
  const money = n => (n === null || n === undefined ? '' : ` (about $${n >= 1000 ? Math.round(n).toLocaleString('en-US') : Number(n).toFixed(2)})`);
  const known = new Set();
  let first = true;
  let walletsSeen = null; // a wallet just followed brings its earlier trades: those aren't marked new

  function off(text) {
    $('f-on').hidden = true;
    $('f-off').hidden = false;
    $('f-status').textContent = '';
    $('f-off').replaceChildren(el('p', {}, text));
  }

  function tradeItem(t) {
    const key = `${t.tx}:${t.wallet}:${t.token}:${t.side}`;
    const fresh = !first && !known.has(key);
    known.add(key);
    const who = t.label || short(t.wallet);
    const paid = !t.other ? '' : t.other.amount === null || t.other.amount === undefined ? ` for ${t.other.symbol || 'ETH'}` : ` for ${num(t.other.amount)} ${t.other.symbol || short(t.other.token)}`;
    return el('li', { class: fresh ? 'live-item fresh' : 'live-item' },
      el('div', { class: 'live-top' },
        el('span', {}, el('strong', {}, who), ` ${t.side === 'buy' ? 'bought' : 'sold'} ${num(t.amount)} `, el('strong', {}, t.symbol || short(t.token)), `${paid}${money(t.usd)}`),
        el('span', { class: 'small muted' }, `${t.chain_name} · ${ago(t.at)}`)),
      el('div', { class: 'live-act' },
        el('a', { class: 'btn', href: t.page }, 'Token page'),
        t.side === 'buy' ? el('a', { class: 'btn primary', href: t.buy }, 'Check and buy') : null,
        t.tx_url ? el('a', { class: 'small', href: t.tx_url, rel: 'noopener', target: '_blank' }, 'Transaction') : null));
  }

  async function load() {
    if (!window.RB.signedIn()) return off('Sign in to follow wallets.');
    try {
      const r = await api('GET', '/v1/wallet-tracker');
      $('f-off').hidden = true;
      $('f-on').hidden = false;
      const key = r.wallets.map(w => w.address).sort().join(',');
      if (key !== walletsSeen) { first = true; walletsSeen = key; }
      $('f-status').textContent = `${r.wallets.length} of ${r.limit} wallets${r.alerts_on ? '' : ' · alerts are off on the AI agents page'}`;
      $('f-wallets').replaceChildren(...r.wallets.map(w => el('div', { class: 'watched' },
        el('div', {}, el('strong', { title: w.address }, w.label ? `${w.label} (${short(w.address)})` : short(w.address)),
          el('div', { class: 'small muted' }, `Following since ${new Date(w.created_at).toLocaleDateString()}`),
          el('div', { class: 'small' }, w.copy
            ? `Copy button on its buys: $${w.copy.usd}, stop-loss down ${w.copy.stop_pct}%${w.copy.take_pct ? `, take-profit up ${w.copy.take_pct}%` : ''}${w.copy.sell_with ? ', and sells when it sells' : ''}.`
            : 'No copy button on its buys.'),
          el('div', { class: 'small' }, w.auto_copy
            ? `Copied automatically with your copy budget${/^0x/i.test(w.address) ? ' on BNB Chain or Base (the Budgets card)' : ' (the Graduation sniper card)'}: each buy that passes RektBull's checks, and sold when it sells.`
            : 'Not copied automatically.')),
        el('div', { class: 'row' },
          el('button', { class: 'link', type: 'button', onclick: () => copySettings(w, r.copy_limits || { min_usd: 5, max_usd: 10000 }) }, w.copy ? 'Copy settings' : 'Add a copy button'),
          el('button', { class: 'link', type: 'button', onclick: () => autoCopy(w) }, w.auto_copy ? 'Stop copying automatically' : 'Copy automatically'),
          el('button', { class: 'link', type: 'button', onclick: () => unfollow(w) }, 'Stop following')))));
      $('f-trades').replaceChildren(...(r.trades.length ? r.trades.map(tradeItem)
        : [el('li', { class: 'small muted' }, r.wallets.length ? 'No trades since you followed them. New ones show here, and in your alerts, within seconds.' : 'Follow a wallet to see its trades here.')]));
      first = false;
      $('f-src').textContent = `Source: ${r.source}. ${r.note}`;
    } catch (err) { if (err.status !== 401) say('f-msg', err.message, 'bad'); }
  }

  /** Copying a followed Solana wallet's buys automatically, with the copy budget (placed on the Graduation sniper card). */
  async function autoCopy(w) {
    try {
      if (!w.auto_copy && !confirm(`Copy ${w.label || short(w.address)}'s buys automatically? Each buy that passes RektBull's checks is bought with your copy budget, within its limits (open one on the Launches page: "Copying wallets I follow"${/^0x/i.test(w.address) ? ', on BNB Chain or Base' : ''}), and sold by its exits or when this wallet sells. The most you can lose is that budget.`)) return;
      await api('PUT', `/v1/wallet-tracker/wallets/${w.id}/auto-copy`, { on: !w.auto_copy });
      say('f-msg', w.auto_copy ? 'Stopped: its buys are no longer copied automatically. Coins already bought keep their exits.' : 'On: its buys that pass the checks are copied with your copy budget.', 'ok');
      load();
    } catch (err) { say('f-msg', err.message, 'bad'); }
  }

  /**
   * A copy button on a wallet's buy alerts: the buy prefilled with this amount and these exits, for your own wallet
   * to sign. RektBull never buys from an alert. The stop-loss can also sell when the wallet sells.
   */
  async function copySettings(w, limits) {
    const c = w.copy || { usd: 25, stop_pct: 30, take_pct: null, sell_with: true };
    const usd = prompt(`Copy button on ${w.label || short(w.address)}'s buys: how many dollars a copy? ($${limits.min_usd} to $${limits.max_usd.toLocaleString('en-US')}; leave empty to remove the button)`, String(c.usd));
    if (usd === null) return;
    try {
      if (!usd.trim()) {
        await api('PUT', `/v1/wallet-tracker/wallets/${w.id}/copy`, { usd: null });
        say('f-msg', 'Copy button removed.', 'ok');
        return await load();
      }
      const stop = prompt('Every copy carries a stop-loss. At down what percent?', String(c.stop_pct));
      if (stop === null) return;
      const take = prompt('A take-profit at up what percent? (leave empty for none)', c.take_pct ? String(c.take_pct) : '');
      if (take === null) return;
      const sellWith = confirm('Should the stop-loss also sell when this wallet sells the coin? It sells at the market, never below the stop-loss\'s floor, while you follow the wallet.');
      await api('PUT', `/v1/wallet-tracker/wallets/${w.id}/copy`, { usd: Number(usd), stop_pct: Number(stop), take_pct: take.trim() ? Number(take) : null, sell_with: sellWith });
      say('f-msg', 'Saved. Its next buy alert carries a copy button: the buy is prefilled, and your wallet signs it.', 'ok');
      await load();
    } catch (err) { say('f-msg', err.message, 'bad'); }
  }

  async function unfollow(w) {
    if (!confirm(`Stop following ${w.label || w.address}?`)) return;
    try { await api('DELETE', `/v1/wallet-tracker/wallets/${w.id}`); say('f-msg', 'Stopped following it.', 'ok'); await load(); } catch (err) { say('f-msg', err.message, 'bad'); }
  }

  $('f-form').addEventListener('submit', async e => {
    e.preventDefault();
    try {
      await api('POST', '/v1/wallet-tracker/wallets', { address: $('f-address').value.trim(), label: $('f-label').value.trim() || undefined });
      $('f-address').value = '';
      $('f-label').value = '';
      say('f-msg', 'Following. Its next buy or sell shows here and in your alerts within seconds.', 'ok');
      await load();
    } catch (err) {
      say('f-msg', err.message, 'bad');
      if (err.status === 402) $('f-msg').append(' ', el('a', { href: '/safety#pro-card' }, 'See Safety Pro'));
    }
  });

  // Refreshed every 10 seconds while the card is on screen and the tab is visible.
  let inView = false;
  new IntersectionObserver(es => { inView = es.some(x => x.isIntersecting); }).observe($('follow-card'));
  setInterval(() => { if (inView && !document.hidden && window.RB.signedIn()) load(); }, 10000);

  window.RB.onSignedIn(load);
  document.addEventListener('rb:account-changed', load);
})();
