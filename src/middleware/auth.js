const env = require('../config/env');
const { readToken } = require('../auth/siwe');

/**
 * Sets req.account from a Bearer token, if there is a valid one. A Telegram
 * Mini App token (scope 'telegram') counts only on its own routes.
 */
async function optionalAuth(req, _res, next) {
  try {
    const m = /^Bearer (.+)$/.exec(req.get('authorization') || '');
    let account = m ? readToken(m[1]) : null;
    if (account?.scope === 'telegram') {
      // The Telegram Mini App's token (telegram/webapp.js): its own routes only.
      if (!require('../telegram/webapp').allowed(req.method, req.path)) account = null;
    } else if (account?.scope) {
      account = null; // no other scope is issued
    }
    if (account) account = await current(account);
    req.account = account;
    next();
  } catch (err) { next(err); }
}

/**
 * The token checked against the account as stored now (sign-in audit SI-1, SI-2): a token can be up to 7 days older than
 * a link, an unlink or a block. A full session counts only while the wallet that signed it (`sw`) is still one of the
 * account's wallets, so unlinking a wallet whose key leaked signs out every session it made. A wallet blocked in the
 * admin panel (admin/accounts.js) signs out the account's sessions, whichever wallet they were made with. The wallets
 * the request sees are the account's now, never the token's.
 */
async function current(account) {
  const now = await require('../auth/siwe').wallets(account.id);
  if (!now) return null;
  const { isBlocked } = require('../admin/accounts');
  if ([account.wallet, account.solana_wallet, now.wallet, now.solana_wallet].some(w => w && isBlocked(w))) return null;
  if (!account.scope && !signerStillLinked(account.sw, now)) return null;
  return { ...account, wallet: now.wallet, solana_wallet: now.solana_wallet };
}
const signerStillLinked = (sw, now) => !!sw && ((!!now.wallet && String(sw).toLowerCase() === String(now.wallet).toLowerCase()) || (!!now.solana_wallet && sw === now.solana_wallet));

function requireAuth(req, res, next) {
  if (!req.account) return res.status(401).json({ error: 'sign_in_required', message: 'Sign in with your wallet first (POST /v1/auth/nonce).' });
  next();
}

/**
 * For features that act on an EVM wallet (EVM trading, permissions, yield):
 * an account signed in with only a Solana wallet is asked to link one.
 */
async function requireEvmWallet(req, res, next) {
  try {
    if (!req.account) return requireAuth(req, res, next);
    // The wallets as stored now: a session token can predate a link or an unlink.
    const now = await require('../auth/siwe').wallets(req.account.id);
    if (!now) return res.status(401).json({ error: 'sign_in_required', message: 'Sign in with your wallet first (POST /v1/auth/nonce).' });
    req.account = { ...req.account, wallet: now.wallet, solana_wallet: now.solana_wallet };
    if (!now.wallet) return res.status(409).json({ error: 'evm_wallet_required', message: 'This needs an EVM wallet (MetaMask, Coinbase Wallet, Rabby…). Link one to your account first: it only takes a signature.' });
    next();
  } catch (err) { next(err); }
}

/**
 * For a trade: the wallet of the chain named in the body. Solana trades need
 * the account's Solana wallet; every other chain its EVM wallet.
 */
async function requireTradeWallet(req, res, next) {
  if (String(req.body?.chain || '').toLowerCase() !== 'solana') return requireEvmWallet(req, res, next);
  try {
    if (!req.account) return requireAuth(req, res, next);
    const now = await require('../auth/siwe').wallets(req.account.id);
    if (!now) return res.status(401).json({ error: 'sign_in_required', message: 'Sign in with your wallet first (POST /v1/auth/nonce).' });
    req.account = { ...req.account, wallet: now.wallet, solana_wallet: now.solana_wallet };
    if (!now.solana_wallet) return res.status(409).json({ error: 'solana_wallet_required', message: 'Trading on Solana needs a Solana wallet (Phantom, Solflare, or MetaMask with Solana). Link one to your account first: it only takes a signature.' });
    next();
  } catch (err) { next(err); }
}

/** The account's wallets as stored now, for routes that work with either. */
async function currentWallets(req, res, next) {
  try {
    if (!req.account) return requireAuth(req, res, next);
    const now = await require('../auth/siwe').wallets(req.account.id);
    if (!now) return res.status(401).json({ error: 'sign_in_required', message: 'Sign in with your wallet first (POST /v1/auth/nonce).' });
    req.account = { ...req.account, wallet: now.wallet, solana_wallet: now.solana_wallet };
    next();
  } catch (err) { next(err); }
}

/**
 * An admin: a full session (not Telegram's) signed in by a wallet in ADMIN_WALLETS (`sw`, the wallet
 * that signed), never one merely linked to an admin's account (re-review RR-B3).
 */
const isAdmin = account => !!account && !account.scope && !!account.sw && env.adminWallets.includes(String(account.sw).toLowerCase());
function requireAdmin(req, res, next) {
  if (!isAdmin(req.account)) return res.status(403).json({ error: 'forbidden' });
  next();
}

/**
 * Changes in the admin panel, and linking or unlinking a wallet, need a wallet signature from the last 15 minutes: the
 * token's `sat` (set only by a signature: auth/siwe.js issueToken), never its issue time, which an unlink could renew
 * (referral audit, F3).
 */
const FRESH_SECONDS = 15 * 60;
const freshlySigned = account => !!account && !account.scope && account.sat > 0 && Date.now() / 1000 - account.sat <= FRESH_SECONDS;
function requireFreshAdmin(req, res, next) {
  if (!isAdmin(req.account)) return res.status(403).json({ error: 'forbidden' });
  if (!freshlySigned(req.account)) {
    return res.status(401).json({ error: 'sign_in_again', message: 'Sign in again with your wallet to make changes (an admin change needs a signature from the last 15 minutes).' });
  }
  next();
}
/**
 * Linking or unlinking a wallet (referral audit, F5), linking Telegram or switching on trading from it (sign-in
 * audit SI-3), and adding any other place the account's alerts go (an email address, a browser; web audit 2, WA-1):
 * a full session whose signature, from one of the account's wallets now (optionalAuth), is from the last 15 minutes.
 * A stolen session older than that can't give its holder a lasting hold on the account.
 */
function requireFreshSignIn(req, res, next) {
  if (!req.account) return requireAuth(req, res, next);
  if (!freshlySigned(req.account)) {
    return res.status(401).json({ error: 'sign_in_again', message: 'Sign in again with your wallet first: this change (linking a wallet, Telegram or an alert channel, or trading from Telegram) needs a signature from the last 15 minutes.' });
  }
  next();
}

module.exports = { optionalAuth, requireAuth, requireEvmWallet, requireTradeWallet, currentWallets, requireAdmin, requireFreshAdmin, requireFreshSignIn, isAdmin, FRESH_SECONDS };
