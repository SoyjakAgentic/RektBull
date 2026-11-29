/**
 * The Meme Budgets contract against four.meme's real curve and PancakeSwap v2, on a local copy of BNB Chain,
 * deployed with the settings the deployment will use (src/trade/memeBudgetParams.js). Nothing is sent to the real
 * chain.
 *
 *   1. A user opens a budget (0.1 WBNB a buy) and approves WBNB; their hold is created at the address derived from
 *      theirs.
 *   2. The executor buys a coin on four.meme's curve: the coins reach the hold, the fee wallet gets 1% of the WBNB,
 *      the contract keeps nothing. A buy over the market-cap ceiling, a buy over the per-trade limit, a coin that
 *      isn't four.meme's, and a buy by another key are refused.
 *   3. The executor sells half on the curve, above the floor: WBNB to the user only, 1% to the fee wallet.
 *   4. A coin that graduated to PancakeSwap: bought in its v2 pool (the coin's own buy fee taken on the way) and sold
 *      back there, with its sell fee: refused below the floor, then sold at a floor that allows it.
 *   5. The user withdraws the rest from the hold, directly on the hold (no budget contract involved).
 *
 *   npx hardhat run scripts/memeBudgetsBscCheck.js --network bscMainnetFork
 */
import { createRequire } from 'node:module';
import { network } from 'hardhat';

const require = createRequire(import.meta.url);
const lp = require('../../src/services/launchpads.js');
const params = require('../../src/trade/memeBudgetParams.js');
const { ethers } = await network.create('bscMainnetFork');
await ethers.provider.send('evm_mine', []);

const E18 = 10n ** 18n;
const V = params.VENUES;
const P = params.PARAMS.bsc;
const ERC20 = ['function balanceOf(address) view returns (uint256)', 'function approve(address, uint256) returns (bool)', 'function deposit() payable', 'function totalSupply() view returns (uint256)'];
const [deployer, executor, stranger] = await ethers.getSigners();
const user = ethers.Wallet.createRandom().connect(ethers.provider);
const feeWallet = ethers.Wallet.createRandom().address;
await deployer.sendTransaction({ to: user.address, value: 3n * E18 });
const wbnb = new ethers.Contract(P.wrapped, ERC20, user);
const bal = (t, a) => new ethers.Contract(t, ERC20, ethers.provider).balanceOf(a);
const now = async () => (await ethers.provider.getBlock('latest')).timestamp;
const fmt = x => ethers.formatEther(x);
const must = (cond, msg) => { if (!cond) throw new Error(msg); };
async function refused(p, name) {
  try { await (await p).wait(); } catch (e) {
    const m = e.shortMessage || e.message;
    if (name && !m.includes(name)) throw new Error(`expected ${name}, got: ${m}`);
    return m;
  }
  throw new Error(`expected a refusal${name ? ` (${name})` : ''}`);
}

const budgets = await ethers.deployContract('RektBullMemeBudgets', [params.constructorConfig('bsc', feeWallet)]);
console.log(`budgets ${budgets.target}; hold implementation ${await budgets.HOLD_IMPLEMENTATION()}`);

// A coin on four.meme's curve, priced in BNB, with some buying already, and one that graduated to PancakeSwap.
const helper = new ethers.Contract(lp.FOURMEME.helper, lp.HELPER, ethers.provider);
const manager = new ethers.Contract(lp.FOURMEME.tokenManager, lp.TOKEN_MANAGER, ethers.provider);
const count = Number(await manager._tokenCount());
let curveToken = null;
for (let i = count - 1; i > count - 300 && !curveToken; i--) {
  const t = (await manager._tokens(i)).toLowerCase();
  const c = await helper.getTokenInfo(t);
  if (c.tokenManager.toLowerCase() === lp.FOURMEME.tokenManager && c.quote === ethers.ZeroAddress && !c.liquidityAdded && c.funds > ethers.parseEther('0.5')) curveToken = t;
}
must(curveToken, 'no four.meme coin on its curve with 0.5 BNB of buying among the newest 300');
const GRADUATED = '0x018625bb08dd3dfdf764126bdca90932c936ffff'; // graduated 28 November 2026 (LiquidityAdded)
console.log(`curve coin ${curveToken}; graduated coin ${GRADUATED}`);

// 1. The budget.
await (await wbnb.deposit({ value: 2n * E18 })).wait();
await (await wbnb.approve(budgets.target, 2n * E18)).wait();
const t0 = await now();
const bp = {
  executor: executor.address, quote: P.wrapped, perTradeMax: E18 / 10n, periodMax: E18 / 2n, periodSecs: 86400, maxBuys: 5,
  totalMax: E18, maxMcap: 10n ** 30n, validUntil: t0 + 7 * 86400, maxLossBps: 5000,
};
await (await budgets.connect(user).openBudget(bp)).wait();
const id = await budgets.budgetCount();
const hold = await budgets.holdOf(user.address);
must((await ethers.provider.getCode(hold)).length > 2, 'the hold was not created');
const holdC = await ethers.getContractAt('RektBullMemeHold', hold);
must((await holdC.owner()).toLowerCase() === user.address.toLowerCase(), 'the hold names someone else');
console.log(`1. budget ${id} opened; hold ${hold}`);

// 2. A buy on the curve.
const ex = budgets.connect(executor);
const amountIn = E18 / 10n;
const est = await helper.tryBuy(curveToken, 0, amountIn * 99n / 100n);
const minOut = est.estimatedAmount * 95n / 100n;
await refused(budgets.connect(stranger).buy(id, curveToken, V.fourmeme_curve, amountIn, minOut), 'NotExecutor');
await refused(ex.buy(id, curveToken, V.fourmeme_curve, amountIn + 1n, minOut), 'OverTrade');
await refused(ex.buy(id, '0x0e09fabb73bd3ade0a17ecc321fd13a19e81ce82', V.fourmeme_curve, amountIn, 1n), 'CoinNotAllowed'); // CAKE
await refused(ex.buy(id, curveToken, V.v2, amountIn, minOut)); // not graduated: no PancakeSwap pool to buy in
const userBefore = await bal(P.wrapped, user.address);
const rb = await (await ex.buy(id, curveToken, V.fourmeme_curve, amountIn, minOut)).wait();
const got = await bal(curveToken, hold);
const fee1 = await bal(P.wrapped, feeWallet);
const spent = userBefore - await bal(P.wrapped, user.address);
const pos = await budgets.positions(user.address, curveToken);
console.log(`2. curve buy: ${fmt(spent)} WBNB gave ${fmt(got)} coins to the hold (quoted ${fmt(est.estimatedAmount)}); fee ${fmt(fee1)}; gas ${rb.gasUsed}`);
must(got >= minOut && pos.amount === got && pos.cost === spent, 'position mismatch');
must(fee1 > 0n && fee1 <= spent / 100n + 1n, 'fee is not 1% of what was used');
must(await bal(P.wrapped, budgets.target) === 0n && await bal(curveToken, budgets.target) === 0n && await ethers.provider.getBalance(budgets.target) === 0n, 'the contract kept something');
// One position per coin: another budget can't buy a coin held under budget 1.
const supply = await new ethers.Contract(curveToken, ERC20, ethers.provider).totalSupply();
console.log(`   market cap paid ${fmt(spent * supply / got)} BNB`);
await (await budgets.connect(user).openBudget({ ...bp, maxMcap: 1n })).wait();
const low = await budgets.budgetCount();
await refused(ex.buy(low, curveToken, V.fourmeme_curve, amountIn, 1n), 'PositionElsewhere');
// The ceiling: a budget whose maxMcap is 1 wei can't buy anything.
await refused(ex.buy(low, GRADUATED, V.v2, amountIn, 1n), 'AboveMcap');

// 3. A sale of half on the curve (four.meme sells whole multiples of 10^9 units).
const half = (got / 2n) / 10n ** 9n * 10n ** 9n;
const feeBefore = await bal(P.wrapped, feeWallet);
const u0 = await bal(P.wrapped, user.address);
await refused(budgets.connect(stranger).sell(user.address, curveToken, V.fourmeme_curve, half, 1n), 'NotExecutor');
await (await ex.sell(user.address, curveToken, V.fourmeme_curve, half, 1n)).wait();
const back = await bal(P.wrapped, user.address) - u0;
const fee2 = await bal(P.wrapped, feeWallet) - feeBefore;
console.log(`3. curve sale of half: ${fmt(back)} WBNB to the user, ${fmt(fee2)} to the fee wallet; ${fmt(await bal(curveToken, hold))} coins left in the hold`);
must(back > 0n && fee2 > 0n, 'sale paid nothing');
must(await bal(P.wrapped, budgets.target) === 0n && await bal(curveToken, budgets.target) === 0n, 'the contract kept something');

// 4. The graduated coin, in its PancakeSwap v2 pool.
const gb = await (await ex.buy(id, GRADUATED, V.v2, amountIn, 1n)).wait();
const gGot = await bal(GRADUATED, hold);
const gPos = await budgets.positions(user.address, GRADUATED);
console.log(`4. PancakeSwap buy: ${fmt(gPos.cost)} WBNB gave ${fmt(gGot)} coins (after the coin's own buy fee); gas ${gb.gasUsed}`);
must(gGot > 0n && gPos.amount === gGot, 'graduated buy failed');
// A tight exit rule: a second budget with maxLossBps 0 can't be used here (one position per coin), so sell with the
// position's own 50% and show a sale is refused when minOut is above what PancakeSwap pays.
await refused(ex.sell(user.address, GRADUATED, V.v2, gGot, gPos.cost), 'BelowMinimum');
const u1 = await bal(P.wrapped, user.address);
await (await ex.sell(user.address, GRADUATED, V.v2, gGot, 1n)).wait();
const gBack = await bal(P.wrapped, user.address) - u1;
console.log(`   sold back: ${fmt(gBack)} WBNB (${Number(gBack * 10000n / gPos.cost) / 100}% of the cost, after the coin's sell fee, the pool's and RektBull's)`);
must((await budgets.positions(user.address, GRADUATED)).budgetId === 0n, 'position not closed');

// A floor that refuses: budget 3 with maxLossBps 0 buys a fresh graduated position and can't sell it at a loss.
await (await budgets.connect(user).openBudget({ ...bp, maxLossBps: 0 })).wait();
const strict = await budgets.budgetCount();
await (await ex.buy(strict, GRADUATED, V.v2, amountIn, 1n)).wait();
const sGot = await bal(GRADUATED, hold);
await refused(ex.sell(user.address, GRADUATED, V.v2, sGot, 1n), 'BelowFloor');
console.log('   with a 0% loss allowed, the same sale is refused (BelowFloor)');

// 5. The user withdraws from the hold directly, and through the contract.
const left = await bal(curveToken, hold);
await refused(holdC.connect(stranger).send(curveToken, stranger.address, 1n), 'NotAllowed');
await (await holdC.connect(user).send(curveToken, user.address, left)).wait();
must(await bal(curveToken, user.address) === left, 'direct withdrawal failed');
await (await budgets.connect(user).withdraw(GRADUATED)).wait();
must(await bal(GRADUATED, user.address) === sGot && (await budgets.positions(user.address, GRADUATED)).budgetId === 0n, 'withdraw failed');
// The curve position follows the hold after the direct withdrawal: a sale now is refused (nothing left).
await refused(ex.sell(user.address, curveToken, V.fourmeme_curve, 10n ** 9n, 1n), 'OverPosition');
console.log(`5. withdrawn: ${fmt(left)} curve coins directly from the hold, ${fmt(sGot)} graduated coins through the contract`);
console.log('all checks passed');
