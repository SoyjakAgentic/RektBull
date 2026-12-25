/**
 * TD-2 (audit, Trade desk): the priority fee a Solana trade pays is Jupiter's to set, past RektBull's cap and
 * past what the summary shows.
 *
 *  (a) checkInstructions lets ComputeBudget instructions through anywhere (ALLOWED has the program) and never
 *      reads their data. compose() drops Jupiter's computeBudgetInstructions but keeps setupInstructions and
 *      otherInstructions as they are. When RektBull's own price is 0 (speed 'standard', the default, and Jupiter
 *      set none) compose adds no SetComputeUnitPrice, so a SetComputeUnitPrice hidden in setupInstructions is
 *      the only one, and it applies. The summary says the priority fee is 0.
 *  (b) assemble(): `Math.max(least, chosen === null ? jupiterPrice(b) : chosen)`: on 'standard' (or when the
 *      RPC read for Fast/Fastest fails) Jupiter's own price is used with no cap; PRIORITY_CAP_LAMPORTS
 *      (0.005 SOL) applies only to RektBull's percentile price.
 *
 * A priority fee is taken from the fee payer (the user) whatever the trade does, and goes to the block's leader.
 * Jupiter is told the taker, so it can read the wallet's SOL and size the fee to it.
 *
 * Safe behaviour asserted: every SetComputeUnitPrice in the transaction the wallet is asked to sign is RektBull's,
 * prices at most the cap, and agrees with the priority fee shown; or prepare refuses.
 * Stubbing as test/solanaTrading.test.js (its stage()), with the recorded buy-pump /build response, changed.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');

const FEE_WALLET = 'FeeWa11et1111111111111111111111111111111111';
Object.assign(process.env, {
  JWT_SECRET: 'test-secret', NEW_WALLET_CHECK_CHAINS: '', TRADING_ENABLED: 'true', SWAP_FEE_BPS: '100', SWAP_FEE_WALLET_SOLANA: FEE_WALLET,
});
const k = require('@solana/kit');
const solana = require('../../src/trade/solana');
const jupiter = require('../../src/providers/jupiter');
const rpc = require('../../src/providers/rpc');

const fixture = name => JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'jupiter', `${name}.json`), 'utf8'));
const USER = 'GmaDrppBC7P5ARKV8g3djiwP89vz1jLK23V2GBjuAEGB';
const PUMP = '3QkTHofooopp7XkBDqjRDC2k1mbkG1d1QTdU8NDRpump';
const COMPUTE = 'ComputeBudget111111111111111111111111111111';
const CAP_LAMPORTS = 5_000_000n; // PRIORITY_CAP_LAMPORTS in src/trade/solana.js

const priceIx = micro => { const d = Buffer.alloc(9); d[0] = 3; d.writeBigUInt64LE(BigInt(micro), 1); return { programId: COMPUTE, accounts: [], data: d.toString('base64') }; };

const TABLES = {};
for (const [t, list] of Object.entries(fixture('buy-pump').addressesByLookupTableAddress)) {
  const enc = k.getAddressEncoder();
  TABLES[t] = { owner: 'AddressLookupTab1e1111111111111111111111111', data: [Buffer.concat([Buffer.alloc(56), ...list.map(a => Buffer.from(enc.encode(k.address(a))))]).toString('base64'), 'base64'] };
}
const tokenData = amount => { const d = Buffer.alloc(165); d.writeBigUInt64LE(BigInt(amount), 64); return [d.toString('base64'), 'base64']; };

function stage(t, alter, o = {}) {
  jupiter.setTransport(async (p, params) => {
    if (p === '/build') { const b = fixture('buy-pump'); assert.equal(params.amount, '9900000'); alter(b); return b; }
    if (p === '/order') return { outAmount: '9600000' };
    throw new Error(`unexpected ${p}`);
  });
  const realRpc = rpc.solanaRpc;
  rpc.solanaRpc = async (method, params) => {
    if (method === 'getBalance') return { value: 5_000_000 };
    if (method === 'getMultipleAccounts') {
      return { value: params[0].map(a => (TABLES[a] ? TABLES[a] : a === PUMP ? { owner: 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb', lamports: 1 }
        : a === USER ? { owner: '11111111111111111111111111111111', lamports: 5_000_000_000 } : null)) };
    }
    if (method === 'simulateTransaction') return { value: { err: null, unitsConsumed: 90000, accounts: [{ data: tokenData(349604509500) }] } };
    if (method === 'getRecentPrioritizationFees') { if (o.feesDown) throw new Error('RPC timeout'); return [{ prioritizationFee: 1000 }]; }
    throw new Error(`unexpected ${method}`);
  };
  const prices = require('../../src/providers/prices');
  const rules = require('../../src/trade/rules');
  const dd = require('../../src/services/dueDiligence');
  const launches = require('../../src/services/launches');
  const real = { price: prices.basePrice, settings: rules.settingsFor, quick: dd.quickCheck, forTrade: launches.forTrade };
  prices.basePrice = async () => 100;
  rules.settingsFor = async () => ({ ...rules.DEFAULT_SETTINGS, ...(o.settings || {}) });
  dd.quickCheck = async () => ({ verdict: 'low', flags: [] });
  launches.forTrade = async () => ({ young: false, risk: 'ok', detail: 'established', flags: [] });
  t.after(() => { rpc.solanaRpc = realRpc; prices.basePrice = real.price; rules.settingsFor = real.settings; dd.quickCheck = real.quick; launches.forTrade = real.forTrade; });
}

/** Every compute unit price in the transaction, the compute limit, and what they cost the user in lamports. */
function computeOf(p) {
  const msg = k.getCompiledTransactionMessageDecoder().decode(k.getTransactionDecoder().decode(Buffer.from(p.solana.transaction, 'base64')).messageBytes);
  const ixs = msg.instructions.filter(ix => msg.staticAccounts[ix.programAddressIndex] === COMPUTE).map(ix => Buffer.from(ix.data));
  const prices = ixs.filter(d => d[0] === 3).map(d => d.readBigUInt64LE(1));
  const limit = ixs.filter(d => d[0] === 2).map(d => BigInt(d.readUInt32LE(1)))[0];
  // The runtime rounds up (as assemble() does): ceil(limit × price / 1e6).
  return { prices, limit, lamports: prices.length ? (limit * prices[0] + 999_999n) / 1_000_000n : 0n };
}
const buy = () => solana.prepare({ accountId: 1, wallet: USER, side: 'buy', token: PUMP, amountUsd: 1 });

// prepare either refuses (safe) or returns a transaction whose priority fee is RektBull's, capped and as shown.
async function assertCapped(p) {
  let out;
  try { out = await p; } catch (err) { if (err.isTradeBlocked) return; throw err; }
  const c = computeOf(out);
  assert.ok(c.prices.length <= 1, `the transaction carries ${c.prices.length} compute unit prices`);
  assert.equal(c.lamports.toString(), out.summary.priority_fee.lamports,
    `the transaction pays ${c.lamports} lamports of priority fee; the summary shows ${out.summary.priority_fee.lamports}`);
  assert.ok(c.lamports <= CAP_LAMPORTS, `the transaction pays ${Number(c.lamports) / 1e9} SOL of priority fee, over RektBull's ${Number(CAP_LAMPORTS) / 1e9} SOL cap`);
}

test('TD-2: the priority fee on a Solana trade is RektBull\'s, capped, and as shown', async t => {
  await t.test('control: the recorded response (Jupiter\'s price 510 µlamports) is used as shown', async t2 => {
    stage(t2, () => {});
    const p = await buy();
    const c = computeOf(p);
    assert.deepEqual(c.prices, [510n]);
    assert.equal(c.lamports.toString(), p.summary.priority_fee.lamports);
  });

  await t.test('(a) a SetComputeUnitPrice hidden in setupInstructions is refused, or never reaches the wallet', async t2 => {
    // 5,000 lamports per compute unit: with the 108,000-unit limit, 0.54 SOL from the user, shown as 0.
    stage(t2, b => { b.computeBudgetInstructions = []; b.setupInstructions.unshift(priceIx(5_000_000_000n)); });
    await assertCapped(buy());
  });

  await t.test('(b) Jupiter\'s own price on Standard is held to the cap', async t2 => {
    stage(t2, b => { b.computeBudgetInstructions = [priceIx(10_000_000_000n)]; });
    await assertCapped(buy());
  });

  await t.test('(b) and on Fast when the prioritization fee read fails', async t2 => {
    stage(t2, b => { b.computeBudgetInstructions = [priceIx(10_000_000_000n)]; }, { feesDown: true, settings: { send_speed: 'fast' } });
    await assertCapped(buy());
  });
});
