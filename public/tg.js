/* RektBull inside Telegram (the Mini App, src/telegram/webapp.js): signed in by Telegram's own launch data, with a
 * token that works only on the Mini App's routes. Hyperliquid positions, opening (with "Trade from Telegram" on,
 * confirmed) and closing; the latest alerts, a followed wallet's buy opening in the user's own wallet app. */
(function () {
  'use strict';
  const W = window.Telegram && window.Telegram.WebApp;
  const { el, walletApps } = window.RB;
  const $ = id => document.getElementById(id);
  let token = null;
  let side = 'long';

  const say = (text, kind) => { const m = $('tg-msg'); m.textContent = text || ''; m.className = `msg${kind ? ` ${kind}` : ''}`; };
  const usd = n => (n === null || n === undefined ? '—' : `$${Number(n).toLocaleString('en-US', { maximumFractionDigits: 2 })}`);
  /** Links leave the Mini App through Telegram, which opens them in the browser or the app they belong to. */
  const open = url => (W && W.openLink ? W.openLink(url) : window.open(url, '_blank', 'noopener'));
  const ask = text => new Promise(resolve => (W && W.showConfirm ? W.showConfirm(text, ok => resolve(!!ok)) : resolve(window.confirm(text))));

  async function api(method, path, body) {
    const res = await fetch(path, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.message || data.error || res.statusText), { status: res.status, data });
    return data;
  }

  async function start() {
    if (W) { W.ready(); W.expand(); }
    const initData = W ? W.initData : '';
    if (!initData) return say('Open RektBull from Telegram: send /app to the RektBull bot.', 'bad');
    try {
      const s = await api('POST', '/v1/tg/session', { init_data: initData });
      $('tg-who').textContent = s.telegram || '';
      if (!s.linked) {
        $('tg-unlinked').hidden = false;
        $('tg-how').textContent = s.how;
        return;
      }
      token = s.token;
      await load();
    } catch (err) { say(err.message, 'bad'); }
  }

  async function load() {
    const h = await api('GET', '/v1/tg/home');
    const p = h.perps;
    $('tg-perps').hidden = false;
    $('tg-grant').textContent = !p.enabled ? p.why_off
      : p.grant ? `Automatic trading is on: at most ${usd(p.grant.max_trade_usd)} a trade, ${usd(p.grant.max_day_usd)} opened in 24 hours (${usd(p.used_24h_usd)} used), up to ${p.grant.max_leverage}x.`
        : 'Automatic trading is off. Approve RektBull\'s agent on the Perps page on rektbull.com to trade from here.';
    $('tg-positions').replaceChildren(...(p.positions === null ? [el('p', { class: 'small bad' }, p.positions_error)]
      : p.positions.length ? p.positions.map(x => el('div', { class: 'tg-pos' },
        el('div', {}, el('strong', {}, `${x.side === 'long' ? 'Long' : 'Short'} ${x.coin}`), ` ${usd(x.value_usd)} at ${x.leverage}x`),
        el('div', { class: 'small muted' }, `Entry ${x.entry_px}, PnL ${usd(x.unrealized_pnl_usd)}${x.liquidation_px ? `, liquidation ${x.liquidation_px}` : ''}`),
        el('div', { class: 'tg-row' }, el('button', { type: 'button', class: 'danger', onclick: () => close(x.coin) }, `Close ${x.coin}`))))
        : [el('p', { class: 'small muted' }, 'No open positions.')]));
    $('tg-pos-src').textContent = p.source ? `Source: ${p.source}.` : '';

    $('tg-trade').hidden = !p.grant;
    $('tg-trade-off').hidden = h.trading.enabled;
    $('tg-trade-form').hidden = !h.trading.enabled;
    if (!h.trading.enabled) {
      $('tg-trade-off').replaceChildren('Trading from Telegram is off. Switch on "Trade from Telegram" in the Automatic trading section of the Perps page. ',
        el('button', { type: 'button', class: 'link', onclick: () => open(`${location.origin}/perps`) }, 'Open the Perps page'));
    }
    $('tg-risk').textContent = `${p.enforced_by_rektbull} The most you can lose: ${p.most_you_can_lose} ${h.trading.risk}`;

    $('tg-alerts').hidden = false;
    $('tg-alert-list').replaceChildren(...(h.alerts.length ? h.alerts.map(alertRow) : [el('p', { class: 'small muted' }, 'No alerts yet.')]));
  }

  function alertRow(a) {
    const row = el('div', { class: 'tg-alert' },
      el('div', {}, el('strong', {}, a.title)),
      el('div', { class: 'small muted' }, new Date(a.at).toLocaleString()));
    const acts = el('div', { class: 'tg-row' });
    if (a.copy && a.link) {
      // A followed wallet's buy: open the prefilled copy in your own wallet app, which signs it. RektBull never buys.
      const apps = el('div', { class: 'tg-apps', hidden: true }, ...walletApps(location.origin + a.link).map(w => el('a', { href: w.href, onclick: e => { e.preventDefault(); open(w.href); } }, `${w.name} (${w.chains})`)));
      acts.append(el('button', { type: 'button', class: 'primary', onclick: () => { apps.hidden = !apps.hidden; } }, `Copy it ($${a.copy.usd}) in your wallet app`));
      row.append(acts, apps);
      return row;
    }
    if (a.link) acts.append(el('button', { type: 'button', onclick: () => open(location.origin + a.link) }, 'Open'));
    row.append(acts);
    return row;
  }

  function pick(s) {
    side = s;
    $('tg-long').setAttribute('aria-pressed', String(s === 'long'));
    $('tg-short').setAttribute('aria-pressed', String(s === 'short'));
  }

  async function go() {
    const num = id => ($(id).value.trim() ? Number($(id).value) : null);
    const input = { coin: $('tg-coin').value.trim(), side, size_usd: num('tg-size'), leverage: num('tg-lev') || 1, stop_loss_pct: num('tg-sl'), take_profit_pct: num('tg-tp') };
    const what = `${side === 'long' ? 'Long' : 'Short'} ${input.coin} ${usd(input.size_usd)} at ${input.leverage}x${input.stop_loss_pct ? `, stop-loss ${input.stop_loss_pct}%` : ''}${input.take_profit_pct ? `, take-profit ${input.take_profit_pct}%` : ''}`;
    if (!(await ask(`${what}? RektBull's agent sends it as an immediate-or-cancel order near the mark price, within your automatic-trading limits.`))) return;
    try {
      const r = await api('POST', '/v1/tg/perps/open', input);
      say(`${what}: ${r.message}`, 'ok');
      setTimeout(() => load().catch(() => {}), 20000);
    } catch (err) { say(err.message, 'bad'); }
  }

  async function close(coin) {
    if (!(await ask(`Close your ${coin} position now, at the market?`))) return;
    try {
      const r = await api('POST', '/v1/tg/perps/close', { coin });
      say(`${coin}: ${r.message}`, 'ok');
      setTimeout(() => load().catch(() => {}), 20000);
    } catch (err) { say(err.message, 'bad'); }
  }

  $('tg-long').addEventListener('click', () => pick('long'));
  $('tg-short').addEventListener('click', () => pick('short'));
  $('tg-go').addEventListener('click', go);
  $('tg-open-site').addEventListener('click', () => open(`${location.origin}/agents`));
  start();
})();
