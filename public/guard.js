/* RektBull's signing guard (docs/SIGNING_GUARD.md).
 *
 * Every request a RektBull page sends to the user's wallet to sign goes through here first (public/common.js:
 * RB.request for EVM wallets, RB.solSend and RB.solSign for Solana). It decodes what the request would do and refuses it, before
 * the wallet ever shows it, unless everything it names is on the pinned list (window.RB_PINS, /guard-pins.js) or is
 * the user's own wallet. It's there for the day RektBull's API is taken over: the API prepares transactions and
 * messages, and a compromised API could ask the wallet to approve, send or sign something else. The pages and this
 * file come from a bucket only CI writes (docs/SIGNING_GUARD.md, "Hosting"), so the API can't change these rules.
 *
 * The rules, for every chain:
 *   approvals     only to pinned spenders (an approval of 0, a revoke, of a pinned spender, or of any on the approvals
 *                 page); an unlimited one only to a spender pinned for it; to GMX's Router and CoW's vault relayer at
 *                 most what the page registered; setApprovalForAll only to a pinned operator; no permits and no
 *                 Permit2 allowances, as a transaction or a signature (RektBull's pages never give one).
 *   gas           a transaction's gas limit × most fee per gas at most the chain's pinned cap.
 *   transfers     only to the user's own wallet, RektBull's pinned fee wallets and treasuries, or the user's deposit
 *                 address (checked against the pinned xpub).
 *   contracts     a call to a pinned contract must be one of the functions its kind allows, with the arguments that
 *                 matter checked (recipients are the user, executors and checkers are RektBull's pinned keys); a call
 *                 to any other contract only in a few shapes that can't move the user's money (votes, a claim for
 *                 the user, a mint to the user); native value only to pinned contracts, payees or the user.
 *   typed data    only the kinds RektBull's pages ask for, each checked (CoW and Polymarket orders held to the order
 *                 the page registered, Meme Router orders, Hyperliquid and Aster approvals, the automatic-trading
 *                 terms and delegation held to the limits the page registered, Snapshot votes); anything else, and
 *                 every permit, is refused.
 *   messages      only RektBull's own sign-in for this site, and (on the admin page) the fee wallet's Relay claim, a
 *                 32-byte hash.
 *   Solana        only pinned programs; no token approval but to the order program's delegate; SOL and token
 *                 transfers only to the user, their own token accounts and RektBull's fee wallets (the Trade desk's
 *                 fee at most its rate of the swap); one Jupiter swap, paying out to the user's own token account;
 *                 RektBull's order program only with its pinned executor and checker, budgets within the limits
 *                 the page registered.
 *
 * A page tells the guard what the user chose (RBGuard.expect()): a trading key it generated, a Safe address the user
 * typed, a deposit address it verifies against the xpub, the order and the limits the user chose, what they approve to
 * GMX's Router. The one kind of value from the API: an automatic-trading key the signing service made, which only the
 * API can name ('given': Aster's and GMX's), held to RektBull's own terms for it (docs/SIGNING_GUARD.md, "Values the
 * page registers").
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

  /* ── LI.FI: one reader for the server (src/trade/crosschain.js checkLifi) and the guard (audit GD-1, GD-2) ── */
  const LIFI_FEES = ['function forwardERC20Fees(address _token, (address recipient, uint256 amount)[] _distributions)', 'function forwardNativeFees((address recipient, uint256 amount)[] _distributions)'];
  const bytes32Address = v => (/^0x0{24}[0-9a-fA-F]{40}$/.test(String(v)) ? '0x' + String(v).slice(26).toLowerCase() : null);
  /**
   * Reads a call to LI.FI's Diamond the way the Diamond will: only a pinned bridge function (`L.functions`, by selector,
   * from src/trade/lifiFacets.js), decoded with its own ABI and re-encoded to the same bytes (so no field is read from a
   * decoy). Its only source swap may be LI.FI's fee step (FeeForwarder), paying only `opts.feeWallet` (RektBull's fee,
   * at most `opts.feeBps` of what's sent, 2% over for rounding) and LI.FI's own wallet (at most `L.maxLifiFeeBps`), and
   * what's bridged must be the rest. Throws an Error saying what's wrong; returns
   * { fn, bd, extra, refund, fromAmount, fees: { ours, lifi, total } }.
   */
  function readLifi(E, L, data, opts) {
    const fail = why => { throw new Error(why); };
    const hex = String(data || '').toLowerCase();
    const fn = L && L.functions && Object.prototype.hasOwnProperty.call(L.functions, hex.slice(0, 10)) ? L.functions[hex.slice(0, 10)] : null;
    // The selector is named only as hex: the data is the API's, and the message reaches the page.
    const sel = /^0x[0-9a-f]{8}/.test(hex) ? hex.slice(0, 10) : 'an unreadable selector';
    if (!fn) fail(`calls LI.FI with selector ${sel}, which isn't one of the reviewed bridges' functions (only those are read)`);
    const coder = E.AbiCoder.defaultAbiCoder();
    let args;
    try { args = coder.decode(fn.types, '0x' + hex.slice(10)); } catch { args = null; }
    if (!args) fail(`can't be read as LI.FI's ${fn.name}`);
    if (hex.slice(10) !== coder.encode(fn.types, args).slice(2).toLowerCase()) fail(`carries bytes LI.FI's ${fn.name} doesn't read`);
    const bd = args[0];
    const extra = fn.types.length > (fn.swaps ? 2 : 1) ? args[args.length - 1] : null;
    if (bd.hasSourceSwaps !== fn.swaps) fail('says it has source swaps where its function has none, or the other way round');
    if (!fn.bridges.includes(bd.bridge)) fail(`names the bridge ${bd.bridge}, which LI.FI's ${fn.name} doesn't carry`);
    if (!opts.isUser(bd.receiver)) fail(`bridges to ${bd.receiver}, not your wallet`);
    if (bd.hasDestinationCall) fail('hands what arrives to a contract call instead of your wallet');
    if (bd.integrator !== opts.integrator) fail('names another integrator than RektBull');
    let refund = null;
    if (fn.refund) {
      const v = extra[fn.refund];
      refund = typeof v === 'string' && v.length === 66 ? bytes32Address(v) : lower(v);
      if (!refund || !opts.isUser(refund)) fail(`refunds to ${v}, not your wallet`);
    }
    const native = lower(bd.sendingAssetId) === ZERO;
    const fees = { ours: 0n, lifi: 0n, total: 0n };
    let fromAmount = bd.minAmount;
    if (fn.swaps) {
      const steps = args[1];
      if (steps.length !== 1) fail('makes swaps besides LI.FI\'s fee step');
      const st = steps[0];
      if (lower(st.callTo) !== L.feeForwarder || lower(st.approveTo) !== L.feeForwarder) fail(`makes a swap through ${st.callTo}, not LI.FI's fee step`);
      if (lower(st.sendingAssetId) !== lower(bd.sendingAssetId) || lower(st.receivingAssetId) !== lower(bd.sendingAssetId)) fail('its fee step changes the token');
      if (!st.requiresDeposit) fail('its fee step takes no deposit');
      const fwd = new E.Interface(LIFI_FEES);
      let call;
      try { call = fwd.parseTransaction({ data: st.callData }); } catch { call = null; }
      if (!call || call.name !== (native ? 'forwardNativeFees' : 'forwardERC20Fees')) fail('its fee step isn\'t LI.FI\'s fee forwarding for this token');
      if (lower(st.callData) !== lower(fwd.encodeFunctionData(call.fragment, call.args))) fail('its fee step carries bytes LI.FI\'s FeeForwarder doesn\'t read');
      if (!native && lower(call.args[0]) !== lower(bd.sendingAssetId)) fail('its fee step forwards another token');
      const seen = new Set();
      for (const d of call.args[native ? 0 : 1]) {
        const r = lower(d.recipient);
        if (seen.has(r)) fail('its fee step pays the same wallet twice');
        seen.add(r);
        if (r === lower(opts.feeWallet)) fees.ours += d.amount;
        else if (r === L.lifiFeeWallet) fees.lifi += d.amount;
        else fail(`its fee step pays ${d.recipient}, neither RektBull's fee wallet nor LI.FI's`);
      }
      fees.total = fees.ours + fees.lifi;
      fromAmount = st.fromAmount;
      if (fees.total > fromAmount) fail('its fees are more than what\'s sent');
      if (bd.minAmount < fromAmount - fees.total) fail('bridges less than what\'s left after the fees');
    }
    const oursMax = (fromAmount * BigInt(opts.feeBps) * 102n) / 1000000n + 1n;
    if (fees.ours > oursMax) fail('takes more than RektBull\'s fee');
    if (fees.lifi * 10000n > fromAmount * BigInt(L.maxLifiFeeBps)) fail(`pays LI.FI more than ${L.maxLifiFeeBps / 100}% of what's sent`);
    return { fn, bd, extra, refund, native, fromAmount, fees };
  }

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
    // agents: keys the page made, or was given (given: the account's own RektBull key for automatic trading, which only
    // the API can name: audit GD-6, docs/SIGNING_GUARD.md). A given key's approval is held to RektBull's own terms for
    // it: Aster's IP lock and at most 30 days (audit GD-7).
    // allowance: what the page asked you to let GMX's Router take (audit GD-9), for 10 minutes.
    const registered = { agents: new Set(), given: new Set(), wallets: new Set(), deposits: new Set(), order: null, limits: null, allowance: null };
    // The order the user chose (audit GD-5), from the page's own inputs and the plan it showed: one CoW or Polymarket
    // order is signed against it, then it's gone. A page that registered none gets no order signed.
    // One at a time: a later order replaces an earlier one, so an order you changed your mind about can't be signed.
    // RBGuard.typed checks an order before an approval it needs, and leaves it for its own signature (#259 review).
    const ORDER_MS = 10 * 60 * 1000;
    let peeking = false;
    const takeOrder = venue => {
      const o = registered.order;
      if (!peeking) registered.order = null;
      if (!o || o.venue !== venue || Date.now() - o.at > ORDER_MS) no('the page didn\'t say which order you chose, so it can\'t tell this one is yours');
      return o;
    };
    // The limits the user typed for an automatic-trading grant (audit GD-8): a budget's or GMX's, from the page's own
    // form. The budget, the terms and the approval are each held to them. Kept half an hour, until the next.
    const takeLimits = venue => {
      const l = registered.limits;
      if (!l || l.venue !== venue || Date.now() - l.at > 30 * 60 * 1000) no('the page didn\'t say which limits you chose, so it can\'t tell these are yours');
      return l;
    };
    const num = (l, k) => { const v = Number(l[k]); if (l[k] === null || l[k] === undefined || l[k] === '' || !Number.isFinite(v) || v < 0) no(`the ${k.replace(/_/g, ' ')} you chose can't be read`); return v; };
    const uint = (v, what) => { const s = String(v ?? ''); if (!/^[0-9]{1,78}$/.test(s)) no(`its ${what} can't be read`); return BigInt(s); };
    const micro = (v, what) => { const s = String(v ?? '').trim(); const m = /^([0-9]{1,15})(?:\.([0-9]{0,6})[0-9]*)?$/.exec(s); if (!m) no(`the ${what} you chose can't be read`); return BigInt(m[1]) * 1000000n + BigInt((m[2] || '').padEnd(6, '0') || '0'); };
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
    function approval(ctx, spender, amount, what, token) {
      const s = spenderOf(ctx.chainId, spender);
      // A revoke (0): to a pinned spender, or on the Safety page, whose approval cleanup revokes anyone's. Elsewhere it may be
      // an NFT's approve(to, tokenId), which shares the selector and approves token #0 (audit GD-13).
      if (amount === 0n) {
        if (!s && !(location && String(location.pathname || '').startsWith('/safety'))) no(`${what} names ${short(spender)}, and on an NFT it would let it take one of yours`);
        return;
      }
      if (!s) no(`${what} lets ${short(spender)} take your tokens, and that isn't one of the contracts RektBull's pages use on this chain`);
      if (amount >= UNLIMITED && !s.unlimited) no(`${what} lets ${s.name} take all of a token, and RektBull's pages only ever approve it for an exact amount`);
      // CoW's vault relayer: never more than the order you chose sells (audit GD-5).
      if (s.cow && (registered.order?.venue !== 'cow' || amount > BigInt(registered.order.sellAmount))) no(`${what} lets CoW take more than the order you chose sells`);
      // GMX's Router: an automatic-trading key takes collateral and gas through it, so never more than what you chose
      // (an order's collateral, or the amounts you typed for automatic trading) (audit GD-9).
      if (s.gmx) {
        const al = registered.allowance, t = Object.entries(pins.gmx.tokens).find(([, x]) => x.address === lower(token));
        if (!al || Date.now() - al.at > ORDER_MS || !t || al[t[0]] == null) no(`${what} lets GMX's Router take ${t ? t[0].toUpperCase() : 'a token'} the page didn't say you chose`);
        if (amount > E.parseUnits(Number(al[t[0]]).toFixed(Math.min(t[1].decimals, 12)), t[1].decimals)) no(`${what} lets GMX's Router take more ${t[0].toUpperCase()} than you chose`);
      }
    }
    function generic(ctx, p, target) {
      const a = p.args;
      switch (p.signature) {
        case 'approve(address,uint256)': return approval(ctx, a[0], a[1], 'this approval', target);
        case 'increaseAllowance(address,uint256)': case 'increaseApproval(address,uint256)':
          return approval(ctx, a[0], a[1] === 0n ? 1n : a[1], 'this approval', target);
        case 'setApprovalForAll(address,bool)':
          if (a[1] && !spenderOf(ctx.chainId, a[0])?.operator) no(`this lets ${short(a[0])} move every token of this kind you hold, and RektBull's pages never ask for that`);
          return;
        case 'approve(address,address,uint160,uint48)':
          if (a[2] !== 0n) no('this gives an allowance through Permit2, and RektBull\'s pages never ask your wallet to');
          return;
        case 'lockdown((address,address)[])': return;
        case 'transferFrom(address,address,uint160,address)': case 'transferFrom((address,address,uint160,address)[])':
          return no('this moves tokens through Permit2, and RektBull\'s pages never ask your wallet to');
        case 'permit(address,address,uint256,uint256,uint8,bytes32,bytes32)':
          if (a[2] !== 0n) no('this submits a permit, and RektBull\'s pages never ask your wallet to');
          return;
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
      // LI.FI's Diamond: only a reviewed bridge's function, read as the Diamond reads it (readLifi; audit GD-1, GD-2).
      lifi(ctx, p, data) {
        const L = pins.lifi;
        if (!L || !L.feeWallet) no('the LI.FI call can\'t be checked: RektBull\'s fee wallet for it isn\'t pinned');
        let r;
        try { r = readLifi(E, L, data, { isUser: ctx.isUser, feeWallet: L.feeWallet, feeBps: L.feeBps, integrator: L.integrator }); } catch (e) { no(`the LI.FI call ${e.message}`); }
        if (p.value !== (r.native ? r.fromAmount : 0n)) no(r.native ? 'the LI.FI call sends a different amount of coin than it bridges' : 'the LI.FI call sends coins with a token bridge');
        return true;
      },
      cow: (ctx, p) => p.name === 'invalidateOrder',
      merkl(ctx, p) {
        if (p.name !== 'claim') return false;
        for (const u of p.args[0]) if (!ctx.isUser(u)) no(`this claims Merkl rewards for ${short(u)}, not your wallet`);
        return true;
      },
      // GMX's ExchangeRouter: a cancel, or one multicall of orders, each its execution fee sent to the order vault, then
      // (for an order that takes them) its collateral, then the order (audit GD-3): tokens or ETH left in the vault or
      // the router are taken by anyone's next order, so nothing may be sent that its own order doesn't take.
      gmx(ctx, p) {
        if (p.name === 'cancelOrder') { if (p.value !== 0n) no('the GMX cancel sends coins with it'); return true; }
        if (p.name !== 'multicall') no(`the GMX call is a bare ${p.name}, which RektBull's pages only send inside an order`);
        const calls = p.args[0].map(d => { const r = parse('gmx', d); if (!r || r.name === 'multicall' || r.name === 'cancelOrder') no('the GMX order holds a call RektBull\'s pages don\'t make'); return r; });
        if (!calls.length) no('the GMX multicall holds no order');
        const TAKES_TOKENS = new Set([0, 1, 2, 3, 8]); // MarketSwap, LimitSwap, MarketIncrease, LimitIncrease, StopIncrease
        let fees = 0n;
        for (let i = 0; i < calls.length;) {
          const wnt = calls[i];
          if (wnt.name !== 'sendWnt') no('each GMX order must start with its execution fee sent to GMX\'s order vault');
          if (lower(wnt.args[0]) !== pins.gmx.orderVault) no(`the GMX order sends your ETH to ${short(wnt.args[0])}, not GMX's order vault`);
          let tokens = null;
          if (calls[i + 1] && calls[i + 1].name === 'sendTokens') {
            tokens = calls[i + 1];
            if (lower(tokens.args[1]) !== pins.gmx.orderVault) no(`the GMX order sends your tokens to ${short(tokens.args[1])}, not GMX's order vault`);
          }
          const order = calls[i + (tokens ? 2 : 1)];
          if (!order || order.name !== 'createOrder') no('the GMX multicall sends ETH or tokens that no order of its own takes, where anyone\'s next order could');
          const params = order.args[0];
          const [receiver, cancellationReceiver, callbackContract, uiFeeReceiver, , collateralToken] = params[0];
          const orderType = Number(params[2]);
          if (!ctx.isUser(receiver)) no(`the GMX order pays ${short(receiver)}, not your wallet`);
          if (lower(cancellationReceiver) !== ZERO && !ctx.isUser(cancellationReceiver)) no(`a cancelled GMX order would pay ${short(cancellationReceiver)}, not your wallet`);
          if (lower(callbackContract) !== ZERO) no('the GMX order calls another contract when it executes');
          if (lower(uiFeeReceiver) !== (pins.gmx.uiFeeReceiver || ZERO)) no(`the GMX order's fee goes to ${short(uiFeeReceiver)}, not RektBull's pinned receiver`);
          if (params[1][4] !== wnt.args[1]) no('the GMX order sends more ETH to the order vault than its execution fee, where anyone\'s next order could take it');
          if (tokens) {
            if (!TAKES_TOKENS.has(orderType)) no('the GMX multicall sends tokens ahead of an order that doesn\'t take them, where anyone\'s next order could');
            if (lower(tokens.args[0]) !== lower(collateralToken)) no('the GMX multicall sends one token ahead of an order whose collateral is another, where anyone\'s next order could take it');
          }
          fees += wnt.args[1];
          i += tokens ? 3 : 2;
        }
        if (p.value !== fees) no('the GMX multicall sends more ETH than its orders\' execution fees, where anyone could take the rest');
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
        const L = takeLimits('gmx'); // what you typed (audit GD-8): no longer, no more orders, no more ETH
        if (sent > ether(num(L, 'float_eth'))) no('the GMX approval sends the key more ETH than you chose');
        for (const q of inner) {
          if (q.name === 'setSubaccountExpiresAt' && !(Number(q.args[2]) <= Date.now() / 1000 + Math.round(num(L, 'days')) * 86400 + 3600)) no('the GMX approval lasts longer than you chose');
          if (q.name === 'setMaxAllowedSubaccountActionCount' && q.args[2] > BigInt(Math.round(num(L, 'max_orders')))) no('the GMX approval allows more orders than you chose');
          if (q.name === 'setSubaccountAutoTopUpAmount' && q.args[1] > ether(num(L, 'top_up_eth'))) no('the GMX approval tops the key up by more than you chose');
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
        if (p.name === 'openBudget') {
          if (!pins.budgets.executor || lower(p.args[0][0]) !== pins.budgets.executor) no(`the budget names ${short(p.args[0][0])} as its executor, not RektBull's pinned key`);
          budgetLimits(takeLimits('meme_budget'), p.args[0], (pins.budgets.quotes[String(ctx.chainId)] || {}).meme);
        }
        return true;
      },
      dex_budgets(ctx, p) {
        if (p.name === 'openBudget') {
          if (!pins.budgets.executor || lower(p.args[0][0]) !== pins.budgets.executor) no(`the budget names ${short(p.args[0][0])} as its executor, not RektBull's pinned key`);
          if (!pins.budgets.checker || lower(p.args[0][1]) !== pins.budgets.checker) no(`the budget names ${short(p.args[0][1])} as its checker, not RektBull's pinned checks key`);
          budgetLimits(takeLimits('dex_budget'), p.args[0], (pins.budgets.quotes[String(ctx.chainId)] || {}).dex);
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
        if (KINDS[pinned.kind](ctx, { name: null, args: [], value }, data) !== false) return;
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
    const ether = v => E.parseEther(Number(v).toFixed(6));

    /**
     * A budget's limits against the ones you typed (audit GD-8): its quote asset the one you picked, each amount no more
     * than yours (in the quote asset's own units, converted as the server converts them), no more buys a day, a day at
     * least a day long, no longer, a loss floor no lower; a DEX budget's pools no shallower and its price impact no more.
     * quotes: { address: { symbol, decimals } } for this chain and contract; null on Solana (SOL, in lamports).
     */
    function budgetLimits(L, b, quotes) {
      let units;
      if (quotes) {
        const q = quotes[lower(b.quote)];
        if (!q || q.symbol !== String(L.quote || '').toUpperCase()) no(`the budget is in ${short(b.quote)}, not the ${L.quote} you picked`);
        units = v => E.parseUnits(Number(v).toFixed(Math.min(q.decimals, 12)), q.decimals);
      } else units = v => BigInt(Math.round(Number(v) * 1e9));
      const over = (got, key, what) => { if (BigInt(got) > units(num(L, key))) no(`the budget allows more ${what} than you chose`); };
      over(b.perTradeMax, 'buy', 'a buy');
      over(b.periodMax, 'day', 'a day');
      over(b.totalMax, 'total', 'in all');
      over(b.maxMcap ?? b.maxMcapLamports, 'ceiling', 'of a market cap');
      if (Number(b.maxBuys) > Math.round(num(L, 'buys_per_day'))) no('the budget allows more buys a day than you chose');
      if (Number(b.periodSecs) < 86400) no('the budget\'s day is shorter than a day');
      if (!(Number(b.validUntil) <= Date.now() / 1000 + Math.round(num(L, 'days')) * 86400 + 3600)) no('the budget lasts longer than you chose');
      if (Number(b.maxLossBps) > Math.round(num(L, 'max_loss_pct') * 100)) no('the budget\'s exits may sell at a bigger loss than you chose');
      if (L.min_pool != null && b.minLiquidity !== undefined && BigInt(b.minLiquidity) < units(num(L, 'min_pool'))) no('the budget buys in shallower pools than you chose');
      if (L.max_impact_pct != null && b.maxImpactBps !== undefined && Number(b.maxImpactBps) > Math.round(num(L, 'max_impact_pct') * 100)) no('the budget accepts more price impact than you chose');
    }
    const ROOT_AUTHORITY = '0x' + 'f'.repeat(64); // MetaMask's: a delegation straight from the wallet

    /**
     * A CoW order's terms (audit GD-5): the kind of order RektBull builds (a sell, filled whole or not at all, from and to
     * your wallet's own balances, no fee in the order), open no longer than RektBull's orders are, its tokens the coin
     * you typed and the base you picked, its amounts the plan the page showed you, and its appData RektBull's (its app
     * code, a market order, and only RektBull's partner fee, at most its rate, to its fee wallet: no hooks).
     */
    function cowTerms(m, chainId) {
      const C = pins.typed.cow;
      const want = takeOrder('cow');
      const now = Math.floor(Date.now() / 1000);
      if (m.kind !== 'sell' || m.partiallyFillable !== false || m.sellTokenBalance !== 'erc20' || m.buyTokenBalance !== 'erc20' || uint(m.feeAmount, 'fee') !== 0n) no('the CoW order isn\'t the kind RektBull\'s pages make (a sale, filled whole, from your own balance)');
      const validTo = Number(m.validTo);
      if (!Number.isSafeInteger(validTo) || validTo <= now || validTo > now + C.maxValidSeconds) no(`the CoW order stays open until ${Number.isSafeInteger(validTo) ? new Date(validTo * 1000).toISOString() : 'a time it can\'t read'}, longer than RektBull's orders do`);
      const base = C.bases[String(chainId)]?.[String(want.base || '').toUpperCase()];
      if (Number(want.chainId) !== chainId || !base) no('the CoW order is on another chain, or for another base, than the one you picked');
      const [sell, buy] = want.side === 'buy' ? [base, lower(want.token)] : want.side === 'sell' ? [lower(want.token), base] : [null, null];
      if (!sell || fieldAddr(m, 'sellToken') !== sell || fieldAddr(m, 'buyToken') !== buy) no('the CoW order trades other tokens than the coin and base you picked');
      if (uint(m.sellAmount, 'amount') !== BigInt(want.sellAmount)) no('the CoW order sells another amount than the plan you were shown');
      const least = uint(m.buyAmount, 'amount');
      if (least === 0n || least < BigInt(want.minBuy)) no('the CoW order accepts less back than the plan you were shown');
      let doc;
      try { doc = JSON.parse(want.appData); } catch { no('the CoW order\'s appData can\'t be read'); }
      if (E.keccak256(E.toUtf8Bytes(want.appData)) !== lower(String(m.appData))) no('the CoW order\'s appData isn\'t the one the page read');
      const md = doc?.metadata || {};
      if (doc?.appCode !== C.appCode || md.orderClass?.orderClass !== 'market' || Object.keys(md).some(k => !['orderClass', 'quote', 'partnerFee'].includes(k))) no('the CoW order\'s appData asks for something RektBull\'s orders never do (hooks, another app)');
      if (md.partnerFee) {
        const f = md.partnerFee;
        if (Array.isArray(f) || Object.keys(f).some(k => !['volumeBps', 'recipient'].includes(k)) || !C.feeWallet || lower(f.recipient) !== C.feeWallet || !(Number.isInteger(f.volumeBps) && f.volumeBps >= 0 && f.volumeBps <= C.maxFeeBps)) no('the CoW order carries another fee than RektBull\'s');
      }
    }

    /**
     * A Polymarket order's terms (audit GD-5): the outcome and side you chose, no more than you chose to spend or sell,
     * and a price no worse than the one you set or were shown (amounts in millionths: pUSD and shares alike).
     */
    function polymarketTerms(o) {
      const want = takeOrder('polymarket');
      if (String(o.tokenId) !== String(want.tokenId)) no('the Polymarket order is for another outcome than the one you chose');
      const side = Number(o.side);
      if (side !== (want.side === 'BUY' ? 0 : want.side === 'SELL' ? 1 : -1)) no(`the Polymarket order ${side === 0 ? 'buys' : 'sells'}, and you chose to ${want.side === 'BUY' ? 'buy' : 'sell'}`);
      const maker = uint(o.makerAmount, 'amount'), taker = uint(o.takerAmount, 'amount');
      const price = micro(want.price, 'price');
      if (maker === 0n || taker === 0n || price === 0n || price >= 1000000n) no('the Polymarket order\'s amounts can\'t be right');
      if (side === 0) {
        if (want.usd != null && maker > micro(want.usd, 'amount')) no('the Polymarket order spends more than you chose');
        if (want.shares != null && taker > micro(want.shares, 'number of shares')) no('the Polymarket order buys more shares than you chose');
        if (maker * 1000000n >= (price + 100n) * taker) no('the Polymarket order pays more a share than the price you were shown'); // its rounding: under a hundredth of a cent (src/polymarket/orders.js)
      } else {
        if (want.shares == null || maker > micro(want.shares, 'number of shares')) no('the Polymarket order sells more shares than you chose');
        if (taker * 1000000n < maker * price - 1000000n) no('the Polymarket order sells for less a share than the price you were shown');
      }
    }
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
        cowTerms(m, chainId);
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
        // With no builder code pinned, an order names none (audit GD-11).
        if (b !== ZERO32 && !T.polymarket.builders.includes(b)) no('the Polymarket order names another builder than RektBull\'s');
        polymarketTerms(o);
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
          // RektBull's automatic key (its name is RektBull's; the key is the API's word): never without an end, and no
          // more than 30 days (audit GD-7). Hyperliquid reads the end from the name; with none, the key never expires.
          if (auto) {
            const until = /^\S+ valid_until (\d{1,16})$/.exec(String(m.agentName));
            if (!until || !(Number(until[1]) > Date.now() && Number(until[1]) <= Date.now() + T.hl.maxAutoDays * 86400000 + 3600000)) no(`this lets ${short(agent)} trade your Hyperliquid account with no end, or for more than ${T.hl.maxAutoDays} days`);
          }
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
          // The account's own RektBull key (the API's word): only from RektBull's own outbound address, pinned, and for
          // at most 30 days; a key this page made has no IP lock (the browser's address changes) (audit GD-7).
          const ip = String(m.IpWhitelist ?? '');
          if (registered.given.has(agent)) {
            if (!T.aster.ipWhitelist || ip !== T.aster.ipWhitelist) no(`this lets ${short(agent)} trade your Aster account from ${ip || 'anywhere'}, not only from RektBull's own address`);
            if (!(Number(m.Expired) > Date.now() && Number(m.Expired) <= Date.now() + T.aster.maxAutoDays * 86400000 + 3600000)) no(`this lets ${short(agent)} trade your Aster account for more than ${T.aster.maxAutoDays} days`);
          } else if (ip !== '') no(`this locks the key this page made to ${ip}, which RektBull's pages never do`);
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
        // The terms you typed (audit GD-8), not the API's: no more a trade or a day, no higher leverage, only your
        // markets, thin markets only if you chose them, and no longer than you chose.
        const L = takeLimits('gmx');
        if (Number(m.maxTradeUsd) > num(L, 'max_trade_usd') || Number(m.maxDayUsd) > num(L, 'max_day_usd') || Number(m.maxLeverage) > num(L, 'max_leverage')) no('the GMX terms allow more than you chose');
        if (m.thinMarkets === true && L.thin_markets !== true) no('the GMX terms allow thin markets, and you didn\'t choose them');
        const mine = Array.isArray(L.markets) ? new Set(L.markets.map(lower)) : null;
        const theirs = String(m.markets || '').split(',').filter(Boolean).map(lower);
        if (mine && (!theirs.length || theirs.some(x => !mine.has(x)))) no('the GMX terms allow other markets than the ones you chose');
        if (!(Number(m.validUntil) <= Date.now() + Math.round(num(L, 'days')) * 86400000 + 3600000)) no('the GMX terms last longer than you chose');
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
        if (lower(String(m.authority || '')) !== ROOT_AUTHORITY) no('the delegation passes on someone else\'s, and RektBull\'s pages only ask for a direct one');
        // Exactly RektBull's five caveats, as src/trade/permissions.js checkDelegation reads them (audit GD-8): only
        // RektBull's session key, only the Trade Router's swap, ending within 30 days, and the NonceEnforcer that
        // "Stop all automatic trading" moves on. No caveat carries arguments.
        const cav = Array.isArray(m.caveats) ? m.caveats.map(c => ({ enforcer: lower(c.enforcer), terms: lower(c.terms), args: lower(c.args || '0x') })) : [];
        const one = (enforcer, what) => { const f = cav.filter(c => c.enforcer === enforcer); if (f.length !== 1 || f[0].args !== '0x') no(`the delegation doesn't carry RektBull's ${what} limit, once`); return f[0].terms; };
        if (cav.length !== 5) no('the delegation doesn\'t carry exactly RektBull\'s five limits');
        if (one(dl.redeemer, 'session key') !== T.sessionKey) no('the delegation doesn\'t limit who may use it to RektBull\'s session key');
        if (one(dl.targets, 'Trade Router') !== lower(dl.router)) no('the delegation doesn\'t limit it to RektBull\'s Trade Router');
        if (one(dl.methods, 'swap') !== lower(dl.swap)) no('the delegation lets more than the Trade Router\'s swap be called');
        const time = one(dl.timestamp, 'end date');
        const before = /^0x[0-9a-f]{64}$/.test(time) ? Number(BigInt('0x' + time.slice(34))) : 0;
        const now = Date.now() / 1000;
        if (!(before > now && before <= now + dl.maxDays * 86400 + 3600)) no(`the delegation doesn't end within ${dl.maxDays} days`);
        if (!/^0x[0-9a-f]{64}$/.test(one(dl.nonce, 'stop'))) no('the delegation can\'t be ended by "Stop all automatic trading"');
        return;
      }
      // Permits (EIP-2612, Permit2): RektBull's pages never sign one. A signed permit needs no transaction of yours,
      // so anyone holding it could use it, for any amount and as long as it says (audit GD-9).
      if (['Permit', 'PermitSingle', 'PermitBatch', 'PermitTransferFrom', 'PermitBatchTransferFrom', 'PermitWitnessTransferFrom', 'PermitBatchWitnessTransferFrom'].includes(type)) {
        return no(`this permit lets ${short(m.spender)} take your tokens without a transaction of yours, and RektBull's pages never ask for one`);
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
    /** The network fee the page set (from the API): at most the chain's pinned cap, gas limit × most fee per gas (audit GD-12). */
    function gasCap(chainId, tx) {
      const n = (v, what) => { try { if (v === undefined || v === null) return null; const x = BigInt(v); if (x < 0n) throw new Error(); return x; } catch { return no(`its ${what} can't be read`); } };
      const gas = n(tx.gas, 'gas limit'), maxFee = n(tx.maxFeePerGas ?? tx.gasPrice, 'fee per gas'), tip = n(tx.maxPriorityFeePerGas, 'priority fee');
      if (gas !== null && gas > 10_000_000n) no(`it allows ${gas} gas, more than any of RektBull's transactions uses`);
      if (tip !== null && (maxFee === null || tip > maxFee)) no('its priority fee is more than its most fee per gas');
      const cap = BigInt(chainPins(chainId).gasCapWei || 0);
      if (maxFee !== null && (gas ?? 1_000_000n) * maxFee > cap) no(`it may pay up to ${E.formatEther((gas ?? 1_000_000n) * maxFee)} in network fees, more than RektBull's cap of ${E.formatEther(cap)} on this chain`);
    }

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
        gasCap(chainId, tx);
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
        // The admin page: Relay's claim of RektBull's app fees, signed by the fee wallet itself (public/admin.js): only a
        // 32-byte hash, never a message (another site's sign-in, say) (audit GD-15). Which claim it is, is the API's word.
        if (location && String(location.pathname || '').startsWith('/admin') && pins.feeWallets.swap && lower(signer) === pins.feeWallets.swap) {
          if (!/^0x[0-9a-fA-F]{64}$/.test(String(msg))) no('the fee wallet signs only Relay\'s claim (a 32-byte hash) on this page');
          return;
        }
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
      let swapped = false, swap = null, fee = 0n;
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
          if (kind === 2) {
            const to = acc(1);
            if (!to || !solDest.has(to)) no(`it sends your SOL to ${short(to || 'an account in a lookup table')}, which is neither your wallet nor one of RektBull's fee wallets`);
            if (S.feeWallet && to === S.feeWallet) fee += le(d, 4, 8); // the Trade desk's fee: held to its rate below (audit GD-10)
            continue;
          }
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
            // Its limits (src/trade/solanaOrderProgram.js placeBudget's layout) against the ones you typed (audit GD-8).
            if (d.length < 139) no('the budget can\'t be read');
            const i64 = at => { const v = le(d, at, 8); return v >= (1n << 63n) ? v - (1n << 64n) : v; };
            budgetLimits(takeLimits('solana_budget'), {
              perTradeMax: le(d, 48, 8), periodMax: le(d, 56, 8), periodSecs: i64(64), maxBuys: d[72], totalMax: le(d, 73, 8),
              maxMcapLamports: le(d, 81, 8), validUntil: i64(89), maxLossBps: le(d, 97, 2), ...(checker !== SYSTEM ? { minLiquidity: le(d, 131, 8) } : {}),
            }, null);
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
        if (program === S.venues?.jupiter) {
          // Jupiter (audit GD-4): one swap, route_v2 or shared_accounts_route_v2 only, by your wallet, its output to your own
          // token account for that coin, no fee taken inside it, read as src/trade/solana.js checkInstructions reads it.
          if (swapped) no('the Solana transaction makes a second Jupiter swap');
          swapped = true;
          const head = Array.from(d.slice(0, 8)).join(',');
          let o, who, dest, srcMint, dstMint, dstProgram, extra = null;
          if (head === disc('route_v2')) { o = 8; [who, dest, srcMint, dstMint, dstProgram, extra] = [acc(0), acc(2), acc(3), acc(4), acc(6), acc(7)]; }
          else if (head === disc('shared_accounts_route_v2')) { o = 9; [who, dest, srcMint, dstMint, dstProgram] = [acc(1), acc(5), acc(6), acc(7), acc(9)]; }
          else no('it makes a kind of Jupiter swap RektBull\'s pages don\'t send');
          if (d.length < o + 22) no('its Jupiter swap can\'t be read');
          if (who !== user) no('its Jupiter swap is made for another wallet');
          if (!dest || !dstMint || !dstProgram) no('its Jupiter swap pays out to an account in a lookup table, which RektBull\'s pages never do');
          if (![TOKEN, TOKEN22].includes(dstProgram) || dest !== ataOf(user, dstProgram, dstMint)) no(`its Jupiter swap pays out to ${short(dest)}, which isn't your own token account for that coin`);
          if (ix.accounts.length > 7 && o === 8 && extra !== S.venues.jupiter && extra !== dest) no(`its Jupiter swap sends what it buys to ${short(extra || 'an account in a lookup table')}, not your own token account`);
          const quoted = le(d, o + 8, 8), slip = Number(le(d, o + 16, 2));
          if (le(d, o + 18, 2) !== 0n || le(d, o + 20, 2) !== 0n) no('its Jupiter swap takes a fee inside the swap');
          if (quoted === 0n || slip >= 10000) no('its Jupiter swap accepts getting nothing back');
          swap = { inAmount: le(d, o, 8), quoted, srcMint, dstMint };
          continue;
        }
        if (program === S.venues?.pumpFun || program === S.venues?.pumpAmm) {
          // pump.fun and PumpSwap: only their volume account for your order address, paid by you (src/trade/sniper.js
          // budgets; audit GD-4). Trades on them go through RektBull's order program, never straight from your wallet.
          if (Array.from(d.slice(0, 8)).join(',') !== disc('init_user_volume_accumulator')) no(`it trades on ${S.programs[program]} straight from your wallet, which RektBull's pages never do`);
          if (acc(0) !== user || !S.orderProgram || acc(1) !== findPda([utf8bytes('transit'), b58decode(user)], S.orderProgram)) no(`it opens a ${S.programs[program]} account for another wallet than your order address`);
          continue;
        }
        // Memo, and Relay's Depository: its deposit pays out by Relay's own order, which the page can't read (docs/SIGNING_GUARD.md).
      }
      // The Trade desk's fee in SOL (src/trade/solana.js): on a buy, its rate of what you spend (the swap gets the rest);
      // on a sale, its rate of the SOL the swap returns. Never without a swap, never more (audit GD-10).
      if (fee > 0n) {
        const bps = BigInt(S.maxFeeBps || 0);
        const most = !swap ? 0n : swap.srcMint === WSOL ? swap.inAmount * bps / (10000n - bps) + 1n : swap.dstMint === WSOL ? swap.quoted * bps / 10000n + 1n : 0n;
        if (fee > most) no(`it pays RektBull's fee wallet ${Number(fee) / 1e9} SOL, more than RektBull's ${Number(bps) / 100}% fee on this trade`);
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
      else if (kind === 'given' && isAddr(value)) { registered.agents.add(lower(value)); registered.given.add(lower(value)); }
      else if (kind === 'wallet' && isAddr(value)) registered.wallets.add(lower(value));
      else if (kind === 'limits') registered.limits = value && ['meme_budget', 'dex_budget', 'solana_budget', 'gmx'].includes(value.venue) ? { ...value, at: Date.now() } : null;
      else if (kind === 'allowance') registered.allowance = value && value.venue === 'gmx' ? { ...value, at: Date.now() } : null;
      else if (kind === 'order') registered.order = value && ['cow', 'polymarket'].includes(value.venue) ? { ...value, at: Date.now() } : null; // null: none any more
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

    /**
     * Checks typed data the page will ask the wallet to sign later, without asking it: so a page can find out before an
     * approval the order needs that the order itself would be refused (#259 review). The order stays registered.
     */
    async function typed(td, c = {}) {
      ready();
      await eth();
      const ctx = ctxOf({ ...c, chainId: Number(c.chainId) });
      peeking = true;
      try { checkTyped(ctx, td); } finally { peeking = false; }
    }

    return { evm, solana, solanaMessage, typed, expect, expectDeposit, ready: () => eth(), SIGNING, GuardRefused };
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

  if (typeof module === 'object' && module.exports) module.exports = { createGuard, GuardRefused, readLifi, b58encode, b58decode, onCurve };
  else root.RBGuard = createGuard({ pins: root.RB_PINS, location: root.location, loadEthers: loadEthersFromVendor });
})(typeof self !== 'undefined' ? self : this);
