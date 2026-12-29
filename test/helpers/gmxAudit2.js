/**
 * Shared stand-ins for the GMX second audit's proof tests (test/gmxAudit2-*.test.js): the same stand-ins
 * test/gmxAuto.test.js and test/gmxHlCopy.test.js use (GMX's API and Arbitrum from test/helpers/gmxChain.js, the
 * node's transaction methods, GMX's indexer, the signing service, GMX's DataStore view of the key, Hyperliquid), and
 * the steps every proof starts from (a fresh database, an account, an active grant). Requires TEST_DATABASE_URL.
 */
const assert = require('node:assert/strict');
const { ethers } = require('ethers');

const RECEIVER = '0x' + 'b1'.repeat(20);
const AUTO_FEE = '0x' + 'b2'.repeat(20);

function install(extraEnv = {}) {
  Object.assign(process.env, {
    GMX_ENABLED: 'true', GMX_UI_FEE_RECEIVER: RECEIVER, GMX_UI_FEE_TENTHS_BPS: '10', GMX_AUTO_ENABLED: 'true',
    GMX_AUTO_UI_FEE_RECEIVER: AUTO_FEE, JWT_SECRET: 'test-secret', NEW_WALLET_CHECK_CHAINS: '',
    HL_ENABLED: 'true', HL_NETWORK: 'testnet', HL_COPY_ENABLED: 'true', HL_WEIGHT_PER_MINUTE: '100000', HL_AUTO_HIP3_DEXES: '',
    HL_COPY_MAX_DRIFT_BPS: '100',
    ...extraEnv,
  });
  if (process.env.TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  for (const k of Object.keys(require.cache)) if (k.includes('/src/')) delete require.cache[k];

  const user = ethers.Wallet.createRandom();
  const U = user.address.toLowerCase();
  const L = ethers.Wallet.createRandom().address.toLowerCase(); // a followed trader (GMX or Hyperliquid)
  const SUB = ethers.Wallet.createRandom().address.toLowerCase(); // the key the signing service makes
  const h = require('./gmxChain').install({ U, RECEIVER });
  const { C, rpc, gmxApi, chainState, position, ETH_MARKET, e30 } = h;
  chainState.uints[C.uiFeeFactorKey(AUTO_FEE)] = 5n * 10n ** 26n;
  chainState.allowance = 10n ** 9n;
  const leaderHolds = () => [C.ADDRESSES.weth, C.ADDRESSES.usdc].map(t => position({ account: L, collateralToken: t, sizeUsd: 10000n * e30 }));
  chainState.accounts[L] = leaderHolds();

  /* Arbitrum's transaction methods. `pending` follows `nonce` unless set (a node whose pool lacks a transaction). */
  const node = { nonce: 0, sent: [], receipts: {}, logs: [], txs: {}, head: 1000, estimate: 3000000n, estimateFails: null, pool: new Set(), nonceOf: new Map() };
  // As a real node's: the pending count goes past what's in its pool, on from the last mined; one it didn't take isn't counted.
  const pendingNonce = () => { let n = node.nonce; while (node.pool.has(n)) n += 1; return n; };
  const reads = rpc.evmRpc;
  rpc.evmRpc = async (chain, method, params) => {
    // The mined count ('latest' or at a block; node.blockBehind: an endpoint whose block read is from before the last one
    // mined), or the pending one.
    if (method === 'eth_getTransactionCount' && node.blockBehind && /^0x/.test(params[1])) return ethers.toQuantity(Math.max(0, (node.minedNonce ?? node.nonce) - 1));
    if (method === 'eth_getTransactionCount') return ethers.toQuantity(params[1] !== 'pending' ? (node.minedNonce !== undefined ? node.minedNonce : node.nonce) : pendingNonce());
    if (method === 'eth_estimateGas') { if (node.estimateFails) throw new Error(node.estimateFails); return ethers.toQuantity(node.estimate); }
    if (method === 'eth_sendRawTransaction') { node.sent.push(params[0]); return ethers.keccak256(params[0]); }
    if (method === 'eth_getTransactionReceipt' && node.receiptFails) throw new Error(node.receiptFails); // the endpoint failed
    if (method === 'eth_getTransactionReceipt' && node.notYet === params[0]) { node.notYet = null; return null; } // read just before it was mined
    if (method === 'eth_getTransactionReceipt' && node.lagging?.has(params[0])) return null; // an endpoint behind, that never shows it
    if (method === 'eth_getTransactionReceipt') return node.receipts[params[0]] || null;
    if (method === 'eth_blockNumber') return ethers.toQuantity(node.head);
    // A transaction by its hash: one the signing service signed is the key's, at the nonce it was signed with;
    // node.txs holds others (one the user's wallet sent).
    if (method === 'eth_getTransactionByHash') {
      if (node.txs[params[0]]) return node.txs[params[0]];
      return node.nonceOf.has(params[0]) ? { hash: params[0], from: SUB, nonce: ethers.toQuantity(node.nonceOf.get(params[0])) } : null;
    }
    if (method === 'eth_getLogs') {
      const [from, to] = [params[0].fromBlock, params[0].toBlock].map(b => (b === 'latest' ? Infinity : Number(BigInt(b))));
      return node.logs.filter(l => l.topics[2] === params[0].topics[2] && [].concat(params[0].topics[1]).includes(l.topics[1]) && Number(BigInt(l.blockNumber)) >= from && Number(BigInt(l.blockNumber)) <= to);
    }
    return reads(chain, method, params);
  };

  /* GMX's indexer. */
  const squid = { height: 1000, changes: [], fails: null };
  gmxApi.setSquidTransport(async (_url, body) => {
    if (squid.fails) throw new Error(squid.fails);
    return { status: 200, data: { data: { squidStatus: { height: squid.height }, positionChanges: squid.changes.filter(c => c.block >= body.variables.b) } } };
  });

  /* The signing service: one transaction per intent, sent by it; its answer can be lost, or its broadcast fail. */
  const signerClient = require('../../src/signer/client');
  const signer = { terms: [], signed: [], shredded: [], refuse: null, kept: new Map(), rebroadcasts: [], intents: new Map(), loseAnswer: 0, notTaken: 0 };
  signerClient.gmxMakeKey = async () => ({ address: ethers.getAddress(SUB) });
  signerClient.gmxSendTerms = async body => { signer.terms.push(body); return { ok: true }; };
  signerClient.gmxSign = async req => {
    const why = typeof signer.refuse === 'function' ? signer.refuse(req) : signer.refuse; // a reason, or one by request
    if (why) { const e = new Error(why); e.refused = true; e.code = 'refused'; e.status = 422; throw e; }
    if (req.intent && signer.intents.has(req.intent)) return { tx_hash: signer.intents.get(req.intent), sent: true };
    signer.signed.push(req);
    const raw = ethers.hexlify(ethers.toUtf8Bytes(`signed ${signer.signed.length} nonce ${req.gas?.nonce}`));
    signer.kept.set(ethers.keccak256(raw), raw);
    if (req.intent) signer.intents.set(req.intent, ethers.keccak256(raw));
    // The node didn't take it just now (the signing service answers sent: false and keeps it to send again).
    node.nonceOf.set(ethers.keccak256(raw), req.gas?.nonce);
    if (signer.notTaken > 0) { signer.notTaken -= 1; return { tx_hash: ethers.keccak256(raw), sent: false }; }
    node.sent.push(raw);
    node.pool.add(req.gas?.nonce);
    if (signer.loseAnswer > 0) { signer.loseAnswer -= 1; throw new Error('the signing service didn\'t answer: socket hang up'); }
    return { tx_hash: ethers.keccak256(raw), sent: true };
  };
  signerClient.gmxIntent = async ({ intent }) => {
    if (!signer.intents.has(intent)) { const e = new Error('This service signed nothing for that intent.'); e.refused = true; e.code = 'unknown_intent'; e.status = 404; throw e; }
    return { tx_hash: signer.intents.get(intent) };
  };
  signerClient.gmxRebroadcast = async ({ tx_hash: hash }) => { signer.rebroadcasts.push(hash); if (signer.kept.has(hash)) { node.sent.push(signer.kept.get(hash)); node.pool.add(node.nonceOf.get(hash)); } return { sent: signer.kept.has(hash) }; };
  signerClient.gmxShredKey = async body => { signer.shredded.push(body); return { ok: true }; };

  /* GMX's DataStore view of the key. */
  const S = require('../../src/gmx/subaccount');
  const sub = { listed: false };
  S.status = async () => sub;

  /* Hyperliquid: followed traders' positions. */
  const hl = require('../../src/providers/hyperliquid');
  const held = {};
  hl._reset();
  hl.setTransport(async (_p, body) => {
    if (body.type === 'clearinghouseState') return { marginSummary: { accountValue: '25000', totalMarginUsed: '0', totalNtlPos: '0' }, withdrawable: '0', assetPositions: held[body.user] || [], time: Date.now() };
    throw new Error(`no stand-in for ${body.type}`);
  });
  const hlPos = (coin, szi, entryPx, lev = 3) => ({ type: 'oneWay', position: { coin, szi: String(szi), entryPx: String(entryPx), positionValue: String(Math.abs(szi * entryPx)), unrealizedPnl: '0', liquidationPx: null, marginUsed: '1', leverage: { type: 'isolated', value: lev }, maxLeverage: 40, cumFunding: { sinceOpen: '0' } } });

  const auto = require('../../src/gmx/auto');
  const { EVENT_LOG2, EV, pad32 } = auto._internals;
  const db = require('../../src/config/db');
  const lastTx = () => ethers.keccak256(node.sent[node.sent.length - 1]);

  /** Mines `tx` (the last sent by default) with GMX's OrderCreated for `key`; executed (or cancelled) in the next block. */
  function mine({ key, tx = lastTx(), executed = true, cancelled = false, created = true } = {}) {
    const block = node.head + 1;
    node.receipts[tx] = { status: '0x1', blockNumber: ethers.toQuantity(block), logs: created ? [{ address: C.ADDRESSES.eventEmitter, topics: [EVENT_LOG2, EV.created, key, pad32(U)], data: '0x' }] : [] };
    if (executed) node.logs.push({ blockNumber: ethers.toQuantity(block + 1), topics: [EVENT_LOG2, EV.executed, key, pad32(U)], data: '0x' });
    if (cancelled) node.logs.push({ blockNumber: ethers.toQuantity(block + 1), topics: [EVENT_LOG2, EV.cancelled, key, pad32(U)], data: '0x' });
    node.nonce += 1;
    node.head = block + 2;
    squid.height = node.head;
  }

  async function freshDb() {
    await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    await require('../../src/config/migrate').migrate();
    const regions = require('../../src/compliance/regions');
    for (const v of ['gmx', 'gmx_auto', 'hyperliquid', 'hyperliquid_auto']) await regions.set(v, [], { wallet: '0xtest', reason: 'tests run from no country' });
    const { rows: [acct] } = await db.query('INSERT INTO accounts (wallet) VALUES ($1) RETURNING *', [U]);
    return acct;
  }

  /** An active grant for the account: prepared, its terms signed by the user's wallet, approved on GMX, turned on. */
  async function activeGrant(acct, limits = {}) {
    const prep = await auto.prepare(acct, { max_trade_usd: 2000, max_day_usd: 5000, max_leverage: 5, days: 7, max_orders: 100, float_eth: 0.003, top_up_eth: 0.0005, ...limits });
    const td = prep.typed_data;
    await auto.signTerms(acct, { grant_id: prep.grant.id, issued_at: td.message.issuedAt, signature: await user.signTypedData(td.domain, td.types, td.message) });
    Object.assign(sub, { listed: true, expires_at: Math.floor(prep.terms.validUntil / 1000), max_count: 1000, count: 0, top_up: 0n, disabled: false });
    const r = await auto.activate(acct, { grant_id: prep.grant.id });
    assert.equal(r.grant.status, 'active');
    return prep;
  }

  let at = Math.floor(Date.now() / 1000) + 100;
  /** A followed GMX trader's signal (a fresh one unless agoS). */
  const signal = async (kind, o = {}) => (await db.query(
    `INSERT INTO gmx_copy_signals (leader, kind, market, symbol, name, collateral_token, is_long, size_usd, entry_price, leverage, opened_at, seen_at)
     VALUES ($1, $2, $3, 'ETH', 'ETH/USD [WETH-USDC]', $4, true, 10000, $5, 10, $6, now() - ($7 || ' seconds')::interval) RETURNING *`,
    [o.leader || L, kind, ETH_MARKET, o.collateral || C.ADDRESSES.weth, o.entry ?? 2000, o.openedAt || (at += 10), String(o.agoS || 0)])).rows[0];
  const intent = async id => (await db.query('SELECT * FROM gmx_auto_intents WHERE id = $1', [id])).rows[0];
  const intents = async kind => (await db.query('SELECT * FROM gmx_auto_intents WHERE kind = $1 ORDER BY created_at', [kind])).rows;
  const ready = () => db.query('UPDATE gmx_auto_intents SET tried_at = NULL');

  return { ...h, user, U, L, SUB, node, squid, signer, sub, held, hlPos, auto, db, S, mine, freshDb, activeGrant, signal, intent, intents, ready, lastTx, leaderHolds, ethers, RECEIVER, AUTO_FEE, EVENT_LOG2, EV, pad32 };
}

module.exports = { install };
