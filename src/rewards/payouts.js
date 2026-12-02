/**
 * Referral cash payouts (docs/REFERRALS.md, "Withdrawals"). Approved by the owner on 1 December 2026: RektBull's
 * payout wallets are KMS keys used only by the trade service (SERVICE_ROLE=trade), holding only a float the owner
 * tops up from the fee wallet. The most that can ever be lost is that float.
 *
 * A payout is sent only:
 *   - for a withdrawal the receiving wallet signed itself (rewards/referrals.js), to that wallet, which is the
 *     account's own linked wallet and has been for REFERRAL_NEW_WALLET_HOURS;
 *   - when the account's withdrawals, this one included, are within what it has earned and its hold has passed
 *     (checked again here, not only when it was asked for);
 *   - within REFERRAL_PAYOUT_DAILY_USD across everyone in any 24 hours (a payout over it waits);
 *   - while the admin panel's "Referral payouts" switch is on.
 * A transaction is signed and recorded before it's broadcast, and only that same transaction is ever broadcast
 * again: a withdrawal is never paid twice. One that didn't happen onchain is marked failed, and its amount counts
 * as available again.
 *
 * Assets: SOL on Solana, USDT on BNB Chain, USDC on Base, USDT on Ethereum. The stablecoins are paid 1:1 in
 * dollars; SOL at its price when it's sent.
 */
const crypto = require('crypto');
const { ethers } = require('ethers');
const db = require('../config/db');
const env = require('../config/env');
const logger = require('../config/logger');
const rpc = require('../providers/rpc');
const { encode: b58encode, decode: b58decode } = require('../lib/base58');

const ASSETS = {
  sol: { label: 'SOL on Solana', kind: 'solana', symbol: 'SOL', decimals: 9, priceId: 'coingecko:solana', explorer: s => `https://solscan.io/tx/${s}` },
  usdt_bsc: { label: 'USDT on BNB Chain', kind: 'evm', chain: 'bsc', chainId: 56, symbol: 'USDT', token: '0x55d398326f99059ff775485246999027b3197955', decimals: 18, explorer: h => `https://bscscan.com/tx/${h}` },
  usdc_base: { label: 'USDC on Base', kind: 'evm', chain: 'base', chainId: 8453, symbol: 'USDC', token: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', decimals: 6, explorer: h => `https://basescan.org/tx/${h}` },
  usdt_ethereum: { label: 'USDT on Ethereum', kind: 'evm', chain: 'ethereum', chainId: 1, symbol: 'USDT', token: '0xdac17f958d2ee523a2206206a8ac4cdbad831ec7', decimals: 6, explorer: h => `https://etherscan.io/tx/${h}` },
};
const minFor = asset => (asset === 'usdt_ethereum' ? env.referralWithdrawMinUsdEthereum : env.referralWithdrawMinUsd);
const ERC20 = new ethers.Interface(['function transfer(address,uint256) returns (bool)', 'function balanceOf(address) view returns (uint256)']);
const SYSTEM_PROGRAM = '11111111111111111111111111111111';
const LOCK_ID = 727020; // one payout sender at a time
const SOLANA_FEE_LAMPORTS = 5000n;

class PayoutRefused extends Error {}

/* ── The payout wallets ───────────────────────────────────────────────── */

let signers = { evm: null, solana: null };
/** Tests only: { evm: an ethers signer, solana: { address, sign(bytes) } }. */
const setSigners = s => { signers = { ...signers, ...s }; };

/** Whether an asset can be paid now: its KMS key and expected address are set. */
function configured(asset) {
  const a = ASSETS[asset];
  if (!a) return false;
  return a.kind === 'solana'
    ? !!(signers.solana || (env.kmsSolanaPayoutKeyVersion && env.payoutWalletSolana))
    : !!(signers.evm || (env.kmsPayoutKeyVersion && /^0x[0-9a-f]{40}$/.test(env.payoutWalletEvm)));
}

function evmProvider(chain) {
  const { rpcUrls } = require('../providers/chains');
  return new ethers.JsonRpcProvider(rpcUrls(chain)[0], ASSETS[Object.keys(ASSETS).find(k => ASSETS[k].chain === chain)].chainId, { staticNetwork: true, cacheTimeout: -1 });
}

/** The EVM payout signer, checked against PAYOUT_WALLET_EVM. */
async function evmSigner(chain) {
  let s = signers.evm;
  if (!s) {
    if (!env.kmsPayoutKeyVersion) throw new PayoutRefused('KMS_PAYOUT_KEY_VERSION isn\'t set');
    const { KmsSigner } = require('../trade/kmsSigner');
    s = new KmsSigner({ keyVersion: env.kmsPayoutKeyVersion }, evmProvider(chain));
  } else if (s.connect && !s.provider) s = s.connect(evmProvider(chain));
  const address = (await s.getAddress()).toLowerCase();
  if (!signers.evm && address !== env.payoutWalletEvm) throw new PayoutRefused(`the payout key is ${address}, but PAYOUT_WALLET_EVM says ${env.payoutWalletEvm}`);
  return s;
}

let solanaCached = null;
/** The Solana payout signer, checked against PAYOUT_WALLET_SOLANA. */
async function solanaSigner() {
  if (signers.solana) return signers.solana;
  if (!solanaCached) {
    if (!env.kmsSolanaPayoutKeyVersion) throw new PayoutRefused('KMS_SOLANA_PAYOUT_KEY_VERSION isn\'t set');
    const s = await require('../trade/solanaExecutor').fromKms(env.kmsSolanaPayoutKeyVersion);
    if (s.address !== env.payoutWalletSolana) throw new PayoutRefused(`the Solana payout key is ${s.address}, but PAYOUT_WALLET_SOLANA says ${env.payoutWalletSolana}`);
    solanaCached = s;
  }
  return solanaCached;
}

/** Logs a signature before it's made, so each one in KMS's audit log can be matched to a payout. */
async function logSignature(signer, digest, purpose) {
  await db.query('INSERT INTO key_signatures (signer, digest, purpose) VALUES ($1, $2, $3)', [String(signer).toLowerCase(), digest, purpose]);
}

/* ── Solana: a plain SOL transfer (legacy message, System Program transfer) ── */

/** The message bytes of a transfer of `lamports` from `from` to `to`, with `blockhash`. */
function solTransferMessage(from, to, lamports, blockhash) {
  if (from === to) throw new PayoutRefused('the payout wallet can\'t pay itself');
  const data = Buffer.alloc(12);
  data.writeUInt32LE(2, 0); // SystemInstruction::Transfer
  data.writeBigUInt64LE(BigInt(lamports), 4);
  return Buffer.concat([
    Buffer.from([1, 0, 1]), // one signer (the payer, writable); one read-only unsigned account (the System Program)
    Buffer.from([3]), Buffer.from(b58decode(from)), Buffer.from(b58decode(to)), Buffer.from(b58decode(SYSTEM_PROGRAM)),
    Buffer.from(b58decode(blockhash)),
    Buffer.from([1, 2, 2, 0, 1, data.length]), data, // one instruction: program 2, accounts [0, 1], 12 bytes of data
  ]);
}

/* ── Balances (the admin panel's float view) ─────────────────────────── */

async function walletOf(asset) {
  const a = ASSETS[asset];
  if (a.kind === 'solana') return signers.solana?.address || env.payoutWalletSolana || null;
  if (signers.evm) return (await signers.evm.getAddress()).toLowerCase();
  return env.payoutWalletEvm || null;
}

/** { asset, wallet, balance (the asset), gas (the native coin) } for each asset, or why it couldn't be read. */
async function floats() {
  return Promise.all(Object.entries(ASSETS).map(async ([asset, a]) => {
    const wallet = await walletOf(asset);
    if (!wallet) return { asset, label: a.label, configured: false };
    try {
      if (a.kind === 'solana') {
        const lamports = BigInt((await rpc.solanaRpc('getBalance', [wallet, { commitment: 'confirmed' }]))?.value || 0);
        return { asset, label: a.label, configured: configured(asset), wallet, balance: ethers.formatUnits(lamports, 9), gas: null };
      }
      const [bal, gas] = await Promise.all([
        rpc.evmRpc(a.chain, 'eth_call', [{ to: a.token, data: ERC20.encodeFunctionData('balanceOf', [wallet]) }, 'latest']),
        rpc.evmRpc(a.chain, 'eth_getBalance', [wallet, 'latest']),
      ]);
      return { asset, label: a.label, configured: configured(asset), wallet, balance: ethers.formatUnits(BigInt(bal), a.decimals), gas: ethers.formatEther(BigInt(gas)) };
    } catch (err) {
      return { asset, label: a.label, configured: configured(asset), wallet, error: err.message };
    }
  }));
}

/* ── Sending ──────────────────────────────────────────────────────────── */

/** An alert to the owners (ADMIN_WALLETS' accounts), at most once a day per kind: an email, Telegram or push, as set. */
async function alertOwners(kind, title, text) {
  const day = new Date().toISOString().slice(0, 10);
  const { rows } = await db.query('SELECT id, wallet FROM accounts WHERE wallet = ANY($1::text[])', [env.adminWallets]);
  const raised = [];
  for (const a of rows) {
    const { rows: ins } = await db.query(
      `INSERT INTO monitor_alerts (account_id, wallet, kind, severity, title, detail, dedupe_key)
       VALUES ($1, $2, 'referral_payouts', 'high', $3, $4, $5) ON CONFLICT (account_id, dedupe_key) DO NOTHING RETURNING id`,
      [a.id, a.wallet, title, JSON.stringify({ reasons: [{ text, source: 'RektBull referral payouts' }] }), `${kind}:${day}`],
    );
    if (ins.length) raised.push(ins[0].id);
  }
  if (raised.length) await require('../alerts/dispatch').enqueue(raised);
  return raised.length;
}

/** Leaves a queued withdrawal waiting, saying why; with retryMinutes, it isn't tried again before then (referral audit, F6). */
const note = (id, detail, retryMinutes = 0) => db.query(
  `UPDATE referral_withdrawals SET status_detail = $2, next_try_at = CASE WHEN $3::int > 0 THEN now() + make_interval(mins => $3::int) ELSE NULL END WHERE id = $1`,
  [id, detail, retryMinutes],
);
const RETRY_MINUTES = 5;
// A payout is never failed because it can't be found: a lagging or pruned RPC node could make a paid transfer look
// unpaid, and it would be paid twice (F4, re-review RR-B5). One still unconfirmed after this long is "stuck": the owners
// are alerted, and the owner marks it "never landed" from the admin panel after checking an explorer (`neverLanded`).
const STUCK_MINUTES = 30;
const EXPIRY_MARGIN = 150; // Solana: blocks past a payout's last valid height before it's no longer broadcast

/** Fails a withdrawal that never happened onchain: its amount counts as available again. */
const fail = (id, detail) => db.query(`UPDATE referral_withdrawals SET status = 'failed', status_detail = $2, finished_at = now() WHERE id = $1 AND status IN ('queued', 'sending')`, [id, detail]);

/** The account's withdrawals still within what it has earned and its hold has passed (this one included)? */
async function withinEarned(w) {
  const { rows: [r] } = await db.query(
    `SELECT (SELECT COALESCE(SUM(amount_usd), 0) FROM referral_cash WHERE account_id = $1 AND available_at <= now()) AS earned,
            (SELECT COALESCE(SUM(amount_usd), 0) FROM referral_withdrawals WHERE account_id = $1 AND status IN ('review', 'queued', 'sending', 'sent')) AS out`,
    [w.account_id],
  );
  return Number(r.out) <= Number(r.earned) + 1e-6;
}

/** Sends one queued withdrawal, or leaves it queued saying why. */
async function send(w) {
  const a = ASSETS[w.asset];
  if (!configured(w.asset)) return note(w.id, `waiting: ${a.label} payouts aren't set up yet`, RETRY_MINUTES);
  // A frozen account's withdrawals wait for the owner, even one queued before the freeze (referral audit, F8).
  const { rows: [code] } = await db.query('SELECT frozen_at FROM referral_codes WHERE account_id = $1', [w.account_id]);
  if (code?.frozen_at) {
    await db.query(`UPDATE referral_withdrawals SET status = 'review', status_detail = 'the account is frozen: held for review' WHERE id = $1 AND status = 'queued'`, [w.id]);
    return;
  }
  // Only to the account's own wallet as it is now, and not one the owner blocked: a withdrawal signed before an unlink
  // or a block waits for the owner (re-review RR-B6).
  const { rows: [acct] } = await db.query('SELECT wallet, solana_wallet FROM accounts WHERE id = $1', [w.account_id]);
  const current = a.kind === 'solana' ? acct?.solana_wallet : acct?.wallet;
  const blocked = await require('../admin/settings').read(`blocked:${String(w.to_address).toLowerCase()}`).catch(() => null);
  if (!current || (a.kind === 'solana' ? current !== w.to_address : current.toLowerCase() !== String(w.to_address).toLowerCase()) || blocked) {
    await db.query(`UPDATE referral_withdrawals SET status = 'review', status_detail = $2 WHERE id = $1 AND status = 'queued'`,
      [w.id, blocked ? 'its wallet is blocked: held for review' : 'its wallet is no longer the account\'s: held for review']);
    return;
  }
  if (!(await withinEarned(w))) {
    logger.error('referral payout over what the account earned: not sent', { withdrawal: w.id, account: w.account_id });
    await db.query(`UPDATE referral_withdrawals SET status = 'review', status_detail = 'over what the account has earned: held for review' WHERE id = $1 AND status = 'queued'`, [w.id]);
    return;
  }
  const { rows: [day] } = await db.query(`SELECT COALESCE(SUM(amount_usd), 0) AS sent FROM referral_withdrawals WHERE status IN ('sending', 'sent') AND sent_at > now() - interval '24 hours'`);
  const cap = require('./referrals').limits().payout_daily_usd;
  if (Number(day.sent) + Number(w.amount_usd) > cap) {
    await alertOwners('payout_cap', `Referral payouts reached today's limit of $${cap.toLocaleString('en-US')}`,
      'Withdrawals are waiting in the queue and go out as the 24-hour total frees up. If payouts are normal, raise the limit in the admin panel (Referrals); if not, pause referral payouts and look.').catch(err => logger.warn('referral payouts: the owner alert failed', { error: err.message }));
    return note(w.id, 'waiting: today\'s payout limit is reached; it goes out as the limit frees up', RETRY_MINUTES);
  }

  if (a.kind === 'solana') {
    const price = await require('../providers/prices').usdPrice(a.priceId);
    if (!(price > 0)) return note(w.id, 'waiting: SOL\'s price couldn\'t be read', 1);
    const lamports = BigInt(Math.floor(Number(w.amount_usd) / price * 1e9));
    const signer = await solanaSigner();
    const have = BigInt((await rpc.solanaRpc('getBalance', [signer.address, { commitment: 'confirmed' }]))?.value || 0);
    // What's already on its way counts against the float (re-review RR-B7).
    const busy = await inFlight(w.asset, signer.address);
    if (have < busy.raw + lamports + (busy.count + 1n) * SOLANA_FEE_LAMPORTS + 890880n) return note(w.id, 'waiting for the payout wallet to be topped up', RETRY_MINUTES);
    const r = await rpc.solanaRpc('getLatestBlockhash', [{ commitment: 'confirmed' }]);
    const message = solTransferMessage(signer.address, w.to_address, lamports, r.value.blockhash);
    await logSignature(signer.address, `0x${crypto.createHash('sha256').update(message).digest('hex')}`, `referral_payout:${w.id}`);
    const sig = Buffer.from(await signer.sign(message));
    const raw = Buffer.concat([Buffer.from([1]), sig, message]).toString('base64');
    const hash = b58encode(sig);
    const { rowCount } = await db.query(
      `UPDATE referral_withdrawals SET status = 'sending', status_detail = 'sent; waiting for it to confirm', price_usd = $2, amount_raw = $3, from_address = $4,
         tx_hash = $5, raw_tx = $6, last_valid_block_height = $7, sent_at = now() WHERE id = $1 AND status = 'queued'`,
      [w.id, price, lamports.toString(), signer.address, hash, raw, Number(r.value.lastValidBlockHeight)],
    );
    if (!rowCount) return;
    await rpc.solanaRpc('sendTransaction', [raw, { encoding: 'base64', maxRetries: 5 }]).catch(err => logger.warn('referral payout: SOL send failed; retried with the same transaction', { withdrawal: w.id, error: err.message }));
    return;
  }

  const amount = ethers.parseUnits(Number(w.amount_usd).toFixed(6), a.decimals);
  const signer = await evmSigner(a.chain);
  const from = (await signer.getAddress()).toLowerCase();
  const [bal, gas] = await Promise.all([
    rpc.evmRpc(a.chain, 'eth_call', [{ to: a.token, data: ERC20.encodeFunctionData('balanceOf', [from]) }, 'latest']).then(BigInt),
    rpc.evmRpc(a.chain, 'eth_getBalance', [from, 'latest']).then(BigInt),
  ]);
  // What's already on its way counts against the float: a payout signed beyond it would revert (re-review RR-B7).
  const busy = await inFlight(w.asset, from);
  if (bal < busy.raw + amount) return note(w.id, 'waiting for the payout wallet to be topped up', RETRY_MINUTES);
  // The nonce: the chain's count of the wallet's mined transactions, or past every payout this wallet has signed (on its
  // way or sent), whichever is higher (F7, re-review RR-B4). Nothing but payouts uses this wallet, so a node's lagging
  // count can't hand a used nonce to a new payout, and a wrong "pending" count can't leave a gap no payout fills (RR-B7).
  const chainAssets = Object.keys(ASSETS).filter(k => ASSETS[k].chain === a.chain);
  const latest = BigInt(await rpc.evmRpc(a.chain, 'eth_getTransactionCount', [from, 'latest']));
  const { rows: [mine] } = await db.query(`SELECT MAX(nonce) AS n FROM referral_withdrawals WHERE asset = ANY($1::text[]) AND from_address = $2 AND status IN ('sending', 'sent') AND nonce IS NOT NULL`,
    [chainAssets, from]);
  const nonce = mine.n !== null && BigInt(mine.n) + 1n > latest ? BigInt(mine.n) + 1n : latest;
  const tx = await signer.populateTransaction({ to: a.token, data: ERC20.encodeFunctionData('transfer', [w.to_address, amount]), value: 0n, chainId: a.chainId, nonce: Number(nonce) });
  if (BigInt(tx.nonce) !== nonce) throw new Error(`the signer chose nonce ${tx.nonce}, not ${nonce}`);
  // Gas for this payout and every one before it still on its way, at the fee it's signed with (RR-B7: 1 wei passed).
  const perTx = BigInt(tx.gasLimit || 0) * BigInt(tx.maxFeePerGas || tx.gasPrice || 0);
  if (perTx === 0n || gas < perTx * (busy.chainCount + 1n)) return note(w.id, 'waiting for the payout wallet to be topped up (gas)', RETRY_MINUTES);
  const unsigned = ethers.Transaction.from({ ...tx, from: undefined });
  await logSignature(from, unsigned.unsignedHash, `referral_payout:${w.id}`);
  const raw = await signer.signTransaction(tx);
  const hash = ethers.keccak256(raw);
  const { rowCount } = await db.query(
    `UPDATE referral_withdrawals SET status = 'sending', status_detail = 'sent; waiting for it to confirm', price_usd = 1, amount_raw = $2, from_address = $3,
       tx_hash = $4, raw_tx = $5, nonce = $6, sent_at = now() WHERE id = $1 AND status = 'queued'`,
    [w.id, amount.toString(), from, hash, raw, nonce.toString()],
  );
  if (!rowCount) return;
  await rpc.evmRpc(a.chain, 'eth_sendRawTransaction', [raw]).catch(err => logger.warn('referral payout: send failed; retried with the same transaction', { withdrawal: w.id, error: err.message }));
}

/** A sent payout: confirmed, failed onchain, or broadcast again (the same transaction). */
async function confirm(w) {
  const a = ASSETS[w.asset];
  const paid = () => db.query(`UPDATE referral_withdrawals SET status = 'sent', status_detail = 'paid', finished_at = now() WHERE id = $1 AND status = 'sending'`, [w.id]);
  if (a.kind === 'solana') {
    const st = (await rpc.solanaRpc('getSignatureStatuses', [[w.tx_hash], { searchTransactionHistory: true }]))?.value?.[0];
    // An error counts only once finalized: on a fork that's dropped, the same transaction can still land (F4).
    if (st && st.err && st.confirmationStatus === 'finalized') return fail(w.id, `failed onchain (${JSON.stringify(st.err)})`);
    if (st && !st.err && ['confirmed', 'finalized'].includes(st.confirmationStatus)) return paid();
    if (st) return; // processed, or an error not yet final: on its way
    const height = Number(await rpc.solanaRpc('getBlockHeight', [{ commitment: 'finalized' }]));
    // Past its last valid height it can't land any more, so it isn't broadcast again; but not being found isn't proof
    // it never landed (a node without that history): it waits for the owner (RR-B5).
    if (height <= Number(w.last_valid_block_height) + EXPIRY_MARGIN) await rpc.solanaRpc('sendTransaction', [w.raw_tx, { encoding: 'base64', maxRetries: 5 }]).catch(() => {});
    return stuck(w);
  }
  const receipt = await rpc.evmRpc(a.chain, 'eth_getTransactionReceipt', [w.tx_hash]);
  if (receipt) {
    // Only a clear answer settles it: 1 paid, 0 reverted; anything else (a node's odd answer) waits (RR-B8).
    let status = null;
    try { status = receipt.status === undefined || receipt.status === null ? null : BigInt(receipt.status); } catch { status = null; }
    if (status === 1n) return paid();
    if (status === 0n) return fail(w.id, 'the transfer reverted onchain: nothing was sent');
    return;
  }
  // No receipt: broadcast again (the same transaction, so it can be paid only once), and after a while tell the owner.
  await rpc.evmRpc(a.chain, 'eth_sendRawTransaction', [w.raw_tx]).catch(() => {});
  return stuck(w);
}

/** What's on its way from a payout wallet: in this asset (smallest units), and how many on its chain. */
async function inFlight(asset, from) {
  const chain = ASSETS[asset].chain || 'solana';
  const sameChain = Object.keys(ASSETS).filter(k => (ASSETS[k].chain || 'solana') === chain);
  const { rows: [r] } = await db.query(
    `SELECT COALESCE(SUM(amount_raw::numeric) FILTER (WHERE asset = $1), 0)::text AS raw, COUNT(*) FILTER (WHERE asset = $1) AS count, COUNT(*) AS chain_count
     FROM referral_withdrawals WHERE status = 'sending' AND from_address = $2 AND asset = ANY($3::text[])`,
    [asset, from, sameChain],
  );
  return { raw: BigInt(r.raw.split('.')[0]), count: BigInt(r.count), chainCount: BigInt(r.chain_count) };
}

/** A payout unconfirmed for STUCK_MINUTES: marked, and the owners alerted once (re-review RR-B5, RR-B7). */
async function stuck(w) {
  if (w.stuck_at || Date.now() - new Date(w.sent_at).getTime() < STUCK_MINUTES * 60 * 1000) return;
  const { rowCount } = await db.query(`UPDATE referral_withdrawals SET stuck_at = now(), status_detail = 'sent; not confirmed yet, and the team is checking it' WHERE id = $1 AND status = 'sending' AND stuck_at IS NULL`, [w.id]);
  if (!rowCount) return;
  await alertOwners(`payout_stuck:${w.id}`, `A referral payout hasn't confirmed after ${STUCK_MINUTES} minutes`,
    `Withdrawal ${w.id} (${ASSETS[w.asset].label}, $${Number(w.amount_usd).toFixed(2)}) was sent as ${w.tx_hash} and hasn't been seen confirmed. It's broadcast again on every check. Look it up on an explorer: if it landed, it will confirm by itself; if it can never land (an expired Solana blockhash, or an EVM nonce used by something else), mark it "never landed" in the admin panel (Referrals) so its amount is available again. Payouts behind it on the same chain wait until it settles.`)
    .catch(err => logger.warn('referral payouts: the stuck-payout alert failed', { error: err.message }));
}

/**
 * The owner's decision, after checking an explorer, that a stuck payout never landed (re-review RR-B5): failed, and its
 * amount available again. Only a payout already stuck; never sends anything.
 */
async function neverLanded(id, { wallet, reason }) {
  if (!/^[0-9a-f-]{36}$/i.test(String(id || ''))) throw Object.assign(new PayoutRefused('No such withdrawal.'), { status: 404 });
  if (!reason || String(reason).trim().length < 3) throw Object.assign(new PayoutRefused('Say what you checked (the explorer showed it never landed).'), { status: 400 });
  const { rows: [w] } = await db.query(
    `UPDATE referral_withdrawals SET status = 'failed', status_detail = 'never landed (checked by the team): nothing was sent', reviewed_by = $2, finished_at = now()
     WHERE id = $1 AND status = 'sending' AND stuck_at IS NOT NULL RETURNING *`, [id, wallet]);
  if (!w) throw Object.assign(new PayoutRefused('Only a payout marked stuck (unconfirmed for 30 minutes) can be marked never landed.'), { status: 409 });
  await require('../admin/settings').note({ wallet, action: 'referral_payout_never_landed', key: `referral_withdrawals:${id}`, reason });
  return w;
}

/** The trade service's payout job: confirms what was sent, then sends what's queued, oldest first. */
async function tick({ limit = 10 } = {}) {
  if (!env.databaseUrl) return { sent: 0 };
  if (await require('../admin/services').isPaused('referral_payouts')) return { paused: true };
  return db.tx(async c => {
    const { rows: [l] } = await c.query('SELECT pg_try_advisory_xact_lock($1) AS ok', [LOCK_ID]);
    if (!l.ok) return { busy: true };
    const { rows: sending } = await db.query(`SELECT * FROM referral_withdrawals WHERE status = 'sending' ORDER BY sent_at LIMIT 50`);
    for (const w of sending) await confirm(w).catch(err => logger.warn('referral payout confirmation failed', { withdrawal: w.id, error: err.message }));
    // Oldest first, among those not waiting to be tried again: a withdrawal that can't go out yet waits its turn
    // later, and the ones behind it are tried (F6).
    const { rows: queued } = await db.query(`SELECT * FROM referral_withdrawals WHERE status = 'queued' AND (next_try_at IS NULL OR next_try_at <= now()) ORDER BY requested_at LIMIT $1`, [limit]);
    for (const w of queued) {
      await send(w).catch(async err => {
        logger.error('referral payout failed to send', { withdrawal: w.id, error: err.message });
        await note(w.id, `waiting: ${err.message}`.slice(0, 300), 2);
      });
    }
    return { confirmed: sending.length, tried: queued.length };
  });
}

module.exports = { ASSETS, minFor, configured, floats, tick, send, confirm, neverLanded, setSigners, solTransferMessage, PayoutRefused, STUCK_MINUTES, _reset: () => { signers = { evm: null, solana: null }; solanaCached = null; } };
