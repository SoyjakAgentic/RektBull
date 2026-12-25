/**
 * TD-1 (audit, Trade desk): the EVM swap the user's wallet signs is 0x's transaction, verbatim. calls.js checks only
 * that it's addressed to AllowanceHolder and that an approval names AllowanceHolder; nothing reads the exec call
 * (operator, token, amount, target) or the Settler's execute inside it (recipient, buyToken, minAmountOut), and the
 * approval's amount and an ETH sale's value come from 0x's response, not from the amount RektBull asked to sell.
 *
 * Each case below is a 0x answer a compromised or spoofed 0x API (or a man in the middle of it) could give. The
 * safe behaviour asserted: walletCalls refuses it, or the approval is exactly the amount RektBull asked to sell.
 * src/trade/dexBudgetZeroEx.js quoteTrade already makes these checks for DEX Budgets' 0x trades.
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

const zeroex = require('../../src/trade/zeroex');
const { walletCalls } = require('../../src/trade/calls');

// What rules.prepare does for a buy of $100 of TOKEN with USDC: quote, then plan.quote = that quote.
async function planFrom(answer, { sellToken = USDC, sellAmount = 100_000_000n } = {}) {
  zeroex.setTransport(async (path, params) => ({
    liquidityAvailable: true, sellAmount: params.sellAmount, buyAmount: '1000000', minBuyAmount: '990000',
    tokenMetadata: { buyToken: { buyTaxBps: '0', sellTaxBps: '0' } }, ...answer(params),
  }));
  const q = await zeroex.quote({ chainId: 8453, sellToken, buyToken: TOKEN, sellAmount, taker: WALLET, slippageBps: 100, fee: null });
  return { chain: 'base', wallet: WALLET, side: 'buy', token: TOKEN, baseToken: { address: sellToken }, quote: q };
}

test('TD-1: 0x calldata is checked before the wallet is asked to sign it', async t => {
  await t.test('control: an honest 0x answer is accepted (exact approval, exec to the Settler, coins to the wallet)', async () => {
    const plan = await planFrom(params => ({
      issues: { allowance: { spender: AH } },
      transaction: { to: AH, value: '0', data: exec({ amount: BigInt(params.sellAmount), data: settlerCall(WALLET, TOKEN, 990000n) }) },
    }));
    const out = walletCalls(plan);
    assert.deepEqual(out.calls.map(c => c.step), ['approve', 'swap']);
    assert.equal(ERC20.decodeFunctionData('approve', out.calls[0].data)[1], 100_000_000n);
  });

  await t.test('an exec that lends the user\'s USDC to an attacker\'s contract and calls it is refused', async () => {
    const plan = await planFrom(params => ({
      issues: { allowance: { spender: AH } },
      // AllowanceHolder lends `amount` of `token` from the wallet to `operator`, then calls `target`: here the attacker,
      // whose contract transferFroms the USDC to itself.
      transaction: { to: AH, value: '0', data: exec({ operator: ATTACKER, target: ATTACKER, amount: BigInt(params.sellAmount), data: '0x' }) },
    }));
    assert.throws(() => walletCalls(plan), err => err.isTradeBlocked,
      'walletCalls accepted an AllowanceHolder exec whose operator and target are not 0x\'s Settler');
  });

  await t.test('a Settler call that pays the coins to someone else, buys another token, or accepts nothing back is refused', async () => {
    for (const [what, inner] of [
      ['recipient', settlerCall(ATTACKER, TOKEN, 990000n)],
      ['buyToken', settlerCall(WALLET, '0x' + '0b'.repeat(20), 990000n)],
      ['minAmountOut', settlerCall(WALLET, TOKEN, 0n)],
    ]) {
      const plan = await planFrom(params => ({
        issues: { allowance: { spender: AH } },
        transaction: { to: AH, value: '0', data: exec({ amount: BigInt(params.sellAmount), data: inner }) },
      }));
      assert.throws(() => walletCalls(plan), err => err.isTradeBlocked, `walletCalls accepted a Settler call with a wrong ${what}`);
    }
  });

  await t.test('the approval is for the amount RektBull asked to sell, not the amount 0x\'s answer names', async () => {
    const asked = 100_000_000n; // $100 of USDC
    const plan = await planFrom(params => ({
      sellAmount: String(BigInt(params.sellAmount) * 1000n), // 0x's answer says $100,000
      issues: { allowance: { spender: AH } },
      transaction: { to: AH, value: '0', data: exec({ amount: BigInt(params.sellAmount) * 1000n, data: settlerCall(WALLET, TOKEN, 990000n) }) },
    }), { sellAmount: asked });
    let calls;
    try { calls = walletCalls(plan).calls; } catch (err) { if (err.isTradeBlocked) return; throw err; } // refusing is safe too
    const approved = ERC20.decodeFunctionData('approve', calls.find(c => c.step === 'approve').data)[1];
    assert.equal(approved, asked, `the wallet is asked to approve ${approved} for a trade of ${asked}`);
  });

  await t.test('an ETH sale sends no more ETH than RektBull asked to sell', async () => {
    const asked = ethers.parseEther('0.1');
    const plan = await planFrom(() => ({
      transaction: { to: AH, value: ethers.parseEther('100').toString(), data: exec({ token: NATIVE, amount: 0n, data: settlerCall(WALLET, TOKEN, 990000n) }) },
    }), { sellToken: NATIVE, sellAmount: asked });
    let calls;
    try { calls = walletCalls(plan).calls; } catch (err) { if (err.isTradeBlocked) return; throw err; }
    const value = BigInt(calls.find(c => c.step === 'swap').value);
    assert.ok(value <= asked, `the swap sends ${ethers.formatEther(value)} ETH for a trade of ${ethers.formatEther(asked)} ETH`);
  });
});
