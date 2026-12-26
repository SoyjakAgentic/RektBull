/**
 * RektBull's fees on cross-chain swaps, for the admin panel (docs/CROSSCHAIN.md, "The fee"):
 *   - what each provider earned (swaps that succeeded) and what's still on its way;
 *   - Relay: the fee balance waiting at Relay, and its claim. Relay pays a claim only on a signature from the
 *     fee wallet itself (EIP-191, Relay's own message), so the panel starts the claim and the owner signs it
 *     with that wallet (their hardware wallet); the server checks who signed before passing it to Relay. The
 *     payout always goes to the fee wallet: nobody can name another recipient, here or in the request.
 *   - LI.FI pays its fee onchain at execution (FeeForwarder): nothing to claim. Fees from before LI.FI's
 *     FeeForwarder sit in its FeeCollector; their balance is shown, and LI.FI's portal withdraws them.
 */
const { ethers } = require('ethers');
const db = require('../config/db');
const env = require('../config/env');
const relay = require('../providers/relay');
const lifi = require('../providers/lifi');
const { TradeBlocked } = require('./zeroex');

const feeWallet = () => {
  if (!/^0x[0-9a-f]{40}$/.test(env.swapFeeWalletEvm)) throw new TradeBlocked('SWAP_FEE_WALLET_EVM isn\'t set, so there\'s no fee wallet.');
  return env.swapFeeWalletEvm;
};

async function summary() {
  const { rows } = await db.query(
    `SELECT provider, status, count(*)::int AS swaps, COALESCE(sum(fee_usd), 0)::float AS fee_usd, COALESCE(sum(amount_in_usd), 0)::float AS volume_usd
       FROM crosschain_swaps WHERE status IN ('submitted', 'success', 'refunded', 'failed') GROUP BY provider, status`,
  );
  const by = {};
  for (const r of rows) (by[r.provider] ||= {})[r.status] = { swaps: r.swaps, fee_usd: r.fee_usd, volume_usd: r.volume_usd };
  const out = { fee_bps: env.crosschainFeeBps, fee_wallet: env.swapFeeWalletEvm || null, providers: by };
  if (env.swapFeeWalletEvm && relay.configured()) {
    out.relay_balance = await relay.feeBalances(env.swapFeeWalletEvm).then(b => {
      const list = Array.isArray(b?.balances) ? b.balances : b?.currency ? [b] : [];
      return {
        balances: list.map(x => ({ chain_id: Number(x.currency?.chainId), currency: x.currency?.address, symbol: x.currency?.symbol, amount: x.amountFormatted ?? x.amount, usd: x.amountUsd ?? null })),
        total_usd: b?.totalBalanceUsd ?? null, available_usd: b?.availableBalanceUsd ?? null, source: 'Relay GET /app-fees/{wallet}/balances',
      };
    }).catch(err => ({ error: `couldn't read Relay's balance (${err.response?.data?.message || err.message})` }));
  } else out.relay_balance = { error: relay.configured() ? 'SWAP_FEE_WALLET_EVM isn\'t set' : 'RELAY_API_KEY isn\'t set' };
  out.lifi_legacy = await lifi.integrator(env.lifiIntegrator).then(r => ({
    balances: (r?.feeBalances || []).flatMap(c => (c.tokenBalances || []).map(t => ({ chain_id: c.chainId, symbol: t.token?.symbol, amount: t.amount, usd: t.amountUsd ?? null }))),
    note: 'LI.FI pays new fees onchain as each swap runs. These are older fees in its FeeCollector: withdraw them on LI.FI\'s portal (portal.li.fi).',
    source: 'LI.FI GET /v1/integrators/{id}',
  })).catch(err => ({ error: `couldn't read LI.FI's integrator balance (${err.response?.data?.message || err.message})` }));
  return out;
}

/** Starts a claim of Relay's fee balance for one currency on one chain: Relay's message for the fee wallet to sign. */
async function claimStart(adminWallet, { chain_id: chainId, currency }) {
  const wallet = feeWallet();
  if (!relay.configured()) throw new TradeBlocked('RELAY_API_KEY isn\'t set.');
  if (!Number.isInteger(Number(chainId)) || !/^0x[0-9a-fA-F]{40}$|^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(String(currency || ''))) {
    throw Object.assign(new Error('chain_id and currency (the token\'s address, from the balance) are needed'), { status: 400 });
  }
  const r = await relay.claim(wallet, { chainId: Number(chainId), currency, recipient: wallet });
  const item = (r?.steps || [])[0]?.items?.[0];
  const sign = item?.data?.sign;
  const post = item?.data?.post;
  // Only a 32-byte hash, signed as raw bytes: all the admin page's signing guard lets the fee wallet sign (audit GD-15).
  if (!sign || sign.signatureKind !== 'eip191' || typeof sign.message !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(sign.message)) throw new TradeBlocked('Relay\'s claim asked for a signature RektBull doesn\'t know: not starting it.');
  if (post?.endpoint !== '/execute/permits') throw new TradeBlocked(`Relay's claim posts to ${post?.endpoint}, not /execute/permits: not starting it.`);
  const requestId = String(post.body?.requestId || sign.message);
  await db.query(
    `INSERT INTO relay_fee_claims (request_id, chain_id, currency, recipient, message, post_body, started_by) VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (request_id) DO UPDATE SET chain_id = EXCLUDED.chain_id, currency = EXCLUDED.currency, recipient = EXCLUDED.recipient, message = EXCLUDED.message,
       post_body = EXCLUDED.post_body, started_by = EXCLUDED.started_by, status = 'started', detail = NULL, created_at = now(), sent_at = NULL`,
    [requestId, Number(chainId), currency, wallet, sign.message, JSON.stringify(post.body || {}), adminWallet],
  );
  // A 32-byte hash is signed as raw bytes, as Relay's own SDK does (utils/viemWallet.js, relay-sdk 9.0.1).
  return { request_id: requestId, message: sign.message, sign_raw: /^0x[0-9a-fA-F]{64}$/.test(sign.message), fee_wallet: wallet, recipient: wallet };
}

/** The fee wallet's signature: checked (it must be the fee wallet's), then sent to Relay. */
async function claimFinish({ request_id: requestId, signature }) {
  const { rows: [c] } = await db.query('SELECT * FROM relay_fee_claims WHERE request_id = $1', [String(requestId || '')]);
  if (!c) throw Object.assign(new Error('claim not found: start it again'), { status: 404 });
  if (c.status === 'sent') throw Object.assign(new Error('this claim was already sent'), { status: 409 });
  if (Date.now() - new Date(c.created_at).getTime() > 15 * 60 * 1000) throw Object.assign(new Error('this claim is over 15 minutes old: start it again'), { status: 409 });
  let signer;
  try { signer = ethers.verifyMessage(/^0x[0-9a-fA-F]{64}$/.test(c.message) ? ethers.getBytes(c.message) : c.message, String(signature || '')).toLowerCase(); } catch { signer = null; }
  if (signer !== c.recipient) throw new TradeBlocked(`That was signed by ${signer || 'no valid key'}, not the fee wallet ${c.recipient}. Connect the fee wallet and sign again.`);
  try {
    const r = await relay.postSigned('/execute/permits', c.post_body, signature);
    await db.query(`UPDATE relay_fee_claims SET status = 'sent', sent_at = now(), detail = $2 WHERE request_id = $1`, [c.request_id, JSON.stringify(r || {}).slice(0, 500)]);
    return { sent: true, to: c.recipient, detail: 'Relay pays the claim to the fee wallet, less the claim\'s network fee. Its balance updates once it lands.' };
  } catch (err) {
    await db.query(`UPDATE relay_fee_claims SET status = 'failed', detail = $2 WHERE request_id = $1`, [c.request_id, String(err.response?.data?.message || err.message).slice(0, 500)]);
    throw new TradeBlocked(`Relay refused the claim: ${err.response?.data?.message || err.message}`);
  }
}

module.exports = { summary, claimStart, claimFinish };
