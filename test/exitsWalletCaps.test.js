/**
 * Exits within the wallet's own caps (second Opus audit, TS2-4): the exit watcher sells what the trading wallet lets
 * the router take now, its balance and its ERC-20 allowance to the router, or what is left of this period of the
 * token's Coinbase spend permission, and the rest at a later check. A read that fails leaves the amount to the trade's
 * own simulation.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { ethers } = require('ethers');

// The chain, as the exit watcher reads it: balances, allowances and spend-permission periods, per call.
const chain = { balance: 0n, allowance: 0n, spend: 0n, fail: null, calls: [] };
const ERC20 = new ethers.Interface(['function allowance(address owner, address spender) view returns (uint256)', 'function balanceOf(address owner) view returns (uint256)']);
const PERM = '(address account, address spender, address token, uint160 allowance, uint48 period, uint48 start, uint48 end, uint256 salt, bytes extraData)';
const SPM = new ethers.Interface([`function getCurrentPeriod(${PERM} spendPermission) view returns ((uint48 start, uint48 end, uint160 spend))`]);
const rpc = require('../src/providers/rpc');
rpc.evmRpc = async (name, method, [call]) => {
  assert.equal(method, 'eth_call');
  const sel = call.data.slice(0, 10);
  chain.calls.push({ to: call.to.toLowerCase(), sel });
  if (chain.fail === sel) throw new Error('the node did not answer');
  if (sel === ERC20.getFunction('balanceOf').selector) return ERC20.encodeFunctionResult('balanceOf', [chain.balance]);
  if (sel === ERC20.getFunction('allowance').selector) return ERC20.encodeFunctionResult('allowance', [chain.allowance]);
  if (sel === SPM.getFunction('getCurrentPeriod').selector) return SPM.encodeFunctionResult('getCurrentPeriod', [[1, 2, chain.spend]]);
  throw new Error(`unexpected call ${sel}`);
};
const { sellableNow } = require('../src/trade/exits');

const TOKEN = '0x' + '7a'.repeat(20);
const WALLET = '0x' + '11'.repeat(20);
const net = { name: 'base-sepolia', router: '0x' + 'ab'.repeat(20), spendPermissionManager: '0x' + 'cd'.repeat(20) };
const reset = s => Object.assign(chain, { balance: 0n, allowance: 0n, spend: 0n, fail: null, calls: [] }, s);

test('a MetaMask account or a Safe: no more than its balance and its approval to the router', async () => {
  const perm = { wallet_type: 'metamask', wallet: WALLET };
  reset({ balance: 1000n, allowance: 10_000n });
  assert.deepEqual(await sellableNow(net, perm, TOKEN, 990n), { amount: 990n, capped: null }, 'all of it');
  reset({ balance: 1000n, allowance: 667n });
  assert.deepEqual(await sellableNow(net, perm, TOKEN, 990n), { amount: 667n, capped: 'approval' }, 'what the approval allows now, the rest later');
  reset({ balance: 500n, allowance: 10_000n });
  assert.deepEqual(await sellableNow(net, perm, TOKEN, 990n), { amount: 500n, capped: null }, 'what the wallet still holds (the user moved some out)');
  reset({ balance: 1000n, allowance: 0n });
  assert.deepEqual(await sellableNow(net, { ...perm, wallet_type: 'safe' }, TOKEN, 990n), { amount: 0n, capped: 'approval' }, 'nothing: the exit waits, and the user is told');
  assert.ok(chain.calls.every(c => c.to === TOKEN), 'read from the token itself');
});

test('a Coinbase Smart Wallet: no more than what is left of the spend permission\'s current period', async () => {
  const sp = { account: WALLET, spender: net.router, token: TOKEN, allowance: '800', period: 86400, start: 1, end: 2, salt: '7', extraData: '0x' };
  const perm = { wallet_type: 'coinbase', wallet: WALLET, delegation: { spend_permissions: [sp] } };
  reset({ balance: 1000n, spend: 300n });
  assert.deepEqual(await sellableNow(net, perm, TOKEN, 990n), { amount: 500n, capped: 'period' }, 'the period refills: the rest at a later check');
  reset({ balance: 1000n, spend: 900n });
  assert.deepEqual(await sellableNow(net, perm, TOKEN, 990n), { amount: 0n, capped: 'period' });
  assert.ok(chain.calls.some(c => c.to === net.spendPermissionManager));
  reset({ balance: 1000n });
  assert.deepEqual(await sellableNow(net, { ...perm, delegation: { spend_permissions: [] } }, TOKEN, 990n), { amount: 0n, capped: 'approval' }, 'no permission for the token: nothing can be sold through it');
});

test('a read that fails leaves the amount to the trade\'s own simulation', async () => {
  reset({ balance: 1000n, fail: ERC20.getFunction('allowance').selector });
  assert.deepEqual(await sellableNow(net, { wallet_type: 'metamask', wallet: WALLET }, TOKEN, 990n), { amount: 990n, capped: null });
  reset({ fail: ERC20.getFunction('balanceOf').selector, allowance: 10_000n });
  assert.deepEqual(await sellableNow(net, { wallet_type: 'metamask', wallet: WALLET }, TOKEN, 990n), { amount: 990n, capped: null });
});
