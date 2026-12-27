/* The admin panel: dashboard and health, emergency stops, prices, AI agents, region blocks, external services, accounts, tools and the banner.
 * Every change asks for a reason and is logged on the server. */
(function () {
  'use strict';
  const { el, say, api, toast } = window.RB;
  const $ = id => document.getElementById(id);
  const money = c => (c % 100 === 0 ? `$${(c / 100).toLocaleString('en-US')}` : `$${(c / 100).toFixed(2)}`);
  const pct = b => `${b / 100}%`;
  const show = (k, v) => (k === 'price_cents' ? money(v) : k.endsWith('fee_bps') ? pct(v) : `${v} point${v === 1 ? '' : 's'}`);
  // A fee is a share of what's claimed or moved: its $0 price means nothing, so it isn't shown.
  const describe = vals => Object.entries(vals || {}).filter(([k]) => !(k === 'price_cents' && 'fee_bps' in vals)).map(([k, v]) => (k === 'pro_fee_bps' ? `${pct(v)} with Safety Pro` : show(k, v))).join(' · ') || '–';
  const NAMES = { price_cents: 'Price ($)', points: 'Points', fee_bps: 'Fee (%)', pro_fee_bps: 'Safety Pro fee (%)' };
  const toInput = (k, v) => (k === 'price_cents' ? (v / 100).toFixed(2) : k.endsWith('fee_bps') ? String(v / 100) : String(v));
  const fromInput = (k, s) => (k === 'price_cents' ? Math.round(Number(s) * 100) : k.endsWith('fee_bps') ? Math.round(Number(s) * 100) : Number(s));

  /** Asks why, then sends the change; a stale sign-in asks for a fresh one. */
  async function change(msgId, what, method, path, body = {}, after = null) {
    const reason = window.prompt(`${what}\n\nWhy? (kept in the change log)`);
    if (reason === null) return;
    try {
      await api(method, path, { ...body, reason });
      toast('Saved');
      await load();
      if (after) await after();
    } catch (err) {
      say(msgId, err.status === 401 ? 'Your sign-in is older than 15 minutes, or ended. Sign in again (the button at the top), then repeat the change.' : err.message, 'bad');
      if (err.status === 401) { $('gate').hidden = false; }
    }
  }

  function stops(list) {
    $('stops').replaceChildren(...list.map(s => el('div', { class: 'row' },
      el('p', {}, el('strong', {}, s.name), ' ', el('span', { class: `tag${s.on ? ' bad' : ''}` }, s.on ? 'STOPPED' : 'running'), el('br'), el('span', { class: 'small muted' }, s.does)),
      el('button', {
        class: s.on ? 'btn' : 'btn danger', type: 'button',
        onclick: () => { if (s.on || window.confirm(`Stop ${s.name.toLowerCase()} now?`)) change('stops-msg', `${s.on ? 'Resume' : 'Stop'}: ${s.name}`, 'PUT', `/v1/admin/stops/${s.id}`, { on: !s.on }); },
      }, s.on ? 'Resume' : 'Stop now'))));
  }

  function switches(list) {
    const LABEL = { on: 'on', paused: 'PAUSED', hidden: 'PAUSED AND HIDDEN' };
    const ACTION = { on: 'Switch on', paused: 'Pause', hidden: 'Pause and hide' };
    const groups = [...new Set(list.map(s => s.group))];
    $('switches').replaceChildren(...groups.flatMap(g => [el('h3', {}, g), ...list.filter(s => s.group === g).map(s => el('div', { class: 'row' },
      el('p', {}, el('strong', {}, s.name), ' ', el('span', { class: `tag${s.state !== 'on' ? ' bad' : ''}` }, LABEL[s.state]),
        s.default_state !== 'on' ? el('span', { class: 'small muted' }, ` (${s.default_state} by default)`) : '', el('br'),
        el('span', { class: 'small muted' }, `Pausing stops: ${s.stops}${s.open ? ` Still open: ${s.open}` : ''}`),
        s.shown || s.page ? el('span', { class: 'small muted' }, ` Hiding takes off ${s.shown || 'its links'}${s.page ? `; ${s.page} leaves the sitemap and search, and still opens by its link so anyone can get out` : ''}.`) : ''),
      // "Pause and hide" only where something on the site can be hidden.
      el('div', {}, ...['on', 'paused', 'hidden'].filter(st => st !== s.state && (st !== 'hidden' || s.shown || s.page)).map(st => el('button', {
        class: st === 'on' ? 'btn' : 'btn danger', type: 'button',
        onclick: () => { if (st === 'on' || window.confirm(`${ACTION[st]}: ${s.name}?`)) change('switches-msg', `${ACTION[st]}: ${s.name}`, 'PUT', `/v1/admin/services/${s.id}`, { state: st }); },
      }, ACTION[st])))))]));
  }

  /** The WebSocket stream on BNB Chain and Base: order triggers and Meme Watch. The switch, the budget, the caps, how near the trigger. */
  function memeStream(m) {
    const s = m.settings;
    const num = (k, label) => el('label', { class: 'inline' }, `${label} `, el('input', { type: 'number', step: '1', 'data-k': k, value: s[k], size: '8' }));
    const wrap = el('div', {},
      el('p', { class: 'small' }, m.configured ? `${m.health.state}: ${m.health.note}` : 'Not set up: MEME_STREAM_WS_BASE and MEME_STREAM_WS_BSC (the provider\'s WebSocket URLs, in the environment\'s secret settings).'),
      el('label', { class: 'inline' }, el('input', { type: 'checkbox', 'data-k': 'on', checked: !!s.on }), ' On'), ' ',
      num('daily_budget', 'Pushed logs a day'), ' ', num('max_pools', 'Pools per chain'), ' ', num('arm_pct', 'Watch orders within (%) of their trigger'), ' ',
      num('max_insider_coins', 'Meme Watch coins per chain'), ' ', num('rankings_daily_budget', 'Wallet rankings (BNB Chain): events a day, 0 for off'), el('br'));
    const read = () => Object.fromEntries([...wrap.querySelectorAll('[data-k]')].map(i => [i.dataset.k, i.type === 'checkbox' ? i.checked : Number(i.value)]));
    wrap.append(el('button', { class: 'btn', type: 'button', onclick: () => change('meme-stream-msg', 'Order triggers over WebSocket: new settings', 'PUT', '/v1/admin/meme-stream', read()) }, 'Save'));
    $('meme-stream').replaceChildren(wrap);
  }

  /** The Wallet Tracker's trades pushed over WebSocket: the switch, the budget, how often a chain is read itself. */
  function walletStream(m) {
    const s = m.settings;
    const num = (k, label) => el('label', { class: 'inline' }, `${label} `, el('input', { type: 'number', step: '1', 'data-k': k, value: s[k], size: '8' }));
    const wrap = el('div', {},
      el('p', { class: 'small' }, m.configured ? `${m.health.state}: ${m.health.note}` : 'Not set up: RPC_WS_<CHAIN> (the provider\'s WebSocket URL for each chain, in the environment\'s secret settings; the order triggers\' MEME_STREAM_WS_* are never used for it).'),
      el('label', { class: 'inline' }, el('input', { type: 'checkbox', 'data-k': 'on', checked: !!s.on }), ' On'), ' ',
      num('daily_budget', 'Pushed logs a day'), ' ', num('backstop_s', 'A streamed chain read itself every (s)'), ' ', num('poll_s', 'Any other chain read every (s)'), el('br'));
    // Only what was changed here is sent, so a form loaded earlier never writes back a value someone changed since.
    const read = () => Object.fromEntries([...wrap.querySelectorAll('[data-k]')]
      .map(i => [i.dataset.k, i.type === 'checkbox' ? i.checked : Number(i.value)])
      .filter(([k, v]) => v !== (k === 'on' ? !!s.on : Number(s[k]))));
    wrap.append(el('button', { class: 'btn', type: 'button', onclick: () => {
      const body = read();
      if (!Object.keys(body).length) return say('wallet-stream-msg', 'Nothing changed.', 'bad');
      change('wallet-stream-msg', 'Wallet Tracker over WebSocket: new settings', 'PUT', '/v1/admin/wallet-stream', body);
    } }, 'Save'));
    $('wallet-stream').replaceChildren(wrap);
  }

  function forecasts(f) {
    const s = f.settings;
    const box = (k, label) => el('label', { class: 'inline' }, el('input', { type: 'checkbox', 'data-k': k, checked: !!s[k] }), ` ${label}`);
    const num = (k, label, step = '1') => el('label', { class: 'inline' }, `${label} `, el('input', { type: 'number', step, 'data-k': k, value: s[k], size: '5' }));
    const r = f.track_record.stages.find(x => x.stage === 'research');
    const wrap = el('div', {},
      el('p', { class: 'small' }, r ? `Track record: ${r.resolved} researched forecasts scored; AI Brier ${r.brier_ai} vs market ${r.brier_market}; AI beat the market ${r.ai_beat_market} times; AI cost $${r.ai_cost_usd}.` : 'No researched forecast has resolved yet.'),
      box('polymarket', 'Run Polymarket forecasts'), ' ', box('polymarket_proposals', 'Offer Polymarket proposals'), el('br'),
      num('markets', 'Markets screened'), ' ', num('refresh_hours', 'Every (hours)'), ' ', num('research_per_day', 'Researched a day'), ' ',
      num('web_searches', 'Searches each'), ' ', num('edge_pct', 'Edge (points)'), ' ', num('proposal_usd', 'Price to act on a proposal ($)', '0.01'), el('br'),
      el('p', { class: 'small' }, f.auto ? (f.auto.why_off ? `Automatic trading: ${f.auto.why_off}` : `Automatic trading: ${f.auto.active} users with an active key; ${f.auto.filled_24h} entries filled in 24 hours ($${f.auto.filled_usd_24h}), fees $${f.auto.fees_usd_24h}.`) : ''),
      box('polymarket_auto', 'Place automated Polymarket entries (Session Keys)'), el('br'),
      el('p', { class: 'small' }, f.memes ? `Meme picks: ${f.memes.picks.scored_24h} scored at 24 hours (median ${f.memes.picks.median_24h_pct ?? '—'}%, all the rest ${f.memes.all_passed.median_24h_pct ?? '—'}%).` : ''),
      box('memes', 'Run meme coin picks'), ' ', box('meme_proposals', 'Offer meme proposals'), el('br'),
      el('p', { class: 'small' }, f.hyperliquid ? `Hyperliquid entries (${f.hyperliquid.mode}): ${f.hyperliquid.overall.signals} signals, ${f.hyperliquid.overall.scored} scored, average ${f.hyperliquid.overall.avg_r ?? '—'}R net, take-profit ${f.hyperliquid.overall.win_rate_pct ?? '—'}% of the time. Offer them only once the average is positive over many signals.` : ''),
      box('hyperliquid', 'Run Hyperliquid entry rules (shadow)'), ' ', box('hyperliquid_proposals', 'Offer Hyperliquid entry proposals'), el('br'),
      num('meme_refresh_minutes', 'Every (minutes)'), ' ', num('meme_picks', 'Picks a run'), ' ', num('meme_min_liquidity_usd', 'Min liquidity ($)'), ' ',
      num('meme_min_volume_usd', 'Min 24h volume ($)'), ' ', num('meme_min_buys', 'Min buys (24h)'), ' ', num('meme_expiry_hours', 'Picks expire after (hours)'), ' ', num('meme_proposal_usd', 'Price to act ($)', '0.01'), el('br'),
      num('auto_edge_pct', 'Automated edge (points)'), ' ', num('auto_fee_pct', 'Fee on fills (%)', '0.1'), ' ', num('auto_fee_min_usd', 'Minimum fee ($)', '0.01'), ' ',
      num('auto_min_order_usd', 'Smallest entry ($)'), el('br'));
    const read = () => Object.fromEntries([...wrap.querySelectorAll('[data-k]')].map(i => [i.dataset.k, i.type === 'checkbox' ? i.checked : Number(i.value)]));
    wrap.append(
      el('button', { class: 'btn', type: 'button', onclick: () => change('forecasts-msg', 'AI forecasts: new settings', 'PUT', '/v1/admin/forecasts', read()) }, 'Save'),
      el('button', { class: 'btn ghost', type: 'button', onclick: () => change('forecasts-msg', 'AI forecasts: run now (spends AI usage)', 'POST', '/v1/admin/forecasts/run', {}) }, 'Run now'),
      el('button', { class: 'btn ghost', type: 'button', onclick: () => change('forecasts-msg', 'Meme picks: run now (spends a little AI usage)', 'POST', '/v1/admin/memes/run', {}) }, 'Run meme picks now'));
    $('forecasts').replaceChildren(wrap);
  }

  function rewards(r) {
    const value = el('input', { type: 'number', step: '0.01', min: '0.001', value: r.point_usd, size: '6' });
    const rebate = el('input', { type: 'number', step: '1', min: '0', max: '100', value: r.rebate_bps / 100, size: '5' });
    const note = el('textarea', { rows: '2', cols: '70', 'aria-label': 'What the Points page says about a token' }, r.token_note);
    $('rewards').replaceChildren(
      el('p', { class: 'small' }, `${Number(r.supply.issued).toLocaleString('en-US')} of ${Number(r.cap).toLocaleString('en-US')} points issued; ${Number(r.supply.remaining).toLocaleString('en-US')} remain.`),
      el('label', { class: 'inline' }, 'A point is worth $ ', value), ' ',
      el('label', { class: 'inline' }, 'Rebate (% of fees) ', rebate), el('br'),
      el('label', {}, 'Token wording, shown on the Points page', el('br'), note), el('br'),
      el('button', { class: 'btn', type: 'button', onclick: () => change('rewards-msg', `RektBull Points: $${value.value} a point, ${rebate.value}% rebate`, 'PUT', '/v1/admin/rewards', { point_usd: Number(value.value), rebate_bps: Math.round(Number(rebate.value) * 100), token_note: note.value }) }, 'Save'),
      el('button', { class: 'btn ghost', type: 'button', onclick: () => change('rewards-msg', 'RektBull Points: back to the defaults', 'PUT', '/v1/admin/rewards', { default: true }) }, 'Defaults'));
  }

  function regions(r) {
    $('regions-header').replaceChildren(el('span', { class: r.header ? 'muted' : 'bad' }, r.note), r.header ? ` Your request: ${r.your_region || r.your_country || 'no country'}.` : '', ...(r.warning ? [el('br'), el('span', { class: 'bad' }, r.warning)] : []));
    $('regions').replaceChildren(...r.venues.map(v => {
      const input = el('textarea', { rows: '2', cols: '60', 'aria-label': `${v.name}: blocked countries` }, v.countries.join(', '));
      return el('div', { class: 'row' },
        el('p', {}, el('strong', {}, v.name), ' ', el('span', { class: `tag${v.countries.length ? ' bad' : ''}` }, v.countries.length ? `${v.countries.length} blocked` : 'no blocks'), ' ',
          el('span', { class: 'small muted' }, v.changed ? `changed from its default (${v.default_label || 'the venue\'s own list'})` : `the default: ${v.default_label || 'the venue\'s own list'}`), el('br'),
          el('span', { class: 'small muted' }, `Default: ${v.venue_list_source}.`),
          v.note ? el('span', { class: 'small muted' }, el('br'), v.note) : ''),
        el('label', { class: 'inline' }, input),
        el('button', { class: 'btn', type: 'button', onclick: () => {
          const list = input.value.split(/[\s,]+/).map(c => c.trim().toUpperCase()).filter(Boolean);
          change('regions-msg', `${v.name}: block ${list.length ? list.join(', ') : 'no countries'}`, 'PUT', `/v1/admin/regions/${v.id}`, { countries: list });
        } }, 'Save'),
        v.changed ? el('button', { class: 'btn ghost', type: 'button', onclick: () => change('regions-msg', `${v.name}: back to its default`, 'PUT', `/v1/admin/regions/${v.id}`, { default: true }) }, 'Back to default') : '');
    }));
  }

  function prices(p) {
    $('prices').querySelector('tbody').replaceChildren(...p.products.map(x => {
      const inputs = x.editable.map(k => el('label', { class: 'inline' }, NAMES[k], ' ', el('input', { type: 'number', step: k === 'price_cents' ? '0.01' : k === 'points' ? '1' : '0.01', min: '0', value: toInput(k, x.current[k]), 'data-k': k, size: '7' })));
      const row = el('tr', {},
        el('td', {}, el('strong', {}, x.title), el('div', { class: 'sub' }, x.id, x.changed ? ' · changed' : '')),
        el('td', {}, describe(x.current)),
        el('td', { class: 'muted' }, describe(x.defaults)),
        el('td', {}, x.fixed ? el('span', { class: 'small muted' }, x.fixed) : inputs),
        el('td', {}, x.fixed ? '' : [
          el('button', { class: 'btn', type: 'button', onclick: () => {
            const body = {};
            for (const i of row.querySelectorAll('input[data-k]')) body[i.dataset.k] = fromInput(i.dataset.k, i.value);
            change('prices-msg', `${x.title}: ${describe(body)}`, 'PUT', `/v1/admin/prices/${x.id}`, body);
          } }, 'Save'),
          x.changed ? el('button', { class: 'btn ghost', type: 'button', onclick: () => change('prices-msg', `${x.title}: back to ${describe(x.defaults)}`, 'DELETE', `/v1/admin/prices/${x.id}`) }, 'Default') : '',
        ]));
      return row;
    }));
    const fp = p.free_points;
    const fpIn = k => el('label', { class: 'inline' }, { per_month: 'A month', new_wallet: 'New wallet', per_ip_per_day: 'Per IP a day (signed out)' }[k], ' ', el('input', { type: 'number', min: '0', step: '1', value: fp.current[k], 'data-k': k, size: '5' }));
    $('points').replaceChildren(...Object.keys(fp.current).map(fpIn), el('button', { class: 'btn', type: 'button', onclick: () => {
      const body = {};
      for (const i of $('points').querySelectorAll('input')) body[i.dataset.k] = Number(i.value);
      change('prices-msg', `Free points: ${JSON.stringify(body)}`, 'PUT', '/v1/admin/free-points', body);
    } }, 'Save'), el('span', { class: 'small muted' }, `Defaults: ${fp.defaults.per_month} a month, ${fp.defaults.new_wallet} for a new wallet, ${fp.defaults.per_ip_per_day} per IP a day.`));
    const ai = p.ai_allowance;
    $('ai').replaceChildren(
      el('label', { class: 'inline' }, 'Every 30 days ($) ', el('input', { id: 'ai-usd', type: 'number', min: '0', step: '0.01', value: (ai.cents_per_30_days / 100).toFixed(2), size: '6' })),
      el('button', { class: 'btn', type: 'button', onclick: () => change('prices-msg', `AI allowance: ${money(Math.round(Number($('ai-usd').value) * 100))} every 30 days`, 'PUT', '/v1/admin/ai-allowance', { cents_per_30_days: Math.round(Number($('ai-usd').value) * 100) }) }, 'Save'),
      el('span', { class: 'small muted' }, `Default ${money(ai.default_cents)}; at most the 30-day pass price (${money(ai.limits[1])}), so a pass never loses money on AI.`));
  }

  function agents(list) {
    $('agents').querySelector('tbody').replaceChildren(...list.map(a => {
      const pick = el('select', {}, ...['active', 'hidden', 'off'].map(s => el('option', { value: s, selected: s === a.state ? 'selected' : null }, s)));
      return el('tr', {},
        el('td', {}, el('strong', {}, a.name), el('div', { class: 'sub' }, a.id)),
        el('td', {}, pick),
        el('td', {}, el('button', { class: 'btn', type: 'button', onclick: () => {
          if (pick.value === a.state) return;
          if (pick.value === 'off' && !window.confirm(`Switch ${a.name} off? Its users get one alert.`)) return;
          change('agents-msg', `${a.name}: ${a.state} → ${pick.value}`, 'PUT', `/v1/admin/agents/${a.id}`, { state: pick.value });
        } }, 'Save')));
    }));
  }

  function log(rows) {
    const j = v => (v === null || v === undefined ? '–' : JSON.stringify(v));
    $('log').querySelector('tbody').replaceChildren(...(rows.length ? rows.map(r => el('tr', {},
      el('td', { class: 'small' }, new Date(r.at).toLocaleString()),
      el('td', { class: 'small' }, window.RB.short(r.wallet)),
      el('td', {}, r.action, el('div', { class: 'sub' }, r.key)),
      el('td', { class: 'small' }, j(r.before)),
      el('td', { class: 'small' }, j(r.after)),
      el('td', {}, r.reason))) : [el('tr', {}, el('td', { colspan: '6', class: 'muted' }, 'No changes yet.'))]));
  }

  /* ── part 2: dashboard and health, services, accounts, tools and banner ── */

  const when = iso => (iso ? new Date(iso).toLocaleString() : '–');
  const tile = (label, value, note) => el('div', { class: 'tile' }, el('span', { class: 'small muted' }, label), el('h3', {}, value), note ? el('span', { class: 'small muted' }, note) : '');
  const table = (head, rows) => el('div', { class: 'tablewrap' }, el('table', { class: 'rank' }, el('thead', {}, el('tr', {}, ...head.map(h => el('th', {}, h)))), el('tbody', {}, ...(rows.length ? rows : [el('tr', {}, el('td', { colspan: String(head.length), class: 'muted' }, 'Nothing yet.'))]))));

  async function loadHealth() {
    const h = await api('GET', '/v1/admin/health');
    $('health').replaceChildren(
      h.problems.length ? el('p', { class: 'msg bad' }, `Needs a look: ${h.problems.join('; ')}.`) : el('p', { class: 'msg ok' }, 'Every job ran on time, and no alert is overdue.'),
      el('h3', {}, 'Background jobs'),
      table(['Job', 'State', 'Last worked', 'Last failed'], h.jobs.map(j => el('tr', {},
        el('td', {}, el('strong', {}, j.name), el('div', { class: 'sub' }, j.what)),
        el('td', {}, el('span', { class: `tag ${j.state === 'late' || j.state === 'failing' ? 'bad' : j.state === 'ok' ? 'ok' : ''}` }, j.state)),
        el('td', { class: 'small' }, when(j.last_ok_at)),
        el('td', { class: 'small' }, j.last_error_at ? [when(j.last_error_at), el('div', { class: 'sub' }, j.last_error)] : '–')))),
      el('h3', {}, 'Streams'),
      table(['Stream', 'State', 'Events', 'Last written'], (h.streams || []).map(s => el('tr', {},
        el('td', {}, el('strong', {}, s.name), el('div', { class: 'sub' }, s.note)),
        el('td', {}, el('span', { class: `tag ${s.state === 'down' ? 'bad' : s.state === 'live' ? 'ok' : ''}` }, s.state)),
        el('td', { class: 'num' }, s.events ?? '–'),
        el('td', { class: 'small' }, s.last_written_at ? when(s.last_written_at) : '–')))),
      el('h3', {}, 'Alerts'),
      table(['Channel', 'Sent, 24 h', 'Failed, 24 h', 'Overdue'], h.alerts.by_channel.map(c => el('tr', {}, el('td', {}, c.kind), el('td', { class: 'num' }, c.sent_24h), el('td', { class: 'num' }, c.failed_24h), el('td', { class: 'num' }, c.overdue)))),
      ...(h.alerts.recent_errors.length ? [el('p', { class: 'small muted' }, 'Recent errors: ', h.alerts.recent_errors.map(e => `${e.kind}: ${e.last_error} (${e.n})`).join('; '))] : []),
      el('p', { class: 'source' }, `From ${h.source}.`));
  }

  async function loadDash() {
    const d = await api('GET', `/v1/admin/dashboard?days=${$('dash-days').value}`);
    const r = d.revenue;
    $('dash').replaceChildren(
      el('div', { class: 'tiles' },
        tile('Money in', money(r.total_cents), `deposits ${money(r.deposits_cents)} · checkout ${money(r.hosted_checkout_cents)} · x402 ${money(r.x402_cents)}`),
        tile('Fees paid in tokens', `${r.claim_fees_paid + r.yield_fees_paid}`, `${r.claim_fees_paid} claim · ${r.yield_fees_paid} yield move`),
        tile('Active Safety Pro', String(d.passes.active_accounts), `${d.passes.bought.reduce((s, p) => s + p.bought, 0)} bought in the period`),
        tile('AI spend', `$${d.ai.total_usd.toFixed(2)}`, 'estimated at list prices'),
        tile('Accounts', String(d.accounts.total), `${d.accounts.new} new`)),
      el('h3', {}, 'Paid runs that worked'),
      table(['Product', 'Paid with', 'Runs', 'Charged'], d.runs.map(x => el('tr', {}, el('td', {}, x.product), el('td', {}, x.payment_method), el('td', { class: 'num' }, x.runs), el('td', { class: 'num' }, money(x.cents))))),
      el('h3', {}, 'Runs that failed (never charged)'),
      table(['Product', 'Runs', 'Last error'], d.failed_runs.map(x => el('tr', {}, el('td', {}, x.product), el('td', { class: 'num' }, x.runs), el('td', { class: 'small' }, x.last_error || '–')))),
      el('h3', {}, 'Click speed on the Trade desk'),
      !d.click_speed ? el('p', { class: 'small' }, 'Click speed couldn\'t be read just now.')
      : d.click_speed.chains.length
        ? table(['Chain', 'One-click trades', 'Click to wallet (median / 95%)', 'Checks (median / 95%)', 'Guard (median / 95%)', 'Slowest checks (median / 95%)'],
          d.click_speed.chains.map(x => el('tr', {},
            el('td', {}, x.chain),
            el('td', { class: 'num' }, `${x.trades}`, el('div', { class: 'sub' }, `${x.on_a_preview} on a fresh preview`)),
            el('td', { class: 'num' }, ms2(x.click_to_wallet_p50, x.click_to_wallet_p95)),
            el('td', { class: 'num' }, ms2(x.checks_p50, x.checks_p95), x.page_checks_p50 !== null ? el('div', { class: 'sub' }, `${x.page_checks_p50} ms as the page waited`) : ''),
            el('td', { class: 'num' }, ms2(x.guard_p50, x.guard_p95)),
            el('td', { class: 'small' }, x.steps.slice(0, 4).map(st => el('div', {}, `${st.step}: ${ms2(st.p50, st.p95)}`))))))
        : el('p', { class: 'small muted' }, 'No one-click trades in this period.'),
      el('p', { class: 'small muted' }, `Credits spent: ${money(d.spent_from_credits.runs_cents)} on runs, ${money(d.spent_from_credits.passes_cents)} on passes; ${money(d.spent_from_credits.refunded_cents)} refunded, ${money(d.spent_from_credits.adjustments_cents)} added by admins. AI by day: ${d.ai.by_day.map(x => `${x.day} $${x.usd.toFixed(2)}`).join(', ') || 'none'}.`),
      el('p', { class: 'source' }, `From ${r.source}; ${d.ai.source}; click speed from ${d.click_speed?.source || 'proposals'}.`));
  }
  /** A median and 95th percentile, in ms ('–' for none). */
  const ms2 = (a, b) => (a === null || a === undefined ? '–' : `${a} / ${b} ms`);

  async function loadServices() {
    const { providers } = await api('GET', '/v1/admin/providers');
    $('services').querySelector('tbody').replaceChildren(...providers.map(p => {
      const lim = el('input', { type: 'number', min: '1', step: '1', size: '8', value: p.daily_limit ?? '', placeholder: p.env_limit ? String(p.env_limit) : 'none' });
      const usd = p.budget ? el('input', { type: 'number', min: '1', step: '1', size: '6', value: p.daily_usd ?? '', placeholder: 'no cap' }) : null;
      return el('tr', {},
        el('td', {}, el('strong', {}, p.name), p.off ? el('span', { class: 'tag bad' }, 'OFF') : '', el('div', { class: 'sub' }, p.what), p.fallback ? el('div', { class: 'sub' }, `Fallback: ${p.fallback}`) : ''),
        el('td', { class: 'num' }, `${p.calls_today}`, p.errors_today ? el('div', { class: 'sub' }, `${p.errors_today} errors`) : '', p.budget ? el('div', { class: 'sub' }, `$${p.spent_today_usd.toFixed(2)} spent`) : ''),
        el('td', { class: 'num' }, `${p.calls_7d}`, p.errors_7d ? el('div', { class: 'sub' }, `${p.errors_7d} errors`) : ''),
        el('td', { class: 'small' }, p.last_error ? [when(p.last_error_at), el('div', { class: 'sub' }, p.last_error)] : '–'),
        el('td', { class: 'small' }, p.keys.length ? p.keys.map(k => el('div', {}, `${k.name}: `, el('strong', {}, k.set ? 'set' : 'not set'))) : 'no key'),
        el('td', {}, p.budget ? el('label', { class: 'inline' }, '$ ', usd) : lim),
        el('td', {},
          el('button', { class: 'btn', type: 'button', onclick: () => change('services-msg', `${p.name}: ${p.budget ? `daily AI budget ${usd.value ? '$' + usd.value : 'none'}` : `daily limit ${lim.value || 'from settings'}`}`, 'PUT', `/v1/admin/providers/${encodeURIComponent(p.name)}`, p.budget ? { daily_usd: usd.value ? Number(usd.value) : null } : { daily_limit: lim.value ? Number(lim.value) : null }, loadServices) }, 'Save'),
          el('button', { class: p.off ? 'btn' : 'btn danger', type: 'button', onclick: () => { if (p.off || window.confirm(`Switch ${p.name} off? RektBull will treat it as unavailable.`)) change('services-msg', `${p.name}: ${p.off ? 'on' : 'off'}`, 'PUT', `/v1/admin/providers/${encodeURIComponent(p.name)}`, { off: !p.off }, loadServices); } }, p.off ? 'Switch on' : 'Switch off'),
          p.can_test ? el('button', { class: 'btn', type: 'button', onclick: async e => {
            e.target.disabled = true;
            try { const t = await api('POST', `/v1/admin/providers/${encodeURIComponent(p.name)}/test`); say('services-msg', t.ok ? `${p.name} answered in ${t.ms} ms.` : `${p.name} failed after ${t.ms} ms: ${t.error}`, t.ok ? 'ok' : 'bad'); } catch (err) { say('services-msg', err.status === 401 ? 'Sign in again (the button at the top) to run a test.' : err.message, 'bad'); }
            e.target.disabled = false;
          } }, 'Test now') : ''));
    }));
  }

  async function loadAccount(q) {
    const a = await api('GET', `/v1/admin/accounts/${encodeURIComponent(q)}`);
    const acc = a.account;
    const act = (what, method, path, body) => change('acct-msg', `${acc.wallet}: ${what}`, method, `/v1/admin/accounts/${acc.id}${path}`, body, () => loadAccount(q));
    const cents = el('input', { type: 'number', min: '0.01', step: '0.01', size: '7', placeholder: '$' });
    const days = el('input', { type: 'number', min: '1', max: '365', step: '1', size: '5', placeholder: 'days' });
    $('acct').replaceChildren(
      el('p', {}, el('strong', {}, acc.wallet), ` · account ${acc.id} · since ${when(acc.created_at)} · credits ${money(acc.credits_cents)}`, acc.blocked ? el('span', { class: 'tag bad' }, 'BLOCKED') : ''),
      el('p', { class: 'small muted' }, `Watches ${a.watched_wallets} wallet(s); agents on: ${a.agents.filter(x => x.enabled).map(x => x.agent).join(', ') || 'none'}; alert channels: ${a.alert_channels.map(c => `${c.kind}${c.disabled ? ' (off)' : c.verified ? '' : ' (unverified)'}`).join(', ') || 'none'}.`),
      el('div', { class: 'row' },
        el('label', { class: 'inline' }, 'Add credits ', cents), el('button', { class: 'btn', type: 'button', onclick: () => act(`add ${money(Math.round(Number(cents.value) * 100))} credits`, 'POST', '/credits', { cents: Math.round(Number(cents.value) * 100) }) }, 'Add'),
        el('label', { class: 'inline' }, 'Safety Pro ', days), el('button', { class: 'btn', type: 'button', onclick: () => act(`add ${days.value} days of Safety Pro`, 'POST', '/pass', { days: Number(days.value) }) }, 'Extend'),
        el('button', { class: acc.blocked ? 'btn' : 'btn danger', type: 'button', onclick: () => { if (acc.blocked || window.confirm('Block this wallet? It is signed out and can\'t sign in again.')) act(acc.blocked ? 'unblock' : 'block', 'PUT', '/blocked', { blocked: !acc.blocked }); } }, acc.blocked ? 'Unblock' : 'Block')),
      el('h3', {}, 'Passes'),
      table(['Pass', 'From', 'Until', ''], a.passes.map(p => el('tr', {}, el('td', {}, p.product), el('td', { class: 'small' }, when(p.starts_at)), el('td', { class: 'small' }, when(p.ends_at)), el('td', {}, p.active ? el('span', { class: 'tag' }, 'active') : '')))),
      el('h3', {}, 'Latest runs'),
      table(['When', 'Product', 'Paid with', 'Price', 'Result', ''], a.runs.map(r => el('tr', {},
        el('td', { class: 'small' }, when(r.created_at)), el('td', {}, r.product), el('td', {}, r.payment_method), el('td', { class: 'num' }, money(r.price_cents)),
        el('td', {}, r.status, r.error ? el('div', { class: 'sub' }, r.error) : ''),
        el('td', {}, r.refunded ? el('span', { class: 'small muted' }, 'refunded') : r.payment_method === 'credits' && r.status === 'succeeded' ? el('button', { class: 'btn', type: 'button', onclick: () => act(`refund the ${r.product} run (${money(r.price_cents)})`, 'POST', '/refund', { run_id: r.id }) }, 'Refund') : '')))),
      el('h3', {}, 'Credits ledger'),
      table(['When', 'Change', 'Why', 'Ref'], a.ledger.map(l => el('tr', {}, el('td', { class: 'small' }, when(l.created_at)), el('td', { class: 'num' }, `${l.delta_cents > 0 ? '+' : '−'}${money(Math.abs(l.delta_cents))}`), el('td', {}, l.reason), el('td', { class: 'small' }, l.ref)))));
  }

  async function loadTools() {
    const [t, b] = await Promise.all([api('GET', '/v1/admin/tools'), api('GET', '/v1/admin/banner')]);
    $('banner-now').textContent = b.banner ? `Showing now: "${b.banner.text}"${b.banner.until ? ` until ${when(b.banner.until)}` : ''}.` : 'No banner is showing.';
    if (b.banner) { $('banner-text').value = b.banner.text; $('banner-level').value = b.banner.level; $('banner-link').value = b.banner.link || ''; }
    $('airdrops').querySelector('tbody').replaceChildren(...(t.airdrops.length ? t.airdrops.map(x => el('tr', {},
      el('td', {}, el('strong', {}, x.name), el('div', { class: 'sub' }, x.slug), x.official_url ? el('div', { class: 'sub' }, x.official_url) : ''),
      el('td', {}, x.chain), el('td', { class: 'num' }, x.entries ?? '–'), el('td', { class: 'small' }, when(x.ends_at)),
      el('td', {}, el('button', { class: 'btn', type: 'button', onclick: () => change('tools-msg', `${x.name}: ${x.active ? 'stop offering' : 'offer again'}`, 'PUT', `/v1/admin/tools/airdrops/${x.id}`, { active: !x.active }, loadTools) }, x.active ? 'Stop offering' : 'Offer again')))) : [el('tr', {}, el('td', { colspan: '5', class: 'muted' }, 'None added yet.'))]));
    $('invoices').querySelector('tbody').replaceChildren(...(t.hosted_invoices.length ? t.hosted_invoices.map(i => el('tr', {},
      el('td', { class: 'small' }, when(i.created_at)), el('td', { class: 'small' }, window.RB.short(i.wallet)), el('td', { class: 'num' }, money(i.amount_cents)), el('td', {}, i.product || 'credits'), el('td', {}, i.status))) : [el('tr', {}, el('td', { colspan: '5', class: 'muted' }, 'None yet.'))]));
  }

  /* ── tabs ── */
  /* ── Cross-chain swap fees: per provider, Relay's balance and its claim (signed by the fee wallet itself) ── */
  async function loadCrosschain() {
    const x = await api('GET', '/v1/admin/crosschain');
    const NAME = { relay: 'Relay', lifi: 'LI.FI' };
    const usd = v => `$${Number(v || 0).toLocaleString('en-US', { maximumFractionDigits: 2 })}`;
    const rows = Object.entries(x.providers || {}).map(([p, s]) => el('tr', {}, el('td', {}, NAME[p] || p),
      el('td', { class: 'num' }, String(s.success?.swaps || 0)), el('td', { class: 'num' }, usd(s.success?.fee_usd)), el('td', { class: 'num' }, usd(s.success?.volume_usd)),
      el('td', { class: 'num' }, String(s.submitted?.swaps || 0)), el('td', { class: 'num' }, String((s.refunded?.swaps || 0) + (s.failed?.swaps || 0)))));
    const rb = x.relay_balance || {};
    const balances = rb.error ? [el('p', { class: 'small muted' }, `Relay balance: ${rb.error}.`)] : [
      el('p', { class: 'small' }, `Waiting at Relay: ${usd(rb.total_usd)}${rb.available_usd !== null && rb.available_usd !== undefined ? ` (${usd(rb.available_usd)} available to claim)` : ''}. `, el('span', { class: 'muted' }, `(${rb.source})`)),
      ...(rb.balances || []).map(b => el('div', { class: 'row small' }, `${b.amount} ${b.symbol || ''} on chain ${b.chain_id}${b.usd !== null ? ` (${usd(b.usd)})` : ''} `,
        el('button', { class: 'btn', type: 'button', onclick: () => claim(b, x.fee_wallet) }, 'Claim to the fee wallet'))),
    ];
    const lf = x.lifi_legacy || {};
    $('xc-fees').replaceChildren(
      el('p', { class: 'small' }, `Fee: ${x.fee_bps / 100}% · fee wallet ${x.fee_wallet || 'not set (SWAP_FEE_WALLET_EVM)'}`),
      el('div', { class: 'tablewrap' }, el('table', { class: 'rank' }, el('thead', {}, el('tr', {}, ...['Provider', 'Arrived', 'Fee earned', 'Volume', 'On their way', 'Refunded or failed'].map((h, i) => el('th', i ? { class: 'num' } : {}, h)))), el('tbody', {}, ...rows))),
      ...balances,
      el('p', { class: 'small muted' }, lf.error ? `LI.FI: ${lf.error}.` : `LI.FI, older fees in its FeeCollector: ${(lf.balances || []).map(b => `${b.amount} ${b.symbol} on chain ${b.chain_id}`).join(', ') || 'none'}. ${lf.note}`),
    );
  }
  async function claim(b, feeWallet) {
    const reason = window.prompt(`Claim ${b.amount} ${b.symbol || ''} from Relay to the fee wallet ${feeWallet}.\n\nWhy? (kept in the change log)`);
    if (reason === null) return;
    try {
      const c = await api('POST', '/v1/admin/crosschain/relay-claim', { chain_id: b.chain_id, currency: b.currency, reason });
      const accounts = (await window.RB.request('eth_requestAccounts')).map(a => a.toLowerCase());
      if (!accounts.includes(c.fee_wallet)) return say('xc-fees-msg', `Switch your wallet to the fee wallet ${c.fee_wallet}, then click Claim again: Relay pays only on its signature.`, 'bad');
      say('xc-fees-msg', 'Sign Relay\'s claim message with the fee wallet…');
      // A 32-byte hash, signed as raw bytes (the server refuses any other claim message, and so does the signing guard).
      const signature = await window.RB.request('personal_sign', [c.message, c.fee_wallet]);
      const done = await api('POST', `/v1/admin/crosschain/relay-claim/${encodeURIComponent(c.request_id)}/signed`, { signature, reason });
      say('xc-fees-msg', `Sent to Relay. ${done.detail}`, 'ok');
      await loadCrosschain();
    } catch (err) {
      say('xc-fees-msg', err.status === 401 ? 'Your sign-in is older than 15 minutes, or ended. Sign in again, then claim again.' : err.message, 'bad');
    }
  }

  /* ── Unmatched top-ups: credit one to the account it was made for, or dismiss it ── */
  async function loadUnmatched() {
    const { unmatched } = await api('GET', '/v1/admin/topups/unmatched');
    if (!unmatched.length) return $('unmatched').replaceChildren(el('p', { class: 'small muted' }, 'None waiting.'));
    $('unmatched').replaceChildren(el('div', { class: 'tablewrap' }, el('table', { class: 'rank' },
      el('thead', {}, el('tr', {}, ...['Seen', 'Chain', 'Amount', 'From', 'Top-up for', 'Why', ''].map(h => el('th', {}, h)))),
      el('tbody', {}, ...unmatched.map(u => el('tr', {},
        el('td', {}, new Date(u.seen_at).toLocaleString('en-GB')),
        el('td', {}, u.chain),
        el('td', {}, `${u.amount} ${u.token}`),
        el('td', {}, el('code', {}, u.from)),
        el('td', {}, u.topup ? `account ${u.topup.account_id} (${u.topup.wallet}), $${(u.topup.amount_cents / 100).toFixed(2)}, ${u.topup.status}` : '-'),
        el('td', { class: 'small' }, u.reason, el('br'), el('code', { class: 'small' }, u.tx_hash)),
        el('td', {}, ...(u.topup ? [el('button', { class: 'btn', type: 'button', onclick: () => resolveUnmatched(u, 'credit') }, 'Credit')] : []),
          el('button', { class: 'btn', type: 'button', onclick: () => resolveUnmatched(u, 'dismiss') }, 'Dismiss'))))))));
  }
  async function resolveUnmatched(u, action) {
    const what = action === 'credit' ? `Credit ${u.amount} ${u.token} to account ${u.topup.account_id}` : `Dismiss ${u.amount} ${u.token} from ${u.from}`;
    const reason = window.prompt(`${what}.\n\nWhy? (kept in the change log)`);
    if (reason === null) return;
    try {
      const out = await api('POST', `/v1/admin/topups/unmatched/${u.id}`, { action, reason });
      say('unmatched-msg', out.resolution === 'credited' ? `Credited $${(out.credited_cents / 100).toFixed(2)}.` : 'Dismissed.', 'ok');
      await loadUnmatched();
    } catch (err) { say('unmatched-msg', err.message, 'bad'); }
  }

  /* ── Referrals: totals, the payout float, withdrawals waiting, top referrers (freeze, partner rate) ── */
  const dollars = v => `$${Number(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  async function loadReferrals() {
    const r = await api('GET', '/v1/admin/referrals');
    const t = r.totals;
    const table = (heads, rows) => el('div', { class: 'tablewrap' }, el('table', { class: 'rank' }, el('thead', {}, el('tr', {}, ...heads.map(h => el('th', {}, h)))), el('tbody', {}, ...rows)));
    $('referrals').replaceChildren(
      el('p', {}, `${t.referrals} referred users. Earned ${dollars(t.earned_usd)}, paid ${dollars(t.paid_usd)}, owed ${dollars(t.owed_usd)} (${dollars(t.pending_usd)} being sent or waiting). Sent in the last 24 hours: ${dollars(t.sent_24h_usd)} of the ${dollars(r.limits.payout_daily_usd)} daily limit.`),
      el('h3', {}, 'Limits'),
      el('p', { class: 'small muted' }, 'All accounts a day: payouts over it wait in the queue, and you get an alert (size it to about a day of normal payouts; the float is the real cap). Per account a day: over it, a withdrawal waits for your review, never refused; partners have none unless you set one. Review size and earnings spike: what sends a withdrawal to your review (not for partners).'),
      el('form', { id: 'ref-limits', class: 'row small', onsubmit: e => { e.preventDefault(); saveRefLimits(); } },
        ...[['payout_daily_usd', 'All accounts a day'], ['user_daily_usd', 'Per account a day'], ['review_usd', 'Review over'], ['flag_daily_usd', 'Earnings spike over']].map(([k, label]) =>
          el('label', { class: 'inline' }, `${label} $`, el('input', { name: k, type: 'number', min: '1', step: '1', value: String(r.limits[k]), style: 'width:7em' }))),
        el('button', { class: 'btn', type: 'submit' }, 'Save limits')),
      el('h3', {}, 'Payout float'),
      table(['Asset', 'Wallet', 'Balance', 'Gas'], r.floats.map(f => el('tr', {},
        el('td', {}, f.label, f.configured ? '' : el('div', { class: 'sub' }, 'not set up')),
        el('td', {}, f.wallet ? el('code', { class: 'small' }, f.wallet) : '-'),
        el('td', {}, f.error ? `couldn't read: ${f.error}` : (f.balance ?? '-')),
        el('td', {}, f.gas ?? '-')))),
      el('h3', {}, 'Withdrawals waiting'),
      r.open.length ? table(['Asked', 'Account', 'Amount', 'To', 'Status', ''], r.open.map(w => el('tr', {},
        el('td', {}, w.requested_at ? new Date(w.requested_at).toLocaleString('en-GB') : '-'),
        el('td', {}, String(w.account_id)),
        el('td', {}, `${dollars(w.amount_usd)} in ${w.label}`),
        el('td', {}, el('code', { class: 'small' }, w.to_address)),
        el('td', { class: 'small' }, w.status, el('br'), w.status_detail || ''),
        el('td', {}, ...(w.status === 'review' ? [
          el('button', { class: 'btn', type: 'button', onclick: () => reviewWithdrawal(w, true) }, 'Release'),
          el('button', { class: 'btn', type: 'button', onclick: () => reviewWithdrawal(w, false) }, 'Refuse')]
          : w.status === 'sending' && w.stuck ? [
            w.tx_url ? el('a', { href: w.tx_url, target: '_blank', rel: 'noopener', class: 'small' }, 'Check on the explorer') : '',
            w.asset !== 'sol' ? el('button', { class: 'btn', type: 'button', onclick: () => speedUp(w) }, 'Speed up') : '',
            el('button', { class: 'btn', type: 'button', onclick: () => neverLanded(w) }, 'Never landed')] : []))))) : el('p', { class: 'small muted' }, 'None.'),
      el('h3', {}, 'Top referrers'),
      r.top_referrers.length ? table(['Account', 'Code', 'Referred', 'Earned', 'Partner rate', 'Daily limit', ''], r.top_referrers.map(x => el('tr', {},
        el('td', {}, String(x.account_id)), el('td', {}, x.code), el('td', {}, String(x.referees)), el('td', {}, dollars(x.earned_usd)),
        el('td', {}, x.partner_pct === null ? '-' : `${x.partner_pct}%`),
        el('td', {}, x.daily_limit_usd === null ? 'none' : dollars(x.daily_limit_usd), x.custom_limit ? el('div', { class: 'sub' }, 'set for this account') : ''),
        el('td', {},
          el('button', { class: 'btn', type: 'button', onclick: () => partnerRate(x, r.limits.partner_max_pct) }, 'Partner rate'),
          el('button', { class: 'btn', type: 'button', onclick: () => accountLimit(x) }, 'Daily limit'),
          el('button', { class: 'btn', type: 'button', onclick: () => freeze(x) }, x.frozen ? 'Unfreeze' : 'Freeze'),
          x.frozen ? el('div', { class: 'sub' }, `frozen: ${x.frozen_reason || ''}`) : '')))) : el('p', { class: 'small muted' }, 'No referral earnings yet.'),
    );
  }
  async function refChange(what, method, path, body) {
    const reason = window.prompt(`${what}.\n\nWhy? (kept in the change log)`);
    if (reason === null) return;
    try { await api(method, path, { ...body, reason }); say('referrals-msg', `${what}: done.`, 'ok'); await loadReferrals(); } catch (err) { say('referrals-msg', err.status === 401 ? 'Your sign-in is older than 15 minutes, or ended. Sign in again.' : err.message, 'bad'); }
  }
  // The server accepts it only once the chain shows it can't land (its nonce used by another transaction, or its Solana
  // blockhash expired): "not found" on an explorer isn't enough.
  const neverLanded = w => {
    // EVM: the transaction that used its nonce, from an explorer (the server checks it). Solana: none (its history is checked).
    let replaced = null;
    if (w.asset !== 'sol') {
      replaced = window.prompt(`Never landed: paste the hash of the transaction that used this payout's nonce (from the explorer). The server checks it's the payout wallet's, at the same nonce, and mined.`);
      if (!replaced) return;
    }
    refChange(`Mark ${dollars(w.amount_usd)} in ${w.label} (${w.tx_hash}) as never landed, so it's available to withdraw again. Accepted only once the chain shows it can't land`, 'POST', `/v1/admin/referrals/withdrawals/${w.id}/never-landed`, replaced ? { replaced_by: replaced.trim() } : {});
  };
  // The same transfer at the same nonce with a higher fee, signed by the trade service: it can't pay twice.
  const speedUp = w => refChange(`Speed up ${dollars(w.amount_usd)} in ${w.label} (${w.tx_hash}): the same transfer, re-sent with a higher fee`, 'POST', `/v1/admin/referrals/withdrawals/${w.id}/speed-up`, {});
  const reviewWithdrawal = (w, approve) => refChange(`${approve ? 'Release' : 'Refuse'} ${dollars(w.amount_usd)} in ${w.label} to ${w.to_address}`, 'POST', `/v1/admin/referrals/withdrawals/${w.id}/review`, { approve });
  const freeze = x => refChange(`${x.frozen ? 'Unfreeze' : 'Freeze'} account ${x.account_id}'s referral earnings`, 'POST', `/v1/admin/referrals/${x.account_id}/frozen`, { frozen: !x.frozen });
  function saveRefLimits() {
    const f = $('ref-limits');
    const body = Object.fromEntries(['payout_daily_usd', 'user_daily_usd', 'review_usd', 'flag_daily_usd'].map(k => [k, Number(f.elements[k].value)]));
    refChange('Set the referral withdrawal limits', 'PUT', '/v1/admin/referrals/limits', body);
  }
  function accountLimit(x) {
    const v = window.prompt(`Daily withdrawal limit for ${x.code} in dollars: a number, "none" for no limit, or empty for the default (none for partners):`, x.custom_limit ? (x.daily_limit_usd === null ? 'none' : String(x.daily_limit_usd)) : '');
    if (v === null) return;
    const t = v.trim().toLowerCase();
    const body = t === 'none' ? { unlimited: true } : t === '' ? { daily_limit_usd: null } : { daily_limit_usd: Number(t) };
    refChange(`Set ${x.code}'s daily limit to ${t === 'none' ? 'none' : t === '' ? 'the default' : `$${t}`}`, 'PUT', `/v1/admin/referrals/${x.account_id}/limit`, body);
  }
  function partnerRate(x, max) {
    const pct = window.prompt(`Partner rate for ${x.code}, 0 to ${max}% (empty for the standard rate):`, x.partner_pct ?? '');
    if (pct === null) return;
    refChange(`Set ${x.code}'s partner rate to ${pct === '' ? 'standard' : `${pct}%`}`, 'PUT', `/v1/admin/referrals/${x.account_id}/partner`, { pct: pct === '' ? null : Number(pct) });
  }

  const LOADERS = { dash: () => Promise.all([loadHealth(), loadDash(), loadCrosschain().catch(err => say('xc-fees-msg', err.message, 'bad'))]), services: loadServices, tools: loadTools, accounts: () => Promise.all([loadUnmatched().catch(err => say('unmatched-msg', err.message, 'bad')), loadReferrals().catch(err => say('referrals-msg', err.message, 'bad'))]), controls: async () => {}, log: async () => {} };
  // The tab is one of these names, found in the list: a name from the address bar never picks the function itself
  // ("#constructor" used to, and threw).
  const TABS = Object.keys(LOADERS);
  let tab = (location.hash || '#dash').slice(1);
  function showTab(name) {
    const pick = TABS.find(t => t === name) || 'dash';
    tab = pick;
    for (const p of document.querySelectorAll('[data-pane]')) p.hidden = p.dataset.pane !== tab;
    for (const a of document.querySelectorAll('[data-tab]')) a.setAttribute('aria-current', a.dataset.tab === tab ? 'page' : 'false');
    LOADERS[pick]().catch(err => toast(err.message));
  }
  for (const a of document.querySelectorAll('[data-tab]')) a.addEventListener('click', e => { e.preventDefault(); history.replaceState(null, '', `#${a.dataset.tab}`); showTab(a.dataset.tab); });
  $('health-reload').addEventListener('click', () => loadHealth().catch(err => toast(err.message)));
  $('dash-days').addEventListener('change', () => loadDash().catch(err => toast(err.message)));
  $('acct-form').addEventListener('submit', e => { e.preventDefault(); say('acct-msg', ''); loadAccount($('acct-q').value.trim()).catch(err => { $('acct').replaceChildren(); say('acct-msg', err.message, 'bad'); }); });
  $('banner-form').addEventListener('submit', e => {
    e.preventDefault();
    const until = $('banner-until').value ? new Date($('banner-until').value).toISOString() : undefined;
    change('banner-msg', `Banner: "${$('banner-text').value}"`, 'PUT', '/v1/admin/banner', { text: $('banner-text').value, level: $('banner-level').value, link: $('banner-link').value || undefined, until }, loadTools);
  });
  $('banner-off').addEventListener('click', () => change('banner-msg', 'Remove the banner', 'PUT', '/v1/admin/banner', { text: '' }, loadTools));

  async function load() {
    try {
      const o = await api('GET', '/v1/admin/overview');
      $('panel').hidden = false;
      say('gate-msg', '');
      stops(o.stops); switches(o.services); prices(o.prices); agents(o.agents); log(o.log);
      regions(await api('GET', '/v1/admin/regions'));
      rewards(await api('GET', '/v1/admin/rewards'));
      forecasts(await api('GET', '/v1/admin/forecasts'));
      memeStream(await api('GET', '/v1/admin/meme-stream'));
      walletStream(await api('GET', '/v1/admin/wallet-stream'));
      showTab(tab);
    } catch (err) {
      $('panel').hidden = true;
      say('gate-msg', err.status === 403 ? 'This wallet isn\'t an admin.' : err.status === 401 ? 'Sign in with an admin wallet.' : err.message, 'bad');
    }
  }

  window.RB.onSignedIn(load);
  if (window.RB.signedIn()) load(); else say('gate-msg', 'Sign in with an admin wallet.');
})();
