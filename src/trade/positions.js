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

const TRANSFER = ethers.id('Transfer(address,address,uint256)');
const SAFE_RECEIVED = ethers.id('SafeReceived(address,uint256)'); // a Safe receiving the native coin
const NATIVE = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
const hex = v => String(v || '').toLowerCase().replace(/^0x/, '');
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

/** The call, sent as the transaction's own call by the wallet: nothing else can have run around it. */
function direct(tx, call, wallet) {
  return !!tx && hex(tx.from) === hex(wallet) && hex(tx.to) === hex(call.to) && hex(tx.input ?? tx.data) === hex(call.data)
    && BigInt(tx.value || 0) === BigInt(call.value || 0);
}
/** The call is the transaction's own, or inside the batch the wallet sent (its calldata, whole, in the batch's). */
function carries(tx, call, wallet) {
  if (direct(tx, call, wallet)) return true;
  const data = hex(call.data);
  return !!tx && data.length >= 8 && hex(tx.input ?? tx.data).includes(data);
}

/**
 * How much of the planned fee the chain shows paid, and in which transaction: { usd, hash } or null. `sent` is every
 * transaction the wallet sent for this proposal ({ hash, tx, receipt }, all succeeded). What counts:
 *   - a token fee: the token's Transfer logs to the fee wallet;
 *   - a native fee (ETH, BNB): a Safe fee wallet's SafeReceived logs; or the call that pays it sent as the
 *     transaction's own call from the wallet (0x's swap or four.meme's sale, which pay it inside the call, or the plain
 *     transfer to the fee wallet after a four.meme buy), so it ran exactly as prepared.
 * A native fee inside a batch, to a fee wallet that isn't a Safe, leaves no trace in a receipt: it isn't counted.
 */
function feeProof(row, sent) {
  const fee = row.plan?.summary?.fee;
  if (!(fee?.usd > 0) || !fee.raw || !fee.recipient) return null; // nothing planned, or a plan without the fee's terms
  const planned = BigInt(fee.raw);
  if (planned <= 0n) return null;
  const to = hex(fee.recipient);
  const token = hex(fee.token || NATIVE);
  let seen = 0n, hash = null;
  const add = (amount, h) => { if (amount > 0n) { seen += amount; hash = hash || h; } };
  for (const s of sent) {
    for (const log of s.receipt.logs || []) {
      const t0 = String(log.topics?.[0] || '').toLowerCase();
      if (token !== hex(NATIVE) && hex(log.address) === token && t0 === TRANSFER && log.topics.length >= 3 && hex(addr(log.topics[2])) === to) add(BigInt(log.data && log.data !== '0x' ? log.data : 0), s.hash);
      if (token === hex(NATIVE) && hex(log.address) === to && t0 === SAFE_RECEIVED) add(BigInt(log.data && log.data !== '0x' ? log.data : 0), s.hash);
    }
  }
  if (seen === 0n && token === hex(NATIVE)) {
    for (const call of preparedCalls(row)) {
      const transfer = call.step === 'fee' && hex(call.to) === to;
      if (!transfer && !hex(call.data).includes(to)) continue; // the fee wallet is named in the calls that pay it
      const s = sent.find(x => direct(x.tx, call, row.wallet));
      if (s) add(transfer ? BigInt(call.value || 0) : planned, s.hash);
    }
  }
  if (seen === 0n) return null;
  const share = seen >= planned ? 1 : Number(seen * 10000n / planned) / 10000;
  return { usd: Math.round(fee.usd * share * 100) / 100, hash };
}

async function fail(row, error) {
  await db.query(`UPDATE trade_proposals SET status = 'failed', error = $2, finished_at = now() WHERE id = $1`, [row.id, error]);
}

/** An EVM trade: `sent` holds each of its transactions ({ hash, tx, receipt }), the confirming one first. */
async function settle(row, sent) {
  const wallet = row.wallet.toLowerCase();
  const [main] = sent;
  if (main.receipt.status !== '0x1') return fail(row, 'the transaction reverted onchain');
  const swap = preparedCalls(row).find(c => c.step === (row.calls?.confirm_step || 'swap'));
  if (!swap || !carries(main.tx, swap, wallet)) return fail(row, 'that transaction isn\'t the trade RektBull prepared for this proposal');
  const ok = sent.filter(s => s.receipt.status === '0x1');
  await record(row, moved(main.receipt, row.token, wallet, row.side === 'buy' ? 'in' : 'out'), feeProof(row, ok));
}

/** A Solana trade: the transaction's own token balances for the wallet and the mint (trade/solana.js). */
async function settleSolana(row, seen) {
  if (seen.failed) return fail(row, 'the transaction failed onchain');
  if (seen.signer !== row.wallet) return fail(row, 'that transaction wasn\'t signed by this wallet'); // the fee payer: the wallet's own trade
  const amount = row.side === 'buy' ? seen.amount : -seen.amount;
  // The fee: the SOL the fee wallet gained in this transaction (trade/solana.js moved), at most what was planned.
  const fee = row.plan?.summary?.fee;
  let proof = null;
  if (fee?.usd > 0 && fee.raw && fee.recipient && seen.received?.[fee.recipient] > 0n) {
    const planned = BigInt(fee.raw);
    const got = seen.received[fee.recipient];
    proof = { usd: Math.round(fee.usd * (got >= planned ? 1 : Number(got * 10000n / planned) / 10000) * 100) / 100, hash: row.tx_hash };
  }
  await record(row, amount > 0n ? amount : 0n, proof);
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
  const confirm = paid => db.tx(async c => {
    await adjust(c, { accountId: row.account_id, chain: row.chain, token: row.token, side: row.side, amount, costUsd: Number(row.amount_usd) });
    await c.query(`UPDATE trade_proposals SET status = 'confirmed', finished_at = now(), fee_tx_hash = $2, fee_paid_usd = $3 WHERE id = $1`, [row.id, paid?.hash || null, paid?.usd ?? 0]);
  });
  const unique = (err, index) => err.code === '23505' && String(err.constraint || err.message).includes(index);
  for (;;) {
    try {
      await confirm(fee);
      break;
    } catch (err) {
      if (unique(err, 'trade_proposals_confirmed_tx')) return fail(row, 'that transaction already confirmed another trade');
      if (!fee || !unique(err, 'trade_proposals_fee_tx')) throw err;
      fee = null; // its fee already counted for another trade
    }
  }
  logger.info('trade confirmed', { proposal: row.id, side: row.side, chain: row.chain, fee_paid_usd: fee?.usd ?? 0 });
  // RektBull Points: a rebate of the fee this trade was shown to pay (rewards/points.js). Never blocks the trade.
  if (fee?.usd > 0) await require('../rewards/points').safeCredit({ accountId: row.account_id, source: 'swap', ref: row.id, feeUsd: fee.usd });
}

/** Every transaction the wallet sent for an EVM proposal, the confirming one first: null while one isn't mined yet. */
async function sentFor(row) {
  const hashes = [row.tx_hash, ...Object.values(row.step_hashes || {}).filter(h => h !== row.tx_hash)];
  const out = [];
  for (const hash of [...new Set(hashes)]) {
    const receipt = await evmRpc(row.chain, 'eth_getTransactionReceipt', [hash]);
    if (!receipt) {
      // The trade's own transaction, or a step that may still land: wait. A step unseen after 10 minutes (a fee
      // transfer the user cancelled) is left out: the trade confirms without it.
      if (hash === row.tx_hash || Date.now() - new Date(row.submitted_at).getTime() < STEP_WAIT_MINUTES * 60 * 1000) return null;
      continue;
    }
    const tx = await evmRpc(row.chain, 'eth_getTransactionByHash', [hash]);
    // A step sent on its own comes from the wallet itself: a stranger's transaction that paid a fee isn't this trade's.
    if (hash !== row.tx_hash && hex(tx?.from) !== hex(row.wallet)) continue;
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

module.exports = { tick, settle, settleSolana, moved, feeProof, list, adjust };
