/* RektBull's signing guard (docs/SIGNING_GUARD.md).
 *
 * Every request a RektBull page sends to the user's wallet to sign goes through here first (public/common.js:
 * RB.request for EVM wallets, RB.solSend for Solana). It decodes what the request would do and refuses it, before
 * the wallet ever shows it, unless everything it names is on the pinned list (window.RB_PINS, /guard-pins.js) or is
 * the user's own wallet. It's there for the day RektBull's API is taken over: the API prepares transactions and
 * messages, and a compromised API could ask the wallet to approve, send or sign something else. The pages and this
 * file come from a bucket only CI writes (docs/SIGNING_GUARD.md, "Hosting"), so the API can't change these rules.
 *
 * The rules, for every chain:
 *   approvals     only to pinned spenders (an approval of 0, a revoke, is always fine); an unlimited one only to a
 *                 spender pinned for it; setApprovalForAll only to a pinned operator; Permit and Permit2, as a
 *                 transaction or a signature, only to a pinned spender.
 *   transfers     only to the user's own wallet, RektBull's pinned fee wallets and treasuries, or the user's deposit
 *                 address (checked against the pinned xpub).
 *   contracts     a call to a pinned contract must be one of the functions its kind allows, with the arguments that
 *                 matter checked (recipients are the user, executors and checkers are RektBull's pinned keys); a call
 *                 to any other contract only in a few shapes that can't move the user's money (votes, a claim for
 *                 the user, a mint to the user); native value only to pinned contracts, payees or the user.
 *   typed data    only the kinds RektBull's pages ask for, each checked (CoW, Meme Router and Polymarket orders,
 *                 Hyperliquid and Aster approvals, the automatic-trading terms and delegation, Snapshot votes,
 *                 Permit and Permit2); anything else is refused.
 *   messages      only RektBull's own sign-in for this site, and (on the admin page) the fee wallet's Relay claim.
 *   Solana        only pinned programs; no token approval but to the order program's delegate; SOL and token
 *                 transfers only to the user, their own token accounts and RektBull's fee wallets; RektBull's order
 *                 program only with its pinned executor and checker.
 *
 * A page may tell the guard about a value it made itself (a trading key it generated, a Safe address the user typed,
 * a deposit address it verifies against the xpub): RBGuard.expect(). Never a value the API sent.
 */
(function (root) {
  'use strict';

  const ZERO = '0x0000000000000000000000000000000000000000';
  const ZERO32 = '0x' + '0'.repeat(64);
  // GMX's Keys.SUBACCOUNT_ORDER_ACTION: keccak256(abi.encode("SUBACCOUNT_ORDER_ACTION")) (src/gmx/subaccount.js).
  const ORDER_ACTION = '0x2a0791687fd34f2095c484a9fa4e25057d3ef79a97fcd8c61436047a7bdf4cbe';
  const UNLIMITED = 2n ** 159n; // as src/services/presign.js: anything this large is treated as "everything"
  const lower = a => (typeof a === 'string' ? a.toLowerCase() : a);
  const isAddr = a => /^0x[0-9a-fA-F]{40}$/.test(String(a || ''));
  const short = a => (a && a.length > 12 ? `${a.slice(0, 6)}…${a.slice(-4)}` : String(a));

  class GuardRefused extends Error {
    constructor(why) {
      super(`RektBull's signing guard stopped this before your wallet saw it: ${why}. Nothing was signed. If you didn't expect this, tell us: it can mean RektBull's server isn't sending what its pages ask for.`);
      this.code = 'rb_guard';
      this.why = why;
    }
  }
  const no = why => { throw new GuardRefused(why); };

  const SIGNING = new Set(['eth_sendTransaction', 'wallet_sendCalls', 'eth_signTypedData_v4', 'eth_signTypedData_v3', 'eth_signTypedData', 'personal_sign', 'eth_sign', 'eth_signTransaction']);

  /* ── ABIs the guard decodes ── */
  const ORDER_TUPLE = '(address account,address executor,address tokenIn,address tokenOut,uint256 amountIn,uint256 minAmountOut,uint64 validAfter,uint64 validUntil,uint64 epoch,uint256 salt)';
  const GMX_CREATE_ORDER = 'function createOrder(((address receiver,address cancellationReceiver,address callbackContract,address uiFeeReceiver,address market,address initialCollateralToken,address[] swapPath) addresses,(uint256 sizeDeltaUsd,uint256 initialCollateralDeltaAmount,uint256 triggerPrice,uint256 acceptablePrice,uint256 executionFee,uint256 callbackGasLimit,uint256 minOutputAmount,uint256 validFromTime) numbers,uint8 orderType,uint8 decreasePositionSwapType,bool isLong,bool shouldUnwrapNativeToken,bool autoCancel,bytes32 referralCode,bytes32[] dataList) params) payable returns (bytes32)';
  const SPEND_PERMISSION = '(address account, address spender, address token, uint160 allowance, uint48 period, uint48 start, uint48 end, uint256 salt, bytes extraData)';
  const LIFI_BRIDGE_DATA = 'tuple(bytes32 transactionId, string bridge, string integrator, address referrer, address sendingAssetId, address receiver, uint256 minAmount, uint256 destinationChainId, bool hasSourceSwaps, bool hasDestinationCall)';
  const ABI = {
    generic: [
      'function approve(address spender, uint256 amount)',
      'function increaseAllowance(address spender, uint256 added)',
      'function increaseApproval(address spender, uint256 added)',
      'function setApprovalForAll(address operator, bool approved)',
      'function approve(address token, address spender, uint160 amount, uint48 expiration)', // Permit2
      'function lockdown((address token, address spender)[] approvals)', // Permit2
      'function transferFrom(address from, address to, uint160 amount, address token)', // Permit2
      'function transferFrom((address from, address to, uint160 amount, address token)[] transferDetails)', // Permit2
      'function permit(address owner, address spender, uint256 value, uint256 deadline, uint8 v, bytes32 r, bytes32 s)',
      'function transfer(address to, uint256 amount)',
      'function transferFrom(address from, address to, uint256 amount)',
      'function safeTransferFrom(address from, address to, uint256 id)',
      'function safeTransferFrom(address from, address to, uint256 id, bytes data)',
      'function safeTransferFrom(address from, address to, uint256 id, uint256 amount, bytes data)',
      'function safeBatchTransferFrom(address from, address to, uint256[] ids, uint256[] amounts, bytes data)',
      'function transferAndCall(address to, uint256 amount, bytes data)',
      'function send(address to, uint256 amount, bytes data)',
      'function authorizeOperator(address operator)',
      'function castVote(uint256 proposalId, uint8 support)',
      'function castVoteWithReason(uint256 proposalId, uint8 support, string reason)',
      'function delegate(address delegatee)',
      'function claim(uint256 index, address account, uint256 amount, bytes32[] proof)',
      'function claim(address account, uint256 amount, bytes32[] proof)',
      'function mint(address to, uint256 amount)',
      'function enableModule(address module)',
      'function authorizeSessionSigner(address sessionSigner, uint256 validUntil)',
      'function revokeSessionSigner(address sessionSigner)',
    ],
    zeroex: ['function exec(address operator, address token, uint256 amount, address target, bytes data)'],
    settler: ['function execute((address recipient, address buyToken, uint256 minAmountOut) slippage, bytes[] actions, bytes32 zid)'],
    cow: ['function invalidateOrder(bytes orderUid)'],
    // Relay's Depository: a deposit for the user's own order (src/trade/crosschain.js checkRelay).
    relay: ['function depositNative(address depositor, bytes32 id) payable', 'function depositErc20(address depositor, address token, uint256 amount, bytes32 id)'],
    merkl: ['function claim(address[] users, address[] tokens, uint256[] amounts, bytes32[][] proofs)'],
    gmx: [
      GMX_CREATE_ORDER,
      'function multicall(bytes[] data)',
      'function sendWnt(address receiver, uint256 amount)',
      'function sendTokens(address token, address receiver, uint256 amount)',
      'function cancelOrder(bytes32 key)',
    ],
    // GMX's SubaccountRouter: the wallet adds or removes an automatic-trading key (src/gmx/auto.js approval(), removal()).
    gmx_subaccount: [
      'function multicall(bytes[] data)',
      'function sendNativeToken(address receiver, uint256 amount)',
      'function addSubaccount(address subaccount)',
      'function removeSubaccount(address subaccount)',
      'function setSubaccountExpiresAt(address subaccount, bytes32 actionType, uint256 expiresAt)',
      'function setMaxAllowedSubaccountActionCount(address subaccount, bytes32 actionType, uint256 maxAllowedCount)',
      'function setSubaccountAutoTopUpAmount(address subaccount, uint256 amount)',
    ],
    fourmeme: [
      'function buyTokenAMAP(address token, uint256 funds, uint256 minAmount)',
      'function buyTokenAMAP(address token, address to, uint256 funds, uint256 minAmount)',
      'function sellToken(uint256 origin, address token, uint256 amount, uint256 minFunds)',
      'function sellToken(uint256 origin, address token, uint256 amount, uint256 minFunds, uint256 feeRate, address feeRecipient)',
    ],
    virtuals: [
      'function buy(uint256 amountIn, address tokenAddress, uint256 amountOutMin, uint256 deadline)',
      'function sell(uint256 amountIn, address tokenAddress, uint256 amountOutMin, uint256 deadline)',
    ],
    aave: ['function supply(address asset, uint256 amount, address onBehalfOf, uint16 referralCode)', 'function withdraw(address asset, uint256 amount, address to)'],
    comet: ['function supply(address asset, uint256 amount)', 'function withdraw(address asset, uint256 amount)', 'function allow(address manager, bool isAllowed)'],
    erc4626: [
      'function deposit(uint256 assets, address receiver, uint256 minShares, uint16 referral)',
      'function withdraw(uint256 assets, address receiver, address owner, uint256 maxShares)',
      'function redeem(uint256 shares, address receiver, address owner, uint256 minAssets)',
      'function deposit(uint256 assets, address receiver)',
      'function withdraw(uint256 assets, address receiver, address owner)',
      'function redeem(uint256 shares, address receiver, address owner)',
    ],
    yield_router: [
      'function deposit(uint256 id, uint256 amount)', 'function move(uint256 fromId, uint256 toId, uint256 amount)', 'function withdraw(uint256 id, uint256 amount)',
      'function setLimits(address[] assets, uint256[] limits, uint64 until)', 'function revoke()',
    ],
    wrapped: ['function deposit()', 'function withdraw(uint256 amount)'],
    meme_router: [`function cancel(${ORDER_TUPLE} o)`, 'function cancelAll()'],
    meme_budgets: [
      'function openBudget((address executor, address quote, uint128 perTradeMax, uint128 periodMax, uint32 periodSecs, uint8 maxBuys, uint128 totalMax, uint256 maxMcap, uint64 validUntil, uint16 maxLossBps) p)',
      'function cancelBudget(uint256 id)', 'function withdraw(address token)', 'function endPosition(address token)',
    ],
    dex_budgets: [
      'function openBudget((address executor, address checker, address quote, uint128 perTradeMax, uint128 periodMax, uint32 periodSecs, uint8 maxBuys, uint128 totalMax, uint256 maxMcap, uint128 minLiquidity, uint16 maxImpactBps, uint64 validUntil, uint16 maxLossBps) p)',
      'function cancelBudget(uint256 id)', 'function withdraw(address token)', 'function endPosition(address token)',
    ],
    trade_router: ['function setLimits(uint128 perTrade, uint128 perPeriod, uint32 period, uint64 validUntil)', 'function setOperator(address operator)', 'function revoke()'],
    spend_permissions: [`function approve(${SPEND_PERMISSION} spendPermission)`, `function revoke(${SPEND_PERMISSION} spendPermission)`],
    safe_module: ['function setSession(address session, uint64 validUntil)', 'function revokeFor(address safe)'],
    mm_nonce: ['function incrementNonce(address delegationManager)'],
    pm_ramp: ['function wrap(address _asset, address _to, uint256 _amount)', 'function unwrap(address _asset, address _to, uint256 _amount)'],
    pm_redeem: ['function redeem(bytes31 conditionId, uint256 outcomeIndex, uint256 amount)', 'function redeemPositions(address collateralToken, bytes32 parentCollectionId, bytes32 conditionId, uint256[] indexSets)'],
  };

  /* ── Solana: base58, the wire format, and program addresses ── */
  const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  function b58encode(bytes) {
    let n = 0n;
    for (const b of bytes) n = n * 256n + BigInt(b);
    let out = '';
    while (n > 0n) { out = B58[Number(n % 58n)] + out; n /= 58n; }
    for (const b of bytes) { if (b !== 0) break; out = '1' + out; }
    return out;
  }
  function b58decode(s) {
    let n = 0n;
    for (const ch of String(s)) {
      const i = B58.indexOf(ch);
      if (i < 0) throw new Error('not base58');
      n = n * 58n + BigInt(i);
    }
    const out = [];
    while (n > 0n) { out.unshift(Number(n % 256n)); n /= 256n; }
    for (const ch of String(s)) { if (ch !== '1') break; out.unshift(0); }
    return Uint8Array.from(out);
  }
  // ed25519: is a 32-byte string a point on the curve? (A program address is one that isn't.)
  const P25519 = 2n ** 255n - 19n;
  const modp = x => ((x % P25519) + P25519) % P25519;
  function powmod(b, e) { let r = 1n; b = modp(b); while (e > 0n) { if (e & 1n) r = (r * b) % P25519; b = (b * b) % P25519; e >>= 1n; } return r; }
  const D25519 = modp(-121665n * powmod(121666n, P25519 - 2n));
  function onCurve(bytes) {
    let y = 0n;
    for (let i = 31; i >= 0; i--) y = (y << 8n) | BigInt(i === 31 ? bytes[i] & 0x7f : bytes[i]);
    if (y >= P25519) return false;
    const y2 = (y * y) % P25519;
    const u = modp(y2 - 1n), v = modp(D25519 * y2 + 1n);
    const x2 = (u * powmod(v, P25519 - 2n)) % P25519;
    return x2 === 0n || powmod(x2, (P25519 - 1n) / 2n) === 1n;
  }

  function createGuard({ pins, location, ethers: given = null, loadEthers = null, readDeadlineMs = 10000 }) {
    const registered = { agents: new Set(), wallets: new Set(), deposits: new Set() };
    let E = given;
    async function eth() {
      if (E) return E;
      if (!loadEthers) no('it couldn\'t load the code it reads transactions with');
      E = await loadEthers();
      if (!E) no('it couldn\'t load the code it reads transactions with');
      return E;
    }
    const ready = () => { if (!pins || pins.v !== 1) no('its list of RektBull\'s contracts and keys didn\'t load, so it can\'t check anything'); };
    const ifaces = {};
    const iface = kind => (ifaces[kind] ||= new E.Interface(ABI[kind]));
    const parse = (kind, data, value = 0n) => { try { return iface(kind).parseTransaction({ data, value }); } catch { return null; } };

    const chainPins = id => (pins.evm && pins.evm[String(id)]) || { contracts: {}, spenders: {} };
    const payee = a => !!(pins.evmPayees && pins.evmPayees[lower(a)]);
    const contractsOfKind = (id, kind) => Object.entries(chainPins(id).contracts).filter(([, c]) => c.kind === kind).map(([a]) => a);
    const spenderOf = (id, a) => chainPins(id).spenders[lower(a)] || null;

    function ctxOf(c, settlers = new Set()) {
      const users = new Set([...(c.users || []), c.address, ...registered.wallets].filter(Boolean).map(lower));
      // `settlers`: 0x Settlers a call reaches, confirmed against 0x's registry before the wallet is asked (confirmSettlers).
      // A Deposit Wallet batch's inner context shares its request's set, so its calls' Settlers are confirmed too.
      return { ...c, users, settlers, isUser: a => users.has(lower(a)), isAgent: a => registered.agents.has(lower(a)) };
    }
    const mayReceive = (ctx, a) => ctx.isUser(a) || payee(a) || registered.deposits.has(lower(a));

    /* ── approvals and transfers, on any contract ── */
    function approval(ctx, spender, amount, what) {
      if (amount === 0n) return;
      const s = spenderOf(ctx.chainId, spender);
      if (!s) no(`${what} lets ${short(spender)} take your tokens, and that isn't one of the contracts RektBull's pages use on this chain`);
      if (amount >= UNLIMITED && !s.unlimited) no(`${what} lets ${s.name} take all of a token, and RektBull's pages only ever approve it for an exact amount`);
    }
    function generic(ctx, p, target) {
      const a = p.args;
      switch (p.signature) {
        case 'approve(address,uint256)': return approval(ctx, a[0], a[1], 'this approval');
        case 'increaseAllowance(address,uint256)': case 'increaseApproval(address,uint256)':
          return approval(ctx, a[0], a[1] === 0n ? 1n : a[1], 'this approval');
        case 'setApprovalForAll(address,bool)':
          if (a[1] && !spenderOf(ctx.chainId, a[0])?.operator) no(`this lets ${short(a[0])} move every token of this kind you hold, and RektBull's pages never ask for that`);
          return;
        case 'approve(address,address,uint160,uint48)': return approval(ctx, a[1], a[2], 'this Permit2 approval');
        case 'lockdown((address,address)[])': return;
        case 'transferFrom(address,address,uint160,address)': case 'transferFrom((address,address,uint160,address)[])':
          return no('this moves tokens through Permit2, and RektBull\'s pages never ask your wallet to');
        case 'permit(address,address,uint256,uint256,uint8,bytes32,bytes32)': return approval(ctx, a[1], a[2], 'this permit');
        case 'transfer(address,uint256)':
          if (!mayReceive(ctx, a[0])) no(`this sends tokens to ${short(a[0])}, which is neither your wallet nor one of RektBull's pinned fee wallets`);
          return;
        case 'transferFrom(address,address,uint256)':
          if (!mayReceive(ctx, a[1])) no(`this sends tokens to ${short(a[1])}, which is neither your wallet nor one of RektBull's pinned fee wallets`);
          return;
        case 'castVote(uint256,uint8)': case 'castVoteWithReason(uint256,uint8,string)': return;
        case 'delegate(address)':
          if (!ctx.isUser(a[0])) no(`this delegates your votes to ${short(a[0])}, not your own wallet`);
          return;
        case 'claim(uint256,address,uint256,bytes32[])': case 'claim(address,uint256,bytes32[])': {
          const account = p.signature.startsWith('claim(uint256') ? a[1] : a[0];
          if (!ctx.isUser(account)) no(`this claims for ${short(account)}, not your wallet`);
          return;
        }
        case 'mint(address,uint256)':
          if (!ctx.isUser(a[0])) no(`this mints to ${short(a[0])}, not your wallet`);
          return;
        case 'enableModule(address)':
          if (!contractsOfKind(ctx.chainId, 'safe_module').includes(lower(a[0]))) no(`this adds ${short(a[0])} as a module of your Safe, and it isn't RektBull's`);
          return;
        case 'authorizeSessionSigner(address,uint256)':
          if (!pins.typed.polymarket.sessionKey || lower(a[0]) !== pins.typed.polymarket.sessionKey) no(`this lets ${short(a[0])} trade from your Polymarket wallet, and it isn't RektBull's Session Key`);
          return;
        case 'revokeSessionSigner(address)': return;
        default: // NFT and ERC-777 transfers, transferAndCall, authorizeOperator
          return no(`this calls ${p.name} on ${short(target)}, which moves tokens in a way RektBull's pages never ask for`);
      }
    }

    /* ── each pinned contract's kind: the functions RektBull's pages call, with what they must say ── */
    const KINDS = {
      zeroex(ctx, p) {
        if (p.name !== 'exec') return false;
        const [operator, , , target, data] = p.args;
        if (lower(operator) !== lower(target)) no('the 0x call lends your tokens to one contract and calls another');
        const inner = parse('settler', data);
        if (!inner) no('the 0x call isn\'t a swap through 0x\'s Settler');
        ctx.settlers.add(lower(target)); // only the Settler 0x's registry names (confirmSettlers)
        const [recipient, , minOut] = inner.args[0];
        if (!ctx.isUser(recipient)) no(`the 0x swap pays ${short(recipient)}, not your wallet`);
        if (minOut === 0n) no('the 0x swap accepts getting nothing back');
        return true;
      },
      relay(ctx, p) {
        if (!ctx.isUser(p.args[0])) no(`the Relay deposit is made for ${short(p.args[0])}, not your wallet`);
        if (p.name === 'depositErc20' && p.value > 0n) no('the Relay token deposit sends coins with it');
        return true;
      },
      // LI.FI's Diamond: every facet takes its BridgeData first (src/trade/crosschain.js checkLifi).
      lifi(ctx, p, data) {
        let bd = null;
        try { bd = E.AbiCoder.defaultAbiCoder().decode([LIFI_BRIDGE_DATA], '0x' + String(data || '').slice(10), true)[0]; } catch { bd = null; }
        if (!bd) no('the LI.FI call doesn\'t carry the bridge data RektBull\'s pages send');
        if (!ctx.isUser(bd.receiver)) no(`the LI.FI bridge pays ${short(bd.receiver)}, not your wallet`);
        if (bd.hasDestinationCall) no('the LI.FI bridge hands what arrives to a contract call instead of your wallet');
        return true;
      },
      cow: (ctx, p) => p.name === 'invalidateOrder',
      merkl(ctx, p) {
        if (p.name !== 'claim') return false;
        for (const u of p.args[0]) if (!ctx.isUser(u)) no(`this claims Merkl rewards for ${short(u)}, not your wallet`);
        return true;
      },
      gmx(ctx, p) {
        const check = q => {
          const a = q.args;
          if (q.name === 'multicall') { for (const d of a[0]) { const r = parse('gmx', d); if (!r || r.name === 'multicall') no('the GMX order holds a call RektBull\'s pages don\'t make'); check(r); } return; }
          if (q.name === 'sendWnt' && lower(a[0]) !== pins.gmx.orderVault) no(`the GMX order sends your ETH to ${short(a[0])}, not GMX's order vault`);
          if (q.name === 'sendTokens' && lower(a[1]) !== pins.gmx.orderVault) no(`the GMX order sends your tokens to ${short(a[1])}, not GMX's order vault`);
          if (q.name === 'createOrder') {
            const [receiver, cancellationReceiver, callbackContract, uiFeeReceiver] = a[0][0];
            if (!ctx.isUser(receiver)) no(`the GMX order pays ${short(receiver)}, not your wallet`);
            if (lower(cancellationReceiver) !== ZERO && !ctx.isUser(cancellationReceiver)) no(`a cancelled GMX order would pay ${short(cancellationReceiver)}, not your wallet`);
            if (lower(callbackContract) !== ZERO) no('the GMX order calls another contract when it executes');
            if (lower(uiFeeReceiver) !== (pins.gmx.uiFeeReceiver || ZERO)) no(`the GMX order's fee goes to ${short(uiFeeReceiver)}, not RektBull's pinned receiver`);
          }
        };
        check(p);
        return true;
      },
      gmx_subaccount(ctx, p) {
        if (p.name === 'removeSubaccount') return true; // taking a key away is always allowed
        if (p.name !== 'multicall') no('GMX\'s SubaccountRouter is asked for something RektBull\'s pages don\'t send it');
        // The approval: one key, the page's own, given ETH from this transaction only, until a date and a count within
        // RektBull's caps, topped up from your WETH by at most the cap. Nothing else.
        const caps = pins.gmx.subaccount || {};
        const inner = p.args[0].map(d => parse('gmx_subaccount', d));
        if (inner.some(q => !q || q.name === 'multicall' || q.name === 'removeSubaccount')) no('the GMX approval holds a call RektBull\'s pages don\'t make');
        const subs = new Set(inner.map(q => lower(q.args[0])));
        if (subs.size !== 1) no('the GMX approval names more than one key');
        const [sub] = subs;
        if (!ctx.isAgent(sub)) no(`this lets ${short(sub)} trade your GMX account, and it isn't the key this page was given for your approval`);
        if (!inner.some(q => q.name === 'addSubaccount')) no('the GMX approval doesn\'t add the key it funds');
        const sent = inner.filter(q => q.name === 'sendNativeToken').reduce((t, q) => t + q.args[1], 0n);
        if (sent !== p.value) no('the GMX approval sends the key a different amount of ETH than the transaction carries');
        if (!caps.maxFloatWei || sent > BigInt(caps.maxFloatWei)) no('the GMX approval sends the key more ETH than RektBull ever asks for');
        for (const q of inner) {
          if ((q.name === 'setSubaccountExpiresAt' || q.name === 'setMaxAllowedSubaccountActionCount') && lower(q.args[1]) !== ORDER_ACTION) no('the GMX approval sets a permission other than placing orders');
          if (q.name === 'setSubaccountExpiresAt' && !(Number(q.args[2]) <= Date.now() / 1000 + Number(caps.maxSeconds || 0) + 3600)) no(`the GMX approval lasts past ${Math.round(Number(caps.maxSeconds || 0) / 86400)} days`);
          if (q.name === 'setMaxAllowedSubaccountActionCount' && !(q.args[2] <= BigInt(caps.maxCount || 0))) no('the GMX approval allows more orders than RektBull ever asks for');
          if (q.name === 'setSubaccountAutoTopUpAmount' && !(q.args[1] <= BigInt(caps.maxTopUpWei || 0))) no('the GMX approval tops the key up by more than RektBull ever asks for');
        }
        return true;
      },
      fourmeme(ctx, p) {
        const a = p.args;
        if (p.signature === 'buyTokenAMAP(address,address,uint256,uint256)' && !ctx.isUser(a[1])) no(`the four.meme buy sends the coins to ${short(a[1])}, not your wallet`);
        if (p.signature === 'sellToken(uint256,address,uint256,uint256,uint256,address)') {
          if (!pins.feeWallets.swap || lower(a[5]) !== pins.feeWallets.swap) no(`the four.meme sale pays a fee to ${short(a[5])}, not RektBull's fee wallet`);
          if (a[4] > 100n) no('the four.meme sale takes a fee over 1%');
        }
        return true;
      },
      virtuals: () => true,
      aave(ctx, p) {
        const to = p.args[2]; // supply's onBehalfOf, withdraw's to
        if (!ctx.isUser(to)) no(`the Aave ${p.name} is for ${short(to)}, not your wallet`);
        return true;
      },
      comet(ctx, p) {
        if (p.name === 'allow' && p.args[1] && !spenderOf(ctx.chainId, p.args[0])?.operator) no(`this lets ${short(p.args[0])} withdraw your Compound position, and it isn't RektBull's Yield Router`);
        return true;
      },
      erc4626(ctx, p) {
        if (!ctx.isUser(p.args[1])) no(`the vault ${p.name} pays ${short(p.args[1])}, not your wallet`);
        if (p.name !== 'deposit' && !ctx.isUser(p.args[2])) no(`the vault ${p.name} is from ${short(p.args[2])}'s shares`);
        return true;
      },
      yield_router: () => true,
      wrapped: () => true,
      meme_router(ctx, p) {
        if (p.name === 'cancel' && !ctx.isUser(p.args[0][0])) no('this cancels someone else\'s order');
        return true;
      },
      meme_budgets(ctx, p) {
        if (p.name === 'openBudget' && (!pins.budgets.executor || lower(p.args[0][0]) !== pins.budgets.executor)) no(`the budget names ${short(p.args[0][0])} as its executor, not RektBull's pinned key`);
        return true;
      },
      dex_budgets(ctx, p) {
        if (p.name === 'openBudget') {
          if (!pins.budgets.executor || lower(p.args[0][0]) !== pins.budgets.executor) no(`the budget names ${short(p.args[0][0])} as its executor, not RektBull's pinned key`);
          if (!pins.budgets.checker || lower(p.args[0][1]) !== pins.budgets.checker) no(`the budget names ${short(p.args[0][1])} as its checker, not RektBull's pinned checks key`);
        }
        return true;
      },
      trade_router(ctx, p) {
        if (p.name === 'setOperator' && (!pins.typed.sessionKey || lower(p.args[0]) !== pins.typed.sessionKey)) no(`this names ${short(p.args[0])} as your operator, not RektBull's session key`);
        return true;
      },
      spend_permissions(ctx, p) {
        const [account, spender] = p.args[0];
        if (!ctx.isUser(account)) no('this spend permission is for another wallet');
        if (p.name === 'approve' && !contractsOfKind(ctx.chainId, 'trade_router').includes(lower(spender))) no(`this lets ${short(spender)} spend from your wallet, and it isn't RektBull's Trade Router`);
        return true;
      },
      safe_module(ctx, p) {
        if (p.name === 'revokeFor') return true; // an owner ending a Safe's session ("Stop all automatic trading")
        if (!pins.typed.sessionKey || lower(p.args[0]) !== pins.typed.sessionKey) no(`this names ${short(p.args[0])} on the Safe module, not RektBull's session key`);
        return true;
      },
      mm_nonce(ctx, p) {
        const dl = pins.typed.delegations?.[ctx.chainId];
        if (!dl || lower(p.args[0]) !== dl.manager) no('this moves your nonce for another contract than MetaMask\'s Delegation Manager');
        return true;
      },
      pm_ramp(ctx, p) {
        if (!ctx.isUser(p.args[1])) no(`this pays ${short(p.args[1])}, not your wallet`);
        return true;
      },
      pm_redeem: () => true,
    };

    /** One call: { to, data, value } on chain ctx.chainId. Throws GuardRefused. */
    function checkCall(ctx, call) {
      const to = lower(call.to);
      if (!isAddr(to)) no('it deploys a contract, which RektBull\'s pages never ask for');
      const data = String(call.data || '0x');
      let value;
      try { value = BigInt(call.value || 0); } catch { no('its value isn\'t a number'); }
      const pinned = chainPins(ctx.chainId).contracts[to] || null;
      if (data === '0x' || data.length < 10) {
        if (value > 0n && !mayReceive(ctx, to) && pinned?.kind !== 'wrapped') no(`it sends your coins to ${short(to)}, which is neither your wallet nor one of RektBull's pinned fee wallets`);
        return;
      }
      if (pinned && ABI[pinned.kind]) {
        const p = parse(pinned.kind, data, value);
        if (p && KINDS[pinned.kind](ctx, p) !== false) return;
      } else if (pinned && KINDS[pinned.kind]) {
        if (KINDS[pinned.kind](ctx, { name: null, args: [] }, data) !== false) return;
      }
      const g = parse('generic', data, value);
      if (g) {
        if (value > 0n && !pinned) no(`it sends your coins to ${short(to)} with the call`);
        return generic(ctx, g, to);
      }
      if (pinned) no(`it calls a function of ${pinned.name} (${data.slice(0, 10)}) that RektBull's pages don't use`);
      no(`it calls ${short(to)}, a contract RektBull's pages don't use on this chain`);
    }

    /* ── typed data ── */
    const parseTyped = raw => {
      try { return typeof raw === 'string' ? JSON.parse(raw) : raw; } catch { return no('its message can\'t be read'); }
    };
    const fieldAddr = (m, k) => lower(String(m?.[k] ?? ''));
    function checkTyped(ctx, td) {
      if (!td || typeof td !== 'object' || !td.domain || !td.primaryType || !td.message) no('its message isn\'t typed data RektBull\'s pages ask for');
      const d = td.domain, m = td.message, T = pins.typed, type = String(td.primaryType), name = String(d.name || '');
      const chainId = Number(d.chainId || 0);
      const vc = lower(d.verifyingContract || '');
      if (name === 'Gnosis Protocol') {
        if (vc !== T.cow.settlement) no('the CoW order is for another contract than CoW\'s settlement');
        if (type === 'OrderCancellations') return;
        if (type !== 'Order') no(`CoW's ${type} isn't something RektBull's pages ask for`);
        if (fieldAddr(m, 'receiver') !== ZERO && !ctx.isUser(m.receiver)) no(`the CoW order pays ${short(m.receiver)}, not your wallet`);
        return;
      }
      if (name === 'RektBull Meme Router') {
        if (!T.memeRouters[chainId] || vc !== T.memeRouters[chainId]) no('the order is for another contract than RektBull\'s Meme Router on this chain');
        if (type !== 'Order' || !ctx.isUser(m.account)) no('the Meme Router order is for another wallet');
        if (!T.memeExecutor || fieldAddr(m, 'executor') !== T.memeExecutor) no(`the order names ${short(m.executor)} as its executor, not RektBull's pinned key`);
        return;
      }
      if (name === 'Polymarket CTF Exchange') {
        if (!T.polymarket.exchanges.includes(vc)) no('the Polymarket order is for another contract than Polymarket\'s exchanges');
        const o = type === 'TypedDataSign' ? m.contents : type === 'Order' ? m : null;
        if (!o) no(`Polymarket's ${type} isn't something RektBull's pages ask for`);
        if (type === 'Order' && !ctx.isUser(o.signer)) no('the Polymarket order is signed for another wallet');
        if (type === 'TypedDataSign' && lower(o.maker) !== lower(m.verifyingContract)) no('the Polymarket order is for another wallet than the one it\'s signed for');
        const b = lower(String(o.builder || ZERO32));
        if (T.polymarket.builders.length && b !== ZERO32 && !T.polymarket.builders.includes(b)) no('the Polymarket order names another builder than RektBull\'s');
        return;
      }
      if (type === 'Batch' && Array.isArray(m.calls)) {
        // A Polymarket Deposit Wallet's transactions: each call checked as if the deposit wallet sent it.
        if (Number(chainId) !== Number(T.polymarket.chainId) || vc !== fieldAddr(m, 'wallet')) no('the wallet batch is for another wallet than the one it names');
        const inner = ctxOf({ ...ctx, chainId: T.polymarket.chainId, users: [...ctx.users, m.wallet] }, ctx.settlers);
        for (const c of m.calls) checkCall(inner, { to: c.target, data: c.data, value: c.value });
        // Its calls run on Polygon, and a Settler they reach is confirmed through the wallet's network: only on Polygon.
        if (ctx.settlers.size && Number(ctx.chainId) !== T.polymarket.chainId) no('it couldn\'t confirm the 0x swap\'s Settler on Polygon: switch your wallet to Polygon and try again');
        return;
      }
      if (name === 'ClobAuthDomain') {
        if (type !== 'ClobAuth' || !ctx.isUser(m.address)) no('the Polymarket sign-in is for another wallet');
        return;
      }
      if (name === 'HyperliquidSignTransaction') {
        const kind = type.replace('HyperliquidTransaction:', '');
        if (kind === 'ApproveAgent') {
          const agent = fieldAddr(m, 'agentAddress');
          const auto = String(m.agentName || '').split(' ')[0] === T.hl.agentName;
          if (!registered.agents.has(agent) && !auto) no(`this lets ${short(agent)} trade your Hyperliquid account, and it isn't a key this page made`);
          return;
        }
        if (kind === 'ApproveBuilderFee') {
          if (!T.hl.builder || fieldAddr(m, 'builder') !== T.hl.builder) no(`this approves fees for ${short(m.builder)}, not RektBull's builder`);
          const pct = Number(String(m.maxFeeRate || '').replace('%', ''));
          if (!(pct >= 0) || pct * 1000 > T.hl.maxFeeTenthsBps + 1e-9) no(`this approves a fee of up to ${m.maxFeeRate}, more than RektBull charges`);
          return;
        }
        if (kind === 'SendAsset') {
          if (!ctx.isUser(m.destination)) no(`this sends your Hyperliquid funds to ${short(m.destination)}`);
          return;
        }
        return no(`Hyperliquid's ${kind} moves or changes your account in a way RektBull's pages never ask for`);
      }
      if (name === 'Exchange' && chainId === 1337) no('RektBull\'s pages never ask your wallet itself to sign a Hyperliquid order');
      if (name === 'AsterSignTransaction') {
        if (type === 'ApproveAgent') {
          const agent = fieldAddr(m, 'AgentAddress');
          // A key this page made, or the account's own RektBull key the page was given (automatic trading).
          if (!registered.agents.has(agent)) no(`this lets ${short(agent)} trade your Aster account, and it isn't a key this page made or was given`);
          // Perps only, whichever key: RektBull's pages never ask for spot trading or withdrawals (the account's own
          // automatic key is the API's word, so this is what holds it).
          if (m.CanWithdraw !== false || m.CanSpotTrade !== false) no(`this lets ${short(agent)} ${m.CanWithdraw !== false ? 'withdraw from' : 'trade spot in'} your Aster account`);
          return;
        }
        if (type === 'ApproveBuilder' || type === 'UpdateBuilder') {
          if (!T.aster.builder || fieldAddr(m, 'Builder') !== T.aster.builder) no(`this approves fees for ${short(m.Builder)}, not RektBull's builder`);
          if (!(Number(m.MaxFeeRate) <= T.aster.maxFeeRate + 1e-12)) no(`this approves a fee of up to ${m.MaxFeeRate}, more than RektBull charges`);
          return;
        }
        if (type === 'DelAgent' || type === 'DelBuilder') return;
        return no(`Aster's ${type} isn't something RektBull's pages ask your wallet to sign`);
      }
      if (name === 'RektBull Aster automatic trading') {
        if (type !== 'AsterAutoTradingTerms' || !ctx.isUser(m.account)) no('the Aster automatic-trading terms are for another wallet');
        if (!ctx.isAgent(m.agent)) no(`the Aster automatic-trading terms are for ${short(m.agent)}, not the key this page was given`);
        return;
      }
      if (name === 'RektBull GMX automatic trading') {
        if (type !== 'GmxAutoTradingTerms' || !ctx.isUser(m.account)) no('the GMX automatic-trading terms are for another wallet');
        if (!ctx.isAgent(m.subaccount)) no(`the GMX automatic-trading terms are for ${short(m.subaccount)}, not the key this page was given`);
        return;
      }
      if (name === 'RektBull automatic trading') {
        if (type !== 'AutoTradingTerms' || !ctx.isUser(m.account)) no('the automatic-trading terms are for another wallet');
        return;
      }
      if (name === 'snapshot') {
        if (type !== 'Vote' || !ctx.isUser(m.from)) no('the vote is for another wallet');
        return;
      }
      if (name === 'DelegationManager') {
        const dl = T.delegations[chainId];
        if (!dl || vc !== dl.manager) no('the delegation is for another contract than MetaMask\'s Delegation Manager');
        if (!T.sessionKey || fieldAddr(m, 'delegate') !== T.sessionKey) no(`the delegation is to ${short(m.delegate)}, not RektBull's session key`);
        if (!ctx.isUser(m.delegator)) no('the delegation is from another wallet');
        const cav = (m.caveats || []).map(c => ({ enforcer: lower(c.enforcer), terms: lower(c.terms) }));
        const has = (enforcer, terms) => cav.some(c => c.enforcer === enforcer && c.terms === terms);
        if (!has(dl.redeemer, T.sessionKey)) no('the delegation doesn\'t limit who may use it to RektBull\'s session key');
        if (!has(dl.targets, lower(dl.router))) no('the delegation doesn\'t limit it to RektBull\'s Trade Router');
        if (!cav.some(c => c.enforcer === dl.methods)) no('the delegation doesn\'t limit which functions may be called');
        return;
      }
      if (['Permit', 'PermitSingle', 'PermitBatch', 'PermitTransferFrom', 'PermitBatchTransferFrom', 'PermitWitnessTransferFrom', 'PermitBatchWitnessTransferFrom'].includes(type)) {
        const s = m.spender;
        if (!isAddr(s) || !spenderOf(chainId || ctx.chainId, s)) no(`this permit lets ${short(s)} take your tokens, and it isn't one of the contracts RektBull's pages use`);
        return;
      }
      return no(`it asks your wallet to sign "${type}"${name ? ` for ${name}` : ''}, which RektBull's pages never ask for`);
    }

    /* ── plain messages ── */
    function utf8(hex) {
      const s = String(hex || '');
      if (!/^0x([0-9a-fA-F]{2})*$/.test(s)) return s;
      const bytes = Uint8Array.from(s.slice(2).match(/../g) || [], h => parseInt(h, 16));
      try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { return null; }
    }
    function checkMessage(text, signer, kind = 'Ethereum') {
      if (text === null) return no('it asks your wallet to sign raw bytes');
      const lines = String(text).split('\n');
      // RektBull's own sign-in (src/auth/siwe.js, siws.js): for the pinned domain and URI, never another site's.
      const { domain, uri: pinnedUri } = pins.signIn || {};
      let origin = null;
      try { origin = new URL(pinnedUri).origin; } catch { origin = null; }
      if (domain && lines[0] === `${domain} wants you to sign in with your ${kind} account:`) {
        const same = kind === 'Solana' ? lines[1] === signer : lower(lines[1]) === lower(signer); // base58 is case-sensitive
        if (!same) no('the sign-in message is for another wallet');
        const uri = lines.find(l => l.startsWith('URI: '));
        let o = null;
        try { o = uri && new URL(uri.slice(5)).origin; } catch { o = null; }
        if (!origin || o !== origin) no('the sign-in message is for another site');
        return;
      }
      if (lines[0] === 'RektBull referral withdrawal') {
        // A referral withdrawal (src/rewards/referrals.js): it pays only the wallet that signs it.
        const w = lines.find(l => l.startsWith('Wallet: '));
        const to = w ? w.slice(8).trim() : null;
        if (!to || (kind === 'Solana' ? to !== signer : lower(to) !== lower(signer))) no('the withdrawal pays another wallet than the one signing it');
        return;
      }
      return no('it asks your wallet to sign a message that isn\'t RektBull\'s sign-in');
    }

    /**
     * 0x's AllowanceHolder lends the trade's tokens to whatever contract the call names, so that contract must be 0x's
     * own Settler: the one 0x's registry (its Deployer, pinned) names now for AllowanceHolder trades, or the one before it
     * (quotes made just before 0x moves on). Read through the user's own wallet (`ctx.call`, its network), never the API.
     */
    async function confirmSettlers(ctx) {
      if (!ctx.settlers.size) return;
      const z = pins.zeroex || {};
      if (!z.registry || typeof ctx.call !== 'function') no('it couldn\'t confirm, through your wallet\'s network, that the 0x swap goes to 0x\'s own Settler');
      // The registry's own signatures: ownerOf(uint256) (ERC-721), prev(Feature), Feature being a uint128.
      // Each read has a deadline: one the wallet never answers is a registry that couldn't be read (refused), never a
      // page left waiting, so a run stopped there after the trade's own step still reports the trade.
      const read = async sig => {
        let timer;
        try {
          const out = await Promise.race([
            ctx.call(z.registry, E.concat([E.id(sig).slice(0, 10), E.zeroPadValue(E.toBeHex(z.feature), 32)])),
            new Promise(res => { timer = setTimeout(() => res(null), readDeadlineMs); }),
          ]);
          return out && out.length >= 66 ? lower(E.getAddress('0x' + out.slice(-40))) : null;
        } catch { return null; } finally { clearTimeout(timer); }
      };
      const named = new Set((await Promise.all([read('ownerOf(uint256)'), read('prev(uint128)')])).filter(Boolean));
      if (!named.size) no('it couldn\'t confirm, through your wallet\'s network, that the 0x swap goes to 0x\'s own Settler');
      for (const s of ctx.settlers) if (!named.has(s)) no(`the 0x swap goes through ${short(s)}, which 0x's registry doesn't name as its Settler`);
    }

    /** An EVM wallet request. ctx: { address, chainId: number | () => Promise<hex|number>, call?: (to, data) => Promise<hex> }. */
    async function evm(method, params = [], c = {}) {
      if (!SIGNING.has(method)) return;
      ready();
      await eth();
      const chainId = Number(typeof c.chainId === 'function' ? await c.chainId() : c.chainId);
      const ctx = ctxOf({ ...c, chainId });
      if (method === 'eth_sign') no('it asks your wallet to sign a raw hash, which could be anything');
      if (method === 'eth_signTransaction') no('it asks your wallet to sign a transaction without sending it');
      if (method === 'eth_sendTransaction') {
        const tx = params[0] || {};
        if (tx.from && !ctx.isUser(tx.from)) no('the transaction is from another wallet');
        if (tx.chainId !== undefined && Number(tx.chainId) !== chainId) no('the transaction is for another chain than your wallet is on');
        checkCall(ctx, tx);
        return confirmSettlers(ctx);
      }
      if (method === 'wallet_sendCalls') {
        const b = params[0] || {};
        if (Number(b.chainId) !== chainId) no('the transactions are for another chain than your wallet is on');
        if (b.from && !ctx.isUser(b.from)) no('the transactions are from another wallet');
        if (!Array.isArray(b.calls) || !b.calls.length) no('there\'s nothing to check');
        for (const call of b.calls) checkCall(ctx, call);
        return confirmSettlers(ctx);
      }
      if (method.startsWith('eth_signTypedData')) {
        if (!ctx.isUser(params[0])) no('the message is to be signed by another wallet');
        checkTyped(ctx, parseTyped(params[1]));
        return confirmSettlers(ctx); // a Deposit Wallet batch's calls are checked as calls
      }
      if (method === 'personal_sign') {
        const [msg, signer] = params;
        const text = utf8(msg);
        // The admin page: Relay's claim of RektBull's app fees, signed by the fee wallet itself (public/admin.js).
        if (location && String(location.pathname || '').startsWith('/admin') && pins.feeWallets.swap && lower(signer) === pins.feeWallets.swap) return;
        if (!ctx.isUser(signer)) no('the message is to be signed by another wallet');
        return checkMessage(text, signer, 'Ethereum');
      }
    }

    /* ── Solana ── */
    const sha256 = bytes => E.getBytes(E.sha256(bytes));
    const concat = (...parts) => { const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let o = 0; for (const p of parts) { out.set(p, o); o += p.length; } return out; };
    const utf8bytes = s => new TextEncoder().encode(s);
    function findPda(seeds, program) {
      const prog = b58decode(program);
      for (let bump = 255; bump >= 0; bump--) {
        const h = sha256(concat(...seeds, Uint8Array.of(bump), prog, utf8bytes('ProgramDerivedAddress')));
        if (!onCurve(h)) return b58encode(h);
      }
      return null;
    }
    const pdaCache = new Map();
    const ataOf = (owner, tokenProgram, mint) => {
      const k = `${owner}|${tokenProgram}|${mint}`;
      if (!pdaCache.has(k)) pdaCache.set(k, findPda([b58decode(owner), b58decode(tokenProgram), b58decode(mint)], 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL'));
      return pdaCache.get(k);
    };
    const disc = name => Array.from(sha256(utf8bytes(`global:${name}`)).slice(0, 8)).join(',');
    const SYSTEM = '11111111111111111111111111111111';
    const TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
    const TOKEN22 = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
    const COMPUTE = 'ComputeBudget111111111111111111111111111111';
    const ATA = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';
    const WSOL = 'So11111111111111111111111111111111111111112';

    /** The wire transaction's message: { keys (static), lookups (count of addresses from tables), instructions, signers }. */
    function readTx(bytes) {
      let o = 0;
      const u8 = () => { if (o >= bytes.length) throw new Error('short'); return bytes[o++]; };
      const cu16 = () => { let v = 0; for (let s = 0; s < 3; s++) { const b = u8(); v |= (b & 0x7f) << (7 * s); if (!(b & 0x80)) return v; } throw new Error('length'); };
      const take = n => { if (o + n > bytes.length) throw new Error('short'); const out = bytes.slice(o, o + n); o += n; return out; };
      const sigs = cu16(); take(64 * sigs);
      let version = 'legacy';
      if (bytes[o] & 0x80) { version = u8() & 0x7f; if (version !== 0) throw new Error('version'); }
      const header = [u8(), u8(), u8()];
      const nKeys = cu16();
      const keys = []; for (let i = 0; i < nKeys; i++) keys.push(b58encode(take(32)));
      take(32); // recent blockhash
      const nIx = cu16();
      const instructions = [];
      for (let i = 0; i < nIx; i++) {
        const program = u8();
        const n = cu16(); const accounts = Array.from(take(n));
        const len = cu16(); const data = take(len);
        instructions.push({ program, accounts, data });
      }
      let lookups = 0;
      if (version === 0) {
        const nT = cu16();
        for (let t = 0; t < nT; t++) { take(32); const nw = cu16(); take(nw); const nr = cu16(); take(nr); lookups += nw + nr; }
      }
      if (o !== bytes.length) throw new Error('trailing bytes');
      return { header, keys, lookups, instructions, signers: header[0] };
    }

    async function solana(bytes, c = {}) {
      ready();
      await eth();
      const S = pins.solana;
      const user = c.address;
      let tx;
      try { tx = readTx(bytes); } catch { return no('its Solana transaction can\'t be read'); }
      if (tx.keys[0] !== user) no('the Solana transaction is paid by another wallet');
      if (tx.signers !== 1) no('the Solana transaction needs a signature from someone else as well');
      const key = i => (i < tx.keys.length ? tx.keys[i] : null); // null: from a lookup table, unreadable here
      const mints = tx.keys;
      const owners = [user, ...S.payees];
      const tokenDest = new Set();
      for (const prog of [TOKEN, TOKEN22]) for (const mint of mints) for (const ow of owners) { const a = ataOf(ow, prog, mint); if (a) tokenDest.add(a); }
      const solDest = new Set([user, ...S.payees, ataOf(user, TOKEN, WSOL)]);
      // Your tip's accounts, by route: only on the Trade desk's trade with your tip (c.tips: the tip you saved in this
      // browser, { lamports, route }, not the server's word), never another page's; only the route(s) you chose.
      const chosen = c.tips && S.tips && /^[0-9]+$/.test(String(c.tips.lamports)) && ['jito', 'sender', 'both'].includes(c.tips.route) ? c.tips : null;
      const tipRoute = new Map(chosen ? Object.entries(S.tips.routes || {}).filter(([route]) => chosen.route === 'both' || chosen.route === route)
        .flatMap(([route, accts]) => accts.map(a => [a, route])) : []);
      const tipped = new Set();
      const D = S.orderProgram ? {
        allowed: new Set(['place_order', 'cancel_order', 'place_budget', 'cancel_budget', 'withdraw_position', 'close_volume_account'].map(disc)),
        placeOrder: disc('place_order'), placeBudget: disc('place_budget'),
        delegate: findPda([utf8bytes('delegate')], S.orderProgram),
      } : null;
      const keyBytes = (data, at) => b58encode(data.slice(at, at + 32));
      const le = (d, from, n) => d.slice(from, from + n).reduce((t, b, i) => t + BigInt(b) * (1n << BigInt(8 * i)), 0n);
      const budget = { limit: null, price: null };
      for (const ix of tx.instructions) {
        const program = key(ix.program);
        if (!program || !S.programs[program]) no(`the Solana transaction calls ${short(program || 'a program from a lookup table')}, which RektBull's pages don't use`);
        const acc = i => key(ix.accounts[i]);
        const d = ix.data;
        if (program === SYSTEM) {
          const kind = d.length >= 4 ? d[0] | (d[1] << 8) | (d[2] << 16) | (d[3] << 24) : -1;
          if (kind === 2 && tipRoute.has(acc(1))) {
            // Your tip to Jito or Helius Sender: their own fixed tip accounts, never more than the cap, one per route.
            const lamports = d.length >= 12 ? d.slice(4, 12).reduce((t, b, i) => t + BigInt(b) * (1n << BigInt(8 * i)), 0n) : -1n;
            if (lamports < 0n || lamports > BigInt(S.tips.maxLamports)) no(`it tips ${short(acc(1))} more than the ${Number(S.tips.maxLamports) / 1e9} SOL a tip can be`);
            if (lamports !== BigInt(chosen.lamports)) no(`it tips ${short(acc(1))} ${Number(lamports) / 1e9} SOL, not the ${Number(chosen.lamports) / 1e9} SOL tip you saved`);
            const route = tipRoute.get(acc(1));
            if (tipped.has(route)) no('it tips the same route twice: one tip per route');
            tipped.add(route);
            continue;
          }
          if (kind === 2) { const to = acc(1); if (!to || !solDest.has(to)) no(`it sends your SOL to ${short(to || 'an account in a lookup table')}, which is neither your wallet nor one of RektBull's fee wallets`); continue; }
          if (kind === 0) { const owner = d.length >= 52 ? b58encode(d.slice(20, 52)) : null; if (!owner || !S.programs[owner]) no('it creates an account for a program RektBull\'s pages don\'t use'); continue; }
          no('it asks the System program for something RektBull\'s pages never do');
        }
        if (program === TOKEN || program === TOKEN22) {
          const t = d[0];
          if (t === 3) { const to = acc(1); if (!to || !tokenDest.has(to)) no(`it sends your tokens to ${short(to || 'an account in a lookup table')}, which isn't your own or RektBull's fee wallet's`); continue; }
          if (t === 12) { const to = acc(2), mint = acc(1); if (!to || !mint || ![user, ...S.payees].some(ow => ataOf(ow, program, mint) === to)) no(`it sends your tokens to ${short(to || 'an account in a lookup table')}, which isn't your own or RektBull's fee wallet's`); continue; }
          if (t === 13) { if (!D || acc(2) !== D.delegate) no(`it lets ${short(acc(2) || 'an account in a lookup table')} take your tokens, and it isn't RektBull's order program`); continue; }
          if (t === 9) { if (acc(1) !== user) no('it closes a token account and sends what it holds to another wallet'); continue; }
          if (t === 5 || t === 17) continue; // Revoke, SyncNative
          if (t === 18) { if (b58encode(d.slice(1, 33)) !== user) no('it opens a token account owned by another wallet'); continue; }
          no('it asks the Token program for something RektBull\'s pages never do (an approval, a new authority, a burn)');
        }
        if (program === ATA) {
          if (!(d.length === 0 || (d.length === 1 && d[0] <= 1)) || acc(0) !== user) no('it asks the token account program for something RektBull\'s pages never do');
          continue;
        }
        if (S.orderProgram && program === S.orderProgram) {
          const head = Array.from(d.slice(0, 8)).join(',');
          if (!D.allowed.has(head)) no('it calls a part of RektBull\'s order program that only RektBull\'s executor uses');
          if (head === D.placeOrder && (!S.executor || keyBytes(d, 16) !== S.executor)) no('the order names another executor than RektBull\'s pinned key');
          if (head === D.placeBudget) {
            if (!S.executor || keyBytes(d, 16) !== S.executor) no('the budget names another executor than RektBull\'s pinned key');
            const checker = keyBytes(d, 99);
            if (checker !== SYSTEM && checker !== S.checker) no('the budget names another checker than RektBull\'s pinned checks key');
          }
          continue;
        }
        if (program === COMPUTE) {
          // The priority fee is paid by you whatever the trade does: one price, one limit, together at most the cap.
          if (d[0] === 2 || d[0] === 3) {
            const which = d[0] === 2 ? 'limit' : 'price';
            if (budget[which] !== null) no(`it sets the compute unit ${which} twice`);
            if (d.length !== (d[0] === 2 ? 5 : 9)) no('its compute budget can\'t be read');
            budget[which] = le(d, 1, d[0] === 2 ? 4 : 8);
          }
          continue;
        }
        // Pinned venues and helpers (Memo, Jupiter, pump.fun, PumpSwap, Relay): their own instructions,
        // signed by the user alone (checked above). Where a swap pays out is the server's check (src/trade/solana.js).
      }
      if (budget.price !== null && S.priorityMaxLamports) {
        // With no limit set, Solana allows up to 1,400,000 units: counted at that.
        const lamports = (budget.price * (budget.limit ?? 1_400_000n) + 999_999n) / 1_000_000n;
        if (lamports > BigInt(S.priorityMaxLamports)) no(`it pays up to ${Number(lamports) / 1e9} SOL of priority fee, over the ${Number(S.priorityMaxLamports) / 1e9} SOL RektBull's pages ever ask`);
      }
    }

    async function solanaMessage(text, c = {}) {
      ready();
      return checkMessage(text, c.address, 'Solana');
    }

    /** A value the page made itself: a trading key it generated ('agent'), a wallet the user typed ('wallet'). */
    function expect(kind, value) {
      if (kind === 'agent' && isAddr(value)) registered.agents.add(lower(value));
      else if (kind === 'wallet' && isAddr(value)) registered.wallets.add(lower(value));
      else throw new Error(`RBGuard.expect: unknown ${kind}`);
    }
    /** A deposit address, accepted only once it derives from the pinned xpub at `index`. */
    async function expectDeposit(address, index) {
      ready();
      await eth();
      if (!pins.xpub) no('no deposit key is pinned, so a deposit address can\'t be checked');
      let derived = null;
      try { derived = lower(E.HDNodeWallet.fromExtendedKey(pins.xpub).deriveChild(Number(index)).address); } catch { derived = null; }
      if (!derived || derived !== lower(address)) no(`the deposit address ${short(address)} isn't yours: it doesn't come from RektBull's pinned deposit key`);
      registered.deposits.add(derived);
    }

    return { evm, solana, solanaMessage, expect, expectDeposit, ready: () => eth(), SIGNING, GuardRefused };
  }

  async function loadEthersFromVendor() {
    if (root.ethers) return root.ethers;
    await new Promise((resolve, reject) => {
      const s = root.document.createElement('script');
      s.src = '/vendor/ethers.umd.min.js';
      s.onload = resolve;
      s.onerror = () => reject(new GuardRefused('it couldn\'t load the code it reads transactions with'));
      root.document.head.appendChild(s);
    });
    return root.ethers;
  }

  if (typeof module === 'object' && module.exports) module.exports = { createGuard, GuardRefused, b58encode, b58decode, onCurve };
  else root.RBGuard = createGuard({ pins: root.RB_PINS, location: root.location, loadEthers: loadEthersFromVendor });
})(typeof self !== 'undefined' ? self : this);
