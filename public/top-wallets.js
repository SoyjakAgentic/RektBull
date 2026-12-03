/* Launches page: wallets ranked on pump.fun (Solana) or four.meme (BNB Chain), services/walletRankings.js: over 24 hours, 7,
 * 30 or 90 days, by what a copier would have made or by the wallet's own profit. "Follow" hands the wallet to the Wallet
 * Tracker card below, which follows it for the signed-in account. */
(function () {
  'use strict';
  const { el, api, short } = window.RB;
  const $ = id => document.getElementById(id);
  const WINDOW_NAMES = { '24h': '24 hours', '7d': '7 days', '30d': '30 days', '90d': '90 days' };
  let windowName = '7d';
  let chain = 'solana';
  let sort = 'copy';
  let unit = 'SOL';
  const solTxt = n => `${n.toLocaleString('en-US', { maximumFractionDigits: Math.abs(n) < 10 ? 2 : 0 })} ${unit}`;
  const signed = n => `${n > 0 ? '+' : ''}${n}%`;
  const hold = s => (s === null ? '?' : s < 3600 ? `${Math.round(s / 60)} min` : s < 86400 ? `${Math.round(s / 360) / 10} h` : `${Math.round(s / 8640) / 10} days`);
  const BADGES = {
    consistent: ['Consistent', 'ok', 'On the 7-, 30- and 90-day boards at once.'],
    one_big_win: ['One big win', '', 'One coin made over half of its profit.'],
  };

  function follow(w) {
    $('f-address').value = w.wallet;
    $('f-label').value = `Top #${w.rank} on ${chain === 'bsc' ? 'four.meme' : 'pump.fun'} (${windowName})`;
    $('follow-card').scrollIntoView({ behavior: 'smooth' });
    if (window.RB.signedIn() && !$('f-on').hidden) $('f-form').requestSubmit();
  }

  const money = (native, usd, ret) => [
    native === null ? '?' : solTxt(native),
    el('div', { class: 'small muted' }, [usd !== null && usd !== undefined ? `about $${usd.toLocaleString('en-US')}` : '', ret !== null && ret !== undefined ? signed(ret) : ''].filter(Boolean).join(', ')),
  ];

  function row(w) {
    return el('tr', {},
      el('td', {}, String(w.rank)),
      el('td', { class: 'nowrap' }, el('a', { href: w.explorer, target: '_blank', rel: 'noopener' }, short(w.wallet)),
        w.badges.length ? el('div', {}, ...w.badges.map(b => el('span', { class: `tag ${BADGES[b]?.[1] || ''}`.trim(), style: 'margin-left:0;margin-right:6px', title: BADGES[b]?.[2] || '' }, BADGES[b]?.[0] || b))) : null),
      el('td', { class: 'num' }, ...(w.copy_native === null ? ['not worked out', el('div', { class: 'small muted' }, 'no copier prices yet')] : money(w.copy_native, w.copy_usd, w.copy_return_pct))),
      el('td', { class: 'num' }, ...money(w.realised_native, w.realised_usd, w.return_pct)),
      el('td', { class: 'num' }, `${w.coins} (${w.win_rate_pct}%)`, w.marked ? el('div', { class: 'small muted' }, `${w.marked} marked`) : null),
      el('td', { class: 'num' }, w.no_losses ? 'no losses' : String(w.profit_factor)),
      el('td', { class: 'num' }, hold(w.avg_hold_s)),
      el('td', { class: 'num' }, solTxt(w.best_coin_native), w.best_share_pct !== null ? el('div', { class: 'small muted' }, `${w.best_share_pct}% of the total`) : null),
      el('td', { class: 'small nowrap' }, w.last_active ? String(w.last_active).slice(0, 10) : ''),
      el('td', {}, el('button', { class: 'btn', onclick: () => follow(w) }, 'Follow')));
  }

  async function load() {
    for (const b of document.querySelectorAll('#top-card [data-window]')) b.setAttribute('aria-pressed', String(b.dataset.window === windowName));
    for (const b of document.querySelectorAll('#top-card [data-chain]')) b.setAttribute('aria-pressed', String(b.dataset.chain === chain));
    for (const b of document.querySelectorAll('#top-card [data-sort]')) b.setAttribute('aria-pressed', String(b.dataset.sort === sort));
    $('top-title').textContent = `Top wallets on ${chain === 'bsc' ? 'four.meme' : 'pump.fun'}`;
    $('top-note').hidden = windowName !== '24h';
    $('top-note').textContent = 'Hot right now: the last 24 hours are the noisiest window. A wallet marked "Consistent" has held up over 7, 30 and 90 days.';
    let r;
    try { r = await api('GET', `/v1/wallet-tracker/top?window=${windowName}&chain=${chain}&sort=${sort}`); } catch (err) {
      $('top-list').replaceChildren(el('tr', {}, el('td', { colspan: 10, class: 'muted' }, err.message)));
      return;
    }
    unit = r.unit || 'SOL';
    $('top-rules').replaceChildren(...r.rules.map(t => el('li', {}, t)));
    $('top-src').textContent = `Source: ${r.source}.${r.counted_since ? ` Counted since ${String(r.counted_since).slice(0, 10)}.` : ''}`;
    $('top-list').replaceChildren(...(r.wallets.length ? r.wallets.map(row)
      : [el('tr', {}, el('td', { colspan: 10, class: 'muted' }, r.stream
        ? `No wallet meets the rules for the last ${WINDOW_NAMES[r.window]} yet. The ranking fills in as RektBull reads ${r.venue || 'pump.fun'}'s trades.`
        : chain === 'bsc'
          ? 'The ranking starts once RektBull\'s BNB Chain stream is switched on: it is counted from four.meme\'s trades as they happen.'
          : 'The ranking starts once RektBull\'s Solana stream is switched on: it is counted from every trade on pump.fun as it happens.'))]));
  }

  document.addEventListener('DOMContentLoaded', () => {
    for (const b of document.querySelectorAll('#top-card [data-window]')) b.addEventListener('click', () => { windowName = b.dataset.window; load(); });
    for (const b of document.querySelectorAll('#top-card [data-chain]')) b.addEventListener('click', () => { chain = b.dataset.chain; load(); });
    for (const b of document.querySelectorAll('#top-card [data-sort]')) b.addEventListener('click', () => { sort = b.dataset.sort; load(); });
    load();
  });
})();
