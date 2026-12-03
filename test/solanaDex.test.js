/**
 * The DEX venues a Solana budget copies onto (src/trade/solanaDex.js), on real swaps captured from mainnet, one per
 * venue (test/fixtures/solanaDexSwaps.json, the same transactions as the program's tests' pools): each swap found in
 * its pool, with its side and the trader's accounts; the copy with the budget's accounts in their place, its optional
 * referrer dropped and its amounts written afresh in each venue's own layout; turned around only where the venue's
 * swap allows it; a pool read as the program reads it.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const dex = require('../src/trade/solanaDex');
const { WSOL } = require('../src/trade/solanaOrderProgram');
const { encode: b58 } = require('../src/lib/base58');

const fx = require('./fixtures/solanaDexSwaps.json');
const pools = require('../solana/programs/rektbull-orders/tests/dex_pools.json');
const addr = () => b58(crypto.randomBytes(32));
const u64 = (b, o) => b.readBigUInt64LE(o);
const SIDES = { raydium_amm: 'buy', raydium_cpmm: 'sell', raydium_clmm: 'sell', raydium_launchlab: 'sell', orca_whirlpool: 'sell', meteora_dlmm: 'buy', meteora_damm_v2: 'sell', meteora_dbc: 'buy' };

test('each venue\'s real swap is found in its pool, with its side, its trader and their accounts for the coin and wrapped SOL', () => {
  assert.deepEqual(Object.keys(fx).sort(), dex.VENUES.map(v => v.name).sort(), 'one captured swap per venue');
  for (const [name, x] of Object.entries(fx)) {
    const tx = dex.fromRpc(x.tx);
    const hit = dex.swapsIn(tx, x.coin).find(s => s.pool === x.pool);
    assert.ok(hit, `${name}: found`);
    assert.equal(hit.venue, name);
    assert.equal(hit.side, SIDES[name], `${name}: the side`);
    const t = hit.template;
    assert.equal(tx.tokenAccounts.get(t.accounts[t.coinAt].address).mint, x.coin, `${name}: the trader's coin account`);
    const wsolMint = tx.tokenAccounts.get(t.accounts[t.wsolAt].address)?.mint;
    assert.ok(wsolMint === WSOL || wsolMint === undefined, `${name}: the trader's wrapped-SOL account (or one opened and closed in the transaction)`);
    // Only that wallet's own trade, when one is named: the owner of its coin account.
    const owner = tx.tokenAccounts.get(t.accounts[t.coinAt].address).owner;
    assert.equal(dex.swapsIn(tx, x.coin, { trader: owner }).filter(s => s.pool === x.pool).length, 1);
    assert.equal(dex.swapsIn(tx, x.coin, { trader: addr() }).length, 0, `${name}: not someone else's`);
    // Another coin, or a failed transaction: nothing.
    assert.equal(dex.swapsIn(tx, addr()).length, 0);
    assert.equal(dex.swapsIn({ ...tx, failed: true }, x.coin).length, 0);
  }
});

test('the copy takes the budget\'s accounts in the trader\'s place, drops a referrer, and writes its amounts in each venue\'s layout', () => {
  const transit = addr(); const transitCoin = addr(); const transitWsol = addr();
  for (const [name, x] of Object.entries(fx)) {
    const t = dex.swapsIn(dex.fromRpc(x.tx), x.coin).find(s => s.pool === x.pool).template;
    const out = dex.rebuild(t, { side: t.side, transit, transitCoin, transitWsol, amount: 123_456n, minOut: 789n });
    const v = dex.byName.get(name);
    assert.equal(out.programId, v.program);
    assert.equal(out.accounts.length, t.accounts.length, `${name}: the same accounts, in place`);
    assert.equal(out.accounts[t.traderAt].pubkey, transit);
    assert.equal(out.accounts[t.coinAt].pubkey, transitCoin);
    assert.equal(out.accounts[t.wsolAt].pubkey, transitWsol);
    for (const i of [t.traderAt, t.coinAt, t.wsolAt]) assert.ok(out.accounts[i].isWritable && !out.accounts[i].isSigner);
    const original = new Set([t.traderAt, t.coinAt, t.wsolAt].map(i => t.accounts[i].address));
    assert.ok(out.accounts.every(a => !original.has(a.pubkey)), `${name}: none of the trader's accounts left`);
    assert.ok(out.accounts.every(a => !a.isSigner), 'nothing signs but transit, which the program signs for');
    // Still one of the venue's single-pool swaps, in the same pool.
    const s = dex.swapOf(out.programId, out.data);
    assert.ok(s, `${name}: a swap the program allows`);
    assert.equal(out.accounts[s.poolIndex].pubkey, x.pool);
    // Exact in: the amount and the least out, right after the id.
    const at = name === 'raydium_amm' ? 1 : 8;
    assert.equal(u64(out.data, at), 123_456n, `${name}: the amount`);
    assert.equal(u64(out.data, at + 8), 789n, `${name}: the least out`);
  }
  // Referrers and host fees: none.
  for (const [name, i] of [['meteora_dlmm', 9], ['meteora_damm_v2', 11], ['meteora_dbc', 12]]) {
    const t = dex.swapsIn(dex.fromRpc(fx[name].tx), fx[name].coin).find(s => s.pool === fx[name].pool).template;
    const out = dex.rebuild(t, { side: t.side, transit, transitCoin, transitWsol, amount: 1n, minOut: 1n });
    assert.equal(out.accounts[i].pubkey, dex.byName.get(name).program, `${name}: its optional referrer is "none"`);
  }
});

test('each venue\'s own data: exact in, price limits that let it fill, the side on a launchpad and on Whirlpools', () => {
  const tpl = name => dex.swapsIn(dex.fromRpc(fx[name].tx), fx[name].coin).find(s => s.pool === fx[name].pool).template;
  const args = side => ({ side, transit: addr(), transitCoin: addr(), transitWsol: addr(), amount: 5n, minOut: 3n });
  // Raydium AMM v4: swap_base_in (16 in the short form).
  assert.equal(dex.rebuild(tpl('raydium_amm'), args('buy')).data[0], 16);
  assert.equal(dex.rebuild(tpl('raydium_amm'), args('buy')).data.length, 17);
  // CPMM: always swap_base_input.
  assert.ok(dex.rebuild(tpl('raydium_cpmm'), args('sell')).data.subarray(0, 8).equals(dex.D.swapBaseInput));
  // CLMM: no price limit (0), the amount is the input.
  const clmm = dex.rebuild(tpl('raydium_clmm'), args('sell')).data;
  assert.ok(clmm.subarray(24, 40).equals(Buffer.alloc(16)));
  assert.equal(clmm[40], 1);
  // Whirlpools: selling the coin (token a) is a to b, with the lowest price limit; buying it, b to a and the highest.
  const wp = tpl('orca_whirlpool');
  const sell = dex.rebuild(wp, args('sell')).data;
  assert.equal(sell[41], 1, 'a to b');
  assert.equal(sell.readBigUInt64LE(24) + (sell.readBigUInt64LE(32) << 64n), dex.MIN_SQRT_PRICE);
  assert.equal(sell[40], 1, 'the amount is the input');
  // LaunchLab: the side is the instruction; no share fee.
  const ll = tpl('raydium_launchlab');
  assert.ok(dex.rebuild(ll, args('sell')).data.subarray(0, 8).equals(dex.D.sellExactIn));
  assert.ok(dex.rebuild(dex.turned(ll), args('buy')).data.subarray(0, 8).equals(dex.D.buyExactIn));
  assert.equal(u64(dex.rebuild(ll, args('sell')).data, 24), 0n);
  // DAMM v2 and DBC: swap (the original was swap2).
  assert.ok(dex.rebuild(tpl('meteora_damm_v2'), args('sell')).data.subarray(0, 8).equals(dex.D.swap));
  assert.ok(dex.rebuild(tpl('meteora_dbc'), args('buy')).data.subarray(0, 8).equals(dex.D.swap));
  // A template is used only in its own direction.
  assert.throws(() => dex.rebuild(tpl('raydium_amm'), args('sell')), /is a buy, not a sell/);
});

test('turned around only where the swap allows it: AMM v4, CPMM, LaunchLab, DAMM v2 and DBC; never CLMM, Whirlpools or DLMM', () => {
  for (const [name, x] of Object.entries(fx)) {
    const t = dex.swapsIn(dex.fromRpc(x.tx), x.coin).find(s => s.pool === x.pool).template;
    const u = dex.turned(t);
    if (['raydium_clmm', 'orca_whirlpool', 'meteora_dlmm'].includes(name)) { assert.equal(u, null, `${name}: its price ranges depend on the direction`); continue; }
    assert.ok(u, name);
    assert.notEqual(u.side, t.side);
    assert.equal(u.accounts[u.coinAt].address, t.accounts[t.coinAt].address, `${name}: the same coin account, in its new place`);
    assert.equal(u.accounts[u.wsolAt].address, t.accounts[t.wsolAt].address);
    assert.deepEqual(dex.turned(u).accounts, t.accounts, `${name}: turned twice is the original`);
  }
  // CPMM: its vaults, token programs and mints trade places with its accounts.
  const cp = dex.swapsIn(dex.fromRpc(fx.raydium_cpmm.tx), fx.raydium_cpmm.coin)[0].template;
  const cu = dex.turned(cp);
  for (const [i, j] of [[4, 5], [6, 7], [8, 9], [10, 11]]) assert.equal(cu.accounts[i].address, cp.accounts[j].address);
});

test('a template naming its trader anywhere else is refused, and a pool is read as the program reads it', () => {
  const t = dex.swapsIn(dex.fromRpc(fx.raydium_cpmm.tx), fx.raydium_cpmm.coin)[0].template;
  const bad = { ...t, accounts: t.accounts.map((a, i) => (i === 1 ? { ...t.accounts[t.traderAt] } : a)) };
  assert.throws(() => dex.rebuild(bad, { side: t.side, transit: addr(), transitCoin: addr(), transitWsol: addr(), amount: 1n, minOut: 1n }), /names its trader/);
  for (const [name, p] of Object.entries(pools)) {
    const v = dex.byName.get(name);
    const account = { owner: p.owner, data: Buffer.from(p.data, 'base64') };
    const sides = dex.poolSides(v, account, p.coin);
    assert.equal(sides.wsolVault, p.wsol_vault, `${name}: its wrapped-SOL vault`);
    assert.match(dex.poolSides(v, account, addr()).refused, /isn't (a pool of this coin|this coin's own curve)/);
    assert.match(dex.poolSides(v, { ...account, owner: addr() }, p.coin).refused, /isn't .*'s/);
    assert.match(dex.poolSides(v, account, WSOL).refused, /wrapped SOL isn't a coin/);
  }
});
