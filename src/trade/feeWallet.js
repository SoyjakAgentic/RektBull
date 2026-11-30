/**
 * Whether RektBull's EVM fee wallet (SWAP_FEE_WALLET_EVM) can receive a fee on a chain (docs/CHAINS.md, "The fee
 * wallet"). An ordinary account (a Ledger) exists on every EVM chain at once. A contract wallet (a Safe) exists
 * only on the chains it has been deployed to, even at the same address: a fee sent where it isn't deployed lands
 * at an address nobody can spend from until it is.
 *
 * So: when the fee wallet has contract code on any Trade desk chain, it's a contract wallet, and a chain where it
 * has none (or whose code couldn't be read) isn't ready. Buys there are refused, saying why; sales still go through,
 * without the fee, because a way out is never blocked. An EIP-7702 delegation (code 0xef0100…) is an ordinary
 * account. Each chain's code is read over RPC and kept for 10 minutes.
 */
const env = require('../config/env');
const rpc = require('../providers/rpc');

const TTL_MS = 10 * 60 * 1000;
const FAILED_TTL_MS = 60 * 1000; // a read that failed is asked again after a minute, not on every trade
const seen = new Map(); // `${chain}:${address}` -> { at, value: true (contract) | false (account) }
// Once seen as a contract on any chain, an address stays one: a later read that fails elsewhere can't make it an account.
const contracts = new Set();

async function isContractOn(chain, address) {
  const key = `${chain}:${address}`;
  const hit = seen.get(key);
  if (hit && Date.now() - hit.at < (hit.error ? FAILED_TTL_MS : TTL_MS)) { if (hit.error) throw hit.error; return hit.value; }
  let code;
  try {
    code = String(await rpc.evmRpc(chain, 'eth_getCode', [address, 'latest'], { timeout: 4000 }) || '0x').toLowerCase();
  } catch (error) {
    seen.set(key, { at: Date.now(), error });
    throw error;
  }
  const value = code.length > 2 && !code.startsWith('0xef0100');
  seen.set(key, { at: Date.now(), value });
  if (value) contracts.add(address);
  return value;
}

/** { ready, kind: 'none'|'account'|'contract', contract_on?, detail } for the fee wallet on this chain. */
async function status(chain) {
  const wallet = String(env.swapFeeWalletEvm || '').toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(wallet)) return { ready: true, kind: 'none', detail: 'no fee wallet is set, so no fee is charged' };
  const chains = Object.keys(require('./chains').TRADE_CHAINS);
  if (!chains.includes(chain)) chains.push(chain);
  const reads = await Promise.allSettled(chains.map(c => isContractOn(c, wallet)));
  const here = reads[chains.indexOf(chain)];
  const contractOn = chains.filter((c, i) => reads[i].status === 'fulfilled' && reads[i].value);
  if (here.status === 'fulfilled' && here.value) return { ready: true, kind: 'contract', contract_on: contractOn, detail: `the fee wallet is a contract deployed on ${chain}` };
  if (!contractOn.length && !contracts.has(wallet)) return { ready: true, kind: 'account', detail: 'the fee wallet is an ordinary account, which exists on every EVM chain' };
  return {
    ready: false, kind: 'contract', contract_on: contractOn,
    detail: here.status === 'rejected'
      ? `RektBull's fee wallet is a contract${contractOn.length ? ` (on ${contractOn.join(', ')})` : ''}, and whether it's deployed on ${chain} couldn't be read just now (${here.reason?.message || 'no answer'})`
      : `RektBull's fee wallet is a contract${contractOn.length ? ` (on ${contractOn.join(', ')})` : ''} that isn't deployed on ${chain} yet`,
  };
}

const reset = () => { seen.clear(); contracts.clear(); };

module.exports = { status, isContractOn, reset, TTL_MS };
