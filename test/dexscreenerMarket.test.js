/**
 * DexScreener's market read: it lists every pair a token is in, either side, and a pair's price is its base token's.
 * The price, value and change are read only from a pair where the token is the base. No network.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test';
const env = require('../src/config/env');
env.databaseUrl = '';

const axios = require('axios');
const dexscreener = require('../src/providers/dexscreener');

const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const WSOL = 'So11111111111111111111111111111111111111112';
const USDT = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';
const pair = (base, quote, address, liquidity, priceUsd, extra = {}) => ({
  chainId: 'solana', dexId: 'raydium', pairAddress: address, liquidity: { usd: liquidity }, volume: { h24: 10 }, priceUsd: String(priceUsd),
  baseToken: { address: base.address, name: base.name, symbol: base.symbol }, quoteToken: { address: quote.address, name: quote.name, symbol: quote.symbol },
  marketCap: extra.marketCap ?? null, fdv: extra.fdv ?? null, priceChange: { h24: extra.change ?? 0 },
});
const T = { usdc: { address: USDC, name: 'USD Coin', symbol: 'USDC' }, sol: { address: WSOL, name: 'Wrapped SOL', symbol: 'SOL' }, usdt: { address: USDT, name: 'Tether', symbol: 'USDT' } };

test('DexScreener market: a quote-side pair never gives the token another token\'s price', async t => {
  const saved = axios.get;
  t.after(() => { axios.get = saved; });

  await t.test('the most liquid pair where the token is the base is the one priced and charted', async () => {
    axios.get = async () => ({ data: { pairs: [
      pair(T.sol, T.usdc, 'SolUsdcPooL1111111111111111111111111111111', 5000000, 150, { marketCap: 70e9, change: 4 }),
      pair(T.usdc, T.usdt, 'UsdcUsdtPooL111111111111111111111111111111', 20000, 1.0001, { marketCap: 9e9, change: 0.01 }),
    ] } });
    const m = await dexscreener.market('solana', USDC);
    assert.equal(m.price_usd, 1.0001, 'USDC\'s price, not SOL\'s');
    assert.equal(m.market_cap_usd, 9e9);
    assert.equal(m.change_24h_pct, 0.01);
    assert.equal(m.main_pair.address, 'UsdcUsdtPooL111111111111111111111111111111');
    assert.equal(m.main_pair.quote, 'USDT');
    assert.equal(m.token_symbol, 'USDC');
    assert.equal(m.pairs, 2); assert.equal(m.liquidity_usd_total, 5020000, 'liquidity still counts every pair');
    assert.equal(m.price_note, undefined);
  });

  await t.test('only quote-side pairs: no price, saying why; the pool and name still read', async () => {
    axios.get = async () => ({ data: { pairs: [pair(T.sol, T.usdc, 'SolUsdcPooL1111111111111111111111111111111', 5000000, 150, { marketCap: 70e9, change: 4 })] } });
    const m = await dexscreener.market('solana', USDC);
    assert.equal(m.price_usd, null); assert.equal(m.market_cap_usd, null); assert.equal(m.change_24h_pct, null);
    assert.match(m.price_note, /only as the quote side/);
    assert.equal(m.main_pair.address, 'SolUsdcPooL1111111111111111111111111111111');
    assert.equal(m.main_pair.quote, 'SOL', 'the other side of the pair, as seen from the token');
    assert.equal(m.token_symbol, 'USDC');
  });

  await t.test('Solana compares exactly (base58 is case-sensitive); EVM case-insensitively', async () => {
    axios.get = async () => ({ data: { pairs: [pair({ ...T.usdc, address: USDC.toLowerCase() }, T.sol, 'LowerPooL111111111111111111111111111111111', 100, 9)] } });
    assert.equal((await dexscreener.market('solana', USDC)).price_usd, null, 'a different-case mint is another token');
    const TOKEN = '0x' + 'ab'.repeat(20);
    axios.get = async () => ({ data: { pairs: [{ ...pair({ address: TOKEN.toUpperCase().replace('0X', '0x'), name: 'T', symbol: 'T' }, { address: '0x' + '42'.repeat(20), name: 'WETH', symbol: 'WETH' }, '0x' + 'cd'.repeat(20), 100, 2), chainId: 'base' }] } });
    assert.equal((await dexscreener.market('base', TOKEN)).price_usd, 2);
  });
});
