/**
 * Copying a Hyperliquid trader onto GMX (src/gmx/hlCopy.js, through hyperliquid/copy.js's watcher and gmx/auto.js;
 * docs/GMX.md "Copying Hyperliquid traders"): a follow with venue 'gmx' under an active automatic-GMX grant, the
 * trader's new position copied into the user's GMX account (in the GMX market for the coin, at the follow's size and
 * leverage capped by the terms, with the follow's stop-loss), never chased past the drift limit, its close copied, a
 * close seen before the open executed honoured once it does, and nothing sent once the trader no longer holds it.
 * Hyperliquid, GMX's API, Arbitrum and the signing service are stand-ins. With a database when TEST_DATABASE_URL is set.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { ethers } = require('ethers');

const DB = process.env.TEST_DATABASE_URL;
const RECEIVER = '0x' + 'b1'.repeat(20);
const AUTO_FEE = '0x' + 'b2'.repeat(20);
Object.assign(process.env, {
  GMX_ENABLED: 'true', GMX_UI_FEE_RECEIVER: RECEIVER, GMX_UI_FEE_TENTHS_BPS: '10', GMX_AUTO_ENABLED: 'true',
  GMX_AUTO_UI_FEE_RECEIVER: AUTO_FEE, JWT_SECRET: 'test-secret', NEW_WALLET_CHECK_CHAINS: '',
  HL_ENABLED: 'true', HL_NETWORK: 'testnet', HL_COPY_ENABLED: 'true', HL_WEIGHT_PER_MINUTE: '100000', HL_AUTO_HIP3_DEXES: '',
  HL_COPY_MAX_DRIFT_BPS: '100',
});
if (DB) process.env.DATABASE_URL = DB;
for (const k of Object.keys(require.cache)) if (k.includes('/src/')) delete require.cache[k];

const user = ethers.Wallet.createRandom();
const U = user.address.toLowerCase();
const L = ethers.Wallet.createRandom().address.toLowerCase(); // the Hyperliquid trader followed
const SUB = ethers.Wallet.createRandom().address.toLowerCase();
const { C, rpc, chainState, position, ETH_MARKET, e30 } = require('./helpers/gmxChain').install({ U, RECEIVER });
chainState.uints[C.uiFeeFactorKey(AUTO_FEE)] = 5n * 10n ** 26n;
chainState.allowance = 10n ** 9n;

/* Arbitrum's transaction methods: what's sent, its receipts and GMX's order events. */
const node = { nonce: 0, sent: [], receipts: {}, logs: [], head: 1000, pool: new Set(), nonceOf: new Map() };
// As a real node's: the pending count goes past what's in its pool (each transaction it took, by nonce), on from the
// last mined; a transaction it didn't take isn't counted (GX2-2).
const pendingNonce = () => { let n = node.nonce; while (node.pool.has(n)) n += 1; return n; };

const reads = rpc.evmRpc;
rpc.evmRpc = async (chain, method, params) => {
  if (method === 'eth_getTransactionCount') return ethers.toQuantity(params[1] === 'pending' ? pendingNonce() : node.nonce);
  if (method === 'eth_estimateGas') return ethers.toQuantity(3000000n);
  if (method === 'eth_sendRawTransaction') { node.sent.push(params[0]); return ethers.keccak256(params[0]); }
  if (method === 'eth_getTransactionReceipt') return node.receipts[params[0]] || null;
  if (method === 'eth_blockNumber') return ethers.toQuantity(node.head);
  if (method === 'eth_getLogs') {
    const [from, to] = [params[0].fromBlock, params[0].toBlock].map(b => (b === 'latest' ? Infinity : Number(BigInt(b))));
    return node.logs.filter(l => l.topics[2] === params[0].topics[2] && params[0].topics[1].includes(l.topics[1]) && Number(BigInt(l.blockNumber)) >= from && Number(BigInt(l.blockNumber)) <= to);
  }
  return reads(chain, method, params);
};
const squid = { height: 1000 };
require('../src/providers/gmx').setSquidTransport(async () => ({ status: 200, data: { data: { squidStatus: { height: squid.height }, positionChanges: [] } } }));

/* The signing service. */
const signerClient = require('../src/signer/client');
const signer = { signed: [], kept: new Map(), intents: new Map() };
signerClient.gmxMakeKey = async () => ({ address: ethers.getAddress(SUB) });
signerClient.gmxSendTerms = async () => ({ ok: true });
signerClient.gmxSign = async req => {
  if (req.intent && signer.intents.has(req.intent)) return { tx_hash: signer.intents.get(req.intent), sent: true };
  signer.signed.push(req);
  // The signing service sends what it signs itself and keeps it; the trade service gets only its hash.
  const raw = ethers.hexlify(ethers.toUtf8Bytes(`signed ${signer.signed.length}`));
  signer.kept.set(ethers.keccak256(raw), raw);
  if (req.intent) signer.intents.set(req.intent, ethers.keccak256(raw));
  node.sent.push(raw);
  node.pool.add(req.gas?.nonce); node.nonceOf.set(ethers.keccak256(raw), req.gas?.nonce);
  return { tx_hash: ethers.keccak256(raw), sent: true };
};
signerClient.gmxRebroadcast = async ({ tx_hash: hash }) => { if (signer.kept.has(hash)) { node.sent.push(signer.kept.get(hash)); node.pool.add(node.nonceOf.get(hash)); } return { sent: signer.kept.has(hash) }; };
signerClient.gmxIntent = async ({ intent }) => {
  if (!signer.intents.has(intent)) { const e = new Error('This service signed nothing for that intent.'); e.refused = true; e.code = 'unknown_intent'; e.status = 404; throw e; }
  return { tx_hash: signer.intents.get(intent) };
};
signerClient.gmxShredKey = async () => ({ ok: true });
const S = require('../src/gmx/subaccount');
const sub = { listed: false };
S.status = async () => sub;

/* Hyperliquid: the trader's positions. */
const hl = require('../src/providers/hyperliquid');
const held = { [L]: [] };
const hlPos = (coin, szi, entryPx, lev = 3) => ({ type: 'oneWay', position: { coin, szi: String(szi), entryPx: String(entryPx), positionValue: String(Math.abs(szi * entryPx)), unrealizedPnl: '0', liquidationPx: null, marginUsed: '1', leverage: { type: 'isolated', value: lev }, maxLeverage: 40, cumFunding: { sinceOpen: '0' } } });
hl._reset();
hl.setTransport(async (_p, body) => {
  if (body.type === 'clearinghouseState') return { marginSummary: { accountValue: '25000', totalMarginUsed: '0', totalNtlPos: '0' }, withdrawable: '0', assetPositions: held[body.user] || [], time: Date.now() };
  throw new Error(`no stand-in for ${body.type}`);
});

const auto = require('../src/gmx/auto');
const { EVENT_LOG2, EV, pad32 } = auto._internals;
const lastTx = () => ethers.keccak256(node.sent[node.sent.length - 1]);
function mine({ key, executed = true }) {
  const tx = lastTx();
  node.receipts[tx] = { status: '0x1', blockNumber: ethers.toQuantity(node.head + 1), logs: [{ address: C.ADDRESSES.eventEmitter, topics: [EVENT_LOG2, EV.created, key, pad32(U)], data: '0x' }] };
  if (executed) node.logs.push({ blockNumber: ethers.toQuantity(node.head + 2), topics: [EVENT_LOG2, EV.executed, key, pad32(U)], data: '0x' });
  node.nonce += 1;
  node.head += 3;
  squid.height = node.head;
}

test.after(() => DB && require('../src/config/db').getPool().end());

test('copying a Hyperliquid trader onto GMX: opens, closes, drift, a close seen before the open executed, and stopping', { skip: !DB && 'set TEST_DATABASE_URL to run' }, async () => {
  const db = require('../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../src/config/migrate').migrate();
  const regions = require('../src/compliance/regions');
  for (const v of ['gmx', 'gmx_auto', 'hyperliquid', 'hyperliquid_auto']) await regions.set(v, [], { wallet: '0xtest', reason: 'tests run from no country' });
  const copy = require('../src/hyperliquid/copy');
  const { rows: [acct] } = await db.query('INSERT INTO accounts (wallet) VALUES ($1) RETURNING *', [U]);
  const refused = (p, code) => assert.rejects(p, err => { assert.equal(err.code, code, err.message); return true; });
  const trades = async () => (await db.query('SELECT * FROM hl_copy_trades ORDER BY created_at')).rows;
  const intent = async id => (await db.query('SELECT * FROM gmx_auto_intents WHERE id = $1', [id])).rows[0];
  const FOLLOW = { leader: L, venue: 'gmx', trade_usd: 500, max_leverage: 5, stop_loss_pct: 5 };

  // What the page is told: who enforces what, and the most a user can lose.
  const st = copy.status('gmx');
  assert.equal(st.venue, 'gmx');
  assert.match(st.enforced_by_rektbull, /not onchain and not by GMX/);
  assert.match(st.enforced_by_gmx, /only for your account/);
  assert.match(st.most_you_can_lose, /margin in your GMX positions plus the USDC and WETH you approved to GMX's Router/);
  assert.ok(st.most_you_can_lose.endsWith('Trading is risky: only use money you can afford to lose.'), 'the risk line ends it');
  assert.match(st.markets, /HIP-3 markets aren't copied/);

  // Only under an active grant.
  await refused(copy.follow(acct, FOLLOW), 'no_grant');
  const prep = await auto.prepare(acct, { max_trade_usd: 400, max_day_usd: 5000, max_leverage: 5, days: 7 });
  const td = prep.typed_data;
  await auto.signTerms(acct, { grant_id: prep.grant.id, issued_at: td.message.issuedAt, signature: await user.signTypedData(td.domain, td.types, td.message) });
  Object.assign(sub, { listed: true, expires_at: Math.floor(prep.terms.validUntil / 1000), max_count: 200, count: 0, top_up: 0n, disabled: false });
  await auto.activate(acct, { grant_id: prep.grant.id });
  await refused(copy.follow(acct, { ...FOLLOW, trade_usd: 450 }), 'bad_request'); // over the terms' per trade
  await refused(copy.follow(acct, { ...FOLLOW, take_profit_pct: 10 }), 'bad_request'); // GMX copies take a stop-loss only
  const { follow: f } = await copy.follow(acct, { ...FOLLOW, trade_usd: 400 });
  assert.equal(f.venue, 'gmx');
  await refused(copy.follow(acct, { ...FOLLOW, trade_usd: 400 }), 'already_following');

  /* The trader opens ETH long on Hyperliquid at 3x: copied onto GMX's ETH market. */
  held[L] = [hlPos('ETH', 2, 2000, 3)];
  await copy.watch(L); // the first read after the follow is its starting point only if the leader was new; it held nothing then
  let [t] = await trades();
  assert.equal(t.status, 'open', t.reason);
  let open = await intent(t.gmx_open_intent);
  assert.deepEqual([open.kind, open.source, open.market, open.is_long, open.hl_coin], ['open', 'hl_copy', ETH_MARKET, true, 'ETH']);
  assert.equal(Number(open.size_usd), 400);
  assert.equal(Number(open.leverage), 3, 'the trader\'s 3x, under the follow\'s 5x and the terms\' 5x');
  assert.equal(Number(open.collateral_usdc), 133.33);
  assert.equal(Number(open.stop_loss_pct), 5);

  let out = await auto.tick();
  assert.equal(out[0].status, 'sent', JSON.stringify(out));
  const req = signer.signed[signer.signed.length - 1];
  assert.equal(req.kind, 'open');
  assert.equal(req.purpose, `hl_copy:${f.id}`);
  assert.equal(req.open.market, ETH_MARKET);
  mine({ key: '0x' + '31'.repeat(32) });
  chainState.positions = [position({ sizeUsd: 400n * e30 })];
  await auto.tick();
  open = await intent(open.id);
  assert.equal(open.status, 'done');
  const { rows: [stop] } = await db.query(`SELECT * FROM gmx_auto_intents WHERE kind = 'stop' AND close_of = $1`, [open.id]);
  assert.deepEqual([stop.source, stop.hl_follow_id, Number(stop.stop_loss_pct)], ['hl_copy', f.id, 5], 'the follow\'s stop-loss, on the copy');

  /* The trader closes: the copy's close, of what it opened. */
  held[L] = [];
  await copy.watch(L);
  [t] = await trades();
  assert.equal(t.status, 'closed');
  const close = await intent(t.gmx_close_intent);
  assert.deepEqual([close.kind, close.source, close.close_of], ['close', 'hl_copy', open.id]);
  await db.query(`UPDATE gmx_auto_intents SET status = 'cancelled' WHERE status = 'queued'`); // done with that copy
  chainState.positions = [];

  /* Not chased: GMX's price ($2,000) is over 1% above the trader's long entry of $1,900. */
  held[L] = [hlPos('ETH', 2, 1900, 3)];
  await copy.watch(L);
  let all = await trades();
  assert.equal(all[1].status, 'skipped');
  assert.match(all[1].reason, /moved 5\.26% against you since the trader's entry/);
  held[L] = [];
  await copy.watch(L);

  /* A coin GMX doesn't list: skipped, saying so. */
  held[L] = [hlPos('DOGE', 1000, 0.1, 2)];
  await copy.watch(L);
  all = await trades();
  assert.match(all[2].reason, /DOGE has no market on GMX/);
  held[L] = [];
  await copy.watch(L);

  /* Closed before it was sent: the queued open is cancelled, nothing sent. */
  held[L] = [hlPos('ETH', 1, 2000, 2)];
  await copy.watch(L);
  all = await trades();
  const queued = all[all.length - 1];
  assert.equal((await intent(queued.gmx_open_intent)).status, 'queued');
  held[L] = [];
  await copy.watch(L);
  assert.equal((await intent(queued.gmx_open_intent)).status, 'cancelled');
  assert.equal((await trades()).find(x => x.id === queued.id).status, 'closed');

  /* Sent, then the trader closes before GMX executes it: closed as soon as it executes. */
  held[L] = [hlPos('ETH', 1, 2000, 2)];
  await copy.watch(L);
  const sentTrade = (await trades()).slice(-1)[0];
  const sentCount = node.sent.length;
  out = await auto.tick();
  assert.equal(node.sent.length, sentCount + 1, JSON.stringify(out));
  held[L] = [];
  await copy.watch(L);
  let row = (await trades()).find(x => x.id === sentTrade.id);
  assert.equal(row.status, 'open');
  assert.ok(row.close_wanted_at, 'its close is wanted');
  mine({ key: '0x' + '32'.repeat(32) });
  chainState.positions = [position({ sizeUsd: 400n * e30 })];
  await auto.tick();
  row = (await trades()).find(x => x.id === sentTrade.id);
  assert.equal(row.status, 'closed');
  const late = await intent(row.gmx_close_intent);
  assert.deepEqual([late.kind, late.close_of, late.status], ['close', sentTrade.gmx_open_intent, 'queued']);
  await db.query(`UPDATE gmx_auto_intents SET status = 'cancelled' WHERE status = 'queued'`);
  chainState.positions = [];

  /* Queued, and the trader closed before it was sent (not seen by the watcher yet): read live, not sent. */
  held[L] = [hlPos('ETH', 1, 2000, 2)];
  await copy.watch(L);
  const unseen = (await trades()).slice(-1)[0];
  held[L] = []; // the watcher hasn't read this yet
  const before = node.sent.length;
  out = await auto.tick();
  assert.equal(node.sent.length, before, 'nothing sent');
  assert.match((await intent(unseen.gmx_open_intent)).error, /no longer holds that position on Hyperliquid/);
  await copy.watch(L);

  /* Stopping: a queued open is cancelled; the grant ending stops the follow. */
  held[L] = [hlPos('ETH', 1, 2000, 2)];
  await copy.watch(L);
  const last = (await trades()).slice(-1)[0];
  await copy.stop(acct, f.id);
  assert.equal((await intent(last.gmx_open_intent)).status, 'cancelled');
  const { follow: f2 } = await copy.follow(acct, { ...FOLLOW, trade_usd: 400 });
  await auto.stop(acct);
  await copy.tick();
  const { rows: [after] } = await db.query('SELECT status, stop_reason FROM hl_copy_follows WHERE id = $1', [f2.id]);
  assert.equal(after.status, 'stopped');
  assert.match(after.stop_reason, /approval on GMX ended/);
});
