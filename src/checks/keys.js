/**
 * The checks service's keys: the second key every DEX budget trade needs (docs/BUDGET_ORDERS.md, "Solana DEX pools and
 * launchpads" and "DEX pools"). A budget names its checker, and the order program (Solana) or RektBullDexBudgets (EVM)
 * refuses a buy or a sale on a DEX pool without the checker's signature of that trade, minutes before.
 *
 * - Solana: an Ed25519 key in Google Cloud KMS (EC_SIGN_ED25519, KMS_SOLANA_CHECKER_KEY_VERSION), the address budgets
 *   name as SOLANA_BUDGETS_CHECKER.
 * - EVM: a secp256k1 key in KMS (EC_SIGN_SECP256K1_SHA256, KMS_CHECKER_KEY_VERSION), the address budgets name as
 *   DEX_BUDGETS_CHECKER.
 *
 * Both are used only by the checks service (SERVICE_ROLE=checks), whose own service account alone has
 * roles/cloudkms.signer on them: not the trade service's, which holds the executors' keys. A checker key that is an
 * executor's is refused here, and by the program and the contract. Every signature is written to key_signatures first.
 *
 * Off mainnet only, throwaway keys may stand in: DEV_SOLANA_CHECKER_KEY (a 32-byte seed) when the RPC's chain isn't
 * Solana mainnet, DEV_CHECKER_KEY on a test network; both refused in production.
 */
const crypto = require('crypto');
const { ethers } = require('ethers');
const env = require('../config/env');
const db = require('../config/db');
const sx = require('../trade/solanaExecutor');
const { KmsSigner } = require('../trade/kmsSigner');
const { TESTNETS } = require('../trade/signers');

class CheckerRefused extends Error {}

let solanaCached = null;

/** The Solana checker: { address, sign(message, purpose) → 64-byte Ed25519 signature }. */
async function solanaChecker({ rpc = require('../providers/rpc') } = {}) {
  if (!solanaCached) {
    let signer;
    if (env.kmsSolanaCheckerKeyVersion) {
      signer = await sx.fromKms(env.kmsSolanaCheckerKeyVersion);
    } else if (env.devSolanaCheckerKey) {
      if (env.nodeEnv === 'production') throw new CheckerRefused('DEV_SOLANA_CHECKER_KEY is refused in production: use KMS_SOLANA_CHECKER_KEY_VERSION');
      const genesis = await rpc.solanaRpc('getGenesisHash', []);
      if (!genesis || genesis === sx.MAINNET_GENESIS) throw new CheckerRefused('DEV_SOLANA_CHECKER_KEY may only sign off mainnet (devnet or a local validator)');
      signer = sx.fromSeed(sx.seedOf(env.devSolanaCheckerKey));
    } else {
      throw new CheckerRefused('no Solana checker key is set (KMS_SOLANA_CHECKER_KEY_VERSION, or DEV_SOLANA_CHECKER_KEY off mainnet)');
    }
    if (env.solanaBudgetsChecker && signer.address !== env.solanaBudgetsChecker) {
      throw new CheckerRefused(`the checker key is ${signer.address}, but SOLANA_BUDGETS_CHECKER says ${env.solanaBudgetsChecker}: users' budgets name the latter`);
    }
    if (signer.address === env.solanaOrdersExecutor) throw new CheckerRefused('the checker key is the executor\'s: it must be a key of its own');
    solanaCached = signer;
  }
  const s = solanaCached;
  return {
    address: s.address,
    async sign(message, purpose) {
      const digest = crypto.createHash('sha256').update(Buffer.from(message)).digest('hex');
      if (env.databaseUrl) await db.query('INSERT INTO key_signatures (signer, digest, purpose) VALUES ($1, $2, $3)', [s.address, `0x${digest}`, purpose]);
      return s.sign(message);
    },
  };
}

const evmCached = new Map();

/** The EVM checker on chainId: { address, signDigest(digest, purpose) → 65-byte signature (hex) }. */
async function evmChecker(chainId) {
  const key = String(chainId);
  if (!evmCached.has(key)) {
    let signer;
    if (env.kmsCheckerKeyVersion) {
      signer = new KmsSigner({ keyVersion: env.kmsCheckerKeyVersion });
    } else if (env.devCheckerKey) {
      if (env.nodeEnv === 'production') throw new CheckerRefused('DEV_CHECKER_KEY is refused in production: use KMS_CHECKER_KEY_VERSION');
      if (!TESTNETS.has(Number(chainId))) throw new CheckerRefused(`DEV_CHECKER_KEY may only sign on test networks, not chain ${chainId}`);
      signer = new ethers.Wallet(env.devCheckerKey);
    } else {
      throw new CheckerRefused('no EVM checker key is set (KMS_CHECKER_KEY_VERSION, or DEV_CHECKER_KEY on a test network)');
    }
    const address = (await signer.getAddress()).toLowerCase();
    if (env.dexBudgetsChecker && address !== env.dexBudgetsChecker) {
      throw new CheckerRefused(`the checker key is ${address}, but DEX_BUDGETS_CHECKER says ${env.dexBudgetsChecker}: users' budgets name the latter`);
    }
    const executors = [env.memeBudgetsExecutor, env.memeOrdersExecutor, env.sessionKeyAddress].filter(Boolean).map(a => a.toLowerCase());
    if (executors.includes(address)) throw new CheckerRefused('the checker key is an executor\'s: it must be a key of its own');
    evmCached.set(key, { address, signer });
  }
  const { address, signer } = evmCached.get(key);
  return {
    address,
    async signDigest(digest, purpose) {
      if (env.databaseUrl) await db.query('INSERT INTO key_signatures (signer, digest, purpose) VALUES ($1, $2, $3)', [address, digest, purpose]);
      const sig = signer.signDigest ? await signer.signDigest(digest) : signer.signingKey.sign(digest);
      return ethers.Signature.from(sig).serialized;
    },
  };
}

module.exports = { solanaChecker, evmChecker, CheckerRefused, _reset: () => { solanaCached = null; evmCached.clear(); } };
