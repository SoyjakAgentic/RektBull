/**
 * The Meme Budgets contract against Clanker's real Uniswap v4 pools and Virtuals' real curve, on a local copy of
 * Base, deployed with the settings the deployment will use (src/trade/memeBudgetParams.js). Nothing is sent to the
 * real chain.
 *
 *   1. A WETH budget: the executor buys a recent Clanker coin through its own v4 pool (the key rebuilt by the
 *      contract from Clanker's factory), the coins to the user's hold, 1% of the WETH to the fee wallet; then sells
 *      it all back for WETH to the user, above the floor. A coin Clanker didn't make, and the Virtuals curve from a
 *      WETH budget, are refused.
 *   2. A VIRTUAL budget: the executor buys a coin on Virtuals' BondingV5 curve and sells it back there, VIRTUAL to
 *      the user only. A coin that isn't Virtuals' is refused.
 *   3. The contract keeps nothing, and the holds can't be emptied by anyone but their owner.
 *
 *   npx hardhat run scripts/memeBudgetsBaseCheck.js --network baseMainnetFork
 */
import { createRequire } from 'node:module';
import { network } from 'hardhat';

const require = createRequire(import.meta.url);
const lp = require('../../src/services/launchpads.js');
const params = require('../../src/trade/memeBudgetParams.js');
const { ethers } = await network.create('baseMainnetFork');
await ethers.provider.send('evm_mine', []);

const E18 = 10n ** 18n;
const V = params.VENUES;
const P = params.PARAMS.base;
const BRIDGE = '0x4200000000000000000000000000000000000010'; // VIRTUAL's minter (Base's L2 standard bridge)
const ERC20 = ['function balanceOf(address) view returns (uint256)', 'function approve(address, uint256) returns (bool)', 'function deposit() payable', 'function mint(address to, uint256 amount)'];
const [deployer, executor, stranger] = await ethers.getSigners();
const user = ethers.Wallet.createRandom().connect(ethers.provider);
const feeWallet = ethers.Wallet.createRandom().address;
await deployer.sendTransaction({ to: user.address, value: 3n * E18 });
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
const empty = async (c, tokens) => { for (const t of tokens) must(await bal(t, c) === 0n, `the contract kept ${t}`); must(await ethers.provider.getBalance(c) === 0n, 'the contract kept ETH'); };

const budgets = await ethers.deployContract('RektBullMemeBudgets', [params.constructorConfig('base', feeWallet)]);
const ex = budgets.connect(executor);
const hold = await budgets.holdOf(user.address);
console.log(`budgets ${budgets.target}; the user's hold ${hold}`);
const t0 = await now();
const base = { executor: executor.address, perTradeMax: E18 / 10n, periodMax: E18 / 2n, periodSecs: 86400, maxBuys: 5, totalMax: E18, maxMcap: 10n ** 32n, validUntil: t0 + 7 * 86400, maxLossBps: 9000 };

// A Clanker coin launched 2 to 24 hours ago through a reviewed hook, with its pool on tick spacing 200.
const CL = new ethers.Interface(['event TokenCreated(address msgSender, address indexed tokenAddress, address indexed tokenAdmin, string tokenImage, string tokenName, string tokenSymbol, string tokenMetadata, string tokenContext, int24 startingTick, address poolHook, bytes32 poolId, address pairedToken, address locker, address mevModule, uint256 extensionsSupply, address[] extensions)']);
// The launch logs are read from the chain itself (a fork can't serve wide log queries), the trades on the fork.
const reader = new ethers.JsonRpcProvider(process.env.BASE_LOGS_RPC_URL || 'https://base-rpc.publicnode.com');
const head = await ethers.provider.getBlockNumber();
let clanker = null;
for (let to = head - 36000; to > head - 432000 && !clanker; to -= 9000) {
  const logs = await reader.getLogs({ address: lp.ADDR.clanker, topics: [CL.getEvent('TokenCreated').topicHash], fromBlock: to - 8999, toBlock: to });
  for (const l of logs.reverse()) {
    const a = CL.parseLog(l).args;
    if (!P.clankerHooks.includes(a.poolHook.toLowerCase()) || a.pairedToken.toLowerCase() !== P.wrapped) continue;
    const [c0, c1] = a.tokenAddress.toLowerCase() < P.wrapped ? [a.tokenAddress, P.wrapped] : [P.wrapped, a.tokenAddress];
    const id = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(['address', 'address', 'uint24', 'int24', 'address'], [c0, c1, 0x800000, 200, a.poolHook]));
    if (id !== a.poolId) continue;
    clanker = a.tokenAddress.toLowerCase();
    break;
  }
}
must(clanker, 'no Clanker coin launched 2 to 24 hours ago through a reviewed hook');
console.log(`Clanker coin ${clanker}`);

// ── 1. A WETH budget on Clanker's v4 pool ────────────────────────────────
const weth = new ethers.Contract(P.wrapped, ERC20, user);
await (await weth.deposit({ value: E18 })).wait();
await (await weth.approve(budgets.target, E18)).wait();
await (await budgets.connect(user).openBudget({ ...base, quote: P.wrapped })).wait();
const wid = await budgets.budgetCount();
const amountIn = E18 / 100n; // 0.01 WETH
await refused(ex.buy(wid, '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', V.clanker_v4, amountIn, 1n), 'CoinNotAllowed'); // USDC
await refused(ex.buy(wid, clanker, V.virtuals_curve, amountIn, 1n), 'CoinNotAllowed');
const u0 = await bal(P.wrapped, user.address);
const rb = await (await ex.buy(wid, clanker, V.clanker_v4, amountIn, 1n)).wait();
const got = await bal(clanker, hold);
const spent = u0 - await bal(P.wrapped, user.address);
const fee1 = await bal(P.wrapped, feeWallet);
console.log(`1. Clanker v4 buy: ${fmt(spent)} WETH gave ${fmt(got)} coins to the hold; fee ${fmt(fee1)} WETH; gas ${rb.gasUsed}`);
must(got > 0n && fee1 > 0n && fee1 <= spent / 100n + 1n, 'Clanker buy');
await empty(budgets.target, [P.wrapped, clanker]);
const u1 = await bal(P.wrapped, user.address);
await refused(budgets.connect(stranger).sell(user.address, clanker, V.clanker_v4, got, 1n), 'NotExecutor');
const rs = await (await ex.sell(user.address, clanker, V.clanker_v4, got, 1n)).wait();
const back = await bal(P.wrapped, user.address) - u1;
console.log(`   sold back: ${fmt(back)} WETH to the user (${Number(back * 10000n / spent) / 100}% of the cost, after the pool's fees and RektBull's); gas ${rs.gasUsed}`);
must(back > 0n && (await budgets.positions(user.address, clanker)).budgetId === 0n, 'Clanker sale');
await empty(budgets.target, [P.wrapped, clanker]);

// ── 2. A VIRTUAL budget on Virtuals' curve ───────────────────────────────
await ethers.provider.send('hardhat_impersonateAccount', [BRIDGE]);
await deployer.sendTransaction({ to: BRIDGE, value: E18 });
await new ethers.Contract(lp.VIRTUAL, ERC20, await ethers.getSigner(BRIDGE)).mint(user.address, 200n * E18);
const frouter = new ethers.Contract(lp.ADDR.frouterV3, ['function hasAntiSniperTax(address) view returns (bool)'], ethers.provider);
const bonding = new ethers.Contract(lp.ADDR.bondingV5, lp.BONDING_V5, ethers.provider);
let vtoken = null;
{
  const exists = async i => !!(await bonding.tokenInfos(i).catch(() => null));
  let lo = 0, hi = 1;
  while (await exists(hi)) { lo = hi; hi *= 2; }
  while (hi - lo > 1) { const m = Math.floor((lo + hi) / 2); if (await exists(m)) lo = m; else hi = m; }
  for (let i = lo; i > lo - 200 && i >= 0 && !vtoken; i--) {
    const t = (await bonding.tokenInfos(i)).toLowerCase();
    const inf = await bonding.tokenInfo(t);
    if (!inf.trading || inf.launchExecuted === false || inf.tradingOnUniswap) continue;
    if (await frouter.hasAntiSniperTax(inf.pair)) continue;
    vtoken = t;
  }
}
must(vtoken, 'no BondingV5 coin open for trading just now');
console.log(`Virtuals coin ${vtoken}`);
const virtual = new ethers.Contract(lp.VIRTUAL, ERC20, user);
await (await virtual.approve(budgets.target, 200n * E18)).wait();
await (await budgets.connect(user).openBudget({ ...base, quote: lp.VIRTUAL, perTradeMax: 50n * E18, periodMax: 100n * E18, totalMax: 200n * E18 })).wait();
const vid = await budgets.budgetCount();
await refused(ex.buy(vid, clanker, V.virtuals_curve, 10n * E18, 1n), 'CoinNotAllowed');
await refused(ex.buy(vid, vtoken, V.clanker_v4, 10n * E18, 1n), 'CoinNotAllowed'); // a VIRTUAL budget can't buy with WETH pools
const v0 = await bal(lp.VIRTUAL, user.address);
const f0 = await bal(lp.VIRTUAL, feeWallet);
await (await ex.buy(vid, vtoken, V.virtuals_curve, 50n * E18, 1n)).wait();
const vgot = await bal(vtoken, hold);
const vspent = v0 - await bal(lp.VIRTUAL, user.address);
console.log(`2. Virtuals curve buy: ${fmt(vspent)} VIRTUAL gave ${fmt(vgot)} coins to the hold; fee ${fmt(await bal(lp.VIRTUAL, feeWallet) - f0)} VIRTUAL`);
must(vgot > 0n, 'Virtuals buy');
await empty(budgets.target, [lp.VIRTUAL, vtoken]);
const v1 = await bal(lp.VIRTUAL, user.address);
await (await ex.sell(user.address, vtoken, V.virtuals_curve, vgot, 1n)).wait();
const vback = await bal(lp.VIRTUAL, user.address) - v1;
console.log(`   sold back: ${fmt(vback)} VIRTUAL to the user (${Number(vback * 10000n / vspent) / 100}% of the cost, after Virtuals' taxes and RektBull's fee)`);
must(vback > 0n, 'Virtuals sale');
await empty(budgets.target, [lp.VIRTUAL, vtoken]);

// ── 3. The hold ──────────────────────────────────────────────────────────
const holdC = await ethers.getContractAt('RektBullMemeHold', hold);
await refused(holdC.connect(stranger).send(lp.VIRTUAL, stranger.address, 0n), 'NotAllowed');
await refused(holdC.connect(user).send(lp.VIRTUAL, stranger.address, 0n), 'NotAllowed');
console.log('3. the hold sends only to its owner; the contract kept nothing');
console.log('all checks passed');
