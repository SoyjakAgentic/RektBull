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
  sol: { label: 'SOL on Solana', kind: 'solana', symbol: 'SOL', decimals: 9, priceId: 'coingecko:solana', exchangeProduct: 'SOL-USD', explorer: s => `https://solscan.io/tx/${s}` },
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
  const a = Object.hasOwn(ASSETS, asset) ? ASSETS[asset] : null; // never a name from Object's prototype (PO-2)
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
  // Every key and the blockhash exactly 32 bytes, and the message exactly 150 (final review, FR-B3): a longer
  // "blockhash" from a node would shift the bytes after it, and the payout key would sign instructions of its making.
  const key32 = (v, what) => {
    const b = Buffer.from(b58decode(v));
    if (b.length !== 32) throw new PayoutRefused(`${what} isn't 32 bytes`);
    return b;
  };
  const data = Buffer.alloc(12);
  data.writeUInt32LE(2, 0); // SystemInstruction::Transfer
  data.writeBigUInt64LE(BigInt(lamports), 4);
  const message = Buffer.concat([
    Buffer.from([1, 0, 1]), // one signer (the payer, writable); one read-only unsigned account (the System Program)
    Buffer.from([3]), key32(from, 'the payout wallet'), key32(to, 'the destination'), key32(SYSTEM_PROGRAM, 'the System Program'),
    key32(blockhash, 'the blockhash'),
    Buffer.from([1, 2, 2, 0, 1, data.length]), data, // one instruction: program 2, accounts [0, 1], 12 bytes of data
  ]);
  if (message.length !== 150) throw new PayoutRefused('the transfer message isn\'t the shape of one plain transfer');
  return message;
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
const alertOwners = (kind, title, text) => require('../alerts/owners').alertOwners({ monitorKind: 'referral_payouts', source: 'RektBull referral payouts' }, kind, title, text);

/** Leaves a queued withdrawal waiting, saying why; with retryMinutes, it isn't tried again before then (referral audit, F6). */
const note = (id, detail, retryMinutes = 0) => db.query(
  `UPDATE referral_withdrawals SET status_detail = $2, next_try_at = CASE WHEN $3::int > 0 THEN now() + make_interval(mins => $3::int) ELSE NULL END WHERE id = $1 AND status = 'queued'`,
  [id, detail, retryMinutes],
);
const RETRY_MINUTES = 5;
// A payout is never failed because it can't be found: a lagging or pruned RPC node could make a paid transfer look
// unpaid, and it would be paid twice (F4, re-review RR-B5). One still unconfirmed after this long is "stuck": the owners
// are alerted, and the owner marks it "never landed" from the admin panel after checking an explorer (`neverLanded`).
const STUCK_MINUTES = 30;
const EXPIRY_MARGIN = 150; // Solana: blocks past a payout's last valid height before it's no longer broadcast
const PRICE_AGREE_BPS = 200; // SOL's two price sources must agree within 2%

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
/** The owner's pause, read again just before each payout is signed: one made while a pass runs stops the rest (PO-4). */
const pausedNow = () => require('../admin/services').isPaused('referral_payouts');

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
  // A block on either of the account's wallets holds its payouts, as it stops its sign-in (second re-review RR2-B4).
  const settings = require('../admin/settings');
  let blocked = false;
  for (const x of [w.to_address, acct?.wallet, acct?.solana_wallet].filter(Boolean)) {
    // An error here stops the send (tick() tries it again in 2 minutes): a block that can't be read isn't taken as none (PO-5).
    if (await settings.read(`blocked:${String(x).toLowerCase()}`)) blocked = true;
  }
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
  // A stuck payout on this chain holds the ones behind it: nothing new is signed there until the owner settles it
  // (speeds it up, or marks it never landed once the chain shows it can't land; second re-review RR2-B2).
  const sameChain = Object.keys(ASSETS).filter(k => (ASSETS[k].chain || 'solana') === (a.chain || 'solana'));
  const { rows: [held] } = await db.query(`SELECT COUNT(*)::int AS n FROM referral_withdrawals WHERE status = 'sending' AND stuck_at IS NOT NULL AND asset = ANY($1::text[])`, [sameChain]);
  if (held.n > 0) return note(w.id, 'waiting: an earlier payout on this chain is being checked by the team', RETRY_MINUTES);
  // Every payout on its way counts, whatever its age (a stuck one can still land), and those paid in the last 24 hours,
  // by when each was first signed (third review, RR3-B3).
  const { rows: [day] } = await db.query(`SELECT COALESCE(SUM(amount_usd), 0) AS sent FROM referral_withdrawals WHERE status = 'sending' OR (status = 'sent' AND sent_at > now() - interval '24 hours')`);
  // The owner's limit as saved now, never this process's copy of the settings, which is empty for the first minute after
  // a start and up to a minute old after (second payouts audit, PO-1).
  const cap = require('./referrals').limits(await require('../admin/settings').read('referrals')).payout_daily_usd;
  if (Number(day.sent) + Number(w.amount_usd) > cap) {
    await alertOwners('payout_cap', `Referral payouts reached today's limit of $${cap.toLocaleString('en-US')}`,
      'Withdrawals are waiting in the queue and go out as the 24-hour total frees up. If payouts are normal, raise the limit in the admin panel (Referrals); if not, pause referral payouts and look.').catch(err => logger.warn('referral payouts: the owner alert failed', { error: err.message }));
    return note(w.id, 'waiting: today\'s payout limit is reached; it goes out as the limit frees up', RETRY_MINUTES);
  }

  if (a.kind === 'solana') {
    // SOL's price from two independent sources (DefiLlama; Coinbase's exchange), which must agree within PRICE_AGREE_BPS:
    // one bad quote can't send many times the SOL a withdrawal is worth (RR2-B8, RR3-B6). The two averaged.
    const prices = require('../providers/prices');
    const [p1, p2] = await Promise.all([
      prices.usdPrice(a.priceId).catch(() => null),
      prices.coinbasePrice(a.exchangeProduct).catch(() => null),
    ]);
    if (!(p1 > 0) || !(p2 > 0)) return note(w.id, 'waiting: SOL\'s price couldn\'t be read from both of its sources (DefiLlama, Coinbase)', 1);
    if (Math.abs(p1 - p2) / Math.min(p1, p2) * 10000 > PRICE_AGREE_BPS) {
      logger.warn('referral payout: SOL price sources disagree', { withdrawal: w.id, defillama: p1, coinbase: p2 });
      return note(w.id, `waiting: SOL's price sources disagree (DefiLlama ${p1}, Coinbase ${p2} dollars)`, RETRY_MINUTES);
    }
    const price = (p1 + p2) / 2;
    const lamports = BigInt(Math.floor(Number(w.amount_usd) / price * 1e9));
    const signer = await solanaSigner();
    const have = BigInt((await rpc.solanaRpc('getBalance', [signer.address, { commitment: 'confirmed' }]))?.value || 0);
    // What's already on its way counts against the float (re-review RR-B7).
    const busy = await inFlight(w.asset, signer.address);
    if (have < busy.raw + lamports + (busy.count + 1n) * SOLANA_FEE_LAMPORTS + 890880n) return note(w.id, 'waiting for the payout wallet to be topped up', RETRY_MINUTES);
    // The blockhash (and how long it lasts) only from an endpoint of our own, never the public fallback (FR-B3).
    const own = require('../providers/chains').ownRpcUrls('solana');
    if (!own.length) return note(w.id, 'waiting: no Solana RPC endpoint of our own is set up to sign with', RETRY_MINUTES);
    const r = await rpc.solanaRpc('getLatestBlockhash', [{ commitment: 'confirmed' }], { urls: own });
    if (!(Number(r?.context?.slot) > 0) || !(Number(r?.value?.lastValidBlockHeight) > 0)) return note(w.id, 'waiting: the RPC node\'s blockhash answer was incomplete', 1);
    const message = solTransferMessage(signer.address, w.to_address, lamports, r.value.blockhash);
    if (await pausedNow()) return;
    await logSignature(signer.address, `0x${crypto.createHash('sha256').update(message).digest('hex')}`, `referral_payout:${w.id}`);
    const sig = Buffer.from(await signer.sign(message));
    const raw = Buffer.concat([Buffer.from([1]), sig, message]).toString('base64');
    const hash = b58encode(sig);
    const { rowCount } = await db.query(
      `UPDATE referral_withdrawals SET status = 'sending', status_detail = 'sent; waiting for it to confirm', price_usd = $2, amount_raw = $3, from_address = $4,
         tx_hash = $5, raw_tx = $6, last_valid_block_height = $7, sent_slot = $8, sent_at = now() WHERE id = $1 AND status = 'queued'`,
      [w.id, price, lamports.toString(), signer.address, hash, raw, Number(r.value.lastValidBlockHeight), Number(r.context.slot)],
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
  // Never a fee over the chain's ceiling, whatever a node reports (third review, RR3-B4): it waits for fees to fall.
  if (BigInt(tx.maxFeePerGas || tx.gasPrice || 0) > maxFeeFor(a.chain)) return note(w.id, `waiting: the network fee is above the ceiling for ${a.label}`, RETRY_MINUTES);
  const unsigned = ethers.Transaction.from({ ...tx, from: undefined });
  if (await pausedNow()) return;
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
  // Paid or failed only on an endpoint of our own, never the public fallback: a wrong "failed" would pay it twice, a wrong
  // "paid" would leave it unpaid (second payouts audit, PO-3). With none, it's only broadcast again (any endpoint), and
  // after a while the owner is told it's stuck.
  const own = require('../providers/chains').ownRpcUrls(a.kind === 'solana' ? 'solana' : a.chain);
  const at = own.length ? { urls: [own[0]] } : null;
  if (a.kind === 'solana') {
    // Its status only from our own endpoint. A read that fails settles nothing either way, but the payout still goes out
    // again and the owner is still told it's stuck: a down endpoint, or one taken out of the settings since it was
    // signed, never leaves it waiting unseen (CodeRabbit on #270).
    let st = null;
    if (at) {
      try { st = (await rpc.solanaRpc('getSignatureStatuses', [[w.tx_hash], { searchTransactionHistory: true }], at))?.value?.[0]; }
      catch (err) { logger.warn('referral payout: its status could not be read', { withdrawal: w.id, error: err.message }); }
    }
    // An error counts only once finalized: on a fork that's dropped, the same transaction can still land (F4).
    if (st && st.err && st.confirmationStatus === 'finalized') return fail(w.id, `failed onchain (${JSON.stringify(st.err)})`);
    if (st && !st.err && ['confirmed', 'finalized'].includes(st.confirmationStatus)) return paid();
    if (st) return; // processed, or an error not yet final: on its way
    // Past its last valid height it can't land any more, so it isn't broadcast again; but not being found isn't proof
    // it never landed (a node without that history): it waits for the owner (RR-B5). The height only decides whether
    // to broadcast the same signed transaction again, which can land at most once, so any endpoint may answer it; with
    // no answer, it isn't broadcast.
    const height = await rpc.solanaRpc('getBlockHeight', [{ commitment: 'finalized' }], at || undefined).then(Number).catch(() => NaN);
    if (Number.isFinite(height) && height <= Number(w.last_valid_block_height) + EXPIRY_MARGIN) await rpc.solanaRpc('sendTransaction', [w.raw_tx, { encoding: 'base64', maxRetries: 5 }]).catch(() => {});
    return stuck(w);
  }
  // Every transaction signed for it (a speed-up re-signs it at the same nonce: whichever is mined is the payout).
  // A read that fails settles nothing either way and signs no speed-up; the transactions already signed still go out
  // again and the owner is still told it's stuck (CodeRabbit on #270).
  let unread = null;
  for (const hash of at ? evmHashes(w) : []) {
    let receipt;
    try { receipt = await rpc.evmRpc(a.chain, 'eth_getTransactionReceipt', [hash], at); }
    catch (err) { unread = err; break; }
    if (!receipt) continue;
    // Only a clear answer settles it: 1 paid, 0 reverted; anything else (a node's odd answer) waits (RR-B8).
    let status = null;
    try { status = receipt.status === undefined || receipt.status === null ? null : BigInt(receipt.status); } catch { status = null; }
    if (status === 1n) return db.query(`UPDATE referral_withdrawals SET status = 'sent', status_detail = 'paid', tx_hash = $2, finished_at = now() WHERE id = $1 AND status = 'sending'`, [w.id, hash]);
    if (status === 0n) {
      // A revert counts only 12 blocks deep, as "never landed" is read (RR3-B1): a reorg can drop it, and the same
      // transaction land (PO-3). Read on the same endpoint as the receipt.
      let head;
      try { head = BigInt(await rpc.evmRpc(a.chain, 'eth_blockNumber', [], at)); } catch (err) { unread = err; break; }
      let mined = null;
      try { mined = BigInt(receipt.blockNumber); } catch { mined = null; }
      if (mined === null || head < mined + 12n) return;
      return fail(w.id, 'the transfer reverted onchain: nothing was sent');
    }
    return;
  }
  if (unread) logger.warn('referral payout: its receipts could not be read; it is broadcast again', { withdrawal: w.id, error: unread.message });
  // A speed-up is signed only once our own endpoint has read every receipt: never blind (CodeRabbit on #270).
  if (w.speed_up_requested_at && at && !unread) {
    // A speed-up that can't be signed now (gas, the fee ceiling, a signer error) leaves the current transaction going out:
    // it is still the payout (third review, RR3-B5).
    const done = await speedUp(w).catch(async err => {
      logger.warn('referral payout: speed-up failed; the current transaction is broadcast again', { withdrawal: w.id, error: err.message });
      await db.query(`UPDATE referral_withdrawals SET status_detail = $2 WHERE id = $1 AND status = 'sending'`, [w.id, `speed-up failed: ${err.message}`.slice(0, 300)]);
      return false;
    });
    if (done) return;
  }
  // No receipt: broadcast again every transaction signed for it (all at one nonce, so it can be paid only once; a
  // speed-up the network refused never stops the one before it: FR-B1), and after a while tell the owner.
  for (const raw of [w.raw_tx, ...(Array.isArray(w.prior_raw) ? w.prior_raw : [])]) await rpc.evmRpc(a.chain, 'eth_sendRawTransaction', [raw]).catch(() => {});
  return stuck(w);
}

/** Every EVM transaction signed for a payout: the current one, and any a speed-up replaced. */
const evmHashes = w => [w.tx_hash, ...(Array.isArray(w.prior_hashes) ? w.prior_hashes : [])].filter(Boolean);

/**
 * The owner's Speed up (owner's decision, 2 December 2026): the same transfer, to the same wallet, of the same amount,
 * at the same nonce, re-signed with a higher fee (at least 25% over the one before, or the network's fee now). Only one
 * transaction can ever be mined at a nonce, so it can't pay twice; every hash signed for it is checked (`evmHashes`).
 * EVM only: a Solana transfer re-signed would be a second transfer.
 */
async function speedUp(w) {
  const a = ASSETS[w.asset];
  const old = ethers.Transaction.from(w.raw_tx);
  const signer = await evmSigner(a.chain);
  const from = (await signer.getAddress()).toLowerCase();
  if (from !== String(w.from_address).toLowerCase()) throw new Error('the payout wallet changed since this payout was signed');
  const bump = v => (BigInt(v || 0) * 125n) / 100n + 1n;
  const max = (x, y) => (x > y ? x : y);
  const ceiling = maxFeeFor(a.chain); // never over the chain's ceiling (RR3-B4)
  const base = { to: old.to, data: old.data, value: 0n, chainId: old.chainId, nonce: old.nonce, gasLimit: old.gasLimit };
  // A payout signed as a legacy transaction (a gas price: BNB Chain, whose blocks report no base fee) is re-signed the
  // same way, from its own price and the node's (final review, FR-B1); never from a fee field it doesn't have.
  const legacy = old.maxFeePerGas === null || old.maxFeePerGas === undefined;
  const oldFee = BigInt((legacy ? old.gasPrice : old.maxFeePerGas) || 0);
  let tx; let fee;
  if (legacy) {
    const price = max(BigInt(await rpc.evmRpc(a.chain, 'eth_gasPrice', [])), bump(oldFee));
    fee = price > ceiling ? ceiling : price;
    tx = { ...base, type: 0, gasPrice: fee };
  } else {
    const now = await signer.populateTransaction({ to: old.to, data: old.data, value: 0n, chainId: a.chainId, nonce: old.nonce });
    const maxFee = max(BigInt(now.maxFeePerGas || 0), bump(old.maxFeePerGas));
    const tip = max(BigInt(now.maxPriorityFeePerGas || 0), bump(old.maxPriorityFeePerGas));
    fee = maxFee > ceiling ? ceiling : maxFee;
    tx = { ...base, type: 2, maxFeePerGas: fee, maxPriorityFeePerGas: tip > fee ? fee : tip };
  }
  // Nodes take a replacement only at a 10% higher fee or more: anything less would just be refused.
  if (!(oldFee > 0n) || fee * 100n < oldFee * 110n) throw new Error(`the fee can't be raised enough (10%) under the ceiling for ${a.label}`);
  const gas = BigInt(await rpc.evmRpc(a.chain, 'eth_getBalance', [from, 'latest']));
  if (gas < BigInt(tx.gasLimit) * fee) throw new Error('the payout wallet needs more gas');
  const unsigned = ethers.Transaction.from(tx);
  await logSignature(from, unsigned.unsignedHash, `referral_payout_speed_up:${w.id}`);
  const raw = await signer.signTransaction(tx);
  const hash = ethers.keccak256(raw);
  const { rowCount } = await db.query(
    `UPDATE referral_withdrawals SET prior_hashes = prior_hashes || to_jsonb($2::text), prior_raw = prior_raw || to_jsonb($5::text), tx_hash = $3, raw_tx = $4, speed_up_requested_at = NULL, stuck_at = NULL,
       resigned_at = now(), status_detail = 'sent again with a higher fee; waiting for it to confirm'
     WHERE id = $1 AND status = 'sending' AND tx_hash = $2`, [w.id, w.tx_hash, hash, raw, w.raw_tx]);
  if (!rowCount) return false;
  logger.info('referral payout sped up', { withdrawal: w.id, nonce: old.nonce, from: w.tx_hash, to: hash });
  await rpc.evmRpc(a.chain, 'eth_sendRawTransaction', [raw]).catch(err => logger.warn('referral payout: speed-up broadcast failed; retried', { withdrawal: w.id, error: err.message }));
  return true;
}

// The most a payout may pay per unit of gas, per chain (gwei; PAYOUT_MAX_FEE_GWEI_<CHAIN> to change): a node reporting
// a fee spike, true or not, can't spend the gas float on one payout (third review, RR3-B4).
const MAX_FEE_GWEI = { ethereum: 60, bsc: 10, base: 2 };
function maxFeeFor(chain) {
  const v = Number(process.env[`PAYOUT_MAX_FEE_GWEI_${String(chain).toUpperCase()}`] || MAX_FEE_GWEI[chain] || 0);
  return v > 0 ? BigInt(Math.round(v * 1e9)) : 0n;
}

/** The owner asks for a stuck EVM payout to be sped up; the trade service does it on its next check. Sends nothing new. */
async function requestSpeedUp(id, { wallet, reason }) {
  if (!/^[0-9a-f-]{36}$/i.test(String(id || ''))) throw Object.assign(new PayoutRefused('No such withdrawal.'), { status: 404 });
  const { rows: [w] } = await db.query('SELECT * FROM referral_withdrawals WHERE id = $1', [id]);
  if (!w || w.status !== 'sending' || !w.stuck_at) throw Object.assign(new PayoutRefused('Only a payout marked stuck can be sped up.'), { status: 409 });
  if (ASSETS[w.asset].kind !== 'evm') throw Object.assign(new PayoutRefused('A Solana payout can\'t be sped up (re-signing it would be a second transfer); once its blockhash has expired, mark it never landed.'), { status: 409 });
  // Only while it is still stuck and no speed-up is pending: two clicks, or a click racing the job, raise the fee once (RR3-B7).
  const { rowCount } = await db.query(`UPDATE referral_withdrawals SET speed_up_requested_at = now() WHERE id = $1 AND status = 'sending' AND stuck_at IS NOT NULL AND speed_up_requested_at IS NULL`, [id]);
  if (!rowCount) throw Object.assign(new PayoutRefused('A speed-up is already on its way, or the payout is no longer stuck.'), { status: 409 });
  await require('../admin/settings').note({ wallet, action: 'referral_payout_speed_up', key: `referral_withdrawals:${id}`, reason: reason || 'speed up' });
  return { ...w, speed_up_requested_at: new Date() };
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
  if (w.stuck_at || Date.now() - new Date(w.resigned_at || w.sent_at).getTime() < STUCK_MINUTES * 60 * 1000) return;
  const { rowCount } = await db.query(`UPDATE referral_withdrawals SET stuck_at = now(), status_detail = 'sent; not confirmed yet, and the team is checking it' WHERE id = $1 AND status = 'sending' AND stuck_at IS NULL`, [w.id]);
  if (!rowCount) return;
  await alertOwners(`payout_stuck:${w.id}`, `A referral payout hasn't confirmed after ${STUCK_MINUTES} minutes`,
    `Withdrawal ${w.id} (${ASSETS[w.asset].label}, $${Number(w.amount_usd).toFixed(2)}) was sent as ${w.tx_hash} and hasn't been seen confirmed. It's broadcast again on every check, and new payouts on its chain wait until it settles. On an EVM chain, Speed up re-sends the same transfer with a higher fee (it can't pay twice). Never landed (so its amount is available again) is accepted only once the chain shows it can't land: its nonce used by another transaction, or its Solana blockhash expired.`)
    .catch(err => logger.warn('referral payouts: the stuck-payout alert failed', { error: err.message }));
}

/**
 * The owner's decision, after checking an explorer, that a stuck payout never landed (re-review RR-B5): failed, and its
 * amount available again. Only a payout already stuck; never sends anything.
 */
async function neverLanded(id, { wallet, reason, replacedBy = null }) {
  if (!/^[0-9a-f-]{36}$/i.test(String(id || ''))) throw Object.assign(new PayoutRefused('No such withdrawal.'), { status: 404 });
  if (!reason || String(reason).trim().length < 3) throw Object.assign(new PayoutRefused('Say what you checked (the explorer showed it never landed).'), { status: 400 });
  const { rows: [cur] } = await db.query('SELECT * FROM referral_withdrawals WHERE id = $1', [id]);
  if (!cur || cur.status !== 'sending' || !cur.stuck_at) throw Object.assign(new PayoutRefused('Only a payout marked stuck (unconfirmed for 30 minutes) can be marked never landed.'), { status: 409 });
  // Only when the chain shows it can never land (second re-review RR2-B1): "not found" isn't enough.
  const why = await canStillLand(cur, { replacedBy });
  if (why) throw Object.assign(new PayoutRefused(`It can still land, so it can't be marked never landed: ${why}`), { status: 409 });
  const { rows: [w] } = await db.query(
    `UPDATE referral_withdrawals SET status = 'failed', status_detail = 'never landed (checked by the team): nothing was sent', reviewed_by = $2, finished_at = now()
     WHERE id = $1 AND status = 'sending' AND stuck_at IS NOT NULL RETURNING *`, [id, wallet]);
  if (!w) throw Object.assign(new PayoutRefused('Only a payout marked stuck (unconfirmed for 30 minutes) can be marked never landed.'), { status: 409 });
  await require('../admin/settings').note({ wallet, action: 'referral_payout_never_landed', key: `referral_withdrawals:${id}`, reason });
  return w;
}

/** The trade service's payout job: confirms what was sent, then sends what's queued, oldest first. */
/**
 * Why a stuck payout could still land (or did), or null when the chain shows it never can: on EVM, its nonce used by
 * another transaction (the wallet's mined count past it) and no receipt for any transaction signed for it; on Solana,
 * its blockhash expired (finalized height past its last valid height and the margin) and neither its status nor the
 * transaction is found.
 */
async function canStillLand(w, { replacedBy = null } = {}) {
  const a = ASSETS[w.asset];
  const chain = a.kind === 'solana' ? 'solana' : a.chain;
  // One endpoint of our own for every answer (third review, RR3-B1): never the public fallback, never two nodes that
  // disagree about the same moment.
  const own = require('../providers/chains').ownRpcUrls(chain);
  if (!own.length) return 'no RPC endpoint of our own is set up to check it on';
  const at = { urls: [own[0]] };
  if (a.kind === 'solana') {
    const height = Number(await rpc.solanaRpc('getBlockHeight', [{ commitment: 'finalized' }], at));
    if (!(height > Number(w.last_valid_block_height) + EXPIRY_MARGIN)) return `its blockhash is still valid (block ${height} of ${Number(w.last_valid_block_height) + EXPIRY_MARGIN})`;
    // "Not found" is proof only from a node whose ledger reaches back to the slot the payout's blockhash was read at: it
    // can't have landed before that (RR3-B2). Checked by slot, not by reading the wallet's history, which anyone can
    // make too long to read by sending transactions that mention it (final review, FR-B2).
    if (!(Number(w.sent_slot) > 0)) return 'the slot it was sent at isn\'t recorded, so where to look can\'t be known';
    const first = Number(await rpc.solanaRpc('minimumLedgerSlot', [], at));
    if (!(first >= 0) || first > Number(w.sent_slot)) return `our RPC node's ledger starts at slot ${first}, after the payout was sent (slot ${w.sent_slot}): it can't tell`;
    const st = (await rpc.solanaRpc('getSignatureStatuses', [[w.tx_hash], { searchTransactionHistory: true }], at))?.value?.[0];
    if (st) return 'the transaction is on the chain';
    return null;
  }
  if (w.nonce === null || w.nonce === undefined) return 'its nonce isn\'t known';
  const nonce = BigInt(w.nonce);
  // The nonce count first, at a block 12 deep, then the receipts: a transaction mined between the two can't slip through.
  const head = BigInt(await rpc.evmRpc(a.chain, 'eth_blockNumber', [], at));
  const deep = head > 12n ? head - 12n : 0n;
  const done = BigInt(await rpc.evmRpc(a.chain, 'eth_getTransactionCount', [w.from_address, ethers.toQuantity(deep)], at));
  if (done <= nonce) return `its nonce (${w.nonce}) is still open: it can be mined whenever the fee allows. Speed it up instead`;
  for (const hash of evmHashes(w)) {
    if (await rpc.evmRpc(a.chain, 'eth_getTransactionReceipt', [hash], at)) return `${hash} has a receipt`;
  }
  // And the transaction that did use its nonce, named by the owner from an explorer: from the payout wallet, at this
  // nonce, mined, and not one signed for this payout.
  const hex = String(replacedBy || '').toLowerCase();
  if (!/^0x[0-9a-f]{64}$/.test(hex)) return `name the transaction that used its nonce (${w.nonce}), from an explorer`;
  if (evmHashes(w).map(h => String(h).toLowerCase()).includes(hex)) return 'that is this payout\'s own transaction';
  const [other, receipt] = await Promise.all([rpc.evmRpc(a.chain, 'eth_getTransactionByHash', [hex], at), rpc.evmRpc(a.chain, 'eth_getTransactionReceipt', [hex], at)]);
  if (!other || !receipt) return `${hex} isn't a mined transaction`;
  if (String(other.from).toLowerCase() !== String(w.from_address).toLowerCase() || BigInt(other.nonce) !== nonce) return `${hex} isn't the payout wallet's transaction at nonce ${w.nonce}`;
  return null;
}

async function tick({ limit = 10 } = {}) {
  if (!env.databaseUrl) return { sent: 0 };
  if (await require('../admin/services').isPaused('referral_payouts')) return { paused: true };
  return db.tx(async c => {
    const { rows: [l] } = await c.query('SELECT pg_try_advisory_xact_lock($1) AS ok', [LOCK_ID]);
    if (!l.ok) return { busy: true };
    // Every payout on its way, oldest first (stuck ones are never failed, so a fixed window could starve the rest: RR2-B5).
    const { rows: sending } = await db.query(`SELECT * FROM referral_withdrawals WHERE status = 'sending' ORDER BY sent_at`);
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

module.exports = { ASSETS, minFor, configured, floats, tick, send, confirm, neverLanded, requestSpeedUp, canStillLand, maxFeeFor, setSigners, solTransferMessage, PayoutRefused, STUCK_MINUTES, _reset: () => { signers = { evm: null, solana: null }; solanaCached = null; } };
