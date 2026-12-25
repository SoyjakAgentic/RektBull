/**
 * RektBull Meme Budgets, second audit (24 December 2026): the proofs of its findings, and the checks that held.
 *
 *   MB2-1 (Low)  Virtuals' token admin, one address that owns every Virtuals coin, can freeze a user's Virtuals coins in
 *                their hold (blacklist the user: the hold sends only to them) or empty it (mark the hold a "liquidity
 *                pool" and tax its transfers 100%), at any time, after graduation too. Docs, page and comments said
 *                Virtuals' controls end at graduation and that nothing can stop a withdrawal; they now say what the
 *                coin's code allows (the owner kept Virtuals, with the disclosure). (copy of Base)
 *   MB2-2 (Info) Was built with solc 0.8.24, which carries SOL-2026-7 and SOL-2026-10 (no trigger found in that build);
 *                0.8.39 can't compile it unless _virtualsState's assembly is marked memory-safe. Fixed: 0.8.39, marked.
 *   MB2-3 (Info) Comments and docs overstate what the contract and the hold guarantee (the withdrawal claims: MB2-1).
 *                The one tested here: a hold can hold native coin, and keeps it for good, though its comment says it
 *                can't receive any.
 *   holds:       Clanker's second hook records no locker for a pool anyone opens (copy of Base); a four.meme coin on
 *                its curve can't be put in a PancakeSwap pool before it migrates, and a stranger can't get four.meme's
 *                manager to list a clone through the calls open to them (copy of BNB Chain).
 *
 *   npx hardhat test test/memeBudgetsAudit2.test.js
 *
 * The copies of BNB Chain and Base fork the latest block from read-only public RPCs (BSC_RPC_URL / BASE_MAINNET_RPC_URL
 * choose them, as for the other fork checks); nothing is sent to a real chain. They are skipped if the RPC can't be
 * reached, or with AUDIT2_FORK=0. The 0.8.39 compile uses the solc binary Hardhat caches for RektBullDexBudgets
 * (SOLC_0_8_39 names another); skipped if there is none.
 */
import assert from 'node:assert/strict';
import { describe, it, before } from 'node:test';
import { network } from 'hardhat';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'); // contracts/
const E18 = 10n ** 18n;
const DAY = 86400;
const V = { four: 1, v2: 2, virtuals: 3, clanker: 4 };
const ZERO = '0x0000000000000000000000000000000000000000';
const EIP170 = 24_576;

const ERC20 = [
  'function balanceOf(address) view returns (uint256)', 'function approve(address,uint256) returns (bool)',
  'function transfer(address,uint256) returns (bool)', 'function totalSupply() view returns (uint256)',
  'function deposit() payable',
];

async function failsWith(promise, pattern, iface) {
  let err = null;
  try { await (await promise).wait?.(); } catch (e) { err = e; }
  assert.ok(err, 'expected it to fail, but it went through');
  const data = String(err.data || '').match(/0x[0-9a-f]{8,}/i)?.[0];
  let decoded = '';
  for (const i of [iface].flat().filter(Boolean)) {
    try { const e = data && i.parseError(data); if (e) { decoded = e.name; break; } } catch { /* not this one's */ }
  }
  const text = [decoded, err.shortMessage, err.message, err.reason].filter(Boolean).join(' | ');
  if (pattern) assert.match(text, pattern, `failed, but for another reason: ${text.slice(0, 300)}`);
  return text;
}

/** The solc version in a contract's metadata ("solc" then major, minor, patch, at the end of its code). */
const solcVersion = code => {
  const i = code.lastIndexOf('64736f6c6343');
  return i < 0 ? null : code.slice(i + 12, i + 18).match(/../g).map(h => parseInt(h, 16)).join('.');
};

const FORK = process.env.AUDIT2_FORK !== '0';
async function fork(name) {
  if (!FORK) return null;
  try {
    const c = await network.create(name);
    await c.ethers.provider.send('evm_mine', []);
    return c.ethers;
  } catch (e) {
    console.log(`  (skipping ${name}: ${String(e.message).slice(0, 120)})`);
    return null;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Local: the build, and the hold
// ─────────────────────────────────────────────────────────────────────────────

/** Hardhat's cached solc binary for `version` (it downloads 0.8.39 for RektBullDexBudgets), or SOLC_0_8_39. */
function findSolc(version) {
  if (process.env.SOLC_0_8_39) return process.env.SOLC_0_8_39;
  const roots = [path.join(os.homedir(), '.cache', 'hardhat-nodejs', 'compilers-v3'), path.join(os.homedir(), 'Library', 'Caches', 'hardhat-nodejs', 'compilers-v3')];
  for (const root of roots) {
    for (const platform of ['linux-amd64', 'macosx-amd64', 'macosx-arm64']) {
      const dir = path.join(root, platform);
      if (!fs.existsSync(dir)) continue;
      const f = fs.readdirSync(dir).find(n => n.startsWith('solc-') && n.includes(`v${version}+commit.`) && !n.endsWith('.json'));
      if (f) return path.join(dir, f);
    }
  }
  return null;
}

/** RektBullMemeBudgets' sources as the repository has them (read, never written), its pragma set to 0.8.39, and
 *  _virtualsState's assembly block marked ("memory-safe") or not, as `memorySafe` says, whichever the file has now. */
function memeBudgetsSources(memorySafe) {
  const OZ = path.join(ROOT, 'node_modules', '@openzeppelin', 'contracts');
  const sources = {};
  const add = (name, file) => {
    if (sources[name]) return;
    let content = fs.readFileSync(file, 'utf8');
    if (name === 'contracts/RektBullMemeBudgets.sol') {
      content = content.replace(/pragma solidity [^;]+;/, 'pragma solidity 0.8.39;');
      const plain = 'assembly {\n            listed := mload', marked = 'assembly ("memory-safe") {\n            listed := mload';
      assert.equal(content.split(plain).length + content.split(marked).length, 3, "_virtualsState's one assembly block");
      content = memorySafe ? content.replace(plain, marked) : content.replace(marked, plain);
    }
    sources[name] = { content };
    for (const m of content.matchAll(/import\s+(?:\{[^}]*\}\s+from\s+)?"([^"]+)"/g)) {
      const imp = m[1];
      if (imp.startsWith('@openzeppelin/contracts/')) add(imp, path.join(OZ, imp.slice('@openzeppelin/contracts/'.length)));
      else if (imp.startsWith('.')) {
        const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(name), imp));
        add(resolved, resolved.startsWith('@openzeppelin/contracts/') ? path.join(OZ, resolved.slice('@openzeppelin/contracts/'.length)) : path.join(ROOT, resolved));
      } else throw new Error(`unknown import ${imp}`);
    }
  };
  add('contracts/RektBullMemeBudgets.sol', path.join(ROOT, 'contracts', 'RektBullMemeBudgets.sol'));
  return sources;
}

/** The settings hardhat.config.js gives RektBullMemeBudgets today (viaIR, cancun, 200 runs), with another compiler. */
function compileMemeBudgets(solc, memorySafe) {
  const input = {
    language: 'Solidity',
    sources: memeBudgetsSources(memorySafe),
    settings: {
      evmVersion: 'cancun', viaIR: true, optimizer: { enabled: true, runs: 200 },
      outputSelection: { 'contracts/RektBullMemeBudgets.sol': { RektBullMemeBudgets: ['evm.deployedBytecode.object', 'metadata'] } },
    },
  };
  const out = JSON.parse(execFileSync(solc, ['--standard-json'], { input: JSON.stringify(input), maxBuffer: 1 << 28 }).toString());
  const errors = (out.errors || []).filter(e => e.severity === 'error').map(e => e.formattedMessage || e.message);
  const c = out.contracts?.['contracts/RektBullMemeBudgets.sol']?.RektBullMemeBudgets;
  const code = c?.evm?.deployedBytecode?.object || '';
  return { errors, size: code.length / 2, version: c?.metadata ? JSON.parse(c.metadata).compiler.version : null };
}

describe('Meme Budgets, second audit: the build and the hold (local)', function () {
  let ethers, deployer, user, executor, stranger, feeWallet, budgets, WBNB;

  before(async function () {
    ({ ethers } = await network.create('local'));
    [deployer, user, executor, stranger, feeWallet] = await ethers.getSigners();
    WBNB = await ethers.deployContract('MockWrappedNative');
    const impl = await ethers.deployContract('MockFourToken');
    const manager = await ethers.deployContract('MockFourManager');
    budgets = await ethers.deployContract('RektBullMemeBudgets', [{
      feeWallet: feeWallet.address, feeBps: 100, wrapped: WBNB.target, fourMemeManager: manager.target, fourMemeTokenImplementations: [impl.target],
      v2Factory: ZERO, v2FeeBps: 0, virtualsBonding: ZERO, virtualsRouter: ZERO, virtualToken: ZERO,
      clankerFactory: ZERO, clankerHooks: [], clankerTickSpacing: 0, poolManager: ZERO,
    }]);
  });

  it('MB2-2 (Info): built with solc 0.8.39, like RektBullDexBudgets (DB2-3), within EIP-170', async function () {
    const code = String(await ethers.provider.getCode(budgets.target));
    const size = (code.length - 2) / 2;
    console.log(`    deployed: ${size} bytes, solc ${solcVersion(code)}`);
    assert.ok(size <= EIP170, 'it deploys');
    const hold = String(await ethers.provider.getCode(await budgets.HOLD_IMPLEMENTATION()));
    assert.equal(solcVersion(hold), solcVersion(code), 'the hold implementation it creates is built with the same compiler');
    // SOL-2026-7 (YulOptimizerKnowledgeBaseStaleBookkeeping, fixed in 0.8.38) and SOL-2026-10
    // (UnusedStoreEliminatorStaleOverlap, unfixed in any release) are both listed for 0.8.24's via-IR optimizer.
    assert.equal(solcVersion(code), '0.8.39', 'RektBullMemeBudgets must be built with solc 0.8.39 (hardhat.config.js overrides)');
  });

  it("MB2-2 (Info): solc 0.8.39 can't compile the contract (stack too deep) until _virtualsState's assembly is marked memory-safe; then it fits", async function (t) {
    const solc = findSolc('0.8.39');
    if (!solc) return t.skip('no solc 0.8.39 binary cached (compile RektBullDexBudgets once, or set SOLC_0_8_39)');
    // As it is: the via-IR code generator runs out of stack slots, and with an assembly block not marked memory-safe
    // it may not move variables to memory to make room.
    const asIs = compileMemeBudgets(solc, false);
    assert.equal(asIs.size, 0, 'no bytecode');
    assert.match(asIs.errors.join('\n'), /too deep in the stack/);
    assert.match(asIs.errors.join('\n'), /No memoryguard was present/);
    // Marked memory-safe (it is: it only reads words 1, 11 and 12 of a return buffer whose length was checked first).
    const marked = compileMemeBudgets(solc, true);
    assert.deepEqual(marked.errors, []);
    assert.match(marked.version, /^0\.8\.39\+commit/);
    console.log(`    0.8.39, 200 runs, memory-safe: ${marked.size} bytes deployed, ${EIP170 - marked.size} to spare`);
    assert.ok(marked.size > 0 && marked.size <= EIP170, 'it deploys');
  });

  it("MB2-3 (Info): a hold can hold native coin (sent to its address before it exists) and nothing sends it out, though its comment says it can't receive any", async function () {
    const fresh = ethers.Wallet.createRandom().connect(ethers.provider);
    await (await deployer.sendTransaction({ to: fresh.address, value: E18 })).wait();
    const at = await budgets.holdOf(fresh.address);
    assert.equal(await ethers.provider.getCode(at), '0x', 'no hold yet: its address is known in advance');
    await (await stranger.sendTransaction({ to: at, value: 12_345n })).wait();

    // The user opens their first budget: the hold is created at that address, the coin already in it.
    const t0 = (await ethers.provider.getBlock('latest')).timestamp;
    await (await budgets.connect(fresh).openBudget({
      executor: executor.address, quote: WBNB.target, perTradeMax: E18 / 10n, periodMax: E18 / 2n, periodSecs: DAY, maxBuys: 5,
      totalMax: E18, maxMcap: 2n * 10n ** 24n, validUntil: t0 + 7 * DAY, maxLossBps: 5000,
    })).wait();
    assert.notEqual(await ethers.provider.getCode(at), '0x', 'the hold exists');
    assert.equal(await ethers.provider.getBalance(at), 12_345n, 'and holds native coin');

    // It refuses native coin sent to it now (no receive function)...
    await failsWith(stranger.sendTransaction({ to: at, value: 1n }));
    // ...and has no way to send any: its only functions are BUDGETS, owner and send, a token transfer.
    const hold = await ethers.getContractAt('RektBullMemeHold', at);
    assert.deepEqual(hold.interface.fragments.filter(f => f.type === 'function').map(f => f.name).sort(), ['BUDGETS', 'owner', 'send']);
    await failsWith(hold.connect(fresh).send(ZERO, fresh.address, 12_345n), /SafeERC20FailedOperation/, hold.interface);
    await failsWith(budgets.connect(fresh).withdraw(ZERO));
    assert.equal(await ethers.provider.getBalance(at), 12_345n, 'it stays there for good');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// A copy of Base: Virtuals' real coins and Clanker's real hooks
// ─────────────────────────────────────────────────────────────────────────────

describe('Meme Budgets, second audit: on a copy of Base', function () {
  const P = { // src/trade/memeBudgetParams.js, base
    wrapped: '0x4200000000000000000000000000000000000006',
    v2Factory: '0x8909dc15e40173ff4699343b6eb8132c65e18ec6',
    bonding: '0x1a540088125d00dd3990f9da45ca0859af4d3b01', frouter: '0x02fe8ec3d9bbf7318eb54590bcc39198a8b47ded',
    virtual: '0x0b3e328455c4059eeb9e3f84b5543f74e24e7e1b', clanker: '0xe85a59c628f7d27878aceb4bf3b35733630083a9',
    hooks: ['0xb429d62f8f3bffb98cdb9569533ea23bf0ba28cc', '0xd60d6b218116cfd801e28f78d011a203d2b068cc'],
    poolManager: '0x498581ff718922c3f8e6a244956af099b2652b2b',
  };
  const BRIDGE = '0x4200000000000000000000000000000000000010'; // Base's standard bridge: VIRTUAL's minter on Base
  const BONDING = [ // src/services/launchpads.js (BONDING_V5)
    'function tokenInfo(address) view returns (address creator, address token, address pair, address agentToken, (address token, string name, string _name, string ticker, uint256 supply, uint256 price, uint256 marketCap, uint256 liquidity, uint256 volume, uint256 volume24H, uint256 prevPrice, uint256 lastUpdated) data, string description, string image, string twitter, string telegram, string youtube, string website, bool trading, bool tradingOnUniswap, uint256 applicationId, uint256 initialPurchase, uint256 virtualId, bool launchExecuted)',
    'function tokenInfos(uint256) view returns (address)',
    'function buy(uint256 amountIn, address tokenAddress, uint256 amountOutMin, uint256 deadline) payable returns (bool)',
  ];
  // Virtuals' agent token (AgentTokenV4, verified source; BondingV5's coins are clones of it): its owner and its factory
  // (onlyOwnerOrFactory) may call these, on any coin, at any time: nothing in it ends at graduation.
  const AGENT_TOKEN = [
    ...ERC20,
    'function owner() view returns (address)',
    'function addBlacklistAddress(address)', 'function removeBlacklistAddress(address)', 'function blacklists(address) view returns (bool)',
    'function addLiquidityPool(address)', 'function isLiquidityPool(address) view returns (bool)',
    'function setProjectTaxRates(uint16 buyBps, uint16 sellBps)', 'function setProjectTaxRecipient(address)', 'function distributeTaxTokens()',
    'error TransferToBlacklistedAddress()',
  ];
  let ethers;
  before(async function () { ethers = await fork('baseMainnetFork'); });

  it("MB2-1 (Low): Virtuals' token admin can freeze a graduated Virtuals coin in a user's hold, or empty the hold, at any time", async function (t) {
    if (!ethers) return t.skip('no Base RPC');
    const [deployer, user, executor, feeWallet] = await ethers.getSigners();
    const budgets = await ethers.deployContract('RektBullMemeBudgets', [{
      feeWallet: feeWallet.address, feeBps: 100, wrapped: P.wrapped, fourMemeManager: ZERO, fourMemeTokenImplementations: [],
      v2Factory: P.v2Factory, v2FeeBps: 30, virtualsBonding: P.bonding, virtualsRouter: P.frouter, virtualToken: P.virtual,
      clankerFactory: P.clanker, clankerHooks: P.hooks, clankerTickSpacing: 200, poolManager: P.poolManager,
    }]);
    const bonding = new ethers.Contract(P.bonding, BONDING, ethers.provider);
    const frouter = new ethers.Contract(P.frouter, ['function hasAntiSniperTax(address) view returns (bool)'], ethers.provider);
    const virtual = new ethers.Contract(P.virtual, [...ERC20, 'function mint(address,uint256)'], ethers.provider);
    await ethers.provider.send('hardhat_impersonateAccount', [BRIDGE]);
    await ethers.provider.send('hardhat_setBalance', [BRIDGE, '0x56BC75E2D63100000']);
    const mintVirtual = async (to, amount) => (await virtual.connect(await ethers.getSigner(BRIDGE)).mint(to, amount)).wait();

    // 0. A Virtuals coin on its curve (the newest that trades and has no anti-sniper tax), from BondingV5's list.
    const exists = async i => (await bonding.tokenInfos(i).catch(() => ZERO)) !== ZERO;
    let lo = 0, hi = 1;
    while (await exists(hi)) { lo = hi; hi *= 2; }
    while (hi - lo > 1) { const m = Math.floor((lo + hi) / 2); if (await exists(m)) lo = m; else hi = m; }
    let coinAddr = null;
    for (let i = lo; i > lo - 100 && i >= 0 && !coinAddr; i--) {
      const a = await bonding.tokenInfos(i);
      const info = await bonding.tokenInfo(a);
      if (info.trading && info.launchExecuted && !info.tradingOnUniswap && !(await frouter.hasAntiSniperTax(info.pair))) coinAddr = a;
    }
    assert.ok(coinAddr, 'a Virtuals coin on its curve');
    const coin = new ethers.Contract(coinAddr, AGENT_TOKEN, ethers.provider);

    // Every Virtuals coin has one owner: Virtuals' token admin (AgentFactoryV7's _tokenAdmin), a plain key (no code).
    // (The same address owns BondingV5's first coin and its newest, read on Base on 24 December 2026.)
    const admin = await coin.owner();
    for (let i = lo; i > lo - 8 && i >= 0; i--) {
      assert.equal(await new ethers.Contract(await bonding.tokenInfos(i), AGENT_TOKEN, ethers.provider).owner(), admin, 'the same owner');
    }
    assert.equal(await ethers.provider.getCode(admin), '0x', 'an externally owned account');

    // 1. It graduates: buyers take the rest of its curve and BondingV5 moves it to its Uniswap v2 pool with VIRTUAL.
    const whale = ethers.Wallet.createRandom().connect(ethers.provider);
    await (await deployer.sendTransaction({ to: whale.address, value: E18 })).wait();
    await mintVirtual(whale.address, 10_000_000n * E18);
    await (await virtual.connect(whale).approve(P.frouter, ethers.MaxUint256)).wait();
    for (let k = 0; k < 20 && !(await bonding.tokenInfo(coinAddr)).tradingOnUniswap; k++) {
      await (await bonding.connect(whale).buy(500_000n * E18, coinAddr, 0n, 2n ** 40n)).wait();
    }
    assert.ok((await bonding.tokenInfo(coinAddr)).tradingOnUniswap, 'graduated');

    // 2. The Base sniper's buy at graduation: a budget in VIRTUAL buys the coin in its Uniswap v2 pool.
    await mintVirtual(user.address, 200n * E18);
    await (await virtual.connect(user).approve(budgets.target, 200n * E18)).wait();
    const t0 = (await ethers.provider.getBlock('latest')).timestamp;
    await (await budgets.connect(user).openBudget({
      executor: executor.address, quote: P.virtual, perTradeMax: 50n * E18, periodMax: 100n * E18, periodSecs: DAY, maxBuys: 5,
      totalMax: 200n * E18, maxMcap: 2n ** 128n - 1n, validUntil: t0 + 7 * DAY, maxLossBps: 9000,
    })).wait();
    await (await budgets.connect(executor).buy(await budgets.budgetCount(), coinAddr, V.v2, 50n * E18, 1n)).wait();
    const holdAddr = await budgets.holdOf(user.address);
    const hold = await ethers.getContractAt('RektBullMemeHold', holdAddr);
    const held = await coin.balanceOf(holdAddr);
    assert.ok(held > 0n, 'the coins are in the user\'s hold');

    // 3. The admin blacklists the user (AgentTokenV4 checks only a transfer's recipient), after graduation.
    await ethers.provider.send('hardhat_impersonateAccount', [admin]);
    await ethers.provider.send('hardhat_setBalance', [admin, '0x56BC75E2D63100000']);
    const asAdmin = coin.connect(await ethers.getSigner(admin));
    await (await asAdmin.addBlacklistAddress(user.address)).wait();
    // Both ways out are closed: a hold sends only to its owner, and the owner can't receive the coin.
    const errs = [coin.interface, hold.interface, budgets.interface];
    await failsWith(budgets.connect(user).withdraw(coinAddr), /TransferToBlacklistedAddress/, errs);
    await failsWith(hold.connect(user).send(coinAddr, user.address, held), /TransferToBlacklistedAddress/, errs);
    // In a wallet the same blacklist wouldn't stop the user: they could send the coin to any other address, or sell it.
    // From the hold, only RektBull's executor can still get its value out (a sale pays VIRTUAL, which the coin doesn't
    // control), until the sale window ends or the user ends the position.
    const v0 = await virtual.balanceOf(user.address);
    await (await budgets.connect(executor).sell(user.address, coinAddr, V.v2, held / 4n, 1n)).wait();
    assert.ok(await virtual.balanceOf(user.address) > v0, 'a sale still pays the user');

    // 4. Or the admin empties the hold: it marks the hold a "liquidity pool" (any contract may be one) and sets a 100%
    //    buy tax, which AgentTokenV4 takes on every transfer out of a pool (setProjectTaxRates has no cap).
    await (await asAdmin.addLiquidityPool(holdAddr)).wait();
    await (await asAdmin.setProjectTaxRates(10_000, 0)).wait();
    const left = await coin.balanceOf(holdAddr);
    // Now not even the executor can sell: nothing it moves out of the hold reaches the contract.
    await failsWith(budgets.connect(executor).sell(user.address, coinAddr, V.v2, left / 2n, 1n));
    assert.equal(await coin.balanceOf(holdAddr), left);
    await (await asAdmin.removeBlacklistAddress(user.address)).wait();
    const u0 = await coin.balanceOf(user.address);
    await (await budgets.connect(user).withdraw(coinAddr)).wait(); // goes through...
    assert.equal(await coin.balanceOf(user.address), u0, '...and delivers nothing');
    assert.equal(await coin.balanceOf(holdAddr), 0n, 'the hold is empty');
    // The coins are the coin's "tax", which the admin sends where it likes.
    const taker = ethers.Wallet.createRandom().address;
    await (await asAdmin.setProjectTaxRecipient(taker)).wait();
    await (await asAdmin.distributeTaxTokens()).wait();
    console.log(`    the user's ${ethers.formatEther(left)} coins went to an address the admin chose`);
    assert.ok(await coin.balanceOf(taker) >= left, "the admin's chosen address has the user's coins");
  });

  it("holds (M-2, second hook): a pool anyone opens on Clanker's second hook records no locker either, so the contract would refuse it", async function (t) {
    if (!ethers) return t.skip('no Base RPC');
    const [, , , attacker] = await ethers.getSigners();
    const HOOK2 = P.hooks[1];
    const COIN = '0x1977c684ffa89c1196494fac244daa263a79fe21'; // a real Clanker coin (listed through the first hook)
    const coder = ethers.AbiCoder.defaultAbiCoder();
    const KEY = 'tuple(address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks)';
    const hook = new ethers.Contract(HOOK2, [
      `function initializePoolOpen(address clanker, address pairedToken, int24 tickIfToken0IsClanker, int24 tickSpacing, bytes poolData) returns (${KEY})`,
      'function locker(bytes32) view returns (address)', 'function factory() view returns (address)', 'function poolCreationTimestamp(bytes32) view returns (uint256)',
    ], attacker);
    assert.equal((await hook.factory()).toLowerCase(), P.clanker, "it is Clanker's");
    const id = ethers.keccak256(coder.encode(['address', 'address', 'uint24', 'int24', 'address'], [COIN, P.wrapped, 0x800000, 200, HOOK2]));
    assert.equal(await hook.poolCreationTimestamp(id), 0n, 'no such pool yet');
    // This hook (ClankerHookDynamicFeeV2) takes dynamic-fee settings: base fee 1%, at most 5%, and its filters.
    const feeData = coder.encode(['tuple(uint24,uint24,uint256,uint256,int24,uint256,uint24)'], [[10_000, 50_000, 30, 120, 200, 500_000_000n, 7500]]);
    const poolData = coder.encode(['tuple(address,bytes,bytes)'], [[ZERO, '0x', feeData]]);
    await (await hook.initializePoolOpen(COIN, P.wrapped, -200_000, 200, poolData)).wait();
    assert.ok(await hook.poolCreationTimestamp(id) > 0n, 'anyone opened it, at their own price');
    assert.equal(await hook.locker(id), ZERO, 'and it has no locker: the contract refuses a pool whose locker is not Clanker\'s');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// A copy of BNB Chain: four.meme's real coins and manager
// ─────────────────────────────────────────────────────────────────────────────

describe('Meme Budgets, second audit: on a copy of BNB Chain', function () {
  const P = { // src/trade/memeBudgetParams.js, bsc
    wrapped: '0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c',
    manager: '0x5c952063c7fc8610ffdb798152d69f0b9550762b',
    impl: '0x7330d8865f4b6800b72bdd73e2007833a5d45c94',
    factory: '0xca143ce32fe78f1f7019d7d551a6402fc5350c73',
  };
  const PAIR_INIT_CODE_HASH = '0x00fb7f630766e6a796048ea87d01acd3068e8ff67d078148a3fa3f4a84f69bd5'; // PancakeSwap v2's
  const MANAGER = [
    'function _tokenCount() view returns (uint256)', 'function _tokens(uint256) view returns (address)',
    'function _tokenInfos(address) view returns (address base, address quote, uint256 template, uint256 totalSupply, uint256 maxOffers, uint256 maxRaising, uint256 launchTime, uint256 offers, uint256 funds, uint256 lastPrice, uint256 K, uint256 T, uint256 status)',
    'function buyTokenAMAP(address token, address to, uint256 funds, uint256 minAmount) payable',
    'function migrate(address)', 'function addLiquidity(address)', 'function addTemplate(address,uint256)',
    'function createToken(bytes,bytes)', 'function suspendTrading(address,bool)', 'function buyAndBurn(address,address,uint256)',
  ];
  const cloneCode = '0x363d3d373d3d3d363d73' + P.impl.slice(2) + '5af43d82803e903d91602b57fd5bf3';
  let ethers;
  before(async function () { ethers = await fork('bscMainnetFork'); });

  it("holds: a four.meme coin on its curve can't be put in a PancakeSwap pool before it migrates, so the v2 venue (which doesn't check graduation) can't buy it", async function (t) {
    if (!ethers) return t.skip('no BNB Chain RPC');
    const [, user, executor, attacker, feeWallet] = await ethers.getSigners();
    const manager = new ethers.Contract(P.manager, MANAGER, attacker);
    const factory = new ethers.Contract(P.factory, ['function createPair(address,address) returns (address)', 'function getPair(address,address) view returns (address)'], attacker);
    // The newest four.meme coins: one of its token code, on its curve, in BNB, with no PancakeSwap pair yet.
    const count = Number(await manager._tokenCount());
    let coinAddr = null;
    for (let i = count - 1; i > count - 100 && !coinAddr; i--) {
      const a = await manager._tokens(i);
      if ((await ethers.provider.getCode(a)) !== cloneCode) continue;
      const info = await manager._tokenInfos(a);
      if (info.quote === ZERO && info.status === 0n && (await factory.getPair(a, P.wrapped)) === ZERO) coinAddr = a;
    }
    assert.ok(coinAddr, 'a four.meme coin on its curve');
    const coin = new ethers.Contract(coinAddr, ERC20, attacker);
    const budgets = await ethers.deployContract('RektBullMemeBudgets', [{
      feeWallet: feeWallet.address, feeBps: 100, wrapped: P.wrapped, fourMemeManager: P.manager, fourMemeTokenImplementations: [P.impl],
      v2Factory: P.factory, v2FeeBps: 25, virtualsBonding: ZERO, virtualsRouter: ZERO, virtualToken: ZERO,
      clankerFactory: ZERO, clankerHooks: [], clankerTickSpacing: 0, poolManager: ZERO,
    }]);
    const wbnb = new ethers.Contract(P.wrapped, ERC20, user);
    await (await wbnb.deposit({ value: E18 })).wait();
    await (await wbnb.approve(budgets.target, E18)).wait();
    const t0 = (await ethers.provider.getBlock('latest')).timestamp;
    await (await budgets.connect(user).openBudget({
      executor: executor.address, quote: P.wrapped, perTradeMax: E18 / 10n, periodMax: E18 / 2n, periodSecs: DAY, maxBuys: 5,
      totalMax: E18, maxMcap: 2n ** 128n - 1n, validUntil: t0 + 7 * DAY, maxLossBps: 5000,
    })).wait();
    const id = await budgets.budgetCount();
    const userWbnb = await wbnb.balanceOf(user.address);

    // The contract checks the coin is four.meme's, not that it graduated: with no pool, the v2 venue has nothing to use.
    await failsWith(budgets.connect(executor).buy(id, coinAddr, V.v2, E18 / 100n, 1n), /VenueNotAllowed/, budgets.interface);
    // Anyone can create the pair (here, at the address its CREATE2 salt gives)...
    const [t0a, t1a] = coinAddr.toLowerCase() < P.wrapped.toLowerCase() ? [coinAddr, P.wrapped] : [P.wrapped, coinAddr];
    const predicted = ethers.getCreate2Address(P.factory, ethers.solidityPackedKeccak256(['address', 'address'], [t0a, t1a]), PAIR_INIT_CODE_HASH);
    await (await factory.createPair(coinAddr, P.wrapped)).wait();
    const pair = await factory.getPair(coinAddr, P.wrapped);
    assert.equal(pair.toLowerCase(), predicted.toLowerCase());
    // ...but nobody can put the coin in it before four.meme migrates it: the coin refuses transfers to it, and the
    // curve refuses to deliver to it.
    await (await manager.buyTokenAMAP(coinAddr, attacker.address, E18 / 10n, 0n, { value: E18 / 10n })).wait();
    const have = await coin.balanceOf(attacker.address);
    assert.ok(have > 0n);
    await (await coin.transfer(ethers.Wallet.createRandom().address, have / 100n)).wait(); // other transfers work
    await failsWith(coin.transfer(pair, have / 10n), /blocked before migration/);
    await failsWith(manager.buyTokenAMAP(coinAddr, pair, E18 / 100n, 0n, { value: E18 / 100n }));
    assert.equal(await coin.balanceOf(pair), 0n);
    // So the v2 venue's buy reaches an empty pool, and nothing comes out: refused.
    await failsWith(budgets.connect(executor).buy(id, coinAddr, V.v2, E18 / 100n, 1n), /INSUFFICIENT_OUTPUT_AMOUNT/, budgets.interface);
    assert.equal(await wbnb.balanceOf(user.address), userWbnb, 'nothing left the user');
    // The curve buy works, as it should.
    await (await budgets.connect(executor).buy(id, coinAddr, V.four, E18 / 100n, 1n)).wait();
    assert.ok(await coin.balanceOf(await budgets.holdOf(user.address)) > 0n);
  });

  it("holds (brief, not confirmed): a stranger's clone of four.meme's token isn't listed by four.meme's manager through any call open to a stranger", async function (t) {
    if (!ethers) return t.skip('no BNB Chain RPC');
    const [, , , attacker] = await ethers.getSigners();
    const manager = new ethers.Contract(P.manager, MANAGER, attacker);
    const made = await (await attacker.sendTransaction({ data: '0x3d602d80600a3d3981f3' + cloneCode.slice(2) })).wait();
    const clone = made.contractAddress;
    const FOUR_TOKEN = ['function init(((uint256,address,string,string,uint256),address,address,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256))'];
    const supply = 10n ** 27n;
    await (await new ethers.Contract(clone, FOUR_TOKEN, attacker).init([[supply, P.wrapped, 'Fake', 'FAKE', supply], attacker.address, attacker.address, 1, 3, 4, 10, 75, 11, 0, 0, 5n * 10n ** 22n, 10n ** 22n])).wait();
    assert.equal((await manager._tokenInfos(clone)).base, ZERO, 'not listed');
    // The manager's functions that take a token (read from its code; the proxy's source isn't published).
    await failsWith(manager.migrate(clone), /SELF/);
    await failsWith(manager.addLiquidity(clone));
    await failsWith(manager.addTemplate(clone, 9));
    await failsWith(manager.suspendTrading(clone, false));
    await failsWith(manager.buyAndBurn(clone, attacker.address, 0));
    await failsWith(manager.createToken('0x' + '00'.repeat(64), '0x' + '00'.repeat(65)));
    assert.equal((await manager._tokenInfos(clone)).base, ZERO, 'still not listed');
  });
});
