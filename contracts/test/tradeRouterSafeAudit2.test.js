/**
 * Second Opus audit of the Trade Router and the Safe Module (25 December 2026): the proofs on copies of real chains.
 *
 * Each `TS2-n` test was a finding's proof, which failed against the code as audited; with the fixes it is the
 * finding's regression test, doing what the app now does (the stop's calls from permissions.stop, the setup's sizes
 * from src/routes/trading.js) and asserting what the code and the docs now promise. Each `holds:` test is an attack
 * that was tried and refused. The proofs that need no fork are in
 * TradeRouterSafeAudit2.t.sol.
 *
 *   npx hardhat test nodejs test/tradeRouterSafeAudit2.test.js
 *
 * The first part runs on a copy of Base Sepolia (hardhat.config.js's default network), against MetaMask's real
 * DelegationManager and enforcers (v1.3.0), a real Safe 1.4.1 and Coinbase's real Smart Wallet factory and Spend
 * Permission Manager, as test/breakIt.test.js and test/walletsBreakIt.test.js do. The second runs on a copy of Base
 * (latest block) against 0x's real AllowanceHolder, Base's real USDC and WETH and the real Chainlink feeds of
 * config/base.json, with a hostile stand-in Settler (skipped when Base's RPC can't be reached, or with ROUTER_FORK=0).
 */
import assert from 'node:assert/strict';
import { describe, it, before } from 'node:test';
import { network } from 'hardhat';
import { DELEGATOR_CONTRACTS } from '@metamask/delegation-deployments';
import * as abis from '@metamask/delegation-abis';
import * as core from '@metamask/delegation-core';
import { loadParams, routerArgs } from '../scripts/lib/routerDeploy.js';

const MM = DELEGATOR_CONTRACTS['1.3.0'][84532];
const SPM = '0xf85210B21cC50302F477BA56686d2019dC9b67Ad';
const SAFE_L2 = '0x29fcB43b46531BcA003ddC8FCB67FFE91900C762';
const SAFE_FACTORY = '0x4e1DCf7AD4e460CfD30791CCC4F9c8a4f820ec67';
const SAFE_FALLBACK = '0xfd0732Dc9E303f09fCEf3a7388Ad10A83459Ec99';
const CB_FACTORY = '0xba5ed110efdba3d005bfc882d75358acbbb85842';
const DAY = 86400;
const USD = n => BigInt(Math.round(n * 1e8));
const SINGLE_DEFAULT_MODE = '0x' + '00'.repeat(32);
const BATCH_DEFAULT_MODE = '0x01' + '00'.repeat(31);
const SINGLE_TRY_MODE = '0x0001' + '00'.repeat(30);
const SAFE_ABI = [
  'function setup(address[] owners, uint256 threshold, address to, bytes data, address fallbackHandler, address paymentToken, uint256 payment, address paymentReceiver)',
  'function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures) payable returns (bool)',
  'function enableModule(address module)', 'function setFallbackHandler(address handler)',
];
const SAFE_FACTORY_ABI = ['function createProxyWithNonce(address singleton, bytes initializer, uint256 saltNonce) returns (address)', 'event ProxyCreation(address indexed proxy, address singleton)'];
const CB_FACTORY_ABI = ['function createAccount(bytes[] owners, uint256 nonce) payable returns (address)', 'function getAddress(bytes[] owners, uint256 nonce) view returns (address)'];
const CB_WALLET_ABI = ['function execute(address target, uint256 value, bytes data) payable', 'function addOwnerAddress(address owner)'];
const PERM = '(address account, address spender, address token, uint160 allowance, uint48 period, uint48 start, uint48 end, uint256 salt, bytes extraData)';
const SPM_ABI = [`function approve(${PERM} spendPermission) returns (bool)`, `function spend(${PERM} spendPermission, uint160 value)`,
  'error ExceededSpendPermission(uint256 value, uint256 allowance)'];

/** The compiler version solc writes into a contract's metadata ("solc" then major, minor, patch). */
const solcOf = code => { const i = code.lastIndexOf('64736f6c6343'); return i < 0 ? null : code.slice(i + 12, i + 18).match(/../g).map(h => parseInt(h, 16)).join('.'); };

describe('Trade Router and Safe Module, second Opus audit: MetaMask, Safe and Coinbase on a copy of Base Sepolia', function () {
  let ethers, funder, session, attacker, feeWallet, USDC, WETH, usdcFeed, wethFeed, venue, router, mod, dm;
  const ifaces = [];
  const now = async () => (await ethers.provider.getBlock('latest')).timestamp;
  const advance = async s => { await ethers.provider.send('evm_increaseTime', [s]); await ethers.provider.send('evm_mine', []); };
  const fund = a => ethers.provider.send('hardhat_setBalance', [a, '0x' + (10n ** 20n).toString(16)]);
  const usdc = n => ethers.parseUnits(String(n), 6);
  const fairRate = (pct = 100) => (10n ** 30n / 3000n) * BigInt(pct) / 100n; // USDC (6) -> WETH (18) at $3,000
  const sellRate = () => 3000n * 10n ** 6n;

  function decode(err) {
    const raw = String(err?.data || '').match(/0x[0-9a-f]{8,}/i)?.[0] || String(err?.message || '').match(/return data: (0x[0-9a-f]+)/i)?.[1];
    const out = [];
    let data = raw;
    for (let depth = 0; data && depth < 3; depth++) {
      let hit = null;
      for (const i of ifaces) { try { hit = i.parseError(data); if (hit) break; } catch { /* next */ } }
      if (!hit) break;
      out.push(hit.name);
      data = hit.name === 'SafeCallFailed' || hit.name === 'VenueFailed' ? hit.args[0] : null;
    }
    return out.join(' > ');
  }
  async function fails(promise, reason) {
    let err = null;
    try { await (await promise).wait?.(); } catch (e) { err = e; }
    assert.ok(err, `expected it to fail${reason ? ` (${reason})` : ''}, but it went through`);
    const text = [err.shortMessage, err.message, decode(err)].filter(Boolean).join(' | ');
    if (reason) assert.match(text, reason, `failed, but for another reason: ${text.slice(0, 400)}`);
    return text;
  }
  async function goesThrough(promise) {
    try { await (await promise).wait?.(); return null; } catch (e) { return decode(e) || e.shortMessage || e.message; }
  }

  async function swapParams({ amountIn, tokenIn = USDC, tokenOut = WETH, rate = fairRate(), to }) {
    return {
      tokenIn: tokenIn.target, tokenOut: tokenOut.target, amountIn, minAmountOut: 0n, venue: venue.target, spender: venue.target,
      venueCalldata: venue.interface.encodeFunctionData('swap', [tokenIn.target, tokenOut.target, amountIn - amountIn / 100n, rate, to ?? router.target]),
      deadline: (await now()) + 600,
    };
  }
  const swapData = async opts => router.interface.encodeFunctionData('swap', [await swapParams(opts)]);

  // ── MetaMask ──
  async function signDelegation({ delegate, delegator, caveats, salt }, signer) {
    const domain = { name: 'DelegationManager', version: '1', chainId: 84532, verifyingContract: MM.DelegationManager };
    const types = {
      Delegation: [{ name: 'delegate', type: 'address' }, { name: 'delegator', type: 'address' }, { name: 'authority', type: 'bytes32' }, { name: 'caveats', type: 'Caveat[]' }, { name: 'salt', type: 'uint256' }],
      Caveat: [{ name: 'enforcer', type: 'address' }, { name: 'terms', type: 'bytes' }],
    };
    const value = { delegate, delegator, authority: core.ROOT_AUTHORITY, caveats: caveats.map(c => ({ enforcer: c.enforcer, terms: c.terms })), salt };
    return { delegate, delegator, authority: core.ROOT_AUTHORITY, caveats, salt, signature: await signer.signTypedData(domain, types, value) };
  }
  /** The five caveats GET /v1/trading/auto/delegation builds, and the registry requires (src/trade/permissions.js). */
  const nonces = () => new ethers.Interface(['function currentNonce(address,address) view returns (uint256)', 'function incrementNonce(address)']);
  const rektbullCaveats = ({ expiry, redeemer, nonce = 0n }) => [
    { enforcer: MM.RedeemerEnforcer, terms: core.createRedeemerTerms({ redeemers: [redeemer] }), args: '0x' },
    { enforcer: MM.TimestampEnforcer, terms: core.createTimestampTerms({ afterThreshold: 0, beforeThreshold: expiry }), args: '0x' },
    { enforcer: MM.AllowedTargetsEnforcer, terms: core.createAllowedTargetsTerms({ targets: [router.target] }), args: '0x' },
    { enforcer: MM.AllowedMethodsEnforcer, terms: core.createAllowedMethodsTerms({ selectors: [router.interface.getFunction('swap').selector] }), args: '0x' },
    { enforcer: MM.NonceEnforcer, terms: core.createNonceTerms({ nonce: ethers.toBeHex(nonce) }), args: '0x' },
  ];
  const nonceOf = async who => BigInt(await ethers.provider.call({ to: MM.NonceEnforcer, data: nonces().encodeFunctionData('currentNonce', [MM.DelegationManager, who]) }));
  const single = (target, data) => ethers.solidityPacked(['address', 'uint256', 'bytes'], [target, 0, data]);
  const redeem = (d, execution, by, mode = SINGLE_DEFAULT_MODE) => dm.connect(by).redeemDelegations([core.encodeDelegations([d])], [mode], [execution]);

  /** A fresh MetaMask smart account (EIP-7702) with test tokens and standing approvals to the router, as the page sets up. */
  async function metamaskUser() {
    const user = ethers.Wallet.createRandom().connect(ethers.provider);
    await fund(user.address);
    const auth = await user.authorize({ address: MM.EIP7702StatelessDeleGatorImpl, nonce: await user.getNonce(), chainId: 84532 });
    await (await funder.sendTransaction({ type: 4, to: user.address, data: '0x', authorizationList: [auth], gasLimit: 200000 })).wait();
    await USDC.mint(user.address, usdc(10_000));
    for (const t of [USDC, WETH]) await (await t.connect(user).approve(router.target, ethers.MaxUint256)).wait();
    return user;
  }

  // ── Safe ──
  async function newSafe({ session: key = session.address } = {}) {
    const owner = ethers.Wallet.createRandom().connect(ethers.provider);
    await fund(owner.address);
    const setup = new ethers.Interface(SAFE_ABI).encodeFunctionData('setup', [[owner.address], 1, ethers.ZeroAddress, '0x', SAFE_FALLBACK, ethers.ZeroAddress, 0, ethers.ZeroAddress]);
    const factory = new ethers.Contract(SAFE_FACTORY, SAFE_FACTORY_ABI, funder);
    const rc = await (await factory.createProxyWithNonce(SAFE_L2, setup, BigInt(Date.now()) * 1000n + BigInt(Math.floor(Math.random() * 1e6)))).wait();
    const proxy = rc.logs.map(l => { try { return factory.interface.parseLog(l); } catch { return null; } }).find(l => l?.name === 'ProxyCreation').args.proxy;
    const safe = new ethers.Contract(proxy, SAFE_ABI, ethers.provider);
    const fromSafe = async (to, data) => {
      const sig = ethers.concat([ethers.zeroPadValue(owner.address, 32), ethers.ZeroHash, '0x01']);
      return (await safe.connect(owner).execTransaction(to, 0, data, 0, 0, 0, 0, ethers.ZeroAddress, ethers.ZeroAddress, sig)).wait();
    };
    // The Safe's setup transactions (GET /v1/trading/auto/setup?wallet_type=safe), in order.
    await USDC.mint(proxy, usdc(10_000));
    await fromSafe(proxy, safe.interface.encodeFunctionData('enableModule', [mod.target]));
    for (const t of [USDC, WETH]) await fromSafe(t.target, t.interface.encodeFunctionData('approve', [router.target, ethers.MaxUint256]));
    const validUntil = (await now()) + 7 * DAY - 600;
    await fromSafe(router.target, router.interface.encodeFunctionData('setLimits', [USD(500), USD(10_000), DAY, validUntil]));
    if (key) await fromSafe(mod.target, mod.interface.encodeFunctionData('setSession', [key, validUntil]));
    return { safe, fromSafe, owner };
  }

  before(async function () {
    ({ ethers } = await network.create());
    assert.ok((await ethers.provider.getCode(MM.DelegationManager)).length > 2, 'MetaMask DelegationManager not found on the forked chain');
    assert.ok((await ethers.provider.getCode(SAFE_L2)).length > 2, 'Safe not found on the forked chain');
    assert.ok((await ethers.provider.getCode(SPM)).length > 2, 'Coinbase Spend Permission Manager not found');
    [funder] = await ethers.getSigners();
    session = ethers.Wallet.createRandom().connect(ethers.provider);
    attacker = ethers.Wallet.createRandom().connect(ethers.provider);
    feeWallet = ethers.Wallet.createRandom().address;
    for (const w of [session, attacker]) await fund(w.address);
    const Token = await ethers.getContractFactory('MockERC20');
    USDC = await Token.deploy('USD Coin', 'USDC', 6);
    WETH = await Token.deploy('Wrapped Ether', 'WETH', 18);
    const Feed = await ethers.getContractFactory('MockFeed');
    usdcFeed = await Feed.deploy(8, 100000000n);
    wethFeed = await Feed.deploy(8, 300000000000n);
    venue = await (await ethers.getContractFactory('MockVenue')).deploy();
    // Test feeds never update on their own, so prices up to a year old are accepted here (as in safeModuleAudit.test.js).
    router = await (await ethers.getContractFactory('RektBullTradeRouter')).deploy(
      feeWallet, 100, 200, ethers.ZeroAddress, SPM, [venue.target], [USDC.target, WETH.target], [usdcFeed.target, wethFeed.target], [365 * DAY, 365 * DAY]);
    mod = await (await ethers.getContractFactory('RektBullSafeModule')).deploy(router.target);
    dm = new ethers.Contract(MM.DelegationManager, abis.DelegationManager, ethers.provider);
    ifaces.push(router.interface, mod.interface, dm.interface, new ethers.Interface(abis.EIP7702StatelessDeleGator), new ethers.Interface(SPM_ABI));
  });

  // ── Findings (regression tests for the fixes) ─────────────────────────

  it('TS2-1: "Stop all automatic trading" (router.revoke and the nonce) ends a MetaMask delegation for good, not until the next limits', async function () {
    const user = await metamaskUser();
    const oldKey = ethers.Wallet.createRandom().connect(ethers.provider);
    const newKey = ethers.Wallet.createRandom().connect(ethers.provider);
    for (const k of [oldKey, newKey]) await fund(k.address);
    let expiry = (await now()) + 7 * DAY - 600;
    await (await router.connect(user).setLimits(USD(500), USD(10_000), DAY, expiry)).wait();
    const d1 = await signDelegation({ delegate: oldKey.address, delegator: user.address, caveats: rektbullCaveats({ expiry, redeemer: oldKey.address, nonce: await nonceOf(user.address) }), salt: 11n }, user);
    await (await redeem(d1, single(router.target, await swapData({ amountIn: usdc(50) })), oldKey)).wait(); // it trades
    // The page's stop (public/trade.js "l-revoke", the calls permissions.stop gives): the router's revoke(), and the
    // wallet's nonce moved on at MetaMask's NonceEnforcer, from the wallet.
    await (await router.connect(user).revoke()).wait();
    await (await user.sendTransaction({ to: MM.NonceEnforcer, data: nonces().encodeFunctionData('incrementNonce', [MM.DelegationManager]) })).wait();
    await fails(redeem(d1, single(router.target, await swapData({ amountIn: usdc(50) })), oldKey));
    // Later RektBull has moved to a new key (SESSION_KEYS.md section 4), and the user turns automatic trading on again:
    // limits from their wallet ("Save limits"), then a delegation to the new key ("Sign the permission").
    expiry = (await now()) + 7 * DAY - 600;
    await (await router.connect(user).setLimits(USD(500), USD(10_000), DAY, expiry)).wait();
    const d2 = await signDelegation({ delegate: newKey.address, delegator: user.address, caveats: rektbullCaveats({ expiry, redeemer: newKey.address, nonce: await nonceOf(user.address) }), salt: 12n }, user);
    await (await redeem(d2, single(router.target, await swapData({ amountIn: usdc(50) })), newKey)).wait();
    // The old key, with the delegation the user stopped:
    // The old key, with the delegation the user stopped: refused by its nonce, for good.
    await fails(redeem(d1, single(router.target, await swapData({ amountIn: usdc(500) })), oldKey), /NonceEnforcer:invalid-nonce/);
  });

  it('TS2-2: "Stop all automatic trading" for a Safe (the module\'s revokeFor, from the signed-in owner) stops the Safe', async function () {
    const { safe, owner } = await newSafe();
    await (await mod.connect(session).swap(safe.target, await swapParams({ amountIn: usdc(100) }))).wait(); // it trades
    // The page's stop sends what permissions.stop gives, from state.address (for a Safe, the owner's own wallet): the
    // module's revokeFor(safe) for each Safe it linked, and the router's revoke() for the owner's own limits.
    await (await mod.connect(owner).revokeFor(safe.target)).wait();
    await (await router.connect(owner).revoke()).wait();
    const why = await goesThrough(mod.connect(session).swap(safe.target, await swapParams({ amountIn: usdc(500) })));
    assert.notEqual(why, null, 'the session key still trades the Safe after "Stop all automatic trading"');
  });

  it('TS2-4: an exit from a Coinbase Smart Wallet must not be blocked: one sale of a two-day position, as the exit watcher sends', async function () {
    const owner = ethers.Wallet.createRandom().connect(ethers.provider);
    await fund(owner.address);
    const factory = new ethers.Contract(CB_FACTORY, CB_FACTORY_ABI, funder);
    const owners = [ethers.AbiCoder.defaultAbiCoder().encode(['address'], [owner.address])];
    const nonce = BigInt(Date.now());
    const addr = await factory.getFunction('getAddress')(owners, nonce);
    await (await factory.createAccount(owners, nonce)).wait();
    const wallet = new ethers.Contract(addr, CB_WALLET_ABI, ethers.provider);
    const exec = (to, data) => wallet.connect(owner).execute(to, 0, data).then(t => t.wait());
    const spm = new ethers.Contract(SPM, SPM_ABI, ethers.provider);
    await (await wallet.connect(owner).addOwnerAddress(SPM)).wait();
    // GET /v1/trading/auto/setup?wallet_type=coinbase: per token, the daily limit's worth at today's price, per day.
    const perTrade = 500, perDay = 1000;
    const t = await now();
    const validUntil = t + 7 * DAY - 600;
    // As the setup now sizes them (TS2-4): the base asset at the daily limit, a token the router buys at twice the
    // limits over the whole permission, so a position can be sold in one exit.
    const days = 7;
    const perm = async token => ({ account: addr, spender: router.target, token: token.target, allowance: await router.amountForUsd(token.target, token === USDC ? USD(perDay) : USD(perDay * days * 2)), period: DAY, start: t - 300, end: validUntil, salt: BigInt(token === USDC ? 1 : 2), extraData: '0x' });
    const usdcPerm = await perm(USDC), wethPerm = await perm(WETH);
    await exec(router.target, router.interface.encodeFunctionData('setLimits', [USD(perTrade), USD(perDay), DAY, validUntil]));
    await exec(router.target, router.interface.encodeFunctionData('setOperator', [session.address]));
    for (const p of [usdcPerm, wethPerm]) await exec(SPM, spm.interface.encodeFunctionData('approve', [p]));
    await USDC.mint(addr, usdc(5_000));
    // Two days of automatic buys at the daily limit.
    for (let day = 0; day < 2; day++) {
      for (let i = 0; i < 2; i++) await (await router.connect(session).swapWithSpendPermission(usdcPerm, await swapParams({ amountIn: usdc(500) }))).wait();
      await advance(DAY + 1);
    }
    const position = await WETH.balanceOf(addr);
    assert.equal(await router.boughtByRouter(addr, WETH.target), position, 'all of it is exempt from the router\'s limits');
    // The exit watcher sells the whole position (src/trade/exits.js), every 15 minutes until it goes through.
    const why = await goesThrough(router.connect(session).swapWithSpendPermission(wethPerm, await swapParams({ amountIn: position, tokenIn: WETH, tokenOut: USDC, rate: sellRate() })));
    assert.equal(why, null, `the exit of the whole position was refused: ${why}`);
  });

  it('TS2-5: an outsider must not be able to set a Safe\'s limits or trade it through the Safe\'s fallback handler', async function () {
    const { safe, fromSafe } = await newSafe({ session: null });
    // Misconfiguration, as in the module's L-2: the router is (also) the Safe's fallback handler.
    await fromSafe(safe.target, safe.interface.encodeFunctionData('setFallbackHandler', [router.target]));
    const viaSafe = new ethers.Contract(safe.target, router.interface, attacker);
    const set = await goesThrough(viaSafe.setLimits(USD(1e12), USD(1e12), DAY, (await now()) + 30 * DAY - 600, { gasLimit: 500000 }));
    assert.notEqual(set, null, 'the forwarded setLimits must be refused (exact calldata)');
    for (const call of [viaSafe.revoke({ gasLimit: 500000 }), viaSafe.setOperator(attacker.address, { gasLimit: 500000 })]) {
      assert.notEqual(await goesThrough(call), null, 'a forwarded revoke or setOperator must be refused too');
    }
    assert.equal(await router.operatorOf(safe.target), ethers.ZeroAddress);
    const limits = await router.limits(safe.target);
    const why = await goesThrough(viaSafe.swap(await swapParams({ amountIn: usdc(5_000), rate: fairRate(99) }), { gasLimit: 1_000_000 })); // 1% under fair (98% rounds under the floor)
    const swapped = why === null ? 'went through' : `was refused (${why})`;
    assert.ok(limits.perTradeUsd === USD(500) && why !== null,
      `an outsider set the Safe's limits to $${Number(limits.perTradeUsd) / 1e8} a trade, and their $5,000 trade of the Safe's USDC at 1% under fair ${swapped}`);
  });

  it('TS2-6: the router and the module are not built with solc 0.8.24 via IR (SOL-2026-7, SOL-2026-10), as DB2-3 moved the budgets off it', async function () {
    const r = String(await ethers.provider.getCode(router.target));
    const m = String(await ethers.provider.getCode(mod.target));
    const v = [solcOf(r), solcOf(m)];
    const newer = x => { const [a, b, c] = x.split('.').map(Number); return a > 0 || b > 8 || (b === 8 && c >= 39); };
    assert.ok(v.every(newer), `built with solc ${v.join(' and ')}`);
  });

  // ── Held (these pass: the attack was refused) ─────────────────────────

  it('holds: no batch or try mode gets past the five caveats, even a batch of nothing but the router\'s swap', async function () {
    const user = await metamaskUser();
    const expiry = (await now()) + 7 * DAY - 600;
    await (await router.connect(user).setLimits(USD(500), USD(10_000), DAY, expiry)).wait();
    const d = await signDelegation({ delegate: session.address, delegator: user.address, caveats: rektbullCaveats({ expiry, redeemer: session.address }), salt: 21n }, user);
    const batch = calls => ethers.AbiCoder.defaultAbiCoder().encode(['tuple(address,uint256,bytes)[]'], [calls]);
    const swap = await swapData({ amountIn: usdc(50) });
    const steal = USDC.interface.encodeFunctionData('transfer', [attacker.address, usdc(1_000)]);
    await fails(redeem(d, batch([[router.target, 0, swap], [USDC.target, 0, steal]]), session, BATCH_DEFAULT_MODE), /CallType|call type|reverted/i);
    await fails(redeem(d, batch([[router.target, 0, swap], [router.target, 0, swap]]), session, BATCH_DEFAULT_MODE), /CallType|call type|reverted/i);
    await fails(redeem(d, single(router.target, swap), session, SINGLE_TRY_MODE), /ExecType|exec type|reverted/i);
    for (const data of [router.interface.encodeFunctionData('setOperator', [attacker.address]),
      router.interface.encodeFunctionData('swapWithSpendPermission', [[user.address, router.target, USDC.target, 1, DAY, 0, expiry, 0, '0x'], await swapParams({ amountIn: usdc(1) })])]) {
      await fails(redeem(d, single(router.target, data), session), /method|allowed/i);
    }
    await (await redeem(d, single(router.target, swap), session)).wait(); // the one thing it allows
    assert.equal(await USDC.balanceOf(attacker.address), 0n);
    assert.equal(await router.operatorOf(user.address), ethers.ZeroAddress);
  });

  it('holds: one owner\'s revokeFor(safe), from the same signed-in wallet, stops the Safe at once (the remedy for TS2-2)', async function () {
    const { safe, owner } = await newSafe();
    await (await mod.connect(owner).revokeFor(safe.target)).wait();
    await fails(mod.connect(session).swap(safe.target, await swapParams({ amountIn: usdc(100) })), /NotSessionKey/);
  });

  it('holds: a Safe\'s fallback handler forwards nothing that matters to the module: retire() and swap() act on the Safe\'s own address', async function () {
    const A = await newSafe({ session: null });
    await A.fromSafe(A.safe.target, A.safe.interface.encodeFunctionData('setFallbackHandler', [mod.target]));
    const B = await newSafe();
    const viaA = new ethers.Contract(A.safe.target, mod.interface, attacker);
    await goesThrough(viaA.retire({ gasLimit: 300000 }));
    assert.equal(await mod.retired(session.address), false, 'RektBull\'s key is not retired');
    await fails(viaA.swap(B.safe.target, await swapParams({ amountIn: usdc(100) }), { gasLimit: 1_000_000 }));
    assert.equal((await mod.sessions(B.safe.target)).key, session.address);
    await (await mod.connect(session).swap(B.safe.target, await swapParams({ amountIn: usdc(100) }))).wait(); // B still trades
  });

  it('holds: a Coinbase operator can\'t use another wallet\'s permission or one to another spender, and the router keeps nothing', async function () {
    const other = ethers.Wallet.createRandom().address;
    const t = await now();
    const sp = { account: other, spender: router.target, token: USDC.target, allowance: usdc(1_000), period: DAY, start: t - 300, end: t + DAY, salt: 7n, extraData: '0x' };
    await fails(router.connect(session).swapWithSpendPermission(sp, await swapParams({ amountIn: usdc(10) })), /NotAllowed/);
    await fails(router.connect(session).swapWithSpendPermission({ ...sp, spender: venue.target }, await swapParams({ amountIn: usdc(10) })), /NotAllowed/);
    assert.equal(await USDC.balanceOf(router.target), 0n);
    assert.equal(await WETH.balanceOf(router.target), 0n);
  });
});

describe('Trade Router, second Opus audit: a hostile Settler behind 0x\'s real AllowanceHolder, on a copy of Base', function () {
  let ethers = null, router, settler, usdcT, wethT, user, attacker, AH, SETTLER, AHI, R, cfg;
  const E18 = 10n ** 18n;
  const ERC20 = ['function balanceOf(address) view returns (uint256)', 'function approve(address,uint256) returns (bool)', 'function allowance(address,address) view returns (uint256)',
    'function transfer(address,uint256) returns (bool)', 'function transferFrom(address,address,uint256) returns (bool)'];

  before(async function () {
    if (process.env.ROUTER_FORK === '0') return;
    try {
      ({ ethers } = await network.create('baseMainnetFork'));
      await ethers.provider.send('evm_mine', []);
    } catch (e) {
      console.log(`  (skipping: ${String(e.message).slice(0, 120)})`);
      ethers = null;
      return;
    }
    cfg = loadParams('base');
    AH = cfg.venues[0].address;
    const [, u, a] = await ethers.getSigners();
    user = u; attacker = a;
    const feeWallet = ethers.Wallet.createRandom().address;
    router = await ethers.deployContract('RektBullTradeRouter', routerArgs(cfg, feeWallet));
    R = router.interface;
    SETTLER = (await ethers.getContractFactory('Audit2ProbeSettler')).interface;
    AHI = new ethers.Interface(['function exec(address operator, address token, uint256 amount, address target, bytes data) payable returns (bytes)',
      'function transferFrom(address token, address owner, address recipient, uint256 amount) returns (bool)']);
    settler = await ethers.deployContract('Audit2ProbeSettler', [AH]);
    const tok = s => cfg.tokens.find(t => t.symbol === s).address;
    usdcT = new ethers.Contract(tok('USDC'), ERC20, ethers.provider);
    wethT = new ethers.Contract(tok('WETH'), ERC20, ethers.provider);
    // Real USDC and WETH from Uniswap v3's WETH/USDC pool (impersonated): the user's USDC, the Settler's WETH to pay with,
    // and some of each stuck in the router by mistake.
    const factory = new ethers.Contract('0x33128a8fc17869897dce68ed026d694621f6fdfd', ['function getPool(address, address, uint24) view returns (address)'], ethers.provider);
    const pool = await factory.getPool(wethT.target, usdcT.target, 500);
    const whale = await ethers.getImpersonatedSigner(pool);
    await ethers.provider.send('hardhat_setBalance', [whale.address, '0x56BC75E2D63100000']);
    await (await usdcT.connect(whale).transfer(user.address, 10_000n * 10n ** 6n)).wait();
    await (await wethT.connect(whale).transfer(settler.target, E18)).wait();
    await (await usdcT.connect(whale).transfer(router.target, 10n ** 6n)).wait();
    await (await wethT.connect(whale).transfer(router.target, E18 / 1000n)).wait();
    const t = (await ethers.provider.getBlock('latest')).timestamp;
    await (await router.connect(user).setLimits(USD(500), USD(10_000), DAY, t + 7 * DAY - 600)).wait();
    await (await usdcT.connect(user).approve(router.target, ethers.MaxUint256)).wait();
    await (await usdcT.connect(user).approve(AH, ethers.MaxUint256)).wait(); // as a 0x user would have, for their own trades
  });

  const deadline = async () => BigInt((await ethers.provider.getBlock('latest')).timestamp + 300);
  async function trade({ amountIn, probes = [], to, give }) {
    const toTrade = amountIn - amountIn / 100n;
    const run = SETTLER.encodeFunctionData('run', [usdcT.target, toTrade, probes, wethT.target, to ?? router.target, give]);
    return {
      tokenIn: usdcT.target, tokenOut: wethT.target, amountIn, minAmountOut: 0n, venue: AH, spender: AH,
      venueCalldata: AHI.encodeFunctionData('exec', [settler.target, usdcT.target, toTrade, settler.target, run]), deadline: await deadline(),
    };
  }
  const fairFor = async amountIn => router.amountForUsd(wethT.target, await router.valueUsd(usdcT.target, amountIn - amountIn / 100n));

  it('holds: the Settler gets exactly the trade\'s input: no reentry, no more than lent, no other token, no approval of the user\'s; the user gets the output', async function () {
    if (!ethers) return;
    const amountIn = 100n * 10n ** 6n;
    const fair = await fairFor(amountIn);
    const give = fair * 985n / 1000n;
    const inner = await trade({ amountIn: 10n ** 6n, to: attacker.address, give: 0n });
    const E = new ethers.Interface(ERC20);
    const probes = [
      [router.target, 0n, R.encodeFunctionData('swap', [inner])],
      [AH, 0n, AHI.encodeFunctionData('transferFrom', [usdcT.target, router.target, settler.target, 1n])], // more than it was lent
      [AH, 0n, AHI.encodeFunctionData('transferFrom', [wethT.target, router.target, settler.target, 1n])], // another of the router's tokens
      [AH, 0n, AHI.encodeFunctionData('transferFrom', [usdcT.target, user.address, settler.target, 1n])], // the user's own approval to AllowanceHolder
      [usdcT.target, 0n, E.encodeFunctionData('transferFrom', [user.address, settler.target, 1n])],
      [usdcT.target, 0n, E.encodeFunctionData('transferFrom', [router.target, settler.target, 1n])],
      [cfg.spendPermissionManager, 0n, new ethers.Interface(SPM_ABI).encodeFunctionData('spend', [[user.address, router.target, usdcT.target, 1n, DAY, 0, 2 ** 40, 0n, '0x'], 1n])],
    ];
    const before = { user: await usdcT.balanceOf(user.address), weth: await wethT.balanceOf(user.address), rU: await usdcT.balanceOf(router.target), rW: await wethT.balanceOf(router.target) };
    await (await router.connect(user).swap(await trade({ amountIn, probes, give }))).wait();
    const [ok] = await settler.results();
    assert.deepEqual(Array.from(ok), probes.map(() => false), `a probe went through: ${Array.from(ok).map((x, i) => (x ? i : null)).filter(x => x !== null)}`);
    assert.equal(before.user - (await usdcT.balanceOf(user.address)), amountIn, 'the user paid the trade, no more');
    assert.equal((await wethT.balanceOf(user.address)) - before.weth, give, 'the output went to the user');
    assert.equal(await usdcT.balanceOf(router.target), before.rU, 'the stuck USDC is where it was');
    assert.equal(await wethT.balanceOf(router.target), before.rW, 'the stuck WETH is where it was');
    assert.equal(await usdcT.allowance(router.target, AH), 0n, 'no approval left to AllowanceHolder');
  });

  it('holds: a Settler that pays someone else, or under the 2% bound of Chainlink\'s price, reverts the whole trade', async function () {
    if (!ethers) return;
    const amountIn = 100n * 10n ** 6n;
    const fair = await fairFor(amountIn);
    const before = await usdcT.balanceOf(user.address);
    for (const p of [await trade({ amountIn, to: attacker.address, give: fair }), await trade({ amountIn, give: fair * 979n / 1000n })]) {
      let err = null;
      try { await (await router.connect(user).swap(p)).wait(); } catch (e) { err = e; }
      assert.ok(err, 'the trade went through');
      assert.match(String(err.data || err.message), new RegExp(R.getError('BelowMinimum').selector.slice(2)), 'refused by the price floor');
    }
    assert.equal(await usdcT.balanceOf(user.address), before);
    assert.equal(await wethT.balanceOf(attacker.address), 0n);
  });
});
