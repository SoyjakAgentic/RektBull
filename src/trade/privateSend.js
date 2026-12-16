/**
 * Private submission of the executors' fills (docs/PRIVATE_SEND.md): a signed
 * fill sent where bots watching the public mempool can't see it and trade
 * around it (a "sandwich", which pushes a fill down to the user's floor).
 *
 *   - BNB Chain: privacy RPCs that hand transactions to block builders
 *     without broadcasting them (MEME_PRIVATE_SEND; by default 48 Club's and
 *     BlockRazor's "full privacy" mode, both listed as free by BNB Chain's MEV
 *     guide). The same signed transaction goes to each; only one can land.
 *   - Solana: Jito's sendTransaction with bundleOnly=true (SOLANA_JITO_URL), a
 *     single-transaction bundle that runs whole or not at all, with a tip to a
 *     Jito tip account in the same transaction, paid by RektBull's executor.
 *   - Base: none by default. Its sequencer orders transactions and there is no
 *     public mempool to watch.
 *
 * Never a reason for an exit to wait: if every relay refuses, the order
 * services send the same transaction the usual way at once, and one that
 * hasn't landed within PRIVATE_SEND_GRACE_MS is sent the usual way too. It's
 * the same signed transaction (same hash, same nonce or blockhash), so it can
 * only land once. Every call is counted (usage.track).
 */
const axios = require('axios');
const env = require('../config/env');
const { track } = require('../providers/usage');
const { cached } = require('../lib/cache');
const logger = require('../config/logger');

let transport = async (url, body, timeout) => (await axios.post(url, body, { timeout })).data;
let get = async (url, timeout) => (await axios.get(url, { timeout })).data;

const host = url => { try { return new URL(url).hostname; } catch { return 'relay'; } };
const NAMES = { 'rpc.48.club': '48 Club', 'bsc.blockrazor.xyz': 'BlockRazor' };
/** A relay's name for users and logs ("48 Club"), from its URL. */
const relayName = url => NAMES[host(url)] || host(url);

/** The privacy relays for an EVM chain ([] when none). */
function relays(chain) {
  return [].concat(env.memePrivateSend?.[chain] || []).filter(u => /^https:\/\//.test(u));
}

const graceMs = () => env.privateSendGraceMs;

/**
 * A signed EVM transaction to every privacy relay for its chain, at once:
 * { accepted: [names], refused: [{ relay, error }], unsure }. A relay that answers
 * "already known" accepted it earlier; unsure means some relay didn't answer plainly (a timeout, a lost connection,
 * a 5xx), so it may hold the transaction.
 */
async function sendEvm(chain, raw) {
  const list = relays(chain);
  const results = await Promise.all(list.map(async url => {
    try {
      const data = await track(`private-send:${host(url)}`, () => transport(url, { jsonrpc: '2.0', id: 1, method: 'eth_sendRawTransaction', params: [raw] }, 5000));
      if (data?.error && !/already known|known transaction/i.test(data.error.message || '')) throw new Error(data.error.message || 'refused');
      return { ok: true, relay: relayName(url) };
    } catch (err) {
      // A plain refusal: a JSON-RPC error or an HTTP 4xx. A timeout, a lost connection or a 5xx may have reached the
      // relay all the same: unsure.
      const status = err.response?.status;
      const definite = status ? status < 500 : !err.code && !err.request;
      return { ok: false, relay: relayName(url), error: (status ? `HTTP ${status}` : err.message || String(err)).slice(0, 200), definite };
    }
  }));
  const accepted = results.filter(r => r.ok).map(r => r.relay);
  const refused = results.filter(r => !r.ok).map(({ relay, error }) => ({ relay, error }));
  if (refused.length) logger.warn('private send: a relay refused a fill', { chain, refused });
  // unsure: some relay didn't plainly refuse it, so it may hold the transaction.
  return { accepted, refused, unsure: results.some(r => !r.ok && !r.definite) };
}

/* ── Jito (Solana) ── */

const jitoUrl = () => (env.solanaJitoUrl || '').replace(/\/+$/, '');
const JITO_MIN_TIP = 1000; // lamports: Jito's minimum for a bundle
let lastJitoSend = 0;

/** Jito's tip accounts (8), from the block engine, kept a day. Never in a lookup table (Jito's rule). */
async function tipAccounts() {
  return cached('jito:tip_accounts', 86_400, async () => {
    const data = await track('jito', () => transport(`${jitoUrl()}/api/v1/getTipAccounts`, { jsonrpc: '2.0', id: 1, method: 'getTipAccounts', params: [] }, 5000));
    const list = [].concat(data?.result || []).filter(a => typeof a === 'string' && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(a));
    if (!list.length) throw new Error('Jito gave no tip accounts');
    return list;
  });
}

/**
 * The tip for a fill, in lamports: what bundles that landed lately paid (Jito's tip floor, kept a minute), the 75th
 * percentile for an exit that must land (a stop-loss, a Meme Watch exit), else the 50th; at least Jito's minimum,
 * at most SOLANA_JITO_TIP_MAX_LAMPORTS.
 */
async function tipLamports(urgent) {
  const max = Math.max(JITO_MIN_TIP, env.solanaJitoTipMaxLamports);
  let floor = null;
  try {
    floor = await cached('jito:tip_floor', 60, async () => {
      const data = await track('jito', () => get('https://bundles.jito.wtf/api/v1/bundles/tip_floor', 5000));
      const row = [].concat(data || [])[0] || {};
      return { p50: Number(row.landed_tips_50th_percentile), p75: Number(row.landed_tips_75th_percentile) };
    });
  } catch (err) {
    logger.warn('private send: Jito\'s tip floor not read', { error: err.message });
  }
  const sol = urgent ? floor?.p75 : floor?.p50;
  // Jito gives these in SOL (e.g. 0.00001); anything unreadable is the minimum.
  const lamports = Number.isFinite(sol) && sol > 0 ? Math.ceil(sol * 1e9) : JITO_MIN_TIP;
  return Math.min(max, Math.max(JITO_MIN_TIP, lamports));
}

/** Whether Solana fills go through Jito. */
const jitoOn = () => !!jitoUrl();

/**
 * A signed Solana transaction (base64, with its tip in it) to Jito as a single-transaction bundle: { ok, error }.
 * Jito allows one request a second from an address, so sends are spaced.
 */
async function sendJito(wire) {
  const wait = lastJitoSend + 1100 - Date.now();
  if (wait > 0) await new Promise(r => setTimeout(r, wait));
  lastJitoSend = Date.now();
  try {
    const data = await track('jito', () => transport(`${jitoUrl()}/api/v1/transactions?bundleOnly=true`, { jsonrpc: '2.0', id: 1, method: 'sendTransaction', params: [wire, { encoding: 'base64' }] }, 5000));
    if (data?.error) throw new Error(data.error.message || 'refused');
    return { ok: true };
  } catch (err) {
    const error = (err.response?.status ? `HTTP ${err.response.status}` : err.message || String(err)).slice(0, 200);
    logger.warn('private send: Jito refused a fill', { error });
    return { ok: false, error };
  }
}

/**
 * Whether a send failed only because the chain's RPC couldn't be reached (no reply, a timeout, a server error), not
 * because the node refused the transaction. Such a failure says nothing about the transaction (a privately sent one may
 * have landed), so it's tried again, never failed. A reply from the node (a JSON-RPC error) is a refusal.
 */
const UNREACHABLE_CODES = new Set(['NETWORK_ERROR', 'TIMEOUT', 'SERVER_ERROR', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNABORTED']);
const UNREACHABLE = /ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|fetch failed/i;
function unreachable(err) {
  if (!err) return false;
  if (err.error?.code !== undefined || err.info?.error?.code !== undefined) return false; // the node replied
  if (UNREACHABLE_CODES.has(err.code) || UNREACHABLE_CODES.has(err.cause?.code)) return true;
  return [err.shortMessage, err.message, err.cause?.message].some(m => typeof m === 'string' && UNREACHABLE.test(m));
}

/**
 * A no-op in a signed trade's place: a 0-value transfer from the executor to itself, at the trade's nonce, with a fee
 * at least 30% higher (and at least the chain's own now), so only one of the two can land. Used where the trade mustn't
 * be sent again but a relay may still hold it: the nonce is used either way, so the executor's later transactions (its
 * exits) aren't held behind it. It moves nothing. Signed (and its signature logged) here; the caller records it, then
 * broadcasts it. Returns { raw, hash }.
 */
/**
 * Whether a recorded trade's signed transaction is the account's own (an executor counts only its own trades' nonces:
 * one a previous executor signed, still followed after a change of key, holds that account's nonce, not this one's).
 * A trade whose transaction is missing or can't be read counts as its own: the safe side is a nonce skipped, not reused.
 */
function signedBy(rawTx, address) {
  if (!rawTx || !address) return true;
  try { return require('ethers').ethers.Transaction.from(rawTx).from.toLowerCase() === String(address).toLowerCase(); } catch { return true; }
}

/** The account that signed a recorded transaction, lowercased, or null if it can't be read. */
function signerOf(rawTx) {
  try { return require('ethers').ethers.Transaction.from(rawTx).from.toLowerCase(); } catch { return null; }
}

async function noOpFor(rawTx, exec, p, label) {
  const { ethers } = require('ethers');
  // Either of these is final (err.noNoOp): there can never be a no-op for this trade. Anything after (the fee read is
  // caught; the signature log, the signer) may work at the next try.
  const never = m => Object.assign(new Error(m), { noNoOp: true });
  let orig;
  try { orig = ethers.Transaction.from(rawTx); } catch (err) { throw never(`the trade's signed transaction can't be read: ${err.message}`); }
  // Only the account that signed the trade can use its nonce: never another (a changed executor) in its place.
  if (!orig.from || orig.from.toLowerCase() !== String(exec.address).toLowerCase()) throw never(`the trade was signed by ${orig.from}, not the executor now (${exec.address})`);
  const fee = await p.getFeeData().catch(() => ({}));
  const up = (was, now) => { const x = (BigInt(was ?? 0n) * 13n) / 10n + 1n; return now != null && BigInt(now) > x ? BigInt(now) : x; };
  const t = { to: exec.address, value: 0n, data: '0x', nonce: orig.nonce, chainId: orig.chainId, gasLimit: 21_000n };
  if (orig.type === 2) {
    Object.assign(t, { type: 2, maxPriorityFeePerGas: up(orig.maxPriorityFeePerGas, fee.maxPriorityFeePerGas), maxFeePerGas: up(orig.maxFeePerGas, fee.maxFeePerGas) });
    if (t.maxFeePerGas < t.maxPriorityFeePerGas) t.maxFeePerGas = t.maxPriorityFeePerGas;
  } else Object.assign(t, { type: 0, gasPrice: up(orig.gasPrice, fee.gasPrice) });
  await require('./signers').logSignature(exec.address, ethers.Transaction.from(t).unsignedHash, label);
  const raw = await exec.signer.signTransaction(t);
  return { raw, hash: ethers.keccak256(raw) };
}

module.exports = {
  relays, relayName, sendEvm, graceMs, jitoOn, tipAccounts, tipLamports, sendJito, JITO_MIN_TIP, unreachable, noOpFor, signedBy, signerOf,
  _setTransport: (post, getter) => { transport = post; if (getter) get = getter; lastJitoSend = 0; },
};
