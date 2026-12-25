/**
 * TD-5 (audit, Trade desk): approving a proposal carries the user's acknowledgement of the high risks found when it
 * was proposed over to whatever high risks the re-check finds now. src/trade/proposals.js approve() calls prepare()
 * with `acknowledgeRisks: !!row.plan?.acknowledge_risks`, a yes/no stored at proposal time; rules.prepare and
 * solana.prepare then skip the needsAcknowledgement refusal for every high risk, including one that wasn't there
 * when the user read and confirmed the list. The one-click path doesn't have this gap only because it prepares once.
 *
 * Safe behaviour asserted: a high risk that is new at approval needs the user's acknowledgement again (approve
 * refuses with needsAcknowledgement), while the risks already acknowledged don't. Needs TEST_DATABASE_URL.
 * Stubbing as test/solanaTrading.test.js (its stage()), with the recorded buy-pump /build response.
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
const jupiter = require('../../src/providers/jupiter');
const rpc = require('../../src/providers/rpc');

const fixture = name => JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'jupiter', `${name}.json`), 'utf8'));
const USER = 'GmaDrppBC7P5ARKV8g3djiwP89vz1jLK23V2GBjuAEGB';
const PUMP = '3QkTHofooopp7XkBDqjRDC2k1mbkG1d1QTdU8NDRpump';
const TABLES = {};
for (const [t, list] of Object.entries(fixture('buy-pump').addressesByLookupTableAddress)) {
  const enc = k.getAddressEncoder();
  TABLES[t] = { owner: 'AddressLookupTab1e1111111111111111111111111', data: [Buffer.concat([Buffer.alloc(56), ...list.map(a => Buffer.from(enc.encode(k.address(a))))]).toString('base64'), 'base64'] };
}
const tokenData = amount => { const d = Buffer.alloc(165); d.writeBigUInt64LE(BigInt(amount), 64); return [d.toString('base64'), 'base64']; };

const MINT = { id: 'mint_authority', severity: 'high', title: 'New tokens can still be minted' };
const NEW = { id: 'holder_concentration', severity: 'high', title: 'One wallet now holds 60% of the supply' };

test('TD-5: a high risk that is new at approval is not approved on an earlier acknowledgement', { skip: !DB && 'set TEST_DATABASE_URL' }, async t => {
  const db = require('../../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../../src/config/migrate').migrate();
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
  const prices = require('../../src/providers/prices');
  const dd = require('../../src/services/dueDiligence');
  const launches = require('../../src/services/launches');
  const real = { price: prices.basePrice, quick: dd.quickCheck, forTrade: launches.forTrade };
  prices.basePrice = async () => 100;
  let risk = { verdict: 'high', flags: [MINT] };
  dd.quickCheck = async () => risk;
  launches.forTrade = async () => ({ young: false, risk: 'ok', detail: 'established', flags: [] });
  t.after(() => { rpc.solanaRpc = realRpc; prices.basePrice = real.price; dd.quickCheck = real.quick; launches.forTrade = real.forTrade; });

  const proposals = require('../../src/trade/proposals');
  const { rows: [row] } = await db.query('INSERT INTO accounts (solana_wallet) VALUES ($1) RETURNING id', [USER]);
  const account = { id: Number(row.id), wallet: null, solana_wallet: USER };

  // Proposed: the user is shown "New tokens can still be minted" and confirms it.
  await assert.rejects(proposals.propose(account, { chain: 'solana', side: 'buy', token: PUMP, amount_usd: 1 }), e => e.needsAcknowledgement);
  const p = await proposals.propose(account, { chain: 'solana', side: 'buy', token: PUMP, amount_usd: 1, acknowledge_risks: true });
  assert.deepEqual(p.plan.checks.find(c => c.check === 'token_risk').acknowledged, ['mint_authority']);

  // Before the user taps Approve, the re-check finds a high risk they were never shown.
  risk = { verdict: 'high', flags: [MINT, NEW] };
  let approved = null;
  await assert.rejects(
    proposals.approve(account, p.id).then(r => { approved = r; return r; }),
    e => e.needsAcknowledgement === true,
    'approve() should ask again for the new high risk',
  ).catch(err => {
    const acked = approved?.plan?.checks?.find(c => c.check === 'token_risk')?.acknowledged;
    throw Object.assign(err, { message: `${err.message}; it approved, with acknowledged = ${JSON.stringify(acked)} (the user confirmed only ["mint_authority"])` });
  });
});
