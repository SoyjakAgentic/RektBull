/* RektBull Points: the balance and where it came from. */
(function () {
  'use strict';
  const RB = window.RB;
  const { el, say, api } = RB;
  const $ = id => document.getElementById(id);
  const num = (v, d = 2) => Number(v).toLocaleString('en-US', { maximumFractionDigits: d });
  const usd = v => `$${Number(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

  async function load() {
    const info = await api('GET', '/v1/points/info');
    $('token-note').textContent = info.token_note;
    $('how').textContent = `${info.rebate_pct}% of the trading fees you pay RektBull comes back to you as RektBull Points, at $${info.point_usd} a point: swaps you sign or automate, Hyperliquid perps, Polymarket trading fees and the Polymarket profit share. At most ${num(info.cap, 0)} points will ever be issued as rewards (${Math.round(info.cap / info.total_supply * 100)}% of the ${num(info.total_supply, 0)} total supply).`;
    if (!RB.signedIn()) return;
    const p = await api('GET', '/v1/points');
    $('how').textContent = p.how; // a referred user's own rate, with their cash back
    $('balance').replaceChildren(
      el('div', { class: 'tile' }, el('span', { class: 'small muted' }, 'Balance'), el('h3', {}, `${num(p.balance)} points`)),
      el('div', { class: 'tile' }, el('span', { class: 'small muted' }, 'Worth, at the point\'s value'), el('h3', {}, usd(p.value_usd))));
    $('supply').textContent = `${num(p.supply.issued, 0)} of ${num(p.supply.cap, 0)} reward points issued so far (of a ${num(p.supply.total_supply, 0)} total supply); ${num(p.supply.remaining, 0)} remain. When they run out, rebates stop.`;
    $('history-card').hidden = false;
    $('history').replaceChildren(...(p.history.length ? p.history.map(h => el('tr', {},
      el('td', {}, new Date(h.at).toLocaleString()),
      el('td', {}, h.source, h.note ? el('div', { class: 'sub' }, h.note) : ''),
      el('td', { class: 'num' }, h.fee_usd === null ? '' : usd(h.fee_usd)),
      el('td', { class: `num ${h.points > 0 ? 'up' : 'down'}` }, `${h.points > 0 ? '+' : ''}${num(h.points, 4)}`))) : [el('tr', {}, el('td', { colspan: 4, class: 'muted' }, 'No points yet: trade through RektBull to earn them.'))]));
  }

  RB.onSignedIn(() => load().catch(err => say('points-msg', err.message, 'bad')));
  load().catch(err => say('points-msg', `Points couldn't be read: ${err.message}`, 'bad'));
})();
