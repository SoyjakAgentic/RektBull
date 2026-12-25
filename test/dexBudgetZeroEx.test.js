/**
 * DEX Budgets through 0x (src/trade/dexBudgetZeroEx.js): a quote is used only when it's an AllowanceHolder call, with
 * no native coin, to the Settler 0x's registry names now, spending exactly this trade's token and amount, buying the
 * right token for the right recipient (a buy: the user's hold; a sale: the contract), and, for a buy, of a coin 0x
 * reports no transfer tax on.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { ethers } = require('ethers');
const zx = require('../src/trade/dexBudgetZeroEx');
const { ZEROEX, PARAMS, FEE_BPS } = require('../src/trade/dexBudgetParams');

const CONTRACT = '0x' + '55'.repeat(20);
const HOLD = '0x' + '40'.repeat(20);
const COIN = '0x' + 'c0'.repeat(20);
const WETH = PARAMS.base.wrapped.toLowerCase();
const SETTLER = '0x' + '5e'.repeat(20);
const REGISTRY = new ethers.Interface(['function ownerOf(uint256) view returns (address)']);

const provider = { call: async t => { assert.equal(t.to.toLowerCase(), ZEROEX.registry); assert.equal(REGISTRY.parseTransaction({ data: t.data }).args[0], 2n); return REGISTRY.encodeFunctionResult('ownerOf', [SETTLER]); } };

function stand(over = {}) {
  return {
    asked: [],
    async quote(q) {
      this.asked.push(q);
      const recipient = over.recipient || (q.recipient ?? q.taker);
      const settler = over.settler || SETTLER;
      const data = zx.SETTLER.encodeFunctionData('execute', [[recipient, over.buyToken || q.buyToken, 1n], ['0x'], ethers.ZeroHash]);
      return {
        buyAmount: 1000n, minBuyAmount: 900n, taxBps: over.taxBps || 0,
        transaction: { to: over.to || ZEROEX.allowanceHolder, value: over.value || '0', data: zx.AH.encodeFunctionData('exec', [settler, over.token || q.sellToken, over.amount ?? q.sellAmount, over.target || settler, data]) },
      };
    },
  };
}
const BUY = { chain: 'base', contract: CONTRACT, side: 'buy', coin: COIN, quote: WETH, amount: 990n, hold: HOLD, provider, slippageBps: 250 };
const SELL = { chain: 'base', contract: CONTRACT, side: 'sell', coin: COIN, quote: WETH, amount: 5000n, provider, slippageBps: 1500 };

test('a buy through 0x: a quote for what the contract trades (less the fee), the coins to the user\'s hold, the contract as taker', async () => {
  assert.equal(zx.buyToTrade(1000n), 1000n - 1000n * BigInt(FEE_BPS) / 10_000n);
  const z = stand();
  const got = await zx.quoteTrade({ ...BUY, zeroex: z });
  const { settlers, ...asked } = z.asked[0];
  assert.deepEqual(asked, { chainId: 8453, sellToken: WETH, buyToken: COIN, sellAmount: 990n, taker: CONTRACT, recipient: HOLD, slippageBps: 250, fundedInBatch: true });
  // 0x's own read-back of the quote (zeroex.js, TD-1) checks it against the Settler this chain's registry names.
  assert.deepEqual(await settlers(), [SETTLER]);
  assert.equal(got.settler, SETTLER);
  assert.deepEqual(zx.readSettlerCall(got.swapData), { recipient: HOLD, buyToken: COIN, minAmountOut: 1n, actions: 1 });
  // A sale: the proceeds to the contract (no recipient asked: the taker is the contract).
  const s = stand();
  const sold = await zx.quoteTrade({ ...SELL, zeroex: s });
  assert.deepEqual([s.asked[0].sellToken, s.asked[0].buyToken, s.asked[0].recipient], [COIN, WETH, undefined]);
  assert.equal(zx.readSettlerCall(sold.swapData).recipient, CONTRACT);
});

test('a 0x quote refused: not AllowanceHolder, native coin, another Settler, another token or amount, another recipient or token bought, a taxed coin', async () => {
  const refused = (over, re, req = BUY) => assert.rejects(zx.quoteTrade({ ...req, zeroex: stand(over) }), re);
  await refused({ to: '0x' + '0a'.repeat(20) }, /not its AllowanceHolder/);
  await refused({ value: '1' }, /native coin/);
  await refused({ settler: '0x' + '5f'.repeat(20) }, /another Settler than its registry names now/);
  await refused({ target: '0x' + '5f'.repeat(20) }, /another Settler than its registry names now/);
  await refused({ token: COIN }, /another token or amount/);
  await refused({ amount: 991n }, /another token or amount/);
  await refused({ recipient: CONTRACT }, /the 0x calldata pays 0x5555.*, not 0x4040/);
  await refused({ recipient: HOLD }, /pays .*, not 0x5555/, SELL);
  await refused({ buyToken: WETH }, /the 0x calldata buys/);
  await refused({ taxBps: 300 }, /3% transfer tax/);
  await zx.quoteTrade({ ...SELL, zeroex: stand({ taxBps: 300 }) }); // a sale still tries (simulated before it's sent)
  assert.throws(() => zx.readSettlerCall('0xdeadbeef'), /isn't a Settler execute call/);
  await assert.rejects(zx.quoteTrade({ ...BUY, chain: 'polygon', zeroex: stand() }), /no DEX Budgets on polygon/);
});
