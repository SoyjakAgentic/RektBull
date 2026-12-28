/**
 * Approve-each trades: RektBull proposes, the user's own wallet signs.
 *
 *   propose  -> every check runs on an indicative basis and the plan is shown;
 *   approve  -> every check runs again on a fresh firm quote (as in Soyjak:
 *               prices move), and the wallet calls are built;
 *   submit   -> the user's wallet sent them; the trade service confirms the
 *               transaction onchain and records the position.
 *
 * One click (Trade desk, stage 1) shortens the first two steps:
 *   preview  -> every check and a firm quote, stored nowhere: what the page
 *               shows as soon as a token is chosen;
 *   trade    -> every check runs again on a fresh quote and the wallet calls
 *               come back at once (an approved proposal). Given the preview
 *               the user saw, under 30 seconds old, the trade is refused if
 *               it would now get less than that preview's minimum: what the
 *               user was shown as the worst case still holds when they sign.
 *
 * Trading is only ever from the signed-in wallet: a session for one wallet
 * can't propose trades for another.
 */
const crypto = require('crypto');
const db = require('../config/db');
const rules = require('./rules');
const { steps } = require('../lib/steps');
const solana = require('./solana');
const { walletCalls: evmCalls } = require('./calls');

const isSolana = chain => String(chain || '').toLowerCase() === 'solana';
// Where a buy can carry exits: Solana (the order program, in the same transaction) and BNB Chain and Base (the Meme Router).
const EXIT_CHAINS = new Set(['solana', 'base', 'bsc']);
/** Every check and a firm quote: Solana trades in trade/solana.js, the rest in rules.js (with exits from memeOrders.js). */
const prepare = async x => {
  if (isSolana(x.chain)) return solana.prepare(x);
  const p = await rules.prepare(x);
  if (p.side === 'buy' && x.exits) await withEvmExits(p, x);
  return p;
};

/**
 * Exits with a buy on BNB Chain or Base (trade/memeOrders.js exitsForBuy): orders the wallet signs right after it
 * sends the buy, with their approval in the buy's own batch. They never stop the buy: when they can't be added,
 * the plan says why.
 */
async function withEvmExits(p, x) {
  let plan;
  try {
    plan = await require('./memeOrders').exitsForBuy({
      accountId: x.accountId, owner: p.wallet, chain: p.chain, token: p.token, minOut: p.summary.min_buy_amount, buyAmount: p.summary.buy_amount,
      valueUsd: p.valueUsd, taxBps: p.quote?.taxBps || 0, exits: x.exits, settings: await rules.settingsFor(x.accountId),
    });
  } catch (err) {
    require('../config/logger').warn('trade: exits not prepared', { chain: p.chain, token: p.token, error: err.message });
    plan = { off: err.isTradeBlocked ? err.message.replace(/\.$/, '') : `they couldn't be prepared just now (${err.message})` };
  }
  if (!plan) return;
  if (plan.off) { p.summary.exits = { none: `No exits were added: ${plan.off}` }; return; }
  p.summary.exits = plan.summary;
  p.memeExits = plan;
  p.checks.push({ check: 'exits', ok: true, detail: `${plan.orders.map(o => o.kind_name.toLowerCase()).join(' and ')} for the coins the buy is sure to bring, checked against the router's own hash`, source: `the Meme Router on ${plan.summary.chain_label} (hashOrder)` });
}

/** What the wallet signs: EVM calls (with exits, the router's approval after the swap), or one Solana transaction. */
const walletCalls = p => {
  if (p.chain === 'solana') {
    return {
      chain: 'solana', transaction: p.solana.transaction, last_valid_block_height: p.solana.last_valid_block_height, bytes: p.solana.bytes, ...(p.solana.setup ? { setup: p.solana.setup } : {}),
      // With the user's tip: the wallet signs only, and RektBull sends it to the routes it tips (sendSigned).
      ...(p.solana.tips?.length ? { private: { tips: p.solana.tips } } : {}),
    };
  }
  const calls = evmCalls(p);
  if (p.memeExits?.approve) calls.calls.push(p.memeExits.approve);
  return calls;
};
/** The wallet a trade on this chain is made from. */
const walletFor = (account, chain) => (isSolana(chain) ? account.solana_wallet : account.wallet);

const APPROVE_WINDOW_MINUTES = 30; // a proposal not approved by then expires
const PREVIEW_MAX_AGE_MS = 30 * 1000; // one click trades on a preview at most this old
const json = v => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x));

function present(row) {
  return {
    id: row.id, status: row.status, chain: row.chain, side: row.side, token: row.token, base: row.base,
    amount_usd: row.amount_usd === null ? null : Number(row.amount_usd),
    sell_fraction: row.sell_fraction === null ? null : Number(row.sell_fraction),
    plan: row.plan, calls: row.status === 'approved' ? row.calls : undefined,
    tx_hash: row.tx_hash, error: row.error,
    created_at: row.created_at, approved_at: row.approved_at, submitted_at: row.submitted_at, finished_at: row.finished_at,
  };
}

const { acknowledgedIn, riskIdsOf } = require('./rules');
const planView = p => ({ summary: p.summary, checks: p.checks, value_usd: p.valueUsd });

const inputOf = (account, input) => ({
  accountId: account.id, wallet: walletFor(account, input.chain), chain: String(input.chain || '').toLowerCase(), side: input.side, token: input.token,
  base: input.base, amountUsd: input.amount_usd, sellFraction: input.sell_fraction,
  // The risks confirmed, by id (rules.riskIdsOf): one-click, preview and proposing alike, as approving takes them.
  acknowledgeRisks: riskIdsOf(input.acknowledge_risks),
  // "Snipe now" (Solana only): the buy goes before the risk checks, once the user has confirmed it (trade/solana.js).
  snipe: isSolana(input.chain) && input.side === 'buy' && !!input.snipe,
  // The wallet can sign a Solana transaction without sending it: the user's tip can go in (trade/solana.js tipsOf).
  signOnly: isSolana(input.chain) && !!input.sign_only,
  // Exits with a buy: on Solana in the same transaction (trade/solana.js); on BNB Chain and Base, Meme Router orders.
  exits: EXIT_CHAINS.has(String(input.chain || '').toLowerCase()) && input.side === 'buy' && input.exits && typeof input.exits === 'object' ? exitsOf(input.exits) : null,
});
const exitsOf = e => ({
  stop_loss: !!e.stop_loss, take_profit: !!e.take_profit,
  // A copy of a followed wallet's buy: its stop-loss also sells when that wallet sells (checked as followed later).
  ...(e.stop_loss && typeof e.copy_wallet === 'string' && /^(0x[0-9a-fA-F]{40}|[1-9A-HJ-NP-Za-km-z]{32,44})$/.test(e.copy_wallet) ? { copy_wallet: e.copy_wallet } : {}),
  ...Object.fromEntries(['stop_pct', 'floor_pct', 'take_pct', 'slippage_pct', 'days'].filter(k => e[k] !== undefined && e[k] !== null && e[k] !== '').map(k => [k, Number(e[k])])),
});
/**
 * The exits placed with a trade, recorded once it's made: they open when the transaction lands. On BNB Chain and
 * Base, the orders the page asks the wallet to sign next ([] when there are none).
 */
async function recordExits(account, p, tradeId) {
  if (p.exits?.length) await require('./solanaOrders').recordExits(account.id, p.exits);
  return p.memeExits ? require('./memeOrders').recordExits(account.id, tradeId, p.memeExits) : [];
}

/**
 * Every check on a firm quote, for the page to show before the click. Nothing
 * is stored; `seen` is what to send back with the trade.
 */
async function preview(account, input) {
  const p = await prepare(inputOf(account, input));
  const quotedAt = new Date().toISOString();
  return {
    chain: p.chain, side: p.side, token: p.token, base: p.base,
    plan: planView(p), quoted_at: quotedAt,
    seen: { chain: p.chain, side: p.side, token: p.token, base: p.base, sell_amount: p.summary.sell_amount, buy_amount: p.summary.buy_amount, min_buy_amount: p.summary.min_buy_amount, quoted_at: quotedAt },
  };
}

const digits = v => /^\d+$/.test(String(v ?? ''));

/** The preview a one-click trade was made on: checked for shape and age, or null if none was sent. */
function seenPreview(input) {
  const s = input.seen;
  if (s === undefined || s === null) return null;
  const quotedAt = Date.parse(s.quoted_at);
  if (!digits(s.sell_amount) || !digits(s.buy_amount) || !digits(s.min_buy_amount) || BigInt(s.sell_amount) === 0n || !Number.isFinite(quotedAt)) {
    throw Object.assign(new Error('seen must be the preview the trade was made on, as /v1/trading/preview returned it'), { status: 400 });
  }
  // Solana mints are case-sensitive; EVM addresses aren't.
  const sameToken = isSolana(input.chain) ? String(s.token || '') === String(input.token || '') : String(s.token || '').toLowerCase() === String(input.token || '').toLowerCase();
  const same = String(s.chain).toLowerCase() === String(input.chain || '').toLowerCase() && String(s.side) === String(input.side) && sameToken; // chains as inputOf names them
  if (!same) throw Object.assign(new Error('seen is a preview of a different trade'), { status: 400 });
  if (Date.now() - quotedAt > PREVIEW_MAX_AGE_MS) {
    throw Object.assign(new Error('The price you saw is over 30 seconds old. Look at the new one, then click again.'), { status: 409, code: 'preview_stale' });
  }
  return { ...s, base: String(s.base || '').toUpperCase() };
}

/**
 * One click: every check on a fresh quote, and the wallet calls at once, as an
 * approved proposal. Refused if it would now get less, for what it spends, than
 * the minimum of the preview the user saw.
 */
async function trade(account, input) {
  const seen = seenPreview(input);
  const timer = steps();
  // The fee to offer the wallet, by the user's speed setting, read alongside the checks; a fee that couldn't be read
  // leaves it to the wallet, saying why. On Solana the priority fee is already in the transaction (trade/solana.js).
  const chainIn = String(input.chain || '').toLowerCase();
  const feesRead = isSolana(chainIn) ? null : timer.time('network_fee', rules.settingsFor(account.id)
    .then(({ send_speed: speed }) => require('./fees').suggest(chainIn, speed)
      .catch(err => ({ speed, none: `The fee couldn't be read from ${chainIn} (${err.message}), so your wallet chooses it.` }))));
  feesRead?.catch(() => {}); // awaited below, once the checks have passed; a refusal before then leaves it unread
  const p = await prepare({ ...inputOf(account, input), seen, timer });
  if (seen && seen.base === p.base) {
    // Compared as rates (what's received per unit spent), so a preview of another amount still counts.
    const now = BigInt(p.summary.buy_amount) * BigInt(seen.sell_amount);
    const worst = BigInt(seen.min_buy_amount) * BigInt(p.summary.sell_amount);
    if (now < worst) {
      throw Object.assign(new rules.TradeBlocked('The price moved past the worst case you were shown. Look at the new price, then click again.'), { code: 'price_moved' });
    }
  }
  const calls = walletCalls(p);
  const fees = p.chain === 'solana' ? p.summary.priority_fee : await feesRead;
  // The server's whole time, the network fee read included (it may finish after prepare).
  const { total_ms: totalMs, steps: took } = timer.view();
  const timing = { total_ms: totalMs, previewed: !!seen, steps: took };
  const { rows } = await db.query(
    `INSERT INTO trade_proposals (id, account_id, wallet, chain, side, token, base, amount_usd, sell_fraction, plan, calls, status, approved_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'approved', now()) RETURNING *`,
    [crypto.randomUUID(), account.id, p.wallet, p.chain, p.side, p.token, p.base, p.side === 'buy' ? p.valueUsd : null, p.sellFraction || null,
      json({ ...planView(p), acknowledged_risks: acknowledgedIn(p.checks), snipe: !!inputOf(account, input).snipe, sell_amount: p.quote.sellAmount, expected_buy: p.quote.buyAmount, one_click: true, timing, fees }), json(calls)],
  );
  const exitOrders = await recordExits(account, p, rows[0].id);
  return { ...present(rows[0]), fees, ...(exitOrders.length ? { exit_orders: exitOrders } : {}) };
}

async function propose(account, input) {
  const p = await prepare(inputOf(account, input));
  const id = crypto.randomUUID();
  const { rows } = await db.query(
    `INSERT INTO trade_proposals (id, account_id, wallet, chain, side, token, base, amount_usd, sell_fraction, plan)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
    [id, account.id, p.wallet, p.chain, p.side, p.token, p.base, p.side === 'buy' ? p.valueUsd : null, p.sellFraction || null,
      // The risks the user confirmed, by id: approving takes only these as confirmed, so a new one is asked again (TD-5).
      json({ ...planView(p), acknowledged_risks: acknowledgedIn(p.checks), snipe: !!inputOf(account, input).snipe, ...(inputOf(account, input).exits ? { exits_asked: inputOf(account, input).exits } : {}) })],
  );
  return present(rows[0]);
}

async function load(account, id, client = db) {
  const { rows } = await client.query('SELECT * FROM trade_proposals WHERE id = $1 AND account_id = $2', [id, account.id]);
  if (!rows.length) throw Object.assign(new Error('trade proposal not found'), { status: 404 });
  return rows[0];
}

async function approve(account, id, input = {}) {
  const row = await load(account, id);
  if (row.status !== 'proposed') throw Object.assign(new Error(`this proposal is ${row.status}`), { status: 409 });
  // A paused Trade desk stops buys at approval too: approving re-quotes and rebuilds the calls (the route answers 503 first).
  if (row.side === 'buy') await require('../admin/services').refuseIfPaused('trade');
  if (Date.now() - new Date(row.created_at).getTime() > APPROVE_WINDOW_MINUTES * 60 * 1000) {
    await db.query(`UPDATE trade_proposals SET status = 'expired', finished_at = now() WHERE id = $1 AND status = 'proposed'`, [id]);
    throw Object.assign(new Error('this proposal has expired; propose the trade again'), { status: 409 });
  }
  // Made from the wallet it was proposed from, and only while that is still the account's wallet.
  if (walletFor(account, row.chain) !== row.wallet && String(walletFor(account, row.chain) || '').toLowerCase() !== String(row.wallet).toLowerCase()) {
    throw Object.assign(new Error('This trade was proposed from a wallet that is no longer linked to your account.'), { status: 409 });
  }
  // Confirming again names the risks the user read (the refusal's risks[].id): a blanket yes would also cover a risk that
  // turned up after that refusal, which they never saw.
  const more = riskIdsOf(input?.acknowledge_risks);
  let p;
  try {
    p = await prepare({
      accountId: account.id, wallet: row.wallet, chain: row.chain, side: row.side, token: row.token, base: row.base,
      // Only the risks confirmed when it was proposed, and those the user names now (risks a refusal showed them).
      amountUsd: row.amount_usd, sellFraction: row.sell_fraction, acknowledgeRisks: [...new Set([...(row.plan?.acknowledged_risks || []), ...more])], exits: row.plan?.exits_asked || null, snipe: !!row.plan?.snipe,
      signOnly: isSolana(row.chain) && !!input?.sign_only,
    });
  } catch (err) {
    // A risk to confirm leaves it proposed: the user reads it and approves again, confirming it.
    // Only while it's still proposed: an approval at the same time that already won keeps its result (#266 review).
    if (err.isTradeBlocked && !err.needsAcknowledgement) await db.query(`UPDATE trade_proposals SET status = 'failed', error = $2, finished_at = now() WHERE id = $1 AND status = 'proposed'`, [id, `on approval: ${err.message}`]);
    // What they confirmed in this attempt is kept, so the retry names only the risk the refusal shows now; the risks found
    // in this attempt are not added: they're asked.
    // Added to the row as it is now (not as this attempt read it), so two attempts at once can't erase each other's (#259).
    if (err.needsAcknowledgement && more.length) {
      await db.query(
        `UPDATE trade_proposals SET plan = plan || jsonb_build_object('acknowledged_risks',
           (SELECT COALESCE(jsonb_agg(v ORDER BY at), '[]'::jsonb) FROM (SELECT v, min(n) AS at FROM jsonb_array_elements_text(COALESCE(plan->'acknowledged_risks', '[]'::jsonb) || $2::jsonb) WITH ORDINALITY AS e(v, n) GROUP BY v) AS kept))
         WHERE id = $1 AND status = 'proposed'`, [id, JSON.stringify(more)]);
    }
    throw err;
  }
  const calls = walletCalls(p);
  const { rows } = await db.query(
    `UPDATE trade_proposals SET status = 'approved', approved_at = now(), plan = $2, calls = $3 WHERE id = $1 AND status = 'proposed' RETURNING *`,
    [id, json({ ...planView(p), acknowledged_risks: acknowledgedIn(p.checks), sell_amount: p.quote.sellAmount, expected_buy: p.quote.buyAmount }), json(calls)],
  );
  if (!rows.length) throw Object.assign(new Error('this proposal changed while it was being approved'), { status: 409 });
  const exitOrders = await recordExits(account, p, rows[0].id);
  return { ...present(rows[0]), ...(exitOrders.length ? { exit_orders: exitOrders } : {}) };
}

/** A time the page measured, in whole ms, or null if it isn't one (0 to 10 minutes). */
// Only a number, or a string of digits: anything else from the page (an object, an array) is dropped, never coerced,
// so a measurement can't stop a submission from being recorded (#249 review).
const msOf = v => {
  const ms = typeof v === 'number' ? v : typeof v === 'string' && /^\d+(\.\d+)?$/.test(v) ? Number(v) : NaN;
  return Number.isFinite(ms) && ms >= 0 && ms <= 10 * 60 * 1000 ? Math.round(ms) : null;
};

/**
 * The user's wallet sent the trade. clickToPromptMs, from the page: how long from
 * the click until the wallet was asked to sign (kept on one-click trades). stepHashes, on EVM when the wallet sent the
 * calls one by one: each step's own transaction ({ step: hash }), where the trade service looks for the fee.
 * pageTiming, from the page: { checks_ms, guard_ms } (trade.js go), kept with the click's other times.
 */
async function submitted(account, id, txHash, clickToPromptMs = null, stepHashes = null, pageTiming = null) {
  const row = await load(account, id);
  const isHash = h => /^0x[0-9a-fA-F]{64}$/.test(String(h || ''));
  const ok = row.chain === 'solana' ? solana.isSignature(txHash) : isHash(txHash);
  if (!ok) throw Object.assign(new Error(row.chain === 'solana' ? 'tx_hash must be the transaction\'s signature' : 'tx_hash must be a transaction hash'), { status: 400 });
  let steps = null;
  if (stepHashes && row.chain !== 'solana') {
    const known = new Set((row.calls?.calls || []).map(c => c.step));
    const entries = typeof stepHashes === 'object' ? Object.entries(stepHashes) : [];
    if (!entries.length || entries.length > known.size || entries.some(([step, h]) => !known.has(step) || !isHash(h))) {
      throw Object.assign(new Error('step_hashes must name this trade\'s steps, each with a transaction hash'), { status: 400 });
    }
    steps = Object.fromEntries(entries.map(([step, h]) => [step, h.toLowerCase()]));
  }
  const timed = msOf(clickToPromptMs);
  // The page's own times (trade.js go): the checks as it waited for them, and the signing guard. Only known keys, as numbers.
  const page = pageTiming && typeof pageTiming === 'object'
    ? Object.fromEntries(['checks_ms', 'guard_ms'].map(k => [k, msOf(pageTiming[k])]).filter(([, v]) => v !== null)) : {};
  const { rows } = await db.query(
    `UPDATE trade_proposals SET status = 'submitted', tx_hash = $3, submitted_at = now(), step_hashes = $5,
       plan = CASE WHEN plan->'timing' IS NULL THEN plan
                   ELSE jsonb_set(CASE WHEN $4::int IS NULL THEN plan ELSE jsonb_set(plan, '{timing,click_to_prompt_ms}', to_jsonb($4::int)) END,
                                  '{timing,page}', $6::jsonb) END
     WHERE id = $1 AND account_id = $2 AND status = 'approved' RETURNING *`,
    [id, account.id, row.chain === 'solana' ? txHash : txHash.toLowerCase(), timed, steps ? JSON.stringify(steps) : null, JSON.stringify(page)],
  );
  if (!rows.length) throw Object.assign(new Error('only an approved proposal can be marked as sent'), { status: 409 });
  return present(rows[0]);
}

/**
 * A Solana trade with the user's tip, signed by their wallet (only signed, not sent) and sent by RektBull: privately to
 * the routes it tips (Jito, Helius Sender: privateSend.sendSolana), and the usual way at once when none takes it. Only
 * exactly the transaction RektBull prepared, signed by the trade's wallet (solana.checkSigned). Marks the trade sent.
 * With `public` (after the grace period, when it hasn't landed): the same signed transaction the usual way too, for a
 * trade already sent; it can only land once (the same signature).
 */
async function sendSigned(account, id, signed, { clickToPromptMs = null, pageTiming = null, public: publicToo = false } = {}) {
  const row = await load(account, id);
  if (row.chain !== 'solana' || !row.calls?.private) throw Object.assign(new Error('only a Solana trade with your tip is sent by RektBull; your wallet sends the others'), { status: 409 });
  const signature = solana.checkSigned(row.calls.transaction, signed, row.wallet);
  const rpc = require('../providers/rpc');
  const privateSend = require('./privateSend');
  const usual = () => rpc.solanaRpc('sendTransaction', [signed, { encoding: 'base64', skipPreflight: true, maxRetries: 3 }]);
  const sentAlready = row.status === 'submitted' && row.tx_hash === signature;
  const wentPublic = /(^|\+)public$/.test(row.sent_via || '');
  // What's left of the grace period the routes you tipped have, from when it was first sent (#207 review): this request's
  // own time when it's the first.
  let firstSend = null;
  const graceLeft = () => new Date(row.sent_at || row.submitted_at || firstSend).getTime() + privateSend.graceMs() - Date.now();
  // The usual way after the grace period, only if it hasn't landed: false when it has (#207 review).
  const usualLate = async () => {
    const seen = await rpc.solanaRpc('getSignatureStatuses', [[signature], { searchTransactionHistory: false }]);
    if (seen?.value?.[0]) return false;
    await usual();
    await db.query(`UPDATE trade_proposals SET sent_via = COALESCE(sent_via, '') || '+public' WHERE id = $1 AND COALESCE(sent_via, '') !~ '(^|\\+)public$'`, [id]);
    return true;
  };
  if (publicToo) {
    if (!sentAlready) throw Object.assign(new Error('only a trade already sent with this transaction can be sent again'), { status: 409 });
    if (wentPublic) return { signature, via: 'public' };
    const wait = graceLeft();
    if (wait > 0) throw Object.assign(new Error(`it goes the usual way only once the routes you tipped have had ${privateSend.graceMs()} ms: ${Math.ceil(wait)} ms to go`), { status: 425 });
    return (await usualLate()) ? { signature, via: 'public' } : { signature, via: 'landed' };
  }
  if (!sentAlready) {
    if (row.status !== 'approved') throw Object.assign(new Error(`this trade is ${row.status}`), { status: 409 });
    // Marked sent before it goes anywhere: from here it can't be cancelled, and the confirmation worker follows it (it
    // fails it if it isn't seen onchain within 30 minutes). A send that's repeated (its answer was lost) sends the same
    // transaction again, which lands once (#207 review).
    await submitted(account, id, signature, clickToPromptMs, null, pageTiming);
    firstSend = new Date();
  }
  // Sent again after a route already took it: not the usual way now (that waits for the grace period).
  const took = sentAlready && row.sent_via && !wentPublic ? row.sent_via : null;
  let accepted, unsure, late = null;
  try {
    ({ accepted, unsure } = await privateSend.sendSolana(signed, row.calls.private.tips));
    if (!accepted.length && !took) {
      // Every route said no on its first send: the usual way at once.
      if ((!sentAlready || wentPublic) && !unsure.length) await usual();
      // A route may hold it anyway: it gave no answer (#207 review), or it was sent before by a request whose answer (or
      // record) was lost. So the usual way only once the grace period is over, and only if it hasn't landed.
      else late = graceLeft() > 0 ? 'waiting' : (await usualLate()) ? 'public' : 'landed';
    }
  } catch (err) {
    throw Object.assign(new Error(`Your signed trade couldn't be sent just now (${err.message}). It's kept as sent: sending it again sends the same transaction, and if it isn't seen onchain within 30 minutes it's marked failed.`), { status: 503 });
  }
  // Nothing recorded as having taken it, and not the usual way yet: the page sends it the usual way after the grace.
  if (late === 'waiting') return { signature, via: 'waiting', grace_ms: Math.max(1, graceLeft()) };
  if (late === 'landed') return { signature, via: 'landed', grace_ms: null };
  const via = accepted.length ? accepted.join('+') : took || 'public';
  const { rows: [after] } = await db.query('UPDATE trade_proposals SET sent_via = COALESCE(sent_via, $2), sent_at = COALESCE(sent_at, now()) WHERE id = $1 RETURNING sent_at', [id, via]);
  const left = Math.max(1, new Date(after.sent_at).getTime() + privateSend.graceMs() - Date.now());
  return { signature, via, grace_ms: via === 'public' ? null : left };
}

async function cancel(account, id) {
  const { rows } = await db.query(
    `UPDATE trade_proposals SET status = 'cancelled', finished_at = now() WHERE id = $1 AND account_id = $2 AND status IN ('proposed', 'approved') RETURNING *`,
    [id, account.id],
  );
  if (!rows.length) throw Object.assign(new Error('only a proposal that hasn\'t been sent can be cancelled'), { status: 409 });
  return present(rows[0]);
}

async function list(account) {
  const { rows } = await db.query('SELECT * FROM trade_proposals WHERE account_id = $1 ORDER BY created_at DESC LIMIT 50', [account.id]);
  return rows.map(present);
}

const get = async (account, id) => present(await load(account, id));

module.exports = { preview, trade, propose, approve, submitted, sendSigned, cancel, list, get, PREVIEW_MAX_AGE_MS };
