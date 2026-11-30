/**
 * Paid runs that take minutes (the contract audit), run on the worker.
 *
 * The web service checks, charges and queues the run (payments/gate.js, `background: true`) and answers at once
 * with its id: a proxy in front of the site (Cloudflare) cuts a request off after about two minutes, and the web
 * service's CPU is only allocated while it answers a request. The worker (always on) takes queued runs one at a
 * time, and the same rule as the gate holds: nothing is kept unless the run succeeds. A failed run is given back
 * (credits refunded, a free run's daily count returned) and an x402 payment is settled only after success. A run
 * the worker was in the middle of when it restarted is failed and given back after STALE_MINUTES.
 *
 * GET /v1/runs/:id reads it back: the account that ran it, or (an x402 run, with no account) whoever holds the id.
 */
const db = require('../config/db');
const logger = require('../config/logger');
const credits = require('./credits');
const aiAllowance = require('./aiAllowance');

const STALE_MINUTES = 20;

/** What each background product runs: (input, { runId, accountId }) → the result the page shows. */
const RUNNERS = {
  contract_audit: async (input, { runId, accountId }) => {
    const audit = require('../services/contractAudit');
    const result = await audit.run(input);
    await audit.saveReport(runId, accountId, input, result);
    return { ...result, report_pdf: `/v1/contracts/audit/${runId}/report.pdf` };
  },
};

/** What a failed run tells the page: its own words when it's ours to say, never an internal error. */
function publicError(err) {
  const status = err.status || 500;
  return { status, message: status < 500 || status === 503 ? err.message : 'Something went wrong on our side.' };
}

/** Gives the charge back, once (the refund's ref is the run's). */
async function giveBack(r) {
  const u = r.undo || {};
  if (u.kind === 'credits') await credits.refund(Number(u.account), Number(u.cents), r.id);
  else if (u.kind === 'free') for (const s of u.subjects || []) await require('./gate').giveBackAllowance(s, u.key);
  // x402: never settled, so nothing was taken.
}

async function fail(r, err) {
  await giveBack(r).catch(e => logger.error('could not give a failed background run back', { run: r.id, error: e.message }));
  await db.query(`UPDATE runs SET status = 'failed', error = $2, result = $3, x402_payment = NULL, finished_at = now() WHERE id = $1`,
    [r.id, String(err.message || err).slice(0, 2000), JSON.stringify({ error: publicError(err) })]);
}

/** Runs one queued run, start to finish. */
async function runOne(r) {
  const runner = RUNNERS[r.product];
  if (!runner) return fail(r, Object.assign(new Error(`${r.product} can't run in the background`), { status: 500 }));
  let result, usd = 0;
  try {
    ({ result, usd } = await aiAllowance.meter(() => runner(r.input, { runId: r.id, accountId: r.account_id ? Number(r.account_id) : null })));
  } catch (err) {
    logger.warn('background run failed; given back', { run: r.id, product: r.product, error: err.message });
    return fail(r, err);
  }
  let settled = null;
  if (r.undo?.kind === 'x402') {
    try {
      settled = await require('./x402').settle(r.x402_payment, r.undo.requirements);
    } catch (err) {
      return fail(r, Object.assign(new Error(`The payment could not be settled: ${err.message}. Nothing was charged.`), { status: 402 }));
    }
  }
  await db.query(
    `UPDATE runs SET status = 'succeeded', result = $2, ai_cost_usd = $3, x402_tx = $4, x402_payment = NULL, finished_at = now() WHERE id = $1`,
    [r.id, JSON.stringify(result), usd || null, settled?.txHash || null],
  );
  logger.info('background run succeeded', { run: r.id, product: r.product });
}

/** One worker pass: fail what a restart left half-done, then run what's queued, oldest first. */
async function tick({ max = 5 } = {}) {
  const { rows: stale } = await db.query(
    `UPDATE runs SET status = 'running' WHERE status = 'running' AND undo IS NOT NULL AND started_at < now() - make_interval(mins => $1) RETURNING *`,
    [STALE_MINUTES],
  );
  for (const r of stale) await fail(r, Object.assign(new Error('It stopped part-way (the service restarted). Nothing was charged: run it again.'), { status: 503 }));
  for (let i = 0; i < max; i++) {
    const { rows: [r] } = await db.query(
      `UPDATE runs SET status = 'running', started_at = now()
       WHERE id = (SELECT id FROM runs WHERE status = 'queued' AND undo IS NOT NULL ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED)
       RETURNING *`,
    );
    if (!r) return;
    await runOne(r);
  }
}

/** A run, for whoever may read it: its account, or (a run with no account) whoever holds its id. */
async function read(id, account) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(id))) return null;
  const { rows: [r] } = await db.query('SELECT id, account_id, product, status, payment_method, price_cents, result, created_at, finished_at FROM runs WHERE id = $1', [id]);
  if (!r || (r.account_id && Number(r.account_id) !== Number(account?.id))) return null;
  const run = { id: r.id, product: r.product, status: r.status, paid_with: r.payment_method, ...(r.price_cents ? { price_cents: r.price_cents } : {}), created_at: r.created_at, finished_at: r.finished_at };
  if (r.status === 'succeeded') return { status: r.status, ...(r.result || {}), run };
  if (r.status === 'failed') return { status: r.status, error: r.result?.error || { status: 500, message: 'It failed. Nothing was charged.' }, given_back: true, run };
  return { status: r.status, run, note: r.status === 'queued' ? 'Waiting its turn.' : 'Running: this takes a few minutes.' };
}

module.exports = { tick, read, runOne, RUNNERS, STALE_MINUTES };
