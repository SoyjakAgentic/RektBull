/**
 * A simulation of calls from a wallet (eth_simulateV1, every token moved and every approval given, even inside a
 * router call), and what it moves for that wallet. Find money simulates each claim with it before the user signs,
 * so its fee is a share of what the claim delivers (services/claims.js).
 */
const { ethers } = require('ethers');
const rpc = require('../providers/rpc');

const ETH_PSEUDO = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee'; // eth_simulateV1 reports native transfers from here
const TOPIC = {
  transfer: ethers.id('Transfer(address,address,uint256)'),
  approval: ethers.id('Approval(address,address,uint256)'),
  approvalForAll: ethers.id('ApprovalForAll(address,address,bool)'),
};
const lower = a => (typeof a === 'string' ? a.toLowerCase() : a);
const big = v => { try { return BigInt(v ?? 0); } catch { return 0n; } };

async function simulate(chain, from, calls) {
  const res = await rpc.evmRpc(chain, 'eth_simulateV1', [{
    blockStateCalls: [{ calls: calls.map(c => ({ from, to: c.to, data: c.data || '0x', ...(big(c.value) ? { value: ethers.toQuantity(big(c.value)) } : {}) })) }],
    traceTransfers: true, validation: false,
  }, 'latest'], { timeout: 6000 });
  return res?.[0]?.calls || [];
}

/** Net token movements for `from` from simulated logs, plus approvals given inside the calls. */
function readLogs(from, results) {
  const moves = {}; const nfts = []; const approvalsGiven = [];
  for (const r of results) {
    for (const l of r.logs || []) {
      const t0 = l.topics?.[0];
      const token = lower(l.address);
      if (t0 === TOPIC.transfer && l.topics.length === 3) {
        const a = lower('0x' + l.topics[1].slice(26)), b = lower('0x' + l.topics[2].slice(26)), v = big(l.data);
        if (a === from) { moves[token] = (moves[token] || 0n) - v; }
        if (b === from) { moves[token] = (moves[token] || 0n) + v; }
        if (a === from && b !== from) (moves.__to = moves.__to || []).push({ token, to: b, amount: v });
      } else if (t0 === TOPIC.transfer && l.topics.length === 4) {
        const a = lower('0x' + l.topics[1].slice(26)), b = lower('0x' + l.topics[2].slice(26));
        if (a === from || b === from) nfts.push({ token, id: big(l.topics[3]).toString(), direction: a === from ? 'out' : 'in', counterparty: a === from ? b : a });
      } else if (t0 === TOPIC.approval && l.topics.length === 3 && lower('0x' + l.topics[1].slice(26)) === from) {
        approvalsGiven.push({ kind: 'erc20', token, spender: lower('0x' + l.topics[2].slice(26)), amount: big(l.data) });
      } else if (t0 === TOPIC.approvalForAll && lower('0x' + l.topics[1].slice(26)) === from && big(l.data) === 1n) {
        approvalsGiven.push({ kind: 'nft_all', token, spender: lower('0x' + l.topics[2].slice(26)), amount: 0n });
      }
    }
  }
  const outgoing = moves.__to || [];
  delete moves.__to;
  return { moves, nfts, approvalsGiven, outgoing };
}

module.exports = { simulate, readLogs, TOPIC, ETH_PSEUDO };
