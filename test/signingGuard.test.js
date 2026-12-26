/**
 * The browser's signing guard (public/guard.js, docs/SIGNING_GUARD.md): what the server's own builders prepare passes,
 * and the same request with an address or argument a compromised API would swap in is refused before the wallet
 * sees it.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { ethers } = require('ethers');
const k = require('@solana/kit');
const core = require('@metamask/delegation-core');
const env = require('../src/config/env');
const guardPins = require('../src/pages/guardPins');
const { createGuard, b58encode } = require('../public/guard');
const H = require('../public/hl-core');
const A = require('../public/aster-core');
const gmx = require('../src/gmx/constants');
const cow = require('../src/trade/cow');
const memeOrderTx = require('../src/trade/memeOrderTx');
const memeBudgetTx = require('../src/trade/memeBudgetTx');
const dexBudgetTx = require('../src/trade/dexBudgetTx');
const yieldCalls = require('../src/yield/calls');
const networks = require('../src/trade/networks');
const permissions = require('../src/trade/permissions');
const pmContracts = require('../src/polymarket/contracts');
const op = require('../src/trade/solanaOrderProgram');
const solanaOrderTx = require('../src/trade/solanaOrderTx');
const solanaBudgetTx = require('../src/trade/solanaBudgetTx');

const addr = n => '0x' + n.repeat(20);
const USER = addr('ab');
const EVIL = addr('66');
const FEE = addr('11');
const EXECUTOR = addr('e1');
const CHECKER = addr('c1');
const SESSION = addr('5e');
const HL_BUILDER = addr('b1');
const ASTER_AGENT = addr('a7');
const ASTER_BUILDER = addr('a8');
const PM_SESSION = addr('9a');
const MEME_ROUTER = addr('7e');
const MEME_BUDGETS = addr('7b');
const DEX_BUDGETS = addr('7d');
const USDC_BASE = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const WETH_BASE = '0x4200000000000000000000000000000000000006';
const AH = '0x0000000000001ff3684f28c67538d4d072c22734';
const sol = () => b58encode(ethers.randomBytes(32));
const SOL_USER = sol();
const SOL_FEE = sol();
const SOL_PROGRAM = sol();
const SOL_EXECUTOR = sol();
const SOL_CHECKER = sol();

const xpubNode = ethers.HDNodeWallet.fromPhrase(ethers.Wallet.createRandom().mnemonic.phrase, '', "m/44'/60'/0'/0");
const settings = {
  ...env,
  swapFeeWalletEvm: FEE, claimFeeWalletEvm: FEE, yieldFeeWalletEvm: FEE, polymarketFeeWallet: FEE, topupTreasuryEvm: FEE, x402PayTo: FEE,
  memeRouters: { base: MEME_ROUTER }, memeOrdersExecutor: EXECUTOR, memeBudgets: { base: MEME_BUDGETS }, dexBudgets: { base: DEX_BUDGETS },
  memeBudgetsExecutor: EXECUTOR, dexBudgetsChecker: CHECKER, sessionKeyAddress: SESSION,
  hlBuilderAddress: HL_BUILDER, hlBuilderFeeTenthsBps: 25, hlProposalFeeTenthsBps: 50, hlAutoFeeTenthsBps: 50, hlAutoProfitCloseFeeTenthsBps: 100,
  asterBuilderAddress: ASTER_BUILDER, asterBuilderFeeRate: '0.00025', asterAutoFeeRate: '0.0005', asterAutoProfitCloseFeeRate: '0.001',
  polymarketSessionAddress: PM_SESSION, asterAgentIpWhitelist: '203.0.113.7', polymarketBuilderCode: '', polymarketAiBuilderCode: '',
  siweDomain: 'rektbull.test', siweUri: 'https://rektbull.test',
  gmxUiFeeReceiver: addr('9f'), depositXpub: xpubNode.neuter().extendedKey,
  solanaOrdersProgramId: SOL_PROGRAM, solanaOrdersExecutor: SOL_EXECUTOR, solanaBudgetsChecker: SOL_CHECKER,
  swapFeeWalletSolana: SOL_FEE, topupTreasurySolana: '', solanaOrdersFeeWallet: '',
};
const PINS = JSON.parse(JSON.stringify(guardPins.build(settings))); // as the browser gets it
const location = { host: 'rektbull.test', origin: 'https://rektbull.test', pathname: '/trade' };
const guard = (over = {}) => createGuard({ pins: PINS, ethers, location: { ...location, ...over } });

const tx = (to, data, value = '0x0') => ({ from: USER, to, data, value });
const send = (g, call, chainId = 8453) => g.evm('eth_sendTransaction', [call], { address: USER, chainId });
const sign = (g, td, chainId = 8453) => g.evm('eth_signTypedData_v4', [USER, JSON.stringify(td)], { address: USER, chainId });
const refused = async (p, re) => {
  await assert.rejects(p, err => {
    assert.equal(err.code, 'rb_guard');
    if (re) assert.match(err.why, re);
    return true;
  });
};
const ERC20 = new ethers.Interface(['function approve(address,uint256)', 'function transfer(address,uint256)', 'function transferFrom(address,address,uint256)']);
const NFT = new ethers.Interface(['function setApprovalForAll(address,bool)', 'function safeTransferFrom(address,address,uint256)']);

test('the pins: every address is a lowercase address, and the script sets a frozen RB_PINS', () => {
  for (const [id, c] of Object.entries(PINS.evm)) {
    assert.ok(Number(id) > 0);
    for (const a of [...Object.keys(c.contracts), ...Object.keys(c.spenders)]) assert.match(a, /^0x[0-9a-f]{40}$/);
  }
  assert.equal(PINS.evm[8453].contracts[AH].kind, 'zeroex');
  assert.equal(PINS.zeroex.registry, '0x00000000000004533fe15556b1e086bb1a72ceae');
  assert.equal(PINS.evm[8453].contracts[MEME_ROUTER].kind, 'meme_router');
  assert.ok(PINS.evmPayees[FEE]);
  const script = guardPins.script(settings);
  const window = {};
  new Function('window', script)(window); // eslint-disable-line no-new-func
  assert.ok(Object.isFrozen(window.RB_PINS));
  assert.equal(window.RB_PINS.v, 1);
});

test('no pins, nothing signed', async () => {
  const g = createGuard({ pins: undefined, ethers, location });
  await refused(send(g, tx(USDC_BASE, ERC20.encodeFunctionData('approve', [AH, 5n]))), /didn't load/);
});

test('approvals: only to pinned spenders, unlimited only where pinned for it; revokes of pinned spenders, or on the Safety page (its approval cleanup)', async () => {
  const g = guard();
  await send(g, tx(USDC_BASE, ERC20.encodeFunctionData('approve', [AH, 5n])));
  // A revoke of an unpinned spender only on the Safety page (its approval cleanup): elsewhere approve(x, 0) may be an NFT's, approving #0 (GD-13).
  await refused(send(g, tx(USDC_BASE, ERC20.encodeFunctionData('approve', [EVIL, 0n]))), /on an NFT/);
  await send(g, tx(USDC_BASE, ERC20.encodeFunctionData('approve', [AH, 0n]))); // a pinned spender's revoke
  const onApprovals = createGuard({ pins: PINS, ethers, location: { host: 'rektbull.test', origin: 'https://rektbull.test', pathname: '/safety' } });
  await send(onApprovals, tx(USDC_BASE, ERC20.encodeFunctionData('approve', [EVIL, 0n])));
  await refused(send(g, tx(USDC_BASE, ERC20.encodeFunctionData('approve', [EVIL, 5n]))), /0x6666…6666/);
  await refused(send(g, tx(USDC_BASE, ERC20.encodeFunctionData('approve', [AH, ethers.MaxUint256]))), /all of a token/);
  await send(g, tx(USDC_BASE, ERC20.encodeFunctionData('approve', [MEME_ROUTER, ethers.MaxUint256]))); // RektBull's audited router
  const pm = pmContracts.C;
  await send(g, tx(pm.conditionalTokens, NFT.encodeFunctionData('setApprovalForAll', [pm.exchangeCtf, true])), 137);
  await send(g, tx(pm.conditionalTokens, NFT.encodeFunctionData('setApprovalForAll', [EVIL, false])), 137);
  await refused(send(g, tx(pm.conditionalTokens, NFT.encodeFunctionData('setApprovalForAll', [EVIL, true])), 137), /every token/);
  // The same spender on a chain it isn't pinned on.
  await refused(send(g, tx(USDC_BASE, ERC20.encodeFunctionData('approve', [MEME_ROUTER, 5n])), 1));
});

test('transfers: to the user, RektBull\'s fee wallets, or a deposit address from the pinned xpub', async () => {
  const g = guard();
  await send(g, tx(USDC_BASE, ERC20.encodeFunctionData('transfer', [FEE, 5n])));
  await send(g, tx(USDC_BASE, ERC20.encodeFunctionData('transfer', [USER, 5n])));
  await refused(send(g, tx(USDC_BASE, ERC20.encodeFunctionData('transfer', [EVIL, 5n]))), /neither your wallet/);
  await refused(send(g, tx(USDC_BASE, ERC20.encodeFunctionData('transferFrom', [USER, EVIL, 5n]))));
  await refused(send(g, tx(EVIL, '0x', '0x1')), /sends your coins/);
  await refused(send(g, tx(addr('42'), NFT.encodeFunctionData('safeTransferFrom', [USER, EVIL, 1n]))), /moves tokens/);

  const deposit = xpubNode.deriveChild(7).address;
  await refused(send(g, tx(USDC_BASE, ERC20.encodeFunctionData('transfer', [deposit, 5n]))));
  await refused(g.expectDeposit(deposit, 8), /isn't yours/);
  await g.expectDeposit(deposit, 7);
  await send(g, tx(USDC_BASE, ERC20.encodeFunctionData('transfer', [deposit, 5n])));
});

test('contracts: an unknown one only in shapes that can\'t move money; contract creation never', async () => {
  const g = guard();
  const I = new ethers.Interface(['function castVote(uint256,uint8)', 'function claim(uint256,address,uint256,bytes32[])', 'function delegate(address)', 'function doSomething(uint256)']);
  await send(g, tx(addr('42'), I.encodeFunctionData('castVote', [1n, 1])));
  await send(g, tx(addr('42'), I.encodeFunctionData('claim', [0n, USER, 5n, []])));
  await refused(send(g, tx(addr('42'), I.encodeFunctionData('claim', [0n, EVIL, 5n, []]))), /claims for/);
  await send(g, tx(addr('42'), I.encodeFunctionData('delegate', [USER])));
  await refused(send(g, tx(addr('42'), I.encodeFunctionData('delegate', [EVIL]))));
  await refused(send(g, tx(addr('42'), I.encodeFunctionData('doSomething', [1n]))), /doesn't use|don't use/);
  await refused(send(g, tx(addr('42'), I.encodeFunctionData('castVote', [1n, 1]), '0x5')), /with the call/);
  await refused(send(g, { from: USER, data: '0x6000' }), /deploys a contract/);
  await refused(g.evm('eth_sign', [USER, ethers.ZeroHash], { address: USER, chainId: 1 }), /raw hash/);
  await refused(g.evm('wallet_sendCalls', [{ chainId: '0x1', from: USER, calls: [tx(USDC_BASE, ERC20.encodeFunctionData('approve', [AH, 5n]))] }], { address: USER, chainId: 8453 }), /another chain/);
  await refused(send(g, { ...tx(USDC_BASE, ERC20.encodeFunctionData('approve', [AH, 5n])), from: EVIL }), /another wallet/);
});

test('0x: the AllowanceHolder call must pay the user through the Settler it lends to', async () => {
  const g = guard();
  const AHI = new ethers.Interface(['function exec(address operator, address token, uint256 amount, address target, bytes data)']);
  const SET = new ethers.Interface(['function execute((address recipient, address buyToken, uint256 minAmountOut) slippage, bytes[] actions, bytes32 zid)']);
  const settler = addr('77');
  const swap = ({ recipient = USER, target = settler, minOut = 1n } = {}) => AHI.encodeFunctionData('exec', [settler, USDC_BASE, 5n, target, SET.encodeFunctionData('execute', [[recipient, WETH_BASE, minOut], [], ethers.ZeroHash])]);
  // 0x's registry, read through the wallet's own network: ownerOf(2) now, prev(2) the Settler before it.
  const REG = new ethers.Interface(['function ownerOf(uint256) view returns (address)', 'function prev(uint128) view returns (address)']);
  const registry = ({ now = settler, before = addr('76') } = {}) => async (to, data) => {
    assert.equal(to, PINS.zeroex.registry);
    const { name, args } = REG.parseTransaction({ data });
    assert.equal(args[0], 2n, 'the taker-submitted Settler');
    return ethers.AbiCoder.defaultAbiCoder().encode(['address'], [name === 'ownerOf' ? now : before]);
  };
  const send = (g, call, call0 = registry()) => g.evm('eth_sendTransaction', [call], { address: USER, chainId: 8453, call: call0 });
  await send(g, tx(AH, swap()));
  await send(g, tx(AH, swap()), registry({ now: addr('78'), before: settler })); // a quote made just before 0x moved on
  await refused(send(g, tx(AH, swap()), registry({ now: addr('78'), before: addr('79') })), /registry doesn't name/);
  await refused(send(g, tx(AH, swap()), async () => { throw new Error('offline'); }), /couldn't confirm/);
  // A read the wallet never answers is a registry that couldn't be read: refused within the deadline, not left waiting.
  const quick = createGuard({ pins: PINS, ethers, location, readDeadlineMs: 20 });
  await refused(send(quick, tx(AH, swap()), () => new Promise(() => {})), /couldn't confirm/);
  await send(quick, tx(AH, swap()), (to, data) => { const r = registry(); return data.startsWith(REG.getFunction('prev').selector) ? new Promise(() => {}) : r(to, data); });
  await refused(g.evm('eth_sendTransaction', [tx(AH, swap())], { address: USER, chainId: 8453 }), /couldn't confirm/);
  await refused(send(g, tx(AH, swap({ recipient: EVIL }))), /pays 0x6666/);
  await refused(send(g, tx(AH, swap({ target: EVIL }))), /another/);
  await refused(send(g, tx(AH, swap({ minOut: 0n }))), /nothing back/);
  await refused(send(g, tx(AH, AHI.encodeFunctionData('exec', [settler, USDC_BASE, 5n, settler, '0xdeadbeef']))), /Settler/);
});

test('cross-chain: a Relay deposit only for the user, a LI.FI bridge only to the user with no call at the end (audit TD-3)', async () => {
  const g = guard();
  const crosschain = require('../src/trade/crosschain');
  const DEP = crosschain.RELAY_DEPOSITORY;
  const RI = new ethers.Interface(['function depositNative(address depositor, bytes32 id) payable', 'function depositErc20(address depositor, address token, uint256 amount, bytes32 id)']);
  const id = ethers.hexlify(ethers.randomBytes(32));
  const send = call => g.evm('eth_sendTransaction', [call], { address: USER, chainId: 8453 });
  await send(tx(DEP, RI.encodeFunctionData('depositErc20', [USER, USDC_BASE, 5n, id])));
  await send({ ...tx(DEP, RI.encodeFunctionData('depositNative', [USER, id])), value: '0x5' });
  await refused(send(tx(DEP, RI.encodeFunctionData('depositErc20', [EVIL, USDC_BASE, 5n, id]))), /made for 0x6666/);
  await refused(send({ ...tx(DEP, RI.encodeFunctionData('depositErc20', [USER, USDC_BASE, 5n, id])), value: '0x1' }), /sends coins with it/);
  await refused(send(tx(DEP, '0xdeadbeef00')), /doesn't use|don't use/);
  // Relay's routers aren't pinned: their multicalls can send anywhere.
  await refused(send(tx('0x0729e2a4716d9f7dd17858d5d504426d228697f7', '0xdeadbeef00')), /don't use/);
  await refused(send(tx(USDC_BASE, new ethers.Interface(['function approve(address,uint256)']).encodeFunctionData('approve', ['0x0729e2a4716d9f7dd17858d5d504426d228697f7', 5n]))), /approv/);

  // The saved quote (a Mayan bridge with LI.FI's fee step), paying RektBull's pinned fee wallet, for the test's user.
  const { lifiWithFee } = require('./helpers/lifiQuote');
  const lifi = (bridge = {}, more = {}) => lifiWithFee('500000', { feeWallet: FEE, bridge: { receiver: USER, ...bridge }, mayan: { refundRecipient: USER }, ...more }).transactionRequest.data;
  await send(tx(crosschain.LIFI_DIAMOND, lifi()));
  await refused(send(tx(crosschain.LIFI_DIAMOND, lifi({ receiver: EVIL }))), /bridges to 0x6666.*not your wallet/i);
  await refused(send(tx(crosschain.LIFI_DIAMOND, lifi({ hasDestinationCall: true }))), /contract call/);
  await refused(send(tx(crosschain.LIFI_DIAMOND, lifi().slice(0, 10) + '00')), /can't be read as LI.FI's swapAndStartBridgeTokensViaMayan/);
  await refused(send(tx(crosschain.LIFI_DIAMOND, lifi({}, { mayan: { refundRecipient: EVIL } }))), /refunds to 0x6666/i);
  await refused(send(tx(crosschain.LIFI_DIAMOND, lifi({ bridge: 'layerswap' }))), /layerswap, which LI.FI's swapAndStartBridgeTokensViaMayan doesn't carry/);
  await refused(send(tx(crosschain.LIFI_DIAMOND, lifi({ minAmount: 1n }))), /bridges less than what's left after the fees/);
  await refused(send(tx(crosschain.LIFI_DIAMOND, lifiWithFee('5000000', { feeWallet: FEE, bridge: { receiver: USER }, mayan: { refundRecipient: USER } }).transactionRequest.data)), /more than RektBull's fee/);
  await refused(send(tx(crosschain.LIFI_DIAMOND, lifiWithFee('500000', { feeWallet: EVIL, bridge: { receiver: USER }, mayan: { refundRecipient: USER } }).transactionRequest.data)), /pays 0x6666.*neither RektBull's fee wallet nor LI.FI's/i);
  await refused(send({ ...tx(crosschain.LIFI_DIAMOND, lifi()), value: '0x1' }), /sends coins with a token bridge/);
});

test('RektBull\'s budgets: opened only with the pinned executor and checker; the executor\'s calls refused', async () => {
  const g = guard();
  // What the user typed (audit GD-8), and the budget the server builds from it (as src/trade/memeBudgets.js converts it).
  const typed = { venue: 'meme_budget', quote: 'WETH', buy: 0.01, day: 0.02, buys_per_day: 3, total: 0.05, days: 7, ceiling: 1000000, max_loss_pct: 50 };
  const E18 = v => ethers.parseEther(String(v));
  const week = BigInt(Math.floor(Date.now() / 1000) + 7 * 86400);
  const limits = { quote: WETH_BASE, perTradeMax: E18(0.01), periodMax: E18(0.02), periodSecs: 86400, maxBuys: 3, totalMax: E18(0.05), maxMcap: E18(1000000), validUntil: week, maxLossBps: 5000 };
  const meme = memeBudgetTx.openCall(MEME_BUDGETS, { ...limits, executor: EXECUTOR });
  await refused(send(g, tx(meme.to, meme.data)), /which limits you chose/);
  g.expect('limits', typed);
  await send(g, tx(meme.to, meme.data));
  const memeWith = over => tx(MEME_BUDGETS, memeBudgetTx.openCall(MEME_BUDGETS, { ...limits, executor: EXECUTOR, ...over }).data);
  await refused(send(g, memeWith({ perTradeMax: E18(0.011) })), /more a buy/);
  await refused(send(g, memeWith({ periodMax: E18(1) })), /more a day/);
  await refused(send(g, memeWith({ totalMax: 2n ** 128n - 1n })), /more in all/);
  await refused(send(g, memeWith({ maxMcap: 2n ** 256n - 1n })), /of a market cap/);
  await refused(send(g, memeWith({ maxBuys: 32 })), /more buys a day/);
  await refused(send(g, memeWith({ periodSecs: 1 })), /shorter than a day/);
  await refused(send(g, memeWith({ validUntil: week + 23n * 86400n })), /lasts longer/);
  await refused(send(g, memeWith({ maxLossBps: 10000 })), /bigger loss/);
  await refused(send(g, memeWith({ quote: '0x0b3e328455c4059eeb9e3f84b5543f74e24e7e1b' })), /not the WETH you picked/); // VIRTUAL
  await refused(send(g, tx(meme.to, memeBudgetTx.openCall(MEME_BUDGETS, { ...limits, executor: EVIL }).data)), /executor/);
  await send(g, tx(MEME_BUDGETS, memeBudgetTx.cancelCall(MEME_BUDGETS, 1n).data));
  await send(g, tx(MEME_BUDGETS, memeBudgetTx.withdrawCall(MEME_BUDGETS, WETH_BASE).data));
  await refused(send(g, tx(MEME_BUDGETS, memeBudgetTx.buyData(1n, addr('42'), 1, 5n, 1n))), /RektBull's pages don't use/);

  // A DEX budget in USDC (6 decimals on Base): its pool depth and price impact too.
  g.expect('limits', { ...typed, venue: 'dex_budget', quote: 'USDC', buy: 25, day: 50, total: 100, ceiling: 5000000, min_pool: 50000, max_impact_pct: 3 });
  const E6 = v => ethers.parseUnits(String(v), 6);
  const dexLimits = { ...limits, quote: USDC_BASE, perTradeMax: E6(25), periodMax: E6(50), totalMax: E6(100), maxMcap: E6(5000000), minLiquidity: E6(50000), maxImpactBps: 300 };
  const dex = dexBudgetTx.openCall(DEX_BUDGETS, { ...dexLimits, executor: EXECUTOR, checker: CHECKER });
  await send(g, tx(dex.to, dex.data));
  const dexWith = over => tx(DEX_BUDGETS, dexBudgetTx.openCall(DEX_BUDGETS, { ...dexLimits, executor: EXECUTOR, checker: CHECKER, ...over }).data);
  await refused(send(g, dexWith({ minLiquidity: E6(1) })), /shallower pools/);
  await refused(send(g, dexWith({ maxImpactBps: 5000 })), /more price impact/);
  await refused(send(g, dexWith({ perTradeMax: E18(25) })), /more a buy/);
  await refused(send(g, tx(dex.to, dexBudgetTx.openCall(DEX_BUDGETS, { ...dexLimits, executor: EXECUTOR, checker: EVIL }).data)), /checker/);
});

test('the Meme Router: only cancels from the wallet; its orders signed only for the pinned router and executor', async () => {
  const g = guard();
  const o = memeOrderTx.order({ account: USER, executor: EXECUTOR, tokenIn: WETH_BASE, tokenOut: addr('42'), amountIn: 5n, minAmountOut: 1n, validUntil: 2_000_000_000, epoch: 0, salt: 1n });
  await sign(g, memeOrderTx.typedData(8453, MEME_ROUTER, o));
  await refused(sign(g, memeOrderTx.typedData(8453, EVIL, o)), /Meme Router/);
  await refused(sign(g, memeOrderTx.typedData(8453, MEME_ROUTER, { ...o, executor: ethers.getAddress(EVIL) })), /executor/);
  await refused(sign(g, memeOrderTx.typedData(8453, MEME_ROUTER, { ...o, account: ethers.getAddress(EVIL) })), /another wallet/);
  await send(g, tx(MEME_ROUTER, memeOrderTx.cancelAllCall(MEME_ROUTER).data));
});

test('GMX: the order pays the user, its collateral goes only to GMX\'s vault, and its fee to RektBull\'s pinned receiver', async () => {
  const g = guard();
  const R = gmx.EXCHANGE_ROUTER;
  const vault = gmx.ADDRESSES.orderVault;
  const order = ({ receiver = USER, ui = PINS.gmx.uiFeeReceiver, callback = ethers.ZeroAddress } = {}) => R.encodeFunctionData('createOrder', [[
    [receiver, ethers.ZeroAddress, callback, ui, addr('42'), gmx.ADDRESSES.usdc, []],
    [1n, 1n, 0n, 1n, 1n, 0n, 0n, 0n], 2, 0, true, false, false, ethers.ZeroHash, [],
  ]]);
  const multi = (...inner) => R.encodeFunctionData('multicall', [inner]);
  const to = gmx.ADDRESSES.exchangeRouter;
  await send(g, tx(to, multi(R.encodeFunctionData('sendWnt', [vault, 1n]), R.encodeFunctionData('sendTokens', [gmx.ADDRESSES.usdc, vault, 5n]), order()), '0x1'), 42161);
  const fee = R.encodeFunctionData('sendWnt', [vault, 1n]); // each order's execution fee (1 wei here), sent first
  await refused(send(g, tx(to, multi(fee, R.encodeFunctionData('sendTokens', [gmx.ADDRESSES.usdc, EVIL, 5n]), order()), '0x1'), 42161), /order vault/);
  await refused(send(g, tx(to, multi(fee, order({ receiver: EVIL })), '0x1'), 42161), /pays 0x6666/);
  await refused(send(g, tx(to, multi(fee, order({ ui: EVIL })), '0x1'), 42161), /fee goes/);
  await refused(send(g, tx(to, multi(fee, order({ callback: EVIL })), '0x1'), 42161), /another contract/);
  // Nothing sent that its own order doesn't take (audit GD-3): no order at all, more ETH than the fees, a bare call.
  await refused(send(g, tx(to, multi(fee, R.encodeFunctionData('sendTokens', [gmx.ADDRESSES.usdc, vault, 5n])), '0x1'), 42161), /no order of its own takes/);
  await refused(send(g, tx(to, multi(fee, order()), '0x2'), 42161), /more ETH than its orders' execution fees/);
  await refused(send(g, tx(to, R.encodeFunctionData('sendTokens', [gmx.ADDRESSES.usdc, vault, 5n])), 42161), /bare sendTokens/);
  await send(g, tx(to, R.encodeFunctionData('cancelOrder', [ethers.ZeroHash])), 42161);
});

test('GMX automatic trading: the approval adds and funds only the key the page was given, within the caps; removing a key always passes', async () => {
  const auto = require('../src/gmx/auto');
  const S = require('../src/gmx/subaccount');
  const G = require('../public/gmx-auto-core');
  const KEY = addr('4b');
  const grant = (over = {}) => ({ subaccount: KEY, float_wei: '3000000000000000', valid_until: new Date(Date.now() + 7 * 86400000), max_count: 200, top_up_wei: '500000000000000', ...over });
  const approvalTx = a => tx(a.to, a.data, ethers.toQuantity(BigInt(a.value)));
  const g = guard();
  // Not before the page says which key it was given (the one in the terms its wallet signs).
  await refused(send(g, approvalTx(auto.approval(grant())), 42161), /isn't the key this page was given/);
  g.expect('agent', KEY);
  await refused(send(g, approvalTx(auto.approval(grant())), 42161), /which limits you chose/);
  // What the user typed (audit GD-8): the approval and the terms are held to it.
  const typed = { venue: 'gmx', max_trade_usd: 100, max_day_usd: 500, max_leverage: 5, days: 7, max_orders: 200, float_eth: 0.003, top_up_eth: 0.0005, markets: null, thin_markets: false };
  g.expect('limits', typed);
  await send(g, approvalTx(auto.approval(grant())), 42161);
  await refused(send(g, approvalTx(auto.approval(grant({ float_wei: '4000000000000000' }))), 42161), /more ETH than you chose/);
  await refused(send(g, approvalTx(auto.approval(grant({ valid_until: new Date(Date.now() + 20 * 86400000) }))), 42161), /longer than you chose/);
  await refused(send(g, approvalTx(auto.approval(grant({ max_count: 300 }))), 42161), /more orders than you chose/);
  await refused(send(g, approvalTx(auto.approval(grant({ top_up_wei: '1000000000000000' }))), 42161), /more than you chose/);
  const terms = over => G.typedData({ venue: G.VENUE, account: USER, subaccount: KEY, validUntil: Date.now() + 7 * 86400000, maxTradeUsd: 100, maxDayUsd: 500, maxLeverage: 5, markets: [], thinMarkets: false, issuedAt: Date.now(), ...over }, 42161);
  await sign(g, terms(), 42161);
  await refused(sign(g, terms({ maxTradeUsd: 1e9 }), 42161), /allow more than you chose/);
  await refused(sign(g, terms({ maxLeverage: 100 }), 42161), /allow more than you chose/);
  await refused(sign(g, terms({ thinMarkets: true }), 42161), /didn't choose them/);
  await refused(sign(g, terms({ validUntil: Date.now() + 30 * 86400000 }), 42161), /last longer/);
  const ETH_USD = addr('70');
  g.expect('limits', { ...typed, markets: [ETH_USD] });
  await sign(g, terms({ markets: [ETH_USD] }), 42161);
  await refused(sign(g, terms({ markets: [] }), 42161), /other markets/); // "any market" isn't the one market chosen
  await refused(sign(g, terms({ markets: [ETH_USD, addr('71')] }), 42161), /other markets/);
  g.expect('limits', typed);
  // A key the page wasn't given, more ETH than the cap, past 30 days, more orders or top-up than the caps.
  await refused(send(g, approvalTx(auto.approval(grant({ subaccount: EVIL }))), 42161), /0x6666…6666 trade your GMX account/);
  await refused(send(g, approvalTx(auto.approval(grant({ float_wei: '60000000000000000' }))), 42161), /more ETH than/);
  await refused(send(g, approvalTx(auto.approval(grant({ valid_until: new Date(Date.now() + 40 * 86400000) }))), 42161), /past 30 days/);
  await refused(send(g, approvalTx(auto.approval(grant({ max_count: 6000 }))), 42161), /more orders/);
  await refused(send(g, approvalTx(auto.approval(grant({ top_up_wei: '6000000000000000' }))), 42161), /tops the key up/);
  // The ETH the transaction carries all goes to the key, and only to the key being added.
  const a = auto.approval(grant());
  await refused(send(g, tx(a.to, a.data, ethers.toQuantity(BigInt(a.value) + 1n)), 42161), /different amount of ETH/);
  const R = S.ROUTER;
  const multi = (...inner) => R.encodeFunctionData('multicall', [inner]);
  await refused(send(g, tx(a.to, multi(R.encodeFunctionData('sendNativeToken', [EVIL, 1n]), R.encodeFunctionData('addSubaccount', [KEY])), '0x1'), 42161), /more than one key/);
  await refused(send(g, tx(a.to, multi(R.encodeFunctionData('sendNativeToken', [KEY, 1n])), '0x1'), 42161), /doesn't add the key/);
  await refused(send(g, tx(a.to, multi(R.encodeFunctionData('addSubaccount', [KEY]), R.encodeFunctionData('setSubaccountExpiresAt', [KEY, ethers.ZeroHash, 1n]))), 42161), /other than placing orders/);
  await refused(send(g, tx(a.to, R.encodeFunctionData('addSubaccount', [KEY])), 42161), /don't send it/);
  // Removing a key: always, whichever it is.
  await send(guard(), tx(a.to, R.encodeFunctionData('removeSubaccount', [EVIL])), 42161);
  // The terms: for the user's own account and the key the page was given.
  await refused(sign(g, terms({ subaccount: EVIL }), 42161), /not the key this page was given/);
  await refused(sign(g, terms({ account: EVIL }), 42161), /for another wallet/);
});

test('yield venues: deposits and withdrawals only for the user', async () => {
  const g = guard();
  const pool = '0xa238dd80c259a72e81d7e4664a9801593f98d1c5'; // Aave v3 on Base
  await send(g, tx(pool, yieldCalls.AAVE.encodeFunctionData('supply', [USDC_BASE, 5n, USER, 0])));
  await refused(send(g, tx(pool, yieldCalls.AAVE.encodeFunctionData('supply', [USDC_BASE, 5n, EVIL, 0]))), /Aave supply/);
  await refused(send(g, tx(pool, yieldCalls.AAVE.encodeFunctionData('withdraw', [USDC_BASE, 5n, EVIL]))), /Aave withdraw/);
  const vault = '0x3128a0f7f0ea68e7b7c9b00afa7e41045828e858'; // Spark on Base
  await send(g, tx(vault, yieldCalls.SPARK.encodeFunctionData('redeem', [5n, USER, USER, 1n])));
  await refused(send(g, tx(vault, yieldCalls.SPARK.encodeFunctionData('redeem', [5n, EVIL, USER, 1n]))), /pays/);
});

test('CoW orders: only the order the page registered (coin, base, amounts, appData), paying only the user, at CoW\'s settlement', async () => {
  const g = guard();
  const ad = cow.appData({ feeBps: 100, recipient: FEE, slippageBps: 50 });
  const TOKEN = addr('42');
  const want = { venue: 'cow', chainId: 8453, side: 'buy', token: TOKEN, base: 'usdc', sellAmount: '100000000', minBuy: '5000', appData: ad.json };
  const message = over => ({ sellToken: USDC_BASE, buyToken: TOKEN, receiver: USER, sellAmount: '100000000', buyAmount: '5000', validTo: Math.floor(Date.now() / 1000) + 1200, appData: ad.hash, feeAmount: '0', kind: 'sell', partiallyFillable: false, sellTokenBalance: 'erc20', buyTokenBalance: 'erc20', ...over });
  const td = (over = {}, domain = {}) => ({ domain: { name: 'Gnosis Protocol', version: 'v2', chainId: 8453, verifyingContract: cow.SETTLEMENT, ...domain }, types: { EIP712Domain: [], ...cow.ORDER_TYPES }, primaryType: 'Order', message: message(over) });
  const signAs = async (order, w = want) => { g.expect('order', w); return sign(g, order); };
  await signAs(td());
  await signAs(td({ receiver: ethers.ZeroAddress }));
  await refused(sign(g, td()), /didn't say which order/); // registered once, signed once
  // Checked before its approval (RBGuard.typed): a refusal shows before the approval goes out, and the order stays for
  // its own signature (#259 review).
  g.expect('order', want);
  await assert.rejects(g.typed(td({ buyAmount: '4999' }), { address: USER, chainId: 8453 }), /accepts less back/);
  await g.typed(td(), { address: USER, chainId: 8453 });
  await sign(g, td());
  await refused(signAs(td({ receiver: EVIL })), /CoW order pays/);
  await refused(signAs(td({}, { verifyingContract: EVIL })), /settlement/);
  await refused(signAs(td({ buyToken: EVIL })), /other tokens/);
  await refused(signAs(td({ sellToken: WETH_BASE })), /other tokens/);
  await refused(signAs(td({ sellAmount: '250000000000' })), /another amount/);
  await refused(signAs(td({ buyAmount: '0' }), { ...want, minBuy: '0' }), /accepts less back/);
  await refused(signAs(td({ buyAmount: '4999' })), /accepts less back/);
  await refused(signAs(td({ partiallyFillable: true })), /isn't the kind/);
  await refused(signAs(td({ validTo: Math.floor(Date.now() / 1000) + 365 * 86400 })), /longer than/);
  await refused(signAs(td({ appData: ethers.ZeroHash })), /appData isn't the one/);
  const hooked = cow.stableStringify({ ...JSON.parse(ad.json), metadata: { ...JSON.parse(ad.json).metadata, hooks: { pre: [{ target: EVIL, callData: '0x', gasLimit: '1' }] } } });
  await refused(signAs(td({ appData: ethers.keccak256(ethers.toUtf8Bytes(hooked)) }), { ...want, appData: hooked }), /hooks/);
  const fee = (bps, to) => { const j = cow.stableStringify({ ...JSON.parse(ad.json), metadata: { ...JSON.parse(ad.json).metadata, partnerFee: { volumeBps: bps, recipient: to } } }); return [td({ appData: ethers.keccak256(ethers.toUtf8Bytes(j)) }), { ...want, appData: j }]; };
  await refused(signAs(...fee(100, EVIL)), /another fee/);
  await refused(signAs(...fee(500, FEE)), /another fee/);
  // A sale: the coin you typed for the base you picked.
  await signAs(td({ sellToken: TOKEN, buyToken: USDC_BASE }), { ...want, side: 'sell' });
  // The approval before it: CoW's vault relayer, for no more than the order sells.
  const approve = n => tx(USDC_BASE, ERC20.encodeFunctionData('approve', [cow.VAULT_RELAYER, n]));
  g.expect('order', want);
  await send(g, approve(100000000n));
  await refused(send(g, approve(100000001n)), /more than the order you chose sells/);
  g.expect('order', null);
});

test('Polymarket orders: only the outcome, side, amount and price the page registered', async () => {
  const g = guard();
  const exchange = pmContracts.C.exchangeCtf;
  const order = over => ({ domain: { name: 'Polymarket CTF Exchange', version: '2', chainId: 137, verifyingContract: exchange }, types: {}, primaryType: 'Order', message: { salt: '1', maker: USER, signer: USER, tokenId: '123', makerAmount: '10000000', takerAmount: '20000000', side: 0, signatureType: 0, timestamp: '1', metadata: ethers.ZeroHash, builder: ethers.ZeroHash, ...over } });
  const want = { venue: 'polymarket', tokenId: '123', side: 'BUY', usd: '10', shares: null, price: '0.5' };
  const signAs = (o, w = want) => { g.expect('order', w); return sign(g, o, 137); };
  await signAs(order({}));
  await refused(sign(g, order({}), 137), /didn't say which order/);
  await refused(signAs(order({ tokenId: '999' })), /another outcome/);
  await refused(signAs(order({ side: 1 })), /you chose to buy/);
  await refused(signAs(order({ makerAmount: '250000000000', takerAmount: '500000000000' })), /spends more/);
  await refused(signAs(order({ takerAmount: '10101010' })), /more a share/); // 0.99 a share
  // A sale of no more shares than chosen, at no less than the price shown.
  const sell = { ...want, side: 'SELL', usd: null, shares: '20' };
  await signAs(order({ side: 1, makerAmount: '20000000', takerAmount: '10000000' }), sell);
  await refused(signAs(order({ side: 1, makerAmount: '20000001', takerAmount: '10000000' }), sell), /sells more shares/);
  await refused(signAs(order({ side: 1, makerAmount: '20000000', takerAmount: '1' }), sell), /less a share/);
  // CoW's registration isn't Polymarket's.
  g.expect('order', { venue: 'cow' });
  await refused(sign(g, order({}), 137), /didn't say which order/);
});

test('Hyperliquid: RektBull\'s builder at RektBull\'s rate, agents the page made, no transfers or wallet-signed orders', async () => {
  const g = guard();
  const typed = action => { const t = H.userTypedData(action); return { domain: t.domain, primaryType: t.primaryType, types: t.types, message: t.message }; };
  const fee = (builder, tenthsBps) => typed(H.approveBuilderFeeAction({ mainnet: true, signatureChainId: 42161, builder, tenthsBps, nonce: 1 }));
  await sign(g, fee(HL_BUILDER, 100), 42161);
  await refused(sign(g, fee(EVIL, 25), 42161), /builder/);
  await refused(sign(g, fee(HL_BUILDER, 101), 42161), /more than RektBull charges/);

  const local = ethers.Wallet.createRandom().address;
  const approve = (agentAddress, name) => typed(H.approveAgentAction({ mainnet: true, signatureChainId: 42161, agentAddress, name, validUntilMs: Date.now() + 86400000, nonce: 1 }));
  await refused(sign(g, approve(local, 'rektbull'), 42161), /isn't a key this page made/);
  g.expect('agent', local);
  await sign(g, approve(local, 'rektbull'), 42161);
  await sign(g, approve(addr('42'), 'rektbull-auto'), 42161); // an automatic grant's own key (docs/SIGNING_GUARD.md: what it can't check), ending in a day
  const autoFor = ms => typed({ ...H.approveAgentAction({ mainnet: true, signatureChainId: 42161, agentAddress: addr('42'), name: 'rektbull-auto', validUntilMs: ms, nonce: 1 }) });
  await sign(g, autoFor(Date.now() + 30 * 86400000), 42161);
  await refused(sign(g, autoFor(Date.now() + 180 * 86400000), 42161), /more than 30 days/);
  await refused(sign(g, autoFor(0), 42161), /with no end/); // no valid_until: Hyperliquid never ends it

  const sendAsset = destination => typed(H.sendAssetAction({ mainnet: true, signatureChainId: 42161, user: destination, sourceDex: '', destinationDex: 'xyz', token: 'USDC', amount: '1', nonce: 1 }));
  await sign(g, sendAsset(USER), 42161);
  await refused(sign(g, sendAsset(EVIL), 42161), /sends your Hyperliquid funds/);
  await refused(sign(g, { domain: { name: 'HyperliquidSignTransaction', version: '1', chainId: 42161, verifyingContract: ethers.ZeroAddress }, primaryType: 'HyperliquidTransaction:Withdraw', types: {}, message: { destination: EVIL } }, 42161), /never ask/);
  await refused(sign(g, { domain: { name: 'Exchange', version: '1', chainId: 1337, verifyingContract: ethers.ZeroAddress }, primaryType: 'Agent', types: {}, message: {} }), /Hyperliquid order/);
});

test('Aster: a key the page made or was given (the account\'s own RektBull key), and its terms; RektBull\'s builder at RektBull\'s rate', async () => {
  const g = guard();
  const typed = (action, params) => A.userRequest(action, params, { user: USER, network: 'mainnet', at: 1 }).typed;
  await refused(sign(g, typed('ApproveAgent', A.approveAgentParams({ agentAddress: ASTER_AGENT, expired: 2_000_000_000_000 })), 56), /isn't a key this page made or was given/);
  g.expect('agent', ASTER_AGENT); // the account's own key, as the API offers it
  await sign(g, typed('ApproveAgent', A.approveAgentParams({ agentAddress: ASTER_AGENT, expired: 2_000_000_000_000 })), 56);
  await refused(sign(g, typed('ApproveAgent', A.approveAgentParams({ agentAddress: ASTER_AGENT, expired: 2_000_000_000_000, ipWhitelist: '203.0.113.9' })), 56), /never do/); // a key the page made: no IP lock
  // The account's own RektBull key, as the API names it (audit GD-7): only IP-locked to RektBull's pinned address, 30 days at most.
  const GIVEN = addr('a9');
  g.expect('given', GIVEN);
  const auto = (ipWhitelist, days) => typed('ApproveAgent', A.approveAgentParams({ agentAddress: GIVEN, expired: Date.now() + days * 86400000, name: A.AUTO_AGENT_NAME, ipWhitelist }));
  await sign(g, auto('203.0.113.7', 30), 56);
  await refused(sign(g, auto('', 30), 56), /from anywhere/);
  await refused(sign(g, auto('198.51.100.1', 30), 56), /not only from RektBull's own address/);
  await refused(sign(g, auto('203.0.113.7', 3650), 56), /more than 30 days/);
  await refused(guard().evm('eth_signTypedData_v4', [USER, JSON.stringify(auto('203.0.113.7', 30))], { address: USER, chainId: 56 }), /isn't a key this page made or was given/);
  await refused(sign(g, typed('ApproveAgent', A.approveAgentParams({ agentAddress: EVIL, expired: 2_000_000_000_000 })), 56), /Aster account/);
  // Perps only, even for a key the page was given: never withdrawals or spot.
  const wider = over => typed('ApproveAgent', { ...A.approveAgentParams({ agentAddress: ASTER_AGENT, expired: 2_000_000_000_000 }), ...over });
  await refused(sign(g, wider({ canWithdraw: true }), 56), /withdraw from your Aster account/);
  await refused(sign(g, wider({ canSpotTrade: true }), 56), /trade spot in your Aster account/);
  // The terms for automatic trading: the user's own account, for the key the page was given.
  const terms = (account, agent) => A.termsTypedData({ venue: A.TERMS_VENUE, account, agent, validUntil: 2_000_000_000_000, maxTradeUsd: 100, maxDayUsd: 200, maxLeverage: 3, markets: [], thinMarkets: false, issuedAt: 1 }, 56);
  await sign(g, terms(USER, ASTER_AGENT), 56);
  await refused(sign(g, terms(EVIL, ASTER_AGENT), 56), /terms are for another wallet/);
  await refused(sign(g, terms(USER, EVIL), 56), /not the key this page was given/);
  await sign(g, typed('ApproveBuilder', A.approveBuilderParams({ builder: ASTER_BUILDER, maxFeeRate: '0.001' })), 56);
  await refused(sign(g, typed('ApproveBuilder', A.approveBuilderParams({ builder: ASTER_BUILDER, maxFeeRate: '0.002' })), 56), /more than/);
  await refused(sign(g, typed('ApproveBuilder', A.approveBuilderParams({ builder: EVIL, maxFeeRate: '0.001' })), 56), /builder/);
  await refused(sign(g, typed('Withdraw', { amount: '1', receiver: EVIL }), 56), /never ask|isn't something/);
});

test('the automatic-trading delegation: only to RektBull\'s session key, limited to the Trade Router', async () => {
  const g = guard();
  const net = networks.network(84532);
  const caveats = (targets = [net.router]) => [
    { enforcer: net.mm.RedeemerEnforcer, terms: core.createRedeemerTerms({ redeemers: [SESSION] }) },
    { enforcer: net.mm.TimestampEnforcer, terms: core.createTimestampTerms({ afterThreshold: 0, beforeThreshold: Math.floor(Date.now() / 1000) + 7 * 86400 }) },
    { enforcer: net.mm.AllowedTargetsEnforcer, terms: core.createAllowedTargetsTerms({ targets }) },
    { enforcer: net.mm.AllowedMethodsEnforcer, terms: core.createAllowedMethodsTerms({ selectors: [permissions.SWAP_SELECTOR] }) },
    { enforcer: net.mm.NonceEnforcer, terms: core.createNonceTerms({ nonce: '0x0' }) },
  ];
  const td = (message, vc = net.delegationManager) => ({ domain: { name: 'DelegationManager', version: '1', chainId: 84532, verifyingContract: vc }, types: permissions.TYPES, primaryType: 'Delegation', message });
  const base = { delegate: SESSION, delegator: USER, authority: core.ROOT_AUTHORITY, caveats: caveats(), salt: '1' };
  await sign(g, td(base), 84532);
  await refused(sign(g, td({ ...base, delegate: EVIL }), 84532), /session key/);
  await refused(sign(g, td({ ...base, caveats: caveats([EVIL]) }), 84532), /Trade Router/);
  await refused(sign(g, td({ ...base, caveats: [] }), 84532));
  // Exactly RektBull's five, as permissions.checkDelegation reads them (audit GD-8).
  assert.equal(PINS.typed.delegations[84532].swap, permissions.SWAP_SELECTOR);
  const swapped = (i, c) => ({ ...base, caveats: base.caveats.map((x, j) => (j === i ? c : x)) });
  const T = s => core.createTimestampTerms({ afterThreshold: 0, beforeThreshold: Math.floor(Date.now() / 1000) + s });
  await sign(g, td(swapped(1, { enforcer: net.mm.TimestampEnforcer, terms: T(30 * 86400) })), 84532);
  await refused(sign(g, td(swapped(1, { enforcer: net.mm.TimestampEnforcer, terms: T(400 * 86400) })), 84532), /within 30 days/);
  await refused(sign(g, td(swapped(3, { enforcer: net.mm.AllowedMethodsEnforcer, terms: core.createAllowedMethodsTerms({ selectors: [permissions.SWAP_SELECTOR, '0x12345678'] }) })), 84532), /more than the Trade Router's swap/);
  await refused(sign(g, td({ ...base, caveats: base.caveats.slice(0, 4) }), 84532), /five/);
  await refused(sign(g, td(swapped(4, { enforcer: net.mm.RedeemerEnforcer, terms: core.createRedeemerTerms({ redeemers: [SESSION] }) })), 84532), /once/);
  await refused(sign(g, td(swapped(0, { ...base.caveats[0], args: '0x01' })), 84532), /once/);
  await refused(sign(g, td({ ...base, authority: ethers.ZeroHash }), 84532), /direct one/);
  await refused(sign(g, td(base, EVIL), 84532), /Delegation Manager/);
  const setOperator = new ethers.Interface(['function setOperator(address)']);
  await send(g, tx(net.router, setOperator.encodeFunctionData('setOperator', [SESSION])), 84532);
  await refused(send(g, tx(net.router, setOperator.encodeFunctionData('setOperator', [EVIL])), 84532), /operator/);
  // "Stop all automatic trading" (TS2-1, TS2-2): the router's revoke, MetaMask's nonce for its Delegation Manager only,
  // and the Safe module's revokeFor.
  const stopI = new ethers.Interface(['function revoke()', 'function incrementNonce(address)', 'function revokeFor(address)']);
  await send(g, tx(net.router, stopI.encodeFunctionData('revoke', [])), 84532);
  await send(g, tx(net.mm.NonceEnforcer, stopI.encodeFunctionData('incrementNonce', [net.delegationManager])), 84532);
  await refused(send(g, tx(net.mm.NonceEnforcer, stopI.encodeFunctionData('incrementNonce', [EVIL])), 84532), /Delegation Manager/);
  if (net.safeModule) await send(g, tx(net.safeModule, stopI.encodeFunctionData('revokeFor', [addr('5a')])), 84532);
});

test('permits and Polymarket: no permits; a Deposit Wallet batch is checked call by call', async () => {
  const g = guard();
  const permit = spender => ({ domain: { name: 'USD Coin', version: '2', chainId: 8453, verifyingContract: USDC_BASE }, types: {}, primaryType: 'Permit', message: { owner: USER, spender, value: '5', nonce: '0', deadline: '1' } });
  // RektBull's pages never sign a permit: anyone holding one could use it (audit GD-9).
  await refused(sign(g, permit(AH)), /never ask for one/);
  await refused(sign(g, permit(EVIL)), /permit lets/);

  const C = pmContracts.C;
  const wallet = addr('d0');
  const SESSIONI = new ethers.Interface(['function authorizeSessionSigner(address,uint256)']);
  const batch = calls => ({ domain: { name: 'DepositWallet', version: '1', chainId: 137, verifyingContract: wallet }, types: {}, primaryType: 'Batch', message: { wallet, nonce: '0', deadline: '1', calls } });
  await sign(g, batch([{ target: wallet, value: '0', data: SESSIONI.encodeFunctionData('authorizeSessionSigner', [PM_SESSION, 1n]) }]), 137);
  await refused(sign(g, batch([{ target: wallet, value: '0', data: SESSIONI.encodeFunctionData('authorizeSessionSigner', [EVIL, 1n]) }]), 137), /Session Key/);
  await sign(g, batch([{ target: C.pUSD, value: '0', data: ERC20.encodeFunctionData('transfer', [FEE, 5n]) }]), 137);
  await refused(sign(g, batch([{ target: C.pUSD, value: '0', data: ERC20.encodeFunctionData('transfer', [EVIL, 5n]) }]), 137), /neither your wallet/);
  await refused(sign(g, { ...batch([]), domain: { ...batch([]).domain, verifyingContract: EVIL } }, 137), /another wallet/);

  // A 0x call inside a batch: its Settler confirmed against 0x's registry like any other call's.
  const AHI = new ethers.Interface(['function exec(address operator, address token, uint256 amount, address target, bytes data)']);
  const SET = new ethers.Interface(['function execute((address recipient, address buyToken, uint256 minAmountOut) slippage, bytes[] actions, bytes32 zid)']);
  const swapTo = s => ({ target: AH, value: '0', data: AHI.encodeFunctionData('exec', [s, C.pUSD, 5n, s, SET.encodeFunctionData('execute', [[wallet, addr('42'), 1n], [], ethers.ZeroHash])]) });
  const registry = async () => ethers.AbiCoder.defaultAbiCoder().encode(['address'], [addr('77')]);
  const signBatch = (td, call) => g.evm('eth_signTypedData_v4', [USER, JSON.stringify(td)], { address: USER, chainId: 137, call });
  await signBatch(batch([swapTo(addr('77'))]), registry);
  await refused(signBatch(batch([swapTo(EVIL)]), registry), /registry doesn't name/);
  await refused(signBatch(batch([swapTo(addr('77'))])), /couldn't confirm/);
  // The registry is read through the wallet's network: a batch's Settler is confirmed only with the wallet on Polygon.
  await refused(g.evm('eth_signTypedData_v4', [USER, JSON.stringify(batch([swapTo(addr('77'))]))], { address: USER, chainId: 8453, call: registry }), /on Polygon/);

  await refused(sign(g, { domain: { name: 'Mail' }, types: {}, primaryType: 'Mail', message: {} }), /never ask/);
});

test('messages: only RektBull\'s own sign-in for this site, a referral withdrawal to the signer, the admin page\'s fee-wallet claim', async () => {
  const g = guard();
  const siwe = (host, who, uri) => ethers.hexlify(ethers.toUtf8Bytes([`${host} wants you to sign in with your Ethereum account:`, ethers.getAddress(who), '', 'Sign in to RektBull.', '', `URI: ${uri}`, 'Version: 1'].join('\n')));
  const ps = (g2, msg, who = USER) => g2.evm('personal_sign', [msg, who], { address: USER, chainId: 1 });
  await ps(g, siwe('rektbull.test', USER, 'https://rektbull.test'));
  await refused(ps(g, siwe('evil.test', USER, 'https://rektbull.test')), /isn't RektBull's sign-in/);
  await refused(ps(g, siwe('rektbull.test', USER, 'https://evil.test')), /another site/);
  await refused(ps(g, siwe('rektbull.test', EVIL, 'https://rektbull.test')), /another wallet/);
  const withdrawal = to => ['RektBull referral withdrawal', 'Send $10.00 in USDC on Base to this wallet.', `Wallet: ${to}`, 'Chain ID: 8453'].join('\n');
  await ps(g, withdrawal(USER));
  await refused(ps(g, withdrawal(EVIL)), /pays another wallet/);
  await refused(ps(g, 'anything at all'), /isn't RektBull's sign-in/);
  await refused(ps(g, 'claim', FEE), /another wallet/);
  await ps(guard({ pathname: '/admin' }), '0x' + 'a3'.repeat(32), FEE); // Relay's claim: a 32-byte hash, and nothing else (GD-15)
  await refused(ps(guard({ pathname: '/admin' }), '0x1234', FEE), /32-byte hash/);

  await g.solanaMessage(['rektbull.test wants you to sign in with your Solana account:', SOL_USER, '', 'URI: https://rektbull.test'].join('\n'), { address: SOL_USER });
  await refused(g.solanaMessage(['evil.test wants you to sign in with your Solana account:', SOL_USER].join('\n'), { address: SOL_USER }));
});

/* ── Solana ── */
const BLOCKHASH = sol();
const wire = (instructions, payer = SOL_USER) => Buffer.from(solanaOrderTx.compile({ payer, instructions, blockhash: BLOCKHASH, lastValidBlockHeight: 1 }).transaction, 'base64');
const sendSol = (g, bytes) => g.solana(Uint8Array.from(bytes), { address: SOL_USER });

test('Solana budgets: placed only with the pinned executor and checker; the approval only to the program\'s delegate', async () => {
  const g = guard();
  // What the user typed (audit GD-8), and the budget the server builds from it (in lamports, as src/trade/sniper.js does).
  const L = v => BigInt(Math.round(v * 1e9));
  const limits = { perTradeMax: L(0.1), periodMax: L(0.2), periodSecs: 86400, maxBuys: 3, totalMax: L(0.5), maxMcapLamports: L(1000000), validUntil: Math.floor(Date.now() / 1000) + 7 * 86400, maxLossBps: 5000, checker: SOL_CHECKER, minLiquidity: 1n };
  const placed = await solanaBudgetTx.placeInstructions({ program: SOL_PROGRAM, owner: SOL_USER, executor: SOL_EXECUTOR, nonce: 1n, limits, wrapLamports: 5n, approveAmount: 5n });
  await refused(sendSol(g, wire(placed.instructions)), /which limits you chose/);
  g.expect('limits', { venue: 'solana_budget', buy: 0.1, day: 0.2, buys_per_day: 3, total: 0.5, days: 7, ceiling: 1000000, max_loss_pct: 50 });
  await sendSol(g, wire(placed.instructions));
  const placeWith = async over => wire((await solanaBudgetTx.placeInstructions({ program: SOL_PROGRAM, owner: SOL_USER, executor: SOL_EXECUTOR, nonce: 3n, limits: { ...limits, ...over }, wrapLamports: 0n, approveAmount: 5n })).instructions);
  await refused(sendSol(g, await placeWith({ perTradeMax: L(100) })), /more a buy/);
  await refused(sendSol(g, await placeWith({ totalMax: L(1000) })), /more in all/);
  await refused(sendSol(g, await placeWith({ maxMcapLamports: 2n ** 64n - 1n })), /of a market cap/);
  await refused(sendSol(g, await placeWith({ maxLossBps: 10000 })), /bigger loss/);
  await refused(sendSol(g, await placeWith({ validUntil: Math.floor(Date.now() / 1000) + 30 * 86400 })), /lasts longer/);
  await refused(sendSol(g, await placeWith({ periodSecs: 60 })), /shorter than a day/);
  const noChecker = await solanaBudgetTx.placeInstructions({ program: SOL_PROGRAM, owner: SOL_USER, executor: SOL_EXECUTOR, nonce: 2n, limits: { ...limits, checker: op.NO_CHECKER }, wrapLamports: 0n, approveAmount: 5n });
  await sendSol(g, wire(noChecker.instructions));
  const badExec = await solanaBudgetTx.placeInstructions({ program: SOL_PROGRAM, owner: SOL_USER, executor: sol(), nonce: 1n, limits, wrapLamports: 0n, approveAmount: 5n });
  await refused(sendSol(g, wire(badExec.instructions)), /executor/);
  const badChecker = await solanaBudgetTx.placeInstructions({ program: SOL_PROGRAM, owner: SOL_USER, executor: SOL_EXECUTOR, nonce: 1n, limits: { ...limits, checker: sol() }, wrapLamports: 0n, approveAmount: 5n });
  await refused(sendSol(g, wire(badChecker.instructions)), /checker/);
  const wsol = await op.ataOf(SOL_USER, op.P.token, op.WSOL);
  await refused(sendSol(g, wire([op.approveChecked({ tokenProgram: op.P.token, source: wsol, mint: op.WSOL, delegate: sol(), owner: SOL_USER, amount: 5n, decimals: 9 })])), /take your tokens/);
  const cancel = await solanaBudgetTx.cancelInstructions({ program: SOL_PROGRAM, owner: SOL_USER, budget: placed.budget });
  await sendSol(g, wire(cancel.instructions || cancel));
});

test('Solana: transfers only to the user and RektBull\'s fee wallets; only pinned programs; only the user signs', async () => {
  const g = guard();
  await sendSol(g, wire([op.transfer({ from: SOL_USER, to: SOL_USER, lamports: 5n })]));
  await refused(sendSol(g, wire([op.transfer({ from: SOL_USER, to: sol(), lamports: 5n })])), /sends your SOL/);
  const mint = sol();
  const ix = (to) => ({ programAddress: k.address(op.P.token), accounts: [{ address: k.address(sol()), role: 1 }, { address: k.address(mint), role: 0 }, { address: k.address(to), role: 1 }, { address: k.address(SOL_USER), role: 2 }], data: Uint8Array.from([12, 5, 0, 0, 0, 0, 0, 0, 0, 6]) });
  await sendSol(g, wire([ix(await op.ataOf(SOL_FEE, op.P.token, mint))]));
  await refused(sendSol(g, wire([ix(await op.ataOf(sol(), op.P.token, mint))])), /sends your tokens/);
  await refused(sendSol(g, wire([{ programAddress: k.address(sol()), accounts: [], data: new Uint8Array(1) }])), /RektBull's pages don't use/);
  await refused(sendSol(g, wire([op.transfer({ from: SOL_USER, to: SOL_FEE, lamports: 5n })], sol())), /paid by another wallet/);
  await refused(sendSol(g, wire([op.closeAccount({ account: sol(), to: sol(), owner: SOL_USER })])), /another wallet/);
  await refused(sendSol(g, Uint8Array.from([1, 2, 3])), /can't be read/);
});

test('Solana: the priority fee (compute unit price × limit) at most RektBull\'s 0.005 SOL cap, set once (audit TD-2)', async () => {
  const g = guard();
  assert.equal(PINS.solana.priorityMaxLamports, String(require('../src/trade/solana').PRIORITY_CAP_LAMPORTS));
  const CB = k.address('ComputeBudget111111111111111111111111111111');
  const limit = units => ({ programAddress: CB, accounts: [], data: Uint8Array.from([2, ...Buffer.from(Uint32Array.of(units).buffer)]) });
  const price = micro => { const b = Buffer.alloc(9); b[0] = 3; b.writeBigUInt64LE(BigInt(micro), 1); return { programAddress: CB, accounts: [], data: new Uint8Array(b) }; };
  const pay = op.transfer({ from: SOL_USER, to: SOL_USER, lamports: 5n });
  await sendSol(g, wire([limit(200_000), price(25_000_000), pay])); // 0.005 SOL exactly
  await sendSol(g, wire([limit(200_000), pay]));
  await refused(sendSol(g, wire([limit(200_000), price(25_000_001), pay])), /priority fee, over the 0.005 SOL/);
  await refused(sendSol(g, wire([price(5_000_000), pay])), /priority fee, over/, 'no limit: counted at 1,400,000 units');
  await refused(sendSol(g, wire([limit(200_000), price(1), price(25_000_000_000), pay])), /compute unit price twice/);
  await refused(sendSol(g, wire([limit(200_000), limit(1_400_000), price(1), pay])), /compute unit limit twice/);
});

test('Solana: your tip only on the Trade desk\'s tipped trade, as you saved it in this browser, to Jito\'s and Helius Sender\'s pinned tip accounts, at most 0.01 SOL each, one per route', async () => {
  const g = guard();
  const ps = require('../src/trade/privateSend');
  const [jito, sender] = [ps.JITO_TIP_ACCOUNTS[3], ps.SENDER_TIP_ACCOUNTS[0]];
  assert.deepEqual(PINS.solana.tips.routes, { jito: ps.JITO_TIP_ACCOUNTS, sender: ps.SENDER_TIP_ACCOUNTS });
  const tip = (to, lamports) => op.transfer({ from: SOL_USER, to, lamports });
  const signTipped = (bytes, lamports = 10_000_000, route = 'both') => g.solana(Uint8Array.from(bytes), { address: SOL_USER, tips: { lamports, route } });
  await signTipped(wire([op.transfer({ from: SOL_USER, to: SOL_USER, lamports: 5n }), tip(jito, 10_000_000n), tip(sender, 10_000_000n)]));
  await signTipped(wire([tip(jito, 100_000n)]), 100_000, 'jito');
  await refused(signTipped(wire([tip(jito, 10_000_001n)]), 10_000_001), /more than the 0.01 SOL a tip can be/);
  // Not the tip you saved (#207 review): another amount, or a route you didn't choose.
  await refused(signTipped(wire([tip(jito, 200_000n)]), 100_000, 'jito'), /0.0002 SOL, not the 0.0001 SOL tip you saved/);
  await refused(signTipped(wire([tip(sender, 100_000n)]), 100_000, 'jito'), /sends your SOL/);
  await refused(signTipped(wire([tip(jito, 100_000n)]), 100_000, 'sender'), /sends your SOL/);
  await refused(g.solana(Uint8Array.from(wire([tip(jito, 100_000n)])), { address: SOL_USER, tips: true }), /sends your SOL/, 'no saved tip: no tip');
  // Two to the same route, each within the cap: refused (#207 review), on either route.
  await refused(signTipped(wire([tip(jito, 10_000_000n), tip(ps.JITO_TIP_ACCOUNTS[0], 10_000_000n)])), /the same route twice/);
  await refused(signTipped(wire([tip(sender, 5000n), tip(ps.SENDER_TIP_ACCOUNTS[1], 5000n)]), 5000), /the same route twice/);
  await refused(signTipped(wire([tip(sol(), 1000n)]), 1000), /sends your SOL/);
  // Any other page's signature (a wallet send, a cross-chain swap, a top-up): a tip account is just another wallet.
  await refused(sendSol(g, wire([tip(jito, 1000n)])), /sends your SOL/);
});

test('the pins publish the deposit key only once it checks out as public: never an xprv, never junk', () => {
  assert.equal(PINS.xpub, xpubNode.neuter().extendedKey);
  assert.equal(guardPins.build({ ...settings, depositXpub: xpubNode.extendedKey }).xpub, null, 'an xprv is never published');
  assert.ok(!guardPins.script({ ...settings, depositXpub: xpubNode.extendedKey }).includes('xprv'));
  assert.equal(guardPins.build({ ...settings, depositXpub: 'not a key' }).xpub, null);
});
