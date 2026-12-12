/* Launches page: wallets ranked on pump.fun (Solana), four.meme (BNB Chain) or the busiest DEX pools on Base, BNB Chain and
 * Solana (services/walletRankings.js, services/dexRankings.js), or all of them in dollars (with Polymarket and GMX): over 24 hours, 7,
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
  const VENUES = { solana: 'pump.fun', bsc: 'four.meme', dex_base: 'Base\'s busiest DEX pools', dex_bsc: 'BNB Chain\'s busiest DEX pools', dex_solana: 'Solana\'s busiest DEX pools' };
  const solTxt = n => (unit === 'USD'
    ? `${n < 0 ? '\u2212' : ''}$${Math.abs(n).toLocaleString('en-US', { maximumFractionDigits: Math.abs(n) < 10 ? 2 : 0 })}`
    : `${n.toLocaleString('en-US', { maximumFractionDigits: Math.abs(n) < 10 ? 2 : 0 })} ${unit}`);
  const signed = n => `${n > 0 ? '+' : ''}${n}%`;
  const hold = s => (s === null ? '?' : s < 3600 ? `${Math.round(s / 60)} min` : s < 86400 ? `${Math.round(s / 360) / 10} h` : `${Math.round(s / 8640) / 10} days`);
  const BADGES = {
    consistent: ['Consistent', 'ok', 'On the 7-, 30- and 90-day boards at once.'],
    one_big_win: ['One big win', '', 'One coin made over half of its profit.'],
  };

  function follow(w, on = chain) {
    $('f-address').value = w.wallet;
    const SHORT = { dex_base: 'Base DEX', dex_bsc: 'BNB Chain DEX', dex_solana: 'Solana DEX' };
    $('f-label').value = `Top #${w.rank} on ${SHORT[on] || VENUES[on] || on} (${windowName})`;
    $('follow-card').scrollIntoView({ behavior: 'smooth' });
    if (window.RB.signedIn() && !$('f-on').hidden) $('f-form').requestSubmit();
  }

  const money = (native, usd, ret) => [
    native === null ? '?' : solTxt(native),
    el('div', { class: 'small muted' }, [usd !== null && usd !== undefined && unit !== 'USD' ? `about $${usd.toLocaleString('en-US')}` : '', ret !== null && ret !== undefined ? signed(ret) : ''].filter(Boolean).join(', ')),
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

  // All venues (services/allVenues.js): every board in dollars, by the wallet's own profit.
  const TAGS = { dex_base: 'Base DEX', dex_bsc: 'BNB Chain DEX', dex_solana: 'Solana DEX' };
  const VENUE_CHAINS = { 'pump.fun': 'Solana', 'four.meme': 'BNB Chain', Polymarket: 'Polygon', GMX: 'Arbitrum (perps)' };
  const dollars = v => (v === null || v === undefined ? '?' : `${v < 0 ? '\u2212' : ''}$${Math.abs(v).toLocaleString('en-US')}`);
  function allRow(w) {
    const name = w.name || short(w.address);
    return el('tr', {},
      el('td', {}, String(w.rank)),
      el('td', { class: 'nowrap' }, el('span', { class: 'tag', style: 'margin-left:0;margin-right:6px', title: TAGS[w.board] ? w.venue : VENUE_CHAINS[w.venue] || '' }, TAGS[w.board] || w.venue), el('a', { href: w.link, target: '_blank', rel: 'noopener' }, name),
        w.badges.length ? el('div', {}, ...w.badges.map(b => el('span', { class: `tag ${BADGES[b]?.[1] || ''}`.trim(), style: 'margin-left:0;margin-right:6px', title: BADGES[b]?.[2] || '' }, BADGES[b]?.[0] || b))) : null),
      el('td', { class: 'num' }, w.copy_usd === null ? 'not worked out' : dollars(w.copy_usd), w.copy_return_pct !== null ? el('div', { class: 'small muted' }, signed(w.copy_return_pct)) : null),
      el('td', { class: 'num' }, dollars(w.profit_usd), w.return_pct !== null ? el('div', { class: 'small muted' }, signed(w.return_pct)) : null),
      el('td', { class: 'num' }, `${w.count} ${w.count_of} (${w.win_rate_pct}% won)`),
      el('td', { class: 'num' }, w.no_losses ? 'no losses' : w.profit_factor === null ? '\u2014' : String(w.profit_factor)),
      el('td', { class: 'num' }, w.avg_hold_s === null ? '\u2014' : hold(w.avg_hold_s)),
      el('td', { class: 'num' }, w.best_usd === null ? '\u2014' : dollars(w.best_usd), w.best_share_pct !== null ? el('div', { class: 'small muted' }, `${w.best_share_pct}% of the total`) : null),
      el('td', { class: 'small nowrap' }, w.last_active ? String(w.last_active).slice(0, 10) : ''),
      el('td', {}, w.action === 'look'
        ? el('a', { class: 'btn', href: `/predictions?copy=${w.address}#copy-card` }, 'Look')
        : w.action === 'gmx'
        ? el('a', { class: 'btn', href: `/gmx?trader=${w.address}#copy-card` }, 'Follow on GMX')
        : el('button', { class: 'btn', onclick: () => follow({ wallet: w.address, rank: w.venue_rank }, w.board) }, 'Follow')));
  }

  // Each load is numbered: an answer that comes back after a later click is dropped, never drawn over the newer one.
  let loadSeq = 0;

  async function loadAll(seq) {
    $('top-title').textContent = 'Top wallets on every venue';
    $('top-count-h').textContent = 'Coins or markets (won)'; $('top-best-h').textContent = 'Best coin or market';
    $('top-sorts').hidden = true;
    let r;
    try { r = await api('GET', `/v1/wallet-tracker/top?window=${windowName}&chain=all`); } catch (err) {
      if (seq !== loadSeq) return;
      $('top-list').replaceChildren(el('tr', {}, el('td', { colspan: 10, class: 'muted' }, err.message)));
      return;
    }
    if (seq !== loadSeq) return; // clicked again meanwhile
    $('top-rules').replaceChildren(...r.rules.map(t => el('li', {}, t)));
    const out = r.venues.filter(v => v.left_out);
    $('top-note').hidden = false;
    $('top-note').textContent = `Every venue's board in US dollars, by the wallet's own profit.${out.length ? ` Left out for now: ${out.map(v => `${v.venue} (${v.left_out})`).join('; ')}.` : ''}`;
    $('top-src').textContent = `Source: ${r.source}.`;
    $('top-list').replaceChildren(...(r.wallets.length ? r.wallets.map(allRow)
      : [el('tr', {}, el('td', { colspan: 10, class: 'muted' }, `No wallet on any venue meets its rules for the last ${WINDOW_NAMES[r.window]} yet.`))]));
  }

  async function load() {
    const seq = ++loadSeq;
    for (const b of document.querySelectorAll('#top-card [data-window]')) b.setAttribute('aria-pressed', String(b.dataset.window === windowName));
    for (const b of document.querySelectorAll('#top-card [data-chain]')) b.setAttribute('aria-pressed', String(b.dataset.chain === chain));
    for (const b of document.querySelectorAll('#top-card [data-sort]')) b.setAttribute('aria-pressed', String(b.dataset.sort === sort));
    if (chain === 'all') return loadAll(seq);
    $('top-sorts').hidden = false;
    $('top-count-h').textContent = 'Coins (won)'; $('top-best-h').textContent = 'Best coin';
    $('top-title').textContent = `Top wallets on ${VENUES[chain]}`;
    $('top-note').hidden = windowName !== '24h';
    $('top-note').textContent = 'Hot right now: the last 24 hours are the noisiest window. A wallet marked "Consistent" has held up over 7, 30 and 90 days.';
    let r;
    try { r = await api('GET', `/v1/wallet-tracker/top?window=${windowName}&chain=${chain}&sort=${sort}`); } catch (err) {
      if (seq !== loadSeq) return;
      $('top-list').replaceChildren(el('tr', {}, el('td', { colspan: 10, class: 'muted' }, err.message)));
      return;
    }
    if (seq !== loadSeq) return; // clicked again meanwhile
    unit = r.unit || 'SOL';
    $('top-rules').replaceChildren(...r.rules.map(t => el('li', {}, t)));
    $('top-src').textContent = `Source: ${r.source}.${r.counted_since ? ` Counted since ${String(r.counted_since).slice(0, 10)}.` : ''}`;
    $('top-list').replaceChildren(...(r.wallets.length ? r.wallets.map(row)
      : [el('tr', {}, el('td', { colspan: 10, class: 'muted' }, r.stream
        ? `No wallet meets the rules for the last ${WINDOW_NAMES[r.window]} yet. The ranking fills in as RektBull reads the trades on ${r.venue || 'pump.fun'}.`
        : chain.startsWith('dex_')
          ? 'RektBull\'s reading of the busiest DEX pools is switched off.'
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
