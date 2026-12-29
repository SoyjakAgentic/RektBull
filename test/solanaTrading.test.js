/**
 * Solana trades the user signs (trade/solana.js), on real Jupiter /build
 * responses recorded from mainnet (test/fixtures/jupiter, 15 November 2026:
 * a pump.fun curve buy and sale, and a four-hop shared-accounts route), with
 * the RPC, prices and RektBull's other checks played by stand-ins. The flow
 * through the API runs against Postgres when TEST_DATABASE_URL is set.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');

const DB = process.env.TEST_DATABASE_URL;
const FEE_WALLET = 'FeeWa11et1111111111111111111111111111111111';
Object.assign(process.env, {
  JWT_SECRET: 'test-secret', TRADING_ENABLED: 'true', SWAP_FEE_BPS: '100',
  SWAP_FEE_WALLET_SOLANA: FEE_WALLET, ...(DB ? { DATABASE_URL: DB } : {}),
});
const k = require('@solana/kit');
const solana = require('../src/trade/solana');
const jupiter = require('../src/providers/jupiter');
const rpc = require('../src/providers/rpc');

const fixture = name => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'jupiter', `${name}.json`), 'utf8'));
const USER = 'GmaDrppBC7P5ARKV8g3djiwP89vz1jLK23V2GBjuAEGB'; // the taker the fixtures were built for (a test-only key)
const PUMP = '3QkTHofooopp7XkBDqjRDC2k1mbkG1d1QTdU8NDRpump';
const JUP = 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN';
const WSOL = solana.WSOL;
const OTHER = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const TERMS = { 'buy-pump': [WSOL, PUMP, 9900000], 'sell-pump': [PUMP, WSOL, 353134691175], 'buy-shared': [WSOL, JUP, 99000000] };
const check = (b, name, over = {}) => { const [inputMint, outputMint, amount] = TERMS[name]; return solana.checkInstructions(b, { wallet: USER, inputMint, outputMint, amount, slippageBps: 100, ...over }); };
const refused = async (p, why) => assert.rejects(p, err => err.isTradeBlocked && err.message.includes(why), why);

/** Changes the swap's data in place: field at offset after the discriminator (and the shared route's id). */
function patchSwap(b, fn) {
  const d = Buffer.from(b.swapInstruction.data, 'base64');
  const o = d.subarray(0, 8).equals(solana.ROUTE_V2) ? 8 : 9;
  fn(d, o);
  b.swapInstruction.data = d.toString('base64');
}

test('Jupiter\'s instructions: both swap shapes read, and their terms', async () => {
  for (const name of Object.keys(TERMS)) {
    const b = fixture(name);
    const t = await check(b, name);
    assert.equal(t.quotedOut, BigInt(b.outAmount), name);
    assert.equal(t.minOut, BigInt(b.outAmount) * 9900n / 10000n, `${name}: 1% slippage`);
    assert.equal(t.slippageBps, 100);
    const dstMint = TERMS[name][1];
    assert.equal(t.destination, await solana.ata(USER, t.destinationProgram, dstMint), `${name}: the output goes to the user's own token account`);
  }
});

test('Jupiter\'s instructions: anything beyond the swap asked for is refused', async () => {
  const cases = [
    ['buy-pump', b => patchSwap(b, (d, o) => d.writeBigUInt64LE(1n, o)), 'a swap of 1'],
    ['buy-shared', b => patchSwap(b, (d, o) => d.writeBigUInt64LE(1n, o)), 'a swap of 1'],
    ['buy-pump', b => patchSwap(b, (d, o) => d.writeUInt16LE(5000, o + 16)), '50% slippage'],
    ['buy-pump', b => patchSwap(b, (d, o) => d.writeUInt16LE(100, o + 18)), 'a fee taken inside the swap'],
    ['buy-shared', b => patchSwap(b, (d, o) => d.writeUInt16LE(50, o + 20)), 'a fee taken inside the swap'],
    ['buy-pump', b => patchSwap(b, d => { d[0] ^= 1; }), 'a kind of Jupiter swap'],
    ['buy-pump', b => { b.swapInstruction.accounts[2].pubkey = OTHER; }, 'an account that isn\'t yours'],
    ['buy-shared', b => { b.swapInstruction.accounts[5].pubkey = OTHER; }, 'an account that isn\'t yours'],
    ['buy-pump', b => { b.swapInstruction.accounts[7].pubkey = OTHER; }, 'the output sent to another account'],
    ['buy-pump', b => { b.swapInstruction.accounts[4].pubkey = JUP; }, 'a swap of different tokens'],
    ['buy-pump', b => { b.swapInstruction.programId = 'JUP4Fb2cqiRUcaTHdrPC8h2gNsA2ETXiPDD33WcGuJB'; }, 'a call to JUP4'],
    ['buy-pump', b => { b.otherInstructions.push({ programId: 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr', accounts: [], data: '' }); }, 'a call to Memo'],
    ['buy-pump', b => { b.setupInstructions.push({ programId: k.address('11111111111111111111111111111111'), accounts: [{ pubkey: USER, isSigner: true, isWritable: true }, { pubkey: OTHER, isSigner: false, isWritable: true }], data: Buffer.from('0200000040420f0000000000', 'hex').toString('base64') }); }, 'a SOL transfer other than wrapping'],
    ['buy-pump', b => { b.setupInstructions.push({ programId: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', accounts: [{ pubkey: OTHER, isSigner: false, isWritable: true }, { pubkey: OTHER, isSigner: false, isWritable: true }, { pubkey: USER, isSigner: true, isWritable: false }], data: Buffer.from('030100000000000000', 'hex').toString('base64') }); }, 'a token instruction'],
    ['buy-pump', b => { b.cleanupInstruction.accounts[1].pubkey = OTHER; }, 'a token instruction'],
    ['buy-pump', b => { b.setupInstructions[0].accounts[2].pubkey = OTHER; }, 'a token account for someone else'],
    ['buy-pump', b => { b.swapInstruction.accounts.push({ pubkey: OTHER, isSigner: true, isWritable: false }); }, 'a signer other than your wallet'],
    ['buy-pump', b => { b.tipInstruction = { programId: '11111111111111111111111111111111', accounts: [], data: '' }; }, 'a tip instruction'],
    ['buy-pump', b => { b.otherInstructions.push({ ...b.swapInstruction }); }, 'a second Jupiter instruction'],
    ['buy-pump', b => { b.outAmount = String(BigInt(b.outAmount) + 1n); }, 'doesn\'t match its quote'],
  ];
  for (const [name, change, why] of cases) {
    const b = fixture(name);
    change(b);
    await refused(check(b, name), why);
  }
  await refused(check(fixture('buy-pump'), 'buy-pump', { wallet: OTHER }), 'signer other than your wallet');
});

test('the lookup tables must hold, onchain, what Jupiter says they hold', async t => {
  stage(t);
  for (const name of Object.keys(TERMS)) await solana.checkLookupTables(fixture(name));
  const b = fixture('buy-shared');
  const [table] = Object.keys(b.addressesByLookupTableAddress);
  b.addressesByLookupTableAddress[table][3] = OTHER;
  await refused(solana.checkLookupTables(b), 'doesn\'t hold what Jupiter said');
  const c = fixture('buy-shared');
  c.addressesByLookupTableAddress['3JF3sEqM796hk5WFqA6EtmEwJQ9quALszsfJyvXNQKy3'] = [OTHER];
  await refused(solana.checkLookupTables(c), 'isn\'t one onchain');
});

test('the transaction: version 0, the user pays and signs, the fee transfer last, within 1,232 bytes', () => {
  for (const name of Object.keys(TERMS)) {
    const b = fixture(name);
    const out = solana.compose({ wallet: USER, b, fee: { wallet: FEE_WALLET, lamports: 99000n }, units: 300000, microLamports: 5000 });
    assert.ok(out.bytes <= 1232, `${name}: ${out.bytes} bytes`);
    const tx = k.getTransactionDecoder().decode(Buffer.from(out.transaction, 'base64'));
    const msg = k.getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
    assert.equal(msg.version, 0);
    assert.equal(msg.header.numSignerAccounts, 1, `${name}: one signer`);
    assert.equal(msg.staticAccounts[0], USER, `${name}: the user pays`);
    const ixs = msg.instructions;
    const program = ix => msg.staticAccounts[ix.programAddressIndex];
    assert.equal(program(ixs[0]), 'ComputeBudget111111111111111111111111111111');
    assert.deepEqual([...ixs[0].data], [2, ...Buffer.from(Uint32Array.of(300000).buffer)], 'the compute limit');
    const last = ixs[ixs.length - 1];
    assert.equal(program(last), '11111111111111111111111111111111');
    assert.equal(Buffer.from(last.data).readUInt32LE(0), 2, 'a transfer');
    assert.equal(Buffer.from(last.data).readBigUInt64LE(4), 99000n);
    assert.equal(ixs.filter(ix => program(ix) === solana.P.jupiter).length, 1, `${name}: one Jupiter swap`);
    // Jupiter's own compute budget instructions are replaced by RektBull's: one limit, one price.
    assert.equal(ixs.filter(ix => program(ix) === 'ComputeBudget111111111111111111111111111111').length, 2);
  }
  const none = solana.compose({ wallet: USER, b: fixture('buy-pump'), fee: null, units: 300000, microLamports: 0 });
  const msg = k.getCompiledTransactionMessageDecoder().decode(k.getTransactionDecoder().decode(Buffer.from(none.transaction, 'base64')).messageBytes);
  assert.notEqual(msg.staticAccounts[msg.instructions[msg.instructions.length - 1].programAddressIndex], '11111111111111111111111111111111', 'no fee wallet: no transfer');
});

/* ── prepare(), with every outside call played by a stand-in ── */

/** The lookup tables in the recorded responses, as their accounts hold them onchain (a 56-byte header, then the addresses). */
const TABLES = {};
for (const name of Object.keys(TERMS)) {
  for (const [t, list] of Object.entries(fixture(name).addressesByLookupTableAddress)) {
    const enc = k.getAddressEncoder();
    TABLES[t] = { owner: 'AddressLookupTab1e1111111111111111111111111', data: [Buffer.concat([Buffer.alloc(56), ...list.map(a => Buffer.from(enc.encode(k.address(a))))]).toString('base64'), 'base64'] };
  }
}

/** A token account's raw data holding `amount` (the amount is at byte 64). */
const tokenData = amount => { const d = Buffer.alloc(165); d.writeBigUInt64LE(BigInt(amount), 64); return [d.toString('base64'), 'base64']; };

function stage(t, o = {}) {
  const state = { built: [], sims: 0, sent: [], jupiter: [], reads: [], simSlots: [], orderAmounts: [] };
  jupiter.setTransport(async (p, params) => {
    state.jupiter.push(p);
    if (p === '/build') {
      state.built.push(params);
      await new Promise(r => setTimeout(r, 20)); // a firm quote takes a while: what starts alongside it starts first
      state.jupiter.push('built');
      const name = params.inputMint === WSOL ? 'buy-pump' : 'sell-pump';
      const b = fixture(name);
      assert.equal(params.amount, String(TERMS[name][2]), 'the amount the fixture was built for');
      return b;
    }
    if (p === '/order') state.orderAmounts.push(String(params.amount));
    if (p === '/order') return o.noRouteBack ? Promise.reject(Object.assign(new Error('no route'), { response: { status: 400, data: { error: 'no route' } } })) : { outAmount: String(o.back ?? 9600000) };
    throw new Error(`unexpected ${p}`);
  });
  const realRpc = rpc.solanaRpc;
  rpc.solanaRpc = async (method, params) => {
    if (method === 'getBalance') return { value: o.feeWalletLamports ?? 5_000_000 };
    if (method === 'getMultipleAccounts') {
      state.reads.push({ addresses: params[0], commitment: params[1]?.commitment, minSlot: params[1]?.minContextSlot, sims: state.sims });
      const held = state.sims > 0 && o.heldAfter !== undefined ? o.heldAfter : o.held;
      return { context: { slot: 1000 + state.reads.length }, value: params[0].map(a => (TABLES[a] ? (o.tables?.[a] || TABLES[a]) : a === PUMP ? { owner: 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb', lamports: 1 }
        : a === USER ? { owner: '11111111111111111111111111111111', lamports: o.lamports ?? 1_000_000_000 }
          : held !== undefined ? { owner: 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb', lamports: 2039280, data: tokenData(held) } : null)) };
    }
    if (method === 'simulateTransaction') {
      state.sims++;
      state.sent.push(params[0]);
      state.simSlots.push(params[1].minContextSlot);
      if (o.simErr) return { value: { err: { InstructionError: [3, { Custom: 6001 }] }, logs: ['Program log: Error: slippage tolerance exceeded'] } };
      return { context: { slot: 5000 }, value: { err: null, unitsConsumed: 90000, accounts: [{ data: tokenData(o.delivered ?? 349604509500) }] } };
    }
    if (method === 'getRecentPrioritizationFees') return [{ prioritizationFee: 1000 }, { prioritizationFee: 50000 }, { prioritizationFee: 0 }];
    throw new Error(`unexpected ${method}`);
  };
  const prices = require('../src/providers/prices');
  const realPrice = prices.basePrice;
  prices.basePrice = async () => 100; // $100 a SOL: $1 is 0.01 SOL, 10,000,000 lamports
  const rules = require('../src/trade/rules');
  const realSettings = rules.settingsFor;
  rules.settingsFor = async () => ({ ...rules.DEFAULT_SETTINGS, ...(o.settings || {}) });
  const dd = require('../src/services/dueDiligence');
  const realQuick = dd.quickCheck;
  dd.quickCheck = async () => o.risk || { verdict: 'low', flags: [] };
  const launches = require('../src/services/launches');
  const realForTrade = launches.forTrade;
  launches.forTrade = async () => o.launch || { young: true, risk: 'ok', detail: 'no bundle found', flags: [] };
  t.after(() => { rpc.solanaRpc = realRpc; prices.basePrice = realPrice; rules.settingsFor = realSettings; dd.quickCheck = realQuick; launches.forTrade = realForTrade; });
  return state;
}
const buy = (extra = {}) => solana.prepare({ accountId: 1, wallet: USER, side: 'buy', token: PUMP, amountUsd: 1, ...extra });

test('a buy: 1% of the SOL to the fee wallet, 99% swapped, every check named, simulated', async t => {
  const st = stage(t);
  const p = await buy();
  assert.equal(p.chain, 'solana');
  assert.equal(p.base, 'SOL');
  assert.equal(p.summary.sell_amount, '10000000', 'all the SOL spent');
  assert.equal(st.built[0].amount, '9900000', '99% swapped');
  assert.equal(st.built[0].slippageBps, 100);
  assert.equal(st.built[0].taker, USER);
  assert.deepEqual([p.summary.fee.amount, p.summary.fee.pct, p.summary.fee.asset], ['0.0001', 1, 'SOL']);
  assert.equal(p.summary.buy_amount, '349604509500');
  assert.equal(p.summary.min_buy_amount, String(349604509500n * 9900n / 10000n));
  assert.deepEqual(p.checks.map(c => c.check), ['per_trade_amount', 'token_risk', 'bundle', 'route', 'sell_back', 'simulation']);
  assert.match(p.checks.find(c => c.check === 'sell_back').detail, /loses 4\.0%/);
  assert.equal(st.sims, 1);
  // The token account the delivery is measured against is read before the simulation starts, at the simulation's own
  // commitment, and the simulation runs as of at least that read's slot (#249 review).
  const base = st.reads.findIndex(r => r.addresses.length === 1 && r.commitment === 'processed');
  assert.ok(base >= 0, 'the baseline read');
  assert.equal(st.reads[base].sims, 0, 'read before the simulation');
  assert.deepEqual(st.simSlots, [1001 + base]);
  // ...and read again after it, as of at least the simulation's own slot: nothing moved it in between (#249 review).
  const again = st.reads.findIndex((r, i) => i > base && r.addresses.length === 1 && r.commitment === 'processed');
  assert.ok(again > base && st.reads[again].sims === 1 && st.reads[again].minSlot === 5000, JSON.stringify(st.reads));
  // What the wallet gets: the fee transfer of 100,000 lamports is the last instruction, to the fee wallet.
  const tx = k.getTransactionDecoder().decode(Buffer.from(p.solana.transaction, 'base64'));
  const msg = k.getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
  const last = msg.instructions[msg.instructions.length - 1];
  assert.equal(Buffer.from(last.data).readBigUInt64LE(4), 100000n);
  assert.equal(msg.staticAccounts[last.accountIndices[1]], FEE_WALLET);
  // The compute limit from the simulation (90,000 used, plus a fifth), and Fast's price: the 75th percentile, capped.
  assert.equal(p.solana.compute_units, 108000);
  assert.equal(p.summary.priority_fee.speed, 'standard');
});

test('a buy whose token account moves between the baseline read and the simulation is refused: delivery can\'t be told (#249 review)', async t => {
  // 1,000 tokens arrive from someone else after the baseline (0) was read: the simulation's balance would count them as
  // the buy's. A withdrawal in between would make a sound buy look short. Either way: refused, nothing sent.
  const st = stage(t, { held: 0, heldAfter: 1000, delivered: 349604509500 + 1000 });
  await assert.rejects(buy(), /token account changed while this buy was being checked.*Nothing was sent/);
  assert.equal(st.sims, 1);
});
test('a buy whose token account loses tokens between the baseline read and the simulation is refused too (#249 review)', async t => {
  const st = stage(t, { held: 5000, heldAfter: 4000 });
  await assert.rejects(buy(), /token account changed/);
  assert.equal(st.sims, 1);
});
test('a buy is refused on the checks, before anything reaches the wallet', async t => {
  await t.test('a critical finding', async t2 => { stage(t2, { risk: { verdict: 'critical', flags: [{ severity: 'critical', title: 'Its issuer can freeze any holder\'s tokens' }] } }); await refused(buy(), 'freeze'); });
  await t.test('sellability unknown', async t2 => { stage(t2, { risk: { verdict: 'incomplete', incomplete: 'Jupiter didn\'t answer.', flags: [] } }); await refused(buy(), 'couldn\'t check whether this token can be sold'); });
  await t.test('a bundled launch', async t2 => { stage(t2, { launch: { young: true, risk: 'block', flags: [{ severity: 'critical', title: 'Bundled and dumping' }] } }); await refused(buy(), 'Bundled and dumping'); });
  await t.test('a high risk needs the user\'s say-so', async t2 => {
    stage(t2, { risk: { verdict: 'high', flags: [{ id: 'mint_authority', severity: 'high', title: 'New tokens can still be minted' }] } });
    await assert.rejects(buy(), err => err.needsAcknowledgement && err.risks[0].id === 'mint_authority');
    const p = await buy({ acknowledgeRisks: ['mint_authority'] });
    assert.deepEqual(p.checks.find(c => c.check === 'token_risk').acknowledged, ['mint_authority']);
  });
  await t.test('a bundle check that couldn\'t run: a risk to confirm, and not shown as passed', async t2 => {
    stage(t2, { launch: { young: true, risk: 'unknown', detail: 'the data provider didn\'t answer', flags: [] } });
    await assert.rejects(buy(), err => err.needsAcknowledgement && err.risks[0].id === 'bundle_unchecked');
    const c = (await buy({ acknowledgeRisks: ['bundle_unchecked'] })).checks.find(x => x.check === 'bundle');
    assert.equal(c.ok, false);
    assert.match(c.detail, /couldn't run .*you confirmed going ahead without it/);
  });
  await t.test('over the per-trade amount', async t2 => { stage(t2, { settings: { max_trade_usd: 0.5 } }); await refused(buy(), 'over your per-trade amount'); });
  await t.test('not enough SOL', async t2 => { stage(t2, { lamports: 15_000_000 }); await refused(buy(), 'plus about 0.01 SOL'); });
  await t.test('no route back: a honeypot', async t2 => { stage(t2, { noRouteBack: true }); await refused(buy(), 'no route to sell this token back'); });
  await t.test('selling straight back loses too much', async t2 => { stage(t2, { back: 5_000_000 }); await refused(buy(), 'would lose 50.0%'); });
  await t.test('the simulation fails', async t2 => { stage(t2, { simErr: true }); await refused(buy(), 'slippage tolerance exceeded'); });
  await t.test('the simulation delivers less than the minimum', async t2 => { stage(t2, { delivered: 1000 }); await refused(buy(), 'less than its minimum'); });
  await t.test('not a mint, or SOL itself', async t2 => { stage(t2); await refused(buy({ token: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913' }), 'Solana mint address'); await refused(buy({ token: WSOL }), 'SOL itself'); await refused(buy({ base: 'USDC' }), 'base must be SOL'); });
});

test('Snipe now: before the risk checks once the user confirms, the transaction still checked and simulated, the checks after as an alert', async t => {
  // A coin the checks would stop (a critical risk, no route back): a snipe doesn't wait for them.
  const st = stage(t, { risk: { verdict: 'critical', flags: [{ severity: 'critical', title: 'Its issuer can freeze any holder\'s tokens' }] }, noRouteBack: true });
  const after = [];
  const real = solana.checkAfterSnipe;
  solana.checkAfterSnipe = x => { after.push(x); return Promise.resolve(null); };
  t.after(() => { solana.checkAfterSnipe = real; });
  await assert.rejects(buy({ snipe: true }), err => err.needsAcknowledgement && err.risks[0].id === 'unchecked' && /no token check, no bundle or insider check, no check that it can be sold back/.test(err.risks[0].title));
  assert.equal(after.length, 0, 'nothing runs before the user confirms');
  assert.deepEqual(st.jupiter, [], 'and no Jupiter quote or build is spent on it (#249 review)');
  const p = await buy({ snipe: true, acknowledgeRisks: ['unchecked'] });
  assert.deepEqual(p.checks.map(c => c.check), ['per_trade_amount', 'unchecked', 'route', 'simulation'], 'the transaction is still checked and simulated');
  const c = p.checks.find(x => x.check === 'unchecked');
  assert.equal(c.ok, false, 'never shown as passed');
  assert.match(c.detail, /bought before RektBull's checks, at your request/);
  assert.deepEqual(after, [{ accountId: 1, wallet: USER, token: PUMP }], 'the skipped checks run after');
  // Without snipe, the same coin is still stopped.
  await refused(buy(), 'freeze');
  // And a snipe still keeps the per-trade amount and the simulation.
  await t.test('over the per-trade amount', async t2 => { stage(t2, { settings: { max_trade_usd: 0.5 } }); await refused(buy({ snipe: true, acknowledgeRisks: ['unchecked'] }), 'over your per-trade amount'); });
  await t.test('the simulation delivers less than the minimum', async t2 => { stage(t2, { delivered: 1000 }); await refused(buy({ snipe: true, acknowledgeRisks: ['unchecked'] }), 'less than its minimum'); });
});

test('after a snipe, the checks it skipped run and their result is an alert', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const db = require('../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../src/config/migrate').migrate(); // the pool is closed by the file's last test
  const { rows: [{ id }] } = await db.query(`INSERT INTO accounts (wallet, solana_wallet) VALUES ('0x${'cd'.repeat(20)}', $1) RETURNING id`, [USER]);
  stage(t, { risk: { verdict: 'high', flags: [{ severity: 'high', title: 'Its top wallet holds 40%', source: 'Solana RPC' }] } });
  assert.deepEqual(await solana.checkAfterSnipe({ accountId: id, wallet: USER, token: PUMP }), { severity: 'high' });
  const { rows: [a] } = await db.query(`SELECT kind, severity, title, detail FROM monitor_alerts WHERE account_id = $1`, [id]);
  assert.deepEqual([a.kind, a.severity], ['snipe_check', 'high']);
  assert.match(a.title, /found a high risk: consider selling/);
  assert.match(a.detail.reasons[0].text, /Its top wallet holds 40%/);
  assert.equal(a.detail.reasons[0].source, 'Solana RPC', 'each reason names its source');
  assert.match(a.detail.sell, /side=sell/);
  // Once a coin a day.
  await solana.checkAfterSnipe({ accountId: id, wallet: USER, token: PUMP });
  assert.equal((await db.query('SELECT count(*)::int AS n FROM monitor_alerts WHERE account_id = $1', [id])).rows[0].n, 1);
});

test('a sale: Jupiter\'s minimum, less 1% of it to the fee wallet, from the sale itself', async t => {
  const st = stage(t, { held: 353134691175 });
  const p = await solana.prepare({ accountId: 1, wallet: USER, side: 'sell', token: PUMP, sellFraction: 1 });
  const minOut = 9746665n * 9900n / 10000n;
  const fee = minOut / 100n;
  assert.equal(st.built[0].amount, '353134691175', 'everything held');
  assert.equal(p.summary.min_buy_amount, String(minOut - fee), 'what the wallet is sure to get, after the fee');
  assert.equal(p.summary.fee.amount, String(Number(fee) / 1e9));
  assert.deepEqual(p.checks.map(c => c.check), ['sell', 'route', 'simulation'], 'a sale skips the buy checks');
  const msg = k.getCompiledTransactionMessageDecoder().decode(k.getTransactionDecoder().decode(Buffer.from(p.solana.transaction, 'base64')).messageBytes);
  const last = msg.instructions[msg.instructions.length - 1];
  assert.equal(Buffer.from(last.data).readBigUInt64LE(4), fee);
  await refused(solana.prepare({ accountId: 1, wallet: USER, side: 'sell', token: PUMP, sellFraction: 1.5 }), 'sell_fraction');
});

test('the fee wallet: none set, or not yet funded, means no fee, not a refused trade', async t => {
  stage(t, { feeWalletLamports: 1000 });
  const env = require('../src/config/env');
  const real = env.swapFeeWalletSolana;
  env.swapFeeWalletSolana = '3JF3sEqM796hk5WFqA6EtmEwJQ9quALszsfJyvXNQKy3'; // a new address: not cached
  t.after(() => { env.swapFeeWalletSolana = real; });
  // With no fee, everything spent is swapped: $0.99 is the 9,900,000 lamports the recorded route was built for.
  const unfunded = await buy({ amountUsd: 0.99 });
  assert.equal(unfunded.summary.fee, null);
  assert.equal(unfunded.summary.sell_amount, '9900000');
  env.swapFeeWalletSolana = '';
  assert.equal((await buy({ amountUsd: 0.99 })).summary.fee, null);
});

test('confirming a trade: the transaction\'s own token balances for the wallet and the mint', async t => {
  const realRpc = rpc.solanaRpc;
  t.after(() => { rpc.solanaRpc = realRpc; });
  const tb = (owner, mint, amount) => ({ owner, mint, uiTokenAmount: { amount: String(amount) } });
  rpc.solanaRpc = async (method, [sig]) => {
    assert.equal(method, 'getTransaction');
    if (sig === 'missing') return null;
    if (sig === 'failed') return { meta: { err: { InstructionError: [2, 'Custom'] } } };
    return { meta: { err: null, preTokenBalances: [tb(USER, PUMP, 5), tb(OTHER, PUMP, 100)], postTokenBalances: [tb(USER, PUMP, 1005), tb(OTHER, PUMP, 0)] } };
  };
  assert.equal(await solana.moved('missing', USER, PUMP), null);
  assert.deepEqual(await solana.moved('failed', USER, PUMP), { failed: true });
  assert.deepEqual(await solana.moved('ok', USER, PUMP), { amount: 1000n }, 'only this wallet\'s balance of this mint');
  assert.deepEqual(await solana.moved('ok', OTHER, PUMP), { amount: -100n });
  assert.ok(solana.isSignature('5'.repeat(88)));
  assert.ok(!solana.isSignature('0x' + 'ab'.repeat(32)));
});

/* ── Your tip, on trades your wallet signs and RektBull sends ── */

const privateSend = require('../src/trade/privateSend');
const SYSTEM = '11111111111111111111111111111111';
const isTip = to => privateSend.JITO_TIP_ACCOUNTS.includes(to) || privateSend.SENDER_TIP_ACCOUNTS.includes(to);
/** The SOL transfers in a transaction: [to, lamports, whether `to` is read from the transaction's own keys]. */
function transfers(wire) {
  const msg = k.getCompiledTransactionMessageDecoder().decode(k.getTransactionDecoder().decode(Buffer.from(wire, 'base64')).messageBytes);
  return msg.instructions.filter(ix => msg.staticAccounts[ix.programAddressIndex] === SYSTEM && Buffer.from(ix.data).readUInt32LE(0) === 2)
    .map(ix => [msg.staticAccounts[ix.accountIndices[1]] ?? null, Buffer.from(ix.data).readBigUInt64LE(4), ix.accountIndices[1] < msg.staticAccounts.length]);
}
const cuPrice = wire => {
  const msg = k.getCompiledTransactionMessageDecoder().decode(k.getTransactionDecoder().decode(Buffer.from(wire, 'base64')).messageBytes);
  const ix = msg.instructions.find(i => msg.staticAccounts[i.programAddressIndex] === 'ComputeBudget111111111111111111111111111111' && i.data[0] === 3);
  return ix ? Buffer.from(ix.data).readBigUInt64LE(1) : 0n;
};
function routesOn(t, { jito = true, sender = true } = {}) {
  const env = require('../src/config/env');
  const saved = [env.solanaJitoUrl, env.heliusSenderUrl];
  env.solanaJitoUrl = jito ? 'https://ny.mainnet.block-engine.jito.wtf' : '';
  env.heliusSenderUrl = sender ? 'https://sender.example/fast?api-key=test-key' : '';
  t.after(() => { [env.solanaJitoUrl, env.heliusSenderUrl] = saved; });
}

test('your tip: a transfer to Jito\'s and Sender\'s own tip accounts in the trade, never through a table, shown in SOL and $', async t => {
  routesOn(t);
  stage(t, { settings: { send_tip_lamports: 100_000, send_tip_route: 'both' } });
  const p = await buy({ signOnly: true });
  assert.ok(p.summary.tip?.routes, JSON.stringify(p.summary.tip));
  const tips = transfers(p.solana.transaction).filter(([to]) => isTip(to));
  assert.equal(tips.length, 2, 'one to each route');
  assert.ok(tips.some(([to]) => privateSend.JITO_TIP_ACCOUNTS.includes(to)) && tips.some(([to]) => privateSend.SENDER_TIP_ACCOUNTS.includes(to)));
  assert.ok(tips.every(([, lamports, own]) => lamports === 100_000n && own), 'the amount chosen, each to an account in the transaction\'s own keys');
  assert.ok(transfers(p.solana.transaction).some(([to, l]) => to === FEE_WALLET && l === 100_000n), 'RektBull\'s fee is still there, apart from the tip');
  assert.ok(cuPrice(p.solana.transaction) >= 1n, 'Sender takes only a transaction with a compute unit price');
  assert.deepEqual([p.summary.tip.lamports, p.summary.tip.sol, p.summary.tip.usd], ['200000', '0.0002', 0.02]);
  assert.deepEqual(p.summary.tip.routes.map(r => r.route), ['jito', 'sender']);
  assert.match(p.summary.tip.note, /never to RektBull.*paid only if the trade lands and succeeds/);
  assert.deepEqual(p.solana.tips.map(x => x.route), ['jito', 'sender'], 'what RektBull sends it through');

  await t.test('a wallet that can only sign and send: no tip, saying why', async t2 => {
    stage(t2, { settings: { send_tip_lamports: 100_000, send_tip_route: 'both' } });
    const q = await buy();
    assert.equal(transfers(q.solana.transaction).filter(([to]) => isTip(to)).length, 0, 'no tip');
    assert.match(q.summary.tip.none, /can only sign and send/);
    assert.equal(q.solana.tips, undefined);
  });
  await t.test('no tip set: nothing added, nothing shown', async t2 => {
    stage(t2);
    const q = await buy({ signOnly: true });
    assert.equal(q.summary.tip, undefined);
    assert.equal(transfers(q.solana.transaction).filter(([to]) => isTip(to)).length, 0);
  });
  await t.test('a route that isn\'t on here is left out, saying so', async t2 => {
    routesOn(t2, { sender: false });
    stage(t2, { settings: { send_tip_lamports: 100_000, send_tip_route: 'both' } });
    const q = await buy({ signOnly: true });
    assert.deepEqual(q.summary.tip.routes.map(r => r.route), ['jito']);
    assert.match(q.summary.tip.note, /Helius Sender isn't set up here/);
  });
  await t.test('the tip counts in what the wallet needs', async t2 => {
    stage(t2, { lamports: 20_100_000, settings: { send_tip_lamports: 100_000, send_tip_route: 'both' } });
    await refused(buy({ signOnly: true }), 'your 0.0002 SOL tip');
  });
  await t.test('a sale carries it too', async t2 => {
    stage(t2, { held: 353134691175, settings: { send_tip_lamports: 5000, send_tip_route: 'sender' } });
    const q = await solana.prepare({ accountId: 1, wallet: USER, side: 'sell', token: PUMP, sellFraction: 1, signOnly: true });
    assert.deepEqual(q.summary.tip.routes.map(r => [r.route, r.lamports]), [['sender', '5000']]);
  });
});

/** A fresh Ed25519 key (a test-only key) and its Solana address. */
function keypair() {
  const { publicKey, privateKey } = require('crypto').generateKeyPairSync('ed25519');
  const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(12);
  return { address: require('../src/lib/base58').encode(raw), privateKey };
}
/** The wire transaction signed by `key`: its one signature slot filled in. */
/** A recorded route rebuilt for another taker: the same instructions, with `wallet` in USER's place. */
const routeFor = wallet => JSON.parse(JSON.stringify(fixture('buy-pump')).split(USER).join(wallet));
function signWire(unsigned, key) {
  const buf = Buffer.from(unsigned, 'base64');
  const out = Buffer.from(buf);
  require('crypto').sign(null, buf.subarray(65), key.privateKey).copy(out, 1);
  return out.toString('base64');
}

test('a transaction your wallet signed is sent only if it\'s exactly the one prepared, signed by your wallet', () => {
  const me = keypair();
  const prepared = solana.compose({ wallet: me.address, b: routeFor(me.address), fee: null, units: 300000, microLamports: 1 }).transaction;
  const signed = signWire(prepared, me);
  assert.equal(solana.checkSigned(prepared, signed, me.address), require('../src/lib/base58').encode(Buffer.from(signed, 'base64').subarray(1, 65)));
  const changed = Buffer.from(signed, 'base64'); changed[changed.length - 1] ^= 1;
  assert.throws(() => solana.checkSigned(prepared, changed.toString('base64'), me.address), err => err.status === 409 && /changed it from the one RektBull checked/.test(err.message));
  assert.throws(() => solana.checkSigned(prepared, signWire(prepared, keypair()), me.address), /isn't signed by your wallet/);
  assert.throws(() => solana.checkSigned(prepared, prepared, me.address), /isn't signed by your wallet/, 'unsigned');
  assert.throws(() => solana.checkSigned(prepared, 'not base64!', me.address), /isn't a Solana transaction/);
});

test('through the API: a trade with your tip, signed by the wallet, sent by RektBull to its routes, then the usual way', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const db = require('../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../src/config/migrate').migrate(); // the pool is closed by the file's last test
  routesOn(t, { sender: false });
  stage(t, { settings: { send_tip_lamports: 100_000, send_tip_route: 'jito' } });
  const sent = [];
  let jitoAnswer = { jsonrpc: '2.0', id: 1, result: 'accepted' };
  let statusAtSend = null; // the proposal's status when it went out: marked sent first (#207 review)
  privateSend._setTransport(async (url, body) => {
    sent.push({ url, body });
    if (body.method === 'sendTransaction' && statusAtSend) statusAtSend.push((await require('../src/config/db').query('SELECT status FROM trade_proposals ORDER BY id DESC LIMIT 1')).rows[0].status);
    if (jitoAnswer instanceof Error) throw jitoAnswer;
    return jitoAnswer;
  });
  privateSend._resetSpacing();
  t.after(() => privateSend._setTransport(async () => { throw new Error('no network in tests'); }));
  const stubbed = rpc.solanaRpc;
  const usual = [];
  let usualFails = false, landed = null;
  rpc.solanaRpc = async (method, params) => {
    if (method === 'sendTransaction') { if (usualFails) throw new Error('node unreachable'); usual.push(params[0]); return 'sig'; }
    if (method === 'getSignatureStatuses') return { value: [landed] };
    return stubbed(method, params);
  };
  t.after(() => { rpc.solanaRpc = stubbed; });
  const { createApp } = require('../src/app');
  const { issueToken } = require('../src/auth/siwe');
  const server = createApp().listen(0);
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (token, method, p, body) => {
    const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  const { rows: [sol] } = await db.query('INSERT INTO accounts (solana_wallet) VALUES ($1) RETURNING id, wallet, solana_wallet', [USER]);
  const token = issueToken(sol);

  // The setting: 0, or 1,000 to 10,000,000 lamports; Sender at least 5,000.
  const put = body => call(token, 'PUT', '/v1/trading/settings', body);
  assert.equal((await put({ send_tip_lamports: 999 })).status, 400);
  assert.equal((await put({ send_tip_lamports: 10_000_001 })).status, 400, 'over 0.01 SOL');
  assert.equal((await put({ send_tip_lamports: 1.5 })).status, 400);
  assert.equal((await put({ send_tip_lamports: 4000, send_tip_route: 'both' })).status, 400, 'under Sender\'s minimum');
  assert.equal((await put({ send_tip_route: 'anyone' })).status, 400);
  const ok = await put({ send_tip_lamports: 100_000, send_tip_route: 'jito' });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.deepEqual([ok.body.send_tip_lamports, ok.body.send_tip_route], [100_000, 'jito']);

  const trade = { chain: 'solana', side: 'buy', token: PUMP, amount_usd: 1, sign_only: true };
  const made = await call(token, 'POST', '/v1/trading/trades', trade);
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.equal(made.body.calls.private.tips[0].route, 'jito');
  assert.equal(made.body.plan.summary.tip.sol, '0.0001');
  // The test can't sign for USER: the trade's wallet and transaction become a fresh key's, built the same way.
  const me = keypair();
  const prepared = solana.compose({ wallet: me.address, b: routeFor(me.address), fee: null, units: 300000, microLamports: 1, extra: [], shown: [] }).transaction;
  await db.query(`UPDATE trade_proposals SET wallet = $2, calls = jsonb_set(calls, '{transaction}', to_jsonb($3::text)) WHERE id = $1`, [made.body.id, me.address, prepared]);
  const send = body => call(token, 'POST', `/v1/trading/proposals/${made.body.id}/send`, body);

  const other = await send({ transaction: signWire(prepared, keypair()) });
  assert.deepEqual([other.status, sent.length, usual.length], [409, 0, 0], 'signed by another wallet: nothing sent');
  const signed = signWire(prepared, me);
  statusAtSend = [];
  const r = await send({ transaction: signed, click_to_prompt_ms: 800 });
  assert.deepEqual(statusAtSend, ['submitted'], 'marked sent before it went anywhere, so it can\'t be cancelled while it goes');
  statusAtSend = null;
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.via, 'jito');
  assert.ok(r.body.grace_ms > 0);
  const toJito = sent.filter(s => s.body.method === 'sendTransaction');
  assert.deepEqual([toJito.length, toJito[0].url, toJito[0].body.params[0], usual.length], [1, 'https://ny.mainnet.block-engine.jito.wtf/api/v1/transactions?bundleOnly=true', signed, 0], 'exactly what the wallet signed, to Jito only');
  const { rows: [row] } = await db.query('SELECT status, tx_hash, sent_via, sent_at FROM trade_proposals WHERE id = $1', [made.body.id]);
  assert.deepEqual([row.status, row.tx_hash, row.sent_via, !!row.sent_at], ['submitted', r.body.signature, 'jito', true]);
  assert.equal((await call(token, 'POST', `/v1/trading/proposals/${made.body.id}/cancel`)).status, 409, 'sent: no longer cancellable');
  // Sent again (its answer was lost): the same transaction to the same route, the record unchanged.
  privateSend._resetSpacing();
  const repeat = await send({ transaction: signed });
  assert.deepEqual([repeat.status, repeat.body.signature, repeat.body.via, sent.filter(s => s.body.method === 'sendTransaction').length], [200, r.body.signature, 'jito', 2]);
  assert.equal((await db.query('SELECT sent_via FROM trade_proposals WHERE id = $1', [made.body.id])).rows[0].sent_via, 'jito');
  // Again within Jito's spacing (refused for now): not the usual way before the grace period, either.
  const soon = await send({ transaction: signed });
  assert.deepEqual([soon.status, soon.body.via, usual.length], [200, 'jito', 0]);
  assert.ok(soon.body.grace_ms > 0 && soon.body.grace_ms <= r.body.grace_ms, 'what is left of the grace period');
  // The usual way only after the grace period, and only if it hasn't landed (#207 review).
  const early = await send({ transaction: signed, public: true });
  assert.deepEqual([early.status, usual.length], [425, 0], JSON.stringify(early.body));
  await db.query(`UPDATE trade_proposals SET sent_at = now() - interval '1 minute' WHERE id = $1`, [made.body.id]);
  landed = { slot: 1, confirmationStatus: 'processed', err: null };
  const already = await send({ transaction: signed, public: true });
  assert.deepEqual([already.status, already.body.via, usual.length], [200, 'landed', 0], 'landed: not sent again');
  landed = null;
  const again = await send({ transaction: signed, public: true });
  assert.deepEqual([again.status, usual], [200, [signed]]);
  assert.equal((await db.query('SELECT sent_via FROM trade_proposals WHERE id = $1', [made.body.id])).rows[0].sent_via, 'jito+public');
  const twice = await send({ transaction: signed, public: true });
  assert.deepEqual([twice.status, usual.length], [200, 1], 'the usual way once');

  // Jito refusing it: the usual way at once.
  jitoAnswer = { jsonrpc: '2.0', id: 1, error: { message: 'bundle refused' } };
  privateSend._resetSpacing();
  const second = await call(token, 'POST', '/v1/trading/trades', trade);
  await db.query(`UPDATE trade_proposals SET wallet = $2, calls = jsonb_set(calls, '{transaction}', to_jsonb($3::text)) WHERE id = $1`, [second.body.id, me.address, prepared]);
  const r2 = await call(token, 'POST', `/v1/trading/proposals/${second.body.id}/send`, { transaction: signed });
  assert.deepEqual([r2.status, r2.body.via, r2.body.grace_ms, usual.length], [200, 'public', null, 2]);

  // Jito gave no answer (a timeout): it may hold the trade, so not the usual way at once, which would show it to
  // everyone; it waits for the grace period, as a send whose answer was lost does (#207 review).
  jitoAnswer = Object.assign(new Error('timeout of 5000ms exceeded'), { code: 'ECONNABORTED' });
  privateSend._resetSpacing();
  const quiet = await call(token, 'POST', '/v1/trading/trades', trade);
  await db.query(`UPDATE trade_proposals SET wallet = $2, calls = jsonb_set(calls, '{transaction}', to_jsonb($3::text)) WHERE id = $1`, [quiet.body.id, me.address, prepared]);
  const unanswered = await call(token, 'POST', `/v1/trading/proposals/${quiet.body.id}/send`, { transaction: signed });
  assert.deepEqual([unanswered.status, unanswered.body.via, usual.length], [200, 'waiting', 2], 'not the usual way within the grace period');
  assert.ok(unanswered.body.grace_ms > 0 && unanswered.body.grace_ms <= privateSend.graceMs());
  assert.equal((await db.query('SELECT status FROM trade_proposals WHERE id = $1', [quiet.body.id])).rows[0].status, 'submitted');

  // Neither Jito (a refusal) nor the node takes it: kept as sent (it may have gone out), and it can be sent again.
  jitoAnswer = { jsonrpc: '2.0', id: 1, error: { message: 'bundle refused' } };
  usualFails = true;
  privateSend._resetSpacing();
  const third = await call(token, 'POST', '/v1/trading/trades', trade);
  await db.query(`UPDATE trade_proposals SET wallet = $2, calls = jsonb_set(calls, '{transaction}', to_jsonb($3::text)) WHERE id = $1`, [third.body.id, me.address, prepared]);
  const lost = await call(token, 'POST', `/v1/trading/proposals/${third.body.id}/send`, { transaction: signed });
  assert.equal(lost.status, 503);
  assert.match(lost.body.message, /couldn't be sent just now.*sending it again sends the same transaction.*30 minutes/);
  assert.equal((await db.query('SELECT status FROM trade_proposals WHERE id = $1', [third.body.id])).rows[0].status, 'submitted');
  assert.equal((await call(token, 'POST', `/v1/trading/proposals/${third.body.id}/cancel`)).status, 409, 'it may have gone out: not cancelled');
  jitoAnswer = { jsonrpc: '2.0', id: 1, result: 'accepted' };
  usualFails = false;
  privateSend._resetSpacing();
  const retried = await call(token, 'POST', `/v1/trading/proposals/${third.body.id}/send`, { transaction: signed });
  assert.deepEqual([retried.status, retried.body.via], [200, 'jito']);
  // A route took it but the request stopped before recording that (or another request is still sending it): sent again
  // and refused, it waits for the grace period, then goes the usual way only if it hasn't landed (#207 review).
  await db.query('UPDATE trade_proposals SET sent_via = NULL, sent_at = NULL WHERE id = $1', [third.body.id]);
  jitoAnswer = { jsonrpc: '2.0', id: 1, error: { message: 'bundle refused' } };
  privateSend._resetSpacing();
  const publicBefore = usual.length;
  const unrecorded = await call(token, 'POST', `/v1/trading/proposals/${third.body.id}/send`, { transaction: signed });
  assert.deepEqual([unrecorded.status, unrecorded.body.via, usual.length], [200, 'waiting', publicBefore], 'not the usual way within the grace period');
  assert.ok(unrecorded.body.grace_ms > 0);
  await db.query(`UPDATE trade_proposals SET submitted_at = now() - interval '1 minute' WHERE id = $1`, [third.body.id]);
  landed = { slot: 1, confirmationStatus: 'processed', err: null };
  privateSend._resetSpacing();
  const landedLate = await call(token, 'POST', `/v1/trading/proposals/${third.body.id}/send`, { transaction: signed });
  assert.deepEqual([landedLate.body.via, usual.length], ['landed', publicBefore], 'landed: not sent the usual way');
  landed = null;
  privateSend._resetSpacing();
  const late = await call(token, 'POST', `/v1/trading/proposals/${third.body.id}/send`, { transaction: signed });
  assert.deepEqual([late.body.via, late.body.grace_ms, usual.length], ['public', null, publicBefore + 1], 'after the grace period: the usual way');
  assert.equal((await db.query('SELECT sent_via FROM trade_proposals WHERE id = $1', [third.body.id])).rows[0].sent_via, '+public');
  jitoAnswer = { jsonrpc: '2.0', id: 1, result: 'accepted' };
  // A trade without a tip isn't sent by RektBull.
  const plain = await call(token, 'POST', '/v1/trading/trades', { ...trade, sign_only: false });
  assert.equal(plain.body.calls.private, undefined);
  assert.equal((await call(token, 'POST', `/v1/trading/proposals/${plain.body.id}/send`, { transaction: signed })).status, 409);
});

test('through the API: Solana trades from the account\'s Solana wallet, previewed, sent, confirmed', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async t => {
  const db = require('../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../src/config/migrate').migrate();
  t.after(() => db.getPool().end());
  const staged = stage(t);
  const { createApp } = require('../src/app');
  const { issueToken } = require('../src/auth/siwe');
  const server = createApp().listen(0);
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (token, method, p, body) => {
    const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  const { rows: [sol] } = await db.query('INSERT INTO accounts (solana_wallet) VALUES ($1) RETURNING id, wallet, solana_wallet', [USER]);
  const { rows: [evm] } = await db.query('INSERT INTO accounts (wallet) VALUES ($1) RETURNING id, wallet, solana_wallet', ['0x' + 'ab'.repeat(20)]);
  const solToken = issueToken(sol);
  const trade = { chain: 'solana', side: 'buy', token: PUMP, amount_usd: 1 };

  assert.equal((await call(issueToken(evm), 'POST', '/v1/trading/preview', trade)).body.error, 'solana_wallet_required', 'an account with no Solana wallet');
  assert.equal((await call(solToken, 'POST', '/v1/trading/preview', { ...trade, chain: 'base', token: '0x' + 'cd'.repeat(20) })).body.error, 'evm_wallet_required', 'a Solana-only account on an EVM chain');
  const config = await call(null, 'GET', '/v1/trading/config');
  assert.deepEqual(config.body.chains.solana.bases, ['SOL']);

  const pv = await call(solToken, 'POST', '/v1/trading/preview', trade);
  assert.equal(pv.status, 200, JSON.stringify(pv.body));
  assert.equal(pv.body.plan.summary.fee.amount, '0.0001');
  staged.jupiter.length = 0;
  const made = await call(solToken, 'POST', '/v1/trading/trades', { ...trade, seen: pv.body.seen });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  assert.equal(made.body.calls.chain, 'solana');
  // The sale back is priced on exactly what the firm quote gets, so it starts once that quote is in, and runs while the
  // transaction is simulated (#249 review); every step's time is kept with the trade.
  assert.deepEqual(staged.jupiter.slice(0, 3), ['/build', 'built', '/order'], JSON.stringify(staged.jupiter));
  assert.equal(staged.orderAmounts.at(-1), made.body.plan.summary.buy_amount, 'priced on what the buy gets');
  for (const step of ['settings', 'base_price', 'fee_wallet', 'balances', 'token_check', 'bundle_check', 'quote', 'sell_back', 'simulate']) {
    assert.ok(Number.isInteger(made.body.plan.timing.steps[step]), `${step}: ${JSON.stringify(made.body.plan.timing)}`);
  }
  assert.equal(made.body.plan.timing.previewed, true);
  assert.ok(made.body.calls.transaction.length > 100);
  assert.equal(made.body.fees.speed, 'standard');
  const { rows: [row] } = await db.query('SELECT wallet, chain FROM trade_proposals WHERE id = $1', [made.body.id]);
  assert.deepEqual([row.wallet, row.chain], [USER, 'solana'], 'made from the Solana wallet, case kept');

  assert.equal((await call(solToken, 'POST', `/v1/trading/proposals/${made.body.id}/submitted`, { tx_hash: '0x' + 'ab'.repeat(32) })).status, 400, 'an EVM hash for a Solana trade');
  const sig = '3'.repeat(87);
  const sent = await call(solToken, 'POST', `/v1/trading/proposals/${made.body.id}/submitted`, { tx_hash: sig, click_to_prompt_ms: 512, page_timing: { checks_ms: 430, guard_ms: 60 } });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  const timing = (await db.query(`SELECT plan->'timing' AS t FROM trade_proposals WHERE id = $1`, [made.body.id])).rows[0].t;
  assert.deepEqual([timing.click_to_prompt_ms, timing.page], [512, { checks_ms: 430, guard_ms: 60 }], 'the page\'s times, kept');
  assert.equal(sent.body.tx_hash, sig, 'the signature as sent: base58 is case-sensitive');

  // The trade service confirms it from the transaction's token balances, signed by the wallet; the fee counts as far
  // as the fee wallet's SOL rose in it (referral audit, F1): here, all of it.
  const feeRaw = BigInt(made.body.plan.summary.fee.raw);
  assert.equal(made.body.plan.summary.fee.recipient, FEE_WALLET);
  let signer = '11111111111111111111111111111111';
  rpc.solanaRpc = async method => {
    assert.equal(method, 'getTransaction');
    return { transaction: { message: { accountKeys: [signer, FEE_WALLET] } }, meta: { err: null, preBalances: [5000000000, 1000], postBalances: [4000000000, 1000 + Number(feeRaw)], preTokenBalances: [], postTokenBalances: [{ owner: USER, mint: PUMP, uiTokenAmount: { amount: '349604509500' } }] } };
  };
  const positions = require('../src/trade/positions');
  await positions.tick();
  const other = await call(solToken, 'GET', `/v1/trading/proposals/${made.body.id}`);
  assert.equal(other.body.status, 'failed', 'a transaction another wallet signed');
  assert.match(other.body.error, /wasn't signed by this wallet/);
  await db.query(`UPDATE trade_proposals SET status = 'submitted', error = NULL, finished_at = NULL WHERE id = $1`, [made.body.id]);
  signer = USER;
  await positions.tick();
  const done = await call(solToken, 'GET', `/v1/trading/proposals/${made.body.id}`);
  assert.equal(done.body.status, 'confirmed');
  const { rows: [paid] } = await db.query('SELECT fee_tx_hash, fee_paid_usd FROM trade_proposals WHERE id = $1', [made.body.id]);
  assert.deepEqual([paid.fee_tx_hash, Number(paid.fee_paid_usd)], [sig, made.body.plan.summary.fee.usd]);
  const pos = await call(solToken, 'GET', '/v1/trading/positions');
  assert.deepEqual(pos.body.positions.map(p => [p.chain, p.token, p.amount_raw, p.cost_usd]), [['solana', PUMP, '349604509500', 1]]);
});
