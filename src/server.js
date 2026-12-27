/**
 * One image, several roles:
 *   web    - the HTTP API
 *   worker - the deposit watcher, the risk monitor and housekeeping
 *   trade  - the trade service: confirms trades, runs exits, and sends
 *            automatic trades; the only role allowed to sign with RektBull's KMS key
 *   checks - the checks service: checks and signs DEX budget trades with its own key (src/checks/)
 *   signer - the signing service: the only role allowed to sign with a Hyperliquid agent key, and only what passes the
 *            user's signed terms and the market rules (src/signer/)
 *   all    - all of them (local development)
 *   migrate - the migration job, run once per deploy before the services (cloudbuild.yaml): applies both schemas'
 *            migrations and the database users' rights (deploy/db-grants.sql) under the migration user, then exits
 */
// Production: the pinned public settings the service doesn't set itself come from the committed file the image carries
// (deploy/public-settings.json), so changing one is a commit and a deploy; the boot check below refuses any other value.
if (process.env.NODE_ENV === 'production') require('./config/publicSettings').fill(process.env);
const env = require('./config/env');
const logger = require('./config/logger');
const { migrate } = require('./config/migrate');
const { createApp } = require('./app');
const watcher = require('./payments/watcher');
const { purgeExpired } = require('./lib/cache');
const tradePositions = require('./trade/positions');
const jobs = require('./admin/jobs');

async function main() {
  const role = env.serviceRole;
  if (role === 'migrate') {
    // The only process that changes the schema (docs/DEPLOY.md, "The database users"): it holds the migration user.
    await migrate();
    await require('./signer/ledger').migrate();
    await require('./config/migrate').grants();
    await require('./signer/ledger').end();
    logger.info('migrations applied');
    process.exit(0);
  }
  // Production: refuse to start unless this service's public settings are the ones the site and its signing guard were
  // built from (deploy/public-settings.json; src/pages/site.js).
  require('./pages/site').checkSettings(env);
  // Migrations are applied only by the migration job (role migrate), or here in one-process development; the API, the
  // worker and the trade service check them. No service's database user can change the schema (docs/DEPLOY.md, "The
  // database users"): the signing service's and the checks service's read and write only their own records.
  if (env.databaseUrl && role === 'all') await migrate();
  else if (env.databaseUrl && role !== 'signer' && role !== 'checks') await require('./config/migrate').requireApplied();
  else if (!env.databaseUrl) logger.warn('DATABASE_URL is not set: sign-in, payments and the cache database are off');

  if (role === 'web' || role === 'all') {
    createApp().listen(env.port, () => logger.info(`RektBull API listening on ${env.port}`));
  }
  // Not the checks service: its switches are its own environment's, never the shared database's (CK2-2).
  if (role !== 'web' && role !== 'checks' && env.databaseUrl) {
    // Prices, agents' states and switches set in the admin panel: read again every minute (the web role does it per request).
    setInterval(() => require('./admin/settings').fresh(), 60 * 1000);
  }
  if ((role === 'worker' || role === 'all') && env.databaseUrl) {
    // Each job through admin/jobs.run: never two at once, and when it last worked is kept for the admin panel's health view.
    const job = (name, ms, fn) => setInterval(() => jobs.run(name, fn), ms);
    const deposits = () => jobs.run('deposits', () => watcher.tick());
    deposits();
    setInterval(deposits, env.watcherIntervalMs);
    job('cache_purge', 60 * 60 * 1000, () => purgeExpired());
    // Deletes data past the periods on the privacy page (src/privacy/retention.js).
    job('retention', 60 * 60 * 1000, () => require('./privacy/retention').purge());
    // NOWPayments: payments under way, read back every 5 minutes so a lost notification is caught up.
    job('nowpayments', 5 * 60 * 1000, () => require('./payments/nowpayments').reconcile());
    job('polymarket_fills', 10 * 60 * 1000, () => require('./polymarket/fills').tick()); // RektBull Points for Polymarket fills
    job('forecasts', 30 * 60 * 1000, () => require('./forecasts/polymarket').tick()); // AI forecasts (off until switched on in the admin panel)
    job('memes', 60 * 1000, () => require('./memes/signals').tick()); // meme coin picks (every meme_refresh_minutes) and their scorecard (off until switched on)
    // pump.fun's events, streamed (Yellowstone gRPC), when YELLOWSTONE_GRPC_URL and its token are set; it reconnects by itself.
    require('./services/pumpStream').start().catch(err => logger.warn('pump.fun stream did not start', { error: err.message }));
    job('hl_entries', 5 * 60 * 1000, () => require('./hyperliquid/entries').tick()); // entry rules once an hour, and their scoring (off until switched on)
    job('hl_markets', 5 * 60 * 1000, () => require('./hyperliquid/protect').snapshot()); // Hyperliquid's deep markets, for the open-interest alerts
    job('dex_rankings', 60 * 1000, () => require('./services/dexRankings').tick()); // wallets ranked in the busiest DEX pools (GeckoTerminal; on unless switched off)
    job('polymarket_rankings', 30 * 60 * 1000, () => require('./polymarket/rankings').tick()); // RektBull's boards of Polymarket traders, every 6 hours
    job('polymarket_auto', 15 * 60 * 1000, () => require('./polymarket/auto').tick()); // ends automated-trading keys past their stop date
    job('kms_audit', 60 * 60 * 1000, () => require('./hyperliquid/agentKeyAudit').tick()); // yesterday's Hyperliquid agent key signatures against KMS's audit log, once a day
    // DAO votes opening or closing for watched wallets (Safety Pro), hourly.
    job('governance_alerts', 60 * 60 * 1000, () => require('./services/governance').alertTick());
    // Research: last week's digest, made once on Monday from 06:00 UTC (checked hourly); the newsletter after it.
    job('newsletter', 5 * 60 * 1000, () => require('./services/newsletter').tick());
    job('research', 60 * 60 * 1000, () => require('./services/research').tick());
    // Safety Pro renewal reminders, hourly.
    job('pass_reminders', 60 * 60 * 1000, () => require('./payments/reminders').tick());
    // The yield risk watcher: every venue, every 5 minutes (src/yield/risk.js).
    job('yield_risk', 5 * 60 * 1000, () => require('./yield/risk').tick());
    // The risk monitor: a few due wallets every 5 minutes (each is checked once a day).
    job('monitor', 5 * 60 * 1000, () => require('./services/monitor').tick());
    // AI agents that run on a schedule (wallet checkup, claim assistant, token watch): the due ones, every 5 minutes.
    job('agents', 5 * 60 * 1000, () => require('./services/myAgents').tick());
    job('agents_fast', 60 * 1000, () => require('./services/myAgents').tick({ fast: true })); // Perps Guard: every 5 minutes per account, 20 accounts a minute
    // Channel Poster: new drafts for project channels, sent to their admins to approve, every 30 minutes.
    job('channel_poster', 30 * 60 * 1000, () => require('./services/channelPoster').tick());
    // The wallet tracker: followed wallets' trades. Pushed over WebSocket where RPC_WS_<CHAIN> is set (services/walletStream.js),
    // with the chain read every minute as a backstop; read from each other chain every 5 seconds.
    require('./services/walletStream').start();
    job('wallet_tracker', 5 * 1000, () => require('./services/walletTracker').tick());
    // Graduation Watch: watched and held coins' bonding curves, every 15 seconds (src/services/graduationWatch.js).
    job('graduation_watch', 15 * 1000, () => require('./services/graduationWatch').tick());
    // New Graduations: coins that just graduated and passed RektBull's checks, every 30 seconds (src/services/newGraduations.js).
    job('new_graduations', 30 * 1000, () => require('./services/newGraduations').tick());
    // Alerts out to Telegram, email and browser push, every 5 seconds (a followed wallet's trade is only a signal while it's fresh).
    job('alerts', 5 * 1000, () => require('./alerts/dispatch').tick());
    // Cross-chain swaps on their way: their status from Relay or LI.FI, every 30 seconds (the fee counts once one succeeds).
    job('crosschain', 30 * 1000, () => require('./trade/crosschain').refreshOpen());
    // CoW Swap orders waiting for a solver: their status from CoW's order book, every 15 seconds (a fill counts the fee).
    job('cow', 15 * 1000, () => require('./trade/cow').refreshOpen());
    // GMX traders followed: their positions from GMX's Reader (one onchain read per 25), opens and closes as alerts (gmx/copy.js).
    // Read at once when GMX logs one of their positions changing, over RPC_WS_ARBITRUM (gmx/copyStream.js); then the
    // read above is the backstop, every GMX_COPY_BACKSTOP_MS.
    require('./gmx/copyStream').start();
    job('gmx_copy', 5 * 1000, () => require('./gmx/copy').tick());
    job('background_runs', 5 * 1000, () => require('./payments/backgroundRuns').tick()); // paid runs that take minutes (the contract audit)
    logger.info('worker started: deposit watcher and risk monitor', { chains: env.paymentChains });
  }
  if ((role === 'trade' || role === 'all') && env.databaseUrl) {
    setInterval(() => jobs.run('trade', async () => {
      await tradePositions.tick(); // approve-each trades the user's wallet sent
      await require('./trade/exits').tick(); // stop-loss / take-profit on automatic positions
      await require('./trade/solanaOrders').tick(); // Solana orders: triggers and fills through the order program (off until it's deployed)
      await require('./trade/sniper').tick(); // the graduation sniper: checks, exits, and snipes the listener missed (off until SNIPER_ENABLED)
      await require('./trade/memeOrders').tick(); // orders on BNB Chain and Base, through the Meme Router (off until it's deployed)
      await require('./trade/memeBudgets').tick(); // budgets on BNB Chain and Base: snipes, copies and exits (off until the contract's deployed)
      await require('./trade/dexBudgets').tick(); // copy budgets in DEX pools: copies and exits (off until DEX_BUDGETS_ENABLED)
      await require('./trade/autonomous').tick(); // send and confirm automatic trades
      await require('./yield/auto').tick(); // automatic yield rebalancing (does nothing unless YIELD_AUTO_ENABLED)
      await require('./hyperliquid/copy').tick(); // copy trading: read followed traders, queue their copies (does nothing unless HL_COPY_ENABLED)
      await require('./hyperliquid/auto').tick(); // automatic perps orders (sends nothing unless HL_AUTO_ENABLED; retires ended grants' keys either way)
      await require('./aster/auto').tick(); // automatic Aster orders, copies included (does nothing unless ASTER_AUTO_ENABLED)
      // Automatic GMX orders, copies of GMX traders (sends nothing unless GMX_AUTO_ENABLED; retires ended grants' keys
      // either way). A failed GMX pass is logged and the pass goes on: Polymarket's below never waits on it.
      await require('./gmx/auto').tick().catch(err => logger.warn('gmx auto: the pass failed; tried again next tick', { error: err.message }));
      await require('./polymarket/auto').placePending(); // the AI's automatic Polymarket entries the worker planned (only this service holds the key)
      await require('./polymarket/copy').tick(); // Polymarket traders followed: their trades, alerts and automatic copies (off until POLYMARKET_COPY_ENABLED)
    }), env.tradeTickMs);
    // Referral cash withdrawals: confirm, then send (does nothing until a payout key is set). A job of their own, so a
    // trade tick that fails never holds payouts up (final review, FR-B5).
    setInterval(() => jobs.run('referral_payouts', () => require('./rewards/payouts').tick()), env.tradeTickMs);
    // Telegram chats told their queued automatic perps order was cancelled: a job of its own, so a slow Telegram never
    // holds up the trade pass (hyperliquid/auto.js, notifyCancelled).
    // Coin checks ahead of time (checks/ahead.js): the coins followed wallets bought lately, checked before their copies
    // need them; the checks service is told the same coins. Nothing while no copy budget is open.
    require('./checks/ahead').start();
    setInterval(() => jobs.run('hl_telegram_cancelled', () => require('./hyperliquid/auto').notifyCancelled()), env.tradeTickMs);
    // Their triggers over WebSocket (trade/memeStream.js): does nothing until its URLs are set and it's switched on in the admin panel.
    require('./trade/memeStream').start();
    // Copy trading's trades feed (hyperliquid/copyStream.js): a followed Hyperliquid trader's trade is copied in about a
    // second, not at the next read. Does nothing while copying is off, nobody is followed, or HL_COPY_STREAM is 'false'.
    require('./hyperliquid/copyStream').start();
    // Polymarket copy trading's live feed (polymarket/copyStream.js): a followed trader's fill on Polygon has them read
    // at once, not at the next poll. Does nothing while copying is off, nobody is followed or POLYMARKET_COPY_STREAM_WS is unset.
    require('./polymarket/copyStream').start();
    // The graduation sniper hears each checked coin's migration at once (Postgres NOTIFY from the stream's worker).
    require('./trade/sniper').listen().catch(err => logger.warn('sniper: not listening; the trade tick fires migrations instead', { error: err.message }));
    require('./trade/memeBudgets').listen().catch(err => logger.warn('meme budgets: not listening; the trade tick fires copies instead', { error: err.message }));
    require('./trade/dexBudgets').listen().catch(err => logger.warn('dex budgets: not listening; the trade tick fires copies instead', { error: err.message }));
    logger.info('trade service started');
  }
  if (role === 'checks') {
    // The checks service: the second key on DEX budget trades (src/checks/). Its own small app, its own service account.
    require('./routes/checks').app().listen(env.port, () => logger.info(`checks service listening on ${env.port}`));
  }
  if (role === 'signer' || role === 'all') {
    // Its own records, under its own database role (SIGNER_DATABASE_URL): migrated (in development) or checked before it
    // answers anyone.
    await (role === 'all' ? require('./signer/ledger').migrate() : require('./signer/ledger').requireApplied()).catch(err => {
      if (role === 'signer') throw err;
      logger.warn('signing service records not set up: automatic Hyperliquid trading signs nothing until they are', { error: err.message });
    });
  }
  if (role === 'signer') {
    require('./routes/signer').app().listen(env.port, () => logger.info(`signing service listening on ${env.port}`));
  }
  if (role === 'worker' || role === 'trade') {
    // Cloud Run needs something listening on PORT even for a background service.
    require('http').createServer((_q, r) => { r.writeHead(200); r.end('ok'); }).listen(env.port);
  }
}

main().catch(err => {
  logger.error('startup failed', { error: err.message });
  if (/ECONNREFUSED|ENOTFOUND|password authentication|does not exist/i.test(err.message)) {
    console.error(`\nRektBull could not reach its database (${err.message}).\n` +
      'Check that Postgres is running and that DATABASE_URL in .env points at it, or use `docker compose up`.\n' +
      'Until it starts, http://localhost:8080 will say the page can\'t be reached.\n');
  }
  process.exit(1);
});
