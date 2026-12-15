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
// A trace that fails for a passing reason is asked again until it has failed TRACE_TRIES times over TRACE_RETRY_MINUTES,
// counted from its first failure (RR2-A2, RR3-A4); only then is it taken as unavailable.
const TRACE_RETRY_MINUTES = 30;
const TRACE_TRIES = 5;

/** The call is inside the batch the transaction carries (its calldata, whole): a weak sign, never proof of anything. */
function carries(tx, call) {
  const data = proof.hex(call.data);
  return !!tx && data.length >= 8 && proof.hex(tx.input ?? tx.data).includes(data);
}

/** `s.trace`, asked once: a tree, or null (no endpoint traces); a passing failure is asked again on the next tick, for a while. */
async function traceOf(row, s) {
  if (s.trace !== undefined) return s.trace;
  try {
    s.trace = await proof.trace(row.chain, s.hash);
  } catch (err) {
    if (!(err instanceof proof.TraceRetry)) throw err;
    const { rows: [t] } = await db.query(
      `UPDATE trade_proposals SET trace_failed_at = COALESCE(trace_failed_at, now()), trace_failures = trace_failures + 1 WHERE id = $1 RETURNING trace_failed_at, trace_failures`, [row.id]);
    if (!t || t.trace_failures < TRACE_TRIES || Date.now() - new Date(t.trace_failed_at).getTime() < TRACE_RETRY_MINUTES * 60 * 1000) throw err;
    logger.warn('a trade\'s transaction still couldn\'t be traced: taken as untraceable', { proposal: row.id, error: err.message });
    s.trace = null;
  }
  return s.trace;
}

/**
 * Where the wallet itself ran `call` in transaction `s` ({ hash, tx, receipt }): { s, found } where `found` is its frame
 * in the trace ({ frame, path }), { s, direct: true, found: null } when the transaction is the call but can't be traced,
 * else null.
 */
async function ranIn(row, s, call) {
  if (!s || !call) return null;
  const isDirect = proof.direct(s.tx, call, row.wallet);
  const tree = await traceOf(row, s);
  const found = tree ? proof.findCall(tree, call, row.wallet) : null;
  if (found) return { s, found };
  return isDirect && !tree ? { s, direct: true, found: null } : null;
}

/**
 * The calls that pay RektBull's fee: a step named 'fee' to the fee wallet, a 0x leg (through 0x's AllowanceHolder), or
 * four.meme's sale naming the fee wallet. Never an approval: it can name any token, whose code can do anything (RR2-A1).
 */
function isAllowanceHolder(row, call) {
  let ah = null;
  try { ah = require('./chains').tradeChain(row.chain).allowanceHolder; } catch { /* not a Trade desk chain */ }
  return !!ah && proof.hex(call.to) === proof.hex(ah);
}
function paysFee(row, call, to) {
  if (call.step === 'fee') return proof.hex(call.to) === to;
  if (/approve/i.test(String(call.step || ''))) return false;
  const tm = require('../services/launchpads').FOURMEME?.tokenManager;
  return isAllowanceHolder(row, call) || (!!tm && proof.hex(call.to) === proof.hex(tm) && proof.hex(call.data).includes(to));
}

/**
 * How much of the planned fee the chain shows paid inside the wallet's own calls, and the payments that showed it:
 * { usd, payments: [{ hash, key }] } or null (referral audit F1; re-reviews RR-A1 to A6, RR2-A1 to A3).
 *   - Only the calls that pay the fee (`paysFee`), and only where the wallet itself ran them (`ranIn`).
 *   - Only what the trace shows paid inside that call's own frame (`proof.payments`): a token fee's Transfer logs to the
 *     fee wallet, a native fee's value sent to it; never what code it called back into the wallet did.
 *   - Without a trace, only a fee step sent as a plain transfer from the wallet to the fee wallet counts (its value:
 *     nothing else runs in it). Every other fee needs a trace: a receipt can't say which call paid.
 *   - Each payment is counted once (its key in `fee_txs`), whichever call or product claims it.
 */
async function feeProof(row, sent) {
  const fee = row.plan?.summary?.fee;
  if (!(fee?.usd > 0) || !fee.raw || !fee.recipient) return null; // nothing planned, or a plan without the fee's terms
  const planned = BigInt(fee.raw);
  if (planned <= 0n) return null;
  const to = proof.hex(fee.recipient);
  const terms = { token: fee.token || proof.NATIVE, recipient: fee.recipient };
  const paid = new Map(); // `${hash} ${key}` -> { hash, key, amount }
  for (const call of preparedCalls(row)) {
    if (!paysFee(row, call, to)) continue;
    let ran = null;
    for (const s of sent) { ran = await ranIn(row, s, call); if (ran) break; }
    if (!ran) continue;
    // The path the fee is paid through: 0x's AllowanceHolder and the Settler it calls; four.meme's TokenManager; a fee
    // step is itself the payment (RR3-A1).
    const via = call.step === 'fee' ? {} : isAllowanceHolder(row, call) ? { trustCallees: true } : {};
    // Untraced, only a plain fee transfer, keyed as its trace would key it (`call:r`): one payment, one key (RR3-A2).
    const found = ran.found
      ? proof.payments(ran.found, terms, row.wallet, via).map(x => ({ ...x, hash: ran.s.hash }))
      : call.step === 'fee' && proof.hex(ran.s.tx?.input ?? ran.s.tx?.data ?? '') === '' ? [{ hash: ran.s.hash, key: 'call:r', amount: BigInt(call.value || 0) }] : [];
    for (const x of found) paid.set(`${x.hash} ${x.key}`, x);
  }
  const seen = [...paid.values()].reduce((t, x) => t + x.amount, 0n);
  if (seen === 0n) return null;
  const share = seen >= planned ? 1 : Number(seen * 10000n / planned) / 10000;
  return { usd: Math.round(fee.usd * share * 100) / 100, payments: [...paid.values()].map(({ hash, key }) => ({ hash, key })) };
}

async function fail(row, error) {
  await db.query(`UPDATE trade_proposals SET status = 'failed', error = $2, finished_at = now() WHERE id = $1`, [row.id, error]);
}

/**
 * An EVM trade: `sent` holds its transaction (first) and its steps' own ({ hash, tx, receipt }). It confirms when the
 * wallet itself ran the prepared swap in it (the transaction is the call, or tracing finds it). A smart wallet's batch
 * that no endpoint can trace, carrying the swap's calldata, is 'unverified': no position, no exits, no fee (owner's
 * decision, 2 December 2026; second re-review RR2-A4).
 */
async function settle(row, sent) {
  const wallet = row.wallet.toLowerCase();
  const [main] = sent;
  if (main.receipt.status !== '0x1') return fail(row, 'the transaction reverted onchain');
  const swap = stepCall(row, row.calls?.confirm_step || 'swap');
  if (!swap) return fail(row, 'that transaction isn\'t the trade RektBull prepared for this proposal');
  const ran = await ranIn(row, main, swap);
  if (!ran) {
    if (main.trace === null && carries(main.tx, swap)) {
      await db.query(`UPDATE trade_proposals SET status = 'unverified', error = $2, finished_at = now() WHERE id = $1 AND status = 'submitted'`,
        [row.id, 'sent from a smart wallet, but no RPC could trace it to show the swap ran: no position, exits or Points are recorded for it']);
      return;
    }
    return fail(row, 'that transaction isn\'t the trade RektBull prepared for this proposal');
  }
  const ok = sent.filter(s => s.receipt.status === '0x1');
  await record(row, moved(main.receipt, row.token, wallet, row.side === 'buy' ? 'in' : 'out'), await feeProof(row, ok), { ran: true });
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
    paid = { usd: Math.round(fee.usd * (got >= planned ? 1 : Number(got * 10000n / planned) / 10000) * 100) / 100, payments: [{ hash: row.tx_hash, key: 'tx' }] };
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
async function record(row, amount, fee = null, { ran = false } = {}) {
  // Nothing moved: failed, unless the wallet is shown to have run the swap (a token whose transfers emit no standard
  // event: confirmed, its fee counted, no position recorded; third review, RR3-A6).
  if (amount === 0n && !ran) return fail(row, `that transaction didn't move ${row.token} for this wallet`);
  let paid = fee;
  const unique = (err, index) => err.code === '23505' && String(err.constraint || err.message).includes(index);
  try {
    await db.tx(async c => {
      if (amount > 0n) await adjust(c, { accountId: row.account_id, chain: row.chain, token: row.token, side: row.side, amount, costUsd: Number(row.amount_usd) });
      // The fee's transactions, each counted once for any product (fee_txs, shared with cross-chain swaps): one already
      // counted means this fee isn't (re-review RR-A1). All of them or none.
      if (paid?.payments?.length) {
        await c.query('SAVEPOINT fee');
        try {
          for (const x of paid.payments) await feeTx(c, { chain: row.chain, hash: x.hash, payment: x.key, wallet: row.wallet, product: 'swap', ref: row.id, usd: paid.usd });
          await c.query('RELEASE SAVEPOINT fee');
        } catch (err) {
          if (!unique(err, 'fee_txs_pkey')) throw err; // one of its payments already counted, for any wallet or product
          await c.query('ROLLBACK TO SAVEPOINT fee');
          paid = null; // its fee already counted for another trade or swap
        }
      }
      await c.query(`UPDATE trade_proposals SET status = 'confirmed', finished_at = now(), fee_tx_hash = $2, fee_paid_usd = $3, error = $4 WHERE id = $1`,
        [row.id, paid?.payments?.[0]?.hash || null, paid?.usd ?? 0, amount > 0n ? null : `the swap ran, but ${row.token} reported no standard transfer: no position was recorded`]);
    });
  } catch (err) {
    if (unique(err, 'trade_proposals_confirmed_tx')) return fail(row, 'that transaction already confirmed this wallet\'s other trade');
    throw err;
  }
  logger.info('trade confirmed', { proposal: row.id, side: row.side, chain: row.chain, fee_paid_usd: paid?.usd ?? 0 });
  // RektBull Points: a rebate of the fee this trade was shown to pay (rewards/points.js). Never blocks the trade.
  if (paid?.usd > 0) await require('../rewards/points').safeCredit({ accountId: row.account_id, source: 'swap', ref: row.id, feeUsd: paid.usd });
}

/** Records a payment a fee was counted from (in a transaction's client `c`); throws on one already counted, by anyone. */
function feeTx(c, { chain, hash, payment, wallet, product, ref, usd }) {
  const evm = chain !== 'solana';
  return c.query('INSERT INTO fee_txs (chain, tx_hash, payment, wallet, product, ref, fee_usd) VALUES ($1, $2, $3, $4, $5, $6, $7)',
    [chain, evm ? String(hash).toLowerCase() : hash, payment, evm ? String(wallet).toLowerCase() : wallet, product, String(ref), usd]);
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
      if (step === null || Date.now() - new Date(row.steps_at || row.submitted_at).getTime() < STEP_WAIT_MINUTES * 60 * 1000) return null;
      continue;
    }
    const tx = await evmRpc(row.chain, 'eth_getTransactionByHash', [hash]);
    const s = { hash, receipt, tx };
    if (step !== null && !proof.direct(tx, stepCall(row, step), row.wallet)) {
      // A smart wallet sends each step as its own batch (an ERC-4337 bundle): kept when its trace shows the wallet ran
      // that step's call (third review, RR3-A5). Payments are keyed by where they are, so nothing counts twice.
      const tree = await traceOf(row, s);
      if (!tree || !proof.findCall(tree, stepCall(row, step), row.wallet)) continue;
    }
    out.push(s);
  }
  return out;
}

async function tick() {
  // The trades checked least recently first: however many wait, each is looked at in turn (RR3-A4).
  // A trade reported before its later steps (steps_open) waits for them, at most STEP_WAIT_MINUTES; and a later trade of
  // the same wallet and token waits behind it, so a sale is never accounted before the buy it sold.
  const { rows } = await db.query(
    `SELECT * FROM trade_proposals p WHERE status = 'submitted'
       AND NOT EXISTS (SELECT 1 FROM trade_proposals e WHERE e.account_id = p.account_id AND e.chain = p.chain AND e.token = p.token
         AND e.status = 'submitted' AND e.steps_open AND e.submitted_at > now() - make_interval(mins => $1) AND e.submitted_at <= p.submitted_at)
     ORDER BY COALESCE(checked_at, submitted_at) LIMIT 50`, [STEP_WAIT_MINUTES]);
  for (const row of rows) {
    await db.query('UPDATE trade_proposals SET checked_at = now() WHERE id = $1', [row.id]);
    try {
      const seen = row.chain === 'solana' ? await require('./solana').moved(row.tx_hash, row.wallet, row.token, row.plan?.summary?.fee?.recipient) : await sentFor(row);
      if (seen) await (row.chain === 'solana' ? settleSolana(row, seen) : settle(row, seen));
      else if (Date.now() - new Date(row.submitted_at).getTime() > NOT_SEEN_MINUTES * 60 * 1000) {
        await db.query(`UPDATE trade_proposals SET status = 'failed', error = 'the transaction was not seen onchain within 30 minutes', finished_at = now() WHERE id = $1`, [row.id]);
      }
    } catch (err) {
      // A trace that couldn't be read just now: asked again on the next tick (RR2-A2).
      if (err instanceof proof.TraceRetry) logger.info('trade confirmation waits for a trace', { proposal: row.id, error: err.message });
      else logger.error('trade confirmation failed', { proposal: row.id, error: err.message });
    }
  }
  await db.query(`UPDATE trade_proposals SET status = 'expired', finished_at = now() WHERE status IN ('proposed', 'approved') AND created_at < now() - interval '1 hour'`);
}

async function list(accountId) {
  const { rows } = await db.query('SELECT chain, token, amount_raw, cost_usd, updated_at FROM positions WHERE account_id = $1 AND amount_raw > 0 ORDER BY updated_at DESC', [accountId]);
  return rows.map(r => ({ chain: r.chain, token: r.token, amount_raw: r.amount_raw, cost_usd: Number(r.cost_usd), updated_at: r.updated_at }));
}

module.exports = { STEP_WAIT_MINUTES, tick, settle, settleSolana, moved, feeProof, feeTx, list, adjust };
