/**
 * Automatic GMX trading in the trade service (src/gmx/auto.js, docs/GMX.md "Automatic trading"): the grant (a key the
 * signing service makes, terms the user's wallet signs, one approval transaction), copies of a followed GMX trader
 * queued from its signals, sent as the signing service signs them and read back from GMX's events, a stop-loss once a
 * copy executes, a close sized so the user's own position is never closed, the stop-loss cancelled after, and an ended
 * grant's key emptied back to the user and shredded. GMX's API, its indexer, Arbitrum and the signing service are
 * stand-ins. With a database when TEST_DATABASE_URL is set.
 */
const test = require('node:test');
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

/* Arbitrum's transaction methods, on top of the helper's reads: what's sent, its receipts and GMX's order events. */
const node = { nonce: 0, sent: [], receipts: {}, logs: [], head: 1000, estimate: 3000000n, estimateFails: null };
const reads = rpc.evmRpc;
rpc.evmRpc = async (chain, method, params) => {
  if (method === 'eth_getTransactionCount') return ethers.toQuantity(node.nonce);
  if (method === 'eth_estimateGas') { if (node.estimateFails) throw new Error(node.estimateFails); return ethers.toQuantity(node.estimate); }
  if (method === 'eth_sendRawTransaction') { node.sent.push(params[0]); return ethers.keccak256(params[0]); }
  if (method === 'eth_getTransactionReceipt') return node.receipts[params[0]] || null;
  if (method === 'eth_blockNumber') return ethers.toQuantity(node.head);
  if (method === 'eth_getLogs') return node.logs.filter(l => l.topics[2] === params[0].topics[2] && params[0].topics[1].includes(l.topics[1]));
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
const signer = { terms: [], signed: [], shredded: [], refuse: null };
signerClient.gmxMakeKey = async ({ key_id: keyId }) => { assert.match(keyId, /^gmx-sub-[0-9a-f]{32}$/); return { address: ethers.getAddress(SUB) }; };
signerClient.gmxSendTerms = async body => { signer.terms.push(body); return { ok: true }; };
signerClient.gmxSign = async req => {
  if (signer.refuse) { const e = new Error(signer.refuse); e.refused = true; e.code = 'refused'; e.status = 422; throw e; }
  signer.signed.push(req);
  const raw = ethers.hexlify(ethers.toUtf8Bytes(`signed ${signer.signed.length}`));
  return { raw, tx_hash: ethers.keccak256(raw) };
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

test('automatic GMX trading: the grant, copies sent and read back, stop-losses, closes and the key retired', { skip: !process.env.TEST_DATABASE_URL && 'set TEST_DATABASE_URL to run' }, async t => {
  const db = require('../src/config/db');
  await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await require('../src/config/migrate').migrate();
  t.after(() => db.getPool().end());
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
  const calls = S.ROUTER.decodeFunctionData('multicall', prep.approval.data)[0].map(d => S.ROUTER.parseTransaction({ data: d }));
  assert.deepEqual(calls.map(c => c.name), ['sendNativeToken', 'addSubaccount', 'setSubaccountExpiresAt', 'setMaxAllowedSubaccountActionCount', 'setSubaccountAutoTopUpAmount']);
  assert.ok(calls.every(c => c.args[0].toLowerCase() === SUB), 'every call names the key, nothing else');
  assert.equal(prep.approval.to.toLowerCase(), S.SUBACCOUNT_ROUTER);
  assert.equal(prep.approval.value, ethers.parseEther('0.003').toString(), 'the float, sent to the key in the same transaction');
  assert.equal(calls[0].args[1], ethers.parseEther('0.003'));
  assert.equal(Number(calls[2].args[2]) * 1000, prep.terms.validUntil - (prep.terms.validUntil % 1000), 'GMX\'s expiry is the terms\' end');
  assert.equal(calls[3].args[2], 100n);
  assert.equal(calls[4].args[1], ethers.parseEther('0.0005'));
  assert.equal(prep.terms.subaccount.toLowerCase(), SUB);
  await refused(auto.prepare({ ...acct, wallet: null }, {}), 'no_wallet');
  await refused(auto.prepare(acct, { max_trade_usd: 2000, max_day_usd: 5000, max_leverage: 99 }), 'bad_request');

  // Terms signed by another wallet are refused; the user's own are checked, sent to the signing service and kept.
  const td = prep.typed_data;
  const other = ethers.Wallet.createRandom();
  await refused(auto.signTerms(acct, { grant_id: prep.grant.id, issued_at: td.message.issuedAt, signature: await other.signTypedData(td.domain, td.types, td.message) }), 'wrong_signer');
  await refused(auto.activate(acct, { grant_id: prep.grant.id }), 'no_terms');
  await auto.signTerms(acct, { grant_id: prep.grant.id, issued_at: td.message.issuedAt, signature: await user.signTypedData(td.domain, td.types, td.message) });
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
  await auto.tick();
  [opens] = [await intents('open')];
  const copied = opens.find(o => Number(o.signal_id) === Number(open2.id));
  assert.equal(copied.status, 'done');
  assert.equal(copied.order_key, KEY1);
  assert.equal(Number(copied.exec_block), node.head - 1);
  assert.equal(Number(copied.filled_usd), 500);
  let [stop] = await intents('stop');
  assert.equal(Number(stop.size_usd), 500);
  // The stop-loss is sent on the next pass: 5% under GMX's min price, filling at most 2% under that.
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
  squid.height = node.head - 100; // behind the chain: a close is never sized on old data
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
  await auto.tick();
  assert.equal(signer.signed.filter(r => r.kind === 'sweep').length, 0, 'not while its orders are still being sent');
  for (const r of (await db.query(`SELECT tx_hash FROM gmx_auto_intents WHERE status = 'sent'`)).rows) node.receipts[r.tx_hash] = { status: '0x1', blockNumber: ethers.toQuantity(node.head), logs: [] };
  await auto.tick();
  req = lastSigned();
  assert.equal(req.kind, 'sweep');
  assert.equal(BigInt(req.sweep.value), 10n ** 15n - 21000n * BigInt(req.gas.max_fee_per_gas), 'all of it but the gas, to the user\'s wallet (the signing service sends it only there)');
  assert.equal(signer.shredded.length, 0, 'not shredded before the sweep is mined');
  node.receipts[lastTx()] = { status: '0x1', blockNumber: ethers.toQuantity(node.head), logs: [] };
  await auto.tick();
  assert.equal(signer.shredded.length, 1);
  const { rows: [g] } = await db.query('SELECT * FROM gmx_auto_grants');
  assert.ok(g.swept_at && g.shredded_at);
  assert.equal(g.end_reason, 'stopped by the user');
  assert.equal((await auto.stop(acct)).stopped, false, 'stopping again is no error');
});

test('an order\'s key is read only from GMX\'s own EventEmitter, for this account', () => {
  const key = '0x' + 'ab'.repeat(32);
  const log = { address: C.ADDRESSES.eventEmitter, topics: [EVENT_LOG2, EV.created, key, pad32(U)] };
  assert.equal(auto._internals.createdKey({ logs: [log] }, U), key);
  assert.equal(auto._internals.createdKey({ logs: [{ ...log, address: '0x' + '99'.repeat(20) }] }, U), null, 'another contract\'s log');
  assert.equal(auto._internals.createdKey({ logs: [{ ...log, topics: [EVENT_LOG2, EV.created, key, pad32(L)] }] }, U), null, 'another account\'s order');
  assert.equal(auto._internals.createdKey({ logs: [{ ...log, topics: [EVENT_LOG2, EV.executed, key, pad32(U)] }] }, U), null);
});
