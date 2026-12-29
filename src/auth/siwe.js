/**
 * Sign in with your wallet (EIP-4361, "Sign-In with Ethereum").
 *
 * The server writes the whole message and stores it; the wallet signs that
 * exact text, and the server checks the signature against what it stored.
 * Nothing the client sends back is parsed, so a tampered message can't get
 * through: it simply won't match.
 *
 * Plain wallets (EOAs) sign with their key. Smart-contract wallets that are
 * already deployed (a Coinbase Smart Wallet, a MetaMask smart account) are
 * checked onchain with EIP-1271's isValidSignature, on the chain named in the
 * message; ones not deployed yet (a new Coinbase Smart Wallet) with EIP-6492
 * (see erc6492.js). A Safe is linked by one of its owners instead, who signs in with
 * their own wallet (trade/permissions.js checks they own the Safe).
 *
 * Solana wallets sign in the same way (siws.js). An account has an EVM wallet,
 * a Solana wallet, or both: it signs in with either, and links the other by
 * signing a link message with it while signed in. Accounts are never merged.
 */
const crypto = require('crypto');
const { ethers } = require('ethers');
const jwt = require('jsonwebtoken');
const env = require('../config/env');
const db = require('../config/db');
const { ident, fixed } = require('../lib/sqlText'); // names and picked SQL pieces, only from fixed lists
const erc6492 = require('./erc6492');
const siws = require('./siws');
const base58 = require('../lib/base58');
const walletChange = require('./walletChange');

const CHALLENGE_MINUTES = 10;
const SESSION_DAYS = 7;

function buildMessage({ address, chainId = 1, nonce, issuedAt, expiresAt, domain = env.siweDomain, uri = env.siweUri }) {
  return [
    `${domain} wants you to sign in with your Ethereum account:`,
    ethers.getAddress(address),
    '',
    'Sign in to RektBull. This signature only proves you own this wallet: it does not move funds or approve anything.',
    '',
    `URI: ${uri}`,
    'Version: 1',
    `Chain ID: ${chainId}`,
    `Nonce: ${nonce}`,
    `Issued At: ${issuedAt.toISOString()}`,
    `Expiration Time: ${expiresAt.toISOString()}`,
  ].join('\n');
}

/** True when signature is wallet's signature of message. */
function signedBy(message, signature, wallet) {
  try {
    return ethers.verifyMessage(message, signature).toLowerCase() === String(wallet).toLowerCase();
  } catch {
    return false;
  }
}

const ERC1271 = new ethers.Interface(['function isValidSignature(bytes32 hash, bytes signature) view returns (bytes4)']);
const ERC1271_MAGIC = '0x1626ba7e';
/** Chain ids RektBull can check a smart-wallet signature on, and their RPC names. */
const SIGNIN_CHAINS = { 1: 'ethereum', 8453: 'base', 84532: 'base-sepolia', 42161: 'arbitrum', 10: 'optimism', 137: 'polygon', 56: 'bsc' };
// Testnets: anyone can deploy anything there, so in production a smart wallet is never proven on one (final review, FR-B4).
const TESTNETS = new Set([84532]);
/** The chain id a message names. */
const chainOf = message => Number(/\nChain ID: (\d+)\n/.exec(message)?.[1]);

/**
 * True when the smart wallet accepts signature for message, on the message's
 * chain: EIP-1271 if it's deployed, EIP-6492 if it isn't yet (a new Coinbase
 * Smart Wallet). Both are read-only calls.
 */
async function signedByContract(message, signature, wallet) {
  const chainId = chainOf(message);
  const chain = SIGNIN_CHAINS[chainId];
  if (!chain || (env.nodeEnv === 'production' && TESTNETS.has(chainId))) return false;
  const { evmRpc } = require('../providers/rpc');
  const hash = ethers.hashMessage(message);
  const wrapped = erc6492.isWrapped(signature) ? erc6492.unwrap(signature) : null;
  if (erc6492.isWrapped(signature) && !wrapped) return false;
  try {
    const code = await evmRpc(chain, 'eth_getCode', [wallet, 'latest']);
    const deployed = code && code !== '0x';
    if (!deployed) {
      if (!wrapped) return false;
      const raw = await evmRpc(chain, 'eth_call', [{ data: erc6492.checkCallData(wallet, hash, wrapped) }, 'latest']);
      return String(raw).toLowerCase() === '0x01';
    }
    // Deployed since it signed: its wrapper is no longer needed; check the signature inside.
    const sig = wrapped ? wrapped.signature : signature;
    const raw = await evmRpc(chain, 'eth_call', [{ to: wallet, data: ERC1271.encodeFunctionData('isValidSignature', [hash, sig]) }, 'latest']);
    return String(raw).slice(0, 10).toLowerCase() === ERC1271_MAGIC;
  } catch {
    return false;
  }
}

const challengeError = msg => Object.assign(new Error(msg), { status: 400 });
const KINDS = ['evm', 'solana'];
/** The account's column for a kind of wallet. */
const COLUMN = { evm: 'wallet', solana: 'solana_wallet' };
const LINKED = { evm: 'wallet_linked_at', solana: 'solana_linked_at' };

/**
 * A message to sign: to sign in (no linkAccountId) or to link this wallet to
 * that signed-in account. kind 'evm' (Sign-In with Ethereum) or 'solana'.
 */
async function createChallenge({ address, chainId, kind = 'evm', linkAccountId = null }) {
  if (!KINDS.includes(kind)) throw challengeError("kind must be 'evm' or 'solana'");
  const now = new Date();
  const expiresAt = new Date(now.getTime() + CHALLENGE_MINUTES * 60 * 1000);
  const id = crypto.randomUUID();
  const nonce = crypto.randomBytes(12).toString('hex');
  let message, wallet;
  if (kind === 'solana') {
    if (!base58.isSolanaAddress(address)) throw challengeError('address must be a Solana wallet address');
    wallet = address;
    message = siws.buildMessage({ address, nonce, issuedAt: now, expiresAt, statement: linkAccountId ? siws.STATEMENTS.link : siws.STATEMENTS.signIn });
  } else {
    if (!ethers.isAddress(address)) throw challengeError('address must be a wallet address');
    wallet = address.toLowerCase();
    message = buildMessage({ address, chainId: Number(chainId) || 1, nonce, issuedAt: now, expiresAt });
    if (linkAccountId) message = message.replace('Sign in to RektBull.', 'Link this wallet to your RektBull account.');
  }
  await db.query('INSERT INTO siwe_challenges (id, wallet, message, expires_at, kind, link_account_id) VALUES ($1, $2, $3, $4, $5, $6)', [id, wallet, message, expiresAt, kind, linkAccountId]);
  return { challenge_id: id, kind, message, expires_at: expiresAt.toISOString() };
}

const present = a => ({ id: a.id, wallet: a.wallet || null, solana_wallet: a.solana_wallet || null });

/**
 * A session token. `sat` is when the account's wallet signed in, and `sw` is the wallet that signed: only a sign-in
 * sets them. The admin panel's changes and linking or unlinking a wallet need `sat` within 15 minutes, and admin rights
 * need `sw` to be one of ADMIN_WALLETS (referral audit F3, F5; re-review RR-B3: a wallet merely linked to an admin's
 * account isn't an admin). A token re-issued after a link or an unlink keeps the caller's `sat`, `sw` and expiry, so
 * neither can renew a session or make it fresh.
 */
function issueToken(account, { signedAt = Math.floor(Date.now() / 1000), signer, exp = null } = {}) {
  if (!env.jwtSecret) throw new Error('JWT_SECRET is not set');
  // The signer only as given (a sign-in names it; a link or unlink keeps the session's, or none). Undefined (a direct
  // call, as tests make) takes the account's wallet; a session that had none never gains one (second re-review RR2-B3).
  const sw = signer === undefined ? (account.wallet || account.solana_wallet || null) : signer;
  const payload = { sub: String(account.id), wallet: account.wallet || null, ...(account.solana_wallet ? { sol: account.solana_wallet } : {}), sat: signedAt, ...(sw ? { sw } : {}) };
  return exp ? jwt.sign({ ...payload, exp }, env.jwtSecret) : jwt.sign(payload, env.jwtSecret, { expiresIn: `${SESSION_DAYS}d` });
}
/** The caller's session, kept as it is on a token re-issued without a sign-in (a link or an unlink). */
const kept = (session = {}) => ({ signedAt: session.sat || 0, signer: session.sw || null, exp: session.exp || null });

const blocked = async a => {
  const settings = require('../admin/settings');
  for (const w of [a.wallet, a.solana_wallet].filter(Boolean)) if (await settings.read(`blocked:${String(w).toLowerCase()}`)) return true;
  return false;
};

/** Locks the challenge, checks it's live and of the right purpose, and checks the signature. */
async function useChallenge(c, challengeId, linkAccountId, sig) {
  const { rows } = await c.query('SELECT * FROM siwe_challenges WHERE id = $1 FOR UPDATE', [challengeId]);
  const ch = rows[0];
  const expired = Object.assign(new Error(linkAccountId ? 'This link request has expired; start again' : 'This sign-in request has expired; start again'), { status: 401 });
  if (!ch || ch.used_at || new Date(ch.expires_at) <= new Date()) throw expired;
  // A sign-in challenge can't link a wallet, and a link challenge is only for the account that asked for it.
  if (String(ch.link_account_id || '') !== String(linkAccountId || '')) throw expired;
  let contractChain = null;
  let ok = ch.kind === 'solana' ? siws.signedBy(ch.message, sig, ch.wallet) : signedBy(ch.message, sig, ch.wallet);
  if (!ok && ch.kind === 'evm' && await signedByContract(ch.message, sig, ch.wallet)) { ok = true; contractChain = chainOf(ch.message); }
  if (!ok) throw Object.assign(new Error('The signature does not match this request'), { status: 401 });
  await c.query('UPDATE siwe_challenges SET used_at = now() WHERE id = $1', [challengeId]);
  return { ...ch, contractChain };
}

/**
 * A smart wallet signs in only on the chain it was first proven on for its account (final review, FR-B4): the same
 * address on another chain can be someone else's contract. The first proof records the chain.
 */
async function pinContractChain(c, accountId, chainId) {
  if (!chainId) return;
  const { rows: [a] } = await c.query('UPDATE accounts SET contract_chain_id = COALESCE(contract_chain_id, $2) WHERE id = $1 RETURNING contract_chain_id', [accountId, chainId]);
  if (Number(a.contract_chain_id) !== Number(chainId)) {
    throw Object.assign(new Error(`This smart wallet's account signs in on chain ${a.contract_chain_id}: switch your wallet to that chain and sign again.`), { status: 401, code: 'wrong_chain' });
  }
}

/** Checks the signature, uses the challenge up, and returns a session token. */
async function verifyChallenge({ challengeId, signature: sig }) {
  return db.tx(async c => {
    const ch = await useChallenge(c, challengeId, null, sig);
    const col = ident(COLUMN[ch.kind], COLUMN);
    const { rows: [account] } = await c.query(
      `INSERT INTO accounts (${col}, ${ident(LINKED[ch.kind], LINKED)}) VALUES ($1, now()) ON CONFLICT (${col}) DO UPDATE SET ${col} = EXCLUDED.${col} RETURNING id, wallet, solana_wallet`,
      [ch.wallet],
    );
    // Blocking either of an account's wallets blocks the account.
    if (await blocked(account)) throw Object.assign(new Error('This wallet can\'t sign in to RektBull.'), { status: 403 });
    await pinContractChain(c, account.id, ch.contractChain);
    return { token: issueToken(account, { signer: ch.wallet }), account: present(account) };
  });
}

/**
 * Links the wallet that signed the link challenge to the signed-in account.
 * Refused if the account already has another wallet of that kind, or the
 * wallet is another account's (accounts aren't merged: sign in with it instead).
 */
async function linkWallet({ accountId, challengeId, signature: sig, session = {} }) {
  const keep = kept(session);
  const out = await db.tx(async c => {
    const ch = await useChallenge(c, challengeId, accountId, sig);
    const col = ident(COLUMN[ch.kind], COLUMN);
    const { rows: [me] } = await c.query('SELECT id, wallet, solana_wallet FROM accounts WHERE id = $1 FOR UPDATE', [accountId]);
    if (!me) throw Object.assign(new Error('No such account'), { status: 404 });
    const label = ch.kind === 'solana' ? 'Solana' : 'EVM';
    if (me[col] === ch.wallet) return { token: issueToken(me, keep), account: present(me), already_linked: true };
    if (me[col]) throw Object.assign(new Error(`This account already has a ${label} wallet (${me[col]}). Unlink it first to link another.`), { status: 409, code: 'already_linked' });
    const { rows: other } = await c.query(`SELECT id FROM accounts WHERE ${col} = $1`, [ch.wallet]);
    if (other.length) throw Object.assign(new Error(`That wallet already has its own RektBull account. Sign in with it to use that account; accounts aren't merged.`), { status: 409, code: 'wallet_has_account' });
    if (await blocked({ [col]: ch.wallet })) throw Object.assign(new Error('This wallet can\'t be used on RektBull.'), { status: 403 });
    // When it was linked: a wallet linked in the last REFERRAL_NEW_WALLET_HOURS can't receive a referral withdrawal.
    // A new EVM wallet: the chain it was proven on, if it's a smart wallet (none for a key's own signature).
    const pin = fixed(ch.kind === 'evm' ? ', contract_chain_id = $3' : '', ['', ', contract_chain_id = $3']);
    const { rows: [account] } = await c.query(`UPDATE accounts SET ${col} = $2, ${ident(LINKED[ch.kind], LINKED)} = now()${pin} WHERE id = $1 RETURNING id, wallet, solana_wallet`,
      ch.kind === 'evm' ? [accountId, ch.wallet, ch.contractChain] : [accountId, ch.wallet]);
    return { token: issueToken(account, keep), account: present(account), linked: { me, label, wallet: ch.wallet } };
  });
  // The owner is told, on every channel they set up (referral audit, F5: a stolen session linking its own wallet),
  // once the link is saved: the alert's deliveries are queued from another connection (re-review RR-B1).
  if (out.linked) {
    const { me, label, wallet } = out.linked;
    delete out.linked;
    await linkedAlert(me, label, wallet).catch(err => require('../config/logger').warn('a wallet-link alert failed', { account: accountId, error: err.message }));
  }
  return out;
}

// Critical, so no channel's minimum severity holds it back (sign-in audit SI-4).
async function linkedAlert(me, label, wallet) {
  const { rows } = await db.query(
    `INSERT INTO monitor_alerts (account_id, wallet, kind, severity, title, detail, dedupe_key)
     VALUES ($1, $2, 'wallet_linked', 'critical', $3, $4, $5) ON CONFLICT (account_id, dedupe_key) DO NOTHING RETURNING id`,
    [me.id, me.wallet || me.solana_wallet, `A ${label} wallet was linked to your RektBull account`,
      JSON.stringify({ reasons: [{ text: `${wallet} can now sign in to your account and receive its referral withdrawals (after 48 hours). If this wasn't you, sign in and unlink it, and contact support.`, source: 'RektBull account' }] }),
      `wallet_linked:${wallet}:${Date.now()}`],
  );
  if (rows.length) await require('../alerts/dispatch').enqueue([rows[0].id]).catch(() => {});
}

/**
 * Removes the account's wallet of one kind; refused when it's the only wallet the account has. No wallet signs an
 * unlink, so the token it returns keeps the caller's `sat` and expiry (`session`: { sat, exp }).
 */
async function unlinkWallet({ accountId, kind, session = {}, confirmEnds = null }) {
  const keep = kept(session);
  if (!KINDS.includes(kind)) throw challengeError("kind must be 'evm' or 'solana'");
  return db.tx(async c => {
    const { rows: [me] } = await c.query('SELECT id, wallet, solana_wallet FROM accounts WHERE id = $1 FOR UPDATE', [accountId]);
    if (!me) throw Object.assign(new Error('No such account'), { status: 404 });
    const col = ident(COLUMN[kind], COLUMN);
    const other = COLUMN[kind === 'evm' ? 'solana' : 'evm'];
    if (!me[col]) return { token: issueToken(me, keep), account: present(me) };
    if (!me[other]) throw Object.assign(new Error('This is the only wallet on the account, so it can\'t be unlinked: it\'s how you sign in.'), { status: 409, code: 'only_wallet' });
    // A session counts only while the wallet that signed it in is the account's (middleware/auth.js, sign-in audit SI-1),
    // so a wallet can't unlink itself: the session would end with it. The other wallet's sign-in unlinks it.
    const signer = String(keep.signer || '');
    if (signer && (kind === 'evm' ? signer.toLowerCase() === String(me[col]).toLowerCase() : signer === me[col])) {
      throw Object.assign(new Error(`You're signed in with this wallet, so it can't unlink itself. Sign in with your other wallet (${me[other]}) first, then unlink this one.`), { status: 409, code: 'signed_in_with_it' });
    }
    // The automatic trading the EVM wallet approved ends with it (auth/walletChange.js, OPEN_ITEMS 9), and, either kind,
    // the Telegram chats its sessions linked and the "Trade from Telegram" they switched on (sign-in audit follow-up):
    // asked first.
    const automatic = kind === 'evm' ? await walletChange.whatEnds(c, accountId) : [];
    const tg = await walletChange.telegramEnds(c, accountId, kind, me[col]);
    const ends = [...automatic, ...tg.out];
    // The answer counts only for what the page showed: this wallet, and this list (#214 review). Anything else (another
    // wallet linked since, more turned on since) is asked again.
    const confirm = { wallet: kind === 'evm' ? String(me[col]).toLowerCase() : String(me[col]), ends };
    const answered = confirmEnds && typeof confirmEnds === 'object' ? String(confirmEnds.wallet || '') : '';
    const agreed = !!answered && (kind === 'evm' ? answered.toLowerCase() : answered) === confirm.wallet
      && Array.isArray(confirmEnds.ends) && JSON.stringify(confirmEnds.ends) === JSON.stringify(ends);
    if (ends.length && !agreed) {
      const venues = automatic.length ? ' To remove RektBull\'s key on those venues too, stop each one on its page first, while this wallet is still linked. Positions and orders already on those venues stay in that wallet\'s accounts there.' : '';
      throw Object.assign(new Error(`Unlinking this wallet ends ${listed(ends)}: RektBull stops using ${ends.length === 1 ? 'it' : 'them'} at once.${venues} Unlink anyway?`),
        { status: 409, code: 'ends_automatic', ends, confirm });
    }
    let ended;
    if (automatic.length) ended = await walletChange.end(c, accountId);
    if (tg.out.length) ended = { ...(ended || {}), ...(await walletChange.endTelegram(c, accountId, tg)) };
    const { rows: [account] } = await c.query(`UPDATE accounts SET ${col} = NULL${kind === 'evm' ? ', contract_chain_id = NULL' : ''} WHERE id = $1 RETURNING id, wallet, solana_wallet`, [accountId]);
    return { token: issueToken(account, keep), account: present(account), ...(ended ? { ended } : {}) };
  });
}

const listed = xs => (xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}`);

/** The account's wallets as stored now (a token can be older than a link or unlink). */
async function wallets(accountId) {
  const { rows: [a] } = await db.query('SELECT id, wallet, solana_wallet FROM accounts WHERE id = $1', [accountId]);
  return a ? present(a) : null;
}

function readToken(token) {
  if (!env.jwtSecret) return null;
  try {
    const p = jwt.verify(token, env.jwtSecret);
    return { id: Number(p.sub), wallet: p.wallet || null, solana_wallet: p.sol || null, iat: p.iat, sat: p.sat || null, sw: p.sw || null, exp: p.exp, ...(p.scope ? { scope: p.scope, jti: p.jti } : {}), ...(p.tg ? { tg: p.tg } : {}) };
  } catch {
    return null;
  }
}

module.exports = { buildMessage, signedBy, signedByContract, createChallenge, verifyChallenge, linkWallet, unlinkWallet, wallets, readToken, issueToken };
