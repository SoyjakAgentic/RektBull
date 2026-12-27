/**
 * A token's warning signs (tokenSignals), with GeckoTerminal and GoPlus as stand-ins: the signs on new and trending
 * pools, and GoPlus's flags for one token (never caching a miss). Used by the meme picks, Launches and the token page.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

Object.assign(process.env, { JWT_SECRET: 'test', NEW_WALLET_CHECK_CHAINS: '' });
const gt = require('../src/providers/geckoterminal');
const tokenRisk = require('../src/services/tokenRisk');
const tokenSignals = require('../src/services/tokenSignals');
const cache = require('../src/lib/cache');

const NOW = Date.now();
const POOL = (sym, extra) => ({ pool: '0xpool' + sym, name: `${sym} / WETH`, dex: 'aerodrome', token: { address: '0x' + sym.charCodeAt(0).toString(16).padStart(2, '0').repeat(20), symbol: sym, name: sym + ' Token' }, quote: 'WETH', price_usd: 1, change_24h_pct: 5, change_1h_pct: 0, volume_24h_usd: 1e6, liquidity_usd: 5e5, fdv_usd: 1e7, market_cap_usd: null, created_at: new Date(NOW - 90 * 86400000).toISOString(), buys_24h: 300, sells_24h: 250, buyers_24h: 100, sellers_24h: 90, ...extra });

test('tokens: the warning signs a pool\'s own trading shows', async () => {
  gt.pools = async () => [
    POOL('A'),
    POOL('B', { created_at: new Date(NOW - 3 * 3600000).toISOString(), liquidity_usd: 9000, buys_24h: 120, sells_24h: 0, change_24h_pct: 900 }),
    POOL('A', { pool: '0xsecondpool' }),
  ];
  const r = await tokenSignals.tokens({ list: 'new', chain: 'base' });
  assert.deepEqual(r.tokens.map(t => t.token.symbol), ['A', 'B'], 'one row per token');
  assert.deepEqual(r.tokens[0].signals, []);
  assert.deepEqual(r.tokens[1].signals.map(s => s.text), ['Pool opened 3 hours ago', 'Liquidity $9K: a large sale moves the price a lot', '120 buys and no sells in 24 hours: a common sign of a token that can\'t be sold (a pattern, not proof)', 'Up 900% in 24 hours']);
  assert.equal(r.tokens[1].check, `/safety?chain=base&token=${r.tokens[1].token.address}`);
  assert.match(r.note, /most scams start/);
  gt.pools = async () => { throw Object.assign(new Error('Request failed with status code 429'), { response: { status: 429 } }); };
  await assert.rejects(tokenSignals.tokens({ list: 'trending', chain: 'base' }), /GeckoTerminal didn't answer \(its free plan is busy\)/);
});

test('flags: GoPlus\'s flags for one token, cached; a miss is never cached', async () => {
  cache._memory.clear();
  let calls = 0;
  tokenRisk.goplus = async () => { calls++; return calls === 1 ? { not_checked: 'GoPlus: rate limited' } : { honeypot: true, sell_tax_pct: 35, buy_tax_pct: 0, mintable: false, proxy: true, holder_count: 40, top10_people_pct: 80, lp_locked_pct: 0 }; };
  const token = '0x' + 'cd'.repeat(20);
  assert.deepEqual(await tokenSignals.flags({ chain: 'base', token }), { chain: 'base', token, not_checked: 'GoPlus: rate limited' });
  const f = await tokenSignals.flags({ chain: 'base', token });
  assert.deepEqual(f.flags.map(x => x.level), ['bad', 'bad', 'warn', 'warn']);
  assert.match(f.flags[0].text, /honeypot/);
  assert.match(f.flags[1].text, /35% to sell/);
  await tokenSignals.flags({ chain: 'base', token });
  assert.equal(calls, 2, 'the answer was cached; the miss wasn\'t');
  assert.match((await tokenSignals.flags({ chain: 'solana', token: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v' })).not_checked, /quick check covers Solana/);
});

