/**
 * Proof that a wallet itself made a call RektBull prepared, and what that call paid (referral audit re-review, RR-A1,
 * A2, A3, A4). Used to count a fee only when it was paid inside the user's own call, never on the plan's word, never
 * from someone else's call in the same transaction, never from calldata that was carried but not run.
 *
 *   - An ordinary wallet: the transaction is the prepared call itself (`direct`): from the wallet, to the call's
 *     contract, with exactly its calldata and value. Everything in its receipt happened inside that call.
 *   - A smart wallet (a batch, ERC-4337, Safe, EIP-7702): the transaction is traced (`debug_traceTransaction`, Geth's
 *     callTracer with logs) and the call is the frame where the wallet calls the contract with exactly that calldata
 *     and value, and neither it nor anything above it reverted. Only what happened inside that frame counts. An RPC
 *     without tracing gives no proof: the fee isn't counted (the trade can still be confirmed).
 */
const { ethers } = require('ethers');
const rpc = require('../providers/rpc');
const logger = require('../config/logger');

const TRANSFER = ethers.id('Transfer(address,address,uint256)');
const NATIVE = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
const hex = v => String(v ?? '').toLowerCase().replace(/^0x/, '');
const big = v => { try { return BigInt(v ?? 0); } catch { return 0n; } };
const topicAddr = t => hex(String(t || '').slice(-40));

/** The call, sent as the transaction's own call by the wallet. */
function direct(tx, call, wallet) {
  return !!tx && !!call && hex(tx.from) === hex(wallet) && hex(tx.to) === hex(call.to)
    && hex(tx.input ?? tx.data) === hex(call.data) && big(tx.value) === big(call.value);
}

/** The transaction's call tree (callTracer, with logs), or null when the RPC can't trace it. */
async function trace(chain, hash) {
  try {
    // Every endpoint in turn: tracing is served by some nodes (a paid plan's) and refused by others.
    const t = await rpc.evmRpc(chain, 'debug_traceTransaction', [hash, { tracer: 'callTracer', tracerConfig: { withLog: true } }], { timeout: 15000, anyEndpoint: true });
    return t && typeof t === 'object' && t.from ? t : null;
  } catch (err) {
    logger.info('a transaction couldn\'t be traced: its fee is counted only from a direct call', { chain, hash, error: err.message });
    return null;
  }
}

/** Every frame that ran to the end, with nothing above it reverted (a reverted frame's effects are undone). */
function* completed(frame) {
  if (!frame || frame.error || frame.revertReason) return;
  yield frame;
  for (const sub of frame.calls || []) yield* completed(sub);
}

/** The frame where `wallet` itself calls `call.to` with exactly `call.data` and `call.value`, or null. */
function findCall(root, call, wallet) {
  for (const f of completed(root)) {
    const type = String(f.type || 'CALL').toUpperCase();
    if (type !== 'CALL') continue; // a DELEGATECALL or STATICCALL runs someone else's code as the caller, or moves nothing
    if (hex(f.from) === hex(wallet) && hex(f.to) === hex(call.to) && hex(f.input) === hex(call.data) && big(f.value) === big(call.value)) return f;
  }
  return null;
}

/**
 * What a frame (and everything inside it that completed) paid `recipient`: a token's Transfer logs, or for the native
 * coin, calls carrying value to it.
 */
function paidIn(frame, { token, recipient }) {
  const to = hex(recipient);
  const native = hex(token || NATIVE) === hex(NATIVE);
  let total = 0n;
  for (const f of completed(frame)) {
    if (native) {
      if (String(f.type || 'CALL').toUpperCase() === 'CALL' && hex(f.to) === to) total += big(f.value);
    } else {
      for (const log of f.logs || []) {
        if (hex(log.address) === hex(token) && String(log.topics?.[0] || '').toLowerCase() === TRANSFER && (log.topics || []).length >= 3 && topicAddr(log.topics[2]) === to) total += big(log.data && log.data !== '0x' ? log.data : 0);
      }
    }
  }
  return total;
}

/** What a receipt's logs paid `recipient` in `token` (for a direct call, whose receipt is all that call's). */
function paidInReceipt(receipt, { token, recipient }) {
  let total = 0n;
  for (const log of receipt?.logs || []) {
    if (hex(log.address) === hex(token) && String(log.topics?.[0] || '').toLowerCase() === TRANSFER && (log.topics || []).length >= 3 && topicAddr(log.topics[2]) === hex(recipient)) total += big(log.data && log.data !== '0x' ? log.data : 0);
  }
  return total;
}

module.exports = { direct, trace, findCall, paidIn, paidInReceipt, completed, NATIVE, hex };
