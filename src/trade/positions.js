/**
 * Confirms trades the user's wallet sent, and keeps the positions RektBull's
 * trades built. Runs in the trade service (SERVICE_ROLE=trade or all).
 *
 * A trade is confirmed only when its receipt succeeded and moved the trade's
 * tokens for this wallet: a buy delivered the token to the wallet, a sell
 * took it from the wallet. A hash for someone else's transaction confirms
 * nothing. Smart-contract wallets (Safe, Coinbase Smart Wallet) send from
 * another address, which is why the check is the token transfer, not `from`.
 *
 * And it must be the trade RektBull prepared (referral audit, F1): the transaction carries the proposal's swap call
 * exactly as prepared, as its own call or inside the wallet's batch; one transaction confirms one trade. The fee counts
 * for Points and referral cash only as far as the chain shows it paid (`feeProof`): never on the plan's word.
 */
const { ethers } = require('ethers');
const db = require('../config/db');
const logger = require('../config/logger');
const { evmRpc } = require('../providers/rpc');
const proof = require('./txProof');

const TRANSFER = ethers.id('Transfer(address,address,uint256)');
const NOT_SEEN_MINUTES = 30;
const STEP_WAIT_MINUTES = 10;
const addr = topic => ('0x' + String(topic).slice(-40)).toLowerCase();

/** Sum of `token` moved to (dir 'in') or from (dir 'out') `wallet` in a receipt's logs. */
function moved(receipt, token, wallet, dir) {
  let total = 0n;
  for (const log of receipt?.logs || []) {
    if (String(log.address).toLowerCase() !== token || log.topics?.[0]?.toLowerCase() !== TRANSFER || log.topics.length < 3) continue;
    const party = dir === 'in' ? addr(log.topics[2]) : addr(log.topics[1]);
    if (party === wallet) total += BigInt(log.data && log.data !== '0x' ? log.data : 0);
  }
  return total;
}

const preparedCalls = row => (Array.isArray(row.calls?.calls) ? row.calls.calls : []);
const stepCall = (row, step) => preparedCalls(row).find(c => c.step === step) || null;

/** The call is inside the batch the transaction carries (its calldata, whole): a weak sign, used only to confirm a
 * smart wallet's trade when the RPC can't trace it. It proves nothing about a fee. */
function carries(tx, call) {
  const data = proof.hex(call.data);
  return !!tx && data.length >= 8 && proof.hex(tx.input ?? tx.data).includes(data);
}

/**
 * Where the wallet itself ran `call` in transaction `s` ({ hash, tx, receipt }): { s, direct: true } when the
 * transaction is the call; { s, frame } when tracing finds the wallet's own call inside it; else null.
 */
async function ranIn(row, s, call) {
  if (!s || !call) return null;
  if (proof.direct(s.tx, call, row.wallet)) return { s, direct: true };
  if (s.trace === undefined) s.trace = await proof.trace(row.chain, s.hash);
  const frame = s.trace ? proof.findCall(s.trace, call, row.wallet) : null;
  return frame ? { s, frame } : null;
}

/**
 * How much of the planned fee the chain shows paid inside the wallet's own calls, and which transactions showed it:
 * { usd, hashes } or null (referral audit, F1; re-review RR-A1, A2, A3, A6). `sent` is the trade's transaction (first)
 * and each step's own transaction, every step's checked to be exactly that step's prepared call (`sentFor`).
 *   - Each prepared call must have run as the wallet's own call (proof.direct, or a traced frame), and only what it
 *     paid the fee wallet counts: a token fee's Transfer logs to it, a native fee's value sent to it. Someone else's
 *     fee in the same transaction, or calldata carried but never run, counts for nothing.
 *   - A native fee inside a direct call that can't be traced: a step named 'fee' counts its own value; a call whose
 *     calldata names the fee wallet (0x's swap, four.meme's sale) counts the fee at its least (`min_raw`: the fee on
 *     the least the trade was sure to deliver), never more.
 */
async function feeProof(row, sent) {
  const fee = row.plan?.summary?.fee;
  if (!(fee?.usd > 0) || !fee.raw || !fee.recipient) return null; // nothing planned, or a plan without the fee's terms
  const planned = BigInt(fee.raw);
  if (planned <= 0n) return null;
  const to = proof.hex(fee.recipient);
  const terms = { token: fee.token || proof.NATIVE, recipient: fee.recipient };
  const native = proof.hex(terms.token) === proof.hex(proof.NATIVE);
  let seen = 0n;
  const hashes = new Set();
  const counted = new Set(); // one call, counted once, even if two of the wallet's transactions name it
  for (const call of preparedCalls(row)) {
    // Every prepared call is measured: only what it paid the fee wallet while it ran as the wallet's own call counts.
    const transfer = call.step === 'fee' && proof.hex(call.to) === to;
    const key = `${call.step}:${call.to}:${call.data}:${call.value}`;
    if (counted.has(key)) continue;
    let ran = null;
    for (const s of sent) { ran = await ranIn(row, s, call); if (ran) break; }
    if (!ran) continue;
    counted.add(key);
    let amount;
    if (ran.frame) amount = proof.paidIn(ran.frame, terms);
    else if (!native) amount = proof.paidInReceipt(ran.s.receipt, terms); // a direct call: its receipt is all its own
    else {
      if (ran.s.trace === undefined) ran.s.trace = await proof.trace(row.chain, ran.s.hash);
      // A native fee leaves no log: measured from the trace, else (untraceable) the fee transfer's own value, or for a
      // call that names the fee wallet in its calldata (0x's swap, four.meme's sale), the fee at its least.
      amount = ran.s.trace ? proof.paidIn(ran.s.trace, terms)
        : transfer ? BigInt(call.value || 0)
        : proof.hex(call.data).includes(to) ? BigInt(fee.min_raw || fee.raw) : 0n;
    }
    if (amount > 0n) { seen += amount; hashes.add(ran.s.hash); }
  }
  if (seen === 0n) return null;
  const share = seen >= planned ? 1 : Number(seen * 10000n / planned) / 10000;
  return { usd: Math.round(fee.usd * share * 100) / 100, hashes: [...hashes] };
}

async function fail(row, error) {
  await db.query(`UPDATE trade_proposals SET status = 'failed', error = $2, finished_at = now() WHERE id = $1`, [row.id, error]);
}

/**
 * An EVM trade: `sent` holds its transaction (first) and its steps' own ({ hash, tx, receipt }). It confirms when the
 * wallet itself ran the prepared swap in it (directly, or found by tracing); a smart wallet's batch that the RPC can't
 * trace confirms on its calldata alone, and then no fee counts from it.
 */
async function settle(row, sent) {
  const wallet = row.wallet.toLowerCase();
  const [main] = sent;
  if (main.receipt.status !== '0x1') return fail(row, 'the transaction reverted onchain');
  const swap = stepCall(row, row.calls?.confirm_step || 'swap');
  if (!swap) return fail(row, 'that transaction isn\'t the trade RektBull prepared for this proposal');
  const ran = await ranIn(row, main, swap);
  if (!ran && !(main.trace === null && carries(main.tx, swap))) return fail(row, 'that transaction isn\'t the trade RektBull prepared for this proposal');
  const ok = sent.filter(s => s.receipt.status === '0x1');
  await record(row, moved(main.receipt, row.token, wallet, row.side === 'buy' ? 'in' : 'out'), await feeProof(row, ok));
}

/** A Solana trade: the transaction's own token balances for the wallet and the mint (trade/solana.js). */
async function settleSolana(row, seen) {
  if (seen.failed) return fail(row, 'the transaction failed onchain');
  if (seen.signer !== row.wallet) return fail(row, 'that transaction wasn\'t signed by this wallet'); // the fee payer: the wallet's own trade
  const amount = row.side === 'buy' ? seen.amount : -seen.amount;
  // The fee: the SOL the fee wallet gained in this transaction (trade/solana.js moved), at most what was planned.
  const fee = row.plan?.summary?.fee;
  let paid = null;
  if (fee?.usd > 0 && fee.raw && fee.recipient && seen.received?.[fee.recipient] > 0n) {
    const planned = BigInt(fee.raw);
    const got = seen.received[fee.recipient];
    paid = { usd: Math.round(fee.usd * (got >= planned ? 1 : Number(got * 10000n / planned) / 10000) * 100) / 100, hashes: [row.tx_hash] };
  }
  await record(row, amount > 0n ? amount : 0n, paid);
}

/**
 * A confirmed trade's effect on the position (in a transaction's client `c`): a buy adds the tokens and what they cost,
 * a sale shrinks both in proportion. Shared with CoW Swap orders (trade/cow.js).
 */
async function adjust(c, { accountId, chain, token, side, amount, costUsd }) {
  if (side === 'buy') {
    await c.query(
      `INSERT INTO positions (account_id, chain, token, amount_raw, cost_usd) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (account_id, chain, token) DO UPDATE SET amount_raw = positions.amount_raw + $4, cost_usd = positions.cost_usd + $5, updated_at = now()`,
      [accountId, chain, token, amount.toString(), costUsd],
    );
  } else {
    await c.query(
      `UPDATE positions SET
         cost_usd = CASE WHEN amount_raw <= $4 THEN 0 ELSE cost_usd * (amount_raw - $4) / amount_raw END,
         amount_raw = GREATEST(amount_raw - $4, 0), updated_at = now()
       WHERE account_id = $1 AND chain = $2 AND token = $3`,
      [accountId, chain, token, amount.toString()],
    );
  }
}

/**
 * Records what a confirmed trade moved: a buy adds to the position, a sale shrinks it. `fee` is what the chain showed
 * paid ({ usd, hash } from feeProof), credited as Points (and referral cash) once: one fee transaction counts once.
 */
async function record(row, amount, fee = null) {
  if (amount === 0n) return fail(row, `that transaction didn't move ${row.token} for this wallet`);
  let paid = fee;
  const unique = (err, index) => err.code === '23505' && String(err.constraint || err.message).includes(index);
  try {
    await db.tx(async c => {
      await adjust(c, { accountId: row.account_id, chain: row.chain, token: row.token, side: row.side, amount, costUsd: Number(row.amount_usd) });
      // The fee's transactions, each counted once for any product (fee_txs, shared with cross-chain swaps): one already
      // counted means this fee isn't (re-review RR-A1). All of them or none.
      if (paid?.hashes?.length) {
        await c.query('SAVEPOINT fee');
        try {
          for (const h of paid.hashes) await feeTx(c, { chain: row.chain, hash: h, wallet: row.wallet, product: 'swap', ref: row.id, usd: paid.usd });
          await c.query('RELEASE SAVEPOINT fee');
        } catch (err) {
          if (!unique(err, 'fee_txs_pkey')) throw err;
          await c.query('ROLLBACK TO SAVEPOINT fee');
          paid = null; // its fee already counted for another trade or swap
        }
      }
      await c.query(`UPDATE trade_proposals SET status = 'confirmed', finished_at = now(), fee_tx_hash = $2, fee_paid_usd = $3 WHERE id = $1`, [row.id, paid?.hashes?.[0] || null, paid?.usd ?? 0]);
    });
  } catch (err) {
    if (unique(err, 'trade_proposals_confirmed_tx')) return fail(row, 'that transaction already confirmed this wallet\'s other trade');
    throw err;
  }
  logger.info('trade confirmed', { proposal: row.id, side: row.side, chain: row.chain, fee_paid_usd: paid?.usd ?? 0 });
  // RektBull Points: a rebate of the fee this trade was shown to pay (rewards/points.js). Never blocks the trade.
  if (paid?.usd > 0) await require('../rewards/points').safeCredit({ accountId: row.account_id, source: 'swap', ref: row.id, feeUsd: paid.usd });
}

/** Records a transaction a fee was counted from (in a transaction's client `c`); throws on one already counted. */
function feeTx(c, { chain, hash, wallet, product, ref, usd }) {
  const evm = chain !== 'solana';
  return c.query('INSERT INTO fee_txs (chain, tx_hash, wallet, product, ref, fee_usd) VALUES ($1, $2, $3, $4, $5, $6)',
    [chain, evm ? String(hash).toLowerCase() : hash, evm ? String(wallet).toLowerCase() : wallet, product, String(ref), usd]);
}

/**
 * Every transaction the wallet sent for an EVM proposal, the trade's own first: null while one isn't mined yet. A step's
 * transaction counts only if it is exactly that step's prepared call, sent by the wallet (re-review RR-A1: any other
 * transaction the wallet ever sent, a stranger's, or another product's, is left out).
 */
async function sentFor(row) {
  const out = [];
  const main = row.tx_hash;
  const steps = Object.entries(row.step_hashes || {}).filter(([, h]) => h !== main);
  for (const [step, hash] of [[null, main], ...steps]) {
    if (step !== null && out.some(x => x.hash === hash)) continue;
    const receipt = await evmRpc(row.chain, 'eth_getTransactionReceipt', [hash]);
    if (!receipt) {
      // The trade's own transaction, or a step that may still land: wait. A step unseen after 10 minutes (a fee
      // transfer the user cancelled) is left out: the trade confirms without it.
      if (step === null || Date.now() - new Date(row.submitted_at).getTime() < STEP_WAIT_MINUTES * 60 * 1000) return null;
      continue;
    }
    const tx = await evmRpc(row.chain, 'eth_getTransactionByHash', [hash]);
    if (step !== null && !proof.direct(tx, stepCall(row, step), row.wallet)) continue;
    out.push({ hash, receipt, tx });
  }
  return out;
}

async function tick() {
  const { rows } = await db.query(`SELECT * FROM trade_proposals WHERE status = 'submitted' ORDER BY submitted_at LIMIT 50`);
  for (const row of rows) {
    try {
      const seen = row.chain === 'solana' ? await require('./solana').moved(row.tx_hash, row.wallet, row.token, row.plan?.summary?.fee?.recipient) : await sentFor(row);
      if (seen) await (row.chain === 'solana' ? settleSolana(row, seen) : settle(row, seen));
      else if (Date.now() - new Date(row.submitted_at).getTime() > NOT_SEEN_MINUTES * 60 * 1000) {
        await db.query(`UPDATE trade_proposals SET status = 'failed', error = 'the transaction was not seen onchain within 30 minutes', finished_at = now() WHERE id = $1`, [row.id]);
      }
    } catch (err) {
      logger.error('trade confirmation failed', { proposal: row.id, error: err.message });
    }
  }
  await db.query(`UPDATE trade_proposals SET status = 'expired', finished_at = now() WHERE status IN ('proposed', 'approved') AND created_at < now() - interval '1 hour'`);
}

async function list(accountId) {
  const { rows } = await db.query('SELECT chain, token, amount_raw, cost_usd, updated_at FROM positions WHERE account_id = $1 AND amount_raw > 0 ORDER BY updated_at DESC', [accountId]);
  return rows.map(r => ({ chain: r.chain, token: r.token, amount_raw: r.amount_raw, cost_usd: Number(r.cost_usd), updated_at: r.updated_at }));
}

module.exports = { tick, settle, settleSolana, moved, feeProof, feeTx, list, adjust };
