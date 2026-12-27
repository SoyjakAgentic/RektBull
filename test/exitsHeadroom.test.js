/**
 * Room for exits (#217 review): reads never use up what a sale, a close, a stop-loss or a cancel needs.
 * - A provider's daily limit: other calls stop PROVIDER_EXIT_RESERVE_PCT short of it; protective calls (run inside
 *   usage.protective, however deep) are never refused by it. A provider switched off is off for every call.
 * - The per-IP request limit: protective requests (lib/protective.js) count in a bucket of their own, and the
 *   provider calls they make are protective.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

process.env.API_RATE_LIMIT_PER_MINUTE = '60';
const env = require('../src/config/env');
const usage = require('../src/providers/usage');
const settings = require('../src/admin/settings');
const { isProtective } = require('../src/lib/protective');

const limited = async (name, limit, fn) => {
  env.providerDailyLimits[name] = limit;
  try { return await fn(); } finally { delete env.providerDailyLimits[name]; }
};
const call = name => usage.track(name, async () => 'ok');

test('other calls stop short of a daily limit, keeping the reserve for exits; exits are never refused', async () => {
  await limited('t-reserve', 100, async () => {
    for (let i = 0; i < 90; i++) assert.equal(await call('t-reserve'), 'ok');
    await assert.rejects(call('t-reserve'), err => err.isProviderLimit && /except what's kept for exits/.test(err.message), 'the 91st read is refused: 10 are kept');
    for (let i = 0; i < 10; i++) assert.equal(await usage.protective(() => call('t-reserve')), 'ok');
    // At the limit and past it, an exit still goes: a daily limit is RektBull's own budget, never a reason to hold one.
    await assert.rejects(call('t-reserve'), err => err.isProviderLimit);
    for (let i = 0; i < 5; i++) assert.equal(await usage.protective(() => call('t-reserve')), 'ok');
    assert.equal(usage.countToday('t-reserve'), 105);
  });
});

test('the protective mark follows every call an exit makes, through awaits and nested functions, and nothing else', async () => {
  await limited('t-deep', 10, async () => {
    for (let i = 0; i < 9; i++) await call('t-deep');
    const deep = async () => { await new Promise(r => setTimeout(r, 5)); return Promise.all([call('t-deep'), (async () => { await null; return call('t-deep'); })()]); };
    assert.deepEqual(await usage.protective(deep), ['ok', 'ok']);
    assert.equal(usage.isProtective(), false, 'outside it, calls are ordinary again');
    await assert.rejects(call('t-deep'), err => err.isProviderLimit);
  });
});

test('PROVIDER_EXIT_RESERVE_PCT sets the reserve; 0 keeps none', async () => {
  const was = env.providerExitReservePct;
  try {
    env.providerExitReservePct = 0;
    await limited('t-zero', 5, async () => {
      for (let i = 0; i < 5; i++) await call('t-zero');
      await assert.rejects(call('t-zero'), err => err.isProviderLimit && !/kept for exits/.test(err.message));
    });
    env.providerExitReservePct = 40;
    await limited('t-forty', 10, async () => {
      for (let i = 0; i < 6; i++) await call('t-forty');
      await assert.rejects(call('t-forty'), err => err.isProviderLimit);
    });
  } finally { env.providerExitReservePct = was; }
});

test('a provider switched off in the admin panel is off for exits too: that switch is the owner\'s', async () => {
  const was = settings.get;
  settings.get = key => (key === 'provider:t-off' ? { off: true } : was.call(settings, key));
  try {
    await assert.rejects(usage.protective(() => call('t-off')), /switched off in the admin panel/);
  } finally { settings.get = was; }
});

test('which requests are protective: sales, closes, stops, cancels, stops of automatic trading, reports of an answer', () => {
  const req = (method, path, body = {}) => ({ method, path, body });
  const yes = [
    req('POST', '/v1/polymarket/orders', { side: 'SELL' }),
    req('POST', '/v1/polymarket/orders/abc/result'),
    req('POST', '/v1/polymarket/orders/abc/cancelled'),
    req('POST', '/v1/polymarket/copy/signals/7/order', { size: '10' }),
    req('POST', '/v1/polymarket/auto/stop'),
    req('POST', '/v1/polymarket/copy/follows/3/stop'),
    req('POST', '/v1/gmx/orders', { action: 'close' }),
    req('POST', '/v1/gmx/orders', { action: 'stop_loss' }),
    req('POST', '/v1/gmx/orders', { action: 'take_profit' }),
    req('POST', '/v1/gmx/orders', { action: 'cancel' }),
    req('POST', '/v1/hyperliquid/exchange', { action: { type: 'cancel', cancels: [{ a: 0, o: 1 }] } }),
    req('POST', '/v1/hyperliquid/exchange', { action: { type: 'order', orders: [{ a: 0, b: false, r: true }, { a: 0, b: false, r: true }] } }),
    req('POST', '/v1/hyperliquid/auto/revoke'),
    req('DELETE', '/v1/hyperliquid/auto/intents/x'),
    req('POST', '/v1/aster/relay', { action: 'cancel' }),
    req('POST', '/v1/aster/auto/revoke'),
    req('DELETE', '/v1/aster/auto/orders/9'),
    req('POST', '/v1/solana/orders/1/cancel'),
    req('POST', '/v1/evm/orders/cancel-all'),
    req('POST', '/v1/solana/sniper/positions/1/withdraw'),
    req('PUT', '/v1/evm/budgets/1/exits'),
    req('POST', '/v1/trading/trades', { side: 'sell' }),
    req('POST', '/v1/trading/preview', { side: 'sell' }),
    req('POST', '/v1/trading/permissions/1/revoke'),
    req('POST', '/v1/tg/perps/close'),
  ];
  const no = [
    req('GET', '/v1/polymarket/updown'),
    req('GET', '/v1/polymarket/orders/abc/result'),
    req('POST', '/v1/polymarket/orders', { side: 'BUY' }),
    req('POST', '/v1/polymarket/copy/signals/7/order', { amount_usd: '25' }),
    req('POST', '/v1/gmx/orders', { action: 'open' }),
    req('POST', '/v1/hyperliquid/exchange', { action: { type: 'order', orders: [{ a: 0, b: true, r: false }] } }),
    req('POST', '/v1/hyperliquid/exchange', { action: { type: 'order', orders: [{ a: 0, b: false, r: true }, { a: 1, b: true, r: false }] } }),
    req('POST', '/v1/hyperliquid/exchange', { action: { type: 'order', orders: [] } }),
    req('POST', '/v1/hyperliquid/entries/4/bracket'),
    req('POST', '/v1/aster/relay', { action: 'order' }),
    req('POST', '/v1/trading/trades', { side: 'buy' }),
    req('POST', '/v1/trading/preview', { side: 'sell', refresh: true }), // the page's background refresh (#249 review)
    req('POST', '/v1/admin/referrals/withdrawals/1/review'),
    req('POST', '/v1/admin/stops/1/cancel'),
    req('POST', '/mcp'),
  ];
  for (const r of yes) assert.equal(isProtective(r), true, `${r.method} ${r.path} ${JSON.stringify(r.body)}`);
  for (const r of no) assert.equal(isProtective(r), false, `${r.method} ${r.path} ${JSON.stringify(r.body)}`);
});

test('the per-IP limit: protective requests have a bucket of their own, and their provider calls are protective', async () => {
  const { createApp } = require('../src/app');
  // Paths no route answers (a 404 past the limiter), so nothing here needs a database or a sign-in.
  const marked = [];
  const real = usage.protective;
  usage.protective = fn => { marked.push(true); return real(fn); };
  const server = createApp().listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const cancel = () => fetch(`${base}/v1/test-probe/1/cancel`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  try {
    const limit = env.apiRateLimitPerMinute;
    let read = null;
    for (let i = 0; i <= limit; i++) read = await fetch(`${base}/v1/test-probe/read`);
    assert.equal(read.status, 429, 'reads past the limit are refused');
    assert.equal(marked.length, 0, 'reads are not protective');
    const exit = await cancel();
    assert.equal(exit.status, 404, 'a cancel from the same address still gets through (to a route that isn\'t there)');
    assert.equal(marked.length, 1, 'and it runs protective');
    let last = null;
    for (let i = 0; i < limit; i++) last = await cancel();
    assert.equal(last.status, 429, 'protective requests have a limit of their own');
  } finally { usage.protective = real; server.close(); }
});
