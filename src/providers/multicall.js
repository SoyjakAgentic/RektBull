/**
 * Many read-only calls in one eth_call, through Multicall3 (deployed at the same address on every EVM chain
 * RektBull reads). Each call may fail on its own: its result is { ok: false } and the rest still answer.
 */
const { ethers } = require('ethers');
const rpc = require('./rpc');

const MULTICALL3 = '0xca11bde05977b3631167028862be2a173976ca11';
const MC = new ethers.Interface(['function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[] returnData)']);

/** Runs calls [{ target, iface, fn, args }] through Multicall3; each result is { ok, value }. */
async function multicall(chain, calls, { chunk = 150 } = {}) {
  const out = [];
  for (let i = 0; i < calls.length; i += chunk) {
    const part = calls.slice(i, i + chunk);
    const data = MC.encodeFunctionData('aggregate3', [part.map(c => ({ target: c.target, allowFailure: true, callData: c.iface.encodeFunctionData(c.fn, c.args) }))]);
    const raw = await rpc.evmRpc(chain, 'eth_call', [{ to: MULTICALL3, data }, 'latest']);
    const [results] = MC.decodeFunctionResult('aggregate3', raw);
    results.forEach((r, j) => {
      const c = part[j];
      if (!r.success || r.returnData === '0x') return out.push({ ok: false });
      try { out.push({ ok: true, value: c.iface.decodeFunctionResult(c.fn, r.returnData) }); } catch { out.push({ ok: false }); }
    });
  }
  return out;
}

module.exports = { multicall, MULTICALL3 };
