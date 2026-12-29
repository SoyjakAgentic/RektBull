/**
 * Approving a proposal takes as confirmed only the high risks the user confirmed when it was proposed, by id (audit
 * TD-5): a high risk the re-check finds new at approval is asked again (needsAcknowledgement, with only the new risk),
 * and approving goes ahead once the user confirms it; the same risks as before don't ask again. Needs
 * TEST_DATABASE_URL. Stubbing as test/solanaTrading.test.js (its stage()), with the recorded buy-pump /build response.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');

const DB = process.env.TEST_DATABASE_URL;
const FEE_WALLET = 'FeeWa11et1111111111111111111111111111111111';
Object.assign(process.env, {
  JWT_SECRET: 'test-secret', NEW_WALLET_CHECK_CHAINS: '', TRADING_ENABLED: 'true', SWAP_FEE_BPS: '100', SWAP_FEE_WALLET_SOLANA: FEE_WALLET,
  ...(DB ? { DATABASE_URL: DB } : {}),
});
const k = require('@solana/kit');
const jupiter = require('../src/providers/jupiter');
const rpc = require('../src/providers/rpc');

const fixture = name => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'jupiter', `${name}.json`), 'utf8'));
const USER = 'GmaDrppBC7P5ARKV8g3djiwP89vz1jLK23V2GBjuAEGB';
const PUMP = '3QkTHofooopp7XkBDqjRDC2k1mbkG1d1QTdU8NDRpump';
const TABLES = {};
for (const [t, list] of Object.entries(fixture('buy-pump').addressesByLookupTableAddress)) {
  const enc = k.getAddressEncoder();
  TABLES[t] = { owner: 'AddressLookupTab1e1111111111111111111111111', data: [Buffer.concat([Buffer.alloc(56), ...list.map(a => Buffer.from(enc.encode(k.address(a))))]).toString('base64'), 'base64'] };
}
const tokenData = amount => { const d = Buffer.alloc(165); d.writeBigUInt64LE(BigInt(amount), 64); return [d.toString('base64'), 'base64']; };

const { confirmed } = require('./helpers/confirmRisks');
const MINT = { id: 'mint_authority', severity: 'high', title: 'New tokens can still be minted' };
const NEW = { id: 'holder_concentration', severity: 'high', title: 'One wallet now holds 60% of the supply' };
const THIRD = { id: 'lp_unlocked', severity: 'high', title: 'Its liquidity is no longer locked' };
const FOURTH = { id: 'honeypot_sell_tax', severity: 'high', title: 'Selling it now costs 30% in tax' };

test('TD-5: a high risk that is new at approval is not approved on an earlier acknowledgement', { skip: !DB && 'set TEST_DATABASE_URL' }, async t => {
  const db = require('../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../src/config/migrate').migrate();
  t.after(() => db.getPool().end());

  jupiter.setTransport(async p => {
    if (p === '/build') return fixture('buy-pump');
    if (p === '/order') return { outAmount: '9600000' };
    throw new Error(`unexpected ${p}`);
  });
  const realRpc = rpc.solanaRpc;
  rpc.solanaRpc = async (method, params) => {
    if (method === 'getBalance') return { value: 5_000_000 };
    if (method === 'getMultipleAccounts') {
      return { value: params[0].map(a => (TABLES[a] ? TABLES[a] : a === PUMP ? { owner: 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb', lamports: 1 }
        : a === USER ? { owner: '11111111111111111111111111111111', lamports: 1_000_000_000 } : null)) };
    }
    if (method === 'simulateTransaction') return { value: { err: null, unitsConsumed: 90000, accounts: [{ data: tokenData(349604509500) }] } };
    if (method === 'getRecentPrioritizationFees') return [];
    throw new Error(`unexpected ${method}`);
  };
  const prices = require('../src/providers/prices');
  const dd = require('../src/services/dueDiligence');
  const launches = require('../src/services/launches');
  const real = { price: prices.basePrice, quick: dd.quickCheck, forTrade: launches.forTrade };
  prices.basePrice = async () => 100;
  let risk = { verdict: 'high', flags: [MINT] };
  dd.quickCheck = async () => risk;
  launches.forTrade = async () => ({ young: false, risk: 'ok', detail: 'established', flags: [] });
  t.after(() => { rpc.solanaRpc = realRpc; prices.basePrice = real.price; dd.quickCheck = real.quick; launches.forTrade = real.forTrade; });

  const proposals = require('../src/trade/proposals');
  const { rows: [row] } = await db.query('INSERT INTO accounts (solana_wallet) VALUES ($1) RETURNING id', [USER]);
  const account = { id: Number(row.id), wallet: null, solana_wallet: USER };

  // Proposed: the user is shown "New tokens can still be minted" and confirms it.
  await assert.rejects(proposals.propose(account, { chain: 'solana', side: 'buy', token: PUMP, amount_usd: 1 }), e => e.needsAcknowledgement);
  const p = await confirmed(i => proposals.propose(account, i), { chain: 'solana', side: 'buy', token: PUMP, amount_usd: 1 });
  assert.deepEqual(p.plan.checks.find(c => c.check === 'token_risk').acknowledged, ['mint_authority']);

  assert.deepEqual(p.plan.acknowledged_risks, ['mint_authority'], 'the confirmed ids are kept with the proposal');

  // Before the user taps Approve, the re-check finds a high risk they were never shown: asked again, for it alone.
  risk = { verdict: 'high', flags: [MINT, NEW] };
  await assert.rejects(proposals.approve(account, p.id), e => e.needsAcknowledgement === true && e.risks.map(f => f.id).join() === NEW.id);
  // A blanket yes isn't taken on approval: the confirmation names the risks the refusal showed.
  await assert.rejects(proposals.approve(account, p.id, { acknowledge_risks: true }), e => e.status === 400);
  // Confirming the shown risk while a third has turned up since the refusal: asked again, for the third alone.
  risk = { verdict: 'high', flags: [MINT, NEW, THIRD] };
  await assert.rejects(proposals.approve(account, p.id, { acknowledge_risks: [NEW.id] }), e => e.needsAcknowledgement === true && e.risks.map(f => f.id).join() === THIRD.id);
  // That confirmation is kept: retrying with only the id the latest refusal showed approves it, all three recorded.
  const { rows: [kept] } = await db.query('SELECT status, plan FROM trade_proposals WHERE id = $1', [p.id]);
  assert.deepEqual([kept.status, kept.plan.acknowledged_risks], ['proposed', ['mint_authority', NEW.id]], 'the named id is kept; the third, never confirmed, is not');
  await assert.rejects(proposals.approve(account, p.id, { acknowledge_risks: Array(require('../src/trade/rules').MAX_RISK_IDS + 1).fill(THIRD.id) }), e => e.status === 400);
  const approved = await proposals.approve(account, p.id, { acknowledge_risks: [THIRD.id] });
  assert.equal(approved.status, 'approved');
  assert.deepEqual(approved.plan.checks.find(c => c.check === 'token_risk').acknowledged, ['mint_authority', NEW.id, THIRD.id]);

  // Two attempts at once, each confirming a different risk while a third is still unconfirmed: both are refused, and
  // both confirmations are kept (each is added to the row as it is then, not as the attempt read it) (#259 review).
  risk = { verdict: 'high', flags: [MINT] };
  const r = await confirmed(i => proposals.propose(account, i), { chain: 'solana', side: 'buy', token: PUMP, amount_usd: 1 });
  risk = { verdict: 'high', flags: [MINT, NEW, THIRD, FOURTH] };
  const quick = dd.quickCheck;
  dd.quickCheck = async () => { await new Promise(res => setTimeout(res, 150)); return risk; }; // both read the row first
  const both = await Promise.allSettled([proposals.approve(account, r.id, { acknowledge_risks: [NEW.id] }), proposals.approve(account, r.id, { acknowledge_risks: [FOURTH.id] })]);
  assert.ok(both.every(x => x.status === 'rejected' && x.reason.needsAcknowledgement), 'both asked again');
  dd.quickCheck = quick;
  const { rows: [after] } = await db.query('SELECT plan FROM trade_proposals WHERE id = $1', [r.id]);
  assert.deepEqual([...after.plan.acknowledged_risks].sort(), ['mint_authority', NEW.id, FOURTH.id].sort(), 'neither erased the other');

  // The same risks as when it was proposed: approved without asking again.
  risk = { verdict: 'high', flags: [MINT] };
  const q = await confirmed(i => proposals.propose(account, i), { chain: 'solana', side: 'buy', token: PUMP, amount_usd: 1 });
  assert.equal((await proposals.approve(account, q.id)).status, 'approved');

  // No blanket yes anywhere on the Trade desk: proposing, one-click and its preview take only the ids shown (#266 review).
  for (const call of [proposals.propose, proposals.trade, proposals.preview]) {
    await assert.rejects(call(account, { chain: 'solana', side: 'buy', token: PUMP, amount_usd: 1, acknowledge_risks: true }), e => e.status === 400, call.name);
    await assert.rejects(call(account, { chain: 'solana', side: 'buy', token: PUMP, amount_usd: 1, acknowledge_risks: [MINT.id, 7] }), e => e.status === 400, call.name);
  }
  // Confirming the risk the page showed doesn't cover one found since: asked again, for that one alone.
  risk = { verdict: 'high', flags: [MINT, NEW] };
  for (const call of [proposals.propose, proposals.trade, proposals.preview]) {
    await assert.rejects(call(account, { chain: 'solana', side: 'buy', token: PUMP, amount_usd: 1, acknowledge_risks: [MINT.id] }),
      e => e.needsAcknowledgement === true && e.risks.map(f => f.id).join() === NEW.id, call.name);
  }
  // A proposal records only the risks it was shown and confirmed, not every id the request named.
  const named = await proposals.propose(account, { chain: 'solana', side: 'buy', token: PUMP, amount_usd: 1, acknowledge_risks: [MINT.id, NEW.id, 'not_a_risk_here'] });
  assert.deepEqual(named.plan.acknowledged_risks, [MINT.id, NEW.id]);

  // Two approvals at once: the one that loses (its re-check refused) doesn't fail the one that won (#266 review).
  risk = { verdict: 'high', flags: [MINT] };
  const race = await confirmed(i => proposals.propose(account, i), { chain: 'solana', side: 'buy', token: PUMP, amount_usd: 1 });
  let reads = 0, wonAt = null;
  const check = dd.quickCheck;
  dd.quickCheck = async () => {
    // The first approval's re-check passes, a little later than the second approval has read the proposal (proposed).
    if (++reads === 1) { await new Promise(res => setTimeout(res, 300)); return risk; }
    while (!wonAt) await new Promise(res => setTimeout(res, 20)); // the second's is refused once the first is approved
    return { verdict: 'critical', flags: [{ id: 'honeypot', severity: 'critical', title: 'It can\'t be sold' }] };
  };
  const [won, lost] = await Promise.allSettled([
    proposals.approve(account, race.id).finally(() => { wonAt = Date.now(); }),
    new Promise(res => setTimeout(res, 50)).then(() => proposals.approve(account, race.id)),
  ]);
  dd.quickCheck = check;
  assert.equal(won.status, 'fulfilled');
  assert.equal(lost.status, 'rejected');
  const { rows: [raced] } = await db.query('SELECT status, error FROM trade_proposals WHERE id = $1', [race.id]);
  assert.deepEqual([raced.status, raced.error], ['approved', null], 'the losing approval left the won proposal as it was');
});

test('every high risk a token check gives can be confirmed in one request; more than the cap is refused outright', () => {
  const rules = require('../src/trade/rules');
  const { evmFlags } = require('../src/services/tokenRisk');
  // 26 one-key minters and 25 one-key admins: 51 high risks, each its holder's own id (#267 review).
  const holder = (i, p) => ({ address: `0x${p}${String(i).padStart(39, '0')}`, one_key: true, label: 'a wallet' });
  const roles = { list: [
    { role: 'MINTER_ROLE', power: 'mint', holders: Array.from({ length: 26 }, (_, i) => holder(i, 'a')) },
    { role: 'DEFAULT_ADMIN_ROLE', power: 'admin', holders: Array.from({ length: 25 }, (_, i) => holder(i, 'b')) },
  ] };
  const base = { source: { verified: true, powers: { mint: [], pause: [], blacklist: [], fees: [], limits: [], trading: [] } }, ownership: { renounced: false }, trading: {}, gp: {} };
  const high = evmFlags({ ...base, holders: { roles } }).filter(f => f.severity === 'high');
  assert.equal(high.length, 51);
  const ids = rules.riskIdsOf(high.map(f => f.id));
  assert.equal(ids.length, 51, 'all their ids are taken');
  assert.deepEqual(rules.acknowledge(ids, high), high.map(f => f.id), 'and confirming them all goes ahead');
  // Over the cap: not a 400 for the confirmation, but a plain refusal of the buy, with nothing to confirm.
  const many = Array.from({ length: rules.MAX_RISK_IDS + 1 }, (_, i) => ({ id: `r${i}`, severity: 'high', title: `risk ${i}` }));
  assert.throws(() => rules.riskIdsOf(many.map(f => f.id)), /list of risk ids/);
  assert.throws(() => rules.acknowledge([], many), err => /more than can be confirmed \(500\)\. Not buying/.test(err.message) && !err.needsAcknowledgement);
});
