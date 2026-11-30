/**
 * The payment gate in front of every paid run.
 *
 *   router.post('/v1/tokens/report', paidRoute('token_report', { validate, run }))
 *
 * It tries, in order: an x402 payment in X-PAYMENT; then, for a signed-in
 * wallet, an active Safety Pro pass that covers the product (within its fair
 * use, its AI allowance for runs that use AI, or what it includes a month),
 * the month's free points, and credits.
 * If none applies it answers 402 with every way to pay.
 *
 * Nothing is kept unless the run succeeds: pass uses, points and credits are
 * given back, and an x402 payment is never settled, when the run throws.
 */
const crypto = require('crypto');
const db = require('../config/db');
const logger = require('../config/logger');
const { product, rails, usd, short, FREE_POINTS } = require('./catalog');
const points = require('./points');
const { ipSubject } = require('../privacy/ipKey');
const credits = require('./credits');
const passes = require('./passes');
const x402 = require('./x402');
const aiAllowance = require('./aiAllowance');
const aiTopups = require('./aiTopups');

/**
 * Free runs (an admin set the price to $0): signed-in accounts only, at most this many a day each and per
 * IP address, so a free run's AI and data cost can't run away.
 */
const FREE_RUNS = { per_account_per_day: 10, per_ip_per_day: 20 };

const today = () => new Date().toISOString().slice(0, 10);

/** Uses one of the day's allowance for subject; false when it's used up. */
async function takeAllowance(subject, key, limit) {
  const { rows } = await db.query(
    `INSERT INTO free_usage (subject, product, day, count) VALUES ($1, $2, $3, 1)
     ON CONFLICT (subject, product, day) DO UPDATE SET count = free_usage.count + 1
     WHERE free_usage.count < $4 RETURNING count`,
    [subject, key, today(), limit],
  );
  return rows.length === 1;
}

const giveBackAllowance = (subject, key) =>
  db.query('UPDATE free_usage SET count = GREATEST(count - 1, 0) WHERE subject = $1 AND product = $2 AND day = $3', [subject, key, today()]);

/**
 * The URL a payment is for: under PUBLIC_URL when it's set, since behind a proxy (a Cloudflare Worker) the request's
 * own Host is the service's run.app address; else as the request came in.
 */
const resourceOf = req => `${process.env.PUBLIC_URL ? require('../config/env').publicUrl : `${req.protocol}://${req.get('host')}`}${req.originalUrl}`;

function paymentRequired(p, req, extra = {}) {
  const resource = resourceOf(req);
  const accepts = p.x402 && x402.enabled() ? [x402.requirements(p, resource)] : [];
  return {
    x402Version: x402.X402_VERSION,
    error: 'payment_required',
    message: `${p.title} costs ${usd(p.price_cents)}.`,
    accepts,
    pay_with: {
      x402: accepts.length ? 'Retry with an X-PAYMENT header (USDC on Base).' : null,
      credits: req.account ? 'Top up with USDT or USDC: POST /v1/invoices.' : 'Sign in with your wallet (POST /v1/auth/nonce), then top up with USDT or USDC.',
      ...(p.points ? { points: req.account ? `This month's free points are used up (it costs ${p.points}).` : `Sign in with your wallet for ${FREE_POINTS.per_month} free points a month (this costs ${p.points}).` } : {}),
      safety_pro: `Safety Pro covers it: POST /v1/passes/pro_30d (${short(product('pro_30d').price_cents)} for 30 days).`,
    },
    ...extra,
  };
}

/** Finds a way to pay; returns a charge { method, commit(), rollback() } or null. */
async function acquire(p, req, runId) {
  if (p.price_cents === 0) return null; // free runs are handled in paidRoute, before this
  const header = req.get('x-payment');
  if (header) {
    if (!p.x402 || !x402.enabled()) throw Object.assign(new Error('This product does not take x402 payments'), { status: 400 });
    const resource = resourceOf(req);
    const reqs = x402.requirements(p, resource);
    const accepted = await x402.accept(header, reqs);
    return { method: 'x402', payer: accepted.payer, commit: accepted.settle, rollback: async () => {}, undo: { kind: 'x402', requirements: reqs }, payment: header };
  }
  const acct = req.account;
  if (!acct) return null;
  const subject = `account:${acct.id}`;
  for (const rail of rails(p)) {
    if (rail === 'pass') {
      const pass = await passes.covering(acct.id, p.id);
      if (pass?.ai_allowance) {
        // Counted at the run's real AI cost once it succeeds; nothing to give back if it fails.
        if (await aiAllowance.hasRoom(acct.id, pass)) {
          return { method: 'pass', commit: async () => {}, rollback: async () => {}, afterRun: usd => aiAllowance.charge(acct.id, pass, usd) };
        }
        // The 30-day allowance is used up: an AI top-up pays next, at the run's real AI cost too.
        if (await aiTopups.hasRoom(acct.id)) {
          return { method: 'pass', commit: async () => {}, rollback: async () => {}, afterRun: usd => aiTopups.use(acct.id, usd, `run:${runId}`, p.title) };
        }
      } else if (pass?.included_per_month) {
        if (await points.takeIncluded(acct.id, p.id, pass.included_per_month)) {
          return { method: 'pass', commit: async () => {}, rollback: () => points.giveBackIncluded(acct.id, p.id) };
        }
      } else if (pass && pass.fair_use_per_day && await takeAllowance(subject, `${p.id}:pass`, pass.fair_use_per_day)) {
        return { method: 'pass', commit: async () => {}, rollback: () => giveBackAllowance(subject, `${p.id}:pass`) };
      }
    } else if (rail === 'points') {
      // A cap per IP address too, so many new wallets from one place can't farm points.
      const ipKey = 'points_ip';
      if (await takeAllowance(ipSubject(req.ip), ipKey, FREE_POINTS.per_ip_per_day)) {
        if (await points.spend(acct, p.points)) {
          return { method: 'points', points: p.points, commit: async () => {}, rollback: async () => { await points.refund(acct, p.points); await giveBackAllowance(ipSubject(req.ip), ipKey); } };
        }
        await giveBackAllowance(ipSubject(req.ip), ipKey);
      }
    } else if (rail === 'credits') {
      try {
        await credits.spend(acct.id, p.price_cents, 'run', `run:${runId}`);
        return { method: 'credits', commit: async () => {}, rollback: () => credits.refund(acct.id, p.price_cents, runId), undo: { kind: 'credits', account: acct.id, cents: p.price_cents } };
      } catch (err) {
        if (!(err instanceof credits.InsufficientCredits)) throw err;
      }
    }
  }
  return null;
}

/**
 * record(input) chooses what of the input is kept with the run (default: all
 * of it). The pre-sign check keeps only the method and chain, not what was
 * being signed or where.
 */
/** Paid runs that are an AI agent of their own: refused, before any charge, while an admin has it switched off. */
const AGENT_OF = { contract_audit: 'contract_audit' };

/**
 * background: true for a run that takes minutes (the contract audit). It's charged and queued here, answered at
 * once (202, with the run's id), run on the worker (payments/backgroundRuns.js, its runner named there), and read
 * back with GET /v1/runs/:id. A failed run is given back there, the same as here; an x402 payment is settled there,
 * only after the run succeeds. Only a charge that says how to give itself back (undo) can be queued; any other is
 * run here as before.
 */
function paidRoute(productId, { validate, run, record = input => input, background = false }) {
  product(productId); // an unknown product fails when the route is made, not on its first request
  return async (req, res) => {
    const p = product(productId); // read on each request: an admin may have changed the price
    // Paused in the admin panel (admin/services.js): refused first, before any charge.
    try { await require('../admin/services').refuseIfPaused(productId); } catch (err) {
      if (err.code === 'service_paused') return res.status(503).json({ error: 'service_paused', service: productId, message: err.message });
      throw err;
    }
    const input = validate(req);
    if (input.error) return res.status(400).json({ error: 'bad_request', message: input.error });
    if (AGENT_OF[productId]) {
      try { await require('../admin/agentStates').refuseIfOff(AGENT_OF[productId]); } catch (err) {
        if (err.code === 'agent_paused') return res.status(503).json({ error: 'agent_paused', message: err.message });
        throw err;
      }
    }

    const runId = crypto.randomUUID();
    let charge;
    if (p.price_cents === 0) {
      // Free: signed in, within the day's caps. Nothing to pay, so nothing to give back but the day's count.
      if (!req.account) return res.status(401).json({ error: 'sign_in_required', message: `${p.title} is free: sign in with your wallet to run it.` });
      const subject = `account:${req.account.id}`; const ip = ipSubject(req.ip); const k = `${p.id}:free`;
      if (!(await takeAllowance(subject, k, FREE_RUNS.per_account_per_day))) {
        return res.status(429).json({ error: 'free_limit', message: `${p.title} is free up to ${FREE_RUNS.per_account_per_day} a day per account. Try again tomorrow.` });
      }
      if (!(await takeAllowance(ip, k, FREE_RUNS.per_ip_per_day))) {
        await giveBackAllowance(subject, k);
        return res.status(429).json({ error: 'free_limit', message: `${p.title} is free up to ${FREE_RUNS.per_ip_per_day} a day from one connection. Try again tomorrow.` });
      }
      charge = { method: 'free', commit: async () => {}, rollback: async () => { await giveBackAllowance(subject, k); await giveBackAllowance(ip, k); }, undo: { kind: 'free', subjects: [subject, ip], key: k } };
    }
    try {
      if (!charge) charge = await acquire(p, req, runId);
    } catch (err) {
      if (err.isPaymentInvalid) return res.status(402).json(paymentRequired(p, req, { payment_error: err.message }));
      throw err;
    }
    if (!charge) {
      const balance = req.account ? await credits.balance(req.account.id) : null;
      return res.status(402).json(paymentRequired(p, req, balance === null ? {} : { credits_balance_cents: balance }));
    }

    const priced = charge.method === 'credits' || charge.method === 'x402';
    if (background && charge.undo) {
      await db.query(
        `INSERT INTO runs (id, account_id, product, payment_method, price_cents, input, x402_payer, status, undo, x402_payment)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'queued', $8, $9)`,
        [runId, req.account?.id || null, p.id, charge.method, priced ? p.price_cents : 0, JSON.stringify(input), charge.payer || null, JSON.stringify(charge.undo), charge.payment || null],
      );
      return res.status(202).json({
        status: 'queued',
        message: `${p.title} started. It takes a few minutes: read it back at the poll address. ${charge.method === 'x402' ? 'Your payment is settled only if it succeeds.' : 'If it fails, it is given back.'}`,
        run: { id: runId, status: 'queued', poll: `/v1/runs/${runId}`, paid_with: charge.method, ...(priced ? { price_cents: p.price_cents } : {}) },
      });
    }
    await db.query(
      'INSERT INTO runs (id, account_id, product, payment_method, price_cents, input, x402_payer) VALUES ($1, $2, $3, $4, $5, $6, $7)',
      [runId, req.account?.id || null, p.id, charge.method, priced ? p.price_cents : 0, JSON.stringify(record(input)), charge.payer || null],
    );

    let result, aiUsd = 0;
    try {
      ({ result, usd: aiUsd } = await aiAllowance.meter(() => run(input, req, { runId })));
    } catch (err) {
      await charge.rollback().catch(e => logger.error('could not give a failed run back', { run: runId, error: e.message }));
      await db.query(`UPDATE runs SET status = 'failed', error = $2, finished_at = now() WHERE id = $1`, [runId, err.message]);
      throw err;
    }

    let settled = null;
    try {
      settled = await charge.commit();
    } catch (err) {
      await db.query(`UPDATE runs SET status = 'failed', error = $2, finished_at = now() WHERE id = $1`, [runId, `settlement: ${err.message}`]);
      return res.status(402).json(paymentRequired(p, req, { payment_error: `The payment could not be settled: ${err.message}` }));
    }
    await db.query(`UPDATE runs SET status = 'succeeded', x402_tx = $2, ai_cost_usd = $3, finished_at = now() WHERE id = $1`, [runId, settled?.txHash || null, aiUsd || null]);
    if (charge.afterRun) await charge.afterRun(aiUsd).catch(e => logger.error('could not count a run against the AI allowance', { run: runId, error: e.message }));
    if (settled?.header) res.set('X-PAYMENT-RESPONSE', settled.header);
    res.json({ ...result, run: { id: runId, paid_with: charge.method, ...(charge.method === 'credits' || charge.method === 'x402' ? { price_cents: p.price_cents } : {}), ...(charge.points ? { points: charge.points } : {}) } });
  };
}

module.exports = { paidRoute, acquire, paymentRequired, takeAllowance, giveBackAllowance, FREE_RUNS };
