/**
 * Cross-chain swaps (docs/CROSSCHAIN.md): Relay first, LI.FI when Relay can't quote or delivers more than
 * CROSSCHAIN_LIFI_MARGIN_BPS less. RektBull's fee, CROSSCHAIN_FEE_BPS (0.5%), is added on top of theirs:
 *   Relay  an app fee in the quote (fees.app), built up as a balance at Relay that the fee wallet claims.
 *   LI.FI  an integrator fee taken from what's sent and paid onchain at execution (FeeForwarder), to the
 *          fee wallet set on LI.FI's portal; LI.FI may keep a share of it, shown per quote (feeSplit).
 *
 * The user's wallet signs and sends everything; RektBull signs nothing. A quote is used only when:
 *   - it shows RektBull's fee, at the rate asked (a quote without it is refused, not sent without it);
 *   - every transaction goes to the provider's own contracts, pinned here (checked onchain on all six EVM
 *     chains, 30 November 2026), and an approval only to them, only for this swap's amount;
 *   - what arrives goes to the user's own wallet on the destination chain (their EVM wallet, or the Solana
 *     wallet linked to their account), and a refund only to their own wallets;
 *   - on LI.FI, every bridge in the route is one RektBull reviewed (LIFI_BRIDGES);
 *   - the transactions run in a simulation (eth_simulateV1, or simulateTransaction on Solana) without failing.
 */
const crypto = require('crypto');
const { ethers } = require('ethers');
const k = require('@solana/kit');
const db = require('../config/db');
const env = require('../config/env');
const logger = require('../config/logger');
const rpc = require('../providers/rpc');
const relay = require('../providers/relay');
const lifi = require('../providers/lifi');
const { isSolanaAddress } = require('../lib/base58');
const { TradeBlocked } = require('./zeroex');

const EVM_NATIVE = '0x0000000000000000000000000000000000000000';
const SOL_NATIVE = '11111111111111111111111111111111';

const CHAINS = {
  ethereum: { label: 'Ethereum', evm: true, relayId: 1, lifiId: 1, native: 'ETH', tokens: { USDC: ['0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', 6], USDT: ['0xdac17f958d2ee523a2206206994597c13d831ec7', 6] }, tx: h => `https://etherscan.io/tx/${h}` },
  base: { label: 'Base', evm: true, relayId: 8453, lifiId: 8453, native: 'ETH', tokens: { USDC: ['0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', 6], USDT: ['0xfde4c96c8593536e31f229ea8f37b2ada2699bb2', 6] }, tx: h => `https://basescan.org/tx/${h}` },
  arbitrum: { label: 'Arbitrum', evm: true, relayId: 42161, lifiId: 42161, native: 'ETH', tokens: { USDC: ['0xaf88d065e77c8cc2239327c5edb3a432268e5831', 6], USDT: ['0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9', 6] }, tx: h => `https://arbiscan.io/tx/${h}` },
  optimism: { label: 'Optimism', evm: true, relayId: 10, lifiId: 10, native: 'ETH', tokens: { USDC: ['0x0b2c639c533813f4aa9d7837caf62653d097ff85', 6], USDT: ['0x94b008aa00579c1307b0ef2c499ad98a8ce58e58', 6] }, tx: h => `https://optimistic.etherscan.io/tx/${h}` },
  polygon: { label: 'Polygon', evm: true, relayId: 137, lifiId: 137, native: 'POL', tokens: { USDC: ['0x3c499c542cef5e3811e1192ce70d8cc03d5c3359', 6], USDT: ['0xc2132d05d31c914a87c6611c10748aeb04b58e8f', 6] }, tx: h => `https://polygonscan.com/tx/${h}` },
  bsc: { label: 'BNB Chain', evm: true, relayId: 56, lifiId: 56, native: 'BNB', tokens: { USDC: ['0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d', 18], USDT: ['0x55d398326f99059ff775485246999027b3197955', 18] }, tx: h => `https://bscscan.com/tx/${h}` },
  solana: { label: 'Solana', evm: false, relayId: 792703809, lifiId: 1151111081099710, native: 'SOL', tokens: { USDC: ['EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', 6], USDT: ['Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', 6] }, tx: h => `https://solscan.io/tx/${h}` },
};

// Relay's Depository (GET /chains, 30 November 2026; the same address, and code, on all six EVM chains): the only
// Relay contract a quote may send to or ask an approval for (audit TD-3). Relay's routers and approval proxies run
// arbitrary multicalls whose destination can't be read from the calldata, so a quote that goes through them is refused
// (LI.FI is tried instead).
const RELAY_SOLANA_DEPOSITORY = '99vQwtBwYtrqqD9YSXbdum3KBdxPAVxYTaQ3cfnJSrN2';
const RELAY_DEPOSITORY = '0x4cd00e387622c35bddb9b4c962c136462338bc31';
// The only Depository calls a quote may carry, and their layouts: on EVM, depositNative and depositErc20 (Relay's
// Depository, verified source); on Solana, the Anchor instructions deposit_native and deposit_token (sha256("global:…")
// first 8 bytes), each then the amount (u64) and the order's id (32 bytes), as Relay's saved quotes show.
const RELAY_DEPOSIT = new ethers.Interface(['function depositNative(address depositor, bytes32 id) payable', 'function depositErc20(address depositor, address token, uint256 amount, bytes32 id)']);
const SOL_DEPOSIT_NATIVE = '0d9e0ddf5fd51c06';
const SOL_DEPOSIT_TOKEN = '0b9c60da27a3b413';
const COMPUTE_BUDGET = 'ComputeBudget111111111111111111111111111111';
const LOOKUP_TABLE_PROGRAM = 'AddressLookupTab1e1111111111111111111111111';
// The LI.FI calls a quote may make, and the one reader both the server and the signing guard use (audit GD-1, GD-2).
const lifiFacets = require('./lifiFacets');
const { readLifi } = require('../../public/guard');
const lifiPins = () => ({ functions: lifiFacets.functions(ethers, env.lifiBridges), feeForwarder: lifiFacets.FEE_FORWARDER, lifiFeeWallet: lifiFacets.LIFI_FEE_WALLET, maxLifiFeeBps: lifiFacets.LIFI_MAX_FEE_BPS });
// LI.FI's Diamond: the same address on all six EVM chains (its code checked onchain, 30 November 2026).
const LIFI_DIAMOND = '0x1231deb6f5749ef6ce6943a275a1d3e7486f4eae';

const QUOTE_TTL_MS = 10 * 60 * 1000; // a quote not sent within 10 minutes is expired: quote again
const ERC20 = new ethers.Interface([
  'function approve(address spender, uint256 amount) returns (bool)',
  'function allowance(address owner, address spender) view returns (uint256)',
  'function decimals() view returns (uint8)',
]);

const refuse = msg => new TradeBlocked(msg);
const lower = a => String(a || '').toLowerCase();
const same = (chain, a, b) => (CHAINS[chain].evm ? lower(a) === lower(b) : String(a) === String(b));
const isEvmAddress = a => /^0x[0-9a-fA-F]{40}$/.test(String(a || ''));
const nativeOf = chain => (CHAINS[chain].evm ? EVM_NATIVE : SOL_NATIVE);
const num = v => (v === undefined || v === null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));

/* ── What the user asked for ──────────────────────────────────────────── */

/** A token on a chain, by symbol (the native coin, USDC, USDT) or address: { address, symbol, decimals|null, native }. */
function tokenOf(chain, t) {
  const c = CHAINS[chain];
  const s = String(t || '').trim();
  if (!s || s.toUpperCase() === c.native) return { address: nativeOf(chain), symbol: c.native, decimals: c.evm ? 18 : 9, native: true };
  const known = c.tokens[s.toUpperCase()];
  if (known) return { address: known[0], symbol: s.toUpperCase(), decimals: known[1], native: false };
  if (c.evm ? isEvmAddress(s) : isSolanaAddress(s)) {
    const hit = Object.entries(c.tokens).find(([, [a]]) => same(chain, a, s));
    return hit ? { address: hit[1][0], symbol: hit[0], decimals: hit[1][1], native: false } : { address: c.evm ? lower(s) : s, symbol: null, decimals: null, native: false };
  }
  throw Object.assign(new Error(`${s} isn't a token on ${c.label}: give the native coin, USDC, USDT or the token's address`), { status: 400 });
}

/** The token's decimals, read from the chain when it isn't one RektBull lists. */
async function decimalsOf(chain, token) {
  if (token.decimals !== null) return token.decimals;
  if (CHAINS[chain].evm) {
    const r = await rpc.evmRpc(chain, 'eth_call', [{ to: token.address, data: ERC20.encodeFunctionData('decimals') }, 'latest']);
    return Number(ERC20.decodeFunctionResult('decimals', r)[0]);
  }
  const r = await rpc.solanaRpc('getMultipleAccounts', [[token.address], { encoding: 'base64' }]);
  const data = r?.value?.[0]?.data?.[0];
  if (!data) throw refuse('That isn\'t a token mint on Solana.');
  return Buffer.from(data, 'base64')[44];
}

/** The user's own wallet on a chain: their EVM wallet, or the Solana wallet linked to their account. Never from the request. */
function walletOn(account, chain) {
  const w = CHAINS[chain].evm ? account.wallet : account.solana_wallet;
  if (!w) {
    throw Object.assign(new Error(CHAINS[chain].evm
      ? `Link an EVM wallet to your account to swap on ${CHAINS[chain].label}: what arrives can only go to your own wallet.`
      : 'Link a Solana wallet to your account to swap to or from Solana: what arrives can only go to your own wallet.'), { status: 400, code: 'wallet_required' });
  }
  return CHAINS[chain].evm ? lower(w) : w;
}

async function inputOf(account, input) {
  const fromChain = String(input.from_chain || '');
  const toChain = String(input.to_chain || '');
  if (!CHAINS[fromChain] || !CHAINS[toChain]) throw Object.assign(new Error(`from_chain and to_chain must be one of: ${Object.keys(CHAINS).join(', ')}`), { status: 400 });
  if (fromChain === toChain) throw Object.assign(new Error('Both sides are on the same chain: use a swap on the Trade card for that.'), { status: 400 });
  const from = tokenOf(fromChain, input.from_token);
  const to = tokenOf(toChain, input.to_token);
  const human = String(input.amount ?? '').trim();
  if (!/^\d+(\.\d+)?$/.test(human) || Number(human) <= 0) throw Object.assign(new Error('amount must be a positive number of the token you send'), { status: 400 });
  const sender = walletOn(account, fromChain);
  const recipient = walletOn(account, toChain);
  if (!env.swapFeeWalletEvm || !isEvmAddress(env.swapFeeWalletEvm)) throw refuse('Cross-chain swaps need RektBull\'s fee wallet: set SWAP_FEE_WALLET_EVM.');
  from.decimals = await decimalsOf(fromChain, from);
  let amount;
  try { amount = ethers.parseUnits(human, from.decimals); } catch { throw Object.assign(new Error(`amount has more decimals than the token (${from.decimals})`), { status: 400 }); }
  if (amount <= 0n) throw Object.assign(new Error('amount is too small'), { status: 400 });
  return { fromChain, toChain, from, to, amount, sender, recipient, feeBps: env.crosschainFeeBps, feeWallet: env.swapFeeWalletEvm };
}

/* ── Relay ────────────────────────────────────────────────────────────── */

const relayUsd = f => num(f?.amountUsd ?? f?.usd);
/** Relay's steps as { id, kind, data } items: v3 may put the data on the step itself, v1 under items[]. */
const relayItems = q => (q.steps || []).flatMap(s => (Array.isArray(s.items) ? s.items.map(i => ({ id: s.id, kind: s.kind, data: i.data })) : [{ id: s.id, kind: s.kind, data: s.data }]));

function relayBody(x) {
  return {
    user: x.sender, recipient: x.recipient, refundTo: x.sender,
    originChainId: CHAINS[x.fromChain].relayId, destinationChainId: CHAINS[x.toChain].relayId,
    originCurrency: x.from.address, destinationCurrency: x.to.address,
    amount: x.amount.toString(), tradeType: 'EXACT_INPUT',
    appFees: [{ recipient: x.feeWallet, fee: String(x.feeBps) }],
  };
}

/** Checks a Relay quote against every rule above. Returns the plan, or throws TradeBlocked saying which rule it broke. */
function checkRelay(q, x) {
  const d = q.details || {};
  const checks = [];
  if (!same(x.fromChain, d.sender, x.sender)) throw refuse(`Relay's quote is from ${d.sender}, not your wallet: not using it.`);
  if (!same(x.toChain, d.recipient, x.recipient)) throw refuse(`Relay's quote sends to ${d.recipient}, not your own wallet: not using it.`);
  const order = q.protocol?.v2?.orderData;
  for (const p of order?.output?.payments || []) if (!same(x.toChain, p.recipient, x.recipient)) throw refuse(`Relay's order pays ${p.recipient}, not your own wallet: not using it.`);
  const mine = a => [x.sender, x.recipient].some(w => (isEvmAddress(a) ? lower(w) === lower(a) : w === a));
  for (const r of (order?.inputs || []).flatMap(i => i.refunds || [])) {
    if (!mine(r.recipient)) throw refuse(`Relay's order refunds to ${r.recipient}, not your own wallet: not using it.`);
  }
  checks.push({ check: 'recipient', ok: true, detail: `what arrives goes to your own wallet, ${x.recipient}${order ? ', and so do refunds' : ''}`, source: 'Relay quote (details.recipient' + (order ? ', the order\'s payments and refunds)' : ')') });
  if (String(d.currencyIn?.amount ?? x.amount) !== x.amount.toString()) throw refuse('Relay\'s quote spends a different amount than you asked: not using it.');

  // RektBull's fee: shown, at the rate asked.
  const app = q.fees?.app;
  const feeAmount = BigInt(String(app?.amount || '0').replace(/\D/g, '') || '0');
  const feeUsd = relayUsd(app);
  const inUsd = relayUsd(d.currencyIn);
  const feeCurrency = app?.currency || q.fees?.currency || {};
  if (feeAmount <= 0n || feeUsd === 0) throw refuse('Relay\'s quote doesn\'t show RektBull\'s fee (Relay collects none on swaps worth under about $5, or on plain transfers), so it isn\'t used.');
  let rateOk;
  if (feeUsd !== null && inUsd) rateOk = feeUsd >= inUsd * x.feeBps / 10000 * 0.8 && feeUsd <= inUsd * x.feeBps / 10000 * 1.25;
  else if (same(x.fromChain, feeCurrency.address, x.from.address)) rateOk = feeAmount * 10000n <= x.amount * BigInt(x.feeBps) * 102n / 100n && feeAmount * 10000n >= x.amount * BigInt(x.feeBps) * 98n / 100n;
  else throw refuse('Relay\'s quote doesn\'t say what its fee is worth, so RektBull\'s fee can\'t be confirmed: not using it.');
  if (!rateOk) throw refuse(`Relay's quote shows a fee of ${app.amountFormatted || feeAmount} ${feeCurrency.symbol || ''}, not RektBull's ${x.feeBps / 100}%: not using it.`);
  checks.push({ check: 'fee', ok: true, detail: `RektBull's ${x.feeBps / 100}% is in the quote: ${app.amountFormatted || feeAmount} ${feeCurrency.symbol || ''}${feeUsd !== null ? ` (about $${feeUsd.toFixed(2)})` : ''}`, source: 'Relay quote (fees.app)' });

  // The transactions: only to Relay's contracts, approvals only to them and only for this amount.
  const items = relayItems(q);
  if (!items.length) throw refuse('Relay\'s quote has nothing to send: not using it.');
  if (items.some(i => i.kind !== 'transaction')) throw refuse('Relay\'s quote asks for a signature, not a transaction RektBull can check: not using it.');
  let calls;
  // The order the deposit is for: the one whose payments and refunds were checked above.
  const orderId = String(q.protocol?.v2?.orderId || '').toLowerCase();
  if (!/^0x[0-9a-f]{64}$/.test(orderId) || !order) throw refuse('Relay\'s quote names no order for its deposit, so where the deposit goes can\'t be checked: not using it.');
  if (CHAINS[x.fromChain].evm) {
    let value = 0n;
    let deposits = 0;
    const depositOk = (data, v) => {
      let call = null;
      try { call = RELAY_DEPOSIT.parseTransaction({ data, value: v }); } catch { call = null; }
      if (!call) throw refuse('Relay\'s quote calls its Depository for something other than a deposit: not using it.');
      if (lower(call.args.depositor) !== x.sender) throw refuse(`Relay's deposit is made for ${call.args.depositor}, not your wallet: not using it.`);
      if (lower(call.args.id) !== orderId) throw refuse('Relay\'s deposit is for another order than the one quoted: not using it.');
      if (call.name === 'depositNative') {
        if (!x.from.native || v !== x.amount) throw refuse('Relay\'s deposit sends a different amount of coin than you asked: not using it.');
      } else {
        if (x.from.native || lower(call.args.token) !== lower(x.from.address) || call.args.amount !== x.amount || v !== 0n) throw refuse('Relay\'s deposit spends another token or amount than you asked: not using it.');
      }
    };
    calls = items.map(({ id, data: t }) => {
      if (Number(t.chainId) !== CHAINS[x.fromChain].relayId) throw refuse(`Relay's quote has a transaction on chain ${t.chainId}, not ${CHAINS[x.fromChain].label}: not using it.`);
      if (t.from && lower(t.from) !== x.sender) throw refuse('Relay\'s quote has a transaction from another wallet: not using it.');
      const to = lower(t.to);
      const v = BigInt(t.value || 0);
      if (to === RELAY_DEPOSITORY) {
        // Only a deposit, read from its calldata (audit TD-3): from the user, of exactly this amount of the token sent,
        // for the order checked above (its payments and refunds go only to the user). The router's and approval proxy's
        // calls are arbitrary multicalls whose destination can't be read here, so they aren't used.
        depositOk(t.data, v);
        deposits += 1;
      } else if (to === lower(x.from.address) && !x.from.native) {
        let approve = null;
        try { approve = ERC20.decodeFunctionData('approve', t.data); } catch { approve = null; }
        if (!approve) throw refuse(`Relay's quote sends a transaction to ${t.to}, not Relay's Depository: not using it.`);
        if (lower(approve[0]) !== RELAY_DEPOSITORY) throw refuse(`Relay's quote asks for an approval to ${approve[0]}, not Relay's Depository: not using it.`);
        if (approve[1] > x.amount) throw refuse('Relay\'s quote asks to approve more than this swap spends: not using it.');
        if (v > 0n) throw refuse('Relay\'s approval sends coins with it: not using it.');
      } else {
        throw refuse(`Relay's quote sends a transaction to ${t.to}, not Relay's Depository: not using it.`);
      }
      value += v;
      return { step: id, to, data: t.data || '0x', value: ethers.toQuantity(v), ...(t.gas ? { gas: ethers.toQuantity(BigInt(t.gas) * 12n / 10n) } : {}) };
    });
    if (value !== (x.from.native ? x.amount : 0n)) throw refuse(x.from.native ? 'Relay\'s quote sends a different amount of coin than you asked: not using it.' : 'Relay\'s quote sends coins with a token swap: not using it.');
    if (deposits !== 1) throw refuse(`Relay's quote makes ${deposits} deposits, not one: not using it.`);
    checks.push({ check: 'contracts', ok: true, detail: `one deposit to Relay's Depository, read from its calldata: from your wallet, of exactly what you asked, for the order checked above${calls.some(c => c.step === 'approve') ? '; the approval only to the Depository, for this amount' : ''}`, source: 'RektBull\'s reading of the transaction (Relay\'s Depository, GET /chains, checked onchain)' });
  } else {
    const ixs = items.flatMap(i => i.data?.instructions || []);
    if (!ixs.length) throw refuse('Relay\'s quote has no Solana instructions: not using it.');
    let deposits = 0;
    for (const ix of ixs) {
      if (![RELAY_SOLANA_DEPOSITORY, COMPUTE_BUDGET].includes(ix.programId)) throw refuse(`Relay's quote calls the program ${ix.programId}, not Relay's Depository: not using it.`);
      for (const key of ix.keys || []) if (key.isSigner && key.pubkey !== x.sender) throw refuse('Relay\'s quote needs another signer than your wallet: not using it.');
      if (ix.programId !== RELAY_SOLANA_DEPOSITORY) continue; // compute budget: left out (solanaTransaction sets its own)
      // A deposit, read from its data (audit TD-3): deposit_native or deposit_token, of exactly the amount asked, for the
      // order checked above; a token deposit names the token sent.
      const data = Buffer.from(String(ix.data || ''), /^[0-9a-f]*$/i.test(ix.data || '') ? 'hex' : 'base64');
      const kind = data.subarray(0, 8).toString('hex');
      if (data.length !== 48 || ![SOL_DEPOSIT_NATIVE, SOL_DEPOSIT_TOKEN].includes(kind)) throw refuse('Relay\'s quote calls its Depository for something other than a deposit: not using it.');
      if ((kind === SOL_DEPOSIT_NATIVE) !== !!x.from.native) throw refuse('Relay\'s deposit is of another asset than you asked: not using it.');
      if (kind === SOL_DEPOSIT_TOKEN && !(ix.keys || []).some(key => key.pubkey === x.from.address)) throw refuse('Relay\'s deposit is of another token than you asked: not using it.');
      if (data.readBigUInt64LE(8) !== x.amount) throw refuse(`Relay's deposit is of ${data.readBigUInt64LE(8)}, not the ${x.amount} you asked: not using it.`);
      if ('0x' + data.subarray(16, 48).toString('hex') !== orderId) throw refuse('Relay\'s deposit is for another order than the one quoted: not using it.');
      deposits += 1;
    }
    if (deposits !== 1) throw refuse(`Relay's quote makes ${deposits} deposits, not one: not using it.`);
    calls = { instructions: ixs, tables: [...new Set(items.flatMap(i => i.data?.addressLookupTableAddresses || []))] };
    checks.push({ check: 'contracts', ok: true, detail: 'one deposit to Relay\'s Depository program, read from its data: exactly what you asked, for the order checked above; only your wallet signs it', source: 'RektBull\'s reading of Relay\'s instructions' });
  }

  const out = d.currencyOut || {};
  const providerUsd = q.fees?.relayer ? relayUsd(q.fees.relayer) : [q.fees?.execution, q.fees?.platform].map(relayUsd).filter(v => v !== null).reduce((a, b) => a + b, 0);
  return {
    provider: 'relay', request_id: q.requestId || (q.steps || []).find(s => s.requestId)?.requestId || null, calls, checks,
    expected_out: String(out.amount), min_out: String(out.minimumAmount ?? out.amount),
    out_decimals: out.currency?.decimals ?? null, out_symbol: out.currency?.symbol || x.to.symbol,
    in_usd: inUsd, out_usd: relayUsd(out), time_seconds: num(d.timeEstimate),
    fee: { amount: feeAmount.toString(), token: feeCurrency.address || x.from.address, symbol: feeCurrency.symbol || null, chain: Object.keys(CHAINS).find(c => CHAINS[c].relayId === Number(feeCurrency.chainId)) || x.fromChain, usd: feeUsd, how: 'Added by Relay to the quote; it builds up as RektBull\'s balance at Relay, claimed by RektBull\'s fee wallet.' },
    provider_fee: { usd: providerUsd, detail: 'Relay\'s own fee (relayer and gas on the destination chain)' },
  };
}

/* ── LI.FI ────────────────────────────────────────────────────────────── */

function lifiParams(x) {
  return {
    fromChain: CHAINS[x.fromChain].lifiId, toChain: CHAINS[x.toChain].lifiId,
    fromToken: x.from.address, toToken: x.to.address, fromAmount: x.amount.toString(),
    fromAddress: x.sender, toAddress: x.recipient,
    integrator: env.lifiIntegrator, fee: x.feeBps / 10000, allowBridges: env.lifiBridges.join(','), order: 'CHEAPEST',
  };
}

function checkLifi(q, x) {
  const checks = [];
  const a = q.action || {};
  const e = q.estimate || {};
  const t = q.transactionRequest || {};
  if (!same(x.toChain, a.toAddress, x.recipient)) throw refuse(`LI.FI's quote sends to ${a.toAddress}, not your own wallet: not using it.`);
  if (!same(x.fromChain, a.fromAddress, x.sender)) throw refuse('LI.FI\'s quote is from another wallet: not using it.');
  if (String(a.fromAmount) !== x.amount.toString()) throw refuse('LI.FI\'s quote spends a different amount than you asked: not using it.');
  if (Number(a.toChainId) !== CHAINS[x.toChain].lifiId) throw refuse('LI.FI\'s quote goes to another chain: not using it.');
  checks.push({ check: 'recipient', ok: true, detail: `what arrives goes to your own wallet, ${x.recipient}`, source: 'LI.FI quote (action.toAddress)' });

  const bridges = new Set(env.lifiBridges);
  const crossed = (q.includedSteps || []).filter(s => s.type === 'cross').map(s => s.tool);
  if (q.type === 'cross') crossed.push(q.tool);
  if (!crossed.length) throw refuse('LI.FI\'s quote names no bridge: not using it.');
  const stray = crossed.find(b => !bridges.has(b));
  if (stray) throw refuse(`LI.FI's route bridges through ${stray}, which RektBull hasn't reviewed: not using it.`);
  checks.push({ check: 'bridge', ok: true, detail: `bridged by ${[...new Set(crossed)].join(', ')}, on RektBull's reviewed list`, source: 'LI.FI quote (includedSteps)' });

  // RektBull's fee: its share is feeSplit.integratorFee, in the token sent.
  const expected = x.amount * BigInt(x.feeBps) / 10000n;
  let ours = 0n;
  let lifiOwn = 0n;
  for (const f of e.feeCosts || []) {
    const split = f.feeSplit;
    if (!split) continue;
    ours += BigInt(String(split.integratorFee || '0').replace(/\D/g, '') || '0');
    lifiOwn += BigInt(String(split.lifiFee || '0').replace(/\D/g, '') || '0');
    for (const r of split.recipients || []) {
      if (r.walletAddress && r.name !== 'lifi' && r.type !== 'FIXED' && lower(r.walletAddress) !== lower(x.feeWallet)) throw refuse(`LI.FI's quote pays a fee to ${r.walletAddress}, not RektBull's fee wallet: not using it.`);
    }
  }
  if (ours <= 0n) throw refuse('LI.FI\'s quote doesn\'t show RektBull\'s fee, so it isn\'t used.');
  if (ours > expected + expected / 50n) throw refuse('LI.FI\'s quote shows more than RektBull\'s fee: not using it.');
  const inUsd = num(e.fromAmountUSD);
  const feeUsd = inUsd !== null ? inUsd * Number(ours) / Number(x.amount) : null;
  const kept = expected - ours;
  checks.push({ check: 'fee', ok: true, detail: `RektBull's ${x.feeBps / 100}% is in the quote; RektBull gets ${ethers.formatUnits(ours, x.from.decimals)} ${x.from.symbol || ''}${kept > 0n ? ` (LI.FI keeps ${ethers.formatUnits(kept, x.from.decimals)} of it)` : ''}`, source: 'LI.FI quote (estimate.feeCosts[].feeSplit)' });

  if (lower(t.to) !== LIFI_DIAMOND) throw refuse(`LI.FI's quote sends a transaction to ${t.to}, not LI.FI's own contract: not using it.`);
  if (Number(t.chainId) !== CHAINS[x.fromChain].lifiId) throw refuse('LI.FI\'s transaction is on another chain: not using it.');
  if (t.from && lower(t.from) !== x.sender) throw refuse('LI.FI\'s transaction is from another wallet: not using it.');
  // The transaction's own terms (audits TD-3, GD-1, GD-2): read from the bytes the user signs, as LI.FI's Diamond reads
  // them (only a reviewed bridge's function, with its own ABI; its only source swap LI.FI's fee step, paying only
  // RektBull's fee wallet and LI.FI's), not from the quote's JSON.
  if (!CHAINS[x.toChain].evm) throw refuse(`LI.FI's transaction to ${CHAINS[x.toChain].label} names its receiver in a way RektBull doesn't read yet: not using it.`);
  let r;
  try {
    r = readLifi(ethers, lifiPins(), t.data, { isUser: a => lower(a) === lower(x.recipient) || lower(a) === lower(x.sender), feeWallet: x.feeWallet, feeBps: x.feeBps, integrator: env.lifiIntegrator });
  } catch (err) { throw refuse(`LI.FI's transaction ${err.message}: not using it.`); }
  const bd = r.bd;
  if (lower(bd.receiver) !== lower(x.recipient)) throw refuse(`LI.FI's transaction bridges to ${bd.receiver}, not your own wallet: not using it.`);
  if (Number(bd.destinationChainId) !== CHAINS[x.toChain].lifiId) throw refuse('LI.FI\'s transaction bridges to another chain: not using it.');
  if (!bridges.has(bd.bridge) || !crossed.includes(bd.bridge)) throw refuse(`LI.FI's transaction bridges through ${bd.bridge}, not the reviewed bridge its quote names: not using it.`);
  if (lower(bd.sendingAssetId) !== lower(x.from.native ? ethers.ZeroAddress : x.from.address)) throw refuse('LI.FI\'s transaction bridges another token than you sent: not using it.');
  if (r.fromAmount !== x.amount) throw refuse('LI.FI\'s transaction spends a different amount than you asked: not using it.');
  if (r.fees.ours !== ours || r.fees.lifi !== lifiOwn) throw refuse('LI.FI\'s transaction pays fees other than the ones its quote shows: not using it.');
  if (bd.minAmount < x.amount - r.fees.total) throw refuse('LI.FI\'s transaction bridges less than what\'s left after the fees: not using it.');
  checks.push({ check: 'transaction', ok: true, detail: `the transaction itself bridges ${ethers.formatUnits(x.amount - r.fees.total, x.from.decimals)} ${x.from.symbol || ''} through ${bd.bridge} to your own wallet on ${CHAINS[x.toChain].label}, with no call at the other end, after only the quoted fees (RektBull's and LI.FI's)`, source: `RektBull's reading of the transaction (LI.FI's ${r.fn.name}, as its Diamond reads it)` });
  if (!x.from.native && lower(e.approvalAddress) !== LIFI_DIAMOND) throw refuse(`LI.FI asks for an approval to ${e.approvalAddress}, not its own contract: not using it.`);
  const value = BigInt(t.value || 0);
  if (value !== (x.from.native ? x.amount : 0n)) throw refuse(x.from.native ? 'LI.FI\'s transaction sends a different amount of coin than you asked: not using it.' : 'LI.FI\'s transaction sends coins with a token swap: not using it.');
  const calls = [];
  if (!x.from.native) calls.push({ step: 'approve', to: lower(x.from.address), value: '0x0', data: ERC20.encodeFunctionData('approve', [LIFI_DIAMOND, x.amount]) });
  calls.push({ step: 'swap', to: LIFI_DIAMOND, data: t.data, value: ethers.toQuantity(value), ...(t.gasLimit ? { gas: ethers.toQuantity(BigInt(t.gasLimit)) } : {}) });
  checks.push({ check: 'contracts', ok: true, detail: `the transaction goes to LI.FI's own contract${x.from.native ? '' : ', and the approval only to it, for this amount'}`, source: 'RektBull\'s check against LI.FI\'s Diamond (checked onchain)' });

  const allFeesUsd = (e.feeCosts || []).map(f => num(f.amountUSD)).filter(v => v !== null).reduce((s, v) => s + v, 0);
  return {
    provider: 'lifi', request_id: q.id || null, calls, checks, tool: q.tool,
    expected_out: String(e.toAmount), min_out: String(e.toAmountMin ?? e.toAmount),
    out_decimals: a.toToken?.decimals ?? null, out_symbol: a.toToken?.symbol || x.to.symbol,
    in_usd: inUsd, out_usd: num(e.toAmountUSD), time_seconds: num(e.executionDuration),
    fee: { amount: ours.toString(), token: x.from.address, symbol: x.from.symbol || a.fromToken?.symbol || null, chain: x.fromChain, usd: feeUsd, how: 'Taken by LI.FI from what you send and paid to RektBull\'s fee wallet onchain, in the same transaction.', lifi_keeps: kept > 0n ? kept.toString() : '0' },
    provider_fee: { usd: Math.max(0, allFeesUsd - (feeUsd || 0)), detail: 'LI.FI\'s own 0.25% and the bridge\'s fee' },
  };
}

/* ── Simulating, and Solana's transaction ─────────────────────────────── */

async function simulateEvm(x, calls) {
  let res;
  try {
    res = await rpc.evmRpc(x.fromChain, 'eth_simulateV1', [{ blockStateCalls: [{ calls: calls.map(c => ({ from: x.sender, to: c.to, data: c.data, value: c.value })) }], validation: false }, 'latest'], { timeout: 8000 });
  } catch (err) {
    throw refuse(`The swap couldn't be simulated on ${CHAINS[x.fromChain].label} just now (${err.message}). Nothing was sent; try again.`);
  }
  const results = res?.[0]?.calls || [];
  const bad = results.findIndex(r => r.status !== '0x1');
  if (results.length !== calls.length || bad >= 0) {
    const why = results[bad]?.error?.message || 'it reverted';
    throw refuse(`In a simulation this swap fails at its ${calls[bad]?.step || 'last'} step (${why}). Does your wallet hold enough, and the coin for gas? Nothing was sent.`);
  }
  return { check: 'simulation', ok: true, detail: `all ${calls.length} transaction${calls.length > 1 ? 's' : ''} ran in a simulation without failing`, source: `${CHAINS[x.fromChain].label} RPC eth_simulateV1` };
}

const ROLE = key => (key.isSigner ? (key.isWritable ? k.AccountRole.WRITABLE_SIGNER : k.AccountRole.READONLY_SIGNER) : (key.isWritable ? k.AccountRole.WRITABLE : k.AccountRole.READONLY));
const cuLimitIx = units => ({ programAddress: k.address(COMPUTE_BUDGET), accounts: [], data: new Uint8Array([2, ...Buffer.from(Uint32Array.of(units).buffer)]) });

/** Lookup tables' addresses, read from the chain (never from the quote): only real lookup tables. */
async function lookupTables(tables) {
  if (!tables.length) return {};
  const r = await rpc.solanaRpc('getMultipleAccounts', [tables, { encoding: 'base64' }]);
  const enc = k.getBase58Decoder();
  const out = {};
  tables.forEach((t, n) => {
    const acct = r?.value?.[n];
    if (!acct || acct.owner !== LOOKUP_TABLE_PROGRAM) throw refuse(`Relay's quote names a lookup table that isn't one onchain: ${t}`);
    const data = Buffer.from(acct.data[0], 'base64');
    const list = [];
    for (let i = 56; i + 32 <= data.length; i += 32) list.push(k.address(enc.decode(data.subarray(i, i + 32))));
    out[k.address(t)] = list;
  });
  return out;
}

/** Relay's Solana instructions as one version-0 transaction the wallet signs, simulated. */
async function solanaTransaction(x, { instructions, tables }) {
  const [latest, alts] = await Promise.all([rpc.solanaRpc('getLatestBlockhash', [{ commitment: 'confirmed' }]), lookupTables(tables)]);
  const ixs = instructions.filter(ix => ix.programId !== COMPUTE_BUDGET).map(ix => ({
    programAddress: k.address(ix.programId),
    accounts: ix.keys.map(key => ({ address: k.address(key.pubkey), role: ROLE(key) })),
    data: new Uint8Array(Buffer.from(String(ix.data || ''), /^[0-9a-f]*$/i.test(ix.data || '') ? 'hex' : 'base64')),
  }));
  const compose = units => {
    const msg = k.pipe(
      k.createTransactionMessage({ version: 0 }),
      m => k.setTransactionMessageFeePayer(k.address(x.sender), m),
      m => k.setTransactionMessageLifetimeUsingBlockhash({ blockhash: latest.value.blockhash, lastValidBlockHeight: BigInt(latest.value.lastValidBlockHeight) }, m),
      m => k.appendTransactionMessageInstructions([cuLimitIx(units), ...ixs], m),
      m => k.compressTransactionMessageUsingAddressLookupTables(m, alts),
    );
    return k.getBase64EncodedWireTransaction(k.compileTransaction(msg));
  };
  const sim = await rpc.solanaRpc('simulateTransaction', [compose(400_000), { encoding: 'base64', sigVerify: false, replaceRecentBlockhash: true, commitment: 'processed' }])
    .catch(err => { throw refuse(`The swap couldn't be simulated on Solana just now (${err.message}). Nothing was sent; try again.`); });
  const v = sim?.value;
  if (!v) throw refuse('The swap couldn\'t be simulated on Solana just now. Nothing was sent; try again.');
  if (v.err) {
    const logs = (v.logs || []).filter(l => /Error|failed|insufficient/i.test(l)).slice(-2).join(' · ');
    throw refuse(`In a simulation this swap fails${logs ? `: ${logs}` : ` (${JSON.stringify(v.err)})`}. Does your wallet hold enough SOL for it and the network fee? Nothing was sent.`);
  }
  const units = Math.min(400_000, Math.ceil(Math.max(Number(v.unitsConsumed || 0), 20_000) * 1.2));
  return { transaction: compose(units), check: { check: 'simulation', ok: true, detail: 'the transaction ran in a simulation without failing', source: 'Solana RPC simulateTransaction' } };
}

/* ── The quote: both providers, checked, one chosen ───────────────────── */

async function tryRelay(x) {
  if (!relay.configured()) return { ok: false, why: 'Relay needs an API key (RELAY_API_KEY), which isn\'t set' };
  try { return { ok: true, plan: checkRelay(await relay.quote(relayBody(x)), x) }; } catch (err) { return { ok: false, why: err.isTradeBlocked ? err.message : `Relay couldn't quote it (${err.response?.data?.message || err.message})` }; }
}
async function tryLifi(x) {
  if (!CHAINS[x.fromChain].evm) return { ok: false, why: 'RektBull uses LI.FI only from EVM chains for now' };
  // LI.FI pays the fee onchain, on the chain the swap starts from: the fee wallet must exist there (trade/feeWallet.js).
  const fw = await require('./feeWallet').status(x.fromChain).catch(err => ({ ready: false, detail: `the fee wallet couldn't be checked (${err.message})` }));
  if (!fw.ready) return { ok: false, why: `${fw.detail}, so LI.FI isn't used from ${CHAINS[x.fromChain].label} until it is` };
  try { return { ok: true, plan: checkLifi(await lifi.quote(lifiParams(x)), x) }; } catch (err) { return { ok: false, why: err.isTradeBlocked ? err.message : `LI.FI couldn't quote it (${err.response?.data?.message || err.message})` }; }
}

/** Relay first: LI.FI only when Relay can't quote, or delivers more than the margin less. */
function choose(r, l) {
  const margin = BigInt(env.crosschainLifiMarginBps);
  if (r.ok && l.ok) {
    const ro = BigInt(r.plan.expected_out), lo = BigInt(l.plan.expected_out);
    const pct = lo > 0n ? Number((lo - ro) * 10000n / lo) / 100 : 0;
    if (ro * 10000n < lo * (10000n - margin)) return { chosen: l, other: r, why: `LI.FI delivers ${pct}% more than Relay, over the ${Number(margin) / 100}% that switches to it` };
    return { chosen: r, other: l, why: pct > 0 ? `Relay first: LI.FI would deliver ${pct}% more, under the ${Number(margin) / 100}% that switches to it` : 'Relay first, and it delivers at least as much as LI.FI' };
  }
  if (r.ok) return { chosen: r, other: l, why: `Relay first (LI.FI: ${l.why})` };
  if (l.ok) return { chosen: l, other: r, why: `LI.FI, because ${r.why}` };
  return null;
}

async function quote(account, input) {
  const x = await inputOf(account, input);
  const [r, l] = await Promise.all([tryRelay(x), tryLifi(x)]);
  const pick = choose(r, l);
  const end = s => s.replace(/[.\s]+$/, '');
  if (!pick) throw refuse(`No checked quote for this swap. Relay: ${end(r.why)}. LI.FI: ${end(l.why)}.`);
  const plan = pick.chosen.plan;
  let calls;
  if (CHAINS[x.fromChain].evm) {
    // An approval the wallet already gave is left out (LI.FI's; Relay's quote leaves its own out itself).
    if (plan.provider === 'lifi' && !x.from.native) {
      const allowance = await rpc.evmRpc(x.fromChain, 'eth_call', [{ to: x.from.address, data: ERC20.encodeFunctionData('allowance', [x.sender, LIFI_DIAMOND]) }, 'latest']).then(v => BigInt(v)).catch(() => 0n);
      if (allowance >= x.amount) plan.calls = plan.calls.filter(c => c.step !== 'approve');
    }
    plan.checks.push(await simulateEvm(x, plan.calls));
    calls = { chain_id: ethers.toQuantity(CHAINS[x.fromChain].relayId), from: x.sender, calls: plan.calls.map(c => ({ ...c, label: c.step })), atomic: true };
  } else {
    const built = await solanaTransaction(x, plan.calls);
    plan.checks.push(built.check);
    calls = { chain: 'solana', transaction: built.transaction };
  }
  const { rows } = await db.query(
    `INSERT INTO crosschain_swaps (id, account_id, provider, why, from_chain, to_chain, from_token, to_token, from_symbol, to_symbol, sender, recipient,
       amount_in, amount_in_usd, expected_out, min_out, out_decimals, fee_bps, fee_amount, fee_token, fee_symbol, fee_chain, fee_usd, provider_fee_usd, request_id, calls, checks)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27) RETURNING *`,
    [crypto.randomUUID(), account.id, plan.provider, pick.why, x.fromChain, x.toChain, x.from.address, x.to.address, x.from.symbol, plan.out_symbol, x.sender, x.recipient,
      x.amount.toString(), plan.in_usd, plan.expected_out, plan.min_out, plan.out_decimals, x.feeBps, plan.fee.amount, plan.fee.token, plan.fee.symbol, plan.fee.chain, plan.fee.usd,
      plan.provider_fee.usd, plan.request_id, JSON.stringify(calls), JSON.stringify(plan.checks)],
  );
  return {
    ...present(rows[0]), calls,
    fees: { rektbull: { bps: x.feeBps, ...plan.fee }, provider: plan.provider_fee },
    out_usd: plan.out_usd, time_seconds: plan.time_seconds,
    other: pick.other.ok ? { provider: pick.other.plan.provider, expected_out: pick.other.plan.expected_out, out_usd: pick.other.plan.out_usd } : { provider: pick.other === r ? 'relay' : 'lifi', why: pick.other.why },
  };
}

/* ── After the wallet sends it ────────────────────────────────────────── */

function present(row) {
  const fmt = (v, d) => (v === null || v === undefined || d === null || d === undefined ? null : ethers.formatUnits(BigInt(v), Number(d)));
  return {
    id: row.id, provider: row.provider, why: row.why, status: row.status, status_detail: row.status_detail,
    from_chain: row.from_chain, to_chain: row.to_chain, from_token: row.from_token, to_token: row.to_token, from_symbol: row.from_symbol, to_symbol: row.to_symbol,
    sender: row.sender, recipient: row.recipient,
    amount_in: String(row.amount_in), amount_in_usd: row.amount_in_usd === null ? null : Number(row.amount_in_usd),
    expected_out: String(row.expected_out), min_out: String(row.min_out), out_decimals: row.out_decimals,
    expected_out_formatted: fmt(row.expected_out, row.out_decimals), min_out_formatted: fmt(row.min_out, row.out_decimals),
    fee_bps: row.fee_bps, fee_usd: row.fee_usd === null ? null : Number(row.fee_usd), provider_fee_usd: row.provider_fee_usd === null ? null : Number(row.provider_fee_usd),
    checks: row.checks, tx_hash: row.tx_hash, tx_url: row.tx_hash ? CHAINS[row.from_chain]?.tx(row.tx_hash) : null,
    dest_tx_hash: row.dest_tx_hash, dest_tx_url: row.dest_tx_hash ? CHAINS[row.to_chain]?.tx(row.dest_tx_hash) : null,
    created_at: row.created_at, submitted_at: row.submitted_at, finished_at: row.finished_at,
  };
}

async function load(account, id) {
  if (!/^[0-9a-f-]{36}$/i.test(String(id || ''))) throw Object.assign(new Error('swap not found'), { status: 404 });
  const { rows } = await db.query('SELECT * FROM crosschain_swaps WHERE id = $1 AND account_id = $2', [id, account.id]);
  if (!rows.length) throw Object.assign(new Error('swap not found'), { status: 404 });
  return rows[0];
}

async function submitted(account, id, txHash) {
  const row = await load(account, id);
  const evm = CHAINS[row.from_chain].evm;
  const ok = evm ? /^0x[0-9a-fA-F]{64}$/.test(String(txHash || '')) : require('./solana').isSignature(txHash);
  if (!ok) throw Object.assign(new Error(evm ? 'tx_hash must be a transaction hash' : 'tx_hash must be the transaction\'s signature'), { status: 400 });
  if (row.status !== 'quoted') throw Object.assign(new Error(`this swap is ${row.status}`), { status: 409 });
  if (Date.now() - new Date(row.created_at).getTime() > QUOTE_TTL_MS) {
    await db.query(`UPDATE crosschain_swaps SET status = 'expired', finished_at = now() WHERE id = $1 AND status = 'quoted'`, [id]);
    throw Object.assign(new Error('This quote is over 10 minutes old: get a new one.'), { status: 409, code: 'quote_expired' });
  }
  const { rows } = await db.query(
    `UPDATE crosschain_swaps SET status = 'submitted', tx_hash = $3, submitted_at = now() WHERE id = $1 AND account_id = $2 AND status = 'quoted' RETURNING *`,
    [id, account.id, evm ? txHash.toLowerCase() : txHash],
  ).catch(err => {
    if (err.code === '23505') throw Object.assign(new Error('That transaction is already recorded for another swap.'), { status: 409 });
    throw err;
  });
  if (!rows.length) throw Object.assign(new Error('this swap changed while it was being marked as sent'), { status: 409 });
  return present(rows[0]);
}

/** Relay's or LI.FI's own status for a sent swap: { status, dest_tx_hash, detail } (status null while it's on its way). */
async function providerStatus(row) {
  if (row.provider === 'relay') {
    // Without a request id there is nothing to ask Relay: say so rather than ask for ever (re-review, Info).
    if (!row.request_id) return { status: 'failed', detail: 'Relay gave this quote no request id, so its progress can\'t be followed: check your wallet, or Relay\'s explorer' };
    const s = await relay.status(row.request_id);
    const dest = (s.txHashes || [])[0] || null;
    // The deposit's own hash, as Relay saw it: recorded instead of whatever hash was reported for this swap, so a hash
    // someone else reported for their own request can't be held by it (re-review RR-A5).
    const evm = CHAINS[row.from_chain].evm;
    const ins = (s.inTxHashes || []).map(h => (evm ? String(h).toLowerCase() : String(h)));
    const mine = evm ? String(row.tx_hash || '').toLowerCase() : row.tx_hash;
    // Relay lists no deposit: no hash is kept for this swap rather than the one reported, which could be anyone's (RR2-A6).
    const deposit = ins.length ? (ins.includes(mine) ? mine : ins[0]) : '';
    if (s.status === 'success') return { status: 'success', dest_tx_hash: dest, tx_hash: deposit, detail: 'delivered' };
    if (s.status === 'refund') return { status: 'refunded', dest_tx_hash: dest, tx_hash: deposit, detail: `refunded to your wallet${s.failReason ? ` (${s.failReason})` : ''}` };
    if (s.status === 'failure' && s.refundFailReason) return { status: 'failed', dest_tx_hash: dest, detail: `failed and couldn't be refunded automatically (${s.refundFailReason}); Relay's support can help` };
    return { status: null, detail: s.status || 'on its way' };
  }
  const s = await lifi.status({ txHash: row.tx_hash, fromChain: CHAINS[row.from_chain].lifiId, toChain: CHAINS[row.to_chain].lifiId });
  const wrong = lifiMismatch(row, s);
  if (wrong) return { status: 'failed', dest_tx_hash: null, detail: `LI.FI's record of that transaction isn't this swap (${wrong}): no fee counts for it`, not_ours: true };
  const dest = s.receiving?.txHash || null;
  if (s.status === 'DONE') {
    if (s.substatus === 'REFUNDED') return { status: 'refunded', dest_tx_hash: dest, detail: s.substatusMessage || 'refunded' };
    return { status: 'success', dest_tx_hash: dest, detail: s.substatus === 'PARTIAL' ? `delivered in another token (${s.substatusMessage || 'partial'})` : 'delivered' };
  }
  if (s.status === 'FAILED') return { status: 'failed', dest_tx_hash: dest, detail: s.substatusMessage || 'failed' };
  return { status: null, detail: s.substatusMessage || String(s.status || 'on its way').toLowerCase() };
}

/**
 * Why LI.FI's record of a transaction isn't this swap, or null (referral audit, F2: anyone's LI.FI transfer could be
 * reported, and its fee would have counted). It must be this hash, from this wallet, to its recipient, sending at least
 * what was quoted (less the fee, which LI.FI may report taken) of the quoted token, under RektBull's integrator name.
 */
function lifiMismatch(row, s) {
  const evm = CHAINS[row.from_chain].evm;
  const same = (a, b) => (evm ? String(a || '').toLowerCase() === String(b || '').toLowerCase() : String(a || '') === String(b || ''));
  const sameTo = (a, b) => (CHAINS[row.to_chain].evm ? String(a || '').toLowerCase() === String(b || '').toLowerCase() : String(a || '') === String(b || ''));
  if (s.status !== 'DONE' && s.status !== 'FAILED') return null; // on its way: nothing to judge yet
  if (s.sending?.txHash && !same(s.sending.txHash, row.tx_hash)) return 'another transaction';
  if (!same(s.fromAddress, row.sender)) return `sent from ${s.fromAddress || 'an unknown wallet'}`;
  if (!sameTo(s.toAddress, row.recipient)) return `delivered to ${s.toAddress || 'an unknown wallet'}`;
  const token = s.sending?.token?.address;
  if (!same(token, row.from_token)) return `sending ${token || 'an unknown token'}`;
  let amount;
  try { amount = BigInt(s.sending?.amount ?? -1); } catch { amount = -1n; }
  if (amount < BigInt(row.amount_in) - BigInt(row.fee_amount || 0)) return `sending ${s.sending?.amount ?? 'an unknown amount'}`;
  if (String(s.metadata?.integrator || '') !== String(env.lifiIntegrator || '')) return `under integrator ${s.metadata?.integrator || 'none'}`;
  return null;
}

/** Checks a sent swap with its provider (at most every 10 seconds); on success, the fee counts as earned and earns Points. */
/**
 * Whether the chain shows this swap's fee paid (referral audit re-review, RR-A4). Relay: its fee is RektBull's balance at
 * Relay for this request, and the request's id came from RektBull's own quote, so Relay's "success" is the proof. LI.FI:
 * the sender's own wallet ran exactly the quoted call, which carries RektBull's fee (the transaction is that call, or
 * tracing finds it); a transfer under RektBull's name that the user built themselves pays nothing and counts nothing.
 * { ok, why }; throws when the chain couldn't be read (asked again on the next check).
 */
async function feeShown(row) {
  if (row.provider === 'relay') return { ok: true, chain: row.from_chain, hash: row.request_id || row.tx_hash, payment: 'relay' };
  if (!CHAINS[row.from_chain].evm) return { ok: false, why: 'its transaction couldn\'t be checked' };
  const call = (row.calls?.calls || []).find(c => c.step === 'swap');
  if (!call) return { ok: false, why: 'it has no quoted call to check' };
  const [receipt, tx] = await Promise.all([
    rpc.evmRpc(row.from_chain, 'eth_getTransactionReceipt', [row.tx_hash]),
    rpc.evmRpc(row.from_chain, 'eth_getTransactionByHash', [row.tx_hash]),
  ]);
  if (!receipt || !tx) throw new Error('its transaction isn\'t visible yet');
  if (receipt.status !== '0x1') return { ok: false, why: 'its transaction reverted' };
  const proof = require('./txProof');
  // The quoted call, run by the sender itself: its calldata carries RektBull's fee. One payment per call (its frame).
  const counted = path => ({ ok: true, chain: row.from_chain, hash: row.tx_hash, payment: `lifi:${path}` });
  if (proof.direct(tx, call, row.sender)) return counted('r');
  let traced;
  try {
    traced = await proof.trace(row.from_chain, row.tx_hash);
  } catch (err) {
    // A trace that couldn't be read just now: asked again until it has failed 5 times over 30 minutes from its first
    // failure (not from when it was sent: a slow bridge; RR2-A2, RR3-A4), then taken as untraceable.
    if (!(err instanceof proof.TraceRetry)) throw err;
    const { rows: [t] } = await db.query(
      `UPDATE crosschain_swaps SET trace_failed_at = COALESCE(trace_failed_at, now()), trace_failures = trace_failures + 1 WHERE id = $1 RETURNING trace_failed_at, trace_failures`, [row.id]);
    if (!t || t.trace_failures < 5 || Date.now() - new Date(t.trace_failed_at).getTime() < 30 * 60 * 1000) throw err;
    traced = null;
  }
  const found = traced ? proof.findCall(traced, call, row.sender) : null;
  if (found) return counted(found.path);
  return { ok: false, why: traced ? 'your wallet didn\'t send the swap RektBull quoted in it' : 'the swap RektBull quoted couldn\'t be found in it' };
}

/** Checks a sent swap with its provider (at most every 10 seconds); on success with its fee shown, the fee counts and earns Points. */
async function refresh(row) {
  if (row.status !== 'submitted') return row;
  if (row.checked_at && Date.now() - new Date(row.checked_at).getTime() < 10_000) return row;
  let s;
  try { s = await providerStatus(row); } catch (err) { s = { status: null, detail: `couldn't read its status (${err.message})` }; }
  let shown = null;
  if (s.status === 'success' && row.fee_usd !== null) {
    try { shown = await feeShown(row); } catch (err) { s = { status: null, detail: `delivered; confirming its transaction onchain (${err.message})` }; }
    if (shown && !shown.ok) s.detail = `${s.detail}; no Points or referral cash: ${shown.why}`;
  }
  let rows;
  try {
    ({ rows } = await db.query(
      `UPDATE crosschain_swaps SET checked_at = now(), status_detail = $2, tx_hash = CASE WHEN $5::text = '' THEN NULL ELSE COALESCE($5, tx_hash) END,
         status = COALESCE($3, status), dest_tx_hash = COALESCE($4, dest_tx_hash), finished_at = CASE WHEN $3::text IS NULL THEN finished_at ELSE now() END
       WHERE id = $1 AND status = 'submitted' RETURNING *`,
      [row.id, s.detail, s.status, s.dest_tx_hash || null, s.tx_hash ?? null],
    ));
  } catch (err) {
    if (err.code !== '23505') throw err; // its hash already belongs to a swap that succeeded with it
    ({ rows } = await db.query(`UPDATE crosschain_swaps SET checked_at = now(), status = 'failed', status_detail = 'that transaction is already recorded for another swap', finished_at = now() WHERE id = $1 AND status = 'submitted' RETURNING *`, [row.id]));
  }
  const now = rows[0] || row;
  if (rows.length && now.status === 'success' && shown?.ok) {
    // Each transaction a fee is counted from counts once, for any product (fee_txs, shared with Trade desk trades).
    const counted = await db.tx(async c => {
      try {
        // Relay's fee belongs to its request (read by its id, whatever hash was reported); LI.FI's to its transaction.
        // Relay's fee belongs to its request (read by its id); LI.FI's to the quoted call in its transaction.
        await require('./positions').feeTx(c, { chain: shown.chain, hash: shown.hash, payment: shown.payment, wallet: now.sender, product: 'crosschain', ref: now.id, usd: Number(now.fee_usd) });
      } catch (err) {
        if (err.code === '23505') return false;
        throw err;
      }
      await c.query('UPDATE crosschain_swaps SET fee_counted = true WHERE id = $1', [now.id]);
      return true;
    });
    if (counted) await require('../rewards/points').safeCredit({ accountId: now.account_id, source: 'crosschain', ref: now.id, feeUsd: Number(now.fee_usd) });
  }
  return now;
}

async function get(account, id) {
  return present(await refresh(await load(account, id)));
}

async function list(account) {
  await db.query(`UPDATE crosschain_swaps SET status = 'expired', finished_at = now() WHERE account_id = $1 AND status = 'quoted' AND created_at < now() - interval '10 minutes'`, [account.id]);
  const { rows } = await db.query('SELECT * FROM crosschain_swaps WHERE account_id = $1 ORDER BY created_at DESC LIMIT 30', [account.id]);
  return Promise.all(rows.map(r => refresh(r).then(present)));
}

/** Sent swaps still on their way: checked by the worker, a few at a time. */
async function refreshOpen(limit = 20) {
  const { rows } = await db.query(`SELECT * FROM crosschain_swaps WHERE status = 'submitted' ORDER BY checked_at NULLS FIRST LIMIT $1`, [limit]);
  for (const r of rows) await refresh(r).catch(err => logger.warn('cross-chain status check failed', { id: r.id, error: err.message }));
  return rows.length;
}

/** The page's settings: the chains and their tokens, the fee, which providers are set up. */
function config() {
  return {
    chains: Object.fromEntries(Object.entries(CHAINS).map(([key, c]) => [key, { label: c.label, evm: c.evm, chain_id: c.evm ? c.relayId : null, native: c.native, tokens: [c.native, ...Object.keys(c.tokens)] }])),
    fee_bps: env.crosschainFeeBps, lifi_margin_bps: env.crosschainLifiMarginBps,
    providers: { relay: relay.configured(), lifi: true }, fee_wallet_set: isEvmAddress(env.swapFeeWalletEvm),
  };
}

module.exports = {
  quote, submitted, get, list, refresh, refreshOpen, config, present,
  checkRelay, checkLifi, choose, relayBody, lifiParams, tokenOf, lifiMismatch,
  CHAINS, RELAY_DEPOSITORY, RELAY_SOLANA_DEPOSITORY, LIFI_DIAMOND, QUOTE_TTL_MS,
};
