/**
 * Milestone 1: approve-each trading, the KMS signer, and the permissions registry.
 * Unit tests always run; the end-to-end part needs TEST_DATABASE_URL.
 */
const http = require('http');
const crypto = require('crypto');
const test = require('node:test');
const assert = require('node:assert/strict');
const { ethers } = require('ethers');
const { wire } = require('./helpers/kmsWire'); // KMS's real wire format and integrity fields

// A fake Base node (balances and receipts), started before the modules read env.
const chain = { balances: {}, receipts: {}, txs: {}, traces: {}, agentTokens: {} };
// AgentToken's controls (src/trade/virtualsControls.js): a plain token has no such functions, so its node reverts them.
const AGENT_CALLS = require('./helpers/agentToken').SELECTORS;
const rpc = http.createServer((req, res) => {
  let body = '';
  req.on('data', c => { body += c; });
  req.on('end', () => {
    const { method, params, id } = JSON.parse(body);
    let result = null;
    if (method === 'eth_call' && !AGENT_CALLS.has(String(params[0].data).slice(0, 10)) && require('./helpers/agentToken').plainReverts(params[0])) {
      res.setHeader('content-type', 'application/json'); // a launchpad registry: not its coin
      return res.end(JSON.stringify({ jsonrpc: '2.0', id, error: { code: 3, message: 'execution reverted' } }));
    }
    if (method === 'eth_call' && AGENT_CALLS.has(String(params[0].data).slice(0, 10))) {
      const agent = chain.agentTokens[params[0].to.toLowerCase()];
      res.setHeader('content-type', 'application/json');
      if (!agent) return res.end(JSON.stringify({ jsonrpc: '2.0', id, error: { code: 3, message: 'execution reverted' } }));
      const sel = String(params[0].data).slice(0, 10);
      const value = sel === ethers.id('projectBuyTaxBasisPoints()').slice(0, 10) || sel === ethers.id('projectSellTaxBasisPoints()').slice(0, 10) ? 100n : 0n;
      return res.end(JSON.stringify({ jsonrpc: '2.0', id, result: ethers.toBeHex(value, 32) }));
    }
    if (method === 'eth_call') result = ethers.toBeHex(chain.balances[params[0].to.toLowerCase()] || 0n, 32);
    if (method === 'eth_getBalance') result = ethers.toBeHex(chain.native || 0n);
    if (method === 'eth_getTransactionReceipt') result = chain.receipts[params[0]] || null;
    if (method === 'eth_getTransactionByHash') result = chain.txs[params[0]] || null;
    if (method === 'debug_traceTransaction' && !chain.traces[params[0]]) {
      res.setHeader('content-type', 'application/json');
      return res.end(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32601, message: 'the method debug_traceTransaction does not exist/is not available' } }));
    }
    if (method === 'debug_traceTransaction') result = chain.traces[params[0]];
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
  });
});
const rpcReady = new Promise(r => rpc.listen(0, '127.0.0.1', () => r(rpc.address().port)));

const FEE_WALLET = '0x' + 'fe'.repeat(20);
const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const TOKEN = '0x' + '7a'.repeat(20);
const AH = '0x0000000000001ff3684f28c67538d4d072c22734';
const ROUTER_SEPOLIA = require('../src/trade/networks').network(84532).router; // the deployed Base Sepolia router

test('trading', async t => {
  const port = await rpcReady;
  Object.assign(process.env, {
    TRADING_ENABLED: 'true', SWAP_FEE_WALLET_EVM: FEE_WALLET, ZEROEX_API_KEY: 'test',
    RPC_URLS_BASE: `http://127.0.0.1:${port}`, RPC_URLS_BSC: `http://127.0.0.1:${port}`, TRADE_ROUTERS: JSON.stringify({ 84532: ROUTER_SEPOLIA }),
    JWT_SECRET: 'test-secret', ...(process.env.TEST_DATABASE_URL ? { DATABASE_URL: process.env.TEST_DATABASE_URL } : {}),
  });
  t.after(() => rpc.close());

  const { KmsSigner, parseDer } = require('../src/trade/kmsSigner');
  const { walletCalls } = require('../src/trade/calls');
  const permissions = require('../src/trade/permissions');
  const positions = require('../src/trade/positions');
  const zeroex = require('../src/trade/zeroex');
  const dd = require('../src/services/dueDiligence');
  const core = require('@metamask/delegation-core');
  const { DELEGATOR_CONTRACTS } = require('@metamask/delegation-deployments');
  const MM = DELEGATOR_CONTRACTS['1.3.0'][84532];

  // ── KMS signer ────────────────────────────────────────────────────────────
  await t.test('KMS signer: turns KMS\'s DER signatures into Ethereum signatures, high-s or not', async () => {
    const key = new ethers.SigningKey(ethers.hexlify(crypto.randomBytes(32)));
    const der = (r, s) => {
      const int = v => { let h = v.toString(16); if (h.length % 2) h = '0' + h; let b = Buffer.from(h, 'hex'); if (b[0] & 0x80) b = Buffer.concat([Buffer.from([0]), b]); return Buffer.concat([Buffer.from([2, b.length]), b]); };
      const body = Buffer.concat([int(r), int(s)]);
      return Buffer.concat([Buffer.from([0x30, body.length]), body]);
    };
    const pem = '-----BEGIN PUBLIC KEY-----\n' + Buffer.concat([Buffer.from('3056301006072a8648ce3d020106052b8104000a034200', 'hex'), Buffer.from(key.publicKey.slice(2), 'hex')]).toString('base64') + '\n-----END PUBLIC KEY-----\n';
    let flipHighS = false;
    const fakeKms = wire({
      getPublicKey: async () => [{ pem, algorithm: 'EC_SIGN_SECP256K1_SHA256' }],
      asymmetricSign: async ({ name, digest }) => {
        const sig = key.sign(digest.sha256);
        let s = BigInt(sig.s);
        if (flipHighS) s = BigInt('0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141') - s; // what KMS may return
        return [{ name, signature: der(BigInt(sig.r), s) }];
      },
    });
    const signer = new KmsSigner({ keyVersion: 'projects/p/locations/l/keyRings/r/cryptoKeys/k/cryptoKeyVersions/1', client: fakeKms });
    const address = ethers.computeAddress(key.publicKey);
    assert.equal(await signer.getAddress(), address);

    for (const high of [false, true]) {
      flipHighS = high;
      const msgSig = await signer.signMessage('hello');
      assert.equal(ethers.verifyMessage('hello', msgSig), address, `message, high-s=${high}`);
      assert.ok(BigInt(ethers.Signature.from(msgSig).s) <= BigInt('0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0'), 'low-s');
      const raw = await signer.signTransaction({ to: FEE_WALLET, value: 1n, nonce: 0, gasLimit: 21000n, maxFeePerGas: 1n, maxPriorityFeePerGas: 1n, chainId: 8453n, type: 2 });
      assert.equal(ethers.Transaction.from(raw).from, address, `transaction, high-s=${high}`);
    }
    const domain = { name: 'DelegationManager', version: '1', chainId: 84532, verifyingContract: MM.DelegationManager };
    const sig = await signer.signTypedData(domain, { M: [{ name: 'x', type: 'uint256' }] }, { x: 1 });
    assert.equal(ethers.verifyTypedData(domain, { M: [{ name: 'x', type: 'uint256' }] }, { x: 1 }, sig), address);

    assert.throws(() => parseDer(Buffer.from('3006020101020101ff', 'hex')), /mismatch|trailing/);
    await assert.rejects(new KmsSigner({ keyVersion: 'k', client: wire({ getPublicKey: async () => [{ pem, algorithm: 'EC_SIGN_P256_SHA256' }] }) }).getAddress(), /not EC_SIGN_SECP256K1/);
  });

  // ── Wallet calls ──────────────────────────────────────────────────────────
  await t.test('wallet calls: only through 0x\'s AllowanceHolder, approvals only to it and only for the trade', () => {
    const plan = q => ({ chain: 'base', wallet: '0x' + '11'.repeat(20), side: 'buy', token: TOKEN, baseToken: { address: USDC }, quote: { sellAmount: 100n, ...q } });
    const ok = walletCalls(plan({ transaction: { to: AH, data: '0xabcd', value: '0' }, allowanceSpender: AH }));
    assert.deepEqual(ok.calls.map(c => c.step), ['approve', 'swap']);
    assert.equal(ok.calls[0].to, USDC);
    assert.match(ok.calls[0].data, /^0x095ea7b3/);
    assert.throws(() => walletCalls(plan({ transaction: { to: '0x' + '66'.repeat(20), data: '0x' } })), /not its AllowanceHolder/);
    assert.throws(() => walletCalls(plan({ transaction: { to: AH, data: '0x' }, allowanceSpender: '0x' + '66'.repeat(20) })), /approval to/);
    assert.throws(() => walletCalls(plan({ transaction: { to: AH, data: '0x', value: '5' } })), /send ETH/);
  });

  // ── Permissions registry ─────────────────────────────────────────────────
  const user = ethers.Wallet.createRandom();
  const session = ethers.Wallet.createRandom().address;
  const now = Math.floor(Date.now() / 1000);
  async function delegation({ caveats, signer = user, delegate = session, delegator = user.address, salt = 1n } = {}) {
    const cv = caveats || [
      { enforcer: MM.RedeemerEnforcer, terms: core.createRedeemerTerms({ redeemers: [session] }), args: '0x' },
      { enforcer: MM.TimestampEnforcer, terms: core.createTimestampTerms({ afterThreshold: 0, beforeThreshold: now + 7 * 86400 }), args: '0x' },
      { enforcer: MM.AllowedTargetsEnforcer, terms: core.createAllowedTargetsTerms({ targets: [ROUTER_SEPOLIA] }), args: '0x' },
      { enforcer: MM.AllowedMethodsEnforcer, terms: core.createAllowedMethodsTerms({ selectors: [permissions.SWAP_SELECTOR] }), args: '0x' },
      { enforcer: MM.NonceEnforcer, terms: core.createNonceTerms({ nonce: '0x03' }), args: '0x' },
    ];
    const domain = { name: 'DelegationManager', version: '1', chainId: 84532, verifyingContract: MM.DelegationManager };
    const signature = await signer.signTypedData(domain, permissions.TYPES, { delegate, delegator, authority: core.ROOT_AUTHORITY, caveats: cv.map(c => ({ enforcer: c.enforcer, terms: c.terms })), salt });
    return { delegate, delegator, authority: core.ROOT_AUTHORITY, caveats: cv, salt: salt.toString(), signature };
  }
  const check = d => permissions.checkDelegation({ delegation: d, chainId: 84532, wallet: user.address, sessionKey: session, now });

  await t.test('permissions: a correct RektBull delegation is accepted', async () => {
    const c = check(await delegation());
    assert.equal(c.router, ROUTER_SEPOLIA);
    assert.equal(c.expiresAt, now + 7 * 86400);
    assert.match(c.hash, /^0x[0-9a-f]{64}$/);
    assert.equal(c.nonce, 3n, 'the nonce it was signed at, which register checks is the wallet\'s current one onchain');
  });

  await t.test('permissions: anything broader or forged is refused before it is stored', async () => {
    const good = await delegation();
    const [redeemer, timestamp, targets, methods, nonce] = good.caveats;
    const variant = async caveats => check(await delegation({ caveats }));
    await assert.rejects(variant([redeemer, timestamp, targets, methods]), /five caveats/, 'no nonce caveat (the stop couldn\'t end it: TS2-1)');
    await assert.rejects(variant([redeemer, timestamp, targets, methods, { ...methods }]), /one AllowedMethodsEnforcer caveat/, 'a fifth caveat that isn\'t the nonce');
    await assert.rejects(variant([redeemer, timestamp, targets, methods, { ...nonce, args: '0x01' }]), /must not carry arguments/, 'a nonce caveat with arguments');
    await assert.rejects(variant([redeemer, timestamp, targets]), /five caveats/, 'a missing caveat');
    await assert.rejects(variant([redeemer, timestamp, { ...targets, terms: core.createAllowedTargetsTerms({ targets: [ROUTER_SEPOLIA, USDC] }) }, methods, nonce]), /only allow calling the RektBull Trade Router/, 'an extra target');
    await assert.rejects(variant([redeemer, timestamp, { ...targets, terms: core.createAllowedTargetsTerms({ targets: [USDC] }) }, methods, nonce]), /Trade Router/, 'another target');
    await assert.rejects(variant([redeemer, timestamp, targets, { ...methods, terms: core.createAllowedMethodsTerms({ selectors: [permissions.SWAP_SELECTOR, '0x095ea7b3'] }) }, nonce]), /swap/, 'an extra method');
    await assert.rejects(variant([{ ...redeemer, terms: core.createRedeemerTerms({ redeemers: [session, user.address] }) }, timestamp, targets, methods, nonce]), /session key may be allowed/, 'an extra redeemer');
    await assert.rejects(variant([redeemer, { ...timestamp, terms: core.createTimestampTerms({ afterThreshold: 0, beforeThreshold: now + 60 * 86400 }) }, targets, methods, nonce]), /within 30 days/, 'too long');
    await assert.rejects(variant([redeemer, { ...timestamp, terms: core.createTimestampTerms({ afterThreshold: 0, beforeThreshold: now - 1 }) }, targets, methods, nonce]), /expired/, 'already expired');
    await assert.rejects(Promise.resolve().then(async () => check(await delegation({ signer: ethers.Wallet.createRandom() }))), /not signed by your wallet/, 'signed by someone else');
    await assert.rejects(Promise.resolve().then(async () => check(await delegation({ delegate: user.address }))), /session key/, 'to another delegate');
    await assert.rejects(Promise.resolve().then(async () => check({ ...good, delegator: '0x' + '22'.repeat(20) })), /signed-in wallet/, 'for another wallet');
    await assert.rejects(Promise.resolve().then(() => check({ ...good, salt: '2' })), /not signed by your wallet/, 'tampered after signing');
    await assert.rejects(Promise.resolve().then(() => permissions.checkDelegation({ delegation: good, chainId: 8453, wallet: user.address, sessionKey: session, now })), /isn't available on chain 8453/, 'mainnet before the audit');
  });

  // ── Positions ────────────────────────────────────────────────────────────
  await t.test('positions: a trade counts only if it moved the token for this wallet', () => {
    const wallet = '0x' + '11'.repeat(20);
    const log = (from, to, amount, token = TOKEN) => ({ address: token, topics: [ethers.id('Transfer(address,address,uint256)'), ethers.zeroPadValue(from, 32), ethers.zeroPadValue(to, 32)], data: ethers.toBeHex(amount, 32) });
    const receipt = { status: '0x1', logs: [log(AH, wallet, 500n), log(AH, '0x' + '33'.repeat(20), 9n), log(AH, wallet, 7n, USDC)] };
    assert.equal(positions.moved(receipt, TOKEN, wallet, 'in'), 500n);
    assert.equal(positions.moved(receipt, TOKEN, wallet, 'out'), 0n);
  });

  // ── End to end (database) ────────────────────────────────────────────────
  await t.test('approve-each, end to end: propose, re-check on approval, wallet calls, confirm, position', { skip: !process.env.TEST_DATABASE_URL && 'set TEST_DATABASE_URL' }, async () => {
    const db = require('../src/config/db');
    await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    await require('../src/config/migrate').migrate();
    const proposals = require('../src/trade/proposals');
    const rules = require('../src/trade/rules');
    require('./helpers/feeWallet')(); // the fee wallet: an ordinary account (no RPC reads)
    const wallet = '0x' + '11'.repeat(20);
    const { rows } = await db.query('INSERT INTO accounts (wallet) VALUES ($1) RETURNING id', [wallet]);
    const account = { id: Number(rows[0].id), wallet };

    // 0x and the token check, faked: a clean token that sells back with ~3% loss.
    let risk = { verdict: 'low', flags: [], disagreements: [] };
    dd.quickCheck = async () => risk;
    // The bundle check for young tokens (services/launches.js): an established token unless a case says otherwise.
    const launches = require('../src/services/launches');
    let launch = { young: false, risk: 'ok', detail: 'its first pool opened 90 days ago (DexScreener)' };
    launches.forTrade = async () => launch;
    const seen = [];
    require('./helpers/zeroexQuotes').install(); // 0x's firm quotes are read back (TD-1): placeholder transactions get 0x's real shape
    zeroex.setTransport(async (path, params) => {
      seen.push({ path, params });
      const selling = params.sellToken.toLowerCase();
      if (selling === USDC) {
        return { liquidityAvailable: true, sellAmount: params.sellAmount, buyAmount: '1000000', minBuyAmount: '990000', tokenMetadata: { buyToken: { buyTaxBps: '0', sellTaxBps: '0' } },
          issues: { allowance: { spender: AH } }, transaction: { to: AH, data: '0xdeadbeef', value: '0', gas: '200000' } };
      }
      return { liquidityAvailable: true, sellAmount: params.sellAmount, buyAmount: String(BigInt(params.sellAmount) === 1000000n ? 97_000_000n : 1n), minBuyAmount: '1', transaction: { to: AH, data: '0xfeed', value: '0' } };
    });

    // Over the per-trade amount is refused; raising it in settings allows it.
    await assert.rejects(proposals.propose(account, { chain: 'base', side: 'buy', token: TOKEN, amount_usd: 600 }), /over your per-trade amount of \$500/);
    await rules.saveSettings(account.id, { max_trade_usd: 1000 });

    const p = await proposals.propose(account, { chain: 'base', side: 'buy', token: TOKEN, amount_usd: 100 });
    assert.equal(p.status, 'proposed');
    assert.equal(p.plan.summary.fee.pct, 1);
    assert.deepEqual(p.plan.checks.map(c => c.check), ['per_trade_amount', 'token_risk', 'tax', 'sell_back']);
    const q = seen.find(s => s.path.endsWith('/quote'));
    assert.equal(q.params.swapFeeBps, 100);
    assert.equal(q.params.swapFeeRecipient, FEE_WALLET);
    assert.equal(q.params.swapFeeToken, USDC, 'the fee is taken in the base asset');
    assert.equal(q.params.taker, wallet);

    // If the token turns risky before approval, approval re-checks and refuses.
    risk = { verdict: 'critical', flags: [{ severity: 'critical', title: 'It could not be sold back after a buy' }] };
    await assert.rejects(proposals.approve(account, p.id), /critical risk/);
    assert.equal((await proposals.get(account, p.id)).status, 'failed');

    // A young token: a critical bundle finding stops the buy; a high one needs confirming; a check that couldn't run does too.
    risk = { verdict: 'low', flags: [], disagreements: [] };
    launch = { young: true, risk: 'block', detail: 'A bundle bought 40% at launch and has sold 80% of it.', flags: [{ severity: 'critical', title: 'A bundle bought 40% at launch and has sold 80% of it', evidence: '6 early buyers funded from 0xabc…', source: 'Block explorer and RPC' }] };
    await assert.rejects(proposals.propose(account, { chain: 'base', side: 'buy', token: TOKEN, amount_usd: 100 }), /bundle check found a critical risk: A bundle bought 40%/);
    launch = { young: true, risk: 'confirm', detail: 'A bundle bought 15% of the supply at launch.', flags: [{ severity: 'high', title: 'A bundle bought 15% of the supply at launch', evidence: '5 early buyers…', source: 'Block explorer and RPC' }] };
    await assert.rejects(proposals.propose(account, { chain: 'base', side: 'buy', token: TOKEN, amount_usd: 100 }), e => e.needsAcknowledgement && e.risks[0].title === 'A bundle bought 15% of the supply at launch');
    const young = await proposals.propose(account, { chain: 'base', side: 'buy', token: TOKEN, amount_usd: 100, acknowledge_risks: true });
    assert.deepEqual(young.plan.checks.map(c => c.check), ['per_trade_amount', 'token_risk', 'bundle', 'tax', 'sell_back']);
    assert.match(young.plan.checks.find(c => c.check === 'bundle').detail, /launch check: A bundle bought 15%/);
    launch = { young: true, risk: 'unknown', detail: 'the bundle check couldn\'t run: the explorer didn\'t answer', flags: [] };
    await assert.rejects(proposals.propose(account, { chain: 'base', side: 'buy', token: TOKEN, amount_usd: 100 }), e => e.needsAcknowledgement && /couldn't check it for a bundled launch/.test(e.message));
    launch = { young: false, risk: 'ok', detail: 'its first pool opened 90 days ago (DexScreener)' };

    // High risks need acknowledgement.
    risk = { verdict: 'high', flags: [{ id: 'upgradeable', severity: 'high', title: 'Its code can be replaced (a proxy)' }] };
    await assert.rejects(proposals.propose(account, { chain: 'base', side: 'buy', token: TOKEN, amount_usd: 100 }), e => e.needsAcknowledgement && /high risk/.test(e.message));
    const p2 = await proposals.propose(account, { chain: 'base', side: 'buy', token: TOKEN, amount_usd: 100, acknowledge_risks: true });

    const approved = await proposals.approve(account, p2.id);
    assert.equal(approved.status, 'approved');
    assert.deepEqual(approved.calls.calls.map(c => c.step), ['approve', 'swap']);
    assert.equal(approved.calls.chainId, '0x2105');

    // The wallet sends it; a hash for a transaction that didn't move the token for this wallet confirms nothing.
    const TRANSFER = ethers.id('Transfer(address,address,uint256)');
    const delivered = (to, amount, token = TOKEN, from = AH) => ({ address: token, topics: [TRANSFER, ethers.zeroPadValue(from, 32), ethers.zeroPadValue(to, 32)], data: ethers.toBeHex(amount, 32) });
    const swapOf = p => p.calls.calls.find(c => c.step === 'swap');
    const other = '0x' + 'aa'.repeat(32);
    await proposals.submitted(account, p2.id, other);
    chain.receipts[other] = { status: '0x1', logs: [] };
    await positions.tick();
    assert.equal((await proposals.get(account, p2.id)).status, 'failed');

    // Referral audit, F1: a transaction that moved the token but isn't the prepared trade (dust someone sent the
    // wallet) confirms nothing, and its planned fee counts for nothing.
    const pd = await proposals.approve(account, (await proposals.propose(account, { chain: 'base', side: 'buy', token: TOKEN, amount_usd: 100, acknowledge_risks: true })).id);
    const dust = '0x' + 'ad'.repeat(32);
    chain.receipts[dust] = { status: '0x1', logs: [delivered(wallet, 1n, TOKEN, '0x' + '77'.repeat(20))] };
    chain.txs[dust] = { from: '0x' + '77'.repeat(20), to: TOKEN, input: '0xa9059cbb' + '00'.repeat(64), value: '0x0' };
    await proposals.submitted(account, pd.id, dust);
    await positions.tick();
    const dustRow = await proposals.get(account, pd.id);
    assert.equal(dustRow.status, 'failed');
    assert.match(dustRow.error, /isn't the trade RektBull prepared/);

    const p3 = await proposals.approve(account, (await proposals.propose(account, { chain: 'base', side: 'buy', token: TOKEN, amount_usd: 100, acknowledge_risks: true })).id);
    assert.equal(p3.plan.summary.fee.recipient, FEE_WALLET);
    assert.equal(p3.plan.summary.fee.token, USDC);
    const real = '0x' + 'bb'.repeat(32);
    // Sent as the swap call itself, from the wallet; the trace shows the 1% fee in USDC paid to the fee wallet inside it.
    chain.txs[real] = { from: wallet, to: AH, input: swapOf(p3).data, value: swapOf(p3).value };
    const paidLogs = [delivered(FEE_WALLET, BigInt(p3.plan.summary.fee.raw), USDC, wallet), delivered(wallet, 1000000n)];
    chain.receipts[real] = { status: '0x1', logs: paidLogs };
    chain.traces[real] = { type: 'CALL', from: wallet, to: AH, input: swapOf(p3).data, value: swapOf(p3).value, logs: paidLogs, calls: [] };
    await proposals.submitted(account, p3.id, real, null, { approve: '0x' + 'ba'.repeat(32), swap: real });
    chain.receipts['0x' + 'ba'.repeat(32)] = { status: '0x1', logs: [] };
    chain.txs['0x' + 'ba'.repeat(32)] = { from: wallet, to: USDC, input: '0x', value: '0x0' };
    await positions.tick();
    assert.equal((await proposals.get(account, p3.id)).status, 'confirmed');
    const { rows: [paid] } = await db.query('SELECT fee_tx_hash, fee_paid_usd FROM trade_proposals WHERE id = $1', [p3.id]);
    assert.deepEqual([paid.fee_tx_hash, Number(paid.fee_paid_usd)], [real, p3.plan.summary.fee.usd], 'the fee the chain showed');
    const pos = await positions.list(account.id);
    assert.equal(pos[0].amount_raw, '1000000');
    assert.equal(pos[0].cost_usd, 100);

    // The same transaction can't confirm a second proposal (its calldata matches: the same quote here).
    const p4 = await proposals.approve(account, (await proposals.propose(account, { chain: 'base', side: 'buy', token: TOKEN, amount_usd: 100, acknowledge_risks: true })).id);
    await proposals.submitted(account, p4.id, real);
    await positions.tick();
    const again = await proposals.get(account, p4.id);
    assert.equal(again.status, 'failed');
    assert.match(again.error, /already confirmed this wallet's other trade/);
    assert.equal((await positions.list(account.id))[0].amount_raw, '1000000', 'counted once');
    await assert.rejects(proposals.submitted(account, p4.id, real, null, { nope: real }), /only an approved proposal|step_hashes/);

    // Inside a batch (a smart wallet, sent by a bundler): the trace finds the wallet's own swap call, and only the fee
    // paid inside it counts (here half of it).
    const p5 = await proposals.approve(account, (await proposals.propose(account, { chain: 'base', side: 'buy', token: TOKEN, amount_usd: 100, acknowledge_risks: true })).id);
    const batch = '0x' + 'bc'.repeat(32);
    const half = delivered(FEE_WALLET, BigInt(p5.plan.summary.fee.raw) / 2n, USDC, wallet);
    chain.txs[batch] = { from: '0x' + '44'.repeat(20), to: '0x' + '55'.repeat(20), input: '0x34fcd5be' + '00'.repeat(40) + swapOf(p5).data.slice(2) + '00'.repeat(28), value: '0x0' };
    chain.receipts[batch] = { status: '0x1', logs: [half, delivered(wallet, 5n)] };
    chain.traces[batch] = { type: 'CALL', from: '0x' + '44'.repeat(20), to: '0x' + '55'.repeat(20), value: '0x0', input: chain.txs[batch].input, calls: [
      { type: 'CALL', from: wallet, to: AH, value: '0x0', input: swapOf(p5).data, logs: [half, delivered(wallet, 5n)] }] };
    await proposals.submitted(account, p5.id, batch);
    await positions.tick();
    assert.equal((await proposals.get(account, p5.id)).status, 'confirmed');
    const { rows: [halfPaid] } = await db.query('SELECT fee_paid_usd FROM trade_proposals WHERE id = $1', [p5.id]);
    assert.equal(Number(halfPaid.fee_paid_usd), Math.round(p5.plan.summary.fee.usd * 50) / 100);

    // A sell skips the buy checks, even with a critical token: it's how you get out.
    risk = { verdict: 'critical', flags: [{ severity: 'critical', title: 'honeypot' }] };
    chain.balances[TOKEN] = 1000000n;
    const sell = await proposals.propose(account, { chain: 'base', side: 'sell', token: TOKEN, sell_fraction: 0.5 });
    assert.equal(sell.status, 'proposed');
    assert.equal(sell.plan.checks[0].check, 'sell');

    // ── A Virtuals token on its bonding curve: through 0x into VIRTUAL, then the curve (and back) ──
    const lp = require('../src/services/launchpads');
    const CURVE = '0x' + 'c0'.repeat(20);
    const VIRTUAL = lp.VIRTUAL;
    let pad = { launchpad: 'virtuals', name: 'Virtuals', state: 'curve', source: 'Virtuals\' Bonding contract onchain (tokenInfo)', curve: { buy_tax_pct: 1, sell_tax_pct: 1, progress_pct: 12.5 } };
    lp.identify = async (_c, t) => (t === CURVE ? pad : { launchpad: null });
    lp.curveBuyQuote = async (_t, v) => v * 1000n; // 1 VIRTUAL buys 1,000 tokens
    lp.curveSellQuote = async (_t, n) => n * 98n / 100n / 1000n; // and selling back loses the 2% taxes
    zeroex.setTransport(async (path, params) => {
      seen.push({ path, params });
      if (params.buyToken.toLowerCase() === VIRTUAL) {
        return { liquidityAvailable: true, sellAmount: params.sellAmount, buyAmount: String(50n * 10n ** 18n), minBuyAmount: String(495n * 10n ** 17n), // 0x's minimum at the 1% slippage asked
        issues: { allowance: { spender: AH } }, transaction: { to: AH, data: '0xc0ffee', value: '0' } };
      }
      // Selling VIRTUAL the curve sale delivers in the same batch: 0x sees no balance yet.
      return { liquidityAvailable: true, sellAmount: params.sellAmount, buyAmount: '9000000', minBuyAmount: '8910000', issues: { balance: { actual: '0', expected: params.sellAmount }, simulationIncomplete: true }, transaction: { to: AH, data: '0xbeef', value: '0' } };
    });
    // Virtuals' controls over the coin (its code, before and after graduation), read for the wallet: stubbed here, the
    // reading itself is tested in test/virtualsWarning.test.js.
    const vc = require('../src/trade/virtualsControls');
    const usual = { wallet_blocked: false, wallet_is_pool: false, buy_tax_bps: 100, sell_tax_bps: 100 };
    let reading = usual;
    vc.forWallet = async (_read, t, w) => { assert.equal(t, CURVE); assert.equal(w, wallet); if (reading instanceof Error) throw reading; return reading; };
    await assert.rejects(proposals.propose(account, { chain: 'base', side: 'buy', token: CURVE, amount_usd: 100 }),
      e => e.needsAcknowledgement && e.risks.map(r => r.id).join() === 'virtuals_controls' && /block transfers of it to any address \(its pool too, which stops sales\) and raise its tax on sales/.test(e.message) && /not a claim that Virtuals has done it/.test(e.message),
      'a Virtuals buy waits for the user to confirm Virtuals\' controls');
    const buy = await proposals.approve(account, (await proposals.propose(account, { chain: 'base', side: 'buy', token: CURVE, amount_usd: 100, acknowledge_risks: true })).id);
    assert.deepEqual(buy.plan.checks.map(c => c.check), ['launchpad', 'virtuals_controls', 'per_trade_amount', 'bundle', 'sell_back']);
    assert.deepEqual(buy.plan.checks[1].acknowledged, ['virtuals_controls']);
    assert.match(buy.plan.checks[1].detail, /isn't blocked or marked a pool; 1% tax on buys and 1% on sales, Virtuals' usual/);
    // A wallet Virtuals has blocked can't receive the coin: refused, whatever was confirmed.
    reading = { ...usual, wallet_blocked: true };
    await assert.rejects(proposals.propose(account, { chain: 'base', side: 'buy', token: CURVE, amount_usd: 100, acknowledge_risks: true }), /blocked your wallet from receiving this coin/);
    // A wallet marked a pool, or a tax above the usual: one more risk each, named by what was read.
    reading = { ...usual, wallet_is_pool: true, sell_tax_bps: 900 };
    // (Confirmed by id, as approving a proposal does: audit TD-5.)
    const prep = ack => rules.prepare({ accountId: account.id, wallet, chain: 'base', side: 'buy', token: CURVE, amountUsd: 100, acknowledgeRisks: ack });
    await assert.rejects(prep(['virtuals_controls']),
      e => e.needsAcknowledgement && e.risks.map(r => r.id).join() === 'virtuals_wallet_is_pool_100_900,virtuals_sell_tax_900' && /marked your wallet a "liquidity pool"/.test(e.message) && /tax on sales is 9%/.test(e.message));
    // A reading that fails is a risk to confirm too, saying why; the buy isn't refused for it.
    reading = new Error('rpc down');
    await assert.rejects(prep(['virtuals_controls']), e => e.needsAcknowledgement && e.risks.map(r => r.id).join() === 'virtuals_controls_unread' && /couldn't read this Virtuals coin's controls/.test(e.message));
    const unread = await proposals.propose(account, { chain: 'base', side: 'buy', token: CURVE, amount_usd: 100, acknowledge_risks: true });
    assert.deepEqual(unread.plan.checks[1], { check: 'virtuals_controls', ok: false, detail: 'couldn\'t read this coin\'s controls for your wallet (rpc down)', source: vc.SOURCE, acknowledged: ['virtuals_controls', 'virtuals_controls_unread'] });
    reading = usual;
    assert.match(buy.plan.checks[0].detail, /bonding curve \(12.5% of the way to graduating/);
    assert.equal(seen.at(-1).params.swapFeeBps, 100, 'the 1% fee is inside the 0x swap into VIRTUAL');
    assert.deepEqual(buy.calls.calls.map(c => c.step), ['approve', 'to_virtual', 'approve', 'swap']);
    assert.equal(buy.calls.confirm_step, 'swap');
    const ERC20 = new ethers.Interface(['function approve(address spender, uint256 amount)']);
    const [, , approveCurve, curveBuy] = buy.calls.calls;
    assert.equal(approveCurve.to, VIRTUAL);
    const [spender, allowance] = ERC20.decodeFunctionData('approve', approveCurve.data);
    assert.deepEqual([spender.toLowerCase(), allowance], [lp.ADDR.frouterV3, 495n * 10n ** 17n], 'VIRTUAL approved to Virtuals\' FRouterV3, for exactly what the curve buy spends');
    assert.equal(curveBuy.to, lp.ADDR.bondingV5, 'bought on Virtuals\' current curve, BondingV5');
    const b = lp.BONDING.decodeFunctionData('buy', curveBuy.data);
    assert.equal(b[0], 495n * 10n ** 17n, 'it spends the least the 0x swap delivers');
    assert.equal(b[1].toLowerCase(), CURVE);
    assert.equal(b[2], 49500n * 10n ** 18n * 99n / 100n, 'the curve\'s minimum, after your 1% slippage');

    chain.balances[CURVE] = 2000n * 10n ** 18n;
    const out = await proposals.approve(account, (await proposals.propose(account, { chain: 'base', side: 'sell', token: CURVE, sell_fraction: 1 })).id);
    assert.deepEqual(out.calls.calls.map(c => c.step), ['approve', 'swap', 'approve', 'from_virtual']);
    const [approveToken, curveSell, approveVirtual] = out.calls.calls;
    assert.equal(approveToken.to, CURVE);
    assert.equal(ERC20.decodeFunctionData('approve', approveToken.data)[0].toLowerCase(), lp.ADDR.frouterV3, 'the token is approved to Virtuals\' FRouterV3 only');
    const sl = lp.BONDING.decodeFunctionData('sell', curveSell.data);
    assert.equal(sl[0], 2000n * 10n ** 18n);
    assert.equal(sl[2], 2000n * 10n ** 18n * 98n / 100n / 1000n * 99n / 100n, 'the VIRTUAL minimum, after your 1% slippage');
    assert.equal(approveVirtual.to, VIRTUAL);
    assert.deepEqual([ERC20.decodeFunctionData('approve', approveVirtual.data)[0].toLowerCase(), ERC20.decodeFunctionData('approve', approveVirtual.data)[1]], [AH, sl[2]], 'only the VIRTUAL minimum, to 0x\'s AllowanceHolder');
    assert.equal(seen.at(-1).params.swapFeeBps, 100, 'the 1% fee is inside the 0x swap out of VIRTUAL');

    // ── Virtuals' current curve, BondingV5: its anti-sniper tax, "Project 60 days" launches, a token not open yet ──
    const v5 = { ...pad, version: 5, bonding: lp.ADDR.bondingV5, frouter: lp.ADDR.frouterV3 };
    const endsAt = new Date(Date.now() + 7 * 60000 + 5000).toISOString();
    pad = { ...v5, curve: { ...v5.curve, buy_tax_pct: 1 + 62, sell_tax_pct: 1, normal_buy_tax_pct: 1, normal_sell_tax_pct: 1, anti_sniper: { buy_pct: 62, sell_pct: 0, ends_at: endsAt, source: 'test' } } };
    await assert.rejects(proposals.propose(account, { chain: 'base', side: 'buy', token: CURVE, amount_usd: 100 }), /anti-sniper tax is running on this new token: 63% to buy and 1% to sell now, falling to 0 in about 8 minutes\. That's above your 10% limit/);
    const sellDuring = await proposals.propose(account, { chain: 'base', side: 'sell', token: CURVE, sell_fraction: 1 });
    assert.match(sellDuring.plan.checks[0].detail, /anti-sniper tax of 62% to buy and 0% to sell/, 'a sale goes ahead, saying what it pays');
    pad = { ...v5, project_60_days: true };
    // Virtuals' controls and the drain are asked in one confirmation: confirming covers only risks the user was shown.
    await assert.rejects(rules.prepare({ accountId: account.id, wallet, chain: 'base', side: 'buy', token: CURVE, amountUsd: 100 }),
      e => e.needsAcknowledgement && e.risks.map(r => r.id).join() === 'virtuals_controls,virtuals_project_60_days' && /"Project 60 days" Virtuals launch/.test(e.message) && /not a claim that Virtuals has done it/.test(e.message));
    await assert.rejects(rules.prepare({ accountId: account.id, wallet, chain: 'base', side: 'buy', token: CURVE, amountUsd: 100, acknowledgeRisks: ['virtuals_controls'] }), e => e.needsAcknowledgement && e.risks[0].id === 'virtuals_project_60_days' && /can withdraw all the money and tokens from its curve/.test(e.message));
    const confirmed = await proposals.propose(account, { chain: 'base', side: 'buy', token: CURVE, amount_usd: 100, acknowledge_risks: true });
    assert.deepEqual(confirmed.plan.checks.find(c => c.check === 'drain_risk').acknowledged, ['virtuals_project_60_days']);
    assert.deepEqual(confirmed.plan.checks.find(c => c.check === 'virtuals_controls').acknowledged, ['virtuals_controls']);
    pad = { ...v5, state: 'prelaunch' };
    await assert.rejects(proposals.propose(account, { chain: 'base', side: 'buy', token: CURVE, amount_usd: 100 }), /hasn't opened for trading yet/);

    // ── Virtuals' old curve: only sold on, through its own pair ──
    pad = { ...pad, state: 'curve', legacy: true, bonding: lp.ADDR.bonding, frouter: lp.ADDR.frouter, version: undefined };
    await assert.rejects(proposals.propose(account, { chain: 'base', side: 'buy', token: CURVE, amount_usd: 100 }), /old bonding curve.*RektBull only sells on it/);
    const oldSale = await proposals.approve(account, (await proposals.propose(account, { chain: 'base', side: 'sell', token: CURVE, sell_fraction: 1 })).id);
    assert.equal(oldSale.calls.calls[1].to, lp.ADDR.bonding, 'sold on the old Bonding');
    assert.equal(ERC20.decodeFunctionData('approve', oldSale.calls.calls[0].data)[0].toLowerCase(), lp.ADDR.frouter, 'approved to the old FRouter, its own pair');

    // A Virtuals token that graduated as its own agent token trades through 0x like any token.
    pad = { ...v5, state: 'graduated', agent_token: CURVE, curve: undefined };
    zeroex.setTransport(async (path, params) => ({ liquidityAvailable: true, sellAmount: params.sellAmount, buyAmount: params.sellToken.toLowerCase() === USDC ? '1000000' : String(BigInt(params.sellAmount) * 97n), minBuyAmount: '990000', tokenMetadata: { buyToken: { buyTaxBps: '0', sellTaxBps: '0' } }, transaction: { to: AH, data: '0xdeadbeef', value: '0' } }));
    const riskBefore = risk;
    risk = { verdict: 'low', flags: [], disagreements: [] }; // it gets the full token check, like any token
    // Graduated, Virtuals' controls still reach it: the same risk, asked with the token check's.
    await assert.rejects(proposals.propose(account, { chain: 'base', side: 'buy', token: CURVE, amount_usd: 100 }), e => e.needsAcknowledgement && e.risks.map(r => r.id).join() === 'virtuals_controls');
    reading = { ...usual, wallet_blocked: true };
    await assert.rejects(proposals.propose(account, { chain: 'base', side: 'buy', token: CURVE, amount_usd: 100, acknowledge_risks: true }), /blocked your wallet from receiving this coin/);
    reading = usual;
    const single = await proposals.propose(account, { chain: 'base', side: 'buy', token: CURVE, amount_usd: 100, acknowledge_risks: true });
    assert.ok(single.plan.checks.some(c => c.check === 'virtuals_controls' && c.ok));
    assert.ok(single.plan.checks.find(c => c.check === 'token_risk').acknowledged.includes('virtuals_controls'));
    risk = riskBefore;
    assert.match(single.plan.checks[0].detail, /graduated from its bonding curve: it trades on Uniswap now, through 0x/);

    // A graduated token is refused, naming the token that replaced it; a tampered route is never used.
    pad = { ...v5, state: 'graduated', agent_token: '0x' + 'a9'.repeat(20) };
    await assert.rejects(proposals.propose(account, { chain: 'base', side: 'buy', token: CURVE, amount_usd: 100 }), /graduated.*0xa9a9/);
    // The token that replaced it, at its own address, isn't in the curve's records: it's known by its own code
    // (AgentToken's blacklist, "pool" and tax calls), and gets the same risk and wallet read.
    const AGENT_TOKEN = '0x' + 'a9'.repeat(20);
    chain.agentTokens[AGENT_TOKEN] = true;
    const curveReading = vc.forWallet;
    const readFor = [];
    vc.forWallet = async (_read, t, w) => { readFor.push(t); assert.equal(w, wallet); return reading; };
    const riskWas = risk;
    risk = { verdict: 'low', flags: [], disagreements: [] };
    await assert.rejects(proposals.propose(account, { chain: 'base', side: 'buy', token: AGENT_TOKEN, amount_usd: 100 }), e => e.needsAcknowledgement && e.risks.map(r => r.id).join() === 'virtuals_controls');
    assert.deepEqual(readFor, [AGENT_TOKEN], 'read for the user\'s wallet');
    // Spelled "Base": the same checks, not a way round them.
    await assert.rejects(proposals.propose(account, { chain: 'Base', side: 'buy', token: AGENT_TOKEN, amount_usd: 100 }), e => e.needsAcknowledgement && e.risks.map(r => r.id).join() === 'virtuals_controls');
    reading = { ...usual, wallet_blocked: true };
    await assert.rejects(proposals.propose(account, { chain: 'base', side: 'buy', token: AGENT_TOKEN, amount_usd: 100, acknowledge_risks: true }), /blocked your wallet from receiving this coin/);
    reading = usual;
    const agentBuy = await proposals.propose(account, { chain: 'base', side: 'buy', token: AGENT_TOKEN, amount_usd: 100, acknowledge_risks: true });
    assert.ok(agentBuy.plan.checks.some(c => c.check === 'virtuals_controls' && c.ok));
    // A plain token (its node reverts AgentToken's calls) gets none of it.
    const plain = await proposals.propose(account, { chain: 'base', side: 'buy', token: TOKEN, amount_usd: 100 });
    assert.ok(!plain.plan.checks.some(c => c.check === 'virtuals_controls'), 'not a Virtuals coin, and its code says so');
    // Not known either way: the coin's code couldn't be read, or the launchpads couldn't. A risk to confirm, saying why.
    const isAgent = vc.isAgentToken;
    vc.isAgentToken = async () => { throw new Error('every endpoint failed'); };
    await assert.rejects(proposals.propose(account, { chain: 'base', side: 'buy', token: TOKEN, amount_usd: 100 }),
      e => e.needsAcknowledgement && e.risks.map(r => r.id).join() === 'virtuals_unknown' && /couldn't tell whether this is a Virtuals coin/.test(e.message) && /coin's own code couldn't be read/.test(e.risks[0].evidence));
    vc.isAgentToken = isAgent;
    const identify = lp.identify;
    lp.identify = async () => { throw new Error('every endpoint failed'); };
    await assert.rejects(proposals.propose(account, { chain: 'base', side: 'buy', token: TOKEN, amount_usd: 100 }),
      e => e.needsAcknowledgement && e.risks.map(r => r.id).join() === 'virtuals_unknown' && /launchpads couldn't be read \(every endpoint failed\)/.test(e.risks[0].evidence));
    const unsure = await proposals.propose(account, { chain: 'base', side: 'buy', token: TOKEN, amount_usd: 100, acknowledge_risks: true });
    assert.match(unsure.plan.checks.find(c => c.check === 'virtuals_controls').detail, /couldn't tell whether this is a Virtuals coin: the launchpads couldn't be read/);
    lp.identify = identify;
    risk = riskWas;
    vc.forWallet = curveReading;
    const { walletCalls: wc } = require('../src/trade/calls');
    assert.throws(() => wc({ chain: 'base', side: 'buy', token: CURVE, route: { kind: 'virtuals_curve', bonding: '0x' + 'ee'.repeat(20), frouter: lp.ADDR.frouter, virtual: VIRTUAL } }), /doesn't use/);
    assert.throws(() => wc({ chain: 'base', side: 'sell', token: CURVE, route: { kind: 'virtuals_curve', bonding: lp.ADDR.bondingV5, frouter: lp.ADDR.frouter, virtual: VIRTUAL } }), /doesn't use/, 'a contract with another\'s router');
    assert.throws(() => wc({ chain: 'base', side: 'buy', token: CURVE, route: { kind: 'virtuals_curve', bonding: lp.ADDR.bonding, frouter: lp.ADDR.frouter, virtual: VIRTUAL } }), /only sells on Virtuals' old bonding curve/);

    // ── A four.meme token on its bonding curve (BNB Chain): USDT through 0x into BNB, then the curve ──
    const NATIVE = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
    const USDT = '0x55d398326f99059ff775485246999027b3197955';
    const FM = '0x' + 'f4'.repeat(20);
    const TM2 = lp.FOURMEME.tokenManager;
    const E18 = 10n ** 18n;
    await require('../src/lib/cache').set('price:coingecko:binancecoin', 600, 300); // BNB at $600, no network
    let fm = { launchpad: 'fourmeme', name: 'four.meme', version: 2, token_manager: TM2, quote: 'bnb', quote_symbol: 'BNB', state: 'curve', source: 'four.meme\'s TokenManagerHelper3 contract onchain (getTokenInfo)', curve: { progress_pct: 3.8, graduates_at: 14.6, buy_tax_pct: 1, sell_tax_pct: 1, min_fee_wei: '0' } };
    lp.identify = async (c, t) => (c === 'bsc' && t === FM ? fm : { launchpad: null });
    lp.fourMemeBuyQuote = async (_t, funds) => ({ amount: funds * 100_000_000n / E18, msgValue: funds, manager: TM2 }); // 1 BNB buys 100M tokens
    lp.fourMemeSellQuote = async (_t, n) => { const gross = n * E18 / 100_000_000n * 98n / 99n; return { funds: gross * 99n / 100n, fee: gross / 100n }; };
    zeroex.setTransport(async (path, params) => {
      seen.push({ path, params });
      if (params.buyToken === NATIVE) return { liquidityAvailable: true, sellAmount: params.sellAmount, buyAmount: String(1616n * E18 / 10000n), minBuyAmount: String(16n * E18 / 100n), // within the 1% slippage asked
        issues: { allowance: { spender: AH } }, transaction: { to: AH, data: '0xc0ffee', value: '0' } };
      // Selling BNB the curve sale delivers in the same batch: 0x sees no balance yet.
      return { liquidityAvailable: true, sellAmount: params.sellAmount, buyAmount: '89890000000000000000', minBuyAmount: '89000000000000000000', issues: { balance: { actual: '0', expected: params.sellAmount } }, transaction: { to: AH, data: '0xbeef', value: params.sellAmount } };
    });
    // A lookup that fails on BNB Chain isn't about Virtuals, whose coins are on Base: no Virtuals confirmation.
    lp.identify = async () => { throw new Error('every endpoint failed'); };
    const riskThen = risk;
    risk = { verdict: 'low', flags: [], disagreements: [] };
    const onBsc = await proposals.propose(account, { chain: 'bsc', side: 'buy', token: FM, base: 'USDT', amount_usd: 100 }).then(p => p, e => e);
    assert.match(onBsc.message, /Your wallet holds 0 of/, 'past the risk confirmation, to the balance check');
    risk = riskThen;
    lp.identify = async (c, t) => (c === 'bsc' && t === FM ? fm : { launchpad: null });
    const fmBuy = await proposals.approve(account, (await proposals.propose(account, { chain: 'bsc', side: 'buy', token: FM, base: 'USDT', amount_usd: 100 })).id);
    assert.deepEqual(fmBuy.plan.checks.map(c => c.check), ['launchpad', 'per_trade_amount', 'bundle', 'sell_back']);
    assert.match(fmBuy.plan.checks[0].detail, /four\.meme token on its bonding curve \(3\.8% sold; it graduates to PancakeSwap at 14\.6 BNB/);
    assert.deepEqual([seen.at(-1).params.sellToken, seen.at(-1).params.buyToken, seen.at(-1).params.swapFeeBps, seen.at(-1).params.swapFeeToken], [USDT, NATIVE, 100, USDT], 'the 1% fee is inside the 0x swap into BNB, in USDT');
    assert.deepEqual(fmBuy.calls.calls.map(c => c.step), ['approve', 'to_bnb', 'swap']);
    assert.equal(fmBuy.calls.confirm_step, 'swap');
    const fmCurveBuy = fmBuy.calls.calls[2];
    assert.deepEqual([fmCurveBuy.to, BigInt(fmCurveBuy.value)], [TM2, 16n * E18 / 100n], 'four.meme\'s TokenManager2, sent exactly the least BNB the swap delivers');
    const fb = lp.TOKEN_MANAGER.decodeFunctionData('buyTokenAMAP', fmCurveBuy.data);
    assert.deepEqual([fb[0].toLowerCase(), fb[1], fb[2]], [FM, 16n * E18 / 100n, 16_000_000n * 99n / 100n], 'its token, that BNB, and the curve\'s minimum after 1% slippage');

    // Paid in BNB: no swap to carry the fee, so 99% buys on the curve and 1% is its own transfer to the fee wallet, after the buy.
    await assert.rejects(proposals.propose(account, { chain: 'bsc', side: 'buy', token: FM, base: 'BNB', amount_usd: 60 }), /holds 0\.0 BNB of the 0\.1 BNB this buy needs/);
    chain.native = 2n * E18;
    const nb = seen.length;
    const bnbBuy = await proposals.approve(account, (await proposals.propose(account, { chain: 'bsc', side: 'buy', token: FM, base: 'BNB', amount_usd: 60 })).id); // $60 at $600 = 0.1 BNB
    assert.equal(seen.length, nb, 'no 0x swap for a buy paid in BNB');
    assert.deepEqual(bnbBuy.calls.calls.map(c => c.step), ['swap', 'fee']);
    const [bnbCurveBuy, bnbFee] = bnbBuy.calls.calls;
    assert.deepEqual([bnbCurveBuy.to, BigInt(bnbCurveBuy.value)], [TM2, E18 / 10n * 99n / 100n], '99% of the BNB to four.meme\'s TokenManager2');
    const bb = lp.TOKEN_MANAGER.decodeFunctionData('buyTokenAMAP', bnbCurveBuy.data);
    assert.deepEqual([bb[1], bb[2]], [E18 / 10n * 99n / 100n, 9_900_000n * 99n / 100n], 'that BNB, and the minimum after 1% slippage');
    assert.deepEqual([bnbFee.to, BigInt(bnbFee.value), bnbFee.data], [FEE_WALLET, E18 / 10n / 100n, '0x'], '1% of the BNB, a plain transfer to the fee wallet, after the buy');
    assert.deepEqual([bnbBuy.plan.summary.fee.asset, bnbBuy.plan.summary.fee.pct, bnbBuy.plan.summary.fee.usd], ['BNB', 1, 0.6]);
    assert.match(bnbBuy.plan.summary.fee.taken_by, /separate transfer/);
    await assert.rejects(proposals.propose(account, { chain: 'bsc', side: 'buy', token: FM, base: 'WBNB', amount_usd: 60 }), /pay with BNB, USDT or USDC/);
    const bnbPlan = { chain: 'bsc', side: 'buy', token: FM, wallet, quote: {}, route: { kind: 'fourmeme_curve', token_manager: TM2, pay: 'bnb', funds: '990', min_out: '1', fee_bps: 100, fee_amount: '10', fee_recipient: FEE_WALLET } };
    assert.equal(wc(bnbPlan).calls.length, 2);
    assert.throws(() => wc({ ...bnbPlan, route: { ...bnbPlan.route, fee_recipient: '0x' + 'ba'.repeat(20) } }), /fee RektBull doesn't charge/);
    assert.throws(() => wc({ ...bnbPlan, route: { ...bnbPlan.route, fee_amount: '11' } }), /fee RektBull doesn't charge/, 'more than 1% of the total');

    // Selling for BNB: four.meme's own contract pays RektBull's 1% from the sale, in the same call.
    chain.balances[FM] = 32_000_000n * E18 + 123n; // not a whole multiple of 10^9 units: the sale is rounded down to one (four.meme refuses others)
    let n = seen.length;
    const fmSell = await proposals.approve(account, (await proposals.propose(account, { chain: 'bsc', side: 'sell', token: FM, base: 'BNB', sell_fraction: 0.5 })).id);
    assert.equal(seen.length, n, 'no 0x swap for a sale into BNB');
    assert.deepEqual(fmSell.calls.calls.map(c => c.step), ['approve', 'swap']);
    const [fmApprove, fmCurveSell] = fmSell.calls.calls;
    assert.deepEqual([fmApprove.to, ERC20.decodeFunctionData('approve', fmApprove.data)[0].toLowerCase(), ERC20.decodeFunctionData('approve', fmApprove.data)[1]], [FM, TM2, 16_000_000n * E18], 'half the holding, approved to TokenManager2 only');
    const fs = lp.TOKEN_MANAGER.decodeFunctionData('sellToken(uint256,address,uint256,uint256,uint256,address)', fmCurveSell.data);
    const est = await lp.fourMemeSellQuote(FM, 16_000_000n * E18);
    assert.deepEqual([fs[0], fs[1].toLowerCase(), fs[2], fs[3], fs[4], fs[5].toLowerCase()], [0n, FM, 16_000_000n * E18, est.funds * 99n / 100n, 100n, FEE_WALLET], 'the BNB minimum after 1% slippage, and a 1% fee to RektBull\'s fee wallet');
    assert.deepEqual([fmSell.plan.summary.fee.asset, fmSell.plan.summary.fee.pct], ['BNB', 1]);
    const sure = BigInt(fmSell.plan.summary.min_buy_amount);
    assert.ok(sure < est.funds * 99n / 100n - est.funds * 99n / 100n / 100n, 'what the wallet is sure to get is the minimum less the most the fee can be');

    // Selling for USDT: the same sale, then the BNB swapped through 0x with no second fee.
    n = seen.length;
    const fmSellUsdt = await proposals.approve(account, (await proposals.propose(account, { chain: 'bsc', side: 'sell', token: FM, base: 'USDT', sell_fraction: 0.5 })).id);
    assert.deepEqual(fmSellUsdt.calls.calls.map(c => c.step), ['approve', 'swap', 'from_bnb']);
    const toUsdt = seen.at(-1).params;
    assert.deepEqual([toUsdt.sellToken, toUsdt.buyToken, toUsdt.swapFeeBps, BigInt(toUsdt.sellAmount)], [NATIVE, USDT, undefined, sure], 'no fee on the 0x leg; it sells only the BNB the sale is sure to deliver');
    assert.equal(seen.length - n, 2, 'one quote on proposing, one on approving');
    assert.equal(BigInt(fmSellUsdt.calls.calls[2].value), sure);

    // Not traded: priced in another token, an older four.meme contract, or a tampered route.
    fm = { ...fm, quote: '0x' + '20'.repeat(20), quote_symbol: 'QQQB' };
    await assert.rejects(proposals.propose(account, { chain: 'bsc', side: 'buy', token: FM, base: 'USDT', amount_usd: 100 }), /priced in QQQB, not BNB/);
    fm = { ...fm, quote: 'bnb', quote_symbol: 'BNB', version: 1, token_manager: '0xec4549cadce5da21df6e6422d448034b5233bfbc' };
    await assert.rejects(proposals.propose(account, { chain: 'bsc', side: 'sell', token: FM, base: 'BNB' }), /older four\.meme contract/);
    const fmPlan = { chain: 'bsc', side: 'sell', token: FM, wallet, quote: {}, route: { kind: 'fourmeme_curve', token_manager: TM2, amount: '1000000000', min_funds: '1', fee_bps: 100, fee_recipient: FEE_WALLET } };
    assert.equal(wc(fmPlan).calls.length, 2);
    assert.throws(() => wc({ ...fmPlan, route: { ...fmPlan.route, amount: '1000000001' } }), /whole multiples of 10\^9/, 'four.meme would refuse it (GW)');
    assert.throws(() => wc({ ...fmPlan, route: { ...fmPlan.route, token_manager: '0x' + 'ee'.repeat(20) } }), /doesn't use/);
    assert.throws(() => wc({ ...fmPlan, route: { ...fmPlan.route, fee_recipient: '0x' + 'ba'.repeat(20) } }), /fee RektBull doesn't charge/);
    assert.throws(() => wc({ ...fmPlan, route: { ...fmPlan.route, fee_bps: 500 } }), /fee RektBull doesn't charge/);

    // A four.meme token that graduated trades on PancakeSwap through 0x, with the full token check.
    risk = { verdict: 'low', flags: [], disagreements: [] };
    fm = { ...fm, version: 2, token_manager: TM2, state: 'graduated', curve: undefined };
    zeroex.setTransport(async (path, params) => { seen.push({ path, params }); const out = String(BigInt(params.sellAmount) * 99n / 100n); return { liquidityAvailable: true, sellAmount: params.sellAmount, buyAmount: out, minBuyAmount: out, transaction: { to: AH, data: '0xd00d', value: '0' } }; });
    const grad = await proposals.propose(account, { chain: 'bsc', side: 'buy', token: FM, base: 'USDT', amount_usd: 50 });
    assert.deepEqual(grad.plan.checks.map(c => c.check), ['launchpad', 'per_trade_amount', 'token_risk', 'tax', 'sell_back']);
    assert.match(grad.plan.checks[0].detail, /graduated .* PancakeSwap, through 0x/);

    // ── One click (Trade desk, stage 1): preview before the click, then the checked trade in one step ──
    let buyOut = 1000000n;
    zeroex.setTransport(async (path, params) => {
      seen.push({ path, params });
      if (params.sellToken.toLowerCase() === USDC) {
        return { liquidityAvailable: true, sellAmount: params.sellAmount, buyAmount: String(buyOut), minBuyAmount: String(buyOut * 99n / 100n), tokenMetadata: { buyToken: { buyTaxBps: '0', sellTaxBps: '0' } },
          issues: { allowance: { spender: AH } }, transaction: { to: AH, data: '0xdeadbeef', value: '0', gas: '200000' } };
      }
      return { liquidityAvailable: true, sellAmount: params.sellAmount, buyAmount: String(BigInt(params.sellAmount) * 97n), minBuyAmount: '1', transaction: { to: AH, data: '0xfeed', value: '0' } };
    });
    const count = async () => Number((await db.query('SELECT count(*) FROM trade_proposals WHERE account_id = $1', [account.id])).rows[0].count);
    const before = await count();
    const pv = await proposals.preview(account, { chain: 'base', side: 'buy', token: TOKEN, amount_usd: 100 });
    assert.equal(await count(), before, 'a preview stores nothing');
    assert.deepEqual(pv.plan.checks.map(c => c.check), ['per_trade_amount', 'token_risk', 'tax', 'sell_back']);
    assert.deepEqual({ ...pv.seen, quoted_at: undefined }, { chain: 'base', side: 'buy', token: TOKEN, base: 'USDC', sell_amount: '100000000', buy_amount: '1000000', min_buy_amount: '990000', quoted_at: undefined });

    // The trade on that preview: approved at once, with its wallet calls. Its firm quote gets a little less than the
    // preview did (still within what was shown).
    seen.length = 0;
    buyOut = 995000n;
    // Sent as "Base" on a preview that names it "base": the same trade, as inputOf names it.
    const one = await proposals.trade(account, { chain: 'Base', side: 'buy', token: TOKEN, amount_usd: 100, seen: pv.seen });
    buyOut = 1000000n;
    assert.equal(one.status, 'approved');
    assert.deepEqual(one.calls.calls.map(c => c.step), ['approve', 'swap']);
    assert.equal(one.plan.one_click, true);
    assert.equal(one.plan.timing.previewed, true);
    assert.ok(one.plan.timing.total_ms >= 0);
    // The sale back is priced on exactly what this quote gets (995,000), not on an estimate from the preview's amount:
    // no estimate stands for every token (#249 review, a sale with a fixed cost).
    assert.deepEqual(seen.map(s => [s.path.split('/').pop(), s.params.sellAmount]).sort(), [['price', '995000'], ['quote', '100000000']]);
    // Each check's own time is kept with the trade (the admin's click speed), the reads side by side included.
    for (const step of ['settings', 'base_price', 'fee_wallet', 'launchpad', 'token_check', 'bundle_check', 'quote', 'sell_back', 'network_fee']) {
      assert.ok(Number.isInteger(one.plan.timing.steps[step]) && one.plan.timing.steps[step] >= 0, `${step}: ${JSON.stringify(one.plan.timing.steps)}`);
    }
    // The page says how long the click took to reach the wallet, and its own times: only known keys, as numbers.
    await proposals.submitted(account, one.id, '0x' + 'c1'.repeat(32), 840, null, { checks_ms: 610.4, guard_ms: 95, extra: 5, bad: 'x' });
    const sent = (await proposals.get(account, one.id)).plan.timing;
    assert.equal(sent.click_to_prompt_ms, 840);
    assert.deepEqual(sent.page, { checks_ms: 610, guard_ms: 95 });
    // Times that aren't times are dropped (none over 10 minutes, none below 0).
    const pv2 = await proposals.preview(account, { chain: 'base', side: 'buy', token: TOKEN, amount_usd: 100 });
    const t2 = await proposals.trade(account, { chain: 'base', side: 'buy', token: TOKEN, amount_usd: 100, seen: pv2.seen });
    // An object that can't be turned into a number (toString isn't a function) is dropped too: a measurement never
    // stops the submission from being recorded (#249 review).
    await proposals.submitted(account, t2.id, '0x' + 'c2'.repeat(32), { toString: 1 }, null, { checks_ms: -1, guard_ms: 11 * 60 * 1000, extra: { valueOf: 2 } });
    const t2r = await proposals.get(account, t2.id);
    const t2t = t2r.plan.timing;
    assert.equal(t2r.status, 'submitted', 'recorded as sent');
    assert.equal(t2t.click_to_prompt_ms, undefined);
    assert.deepEqual(t2t.page, {});
    const pv3 = await proposals.preview(account, { chain: 'base', side: 'buy', token: TOKEN, amount_usd: 100 });
    const t3 = await proposals.trade(account, { chain: 'base', side: 'buy', token: TOKEN, amount_usd: 100, seen: pv3.seen });
    await proposals.submitted(account, t3.id, '0x' + 'c3'.repeat(32), '512', null, { checks_ms: { toString: 1 }, guard_ms: [1, 2] });
    const t3r = await proposals.get(account, t3.id);
    assert.deepEqual([t3r.status, t3r.plan.timing.click_to_prompt_ms, t3r.plan.timing.page], ['submitted', 512, {}], 'a string of digits counts; objects and arrays are dropped');
    // The admin dashboard's click speed: by chain, medians and the 95th percentile, and each check's own.
    const speed = await require('../src/admin/dashboard').clickSpeed(1);
    const base = speed.chains.find(c => c.chain === 'base');
    assert.ok(base.trades >= 2 && base.on_a_preview >= 2, JSON.stringify(base));
    assert.equal(base.click_to_wallet_p50, 676, 'the median of the two trades that said how long they took (840 and 512)');
    assert.equal(base.guard_p50, 95);
    assert.ok(base.steps.some(x => x.step === 'quote' && x.n >= 2), JSON.stringify(base.steps));
    assert.match(speed.source, /trade_proposals\.plan\.timing/);

    // A preview over 30 seconds old isn't traded on; nor one of another trade; nor a garbled one.
    const old = { ...pv.seen, quoted_at: new Date(Date.now() - 31000).toISOString() };
    await assert.rejects(proposals.trade(account, { chain: 'base', side: 'buy', token: TOKEN, amount_usd: 100, seen: old }), e => e.status === 409 && e.code === 'preview_stale');
    await assert.rejects(proposals.trade(account, { chain: 'base', side: 'sell', token: TOKEN, sell_fraction: 1, seen: pv.seen }), e => e.status === 400 && /different trade/.test(e.message));
    await assert.rejects(proposals.trade(account, { chain: 'base', side: 'buy', token: TOKEN, amount_usd: 100, seen: { ...pv.seen, min_buy_amount: '1e6' } }), e => e.status === 400);

    // The price moved past the preview's worst case: refused, and nothing is stored.
    const fresh = (await proposals.preview(account, { chain: 'base', side: 'buy', token: TOKEN, amount_usd: 100 })).seen;
    buyOut = 980000n; // below the preview's minimum of 990,000
    const stored = await count();
    await assert.rejects(proposals.trade(account, { chain: 'base', side: 'buy', token: TOKEN, amount_usd: 100, seen: fresh }), e => e.isTradeBlocked && e.code === 'price_moved');
    assert.equal(await count(), stored);
    // Within it, the trade goes ahead; a preview of another amount counts by its rate.
    buyOut = 995000n;
    assert.equal((await proposals.trade(account, { chain: 'base', side: 'buy', token: TOKEN, amount_usd: 50, seen: fresh })).status, 'approved');
    // With a preview or without, the sale back is priced on exactly what this quote gets, never on an estimate from
    // the preview's amount (#249 review, a sale with a fixed cost): more tokens than the preview, and its answer is the
    // check's. A sale back that can't be priced (0x timing out on it) stops the trade: the check couldn't run.
    const early3 = await proposals.preview(account, { chain: 'base', side: 'buy', token: TOKEN, amount_usd: 100 });
    buyOut = 1030000n;
    seen.length = 0;
    assert.equal((await proposals.trade(account, { chain: 'base', side: 'buy', token: TOKEN, amount_usd: 100, seen: early3.seen })).status, 'approved');
    assert.deepEqual(seen.map(s => [s.path.split('/').pop(), s.params.sellAmount]).sort(), [['price', '1030000'], ['quote', '100000000']]);
    const realZx = zeroex.setTransport(async (path, params) => {
      if (params.sellToken.toLowerCase() !== USDC) throw new Error('0x timed out (test)');
      return realZx(path, params);
    });
    const before3 = await count();
    await assert.rejects(proposals.trade(account, { chain: 'base', side: 'buy', token: TOKEN, amount_usd: 100, seen: early3.seen }), /timed out/);
    assert.equal(await count(), before3, 'nothing stored');
    zeroex.setTransport(realZx);
    buyOut = 995000n;
    // No preview at all: every check still runs, in order, and the sale back is priced after the quote.
    seen.length = 0;
    const blind = await proposals.trade(account, { chain: 'base', side: 'buy', token: TOKEN, amount_usd: 100 });
    assert.equal(blind.plan.timing.previewed, false);
    assert.deepEqual(seen.map(s => [s.path.split('/').pop(), s.params.sellAmount]), [['quote', '100000000'], ['price', '995000']]);

    // Running the checks at once doesn't change which one is named: a critical token is refused for
    // that, even when 0x has no route for it either.
    risk = { verdict: 'critical', flags: [{ severity: 'critical', title: 'It could not be sold back after a buy' }] };
    zeroex.setTransport(async () => ({ liquidityAvailable: false }));
    await assert.rejects(proposals.trade(account, { chain: 'base', side: 'buy', token: TOKEN, amount_usd: 100 }), /token check found a critical risk/);
    risk = { verdict: 'low', flags: [], disagreements: [] };
    await assert.rejects(proposals.trade(account, { chain: 'base', side: 'buy', token: TOKEN, amount_usd: 100 }), /no liquidity/);

    // The one-click buttons: the user's own, sorted, at most four of each, sells at most 100%.
    assert.deepEqual((await rules.settingsFor(account.id)).buy_presets_usd, [25, 50, 100]);
    const saved = await rules.saveSettings(account.id, { buy_presets_usd: [250, 10, 10, 75.5], sell_presets_pct: [100, 33] });
    assert.deepEqual([saved.buy_presets_usd, saved.sell_presets_pct], [[10, 75.5, 250], [33, 100]]);
    assert.deepEqual((await rules.settingsFor(account.id)).sell_presets_pct, [33, 100]);
    assert.equal((await rules.settingsFor(account.id)).max_trade_usd, 1000, 'saving presets leaves the other settings as they were');
    await assert.rejects(rules.saveSettings(account.id, { sell_presets_pct: [150] }), /at most 100/);
    await assert.rejects(rules.saveSettings(account.id, { buy_presets_usd: [1, 2, 3, 4, 5] }), /1 to 4/);
    await assert.rejects(rules.saveSettings(account.id, { buy_presets_usd: [] }), /1 to 4/);
    await assert.rejects(rules.saveSettings(account.id, { buy_presets_usd: [-5] }), /above 0/);

    // ── Protected sending: the speed setting, and the fee a one-click trade carries for the wallet ──
    assert.equal((await rules.settingsFor(account.id)).send_speed, 'standard', 'the wallet chooses the fee unless the user says otherwise');
    await assert.rejects(rules.saveSettings(account.id, { send_speed: 'warp' }), /standard, fast or fastest/);
    assert.equal((await rules.saveSettings(account.id, { send_speed: 'fast' })).send_speed, 'fast');
    assert.deepEqual((await rules.settingsFor(account.id)).buy_presets_usd, [10, 75.5, 250], 'saving the speed leaves the rest as it was');
    zeroex.setTransport(async (path, params) => (params.sellToken.toLowerCase() === USDC
      ? { liquidityAvailable: true, sellAmount: params.sellAmount, buyAmount: '1000000', minBuyAmount: '990000', tokenMetadata: { buyToken: { buyTaxBps: '0', sellTaxBps: '0' } }, issues: { allowance: { spender: AH } }, transaction: { to: AH, data: '0xdeadbeef', value: '0', gas: '200000' } }
      : { liquidityAvailable: true, sellAmount: params.sellAmount, buyAmount: String(BigInt(params.sellAmount) * 97n), minBuyAmount: '1', transaction: { to: AH, data: '0xfeed', value: '0' } }));
    const feesMod = require('../src/trade/fees');
    const realSuggest = feesMod.suggest;
    const askedFees = [];
    feesMod.suggest = async (chain, speed) => { askedFees.push([chain, speed]); return { speed, max_fee_per_gas: '0x2540be400', max_priority_fee_per_gas: '0x3b9aca00', base_fee_per_gas: '0x12a05f200' }; };
    const fastTrade = await proposals.trade(account, { chain: 'base', side: 'buy', token: TOKEN, amount_usd: 50 });
    assert.deepEqual(askedFees, [['base', 'fast']]);
    assert.equal(fastTrade.fees.max_priority_fee_per_gas, '0x3b9aca00', 'the wallet is offered the fee for the user\'s speed');
    assert.equal((await proposals.get(account, fastTrade.id)).plan.fees.speed, 'fast', 'and it\'s kept with the trade');
    feesMod.suggest = async () => { throw new Error('the node didn\'t answer'); };
    const noFee = await proposals.trade(account, { chain: 'base', side: 'buy', token: TOKEN, amount_usd: 50 });
    assert.equal(noFee.status, 'approved', 'a fee that couldn\'t be read never stops a trade');
    assert.match(noFee.fees.none, /couldn't be read from base \(the node didn't answer\), so your wallet chooses it/);
    feesMod.suggest = realSuggest;
    await rules.saveSettings(account.id, { send_speed: 'standard' });
    await db.getPool().end();
  });
});
