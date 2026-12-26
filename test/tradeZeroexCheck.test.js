/**
 * TD-1 (Trade desk audit, 25 December 2026): a firm 0x quote is read back before the wallet is asked to sign it
 * (zeroex.checkSwap): AllowanceHolder's exec lends exactly this trade's amount of the token sold to the Settler 0x's
 * registry names and calls it; the Settler pays the user's wallet the token asked for, at least the minimum shown,
 * itself within the user's slippage; native coin only on a sale of it, exactly the amount sold; and the approval is the
 * amount RektBull asked to sell. Each refused case is an answer a compromised or spoofed 0x API could give.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { ethers } = require('ethers');

Object.assign(process.env, { TRADING_ENABLED: 'true', JWT_SECRET: 'test-secret', ZEROEX_API_KEY: 'test' });

const AH = '0x0000000000001ff3684f28c67538d4d072c22734';
const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const NATIVE = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
const TOKEN = '0x' + '7a'.repeat(20);
const WALLET = '0x' + '11'.repeat(20);
const ATTACKER = '0x' + 'a7'.repeat(20);
const SETTLER = '0x' + '5e'.repeat(20); // stands in for the Settler 0x's registry names

const AHI = new ethers.Interface(['function exec(address operator, address token, uint256 amount, address target, bytes data) payable returns (bytes)']);
const SETI = new ethers.Interface(['function execute((address recipient, address buyToken, uint256 minAmountOut) slippage, bytes[] actions, bytes32 zid) payable returns (bool)']);
const ERC20 = new ethers.Interface(['function approve(address spender, uint256 amount) returns (bool)']);
const settlerCall = (recipient, buyToken, minOut) => SETI.encodeFunctionData('execute', [[recipient, buyToken, minOut], [], ethers.ZeroHash]);
const exec = ({ operator = SETTLER, token = USDC, amount, target = SETTLER, data }) => AHI.encodeFunctionData('exec', [operator, token, amount, target, data]);

const zeroex = require('../src/trade/zeroex');
const { walletCalls } = require('../src/trade/calls');
zeroex.setSettlers(async () => [SETTLER, '0x' + '5f'.repeat(20)]); // the registry's current and previous Settler

// What rules.prepare does for a buy of $100 of TOKEN with USDC: quote, then plan.quote = that quote.
async function planFrom(answer, { sellToken = USDC, sellAmount = 100_000_000n } = {}) {
  zeroex.setTransport(async (path, params) => ({
    liquidityAvailable: true, sellAmount: params.sellAmount, buyAmount: '1000000', minBuyAmount: '990000',
    tokenMetadata: { buyToken: { buyTaxBps: '0', sellTaxBps: '0' } }, ...answer(params),
  }));
  const q = await zeroex.quote({ chainId: 8453, sellToken, buyToken: TOKEN, sellAmount, taker: WALLET, slippageBps: 100, fee: null });
  return { chain: 'base', wallet: WALLET, side: 'buy', token: TOKEN, baseToken: { address: sellToken }, quote: q };
}
const refused = err => err.isTradeBlocked === true;

test('TD-1: a firm 0x quote is read back before the wallet is asked to sign it', async t => {
  await t.test('an honest answer is used: the exact approval, the exec to the Settler, the coins to the wallet', async () => {
    const plan = await planFrom(params => ({
      issues: { allowance: { spender: AH } },
      transaction: { to: AH, value: '0', data: exec({ amount: BigInt(params.sellAmount), data: settlerCall(WALLET, TOKEN, 990000n) }) },
    }));
    const out = walletCalls(plan);
    assert.deepEqual(out.calls.map(c => c.step), ['approve', 'swap']);
    assert.equal(ERC20.decodeFunctionData('approve', out.calls[0].data)[1], 100_000_000n);
  });

  await t.test('the previous Settler (0x moving to a new one) is accepted too', async () => {
    const prev = '0x' + '5f'.repeat(20);
    await planFrom(params => ({ transaction: { to: AH, value: '0', data: exec({ operator: prev, target: prev, amount: BigInt(params.sellAmount), data: settlerCall(WALLET, TOKEN, 990000n) }) } }));
  });

  await t.test('an exec that lends the user\'s USDC to another contract, or lends to one and calls another, is refused', async () => {
    for (const [operator, target] of [[ATTACKER, ATTACKER], [SETTLER, ATTACKER], [ATTACKER, SETTLER]]) {
      await assert.rejects(planFrom(params => ({ transaction: { to: AH, value: '0', data: exec({ operator, target, amount: BigInt(params.sellAmount), data: settlerCall(WALLET, TOKEN, 990000n) }) } })), refused, `${operator} / ${target}`);
    }
  });

  await t.test('a Settler call that pays someone else, buys another token, or accepts less than shown is refused', async () => {
    for (const [what, inner] of [
      ['recipient', settlerCall(ATTACKER, TOKEN, 990000n)],
      ['buyToken', settlerCall(WALLET, '0x' + '0b'.repeat(20), 990000n)],
      ['nothing back', settlerCall(WALLET, TOKEN, 0n)],
      ['one unit back', settlerCall(WALLET, TOKEN, 1n)],
      ['not a Settler call', '0xdeadbeef'],
    ]) {
      await assert.rejects(planFrom(params => ({ transaction: { to: AH, value: '0', data: exec({ amount: BigInt(params.sellAmount), data: inner }) } })), refused, what);
    }
  });

  await t.test('a minimum shown that is under the user\'s slippage is refused', async () => {
    await assert.rejects(planFrom(params => ({ minBuyAmount: '1', transaction: { to: AH, value: '0', data: exec({ amount: BigInt(params.sellAmount), data: settlerCall(WALLET, TOKEN, 1n) }) } })), refused);
  });

  await t.test('an answer selling another amount or token than asked is refused, and the approval is always the amount asked', async () => {
    const asked = 100_000_000n;
    await assert.rejects(planFrom(params => ({
      sellAmount: String(BigInt(params.sellAmount) * 1000n),
      transaction: { to: AH, value: '0', data: exec({ amount: BigInt(params.sellAmount) * 1000n, data: settlerCall(WALLET, TOKEN, 990000n) }) },
    }), { sellAmount: asked }), refused, '0x names $100,000 for a $100 trade');
    await assert.rejects(planFrom(params => ({ transaction: { to: AH, value: '0', data: exec({ amount: BigInt(params.sellAmount) * 1000n, data: settlerCall(WALLET, TOKEN, 990000n) }) } }), { sellAmount: asked }), refused, 'exec lends 1000x');
    await assert.rejects(planFrom(params => ({ transaction: { to: AH, value: '0', data: exec({ token: ATTACKER, amount: BigInt(params.sellAmount), data: settlerCall(WALLET, TOKEN, 990000n) }) } }), { sellAmount: asked }), refused, 'exec lends another token');
  });

  await t.test('an ETH sale sends exactly the ETH asked to sell, and a token sale none', async () => {
    const asked = ethers.parseEther('0.1');
    await assert.rejects(planFrom(() => ({ transaction: { to: AH, value: ethers.parseEther('100').toString(), data: exec({ token: NATIVE, amount: asked, data: settlerCall(WALLET, TOKEN, 990000n) }) } }), { sellToken: NATIVE, sellAmount: asked }), refused, '100 ETH for 0.1');
    const ok = await planFrom(() => ({ transaction: { to: AH, value: asked.toString(), data: exec({ token: NATIVE, amount: asked, data: settlerCall(WALLET, TOKEN, 990000n) }) } }), { sellToken: NATIVE, sellAmount: asked });
    assert.equal(BigInt(walletCalls(ok).calls.find(c => c.step === 'swap').value), asked);
    await assert.rejects(planFrom(params => ({ transaction: { to: AH, value: '1', data: exec({ amount: BigInt(params.sellAmount), data: settlerCall(WALLET, TOKEN, 990000n) }) } })), refused, 'ETH with a USDC sale');
  });

  await t.test('a transaction to anything but AllowanceHolder, or a registry that can\'t be read, is refused', async () => {
    await assert.rejects(planFrom(params => ({ transaction: { to: SETTLER, value: '0', data: exec({ amount: BigInt(params.sellAmount), data: settlerCall(WALLET, TOKEN, 990000n) }) } })), refused);
    const was = zeroex.setSettlers(async () => { throw new zeroex.TradeBlocked('registry unreadable'); });
    try {
      await assert.rejects(planFrom(params => ({ transaction: { to: AH, value: '0', data: exec({ amount: BigInt(params.sellAmount), data: settlerCall(WALLET, TOKEN, 990000n) }) } })), refused);
    } finally { zeroex.setSettlers(was); }
  });
});
