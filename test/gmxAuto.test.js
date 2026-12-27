/**
 * Automatic GMX trading in the trade service (src/gmx/auto.js, docs/GMX.md "Automatic trading"): the grant (a key the
 * signing service makes, terms the user's wallet signs, one approval transaction), copies of a followed GMX trader
 * queued from its signals, sent as the signing service signs them and read back from GMX's events, a stop-loss once a
 * copy executes, a close sized so the user's own position is never closed, the stop-loss cancelled after, and an ended
 * grant's key emptied back to the user and shredded. GMX's API, its indexer, Arbitrum and the signing service are
 * stand-ins. With a database when TEST_DATABASE_URL is set.
 */
const test = require('node:test');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const { ethers } = require('ethers');

const RECEIVER = '0x' + 'b1'.repeat(20);
const AUTO_FEE = '0x' + 'b2'.repeat(20);
Object.assign(process.env, {
  GMX_ENABLED: 'true', GMX_UI_FEE_RECEIVER: RECEIVER, GMX_UI_FEE_TENTHS_BPS: '10', GMX_AUTO_ENABLED: 'true',
  GMX_AUTO_UI_FEE_RECEIVER: AUTO_FEE, JWT_SECRET: 'test-secret', NEW_WALLET_CHECK_CHAINS: '',
});
if (process.env.TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
for (const k of Object.keys(require.cache)) if (k.includes('/src/')) delete require.cache[k];

const user = ethers.Wallet.createRandom();
const U = user.address.toLowerCase();
const L = ethers.Wallet.createRandom().address.toLowerCase(); // the trader followed
const SUB = ethers.Wallet.createRandom().address.toLowerCase(); // the key the signing service makes
const { C, rpc, gmxApi, chainState, position, order, ETH_MARKET, e30 } = require('./helpers/gmxChain').install({ U, RECEIVER });
chainState.uints[C.uiFeeFactorKey(AUTO_FEE)] = 5n * 10n ** 26n;
// The trader followed holds what the tests' signals open: an automatic open reads them live before it's sent.
const leaderHolds = () => [C.ADDRESSES.weth, C.ADDRESSES.usdc].map(t => position({ account: L, collateralToken: t, sizeUsd: 10000n * e30 }));
chainState.accounts[L] = leaderHolds();

/* Arbitrum's transaction methods, on top of the helper's reads: what's sent, its receipts and GMX's order events. */
const node = { nonce: 0, sent: [], receipts: {}, logs: [], head: 1000, estimate: 3000000n, estimateFails: null, callTags: [], pool: new Set(), nonceOf: new Map() };
// As a real node's: the pending count goes past what's in its pool (each transaction it took, by nonce), on from the
// last mined; a transaction it didn't take isn't counted (GX2-2).
const pendingNonce = () => { let n = node.nonce; while (node.pool.has(n)) n += 1; return n; };

const reads = rpc.evmRpc;
rpc.evmRpc = async (chain, method, params) => {
  if (method === 'eth_getTransactionCount') return ethers.toQuantity(params[1] === 'latest' ? (node.minedNonce !== undefined ? node.minedNonce : node.nonce) : pendingNonce());
  if (method === 'eth_estimateGas') { if (node.estimateFails) throw new Error(node.estimateFails); return ethers.toQuantity(node.estimate); }
  if (method === 'eth_sendRawTransaction') { node.sent.push(params[0]); return ethers.keccak256(params[0]); }
  if (method === 'eth_getTransactionReceipt') return node.receipts[params[0]] || null;
  if (method === 'eth_blockNumber') return ethers.toQuantity(node.head);
  if (method === 'eth_call') node.callTags.push(params[1]);
  if (method === 'eth_getLogs') {
    const [from, to] = [params[0].fromBlock, params[0].toBlock].map(b => (b === 'latest' ? Infinity : Number(BigInt(b))));
    return node.logs.filter(l => l.topics[2] === params[0].topics[2] && params[0].topics[1].includes(l.topics[1]) && Number(BigInt(l.blockNumber)) >= from && Number(BigInt(l.blockNumber)) <= to);
  }
  return reads(chain, method, params);
};

/* GMX's indexer: the account's executed decreases (positionChanges), and how far it has read. */
const squid = { height: 1000, changes: [], calls: [] };
gmxApi.setSquidTransport(async (_url, body) => {
  squid.calls.push(body.variables);
  return { status: 200, data: { data: { squidStatus: { height: squid.height }, positionChanges: squid.changes.filter(c => c.block >= body.variables.b) } } };
});

/* The signing service: makes the key, keeps the terms, signs what it's asked (its own policy is test/gmxSignerPolicy). */
const signerClient = require('../src/signer/client');
const signer = { terms: [], signed: [], shredded: [], refuse: null, kept: new Map(), rebroadcasts: [], intents: new Map(), loseAnswer: 0 };
signerClient.gmxMakeKey = async ({ key_id: keyId }) => { assert.match(keyId, /^gmx-sub-[0-9a-f]{32}$/); return { address: ethers.getAddress(SUB) }; };
signerClient.gmxSendTerms = async body => { signer.terms.push(body); return { ok: true }; };
signerClient.gmxSign = async req => {
  if (signer.refuse) { const e = new Error(signer.refuse); e.refused = true; e.code = 'refused'; e.status = 422; throw e; }
  // One transaction per intent, as the signing service keeps it (asked again, it answers with what it signed).
  if (req.intent && signer.intents.has(req.intent)) return { tx_hash: signer.intents.get(req.intent), sent: true };
  signer.signed.push(req);
  // The signing service sends what it signs itself and keeps it; the trade service gets only its hash (SG2-6).
  const raw = ethers.hexlify(ethers.toUtf8Bytes(`signed ${signer.signed.length}`));
  signer.kept.set(ethers.keccak256(raw), raw);
  if (req.intent) signer.intents.set(req.intent, ethers.keccak256(raw));
  node.sent.push(raw);
  node.pool.add(req.gas?.nonce); node.nonceOf.set(ethers.keccak256(raw), req.gas?.nonce);
  // Signed and sent, but its answer lost on the way back.
  if (signer.loseAnswer > 0) { signer.loseAnswer -= 1; throw new Error('the signing service didn\'t answer: socket hang up'); }
  return { tx_hash: ethers.keccak256(raw), sent: true };
};
signerClient.gmxIntent = async ({ subaccount, intent }) => {
  assert.equal(subaccount, SUB);
  if (!signer.intents.has(intent)) { const e = new Error('This service signed nothing for that intent.'); e.refused = true; e.code = 'unknown_intent'; e.status = 404; throw e; }
  return { tx_hash: signer.intents.get(intent) };
};
signerClient.gmxRebroadcast = async ({ subaccount, tx_hash: hash }) => {
  assert.equal(subaccount, SUB);
  signer.rebroadcasts.push(hash);
  if (signer.kept.has(hash)) { node.sent.push(signer.kept.get(hash)); node.pool.add(node.nonceOf.get(hash)); }
  return { sent: signer.kept.has(hash) };
};
signerClient.gmxShredKey = async body => { signer.shredded.push(body); return { ok: true }; };

/* GMX's DataStore view of the key, as gmx/subaccount.js reads it. */
const S = require('../src/gmx/subaccount');
let sub = { listed: false };
S.status = async (account, key) => { assert.equal(account, U); assert.equal(key, SUB); return sub; };

const auto = require('../src/gmx/auto');
const { EVENT_LOG2, EV, pad32 } = auto._internals;
const lastSigned = () => signer.signed[signer.signed.length - 1];
const lastTx = () => ethers.keccak256(node.sent[node.sent.length - 1]);
/** Mines the last transaction sent, with GMX's OrderCreated for `key`; executed (or cancelled) in the next block. */
function mine({ key, executed = true, cancelled = false, block = node.head + 1, created = true } = {}) {
  const tx = lastTx();
  node.receipts[tx] = { status: '0x1', blockNumber: ethers.toQuantity(block), logs: created ? [{ address: C.ADDRESSES.eventEmitter, topics: [EVENT_LOG2, EV.created, key, pad32(U)], data: '0x' }] : [] };
  if (executed) node.logs.push({ blockNumber: ethers.toQuantity(block + 1), topics: [EVENT_LOG2, EV.executed, key, pad32(U)], data: '0x' });
  if (cancelled) node.logs.push({ blockNumber: ethers.toQuantity(block + 1), topics: [EVENT_LOG2, EV.cancelled, key, pad32(U)], data: '0x' });
  node.nonce += 1;
  node.head = block + 2;
  squid.height = node.head;
}

test.after(() => process.env.TEST_DATABASE_URL && require('../src/config/db').getPool().end());

test('automatic GMX trading: the grant, copies sent and read back, stop-losses, closes and the key retired', { skip: !process.env.TEST_DATABASE_URL && 'set TEST_DATABASE_URL to run' }, async () => {
  const db = require('../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../src/config/migrate').migrate();
  const regions = require('../src/compliance/regions');
  for (const v of ['gmx', 'gmx_auto']) await regions.set(v, [], { wallet: '0xtest', reason: 'tests run from no country' });
  const copy = require('../src/gmx/copy');
  const { rows: [acct] } = await db.query('INSERT INTO accounts (wallet) VALUES ($1) RETURNING *', [U]);
  const refused = (p, code) => assert.rejects(p, err => { assert.equal(err.code, code, err.message); return true; });
  const intents = async kind => (await db.query('SELECT * FROM gmx_auto_intents WHERE kind = $1 ORDER BY created_at', [kind])).rows;
  const signal = async (kind, o = {}) => (await db.query(
    `INSERT INTO gmx_copy_signals (leader, kind, market, symbol, name, collateral_token, is_long, size_usd, entry_price, leverage, opened_at, seen_at)
     VALUES ($1, $2, $3, 'ETH', 'ETH/USD [WETH-USDC]', $4, true, 10000, $5, 10, $6, now() - ($7 || ' seconds')::interval) RETURNING *`,
    [L, kind, ETH_MARKET, o.collateral || C.ADDRESSES.weth, o.entry ?? 2000, o.openedAt || Math.floor(Date.now() / 1000), String(o.agoS || 0)])).rows[0];

  /* The grant. */
  const prep = await auto.prepare(acct, { max_trade_usd: 2000, max_day_usd: 5000, max_leverage: 5, days: 7, max_orders: 100, float_eth: 0.003, top_up_eth: 0.0005 });
  assert.equal(prep.grant.status, 'pending');
  assert.equal(prep.grant.subaccount, SUB);
  // No approval until the terms are signed: it sends the key ETH only they let the signing service send back (GX2-8).
  assert.equal(prep.approval, undefined, 'no approval before the terms are signed');
  assert.equal(prep.terms.subaccount.toLowerCase(), SUB);
  await refused(auto.prepare({ ...acct, wallet: null }, {}), 'no_wallet');
  await refused(auto.prepare(acct, { max_trade_usd: 2000, max_day_usd: 5000, max_leverage: 99 }), 'bad_request');

  // Terms signed by another wallet are refused; the user's own are checked, sent to the signing service and kept.
  const td = prep.typed_data;
  const other = ethers.Wallet.createRandom();
  await refused(auto.signTerms(acct, { grant_id: prep.grant.id, issued_at: td.message.issuedAt, signature: await other.signTypedData(td.domain, td.types, td.message) }), 'wrong_signer');
  await refused(auto.activate(acct, { grant_id: prep.grant.id }), 'no_terms');
  const signedTerms = await auto.signTerms(acct, { grant_id: prep.grant.id, issued_at: td.message.issuedAt, signature: await user.signTypedData(td.domain, td.types, td.message) });
  const calls = S.ROUTER.decodeFunctionData('multicall', signedTerms.approval.data)[0].map(d => S.ROUTER.parseTransaction({ data: d }));
  assert.deepEqual(calls.map(c => c.name), ['sendNativeToken', 'addSubaccount', 'setSubaccountExpiresAt', 'setMaxAllowedSubaccountActionCount', 'setSubaccountAutoTopUpAmount']);
  assert.ok(calls.every(c => c.args[0].toLowerCase() === SUB), 'every call names the key, nothing else');
  assert.equal(signedTerms.approval.to.toLowerCase(), S.SUBACCOUNT_ROUTER);
  assert.equal(signedTerms.approval.value, ethers.parseEther('0.003').toString(), 'the float, sent to the key in the same transaction');
  assert.equal(calls[0].args[1], ethers.parseEther('0.003'));
  assert.equal(Number(calls[2].args[2]) * 1000, prep.terms.validUntil - (prep.terms.validUntil % 1000), 'GMX\'s expiry is the terms\' end');
  assert.equal(calls[3].args[2], 100n);
  assert.equal(calls[4].args[1], ethers.parseEther('0.0005'));
  assert.equal(signer.terms.length, 1);
  assert.equal(signer.terms[0].terms.account.toLowerCase(), U);

  // Not on until GMX shows the approval, with an expiry no later than the terms'.
  await refused(auto.activate(acct, { grant_id: prep.grant.id }), 'not_approved_yet');
  sub = { listed: true, expires_at: Math.floor(prep.terms.validUntil / 1000) + 7200, max_count: 100, count: 0, top_up: 0n, disabled: false };
  await refused(auto.activate(acct, { grant_id: prep.grant.id }), 'expiry_past_terms');
  sub.expires_at = Math.floor(prep.terms.validUntil / 1000);
  assert.equal((await auto.activate(acct, { grant_id: prep.grant.id })).grant.status, 'active');

  /* A followed trader, copied automatically. */
  const { follow: f } = await copy.follow(acct, { leader: L, collateral_usdc: 100, max_leverage: 8, stop_loss_pct: 5, max_drift_pct: 1, automatic: true });
  assert.equal(f.automatic, true);
  await signal('open', { agoS: 300, openedAt: Math.floor(Date.now() / 1000) - 300 }); // seen five minutes ago: too late to copy
  await signal('open');
  await auto.queueRecent([L]);
  await auto.queueRecent([L]);
  let opens = await intents('open');
  assert.equal(opens.length, 1, 'one copy of the fresh open, queued once');
  assert.equal(Number(opens[0].collateral_usdc), 100);
  assert.equal(Number(opens[0].size_usd), 500, '$100 at 5×: the trader\'s 10×, the follow\'s 8× and the grant\'s 5×, the least');

  // Not sent without the USDC approved to GMX's Router; nothing is signed.
  chainState.allowance = 0n;
  let out = await auto.tick();
  assert.match(out[0].error, /approved 0 USDC to GMX's Router/);
  assert.equal(signer.signed.length, 0);

  // Sent: what's asked of the signing service, then the transaction it signed, as it signed it.
  const open2 = await signal('open', { openedAt: Math.floor(Date.now() / 1000) + 1 });
  await auto.queueRecent([L]);
  chainState.allowance = 10n ** 9n;
  out = await auto.tick();
  assert.equal(out[0].status, 'sent', JSON.stringify(out));
  let req = lastSigned();
  assert.equal(req.kind, 'open');
  assert.deepEqual([req.account, req.subaccount, req.terms_issued_at], [U, SUB, prep.terms.issuedAt]);
  assert.deepEqual([req.open.market, req.open.is_long, req.open.size_usd, req.open.collateral_usdc], [ETH_MARKET, true, '500.00', '100000000']);
  assert.equal(BigInt(req.open.acceptable_price), (2001n * 10n ** 12n * 10025n) / 10000n, 'half the band over GMX\'s max price');
  assert.equal(req.gas.nonce, 0);
  assert.equal(req.gas.gas_limit, 3900000, 'GMX\'s estimate with 30% headroom');
  assert.equal(node.sent.length, 1);
  assert.equal(lastTx(), out[0].tx_hash);

  // Read back: GMX's order key from the receipt, executed in the next block, then the copy's stop-loss queued.
  const KEY1 = '0x' + '11'.repeat(32);
  mine({ key: KEY1 });
  chainState.positions = [position({ sizeUsd: 500n * e30 })]; // the copy's position, once GMX executed it
  await auto.tick();
  [opens] = [await intents('open')];
  const copied = opens.find(o => Number(o.signal_id) === Number(open2.id));
  assert.equal(copied.status, 'done');
  assert.equal(copied.order_key, KEY1);
  assert.equal(Number(copied.exec_block), node.head - 1);
  assert.equal(Number(copied.filled_usd), 500);
  let [stop] = await intents('stop');
  assert.equal(Number(stop.size_usd), 500);
  // The stop-loss is sent (of what's left of the copy, in the position it opened): 5% under GMX's min price, filling at
  // most 2% under that.
  await db.query(`UPDATE gmx_auto_intents SET tried_at = NULL`);
  out = await auto.tick();
  req = lastSigned();
  assert.equal(req.kind, 'stop', JSON.stringify(out));
  const trigger = (1999n * 10n ** 12n * 9500n) / 10000n;
  assert.equal(BigInt(req.stop.trigger_price), trigger);
  assert.equal(BigInt(req.stop.acceptable_price), (trigger * 9800n) / 10000n);
  const STOP_KEY = '0x' + '22'.repeat(32);
  mine({ key: STOP_KEY, executed: false });
  await auto.tick();
  [stop] = await intents('stop');
  assert.equal(stop.status, 'done', 'a stop-loss is done once GMX holds it');
  assert.equal(stop.order_key, STOP_KEY);

  /* The trader closes: the copy's close, never more than what's left of what it opened. */
  const close1 = await signal('close', { openedAt: Number(open2.opened_at) });
  await auto.queueRecent([L]);
  let closes = await intents('close');
  assert.equal(closes.length, 1);
  assert.equal(closes[0].close_of, copied.id);
  // The user has since closed $200 of that position by hand (GMX's indexer), and holds $800 in all.
  chainState.positions = [position({ sizeUsd: 800n * e30 })];
  squid.changes = [{ id: 'own', sizeDeltaUsd: (200n * e30).toString(), block: Number(copied.exec_block) + 1 }];
  // Behind the chain, since before the copy executed, by more than the chain's own logs are read for alone
  // (LOGS_ONLY_BLOCKS): a close is never sized on old data.
  squid.height = node.head - 100;
  node.head += 20000;
  out = await auto.tick();
  assert.match(out.find(o => o.id === closes[0].id).error, /indexer hasn't caught up/);
  squid.height = node.head;
  await db.query(`UPDATE gmx_auto_intents SET tried_at = NULL`);
  out = await auto.tick();
  req = lastSigned();
  assert.equal(req.kind, 'close', JSON.stringify(out));
  assert.equal(req.close.size_usd, '300.000000', '$500 copied less the $200 the user closed: never the user\'s own $500');
  assert.equal(BigInt(req.close.acceptable_price), (1999n * 10n ** 12n * 9975n) / 10000n);
  assert.equal(squid.calls.at(-1).c, ethers.getAddress(C.ADDRESSES.usdc), 'the copy\'s USDC position only');
  mine({ key: '0x' + '33'.repeat(32) });
  // Its stop-loss, still on GMX, is cancelled after.
  chainState.orders = [order(STOP_KEY)];
  await auto.tick();
  const [cancel] = await intents('cancel');
  assert.equal(cancel.order_key, STOP_KEY);
  await db.query(`UPDATE gmx_auto_intents SET tried_at = NULL`);
  await auto.tick();
  assert.deepEqual([lastSigned().kind, lastSigned().cancel.order_key], ['cancel', STOP_KEY]);

  // The trader opens again: that old close isn't a close of the new copy.
  await signal('open', { openedAt: Number(open2.opened_at) + 5 });
  await auto.queueRecent([L]);
  await db.query(`UPDATE gmx_auto_intents SET tried_at = NULL`);
  await auto.tick();
  mine({ key: '0x' + '44'.repeat(32) });
  await auto.tick();
  await auto.queueRecent([L]);
  closes = await intents('close');
  assert.equal(closes.length, 1, 'no close queued for the new copy from the trader\'s earlier close');
  assert.ok(Number(close1.id) < Number((await intents('open')).at(-1).signal_id));
  // Had the first copy's close failed, the trader's next close is of their next position, not that one: only the
  // newer copy's close is queued.
  await db.query(`UPDATE gmx_auto_intents SET status = 'failed' WHERE id = $1`, [closes[0].id]);
  await signal('close', { openedAt: Number(open2.opened_at) + 5 });
  await auto.queueRecent([L]);
  const queued = (await intents('close')).filter(c => c.status === 'queued');
  assert.deepEqual(queued.map(c => c.close_of), [(await intents('open')).at(-1).id], 'a close only of the copy of the position the trader closed');
  await db.query(`UPDATE gmx_auto_intents SET status = 'cancelled' WHERE kind = 'close' AND status = 'queued'`);
  await db.query(`UPDATE gmx_auto_intents SET status = 'done' WHERE id = $1`, [closes[0].id]);

  // GMX cancelled an open: nothing changed, and no stop-loss for it.
  await signal('open', { openedAt: Number(open2.opened_at) + 9, collateral: C.ADDRESSES.usdc });
  await auto.queueRecent([L]);
  await db.query(`UPDATE gmx_auto_intents SET tried_at = NULL`);
  await auto.tick();
  mine({ key: '0x' + '55'.repeat(32), executed: false, cancelled: true });
  await auto.tick();
  const cancelledOpen = (await intents('open')).at(-1);
  assert.equal(cancelledOpen.status, 'cancelled');
  assert.equal((await intents('stop')).filter(s => s.close_of === cancelledOpen.id).length, 0);

  /* What only the trade service decides: drift, region, the wallet. */
  await signal('open', { openedAt: Number(open2.opened_at) + 20, entry: 1900 });
  await auto.queueRecent([L]);
  await db.query(`UPDATE gmx_auto_intents SET tried_at = NULL`);
  out = await auto.tick();
  assert.ok(out.some(o => /moved 5\.26% against you/.test(o.error || '')), JSON.stringify(out));
  await db.query(`UPDATE gmx_auto_grants SET country = 'US'`);
  await regions.set('gmx_auto', ['US'], { wallet: '0xtest', reason: 'test' });
  await signal('open', { openedAt: Number(open2.opened_at) + 30 });
  assert.equal((await auto.queueRecent([L])).length, 0, 'no copy queued in a blocked region');
  await regions.set('gmx_auto', [], { wallet: '0xtest', reason: 'test' });
  await db.query(`UPDATE gmx_auto_grants SET country = NULL`);

  // The signing service's refusal of an open fails it; nothing is broadcast.
  const sentBefore = node.sent.length;
  await signal('open', { openedAt: Number(open2.opened_at) + 40 });
  await auto.queueRecent([L]);
  signer.refuse = 'over the user\'s 24-hour amount';
  await db.query(`UPDATE gmx_auto_intents SET tried_at = NULL`);
  out = await auto.tick();
  signer.refuse = null;
  assert.ok(out.some(o => /signing service refused it: over the user's 24-hour amount/.test(o.error || '')));
  assert.equal(node.sent.length, sentBefore);

  /* Stopping: never refused; queued opens aren't sent; the key's ETH back to the wallet, then shredded. */
  await signal('open', { openedAt: Number(open2.opened_at) + 50 });
  await auto.queueRecent([L]);
  const stopped = await auto.stop(acct);
  assert.equal(stopped.stopped, true);
  assert.equal(S.ROUTER.parseTransaction({ data: stopped.remove.data }).name, 'removeSubaccount');
  assert.equal(S.ROUTER.parseTransaction({ data: stopped.remove.data }).args[0].toLowerCase(), SUB);
  assert.equal((await intents('open')).at(-1).status, 'failed');
  // Nothing of the grant's is still in flight before its key is emptied: what was sent is mined first.
  chainState.eth = 10n ** 15n;
  node.estimate = 25000n; // Arbitrum's estimate for a transfer: more than 21,000, for its L1 data
  await auto.tick();
  assert.equal(signer.signed.filter(r => r.kind === 'sweep').length, 0, 'not while its orders are still being sent');
  for (const r of (await db.query(`SELECT tx_hash FROM gmx_auto_intents WHERE status = 'sent'`)).rows) node.receipts[r.tx_hash] = { status: '0x1', blockNumber: ethers.toQuantity(node.head), logs: [] };
  await auto.tick();
  req = lastSigned();
  assert.equal(req.kind, 'sweep');
  assert.equal(req.gas.gas_limit, 32500, 'the chain\'s estimate with headroom, not a flat 21,000 (#219 review)');
  assert.equal(BigInt(req.sweep.value), 10n ** 15n - 32500n * BigInt(req.gas.max_fee_per_gas), 'all of it but the gas, to the user\'s wallet (the signing service sends it only there)');
  const { rows: [kept] } = await db.query('SELECT sweep_tx, sweep_nonce FROM gmx_auto_grants');
  assert.ok(kept.sweep_tx && kept.sweep_nonce !== null, 'its hash kept (the signing service sent it, and keeps it as signed)');
  assert.equal(node.sent.at(-1), signer.kept.get(kept.sweep_tx), 'sent by the signing service');
  assert.equal(signer.shredded.length, 0, 'not shredded before the sweep is mined');
  // Mined, but a sweep pays less than its fee cap: what's left, read at its block, is swept too if it's worth a sweep.
  node.receipts[lastTx()] = { status: '0x1', blockNumber: ethers.toQuantity(node.head), logs: [] };
  node.nonce += 1;
  const cost = 32500n * BigInt(req.gas.max_fee_per_gas);
  chainState.eth = cost + 3n * 10n ** 12n;
  await auto.tick();
  assert.equal(signer.shredded.length, 0, 'not shredded while it holds more than a sweep costs (#219 review)');
  await auto.tick();
  req = lastSigned();
  assert.equal(req.kind, 'sweep');
  assert.equal(BigInt(req.sweep.value), 3n * 10n ** 12n, 'the residue, less the gas, swept too');
  node.receipts[lastTx()] = { status: '0x1', blockNumber: ethers.toQuantity(node.head), logs: [] };
  chainState.eth = 10n ** 11n; // dust: not worth a sweep
  await auto.tick();
  assert.equal(signer.shredded.length, 1);
  const { rows: [g] } = await db.query('SELECT * FROM gmx_auto_grants');
  assert.ok(g.swept_at && g.shredded_at);
  assert.equal(g.end_reason, 'stopped by the user');
  assert.equal((await auto.stop(acct)).stopped, false, 'stopping again is no error');
});

test('#219 review: unknown leverage, a closed trader, exits sized on the whole position, nothing failed that can still land, the sweep kept', { skip: !process.env.TEST_DATABASE_URL && 'set TEST_DATABASE_URL to run' }, async () => {
  const db = require('../src/config/db');
  const copy = require('../src/gmx/copy');
  const { EVENT_LOG1, DATA } = auto._internals;
  const { rows: [acct] } = await db.query('SELECT * FROM accounts WHERE wallet = $1', [U]);
  // A clean slate from the first test: its signals too old to copy, nothing of its own in flight.
  await db.query(`UPDATE gmx_copy_signals SET seen_at = now() - interval '2 hours'`);
  await db.query(`UPDATE gmx_auto_intents SET status = 'failed' WHERE status IN ('queued', 'sending', 'sent')`);
  const intent = async id => (await db.query('SELECT * FROM gmx_auto_intents WHERE id = $1', [id])).rows[0];
  const byKind = async kind => (await db.query('SELECT * FROM gmx_auto_intents WHERE kind = $1 ORDER BY created_at', [kind])).rows;
  let at = Math.floor(Date.now() / 1000) + 100;
  const signal = async (kind, o = {}) => (await db.query(
    `INSERT INTO gmx_copy_signals (leader, kind, market, symbol, name, collateral_token, is_long, size_usd, entry_price, leverage, opened_at, seen_at)
     VALUES ($1, $2, $3, 'ETH', 'ETH/USD [WETH-USDC]', $4, true, 10000, 2000, $5, $6, now()) RETURNING *`,
    [L, kind, ETH_MARKET, C.ADDRESSES.weth, o.leverage === undefined ? 10 : o.leverage, o.openedAt || (at += 10)])).rows[0];
  const ready = () => db.query(`UPDATE gmx_auto_intents SET tried_at = NULL`);

  /* A new grant. Replacing a pending one never ends one turned on meanwhile. */
  const prep = await auto.prepare(acct, { max_trade_usd: 2000, max_day_usd: 5000, max_leverage: 5, days: 7, max_orders: 100, float_eth: 0.003, top_up_eth: 0.0005 });
  const { rows: [pending] } = await db.query('SELECT * FROM gmx_auto_grants WHERE id = $1', [prep.grant.id]);
  await db.query(`UPDATE gmx_auto_grants SET status = 'active' WHERE id = $1`, [pending.id]);
  assert.equal(await auto.end(pending, 'replaced by a new approval', db, { onlyPending: true }), null, 'a grant turned on meanwhile isn\'t ended as a pending one');
  assert.equal((await db.query('SELECT status FROM gmx_auto_grants WHERE id = $1', [pending.id])).rows[0].status, 'active');
  await db.query(`UPDATE gmx_auto_grants SET status = 'pending' WHERE id = $1`, [pending.id]);
  const td = prep.typed_data;
  await auto.signTerms(acct, { grant_id: prep.grant.id, issued_at: td.message.issuedAt, signature: await user.signTypedData(td.domain, td.types, td.message) });
  sub = { listed: true, expires_at: Math.floor(prep.terms.validUntil / 1000), max_count: 100, count: 0, top_up: 0n, disabled: false };
  assert.equal((await auto.activate(acct, { grant_id: prep.grant.id })).grant.status, 'active');
  const { rows: [f] } = await db.query(`SELECT * FROM gmx_copy_follows WHERE account_id = $1 AND status = 'active'`, [acct.id]);
  assert.equal(f.automatic, true);
  chainState.allowance = 10n ** 9n;
  node.estimate = 3000000n;

  /* The trader's leverage couldn't be read: not copied at the user's ceiling, not copied at all. */
  await signal('open', { leverage: null });
  assert.equal((await auto.queueRecent([L])).filter(r => r.kind === 'open').length, 0);

  /* The trader closed before the copy was sent: not sent. */
  const early = await signal('open');
  const [queuedOpen] = await auto.queueRecent([L]);
  assert.equal(Number(queuedOpen.signal_id), Number(early.id));
  await signal('close', { openedAt: Number(early.opened_at) });
  await auto.tick();
  assert.match((await intent(queuedOpen.id)).error, /trader closed that position before it was sent/);

  /* A copy, executed, with its stop-loss on GMX. Done and the stop-loss are written together. */
  const sA = await signal('open');
  const [openA] = (await auto.queueRecent([L])).filter(r => Number(r.signal_id) === Number(sA.id));
  assert.equal(Number(openA.signal_id), Number(sA.id));
  await ready();
  await auto.tick();
  assert.equal((await intent(openA.id)).status, 'sent');
  const KEY_A = '0x' + 'a1'.repeat(32);
  mine({ key: KEY_A });
  // The stop-loss can't be written: the copy isn't marked done either, so the next pass does both.
  const realTx = db.tx;
  db.tx = fn => realTx(c => fn({ query: (sql, p) => (/INSERT INTO gmx_auto_intents/.test(sql) && /'stop'/.test(sql) ? Promise.reject(new Error('connection lost')) : c.query(sql, p)) }));
  let out = await auto.tick();
  db.tx = realTx;
  assert.ok(out.some(o => /connection lost/.test(o.error || '')), JSON.stringify(out));
  assert.equal((await intent(openA.id)).status, 'sent', 'not done without its stop-loss');
  assert.equal((await byKind('stop')).filter(s => s.close_of === openA.id).length, 0);
  await auto.tick();
  const doneA = await intent(openA.id);
  assert.equal(doneA.status, 'done');
  const [stopA] = (await byKind('stop')).filter(s => s.close_of === openA.id);
  assert.ok(stopA, 'done and its stop-loss, together');
  await ready();
  await auto.tick();
  const STOP_A = '0x' + 'a2'.repeat(32);
  mine({ key: STOP_A, executed: false });
  await auto.tick();
  assert.equal((await intent(stopA.id)).order_key, STOP_A);

  /* The trader closes: the copy's exit is sized on everything that reduced the position since, but another copy's exits. */
  // Another automatic copy of the same position (another follow's), its stop-loss executed for $100 of it.
  const otherOpen = crypto.randomUUID();
  const OTHER_STOP = '0x' + 'b3'.repeat(32);
  await db.query(`INSERT INTO gmx_auto_intents (id, account_id, grant_id, market, is_long, kind, size_usd, source, status, filled_usd, exec_block) VALUES ($1, $2, $3, $4, true, 'open', 100, 'copy', 'done', 100, 1)`, [otherOpen, acct.id, prep.grant.id, ETH_MARKET]);
  const otherStop = crypto.randomUUID();
  await db.query(`INSERT INTO gmx_auto_intents (id, account_id, grant_id, market, is_long, kind, size_usd, source, status, close_of, nonce, tx_hash, sent_at)
                  VALUES ($1, $2, $3, $4, true, 'stop', 100, 'copy', 'sent', $5, 999999, $6, now())`, [otherStop, acct.id, prep.grant.id, ETH_MARKET, otherOpen, '0x' + 'ee'.repeat(32)]);
  const closeSig = await signal('close', { openedAt: Number(sA.opened_at) });
  const [closeA] = (await auto.queueRecent([L])).filter(r => r.kind === 'close');
  assert.equal(closeA.close_of, openA.id);
  assert.ok(Number(closeSig.id) > Number(sA.id));
  chainState.positions = [position({ sizeUsd: 1000n * e30 })];
  const exec = Number(doneA.exec_block);
  // While the other copy's stop-loss is still being placed (no order key yet), a reduction can't be told apart: wait.
  await ready();
  out = await auto.tick();
  assert.match(out.find(o => o.id === closeA.id).error, /another copy's order for this position is still being placed/);
  await db.query(`UPDATE gmx_auto_intents SET status = 'done', order_key = $2 WHERE id = $1`, [otherStop, OTHER_STOP]);
  // The indexer, read up to 10 blocks back: the other copy's stop-loss ($100, left out) and the user's own $50 by hand.
  squid.changes = [
    { id: 'other', orderKey: OTHER_STOP, sizeDeltaUsd: (100n * e30).toString(), block: exec + 1 },
    { id: 'hand', orderKey: '0x' + 'c4'.repeat(32), sizeDeltaUsd: (50n * e30).toString(), block: exec + 1 },
  ];
  node.head += 20;
  squid.height = node.head - 10;
  // And in the 10 blocks it hasn't read, $25 more by hand, from GMX's own PositionDecrease event on the chain.
  const items = (pairs = []) => [pairs, []];
  const decrease = (usd, key, o = {}) => ({
    address: o.address || C.ADDRESSES.eventEmitter, blockNumber: ethers.toQuantity(node.head - 5), transactionHash: ethers.id(key), logIndex: '0x0',
    topics: [EVENT_LOG1, ethers.id('PositionDecrease'), pad32(U)],
    data: ethers.AbiCoder.defaultAbiCoder().encode(['address', 'string', DATA], [C.ADDRESSES.eventEmitter, 'PositionDecrease', [
      items([['account', U], ['market', o.market || ETH_MARKET], ['collateralToken', C.ADDRESSES.usdc]]),
      items([['sizeDeltaUsd', usd * e30]]), items(), items([['isLong', true]]), items([['orderKey', key], ['positionKey', ethers.ZeroHash]]), items(), items(),
    ]]),
  });
  node.logs.push(decrease(25n, '0x' + 'd5'.repeat(32)));
  node.logs.push(decrease(40n, '0x' + 'd6'.repeat(32), { address: '0x' + '99'.repeat(20) })); // not GMX's EventEmitter
  node.logs.push(decrease(40n, '0x' + 'd7'.repeat(32), { market: '0x' + '12'.repeat(20) })); // another market
  await ready();
  out = await auto.tick();
  let req = lastSigned();
  assert.equal(req.kind, 'close', JSON.stringify(out));
  assert.equal(req.close.size_usd, '425.000000', '$500 copied less the user\'s $50 and $25: never the other copy\'s $100, never sized on the indexer alone');
  assert.ok(node.callTags.includes(ethers.toQuantity(node.head)), 'the position read at the block the reductions are counted to');
  // A decrease the indexer has read past that block isn't in the position read there either: not counted.
  const { reducedSince } = auto._internals;
  const [h0, c0] = [squid.height, squid.changes];
  squid.height = node.head + 5;
  squid.changes = [{ id: 'later', orderKey: '0x' + 'c5'.repeat(32), sizeDeltaUsd: (30n * e30).toString(), block: node.head + 2 }];
  assert.equal((await reducedSince(U, ETH_MARKET, true, exec, { head: node.head })).usd, 0);
  squid.changes = [{ ...squid.changes[0], block: node.head }];
  assert.equal((await reducedSince(U, ETH_MARKET, true, exec, { head: node.head })).usd, 30);
  [squid.height, squid.changes] = [h0, c0];

  /* Sent and not mined for a long while, its nonce still free: still in flight, sent again, never failed. */
  const sentBefore = node.sent.length;
  const raw = signer.kept.get((await intent(closeA.id)).tx_hash);
  await db.query(`UPDATE gmx_auto_intents SET sent_at = now() - interval '20 minutes' WHERE id = $1`, [closeA.id]);
  await auto.tick();
  assert.equal((await intent(closeA.id)).status, 'sent', 'a transaction that can still be mined isn\'t failed for its age');
  assert.equal(node.sent.length, sentBefore + 1);
  assert.equal(node.sent.at(-1), raw, 'sent again only as signed, by the signing service');
  mine({ key: '0x' + 'a3'.repeat(32) });
  chainState.orders = []; // GMX dropped the stop-loss with the position: its cancel has nothing to do
  await auto.tick();
  assert.equal((await intent(closeA.id)).status, 'done');
  assert.ok((await byKind('cancel')).some(c => c.order_key === STOP_A), 'the copy\'s stop-loss cancelled after, in the same write');

  /* Mined, not executed for a day: in flight while GMX still holds the order; failed only once it doesn't. */
  const sB = await signal('open');
  const [openB] = (await auto.queueRecent([L])).filter(r => Number(r.signal_id) === Number(sB.id));
  await ready();
  await auto.tick();
  const KEY_B = '0x' + 'b1'.repeat(32);
  mine({ key: KEY_B, executed: false });
  await db.query(`UPDATE gmx_auto_intents SET sent_at = now() - interval '25 hours' WHERE id = $1`, [openB.id]);
  chainState.orders = [order(KEY_B)];
  await auto.tick();
  assert.equal((await intent(openB.id)).status, 'sent', 'GMX still holds it: its keepers can still execute it');
  assert.ok((await intent(openB.id)).mined_block);

  /* A copy closed by hand before its stop-loss is placed: no stop-loss sized on what the user holds of their own. */
  const sD = await signal('open');
  const [openD] = (await auto.queueRecent([L])).filter(r => Number(r.signal_id) === Number(sD.id));
  await ready();
  await auto.tick();
  mine({ key: '0x' + 'd1'.repeat(32) });
  squid.changes = [{ id: 'handD', orderKey: '0x' + 'd2'.repeat(32), sizeDeltaUsd: (500n * e30).toString(), block: node.head }];
  const signedD = signer.signed.length;
  await auto.tick(); // executed: its stop-loss is queued and tried in the same pass
  const [stopD] = (await byKind('stop')).filter(s => s.close_of === openD.id);
  assert.equal(stopD.status, 'failed');
  assert.match(stopD.error, /Not placed: what the copy opened was already closed/);
  assert.equal(signer.signed.length, signedD, 'nothing signed for it');

  /* An open sent but not mined when the grant ends: not sent again; it holds the key up only for a while. */
  const sC = await signal('open');
  const [openC] = (await auto.queueRecent([L])).filter(r => Number(r.signal_id) === Number(sC.id));
  await ready();
  await auto.tick();
  assert.equal((await intent(openC.id)).status, 'sent');
  await assert.rejects(require('../src/privacy/myData').deleteMine(acct, { confirm: 'DELETE' }), /Stop automatic trading on GMX/);
  await auto.stop(acct);
  await db.query(`UPDATE gmx_auto_intents SET sent_at = now() - interval '2 minutes' WHERE id = $1`, [openC.id]);
  chainState.eth = 10n ** 15n;
  node.estimate = 25000n;
  const n0 = node.sent.length;
  const signed0 = signer.signed.length;
  await auto.tick();
  assert.equal(node.sent.length, n0, 'an ended grant\'s unmined open isn\'t pushed again');
  assert.equal(signer.signed.length, signed0, 'no sweep while an order is mined and awaiting GMX, or sent not long ago');
  chainState.orders = [];
  await auto.tick();
  assert.match((await intent(openB.id)).error, /no longer holds it/);
  await db.query(`UPDATE gmx_auto_intents SET sent_at = now() - interval '20 minutes' WHERE id = $1`, [openC.id]);
  await auto.tick();
  req = lastSigned();
  assert.equal(req.kind, 'sweep', 'a long-unmined open no longer holds the key up: the sweep takes the next nonce');
  assert.equal((await intent(openC.id)).status, 'sent');

  /* The sweep: sent again as kept while unmined; refused onchain, the key is kept and nothing more is tried. */
  const { rows: [g1] } = await db.query('SELECT * FROM gmx_auto_grants WHERE id = $1', [prep.grant.id]);
  assert.ok(signer.kept.has(g1.sweep_tx));
  await db.query(`UPDATE gmx_auto_grants SET sweep_sent_at = now() - interval '2 minutes' WHERE id = $1`, [g1.id]);
  const n1 = node.sent.length;
  await auto.tick();
  assert.equal(node.sent.length, n1 + 1);
  assert.equal(node.sent.at(-1), signer.kept.get(g1.sweep_tx), 'sent again, as signed, by the signing service');
  node.receipts[g1.sweep_tx] = { status: '0x0', blockNumber: ethers.toQuantity(node.head), logs: [] };
  const shred0 = signer.shredded.length;
  await auto.tick();
  await auto.tick();
  const { rows: [g2] } = await db.query('SELECT * FROM gmx_auto_grants WHERE id = $1', [g1.id]);
  assert.match(g2.sweep_error, /refused onchain/);
  assert.equal(g2.swept_at, null);
  assert.equal(g2.shredded_at, null, 'the key still holds the ETH: kept');
  assert.equal(signer.shredded.length, shred0);
  assert.equal(signer.signed.filter(r => r.kind === 'sweep').length, 3, 'never signed again by itself (two from the first test, one here)');

  /* Many rows still waiting on the chain: a newer one is still read back, not left behind the oldest 50 for good. */
  await db.query(`INSERT INTO gmx_auto_intents (id, account_id, grant_id, market, is_long, kind, size_usd, source, status, nonce, tx_hash, sent_at, read_at)
                  SELECT gen_random_uuid(), $1, $2, $3, true, 'close', 10, 'copy', 'sent', 999999, '0x' || md5(i::text) || md5(i::text), now() - interval '1 hour', now()
                  FROM generate_series(1, 50) i`, [acct.id, prep.grant.id, ETH_MARKET]);
  const newer = crypto.randomUUID();
  await db.query(`INSERT INTO gmx_auto_intents (id, account_id, grant_id, market, is_long, kind, size_usd, source, status, nonce, tx_hash, sent_at)
                  VALUES ($1, $2, $3, $4, true, 'close', 10, 'copy', 'sent', 999999, $5, now())`, [newer, acct.id, prep.grant.id, ETH_MARKET, '0x' + 'ab'.repeat(32)]);
  await auto.tick();
  assert.ok((await intent(newer)).read_at, 'read back in the next pass');
  await db.query(`UPDATE gmx_auto_intents SET status = 'failed', finished_at = now() WHERE status = 'sent' AND nonce = 999999 AND account_id = $1`, [acct.id]);

  /* Settings that limit each other are checked against the row as it is: two changes at once never store a stop-loss
     past 100 / leverage between them (#219 review). */
  await db.query(`UPDATE gmx_copy_follows SET max_leverage = 5, stop_loss_pct = 10 WHERE id = $1`, [f.id]);
  const both = await Promise.allSettled([copy.update(acct, f.id, { max_leverage: 8 }), copy.update(acct, f.id, { stop_loss_pct: 15 })]);
  assert.equal(both.filter(r => r.status === 'rejected').length, 1, 'the second is checked against the first one\'s result, and refused');
  const { rows: [fNow] } = await db.query('SELECT * FROM gmx_copy_follows WHERE id = $1', [f.id]);
  assert.ok(Number(fNow.stop_loss_pct) < 100 / Number(fNow.max_leverage), `${fNow.stop_loss_pct}% at ${fNow.max_leverage}×`);
  // Only what a change names is written: one that turned automatic copying off stays off.
  await db.query(`UPDATE gmx_copy_follows SET automatic = false WHERE id = $1`, [f.id]);
  const upd = await copy.update(acct, f.id, { label: 'renamed' });
  assert.equal(upd.follow.label, 'renamed');
  assert.equal(upd.follow.automatic, false);

  /* Deleting the account's data: the follows go, the automatic copies stay as trades; the export has them. */
  const privacy = require('../src/privacy/myData');
  await db.query(`UPDATE gmx_auto_grants SET country = 'FR', seen_at = now() WHERE account_id = $1`, [acct.id]);
  const exported = await privacy.exportAll(acct);
  assert.ok(Array.isArray(exported.gmx_auto_grants) && exported.gmx_auto_grants.length >= 2, JSON.stringify(exported.gmx_auto_grants));
  assert.ok(Array.isArray(exported.gmx_auto_orders) && exported.gmx_auto_orders.length > 5);
  const { removed } = await privacy.deleteMine(acct, { confirm: 'DELETE' });
  assert.equal(removed.gmx_copy_follows, 1);
  const { rows: located } = await db.query(`SELECT id FROM gmx_auto_grants WHERE account_id = $1 AND (country IS NOT NULL OR seen_at IS NOT NULL)`, [acct.id]);
  assert.equal(located.length, 0, 'the ended approvals stay, without where the user was last seen');
  assert.equal((await db.query('SELECT count(*)::int AS n FROM gmx_auto_intents WHERE account_id = $1 AND follow_id IS NOT NULL', [acct.id])).rows[0].n, 0);
  assert.ok((await db.query('SELECT count(*)::int AS n FROM gmx_auto_intents WHERE account_id = $1', [acct.id])).rows[0].n > 5);
});

test('#219 review, again: newer terms kept, the trader read live, a cut counted once across copies, a late stop-loss cancelled, an empty key shredded', { skip: !process.env.TEST_DATABASE_URL && 'set TEST_DATABASE_URL to run' }, async () => {
  const db = require('../src/config/db');
  const copy = require('../src/gmx/copy');
  const { rows: [acct] } = await db.query('SELECT * FROM accounts WHERE wallet = $1', [U]);
  await db.query(`UPDATE gmx_copy_signals SET seen_at = now() - interval '2 hours'`);
  await db.query(`UPDATE gmx_auto_intents SET status = 'failed' WHERE status IN ('queued', 'sending', 'sent')`);
  const intent = async id => (await db.query('SELECT * FROM gmx_auto_intents WHERE id = $1', [id])).rows[0];
  const ready = () => db.query(`UPDATE gmx_auto_intents SET tried_at = NULL`);

  /* Two signatures close together, answered out of order: the older one never overwrites the newer. */
  const prep = await auto.prepare(acct, { max_trade_usd: 2000, max_day_usd: 5000, max_leverage: 5, days: 7, max_orders: 100, float_eth: 0.003, top_up_eth: 0.0005 });
  const td = prep.typed_data;
  const newer = { ...td.message, issuedAt: td.message.issuedAt + 1000 };
  await auto.signTerms(acct, { grant_id: prep.grant.id, issued_at: newer.issuedAt, signature: await user.signTypedData(td.domain, td.types, newer) });
  await assert.rejects(auto.signTerms(acct, { grant_id: prep.grant.id, issued_at: td.message.issuedAt, signature: await user.signTypedData(td.domain, td.types, td.message) }), err => err.code === 'older_terms');
  const termsAt = async () => Number((await db.query('SELECT terms_issued_at FROM gmx_auto_grants WHERE id = $1', [prep.grant.id])).rows[0].terms_issued_at);
  assert.equal(await termsAt(), newer.issuedAt, 'the newer terms, as the signing service keeps them');
  sub = { listed: true, expires_at: Math.floor(prep.terms.validUntil / 1000), max_count: 100, count: 0, top_up: 0n, disabled: false };
  assert.equal((await auto.activate(acct, { grant_id: prep.grant.id })).grant.status, 'active');
  const L2 = ethers.Wallet.createRandom().address.toLowerCase();
  const { follow: fA } = await copy.follow(acct, { leader: L, collateral_usdc: 100, max_leverage: 8, stop_loss_pct: 5, max_drift_pct: 1, automatic: true });
  const { follow: fB } = await copy.follow(acct, { leader: L2, collateral_usdc: 100, max_leverage: 8, stop_loss_pct: 5, max_drift_pct: 1, automatic: true });
  chainState.allowance = 10n ** 9n;
  node.estimate = 3000000n;

  /* The trader read live before an automatic open: a close the feed hasn't recorded is never copied as an open. */
  const at = Math.floor(Date.now() / 1000) + 1000;
  await db.query(
    `INSERT INTO gmx_copy_signals (leader, kind, market, symbol, name, collateral_token, is_long, size_usd, entry_price, leverage, opened_at, seen_at)
     VALUES ($1, 'open', $2, 'ETH', 'ETH/USD [WETH-USDC]', $3, true, 10000, 2000, 10, $4, now())`, [L, ETH_MARKET, C.ADDRESSES.weth, at]);
  const [open] = (await auto.queueRecent([L])).filter(r => r.kind === 'open');
  chainState.accounts[L] = [];
  const signed0 = signer.signed.length;
  await auto.tick();
  assert.match((await intent(open.id)).error, /the trader no longer holds that position/);
  assert.equal(signer.signed.length, signed0, 'nothing signed');
  chainState.accounts[L] = leaderHolds();

  /* Two copies of the same position ($500 each), and a $500 cut by hand: counted once, not against each copy. */
  const exec = node.head;
  const row = async (kind, o) => {
    const id = crypto.randomUUID();
    await db.query(
      `INSERT INTO gmx_auto_intents (id, account_id, grant_id, market, is_long, kind, size_usd, source, follow_id, close_of, status, filled_usd, exec_block, nonce, tx_hash, sent_at)
       VALUES ($1, $2, $3, $4, true, $5, 500, 'copy', $6, $7, $8, $9, $10, $11, $12, $13)`,
      [id, acct.id, prep.grant.id, ETH_MARKET, kind, o.follow, o.of || null, o.status, o.filled || null, o.exec || null, o.nonce ?? null, o.tx || null, o.tx ? new Date() : null]);
    return id;
  };
  const openA = await row('open', { follow: fA.id, status: 'done', filled: 500, exec });
  const openB = await row('open', { follow: fB.id, status: 'done', filled: 500, exec });
  // A's stop-loss still being placed when A's close runs: it has no order key yet, so that close can't cancel it.
  const STOP_TX = '0x' + 'f1'.repeat(32);
  const stopA = await row('stop', { follow: fA.id, of: openA, status: 'sent', nonce: node.nonce, tx: STOP_TX });
  const closeA = await row('close', { follow: fA.id, of: openA, status: 'queued' });
  const closeB = await row('close', { follow: fB.id, of: openB, status: 'queued' });
  chainState.positions = [position({ sizeUsd: 500n * e30 })];
  squid.changes = [{ id: 'cut', orderKey: '0x' + 'c9'.repeat(32), sizeDeltaUsd: (500n * e30).toString(), block: exec + 1 }];
  node.head += 2;
  squid.height = node.head;
  await ready();
  await auto.tick();
  assert.match((await intent(closeA)).error, /Nothing to close/);
  assert.deepEqual((await intent(closeA)).charged, [{ key: '0x' + 'c9'.repeat(32), usd: 500 }], 'the cut counted as A\'s, and kept');
  assert.match((await intent(closeB)).error, /another copy's order for this position is still being placed/);

  /* A's stop-loss is placed after its copy closed: cancelled as soon as it's recorded. Then B, with the cut A's. */
  const STOP_KEY = '0x' + 'f2'.repeat(32);
  node.receipts[STOP_TX] = { status: '0x1', blockNumber: ethers.toQuantity(node.head), logs: [{ address: C.ADDRESSES.eventEmitter, topics: [EVENT_LOG2, EV.created, STOP_KEY, pad32(U)], data: '0x' }] };
  await ready();
  await auto.tick();
  assert.equal((await intent(stopA)).status, 'done');
  const { rows: cancels } = await db.query(`SELECT * FROM gmx_auto_intents WHERE kind = 'cancel' AND close_of = $1`, [stopA]);
  assert.equal(cancels.length, 1, 'its cancel queued in the same write');
  assert.equal(cancels[0].order_key, STOP_KEY);
  const b = await intent(closeB);
  assert.equal(b.status, 'sent', `B is still open, and closed in full (${b.error})`);
  assert.equal(signer.signed.filter(r => r.kind === 'close').at(-1).close.size_usd, '500.000000');

  /* An ended grant whose key holds nothing: shredded, without asking the chain for a transfer's gas it can't pay. */
  await db.query(`UPDATE gmx_auto_intents SET status = 'failed' WHERE status IN ('queued', 'sending', 'sent')`);
  await auto.stop(acct);
  chainState.eth = 0n;
  node.estimateFails = 'insufficient funds for transfer';
  const shred0 = signer.shredded.length;
  await auto.tick();
  node.estimateFails = null;
  const { rows: [g] } = await db.query('SELECT * FROM gmx_auto_grants WHERE id = $1', [prep.grant.id]);
  assert.ok(g.shredded_at, 'shredded');
  assert.ok(g.retire_tried_at);
  assert.equal(signer.shredded.length, shred0 + 1);
});

test('#255 review: a signature whose answer was lost is read back, never signed twice; an ended key that can\'t pay to replace what\'s stuck is kept', { skip: !process.env.TEST_DATABASE_URL && 'set TEST_DATABASE_URL to run' }, async () => {
  const db = require('../src/config/db');
  const { rows: [acct] } = await db.query('SELECT * FROM accounts WHERE wallet = $1', [U]);
  await db.query(`UPDATE gmx_copy_signals SET seen_at = now() - interval '2 hours'`);
  await db.query(`UPDATE gmx_auto_intents SET status = 'failed' WHERE status IN ('queued', 'sending', 'sent')`);
  const intent = async id => (await db.query('SELECT * FROM gmx_auto_intents WHERE id = $1', [id])).rows[0];
  const ready = () => db.query(`UPDATE gmx_auto_intents SET tried_at = NULL`);
  const prep = await auto.prepare(acct, { max_trade_usd: 2000, max_day_usd: 5000, max_leverage: 5, days: 7, max_orders: 100, float_eth: 0.003, top_up_eth: 0.0005 });
  const td = prep.typed_data;
  await auto.signTerms(acct, { grant_id: prep.grant.id, issued_at: td.message.issuedAt, signature: await user.signTypedData(td.domain, td.types, td.message) });
  sub = { listed: true, expires_at: Math.floor(prep.terms.validUntil / 1000), max_count: 100, count: 0, top_up: 0n, disabled: false };
  assert.equal((await auto.activate(acct, { grant_id: prep.grant.id })).grant.status, 'active');
  chainState.allowance = 10n ** 9n;
  chainState.eth = 10n ** 16n;
  chainState.accounts[L] = leaderHolds();
  const queueOpen = async () => {
    const at = Math.floor(Date.now() / 1000) + 2000 + Math.floor(Math.random() * 1e6);
    await db.query(
      `INSERT INTO gmx_copy_signals (leader, kind, market, symbol, name, collateral_token, is_long, size_usd, entry_price, leverage, opened_at, seen_at)
       VALUES ($1, 'open', $2, 'ETH', 'ETH/USD [WETH-USDC]', $3, true, 10000, 2000, 10, $4, now())`, [L, ETH_MARKET, C.ADDRESSES.weth, at]);
    return (await auto.queueRecent([L])).find(r => r.kind === 'open');
  };

  /* Signed and sent by the signing service, its answer lost: the next pass reads back what it signed, one transaction. */
  const open = await queueOpen();
  assert.ok(open, 'an open queued');
  signer.loseAnswer = 1;
  const signed0 = signer.signed.length;
  const sent0 = node.sent.length;
  await auto.tick();
  let r = await intent(open.id);
  assert.equal(r.status, 'queued', `asked again later (${r.error})`);
  assert.notEqual(r.nonce, null);
  node.nonce += 1; // the first one is on its way: the key's next nonce moved on
  await ready();
  await auto.tick();
  r = await intent(open.id);
  assert.equal(r.status, 'sent', `read back as sent (${r.error})`);
  assert.equal(r.tx_hash, signer.intents.get(`gmx:${open.id}`), 'the transaction the signing service signed for it');
  assert.equal(signer.signed.length, signed0 + 1, 'signed once');
  assert.equal(node.sent.length, sent0 + 1, 'one open on its way, never a second at the next nonce');
  assert.equal(signer.signed.at(-1).intent, `gmx:${open.id}`, 'the signing service told which intent it signs for');

  /* Left 'sending' (the trade service stopped before it recorded the answer): read back as sent, not failed. */
  const open2 = await queueOpen();
  signer.loseAnswer = 1;
  await auto.tick();
  await db.query(`UPDATE gmx_auto_intents SET status = 'sending', tried_at = now() - interval '6 minutes' WHERE id = $1`, [open2.id]);
  await auto.tick();
  r = await intent(open2.id);
  assert.equal(r.status, 'sent', `read back as sent (${r.error})`);
  assert.equal(r.tx_hash, signer.intents.get(`gmx:${open2.id}`));
  // One the signing service signed nothing for is failed, as before: nothing of it can be on its way.
  const lost = crypto.randomUUID();
  await db.query(
    `INSERT INTO gmx_auto_intents (id, account_id, grant_id, market, is_long, kind, size_usd, source, status, nonce, tried_at)
     VALUES ($1, $2, $3, $4, true, 'cancel', 1, 'copy', 'sending', 7, now() - interval '6 minutes')`, [lost, acct.id, prep.grant.id, ETH_MARKET]);
  await auto.tick();
  assert.match((await intent(lost)).error, /stopped while it was being signed/);

  /* Ended, with a transaction stuck unmined and too little ETH to replace it at the fee cap: kept, never shredded. */
  await db.query(`UPDATE gmx_auto_intents SET status = 'failed' WHERE status IN ('queued', 'sending', 'sent')`);
  await auto.stop(acct);
  node.minedNonce = node.nonce - 1;
  node.estimate = 30000n;
  chainState.eth = 30000n * 13n / 10n * BigInt(require('../src/config/env').gmxAutoMaxGasPriceWei) / 2n; // pays today's fee, not the cap's
  const shred0 = signer.shredded.length;
  const sweeps0 = signer.signed.filter(x => x.kind === 'sweep').length;
  await auto.tick();
  const { rows: [g] } = await db.query('SELECT * FROM gmx_auto_grants WHERE id = $1', [prep.grant.id]);
  assert.equal(g.shredded_at, null, 'the key, and the user\'s ETH on it, kept');
  assert.equal(signer.shredded.length, shred0);
  assert.equal(signer.signed.filter(x => x.kind === 'sweep').length, sweeps0, 'no sweep it can\'t pay for');
  // Once what was stuck lands (all the key's transactions mined), the sweep needs only today's fee: swept.
  node.minedNonce = undefined;
  node.nonce = pendingNonce();
  await auto.tick();
  assert.equal(signer.signed.filter(x => x.kind === 'sweep').length, sweeps0 + 1, 'swept once nothing is stuck');
});

test('an order\'s key is read only from GMX\'s own EventEmitter, for this account', () => {
  const key = '0x' + 'ab'.repeat(32);
  const log = { address: C.ADDRESSES.eventEmitter, topics: [EVENT_LOG2, EV.created, key, pad32(U)] };
  assert.equal(auto._internals.createdKey({ logs: [log] }, U), key);
  assert.equal(auto._internals.createdKey({ logs: [{ ...log, address: '0x' + '99'.repeat(20) }] }, U), null, 'another contract\'s log');
  assert.equal(auto._internals.createdKey({ logs: [{ ...log, topics: [EVENT_LOG2, EV.created, key, pad32(L)] }] }, U), null, 'another account\'s order');
  assert.equal(auto._internals.createdKey({ logs: [{ ...log, topics: [EVENT_LOG2, EV.executed, key, pad32(U)] }] }, U), null);
});

test('the page\'s approvals to GMX\'s Router: exact amounts of USDC and WETH, never unlimited; thin markets only once their risk is accepted', () => {
  const ERC20 = C.ERC20;
  const out = auto.allowances({ wallet: U }, { usdc: 250.5, weth: 0.01 });
  assert.equal(out.chain_id, C.CHAIN_HEX);
  assert.deepEqual(out.calls.map(c => [c.to, ...ERC20.decodeFunctionData('approve', c.data).map(String)]),
    [[C.ADDRESSES.usdc, ethers.getAddress(C.ADDRESSES.router), '250500000'], [C.ADDRESSES.weth, ethers.getAddress(C.ADDRESSES.router), '10000000000000000']]);
  assert.deepEqual(auto.allowances({ wallet: U }, { usdc: 0 }).calls.map(c => ERC20.decodeFunctionData('approve', c.data)[1]), [0n], '0 takes it away');
  assert.throws(() => auto.allowances({ wallet: U }, {}), /Say how much/);
  // Cut to 6 decimals, never rounded up past what was asked (#259 review): 0.0050009 WETH is approved as 0.005.
  const cut = auto.allowances({ wallet: U }, { usdc: 1.0000009, weth: 0.0050009 }).calls.map(c => ERC20.decodeFunctionData('approve', c.data)[1]);
  assert.deepEqual(cut, [1_000_000n, 5_000_000_000_000_000n]);
  // Not rounded first either: 0.0050009999999 has 13 decimals, and toFixed(12) would have made it 0.005001.
  const edge = auto.allowances({ wallet: U }, { usdc: 0.9999999999999, weth: 0.0050009999999 }).calls.map(c => ERC20.decodeFunctionData('approve', c.data)[1]);
  assert.deepEqual(edge, [999_999n, 5_000_000_000_000_000n]);
  assert.deepEqual(auto.allowances({ wallet: U }, { usdc: 1e-7, weth: 2e-7 }).calls.map(c => ERC20.decodeFunctionData('approve', c.data)[1]), [0n, 0n], 'tiny amounts in exponent form cut to 0');
  assert.throws(() => auto.allowances({ wallet: U }, { usdc: 1e12 }), /usdc must be 0 to 10,000,000/);
  assert.throws(() => auto.allowances({ wallet: U }, { weth: 2 }), /weth must be 0 to 1/);
  assert.throws(() => auto.allowances({ wallet: U }, { usdc: -1 }), /usdc must be/);
  const { checkLimits } = auto._internals;
  assert.throws(() => checkLimits({ max_trade_usd: 100, max_day_usd: 300, thin_markets: true }), /risk you take only knowingly[\s\S]*less than \$1,000,000 of liquidity/);
  assert.equal(checkLimits({ max_trade_usd: 100, max_day_usd: 300, thin_markets: true, accept_risks: true }).thin, true);
  assert.equal(checkLimits({ max_trade_usd: 100, max_day_usd: 300 }).thin, false);
  assert.match(auto.status().thin_markets.notice, /Off unless you tick it/);
});
