/**
 * Every setting RektBull reads, in one place, with its default.
 * See .env.example for what each one means.
 */
const list = v => String(v || '').split(',').map(s => s.trim()).filter(Boolean);
// Jito's mainnet block engines (docs.jito.wtf/lowlatencytxnsend, read 21 December 2026). SOLANA_JITO_URL lists them
// nearest the chosen region first (docs/DEPLOY.md, "Choosing the region").
const JITO_REGIONS = ['ny', 'slc', 'london', 'dublin', 'amsterdam', 'frankfurt', 'tokyo', 'singapore'];
const int = (v, d) => (v === undefined || v === '' ? d : Number.parseInt(v, 10));

function json(name, fallback) {
  const raw = process.env[name];
  if (!raw) return fallback;
  try { return JSON.parse(raw); } catch { throw new Error(`${name} is not valid JSON`); }
}

const env = {
  nodeEnv: process.env.NODE_ENV || 'development',
  // The site's build (CI's commit; src/pages/site.js): the server-rendered pages use its stylesheet. Production only.
  buildId: (process.env.BUILD_ID || '').trim(),
  port: int(process.env.PORT, 8080),
  serviceRole: process.env.SERVICE_ROLE || 'all', // web | worker | trade | checks | signer | all
  databaseUrl: process.env.DATABASE_URL || '',

  // Sign in with your wallet
  jwtSecret: process.env.JWT_SECRET || '',
  siweDomain: process.env.SIWE_DOMAIN || 'rektbull.com',
  siweUri: process.env.SIWE_URI || 'https://rektbull.com',
  // Alerts: where links in alerts point, and the delivery channels (each optional).
  // Who runs RektBull and how to reach them about privacy (shown on /privacy).
  operatorName: process.env.OPERATOR_NAME || 'the RektBull team',
  privacyContact: process.env.PRIVACY_CONTACT || 'privacy@rektbull.com',
  // The postal address every newsletter email carries (CAN-SPAM); the newsletter sends nothing without it.
  operatorPostalAddress: process.env.OPERATOR_POSTAL_ADDRESS || '',
  newsletterPerTick: int(process.env.NEWSLETTER_PER_TICK, 50), // newsletter emails per 5-minute worker tick
  // IndexNow (docs/SEO.md): tells Bing and others when a digest is published. A random 32-character hex string; public by design.
  indexNowKey: process.env.INDEXNOW_KEY || '',
  publicUrl: (process.env.PUBLIC_URL || process.env.SIWE_URI || 'https://rektbull.com').replace(/\/$/, ''),
  telegramBotToken: process.env.TELEGRAM_BOT_TOKEN || '',
  telegramBotUsername: process.env.TELEGRAM_BOT_USERNAME || '',
  telegramWebhookSecret: process.env.TELEGRAM_WEBHOOK_SECRET || '',
  resendApiKey: process.env.RESEND_API_KEY || '',
  emailFrom: process.env.EMAIL_FROM || 'RektBull <alerts@rektbull.com>',
  vapidPublicKey: process.env.VAPID_PUBLIC_KEY || '',
  vapidPrivateKey: process.env.VAPID_PRIVATE_KEY || '',
  vapidSubject: process.env.VAPID_SUBJECT || 'mailto:alerts@rektbull.com',
  adminWallets: list(process.env.ADMIN_WALLETS).map(a => a.toLowerCase()),

  // AI. The model is a setting, so changing it never needs a code change.
  anthropicApiKey: process.env.ANTHROPIC_API_KEY || '',
  reportModel: process.env.REPORT_MODEL || 'claude-opus-5-5',
  reportEffort: process.env.REPORT_EFFORT || 'medium',
  // AI forecasts (src/forecasts/): a cheap model screens every market, a stronger one researches the few it flags.
  forecastScreenModel: process.env.FORECAST_SCREEN_MODEL || 'claude-haiku-5-5',
  forecastModel: process.env.FORECAST_MODEL || 'claude-sonnet-5-5',
  memeProposalModel: process.env.MEME_PROPOSAL_MODEL || 'claude-haiku-5-5', // explains a meme pick from its facts (memes/signals.js)

  // Data providers (all have free plans; see docs/FREE_TIER.md)
  etherscanApiKey: process.env.ETHERSCAN_API_KEY || '',
  blockscoutApiKey: process.env.BLOCKSCOUT_API_KEY || '',
  zeroExApiKey: process.env.ZEROEX_API_KEY || '',
  jupiterApiKey: process.env.JUPITER_API_KEY || '',
  // {"goplus": 2000, "etherscan": 90000, ...}: calls per UTC day before a provider is skipped.
  providerDailyLimits: json('PROVIDER_DAILY_LIMITS', {}),
  // The share of each daily limit only exits may use (providers/usage.js); exits are never refused by one.
  providerExitReservePct: Number(process.env.PROVIDER_EXIT_RESERVE_PCT || 10),

  // Trading (approve-each now; automatic trading with session keys in milestone 2)
  tradingEnabled: process.env.TRADING_ENABLED === 'true',
  swapFeeBps: int(process.env.SWAP_FEE_BPS, 100), // 1%; the Trade Router caps it at 1% onchain
  swapFeeWalletEvm: (process.env.SWAP_FEE_WALLET_EVM || '').toLowerCase(),
  // Cross-chain swaps (trade/crosschain.js, docs/CROSSCHAIN.md): Relay first, LI.FI when Relay can't quote or delivers
  // over CROSSCHAIN_LIFI_MARGIN_BPS less. The fee goes to SWAP_FEE_WALLET_EVM (Relay's app fee recipient; LI.FI's
  // fee wallet is set on its partner portal and must be the same). Relay needs an API key; LI.FI works without one.
  crosschainFeeBps: Math.min(100, Math.max(0, int(process.env.CROSSCHAIN_FEE_BPS, 50))), // 0.5%; never above 1%
  crosschainLifiMarginBps: Math.max(0, int(process.env.CROSSCHAIN_LIFI_MARGIN_BPS, 50)),
  relayApiKey: (process.env.RELAY_API_KEY || '').trim(),
  // Referrals (rewards/referrals.js, docs/REFERRALS.md): one level, for REFERRAL_MONTHS after each sign-up. Shares are
  // of the fee RektBull earns from the referred user. Cash is withdrawn from RektBull's payout wallet (rewards/payouts.js).
  referralReferrerCashBps: Math.min(5000, Math.max(0, int(process.env.REFERRAL_REFERRER_CASH_BPS, 3000))),
  referralReferrerPointsBps: Math.min(5000, Math.max(0, int(process.env.REFERRAL_REFERRER_POINTS_BPS, 1000))),
  referralRefereeCashBps: Math.min(5000, Math.max(0, int(process.env.REFERRAL_REFEREE_CASH_BPS, 1000))),
  referralRefereePointsBps: Math.min(5000, Math.max(0, int(process.env.REFERRAL_REFEREE_POINTS_BPS, 2000))),
  referralPartnerMaxBps: Math.min(6000, Math.max(0, int(process.env.REFERRAL_PARTNER_MAX_BPS, 4000))),
  referralMonths: Math.min(60, Math.max(1, int(process.env.REFERRAL_MONTHS, 12))),
  referralAttachDays: Math.min(30, Math.max(0, int(process.env.REFERRAL_ATTACH_DAYS, 7))),
  referralCashHoldHours: Math.min(720, Math.max(0, int(process.env.REFERRAL_CASH_HOLD_HOURS, 24))),
  referralNewWalletHours: Math.min(720, Math.max(0, int(process.env.REFERRAL_NEW_WALLET_HOURS, 48))),
  // At least 60: the Predictions page's Up or Down card alone reads 12 a minute (#217 review).
  apiRateLimitPerMinute: Math.max(60, Math.floor(Number(process.env.API_RATE_LIMIT_PER_MINUTE || 120)) || 120),
  referralWithdrawMinUsd: Math.max(1, Number(process.env.REFERRAL_WITHDRAW_MIN_USD || 5)),
  referralWithdrawMinUsdEthereum: Math.max(1, Number(process.env.REFERRAL_WITHDRAW_MIN_USD_ETHEREUM || 25)),
  referralUserDailyUsd: Math.max(1, Number(process.env.REFERRAL_USER_DAILY_USD || 500)),
  referralPayoutDailyUsd: Math.max(1, Number(process.env.REFERRAL_PAYOUT_DAILY_USD || 10000)),
  referralReviewUsd: Math.max(1, Number(process.env.REFERRAL_REVIEW_USD || 500)),
  referralFlagDailyUsd: Math.max(1, Number(process.env.REFERRAL_FLAG_DAILY_USD || 1000)),
  // RektBull's payout wallets: KMS keys used only by the trade service, holding only the float the owner tops up.
  kmsPayoutKeyVersion: process.env.KMS_PAYOUT_KEY_VERSION || '', // secp256k1: USDT on BNB Chain, USDC on Base, USDT on Ethereum
  payoutWalletEvm: (process.env.PAYOUT_WALLET_EVM || '').toLowerCase(),
  kmsSolanaPayoutKeyVersion: process.env.KMS_SOLANA_PAYOUT_KEY_VERSION || '', // Ed25519: SOL
  payoutWalletSolana: (process.env.PAYOUT_WALLET_SOLANA || '').trim(),
  // CoW Swap (trade/cow.js, docs/COWSWAP.md): MEV-protected swaps the user signs as an order. RektBull's fee is a CoW
  // partner fee at the Trade desk's rate (SWAP_FEE_BPS, never above CoW's 1% cap) to SWAP_FEE_WALLET_EVM, which CoW
  // pays out weekly in WETH on Ethereum, keeping COW_DAO_SHARE_BPS of it (25% by default).
  cowApiUrl: (process.env.COW_API_URL || 'https://api.cow.fi').replace(/\/+$/, ''),
  cowAppCode: (process.env.COW_APP_CODE || 'RektBull').trim(),
  cowOrderValidSeconds: Math.min(3600, Math.max(120, int(process.env.COW_ORDER_VALID_SECONDS, 1200))), // 20 minutes
  cowDaoShareBps: Math.min(10000, Math.max(0, int(process.env.COW_DAO_SHARE_BPS, 2500))),
  // The most a CoW quote may give below 0x's price for the same trade (trade/cow.js priceCheck, audit TD-7).
  cowMaxPriceGapBps: Math.min(2000, Math.max(50, int(process.env.COW_MAX_PRICE_GAP_BPS, 300))),
  lifiApiKey: (process.env.LIFI_API_KEY || '').trim(),
  lifiIntegrator: (process.env.LIFI_INTEGRATOR || 'rektbull').trim(),
  // The bridges LI.FI may use (its tool keys, /v1/tools): reviewed ones only. A route through any other is refused.
  lifiBridges: (process.env.LIFI_BRIDGES ?? 'across,stargateV2,cctp,cctpFast,relaydepository,mayan,mayanMCTP,mayanFastMCTP,arbitrum,polygon,near')
    .split(',').map(s => s.trim()).filter(s => /^[a-zA-Z0-9]{1,32}$/.test(s)),
  // RektBull's Solana fee wallet (a public address; Solana addresses are case-sensitive). Unset: Solana trades carry no fee.
  swapFeeWalletSolana: (process.env.SWAP_FEE_WALLET_SOLANA || '').trim(),
  // Solana's Yellowstone gRPC stream (providers/yellowstone.js): Chainstack's add-on, or any Yellowstone provider.
  // Unset, the Solana launch feed polls GeckoTerminal and RPC as before. The token is a secret.
  yellowstoneGrpcUrl: (process.env.YELLOWSTONE_GRPC_URL || '').trim(),
  yellowstoneGrpcToken: (process.env.YELLOWSTONE_GRPC_TOKEN || '').trim(),
  // Solana orders (src/trade/solanaOrders.js, docs/SOLANA_ORDERS.md): stop-losses, take-profits and Meme Watch exits
  // through the order program. Off until the program is audited and deployed. All public addresses; the executor's
  // private key is in KMS (Ed25519), used only by the trade service.
  solanaOrdersEnabled: process.env.SOLANA_ORDERS_ENABLED === 'true',
  solanaOrdersProgramId: (process.env.SOLANA_ORDERS_PROGRAM_ID || '').trim(),
  solanaOrdersExecutor: (process.env.SOLANA_ORDERS_EXECUTOR || '').trim(),
  // The program's FEE_WALLET constant, which every fill names; a different one fails onchain.
  solanaOrdersFeeWallet: (process.env.SOLANA_ORDERS_FEE_WALLET || '').trim(),
  // RektBull's own address lookup table for fills' fixed accounts (deploy step 5); optional.
  solanaOrdersLookupTable: (process.env.SOLANA_ORDERS_LOOKUP_TABLE || '').trim(),
  // Off mainnet only, for a program whose upgrade authority is still set (devnet). Refused in production.
  solanaOrdersAllowUpgradeable: process.env.SOLANA_ORDERS_ALLOW_UPGRADEABLE === 'true',
  // The graduation sniper (src/trade/sniper.js, docs/SNIPER.md) on budgets in the order program: off until the program,
  // with budgets, is audited and deployed (it also needs the SOLANA_ORDERS_* settings above).
  sniperEnabled: process.env.SNIPER_ENABLED === 'true',
  sniperCheckAtPct: Number(process.env.SNIPER_CHECK_AT_PCT || 85), // a curve this far sold is checked before it graduates
  sniperMaxChecksPerHour: int(process.env.SNIPER_MAX_CHECKS_PER_HOUR, 60), // free data plans: the checks' own limit
  // Coin checks ahead of time (src/checks/ahead.js, docs/SNIPER.md "Checked ahead of time"): the coins followed wallets
  // bought in the last COIN_CHECKS_AHEAD_WINDOW_MIN minutes, checked every COIN_CHECKS_AHEAD_REFRESH_S, at most
  // COIN_CHECKS_AHEAD_PER_HOUR times an hour in each service (the trade service and the checks service). 0: off.
  coinChecksAheadPerHour: Math.max(0, int(process.env.COIN_CHECKS_AHEAD_PER_HOUR, 120)),
  coinChecksAheadWindowMin: Math.max(1, int(process.env.COIN_CHECKS_AHEAD_WINDOW_MIN, 30)),
  coinChecksAheadRefreshS: Math.max(30, int(process.env.COIN_CHECKS_AHEAD_REFRESH_S, 100)),
  sniperFreshMinutes: int(process.env.SNIPER_FRESH_MINUTES, 180), // a check older than this at migration doesn't count
  sniperMinPoolSol: Number(process.env.SNIPER_MIN_POOL_SOL || 20), // the pool's SOL at migration, at least
  sniperInsiderDropPct: Number(process.env.SNIPER_INSIDER_DROP_PCT || 10), // a launch-bundle group holding this much less: skipped
  sniperSlippageBps: int(process.env.SNIPER_SLIPPAGE_BPS, 1500), // a buy's minimum below the pool's price (PumpSwap's fees included)
  kmsSolanaExecutorKeyVersion: process.env.KMS_SOLANA_EXECUTOR_KEY_VERSION || '',
  // The checks service (SERVICE_ROLE=checks, src/checks/, docs/BUDGET_ORDERS.md): the second key every DEX budget trade
  // needs. Its keys are its own KMS keys (Ed25519 for Solana, secp256k1 for EVM), used only by that service, whose
  // service account alone may sign with them; never the executor's. The addresses are what users' budgets name.
  kmsSolanaCheckerKeyVersion: process.env.KMS_SOLANA_CHECKER_KEY_VERSION || '',
  devSolanaCheckerKey: process.env.DEV_SOLANA_CHECKER_KEY || '', // devnet or a local validator only
  solanaBudgetsChecker: (process.env.SOLANA_BUDGETS_CHECKER || '').trim(),
  kmsCheckerKeyVersion: process.env.KMS_CHECKER_KEY_VERSION || '',
  devCheckerKey: process.env.DEV_CHECKER_KEY || '', // test networks only
  dexBudgetsChecker: (process.env.DEX_BUDGETS_CHECKER || '').trim().toLowerCase(),
  // Where the trade service asks for a check (the checks service's private URL); unset when one process runs both.
  checksServiceUrl: (process.env.CHECKS_SERVICE_URL || '').trim().replace(/\/+$/, ''),
  // The trade service's service account: the only caller the checks service answers (Cloud Run checks the token).
  checksCaller: (process.env.CHECKS_CALLER || '').trim().toLowerCase(),
  // The signing service (SERVICE_ROLE=signer, src/signer/): the only service that may sign with a Hyperliquid agent key.
  // The trade service and the API reach it at SIGNER_SERVICE_URL. It signs only for the accounts in SIGNER_CALLERS (the
  // trade service's), and takes a user's newly signed terms from those or SIGNER_TERMS_CALLERS (the API's, which can
  // never ask for a signature). Its own records live under its own database role (SIGNER_DATABASE_URL); in one-process
  // development they share DATABASE_URL.
  signerServiceUrl: (process.env.SIGNER_SERVICE_URL || '').trim().replace(/\/+$/, ''),
  signerCallers: (process.env.SIGNER_CALLERS || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean),
  signerTermsCallers: (process.env.SIGNER_TERMS_CALLERS || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean),
  signerDatabaseUrl: process.env.SIGNER_DATABASE_URL || '',
  // The daily KMS check's own database role (worker only): reads the signing service's records, writes only its results.
  kmsAuditDatabaseUrl: process.env.KMS_AUDIT_DATABASE_URL || '',
  // EVM: the least out a trade may ask for, below DexScreener's price for it, at most (a second source: its pairs' price,
  // before price impact). A buy is also held to the budget's own price impact.
  checksMaxPriceGapBps: int(process.env.CHECKS_MAX_PRICE_GAP_BPS, 2000),
  // A trade in a pool (the checks audit, CK2-1): the least out a trade may ask for, below the checks service's own
  // executable quote for the same trade, at most: 0x's (EVM) or Jupiter's (Solana), each the best price across the
  // chain's pools, so a pool off the market by more than this can't be traded in. The trade service asks for half of
  // it below what it simulated or was quoted.
  checksPoolGapBps: int(process.env.CHECKS_POOL_PRICE_GAP_BPS, 300),
  // How old a coin's token scan may be when the checks service signs a buy of it (CK2-4: a coin can turn into a
  // honeypot after a clean scan). Everywhere else a scan is kept 6 hours.
  checksCoinScanTtlSeconds: int(process.env.CHECKS_COIN_SCAN_TTL_SECONDS, 300),
  // Through 0x: the least out a trade may ask for, below the checks service's own 0x quote for it, at most (and the
  // slippage that quote's calldata allows). The trade service asks for half of it below what it simulated.
  checksZeroExGapBps: int(process.env.CHECKS_ZEROEX_PRICE_GAP_BPS, 150),
  // How long a check's signature is good for (the program and the contract allow at most 15 minutes).
  checksTtlSeconds: int(process.env.CHECKS_TTL_SECONDS, 120),
  // Devnet or a local validator only, never mainnet or production: a throwaway seed instead of KMS.
  devSolanaExecutorKey: process.env.DEV_SOLANA_EXECUTOR_KEY || '',
  // Orders on BNB Chain and Base (src/trade/memeOrders.js, docs/MEME_ROUTER.md): limit buys, stop-losses,
  // take-profits and Meme Watch exits the user signs, filled through the Meme Router. Off until it's audited and
  // deployed. MEME_ROUTERS is JSON, chain to router address ({"base":"0x…","bsc":"0x…"}). The executor's PUBLIC
  // address is what users' orders name; its private key is in KMS (secp256k1), used only by the trade service.
  memeOrdersEnabled: process.env.MEME_ORDERS_ENABLED === 'true',
  memeRouters: (() => { try { return JSON.parse(process.env.MEME_ROUTERS || '{}'); } catch { return {}; } })(),
  memeOrdersExecutor: (process.env.MEME_ORDERS_EXECUTOR || '').trim().toLowerCase(),
  // Budgets on BNB Chain and Base (src/trade/memeBudgets.js, docs/BUDGET_ORDERS.md "BNB Chain and Base"): the graduation
  // sniper and automatic copy buys within limits RektBull's Meme Budgets contract enforces. Off until it's audited and
  // deployed. MEME_BUDGETS is JSON, chain to contract address. Its executor is its own key (KMS, secp256k1), not the
  // Meme Router's, so their nonces never meet; the PUBLIC address is what users' budgets name. The sniper's other
  // settings (SNIPER_CHECK_AT_PCT and the rest) are shared with Solana's.
  memeBudgetsEnabled: process.env.MEME_BUDGETS_ENABLED === 'true',
  memeBudgets: (() => { try { return JSON.parse(process.env.MEME_BUDGETS || '{}'); } catch { return {}; } })(),
  memeBudgetsExecutor: (process.env.MEME_BUDGETS_EXECUTOR || '').trim().toLowerCase(),
  // RektBullDexBudgets (docs/BUDGET_ORDERS.md, "DEX pools"): JSON, chain to contract ({"base":"0x…","ethereum":"0x…"}).
  // Off until the contract is audited and deployed. Its executor is the meme budgets' (MEME_BUDGETS_EXECUTOR).
  // Copy budgets in DEX pools (src/trade/dexBudgets.js) are on only with DEX_BUDGETS_ENABLED=true, and need the checks
  // service's key (DEX_BUDGETS_CHECKER) as well.
  dexBudgetsEnabled: process.env.DEX_BUDGETS_ENABLED === 'true',
  dexBudgets: (() => { try { return JSON.parse(process.env.DEX_BUDGETS || '{}'); } catch { return {}; } })(),
  kmsMemeBudgetExecutorKeyVersion: process.env.KMS_MEME_BUDGET_EXECUTOR_KEY_VERSION || '',
  sniperMinPoolUsd: Number(process.env.SNIPER_MIN_POOL_USD || 3000), // a graduated coin's pool, in dollars of its quote asset, at least
  // Their triggers over WebSocket (src/trade/memeStream.js): the provider's WebSocket URL per chain. The key is in
  // the URL, so these are secrets (the environment's secret settings, never the repo or chat). Off until set and
  // switched on in the admin panel.
  memeStreamWsBase: (process.env.MEME_STREAM_WS_BASE || '').trim(),
  memeStreamWsBsc: (process.env.MEME_STREAM_WS_BSC || '').trim(),
  // Private submission of the order services' fills (src/trade/privateSend.js, docs/PRIVATE_SEND.md). MEME_PRIVATE_SEND
  // is JSON, chain to privacy RPC URLs ({"bsc":["https://…"]}, '{}' for none); SOLANA_JITO_URL is Jito's block engines,
  // comma-separated ('off' for none; Jito allows one send a second from an address in each region, so several regions
  // take a burst of fills without waiting). Unset, they're on wherever real fills can be sent (production, or a KMS
  // executor key for that chain, as a local Compose run with real fills would have) and off anywhere else (tests, plain
  // development).
  memePrivateSend: (() => {
    if (process.env.MEME_PRIVATE_SEND) { try { return JSON.parse(process.env.MEME_PRIVATE_SEND); } catch { return {}; } }
    const live = process.env.NODE_ENV === 'production' || Boolean(process.env.KMS_MEME_EXECUTOR_KEY_VERSION || process.env.KMS_MEME_BUDGET_EXECUTOR_KEY_VERSION);
    // Ethereum (checks audit, the contract reviewer's note: its public mempool is watched, and a DEX budget's least out
    // leaves room under its simulation): Flashbots Protect sharing only the hash (its builder; reverts never land) and
    // MEV Blocker's full-privacy endpoint (no rebates), docs/PRIVATE_SEND.md.
    return live ? {
      bsc: ['https://rpc.48.club', 'https://bsc.blockrazor.xyz/fullprivacy'],
      ethereum: ['https://rpc.flashbots.net?hint=hash', 'https://rpc.mevblocker.io/fullprivacy'],
    } : {};
  })(),
  solanaJitoUrl: (() => {
    const v = (process.env.SOLANA_JITO_URL || '').trim();
    if (v === 'off') return '';
    const live = process.env.NODE_ENV === 'production' || Boolean(process.env.KMS_SOLANA_EXECUTOR_KEY_VERSION);
    return v || (live ? JITO_REGIONS.map(r => `https://${r}.mainnet.block-engine.jito.wtf`).join(',') : '');
  })(),
  solanaJitoTipMaxLamports: int(process.env.SOLANA_JITO_TIP_MAX_LAMPORTS, 200_000),
  // Helius Sender's staked route for the same fills, at the same time (privateSend.js): its URL with the key in it, so
  // a secret (the environment's secret settings, never the repo or chat). Off until set. Its tip, in lamports (at least
  // Sender's minimum of 5,000 on that route), is paid by the executor only when the fill lands.
  heliusSenderUrl: (process.env.HELIUS_SENDER_URL || '').trim(),
  solanaSenderTipLamports: int(process.env.SOLANA_SENDER_TIP_LAMPORTS, 5000),
  // A privately sent fill not seen onchain after this is sent the usual way too (the same signed transaction).
  privateSendGraceMs: int(process.env.PRIVATE_SEND_GRACE_MS, 12_000),
  // On Ethereum, longer: a relay's builders win only some of its blocks (12 seconds each), and the usual way is the
  // public mempool the relays are there to avoid. Five blocks.
  privateSendGraceMsEthereum: int(process.env.PRIVATE_SEND_GRACE_MS_ETHEREUM, 60_000),
  // KMS only: these orders run on mainnets, so there is no stand-in key (tests inject a signer).
  kmsMemeExecutorKeyVersion: process.env.KMS_MEME_EXECUTOR_KEY_VERSION || '',
  // The session key's PUBLIC address. Its private key is in KMS, used only by the trade service.
  sessionKeyAddress: (process.env.SESSION_KEY_ADDRESS || '').toLowerCase(),
  kmsSessionKeyVersion: process.env.KMS_SESSION_KEY_VERSION || '',
  // Testnets only, never production: a plain private key for the session key, instead of KMS.
  devSessionKey: process.env.DEV_SESSION_KEY || '',
  tradeTickMs: int(process.env.TRADE_TICK_MS, 15000),

  // Region blocks (src/compliance/regions.js): the ONE request header the load balancer sets to the
  // client's two-letter country, e.g. X-Client-Geo-Location (Google Cloud) or CF-IPCountry (Cloudflare).
  // Unset: no country is known, so a venue with blocked countries is blocked for everyone.
  // The origin lock, behind a proxy such as Cloudflare (middleware/origin.js): the proxy adds ORIGIN_SECRET in
  // ORIGIN_SECRET_HEADER to every request it forwards, and others are refused. Only then is the visitor's address
  // read from CLIENT_IP_HEADER (Cloudflare: CF-Connecting-IP).
  originSecret: (process.env.ORIGIN_SECRET || '').trim(),
  originSecretHeader: /^[A-Za-z0-9-]{1,64}$/.test(process.env.ORIGIN_SECRET_HEADER || '') ? process.env.ORIGIN_SECRET_HEADER : 'X-Origin-Secret',
  clientIpHeader: /^[A-Za-z0-9-]{1,64}$/.test(process.env.CLIENT_IP_HEADER || '') ? process.env.CLIENT_IP_HEADER : '',
  geoCountryHeader: /^[A-Za-z0-9-]{1,64}$/.test(process.env.GEO_COUNTRY_HEADER || '') ? process.env.GEO_COUNTRY_HEADER : '',
  // And the region within the country (for blocks such as CA-ON, Ontario): e.g. X-Client-Geo-Subdivision set to
  // Google Cloud's {client_region_subdivision}, or Cloudflare's CF-Region-Code. Unset: a list naming regions of a
  // country blocks that whole country.
  geoSubdivisionHeader: /^[A-Za-z0-9-]{1,64}$/.test(process.env.GEO_SUBDIVISION_HEADER || '') ? process.env.GEO_SUBDIVISION_HEADER : '',

  // Aster perps (docs/ASTER.md). Off until switched on. Manual trading only: the trading key lives in the user's browser.
  asterEnabled: process.env.ASTER_ENABLED === 'true',
  asterNetwork: process.env.ASTER_NETWORK === 'testnet' ? 'testnet' : 'mainnet',
  asterApiBase: /^https:\/\/[a-z0-9.-]+$/.test(process.env.ASTER_API_BASE || '') ? process.env.ASTER_API_BASE : '',
  // RektBull's share of Aster's 2,400 weight a minute per IP, per process; requests are refused past it. The trade
  // service (one instance) and the signing service (up to two) share one outbound address, so their defaults add up to
  // under 2,400 there: 1,000 + 2 × 650 (#247 review). Elsewhere (the web service's own address) 1,800.
  asterWeightPerMinute: int(process.env.ASTER_WEIGHT_PER_MINUTE, { trade: 1000, signer: 650 }[process.env.SERVICE_ROLE] || 1800),
  // Aster Code: RektBull's PUBLIC builder address (registered on Aster, holding at least 100 ASTER in its futures
  // account) and its rate per fill, as Aster takes it ("0.00025" = 0.025%, the owner, 6 December 2026; Aster's cap is 0.001 = 0.1%). Unset address:
  // orders carry no builder and no RektBull fee.
  asterBuilderAddress: /^0x[0-9a-fA-F]{40}$/.test(process.env.ASTER_BUILDER_ADDRESS || '') ? process.env.ASTER_BUILDER_ADDRESS.toLowerCase() : '',
  asterBuilderFeeRate: /^0(\.\d{1,8})?$/.test(process.env.ASTER_BUILDER_FEE_RATE || '') && Number(process.env.ASTER_BUILDER_FEE_RATE) <= 0.001 ? process.env.ASTER_BUILDER_FEE_RATE : '0.00025',

  // Automatic and copy trading on Aster (src/aster/auto.js; the owner's exception of 30 November 2026, CLAUDE.md).
  // Each grant approves a key of its own, made and kept sealed by the signing service (aster/agentKeys.js), approved only
  // locked to RektBull's own outbound address, shared by the trade and signing services (ASTER_AGENT_IP_WHITELIST,
  // comma-separated IPv4 addresses or ranges; docs/DEPLOY.md): automatic trading stays off until that's set.
  asterAutoEnabled: process.env.ASTER_AUTO_ENABLED === 'true',
  asterAgentIpWhitelist: /^(\d{1,3}(\.\d{1,3}){3}(\/\d{1,2})?)(,\d{1,3}(\.\d{1,3}){3}(\/\d{1,2})?)*$/.test(process.env.ASTER_AGENT_IP_WHITELIST || '') ? process.env.ASTER_AGENT_IP_WHITELIST : '',
  // The fees on trades RektBull decides (the owner's call: the same as Hyperliquid's): 0.05% to open, 0.10% to close at a
  // profit, nothing at a loss. Aster's cap is 0.1%.
  asterAutoFeeRate: /^0(\.\d{1,8})?$/.test(process.env.ASTER_AUTO_FEE_RATE || '') && Number(process.env.ASTER_AUTO_FEE_RATE) <= 0.001 ? process.env.ASTER_AUTO_FEE_RATE : '0.0005',
  asterAutoProfitCloseFeeRate: /^0(\.\d{1,8})?$/.test(process.env.ASTER_AUTO_PROFIT_CLOSE_FEE_RATE || '') && Number(process.env.ASTER_AUTO_PROFIT_CLOSE_FEE_RATE) <= 0.001 ? process.env.ASTER_AUTO_PROFIT_CLOSE_FEE_RATE : '0.001',
  asterAutoMaxLeverage: Math.min(50, Math.max(1, int(process.env.ASTER_AUTO_MAX_LEVERAGE, 10))),
  asterAutoPriceBandBps: Math.min(500, Math.max(5, int(process.env.ASTER_AUTO_PRICE_BAND_BPS, 50))),
  asterAutoMinDayVolumeUsd: int(process.env.ASTER_AUTO_MIN_DAY_VOLUME_USD, 5000000),

  // GMX v2 perps on Arbitrum (docs/GMX.md). Off until switched on. Manual trading only: the user's wallet sends every
  // order to GMX's own contracts. RektBull's fee is GMX's UI fee: GMX_UI_FEE_RECEIVER is RektBull's PUBLIC receiver
  // address, whose rate is set onchain by that address (ExchangeRouter.setUiFeeFactor; GMX's cap is 0.1%). The server
  // prepares no order while that rate is above GMX_UI_FEE_TENTHS_BPS (tenths of a basis point: 25 = 0.025%).
  gmxEnabled: process.env.GMX_ENABLED === 'true',
  gmxUiFeeReceiver: /^0x[0-9a-fA-F]{40}$/.test(process.env.GMX_UI_FEE_RECEIVER || '') ? process.env.GMX_UI_FEE_RECEIVER.toLowerCase() : '',
  gmxUiFeeTenthsBps: /^\d{1,3}$/.test(process.env.GMX_UI_FEE_TENTHS_BPS || '') ? Math.min(100, Number(process.env.GMX_UI_FEE_TENTHS_BPS)) : 25,
  gmxMaxLeverage: Math.min(100, Math.max(1.1, Number(process.env.GMX_MAX_LEVERAGE) || 50)),
  // Automatic trading on GMX (docs/GMX.md, "Automatic trading"; signer/gmx.js): off until GMX_AUTO_ENABLED=true. Its
  // orders name a second UI fee receiver (GMX fixes a rate per receiver), whose onchain rate must be at most
  // GMX_AUTO_UI_FEE_TENTHS_BPS (tenths of a basis point: 50 = 0.05%) or nothing is signed.
  gmxAutoEnabled: process.env.GMX_AUTO_ENABLED === 'true',
  gmxAutoUiFeeReceiver: /^0x[0-9a-fA-F]{40}$/.test(process.env.GMX_AUTO_UI_FEE_RECEIVER || '') ? process.env.GMX_AUTO_UI_FEE_RECEIVER.toLowerCase() : '',
  gmxAutoUiFeeTenthsBps: /^\d{1,3}$/.test(process.env.GMX_AUTO_UI_FEE_TENTHS_BPS || '') ? Math.min(100, Number(process.env.GMX_AUTO_UI_FEE_TENTHS_BPS)) : 50,
  // An automatic order's acceptable price: within GMX_AUTO_PRICE_BAND_BPS of GMX's oracle price (GMX cancels it past that).
  gmxAutoPriceBandBps: Math.min(300, Math.max(5, int(process.env.GMX_AUTO_PRICE_BAND_BPS, 50))),
  gmxAutoMaxLeverage: Math.min(50, Math.max(1, int(process.env.GMX_AUTO_MAX_LEVERAGE, 20))),
  // What the key may spend on one transaction: its execution fee to GMX's keepers and its gas (both topped up from the
  // user's WETH by GMX, up to the amount the user set), never more than these.
  gmxAutoMaxExecutionFeeWei: BigInt(/^\d{1,20}$/.test(process.env.GMX_AUTO_MAX_EXECUTION_FEE_WEI || '') ? process.env.GMX_AUTO_MAX_EXECUTION_FEE_WEI : '2000000000000000'),
  gmxAutoMaxGasPriceWei: BigInt(/^\d{1,15}$/.test(process.env.GMX_AUTO_MAX_GAS_PRICE_WEI || '') ? process.env.GMX_AUTO_MAX_GAS_PRICE_WEI : '1000000000'),
  gmxAutoMaxGasLimit: Math.min(20_000_000, Math.max(100_000, int(process.env.GMX_AUTO_MAX_GAS_LIMIT, 6_000_000))),
  // A market with less than this available to open on that side counts as thin: only for users who opt in.
  gmxAutoMinLiquidityUsd: Math.max(0, int(process.env.GMX_AUTO_MIN_LIQUIDITY_USD, 1_000_000)),
  // Following GMX traders (gmx/copy.js): their positions read from GMX's Reader every GMX_COPY_POLL_MS, at most
  // GMX_COPY_MAX_LEADERS traders, in one Multicall3 call per 25 (docs/COST_LIMITS.md).
  gmxCopyPollMs: Math.max(5000, int(process.env.GMX_COPY_POLL_MS, 15000)),
  gmxCopyMaxLeaders: Math.min(500, Math.max(1, int(process.env.GMX_COPY_MAX_LEADERS, 100))),
  // The live feed (src/gmx/copyStream.js): GMX's EventEmitter on Arbitrum logs each position change with the trader's
  // address, pushed over RPC_WS_ARBITRUM (the same secret URL as the Wallet Tracker's, docs/DEPLOY.md), so a followed
  // trader is read the moment it happens. Off while that's unset or GMX_COPY_STREAM=false. While it's live, a trader is
  // read on the poll only every GMX_COPY_BACKSTOP_MS; the feed's reads (one call per 25 traders) are at most
  // GMX_COPY_STREAM_READS_PER_MINUTE; past GMX_COPY_STREAM_DAILY_LOGS pushed logs (each one a billed request) in a UTC
  // day it closes until the next.
  gmxCopyStream: process.env.GMX_COPY_STREAM !== 'false',
  gmxCopyStreamWs: (process.env.RPC_WS_ARBITRUM || '').trim(),
  gmxCopyBackstopMs: Math.min(120000, Math.max(15000, int(process.env.GMX_COPY_BACKSTOP_MS, 60000))),
  gmxCopyStreamDailyLogs: Math.min(1_000_000, Math.max(1000, int(process.env.GMX_COPY_STREAM_DAILY_LOGS, 50_000))),
  gmxCopyStreamReadsPerMinute: Math.min(600, Math.max(10, int(process.env.GMX_COPY_STREAM_READS_PER_MINUTE, 120))),
  // RektBull's GMX referral code (GMX's own referral program, docs/GMX.md): its name as registered on GMX's
  // ReferralStorage, and the PUBLIC address that registered it. Orders carry it only for a trader with no code of their
  // own, and only while GMX records it as that address's; either unset, orders carry none.
  gmxReferralCode: /^[A-Za-z0-9_]{1,20}$/.test(process.env.GMX_REFERRAL_CODE || '') ? process.env.GMX_REFERRAL_CODE : '',
  gmxReferralOwner: /^0x[0-9a-fA-F]{40}$/.test(process.env.GMX_REFERRAL_OWNER || '') ? process.env.GMX_REFERRAL_OWNER.toLowerCase() : '',

  // Hyperliquid perps (docs/HYPERLIQUID.md). Off until switched on.
  hlEnabled: process.env.HL_ENABLED === 'true',
  hlNetwork: process.env.HL_NETWORK === 'testnet' ? 'testnet' : 'mainnet',
  // RektBull's share of Hyperliquid's 1,200 weight a minute per IP; reads are refused past it.
  hlWeightPerMinute: int(process.env.HL_WEIGHT_PER_MINUTE, 1000),
  // The perps pages' charts (src/charts/candles.js, docs/CHARTS.md): candle reads a minute, per venue and process, kept
  // well under each venue's budget so charts never take the reads trading needs. Hyperliquid's weigh 20 each (15 is 300
  // of HL_WEIGHT_PER_MINUTE's 1,000), Aster's 2 (60 is 120 of ASTER_WEIGHT_PER_MINUTE's 1,000 in the trade service, 1,800 elsewhere); GMX's API has no weights.
  chartHlReadsPerMinute: int(process.env.CHART_HL_READS_PER_MINUTE, 15),
  chartAsterReadsPerMinute: int(process.env.CHART_ASTER_READS_PER_MINUTE, 60),
  chartGmxReadsPerMinute: int(process.env.CHART_GMX_READS_PER_MINUTE, 60),
  // Token pages' reads a minute, per process (docs/COST_LIMITS.md): GeckoTerminal's trades and candles (its free plan
  // is about 30 calls a minute, shared with the Launches feed's fallback), and Solana RPC holder lists (up to 4 calls each,
  // on the endpoints the Safety desk's quick check uses).
  tokenGtReadsPerMinute: int(process.env.TOKEN_GT_READS_PER_MINUTE, 15),
  tokenSolanaHolderReadsPerMinute: int(process.env.TOKEN_SOLANA_HOLDER_READS_PER_MINUTE, 20),
  // The builder code: RektBull's PUBLIC address that Hyperliquid pays the fee to on each fill, and the fee in
  // tenths of a basis point (25 = 0.025%, the owner, 6 December 2026). Unset address: orders carry no builder field and no RektBull fee.
  hlBuilderAddress: /^0x[0-9a-fA-F]{40}$/.test(process.env.HL_BUILDER_ADDRESS || '') ? process.env.HL_BUILDER_ADDRESS.toLowerCase() : '',
  hlBuilderFeeTenthsBps: Math.min(100, Math.max(0, int(process.env.HL_BUILDER_FEE_TENTHS_BPS, 25))), // Hyperliquid's cap on perps is 0.1% (100)
  // The fee on an order from a RektBull proposal (hyperliquid/protect.js), 0.05% by default: the owner, 23 November 2026.
  // Only an order matching a live proposal may carry it (hyperliquid/relay.js); the user's own orders carry the fee above.
  hlProposalFeeTenthsBps: Math.min(100, Math.max(0, int(process.env.HL_PROPOSAL_FEE_TENTHS_BPS, 50))),
  // The fees on the orders RektBull itself decides (hyperliquid/auto.js: the AI's and copy trading's, source 'agent'),
  // the owner's call of 26 November 2026: HL_AUTO_FEE_TENTHS_BPS to open (0.05%), HL_AUTO_PROFIT_CLOSE_FEE_TENTHS_BPS to
  // close at a profit (0.10%, Hyperliquid's cap on perps), nothing to close at a loss. Orders the user queues carry
  // their own 0.025%. The relay accepts these only from the trade service.
  hlAutoFeeTenthsBps: Math.min(100, Math.max(0, int(process.env.HL_AUTO_FEE_TENTHS_BPS, 50))),
  hlAutoProfitCloseFeeTenthsBps: Math.min(100, Math.max(0, int(process.env.HL_AUTO_PROFIT_CLOSE_FEE_TENTHS_BPS, 100))),
  // Automatic trading only opens positions in markets at least this deep (both must hold).
  // HIP-3 (builder-deployed) perp dexes the Perps page lists, by name (docs/HYPERLIQUID.md "HIP-3 markets"). Each is run by
  // its deployer, who sets its prices: add one only after reviewing it. Only dexes margined in USDC are traded.
  hlHip3Dexes: (process.env.HL_HIP3_DEXES === undefined ? 'xyz' : process.env.HL_HIP3_DEXES).split(',').map(s => s.trim()).filter(s => /^[a-z0-9]{1,8}$/i.test(s)),
  // The market rules for automatic opens (src/hyperliquid/rules.js, docs/HYPERLIQUID.md "Which markets automatic trading
  // opens in"). Below these a market is "thin": opened only for users who opted in. Open interest (HL_AUTO_NEW_MIN_… in a
  // market's first week), and average daily volume over the days it's been listed, up to 7.
  hlAutoMinOpenInterestUsd: int(process.env.HL_AUTO_MIN_OPEN_INTEREST_USD, 5000000),
  hlAutoNewMinOpenInterestUsd: int(process.env.HL_AUTO_NEW_MIN_OPEN_INTEREST_USD, 2000000),
  hlAutoMinDayVolumeUsd: int(process.env.HL_AUTO_MIN_DAY_VOLUME_USD, 2000000),
  // Never waived: Hyperliquid's oracle within this of the same thing's price on Coinbase or Kraken (where it trades
  // there), and an order at most this share of the book it would close into, within the price band.
  hlAutoOutsidePriceBps: Math.min(500, Math.max(5, int(process.env.HL_AUTO_OUTSIDE_PRICE_BPS, 50))),
  hlAutoBookSharePct: Math.min(100, Math.max(1, int(process.env.HL_AUTO_BOOK_SHARE_PCT, 25))),
  // HIP-3 dexes automatic trading may open on (each also in HL_HIP3_DEXES), reviewed one by one: their deployers set
  // their prices, so a stock is opened only while its market is open (or for users who opted in) and its price agrees
  // with Kraken's tokenized stock.
  hlAutoHip3Dexes: (process.env.HL_AUTO_HIP3_DEXES === undefined ? 'xyz' : process.env.HL_AUTO_HIP3_DEXES).split(',').map(s => s.trim()).filter(s => /^[a-z0-9]{1,8}$/i.test(s)),
  // Automatic trading (src/hyperliquid/auto.js): off until switched on. Each grant has its own agent key
  // (src/hyperliquid/agentKeys.js), kept as HL_AGENT_KEY_STORAGE says when it's made (a key keeps its storage after):
  //   - envelope (the default): the signing service makes the key and keeps it sealed under its KMS wrap key,
  //     KMS_AGENT_WRAP_KEY (projects/…/locations/…/keyRings/…/cryptoKeys/…, an HSM ENCRYPT_DECRYPT key only the signing
  //     service may use; src/signer/keystore.js);
  //   - hsm: the trade service makes the key in Cloud KMS on this key ring (projects/…/locations/…/keyRings/hl-agents),
  //     where it never leaves an HSM. Idle until the owner moves Hyperliquid onto it (docs/HYPERLIQUID.md).
  // Any other value makes no keys. A signed-in account with money on Hyperliquid may ask for at most
  // HL_AGENT_KEYS_PER_ACCOUNT_DAY keys a day, and at most HL_AGENT_KEYS_MAX may be open (asked for, ready or granted) at once.
  hlAutoEnabled: process.env.HL_AUTO_ENABLED === 'true',
  hlAgentKeyStorage: (s => (['envelope', 'hsm'].includes(s) ? s : null))((process.env.HL_AGENT_KEY_STORAGE || 'envelope').trim().toLowerCase()),
  kmsAgentWrapKey: (process.env.KMS_AGENT_WRAP_KEY || '').trim(),
  kmsHlAgentKeyRing: process.env.KMS_HL_AGENT_KEY_RING || '',
  hlAgentKeysPerAccountDay: Math.min(10, Math.max(1, int(process.env.HL_AGENT_KEYS_PER_ACCOUNT_DAY, 3))),
  hlAgentKeysMax: Math.max(1, int(process.env.HL_AGENT_KEYS_MAX, 500)),
  // The most leverage an automatic position may use (and the user may allow), and how far from Hyperliquid's
  // mark price an automatic order may fill, in basis points (also the most mark and oracle may differ).
  hlAutoMaxLeverage: Math.min(50, Math.max(1, int(process.env.HL_AUTO_MAX_LEVERAGE, 10))),
  hlAutoPriceBandBps: Math.min(500, Math.max(5, int(process.env.HL_AUTO_PRICE_BAND_BPS, 50))),
  // Copy trading (src/hyperliquid/copy.js): off until switched on, and needs automatic trading on too. Each watched
  // trader's positions are read every HL_COPY_POLL_MS (clearinghouseState, weight 2); at most HL_COPY_MAX_LEADERS
  // traders are watched (docs/COST_LIMITS.md). A copy isn't opened once the price has moved HL_COPY_MAX_DRIFT_BPS
  // against the follower since the trader's entry.
  hlCopyEnabled: process.env.HL_COPY_ENABLED === 'true',
  hlCopyPollMs: Math.max(5000, int(process.env.HL_COPY_POLL_MS, 15000)),
  hlCopyMaxLeaders: Math.min(200, Math.max(1, int(process.env.HL_COPY_MAX_LEADERS, 30))),
  hlCopyMaxDriftBps: Math.min(1000, Math.max(5, int(process.env.HL_COPY_MAX_DRIFT_BPS, 100))),
  // The trades feed (src/hyperliquid/copyStream.js): Hyperliquid's public WebSocket pushes every trade, each naming its
  // buyer and seller, so a followed trader's trade has their positions read at once rather than at the next poll. On
  // unless HL_COPY_STREAM=false. While it's live, a trader is read on the poll only every HL_COPY_BACKSTOP_MS; the feed's
  // reads are at most HL_COPY_STREAM_READS_PER_MINUTE in all, and HL_COPY_STREAM_GAP_MS apart for one trader.
  hlCopyStream: process.env.HL_COPY_STREAM !== 'false',
  hlCopyBackstopMs: Math.min(120000, Math.max(15000, int(process.env.HL_COPY_BACKSTOP_MS, 30000))),
  hlCopyStreamReadsPerMinute: Math.min(300, Math.max(10, int(process.env.HL_COPY_STREAM_READS_PER_MINUTE, 60))),
  hlCopyStreamGapMs: Math.min(30000, Math.max(1000, int(process.env.HL_COPY_STREAM_GAP_MS, 2000))),

  // Claim fees: the share of claimed airdrops and rewards sent to RektBull, in a
  // transfer the user signs next to the claim (receive-only wallet; unset = no fee).
  claimFeeWalletEvm: (process.env.CLAIM_FEE_WALLET_EVM || '').toLowerCase(),
  // The 0.1% yield move fee goes here (defaults to the claim fee wallet).
  yieldFeeWalletEvm: (process.env.YIELD_FEE_WALLET_EVM || '').toLowerCase(),
  // Automatic yield rebalancing (session keys and the Yield Router): built, and off until it's audited and switched on.
  yieldAutoEnabled: process.env.YIELD_AUTO_ENABLED === 'true',
  // {"8453": "0x…"}: the deployed Yield Router on each chain (none yet).
  yieldRouters: json('YIELD_ROUTERS', {}),

  // Polymarket (docs/POLYMARKET.md). Off until switched on; orders are signed by the user's wallet and sent from their browser.
  polymarketEnabled: process.env.POLYMARKET_ENABLED === 'true',
  // RektBull's builder code: a PUBLIC 32-byte id from polymarket.com > Settings > Builders, signed into every order.
  // Polymarket pays the builder fee on fills only. Without it no order is prepared (an unpaid desk isn't offered).
  polymarketBuilderCode: /^0x[0-9a-fA-F]{64}$/.test(process.env.POLYMARKET_BUILDER_CODE || '') ? process.env.POLYMARKET_BUILDER_CODE.toLowerCase() : '',
  // The fee rates set on that builder profile, in basis points (1 = 0.01%). Polymarket charges what the PROFILE says
  // (taker at most 100, maker at most 50, whole basis points); these must say the same, since users are shown them.
  polymarketTakerFeeBps: Math.min(100, Math.max(0, int(process.env.POLYMARKET_BUILDER_TAKER_FEE_BPS, 10))),
  polymarketMakerFeeBps: Math.min(50, Math.max(0, int(process.env.POLYMARKET_BUILDER_MAKER_FEE_BPS, 10))),
  // RektBull's AI builder code: a second builder profile, signed only into orders from an AI proposal or an automatic
  // entry (polymarket/builders.js), at that profile's rates (by default Polymarket's highest: 1% taker, 0.5% maker).
  polymarketAiBuilderCode: /^0x[0-9a-fA-F]{64}$/.test(process.env.POLYMARKET_AI_BUILDER_CODE || '') ? process.env.POLYMARKET_AI_BUILDER_CODE.toLowerCase() : '',
  polymarketAiTakerFeeBps: Math.min(100, Math.max(0, int(process.env.POLYMARKET_AI_BUILDER_TAKER_FEE_BPS, 100))),
  polymarketAiMakerFeeBps: Math.min(50, Math.max(0, int(process.env.POLYMARKET_AI_BUILDER_MAKER_FEE_BPS, 50))),
  // Where the profit share on redemptions goes (catalog: polymarket_profit): a PUBLIC address only. Unset: no profit share.
  polymarketFeeWallet: /^0x[0-9a-fA-F]{40}$/.test(process.env.POLYMARKET_FEE_WALLET || '') ? process.env.POLYMARKET_FEE_WALLET : '',
  // RektBull's own Builder API key, for Polymarket's gasless relayer (wallet set-up, redemptions). RektBull's secret, never a user's.
  polymarketBuilderApiKey: process.env.POLYMARKET_BUILDER_API_KEY || '',
  polymarketBuilderApiSecret: process.env.POLYMARKET_BUILDER_API_SECRET || '',
  polymarketBuilderApiPassphrase: process.env.POLYMARKET_BUILDER_API_PASSPHRASE || '',
  // Automatic Polymarket trading (src/polymarket/auto.js): RektBull's Session Key, KMS in production (trade service only);
  // POLYMARKET_SESSION_ADDRESS is its PUBLIC address users authorize. DEV_POLYMARKET_SESSION_KEY: tests only, never production.
  polymarketSessionAddress: /^0x[0-9a-fA-F]{40}$/.test(process.env.POLYMARKET_SESSION_ADDRESS || '') ? process.env.POLYMARKET_SESSION_ADDRESS.toLowerCase() : '',
  kmsPolymarketSessionKeyVersion: process.env.KMS_POLYMARKET_SESSION_KEY_VERSION || '',
  devPolymarketSessionKey: process.env.DEV_POLYMARKET_SESSION_KEY || '',
  polymarketAutoEnabled: process.env.POLYMARKET_AUTO_ENABLED === 'true',
  // Copy trading on Polymarket (src/polymarket/copy.js): followed traders' trades, read from Polymarket's Data API by the
  // trade service. POLYMARKET_COPY_ENABLED turns on following (and one-tap copies); automatic copies also need automatic
  // trading above. At most POLYMARKET_COPY_MAX_LEADERS traders are read, each every POLYMARKET_COPY_POLL_MS; a trade older
  // than POLYMARKET_COPY_MAX_AGE_S when it's read isn't copied automatically.
  polymarketCopyEnabled: process.env.POLYMARKET_COPY_ENABLED === 'true',
  polymarketCopyPollMs: Math.max(5000, int(process.env.POLYMARKET_COPY_POLL_MS, 15000)),
  polymarketCopyMaxLeaders: Math.max(1, int(process.env.POLYMARKET_COPY_MAX_LEADERS, 200)),
  polymarketCopyMaxAgeS: Math.max(30, int(process.env.POLYMARKET_COPY_MAX_AGE_S, 300)),
  // The live feed (src/polymarket/copyStream.js): Polymarket's exchange contracts' OrderFilled logs on Polygon, pushed
  // over POLYMARKET_COPY_STREAM_WS (the provider's wss:// URL, its key in it: a secret, in the environment's secret
  // settings), filtered to the followed traders, so a followed trader's trade is read at once rather than at the next
  // poll. Off while it's unset or POLYMARKET_COPY_STREAM=false. While it's live, a trader is read on the poll only every
  // POLYMARKET_COPY_BACKSTOP_MS; the feed reads one trader at most every POLYMARKET_COPY_STREAM_GAP_MS, and
  // POLYMARKET_COPY_STREAM_READS_PER_MINUTE in all; past POLYMARKET_COPY_STREAM_DAILY_LOGS pushed logs (each one a billed
  // request) in a UTC day, it closes until the next.
  polymarketCopyStream: process.env.POLYMARKET_COPY_STREAM !== 'false',
  polymarketCopyStreamWs: (process.env.POLYMARKET_COPY_STREAM_WS || '').trim(),
  polymarketCopyFromFills: process.env.POLYMARKET_COPY_FROM_FILLS !== 'false',
  polymarketCopyStreamDailyLogs: Math.min(1_000_000, Math.max(1000, int(process.env.POLYMARKET_COPY_STREAM_DAILY_LOGS, 100_000))),
  polymarketCopyBackstopMs: Math.min(120000, Math.max(15000, int(process.env.POLYMARKET_COPY_BACKSTOP_MS, 30000))),
  polymarketCopyStreamReadsPerMinute: Math.min(600, Math.max(10, int(process.env.POLYMARKET_COPY_STREAM_READS_PER_MINUTE, 120))),
  polymarketCopyStreamGapMs: Math.min(30000, Math.max(1000, int(process.env.POLYMARKET_COPY_STREAM_GAP_MS, 2000))),
  // Automatic copies trade only where the trader can't easily set the price (audit B, finding 5): the best bid and ask at
  // most this many cents apart, the market's liquidity at least this, and the fill at most this far past the best price.
  polymarketCopyMaxSpreadCents: Math.min(50, Math.max(1, int(process.env.POLYMARKET_COPY_MAX_SPREAD_CENTS, 5))),
  polymarketCopyMinLiquidityUsd: Math.max(0, int(process.env.POLYMARKET_COPY_MIN_LIQUIDITY_USD, 5000)),
  polymarketCopyMaxSlippagePct: Math.min(50, Math.max(1, int(process.env.POLYMARKET_COPY_MAX_SLIPPAGE_PCT, 5))),

  // Payments: x402 (pay per call in USDC on Base)
  x402PayTo: (process.env.X402_PAY_TO || '').toLowerCase(),
  x402Network: process.env.X402_NETWORK || 'base',
  cdpApiKeyId: process.env.CDP_API_KEY_ID || '',
  cdpApiKeySecret: process.env.CDP_API_KEY_SECRET || '',

  // Payments: NOWPayments, a hosted checkout in many coins, forwarded to the payout wallet set in its dashboard.
  nowpaymentsEnabled: process.env.NOWPAYMENTS_ENABLED === 'true',
  nowpaymentsApiKey: process.env.NOWPAYMENTS_API_KEY || '',
  nowpaymentsIpnSecret: process.env.NOWPAYMENTS_IPN_SECRET || '',
  nowpaymentsApiBase: process.env.NOWPAYMENTS_API_BASE || 'https://api.nowpayments.io/v1',

  // Payments: direct top-ups (src/payments/directTopups.js): USDT/USDC sent from the account's own wallet straight to
  // one treasury, so nothing is swept. EVM: TOPUP_TREASURY_EVM, or X402_PAY_TO when unset. Solana (USDC): its own.
  topupTreasuryEvm: (process.env.TOPUP_TREASURY_EVM || process.env.X402_PAY_TO || '').trim().toLowerCase(),
  topupTreasurySolana: (process.env.TOPUP_TREASURY_SOLANA || '').trim(),
  // How long a direct top-up is watched for its transfer (its tagged amount is kept for it until then).
  directTopupWatchHours: int(process.env.DIRECT_TOPUP_WATCH_HOURS, 24),
  maxTopUpCents: int(process.env.MAX_TOP_UP_CENTS, 1000000),

  // Payments: stablecoin deposits (credits top-ups)
  depositXpub: process.env.CRYPTO_DEPOSIT_XPUB || '',
  paymentChains: list(process.env.PAYMENT_CHAINS || 'ethereum,bsc,base'),
  // Chains approval cleanup scans (default: every EVM chain RektBull reads).
  approvalChains: process.env.APPROVAL_CHAINS ? list(process.env.APPROVAL_CHAINS) : null,
  invoiceExpiryMinutes: int(process.env.INVOICE_EXPIRY_MINUTES, 60),
  minTopUpCents: int(process.env.MIN_TOP_UP_CENTS, 500),
  watcherIntervalMs: int(process.env.WATCHER_INTERVAL_MS, 20000),
  watcherMaxBlockRange: int(process.env.WATCHER_MAX_BLOCK_RANGE, 500),
  // How long after an invoice a deposit address keeps being watched.
  watchAddressDays: int(process.env.WATCH_ADDRESS_DAYS, 30),
};

module.exports = env;
