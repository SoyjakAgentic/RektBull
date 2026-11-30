/**
 * Direct top-ups: USDT/USDC sent from the account's own signed-in wallet straight to one treasury address
 * (TOPUP_TREASURY_EVM, TOPUP_TREASURY_SOLANA), so nothing waits on a deposit address to be swept. See
 * docs/PAYMENTS.md, "Direct top-ups".
 *
 * How a transfer is told apart from every other one the treasury receives (x402 payments, fees):
 *  - The page makes an intent first, and the amount carries a tag: a few millionths of a dollar on top
 *    (10 USDC is sent as 10.000137), unique among the top-ups waiting on that chain and coin. The tag is
 *    under a cent, so the credit is the whole dollars and cents asked for.
 *  - It must come from the account's own wallet (the one it signs in with), for exactly that amount, to the
 *    treasury, in the coin's own contract. The page reports the transaction it sent; the worker also scans the
 *    treasury's incoming transfers, so a closed tab or a sped-up transaction (a new hash) still lands.
 *  - The tagged amount from any other wallet, or a reported transaction that pays it wrongly, goes to the admin
 *    panel's "unmatched" list instead of being credited.
 * Credits are added once per transfer: the ledger ref is the chain, the transaction and its log.
 *
 * RektBull never holds the treasury's key: the page builds a plain transfer the user's wallet signs.
 */
const crypto = require('crypto');
const { ethers } = require('ethers');
const db = require('../config/db');
const env = require('../config/env');
const logger = require('../config/logger');
const rpc = require('../providers/rpc');
const { STABLECOINS, rawToCents } = require('./stablecoins');
const credits = require('./credits');

const TRANSFER = ethers.id('Transfer(address,address,uint256)');
const ERC20 = new ethers.Interface(['function transfer(address to, uint256 amount) returns (bool)']);
const TAG_MAX = 9999; // millionths of a dollar: under a cent
const MAX_WAITING_PER_ACCOUNT = 10;
const FIRST_RUN_LOOKBACK = 200;
const SOLANA_USDC = { symbol: 'USDC', mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', decimals: 6, program: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA' };
const SOLANA_CONFIRMATION = 'finalized'; // a finalized Solana transaction can't be rolled back: credited when found
const WAITING = ['open', 'sent'];
const CHAIN_IDS = { ethereum: 1, bsc: 56, base: 8453 };

const refuse = (message, status = 400) => Object.assign(new Error(message), { status });
const padTopic = address => '0x' + address.toLowerCase().replace(/^0x/, '').padStart(64, '0');
const topicToAddress = topic => ('0x' + String(topic).slice(-40)).toLowerCase();
const hexToNum = h => Number(BigInt(h));

const evmChains = () => (env.topupTreasuryEvm ? env.paymentChains.filter(c => STABLECOINS[c]) : []);
const solanaOn = () => !!env.topupTreasurySolana;

/** What the page offers: the chains and coins a wallet can pay from directly. */
function methods() {
  const chains = evmChains().map(c => ({ chain: c, tokens: Object.keys(STABLECOINS[c].tokens) }));
  if (solanaOn()) chains.push({ chain: 'solana', tokens: ['USDC'] });
  return { enabled: chains.length > 0, min_cents: env.minTopUpCents, max_cents: env.maxTopUpCents, chains };
}

function coinFor(chain, token) {
  const symbol = String(token || '').toUpperCase();
  if (chain === 'solana') {
    if (!solanaOn()) throw refuse('Paying from a Solana wallet isn\'t switched on on this server yet.');
    if (symbol !== 'USDC') throw refuse('On Solana, top-ups are in USDC.');
    return SOLANA_USDC;
  }
  if (!evmChains().includes(chain)) throw refuse(`Paying from your wallet on ${chain} isn't switched on on this server.`);
  const coin = STABLECOINS[chain].tokens[symbol];
  if (!coin) throw refuse(`${symbol || 'That coin'} isn't taken on ${chain}: ${Object.keys(STABLECOINS[chain].tokens).join(' or ')}.`);
  return { symbol, ...coin };
}

/** The tagged amount in the coin's own units: cents, then the tag in millionths of a dollar. */
function taggedRaw(cents, tag, decimals) {
  const micro = BigInt(cents) * 10000n + BigInt(tag);
  return decimals >= 6 ? micro * 10n ** BigInt(decimals - 6) : micro / 10n ** BigInt(6 - decimals);
}

/* ── Solana: the treasury's USDC account and the transfer the user's wallet signs ── */

let kit = null;
const k = () => (kit ||= require('@solana/kit'));
async function ata(owner, mint = SOLANA_USDC.mint, program = SOLANA_USDC.program) {
  const enc = k().getAddressEncoder();
  const [addr] = await k().getProgramDerivedAddress({
    programAddress: k().address('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL'),
    seeds: [enc.encode(k().address(owner)), enc.encode(k().address(program)), enc.encode(k().address(mint))],
  });
  return String(addr);
}

async function solanaTransfer(sender, raw) {
  const [from, to] = await Promise.all([ata(sender), ata(env.topupTreasurySolana)]);
  const info = await rpc.solanaRpc('getAccountInfo', [to, { encoding: 'base64', commitment: 'confirmed' }]);
  if (!info?.value) throw refuse('The treasury\'s USDC account on Solana isn\'t set up yet, so Solana top-ups are off for now. Pay on another chain, or use your deposit address.', 503);
  const data = new Uint8Array(10);
  data[0] = 12; // transferChecked
  new DataView(data.buffer).setBigUint64(1, BigInt(raw), true);
  data[9] = SOLANA_USDC.decimals;
  const ix = {
    programAddress: k().address(SOLANA_USDC.program),
    accounts: [
      { address: k().address(from), role: k().AccountRole.WRITABLE },
      { address: k().address(SOLANA_USDC.mint), role: k().AccountRole.READONLY },
      { address: k().address(to), role: k().AccountRole.WRITABLE },
      { address: k().address(sender), role: k().AccountRole.READONLY_SIGNER },
    ],
    data,
  };
  const latest = await rpc.solanaRpc('getLatestBlockhash', [{ commitment: 'confirmed' }]);
  const msg = k().pipe(
    k().createTransactionMessage({ version: 0 }),
    m => k().setTransactionMessageFeePayer(k().address(sender), m),
    m => k().setTransactionMessageLifetimeUsingBlockhash({ blockhash: latest.value.blockhash, lastValidBlockHeight: BigInt(latest.value.lastValidBlockHeight) }, m),
    m => k().appendTransactionMessageInstructions([ix], m),
  );
  const transaction = k().getBase64EncodedWireTransaction(k().compileTransaction(msg));
  const sim = await rpc.solanaRpc('simulateTransaction', [transaction, { encoding: 'base64', sigVerify: false, replaceRecentBlockhash: true, commitment: 'processed' }])
    .catch(err => { throw refuse(`The transfer couldn't be checked on Solana just now (${err.message}). Nothing was sent; try again.`, 503); });
  if (sim?.value?.err) {
    const logs = (sim.value.logs || []).join(' ');
    throw refuse(/insufficient funds/i.test(logs) || /AccountNotFound|InvalidAccountData/.test(JSON.stringify(sim.value.err))
      ? `Your Solana wallet doesn't hold ${ethers.formatUnits(raw, 6)} USDC (or the SOL for the network fee).`
      : `The transfer wouldn't go through on Solana: ${JSON.stringify(sim.value.err)}. Nothing was sent.`);
  }
  return transaction;
}

/* ── the account's side: make, report, read ── */

const NOTE = 'Send it from this wallet as it is: the last few digits match it to your account. Credits appear once the chain confirms it.';

function present(r, pay) {
  const decimals = r.chain === 'solana' ? 6 : STABLECOINS[r.chain]?.tokens[r.token]?.decimals ?? 6;
  return {
    id: r.id, chain: r.chain, token: r.token, amount_cents: r.amount_cents, amount: ethers.formatUnits(String(r.amount_raw), decimals),
    from: r.sender, status: r.status, tx_hash: r.tx_hash || null, note: r.note || null,
    created_at: r.created_at, expires_at: r.expires_at, credited_at: r.credited_at || null,
    ...(pay ? { pay } : {}),
  };
}

async function accountWallet(accountId, chain) {
  const { rows: [a] } = await db.query('SELECT wallet, solana_wallet FROM accounts WHERE id = $1', [accountId]);
  if (!a) throw refuse('account not found', 404);
  const w = chain === 'solana' ? a.solana_wallet : a.wallet;
  if (!w) throw refuse(chain === 'solana' ? 'Link your Solana wallet to this account first (Sign in, then Link a wallet): a payment is matched by the wallet it comes from.' : 'Link an EVM wallet to this account first (Sign in, then Link a wallet): a payment is matched by the wallet it comes from.');
  return chain === 'solana' ? w : w.toLowerCase();
}

/** A new top-up: the tagged amount, and the transfer the wallet signs (EVM calls, or a Solana transaction). */
async function create(accountId, { chain, token, amount_cents }) {
  chain = String(chain || '').toLowerCase();
  const coin = coinFor(chain, token);
  const cents = Number(amount_cents);
  if (!Number.isInteger(cents) || cents < env.minTopUpCents) throw refuse(`The smallest top-up is $${(env.minTopUpCents / 100).toFixed(2)}.`);
  if (cents > env.maxTopUpCents) throw refuse(`The largest top-up is $${(env.maxTopUpCents / 100).toLocaleString('en-US')} at a time.`);
  const sender = await accountWallet(accountId, chain);
  const { rows: [{ n }] } = await db.query(`SELECT count(*)::int AS n FROM direct_topups WHERE account_id = $1 AND status = ANY($2)`, [accountId, WAITING]);
  if (n >= MAX_WAITING_PER_ACCOUNT) throw refuse(`You have ${n} top-ups waiting for a payment. Pay one of them, or wait for them to expire.`, 429);
  const treasury = chain === 'solana' ? env.topupTreasurySolana : env.topupTreasuryEvm;
  let row = null;
  for (let attempt = 0; attempt < 8 && !row; attempt++) {
    const raw = taggedRaw(cents, 1 + crypto.randomInt(TAG_MAX), coin.decimals);
    try {
      ({ rows: [row] } = await db.query(
        `INSERT INTO direct_topups (id, account_id, chain, token, amount_cents, amount_raw, sender, treasury, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now() + make_interval(hours => $9)) RETURNING *`,
        [crypto.randomUUID(), accountId, chain, coin.symbol, cents, raw.toString(), sender, treasury, env.directTopupWatchHours],
      ));
    } catch (err) { if (err.code !== '23505') throw err; } // that tag is waiting already: draw another
  }
  if (!row) throw refuse('Too many top-ups of that amount are waiting just now. Try a different amount.', 503);
  let pay;
  if (chain === 'solana') {
    try { pay = { transaction: await solanaTransfer(sender, row.amount_raw) }; } catch (err) {
      await db.query(`UPDATE direct_topups SET status = 'failed', note = $2 WHERE id = $1`, [row.id, 'not sent: ' + err.message]);
      throw err;
    }
  } else {
    pay = {
      chain_id: ethers.toQuantity(CHAIN_IDS[chain]),
      calls: [{ to: coin.address, value: '0x0', data: ERC20.encodeFunctionData('transfer', [treasury, BigInt(row.amount_raw)]) }],
    };
  }
  return { ...present(row, pay), explain: NOTE };
}

async function get(accountId, id) {
  if (!/^[0-9a-f-]{36}$/i.test(String(id))) throw refuse('No such top-up.', 404);
  const { rows: [r] } = await db.query('SELECT * FROM direct_topups WHERE id = $1 AND account_id = $2', [id, accountId]);
  if (!r) throw refuse('No such top-up.', 404);
  return r;
}

const isEvmHash = h => /^0x[0-9a-f]{64}$/.test(h);
const isSolSignature = s => /^[1-9A-HJ-NP-Za-km-z]{64,90}$/.test(s);

/** The page says which transaction it sent: the worker checks it (and its scan would find it anyway). */
async function reportSent(accountId, id, txHash) {
  const r = await get(accountId, id);
  const hash = r.chain === 'solana' ? String(txHash || '').trim() : String(txHash || '').trim().toLowerCase();
  if (!(r.chain === 'solana' ? isSolSignature(hash) : isEvmHash(hash))) throw refuse('That isn\'t a transaction hash.');
  if (!WAITING.includes(r.status)) return present(r);
  const { rows: [u] } = await db.query(
    `UPDATE direct_topups SET status = 'sent', tx_hash = $3, note = NULL WHERE id = $1 AND account_id = $2 AND status = ANY($4) RETURNING *`,
    [id, accountId, hash, WAITING],
  );
  return present(u || r);
}

async function read(accountId, id) { return present(await get(accountId, id)); }

async function list(accountId) {
  const { rows } = await db.query('SELECT * FROM direct_topups WHERE account_id = $1 ORDER BY created_at DESC LIMIT 20', [accountId]);
  return rows.map(r => present(r));
}

/* ── the worker: find each transfer, confirm it, credit it once ── */

async function unmatched({ chain, token, txHash, logIndex, blockNumber, from, raw, cents, topupId, reason }) {
  const { rowCount } = await db.query(
    `INSERT INTO treasury_unmatched (chain, token, tx_hash, log_index, block_number, from_address, amount_raw, amount_cents, topup_id, reason)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) ON CONFLICT (chain, tx_hash, log_index) DO NOTHING`,
    [chain, token, txHash, logIndex, blockNumber, from, raw, cents, topupId, reason],
  );
  if (rowCount) logger.warn('treasury transfer not matched; listed for the admin panel', { chain, tx: txHash, reason });
}

async function credit(r, { txHash, logIndex, blockNumber }) {
  const ref = `topup:${r.chain}:${txHash}:${logIndex}`;
  const client = await db.getPool().connect();
  try {
    await client.query('BEGIN');
    const { rowCount } = await client.query(
      `UPDATE direct_topups SET status = 'credited', tx_hash = $2, log_index = $3, block_number = $4, credited_at = now(), note = NULL
       WHERE id = $1 AND status <> 'credited'`,
      [r.id, txHash, logIndex, blockNumber],
    );
    const added = rowCount ? await credits.add(Number(r.account_id), r.amount_cents, 'deposit', ref, client) : false;
    await client.query('COMMIT');
    if (added) logger.info('direct top-up credited', { chain: r.chain, token: r.token, cents: r.amount_cents, account: r.account_id });
    return added;
  } catch (err) {
    await client.query('ROLLBACK');
    if (err.code === '23505') { // that transfer already paid another top-up
      await db.query(`UPDATE direct_topups SET status = 'open', tx_hash = NULL, note = $2 WHERE id = $1 AND status <> 'credited'`, [r.id, 'that transaction already paid another top-up']);
      return false;
    }
    throw err;
  } finally { client.release(); }
}

const waiting = (chain, statuses = WAITING) => db.query(
  `SELECT * FROM direct_topups WHERE chain = $1 AND status = ANY($2) ORDER BY created_at`, [chain, statuses],
).then(r => r.rows);

function transferLogs(receipt, coin, treasury) {
  return (receipt?.logs || []).filter(l => l.topics?.[0]?.toLowerCase() === TRANSFER && l.topics.length >= 3 && String(l.address).toLowerCase() === coin.address)
    .map(l => ({ from: topicToAddress(l.topics[1]), to: topicToAddress(l.topics[2]), raw: BigInt(l.data && l.data !== '0x' ? l.data : 0).toString(), logIndex: hexToNum(l.logIndex), blockNumber: hexToNum(l.blockNumber) }))
    .filter(t => t.to === treasury);
}

/** A reported EVM transaction: does it pay this top-up? */
async function locateEvm(r, coin) {
  const receipt = await rpc.evmRpc(r.chain, 'eth_getTransactionReceipt', [r.tx_hash]);
  if (!receipt) return; // not mined yet (or replaced: the scan finds the new one)
  if (receipt.status !== '0x1') {
    await db.query(`UPDATE direct_topups SET status = 'open', tx_hash = NULL, note = $2 WHERE id = $1 AND status = 'sent'`, [r.id, 'that transaction failed onchain, so nothing was paid']);
    return;
  }
  const logs = transferLogs(receipt, coin, r.treasury);
  const hit = logs.find(t => t.from === r.sender && t.raw === String(r.amount_raw));
  if (hit) {
    await db.query(`UPDATE direct_topups SET status = 'seen', log_index = $2, block_number = $3 WHERE id = $1 AND status = 'sent'`, [r.id, hit.logIndex, hit.blockNumber])
      .catch(err => { if (err.code !== '23505') throw err; });
    return;
  }
  const near = logs.filter(x => x.from === r.sender || x.raw === String(r.amount_raw));
  for (const t of near) {
    await unmatched({ chain: r.chain, token: r.token, txHash: r.tx_hash, logIndex: t.logIndex, blockNumber: t.blockNumber, from: t.from, raw: t.raw, cents: rawToCents(t.raw, coin.decimals), topupId: r.id,
      reason: t.from === r.sender ? 'reported for this top-up, from the account\'s wallet, but not the amount asked' : 'reported for this top-up, the amount asked, but from a wallet that isn\'t the account\'s' });
  }
  await db.query(`UPDATE direct_topups SET status = 'open', tx_hash = NULL, note = $2 WHERE id = $1 AND status = 'sent'`,
    [r.id, near.length ? 'that transaction didn\'t send the amount asked from your wallet: RektBull will look at it' : 'that transaction isn\'t a payment for this top-up']);
}

/** The treasury's incoming transfers of one coin since the cursor: each tagged amount from its account's wallet. */
async function scanEvm(chain, symbol, coin, latest) {
  const key = `treasury:${symbol}`;
  const { rows } = await db.query('SELECT last_block FROM watcher_cursors WHERE chain = $1 AND token = $2', [chain, key]);
  const from = rows.length ? Number(rows[0].last_block) + 1 : Math.max(latest - FIRST_RUN_LOOKBACK, 0);
  if (from > latest) return;
  const to = Math.min(latest, from + env.watcherMaxBlockRange - 1);
  const logs = await rpc.evmRpc(chain, 'eth_getLogs', [{ address: coin.address, topics: [TRANSFER, null, padTopic(env.topupTreasuryEvm)], fromBlock: ethers.toQuantity(from), toBlock: ethers.toQuantity(to) }]);
  for (const l of logs || []) {
    const t = { from: topicToAddress(l.topics[1]), raw: BigInt(l.data && l.data !== '0x' ? l.data : 0).toString(), txHash: String(l.transactionHash).toLowerCase(), logIndex: hexToNum(l.logIndex), blockNumber: hexToNum(l.blockNumber) };
    const { rows: [r] } = await db.query(`SELECT * FROM direct_topups WHERE chain = $1 AND token = $2 AND amount_raw = $3 AND status = ANY($4)`, [chain, symbol, t.raw, WAITING]);
    if (!r) continue; // not a top-up's tagged amount: an x402 payment, a fee, anything else
    if (t.from !== r.sender) {
      await unmatched({ chain, token: symbol, txHash: t.txHash, logIndex: t.logIndex, blockNumber: t.blockNumber, from: t.from, raw: t.raw, cents: rawToCents(t.raw, coin.decimals), topupId: r.id, reason: 'the tagged amount of a waiting top-up, from a wallet that isn\'t the account\'s' });
      continue;
    }
    await db.query(`UPDATE direct_topups SET status = 'seen', tx_hash = $2, log_index = $3, block_number = $4, note = NULL WHERE id = $1 AND status = ANY($5)`, [r.id, t.txHash, t.logIndex, t.blockNumber, WAITING])
      .catch(err => { if (err.code !== '23505') throw err; });
  }
  await db.query(
    `INSERT INTO watcher_cursors (chain, token, last_block) VALUES ($1, $2, $3) ON CONFLICT (chain, token) DO UPDATE SET last_block = EXCLUDED.last_block`,
    [chain, key, to],
  );
}

/** Seen and deep enough: read the receipt again, then credit (a reorg that removed it sends it back to waiting). */
async function confirmEvm(r, coin, latest, confirmations) {
  if (Number(r.block_number) > latest - confirmations) return;
  const receipt = await rpc.evmRpc(r.chain, 'eth_getTransactionReceipt', [r.tx_hash]);
  const still = receipt?.status === '0x1' && transferLogs(receipt, coin, r.treasury).some(t => t.logIndex === Number(r.log_index) && t.from === r.sender && t.raw === String(r.amount_raw));
  if (!still) {
    await db.query(`UPDATE direct_topups SET status = 'sent', log_index = NULL, block_number = NULL, note = 'no longer onchain where it was seen (a reorg): watching for it again' WHERE id = $1 AND status = 'seen'`, [r.id]);
    logger.warn('direct top-up no longer on chain; not credited', { chain: r.chain, tx: r.tx_hash });
    return;
  }
  await credit(r, { txHash: r.tx_hash, logIndex: Number(r.log_index), blockNumber: Number(r.block_number) });
}

async function tickEvm(chain) {
  const cfg = STABLECOINS[chain];
  const pending = await waiting(chain, ['open', 'sent', 'seen']);
  if (!pending.length) {
    // Nothing waiting: no calls at all, and the next top-up starts its scan from the chain's head then.
    await db.query(`DELETE FROM watcher_cursors WHERE chain = $1 AND token LIKE 'treasury:%'`, [chain]);
    return;
  }
  const latest = hexToNum(await rpc.evmRpc(chain, 'eth_blockNumber', []));
  for (const r of pending.filter(p => p.status === 'sent')) await locateEvm(r, { ...cfg.tokens[r.token] });
  for (const [symbol, coin] of Object.entries(cfg.tokens)) {
    if (pending.some(p => p.token === symbol && WAITING.includes(p.status) && p.treasury === env.topupTreasuryEvm)) await scanEvm(chain, symbol, coin, latest);
    else await db.query('DELETE FROM watcher_cursors WHERE chain = $1 AND token = $2', [chain, `treasury:${symbol}`]);
  }
  for (const r of await waiting(chain, ['seen'])) await confirmEvm(r, cfg.tokens[r.token], latest, cfg.confirmations);
}

/* Solana: a finalized transaction's USDC balance changes, per owner. */
function usdcDeltas(tx) {
  const out = new Map();
  const add = (list, sign) => (list || []).filter(b => b.mint === SOLANA_USDC.mint && b.owner).forEach(b => {
    out.set(b.owner, (out.get(b.owner) || 0n) + sign * BigInt(b.uiTokenAmount?.amount || 0));
  });
  add(tx?.meta?.postTokenBalances, 1n);
  add(tx?.meta?.preTokenBalances, -1n);
  return out;
}

const getSolanaTx = sig => rpc.solanaRpc('getTransaction', [sig, { encoding: 'jsonParsed', commitment: SOLANA_CONFIRMATION, maxSupportedTransactionVersion: 0 }]);

async function locateSolana(r) {
  const tx = await getSolanaTx(r.tx_hash);
  if (!tx) return; // not finalized yet (or never landed: it expires with the top-up)
  if (tx.meta?.err) {
    await db.query(`UPDATE direct_topups SET status = 'open', tx_hash = NULL, note = $2 WHERE id = $1 AND status = 'sent'`, [r.id, 'that transaction failed onchain, so nothing was paid']);
    return;
  }
  const d = usdcDeltas(tx);
  const got = d.get(r.treasury) || 0n;
  if (got === BigInt(r.amount_raw) && (d.get(r.sender) || 0n) === -got) return credit(r, { txHash: r.tx_hash, logIndex: 0, blockNumber: tx.slot });
  if (got > 0n) {
    const from = [...d.entries()].filter(([, v]) => v < 0n).sort((a, b) => (a[1] < b[1] ? -1 : 1))[0]?.[0] || 'unknown';
    await unmatched({ chain: 'solana', token: 'USDC', txHash: r.tx_hash, logIndex: 0, blockNumber: tx.slot, from, raw: got.toString(), cents: rawToCents(got.toString(), 6), topupId: r.id,
      reason: from === r.sender ? 'reported for this top-up, from the account\'s wallet, but not the amount asked' : 'reported for this top-up, but not paid from the account\'s wallet' });
  }
  await db.query(`UPDATE direct_topups SET status = 'open', tx_hash = NULL, note = $2 WHERE id = $1 AND status = 'sent'`,
    [r.id, got > 0n ? 'that transaction didn\'t send the amount asked from your wallet: RektBull will look at it' : 'that transaction isn\'t a payment for this top-up']);
}

/** The treasury's USDC account's recent transactions, back to the cursor (or the oldest waiting top-up). */
async function scanSolana(pending) {
  const account = await ata(env.topupTreasurySolana);
  const { rows } = await db.query(`SELECT last_block FROM watcher_cursors WHERE chain = 'solana' AND token = 'treasury:USDC'`);
  const cursor = rows.length ? Number(rows[0].last_block) : 0;
  const since = Math.floor(Math.min(...pending.map(p => new Date(p.created_at).getTime())) / 1000) - 60;
  const sigs = [];
  let before;
  for (let page = 0; page < 5; page++) {
    const batch = await rpc.solanaRpc('getSignaturesForAddress', [account, { limit: 100, commitment: SOLANA_CONFIRMATION, ...(before ? { before } : {}) }]) || [];
    const fresh = batch.filter(s => s.slot > cursor && (s.blockTime ?? Infinity) >= since);
    sigs.push(...fresh);
    if (batch.length < 100 || fresh.length < batch.length) break;
    before = batch[batch.length - 1].signature;
  }
  let top = cursor;
  for (const s of sigs.reverse()) {
    top = Math.max(top, s.slot);
    if (s.err) continue;
    const known = await db.query(`SELECT 1 FROM direct_topups WHERE chain = 'solana' AND tx_hash = $1 AND status = 'credited' UNION ALL SELECT 1 FROM treasury_unmatched WHERE chain = 'solana' AND tx_hash = $1`, [s.signature]);
    if (known.rows.length) continue;
    const tx = await getSolanaTx(s.signature);
    if (!tx || tx.meta?.err) continue;
    const d = usdcDeltas(tx);
    const got = d.get(env.topupTreasurySolana) || 0n;
    if (got <= 0n) continue;
    const { rows: [r] } = await db.query(`SELECT * FROM direct_topups WHERE chain = 'solana' AND token = 'USDC' AND amount_raw = $1 AND status = ANY($2)`, [got.toString(), WAITING]);
    if (!r) continue; // not a waiting top-up's tagged amount
    if ((d.get(r.sender) || 0n) === -got) await credit(r, { txHash: s.signature, logIndex: 0, blockNumber: s.slot });
    else {
      const from = [...d.entries()].filter(([, v]) => v < 0n).sort((a, b) => (a[1] < b[1] ? -1 : 1))[0]?.[0] || 'unknown';
      await unmatched({ chain: 'solana', token: 'USDC', txHash: s.signature, logIndex: 0, blockNumber: s.slot, from, raw: got.toString(), cents: rawToCents(got.toString(), 6), topupId: r.id, reason: 'the tagged amount of a waiting top-up, from a wallet that isn\'t the account\'s' });
    }
  }
  if (top > cursor) {
    await db.query(`INSERT INTO watcher_cursors (chain, token, last_block) VALUES ('solana', 'treasury:USDC', $1) ON CONFLICT (chain, token) DO UPDATE SET last_block = EXCLUDED.last_block`, [top]);
  }
}

async function tickSolana() {
  const pending = await waiting('solana');
  if (!pending.length) { await db.query(`DELETE FROM watcher_cursors WHERE chain = 'solana' AND token = 'treasury:USDC'`); return; }
  for (const r of pending.filter(p => p.status === 'sent')) await locateSolana(r);
  const still = (await waiting('solana')).filter(p => p.treasury === env.topupTreasurySolana);
  if (still.length) await scanSolana(still);
}

/** One worker pass (from the watcher's tick): expire, then each chain on its own. */
async function tick() {
  await db.query(`UPDATE direct_topups SET status = 'expired' WHERE status = ANY($1) AND expires_at < now()`, [WAITING]);
  for (const chain of evmChains()) {
    try { await tickEvm(chain); } catch (err) { logger.error('direct top-ups pass failed', { chain, error: err.message }); }
  }
  if (solanaOn()) {
    try { await tickSolana(); } catch (err) { logger.error('direct top-ups pass failed', { chain: 'solana', error: err.message }); }
  }
}

/* ── the admin panel's "unmatched" list ── */

async function listUnmatched({ all = false } = {}) {
  const { rows } = await db.query(
    `SELECT u.*, t.account_id, t.sender AS account_wallet, t.amount_cents AS topup_cents, t.status AS topup_status
     FROM treasury_unmatched u LEFT JOIN direct_topups t ON t.id = u.topup_id
     ${all ? '' : 'WHERE u.resolved_at IS NULL'} ORDER BY u.seen_at DESC LIMIT 200`,
  );
  return rows.map(u => ({
    id: Number(u.id), chain: u.chain, token: u.token, tx_hash: u.tx_hash, log_index: u.log_index, from: u.from_address,
    amount: ethers.formatUnits(String(u.amount_raw), u.chain === 'solana' ? 6 : STABLECOINS[u.chain]?.tokens[u.token]?.decimals ?? 6),
    amount_cents: u.amount_cents, reason: u.reason, seen_at: u.seen_at,
    topup: u.topup_id ? { id: u.topup_id, account_id: Number(u.account_id), wallet: u.account_wallet, amount_cents: u.topup_cents, status: u.topup_status } : null,
    resolved: u.resolved_at ? { at: u.resolved_at, as: u.resolution, by: u.resolved_by } : null,
  }));
}

/**
 * Settles one unmatched transfer: 'credit' adds what arrived to the account the top-up was made for (once: the same
 * ledger ref as an automatic credit, so a transfer can never be credited twice), or 'dismiss' (refunded by hand, or
 * not a top-up). Money doesn't move here: credits are RektBull's own ledger.
 */
async function resolveUnmatched(id, action, { wallet, reason }) {
  const settings = require('../admin/settings');
  if (!['credit', 'dismiss'].includes(action)) throw refuse('action is credit or dismiss');
  const { rows: [u] } = await db.query('SELECT * FROM treasury_unmatched WHERE id = $1', [Number(id) || 0]);
  if (!u) throw refuse('No such transfer.', 404);
  if (u.resolved_at) throw refuse(`Already ${u.resolution}.`, 409);
  let added = false;
  if (action === 'credit') {
    if (!u.topup_id) throw refuse('It isn\'t tied to a top-up, so there is no account to credit: dismiss it, and refund it by hand if it should be.');
    const { rows: [t] } = await db.query('SELECT * FROM direct_topups WHERE id = $1', [u.topup_id]);
    added = await credits.add(Number(t.account_id), u.amount_cents, 'deposit', `topup:${u.chain}:${u.tx_hash}:${u.log_index}`);
    if (!added) throw refuse('That transfer is already in an account\'s credits.', 409);
    await db.query(`UPDATE direct_topups SET status = 'credited', credited_at = now(), note = 'credited from the admin panel' WHERE id = $1 AND status <> 'credited'`, [t.id]);
  }
  await db.query(`UPDATE treasury_unmatched SET resolved_at = now(), resolution = $2, resolved_by = $3 WHERE id = $1`, [u.id, action === 'credit' ? 'credited' : 'dismissed', wallet]);
  await settings.note({ wallet, action: `topup_unmatched_${action}`, key: `treasury_unmatched:${u.id}`, after: { chain: u.chain, tx: u.tx_hash, cents: u.amount_cents, topup: u.topup_id }, reason });
  return { id: Number(u.id), resolution: action === 'credit' ? 'credited' : 'dismissed', credited_cents: added ? u.amount_cents : 0 };
}

module.exports = {
  methods, create, reportSent, read, list, tick, listUnmatched, resolveUnmatched,
  taggedRaw, usdcDeltas, ata, SOLANA_USDC, TAG_MAX,
};
