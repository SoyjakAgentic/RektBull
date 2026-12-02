/**
 * Proof that a wallet itself made a call RektBull prepared, and what that call paid (referral audit re-review, RR-A1,
 * A2, A3, A4). Used to count a fee only when it was paid inside the user's own call, never on the plan's word, never
 * from someone else's call in the same transaction, never from calldata that was carried but not run.
 *
 *   - An ordinary wallet: the transaction is the prepared call itself (`direct`): from the wallet, to the call's
 *     contract, with exactly its calldata and value. Everything in its receipt happened inside that call.
 *   - A smart wallet (a batch, ERC-4337, Safe, EIP-7702): the transaction is traced (`debug_traceTransaction`, Geth's
 *     callTracer with logs) and the call is the frame where the wallet calls the contract with exactly that calldata
 *     and value, and neither it nor anything above it reverted. An RPC without tracing gives no proof.
 *   - What a call paid is measured only from the trace, inside its own frame, never from the whole receipt: code it
 *     calls can run other people's calls (a refund or a token's hook running someone's signed Safe transaction), so
 *     anything that calls back into the wallet, and everything under it, is left out (second re-review, RR2-A1). Each
 *     payment has a key (`log:<frame path>:<n>`, `call:<frame path>`) so it is counted once, whoever claims it.
 *   - A trace that fails for a reason that may pass (a timeout, a rate limit, a node that hasn't seen the transaction
 *     yet) throws TraceRetry, so the caller asks again later; only when every endpoint refuses the method is there no
 *     trace (RR2-A2).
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

class TraceRetry extends Error {}
// A node that doesn't serve the method at all: no trace from it, ever.
const REFUSES_METHOD = /method|not supported|unsupported|does not exist|not available|not allowed|forbidden|disabled|unauthori[sz]ed|whitelist/i;

/**
 * The transaction's call tree (callTracer, with logs); null when no endpoint serves tracing; throws TraceRetry when it
 * couldn't be read just now (asked again later).
 */
async function trace(chain, hash) {
  // Only the environment's own endpoints (a paid plan's): public endpoints don't serve tracing.
  const urls = require('../providers/chains').ownRpcUrls(chain);
  if (!urls.length) return null;
  let t;
  try {
    // Every endpoint in turn: tracing is served by some nodes and refused by others.
    t = await rpc.evmRpc(chain, 'debug_traceTransaction', [hash, { tracer: 'callTracer', tracerConfig: { withLog: true } }], { timeout: 15000, anyEndpoint: true, urls });
  } catch (err) {
    if (!err.transient && REFUSES_METHOD.test(err.message)) {
      logger.info('no RPC endpoint traces transactions: no fee can be proven from one', { chain, hash, error: err.message });
      return null;
    }
    throw Object.assign(new TraceRetry(`the transaction couldn't be traced just now (${err.message})`), { cause: err });
  }
  if (!t || typeof t !== 'object' || !t.from) throw new TraceRetry('the node returned no trace for it yet');
  return t;
}

/** Every frame that ran to the end, with nothing above it reverted (a reverted frame's effects are undone), and its path. */
function* completed(frame, path = 'r') {
  if (!frame || frame.error || frame.revertReason) return;
  yield { frame, path };
  for (const [i, sub] of (frame.calls || []).entries()) yield* completed(sub, `${path}.${i}`);
}

/** Where `wallet` itself calls `call.to` with exactly `call.data` and `call.value`: { frame, path }, or null. */
function findCall(root, call, wallet) {
  for (const { frame: f, path } of completed(root)) {
    const type = String(f.type || 'CALL').toUpperCase();
    if (type !== 'CALL') continue; // a DELEGATECALL or STATICCALL runs someone else's code as the caller, or moves nothing
    if (hex(f.from) === hex(wallet) && hex(f.to) === hex(call.to) && hex(f.input) === hex(call.data) && big(f.value) === big(call.value)) return { frame: f, path };
  }
  return null;
}

/**
 * The payments to `recipient` inside the wallet's own call (`found` from findCall): [{ key, amount }]. A token's
 * Transfer logs to it, or for the native coin, calls carrying value to it (the call itself included: a fee transfer).
 * Anything that calls back into the wallet (a refund, a callback) is left out with everything under it: the wallet's
 * own code could run someone else's paying call there (RR2-A1).
 */
function payments({ frame, path }, { token, recipient }, wallet) {
  const to = hex(recipient);
  const native = hex(token || NATIVE) === hex(NATIVE);
  const out = [];
  const walk = (f, p, top) => {
    if (!f || f.error || f.revertReason) return;
    if (!top && hex(f.to) === hex(wallet)) return;
    if (native) {
      if (String(f.type || 'CALL').toUpperCase() === 'CALL' && hex(f.to) === to && big(f.value) > 0n) out.push({ key: `call:${p}`, amount: big(f.value) });
    } else {
      for (const [i, log] of (f.logs || []).entries()) {
        if (hex(log.address) === hex(token) && String(log.topics?.[0] || '').toLowerCase() === TRANSFER && (log.topics || []).length >= 3 && topicAddr(log.topics[2]) === to) {
          out.push({ key: `log:${p}:${i}`, amount: big(log.data && log.data !== '0x' ? log.data : 0) });
        }
      }
    }
    for (const [i, sub] of (f.calls || []).entries()) walk(sub, `${p}.${i}`, false);
  };
  walk(frame, path, true);
  return out.filter(x => x.amount > 0n);
}

module.exports = { direct, trace, findCall, payments, completed, TraceRetry, NATIVE, hex };
