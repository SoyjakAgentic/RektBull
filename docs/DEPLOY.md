# Deploying

*The order to do all this in, who does each step, and the launch smoke test:
[LAUNCH_PLAN.md](LAUNCH_PLAN.md). The launch is the Safety desk alone, so
`rektbull-trade` isn't deployed (`_DEPLOY_TRADE=false`).*

One Docker image, three Cloud Run services (`cloudbuild.yaml`):

| Service | Role | Scaling |
|---|---|---|
| `rektbull-api` | `SERVICE_ROLE=web` | With traffic, public |
| `rektbull-worker` | `SERVICE_ROLE=worker` | Exactly 1 instance, CPU always on, private (the deposit watcher must run continuously) |
| `rektbull-trade` | `SERVICE_ROLE=trade` | Exactly 1 instance, private, **its own service account**: the only identity that may sign with RektBull's KMS keys |

Migrations run on start.

## One-time setup

1. **A separate Google Cloud project** for RektBull, so its secrets, database
   and billing are apart from Soyjak's.
2. **Postgres**: Cloud SQL (small instance) or a free Neon/Supabase plan to start.
3. **Artifact Registry** repository named `rektbull` in the region in `cloudbuild.yaml`.
4. **Secrets** in Secret Manager, named as in `cloudbuild.yaml` (the full
   list, and which service reads each, is in [LAUNCH_PLAN.md](LAUNCH_PLAN.md)
   section 4). Every secret named there must exist, or the deploy fails.
5. Non-secret settings (`X402_PAY_TO`, `CRYPTO_DEPOSIT_XPUB`,
   `PAYMENT_CHAINS`, `RPC_URLS_*`, `PROVIDER_DAILY_LIMITS`, `ADMIN_WALLETS`,
   `PUBLIC_URL`, `SIWE_*`, …) as environment variables on the services, set
   once with `gcloud run services update --update-env-vars`. Deploys keep them:
   `cloudbuild.yaml` only updates `SERVICE_ROLE`. `RPC_URLS_*` hold API keys
   in their URLs, so restrict those keys in the provider's dashboard. The
   WebSocket URLs (`RPC_WS_<CHAIN>` for the Wallet Tracker, on the worker;
   `MEME_STREAM_WS_*` for the order triggers, on the trade service) carry the
   same keys: put them in the environment's secret settings.
6. A Cloud Build trigger on pushes to `main`.

## Privacy page

`/privacy` names who runs RektBull and where privacy requests go: set
`OPERATOR_NAME` (the person or company responsible) and `PRIVACY_CONTACT`
(an address someone reads) before launch. The page states what each
feature keeps and for how long; `src/privacy/retention.js` deletes data on
those same periods (the worker runs it hourly). Change both together, and
have the page reviewed by a lawyer for the places you serve.

## Alerts: Telegram, email, browser push

The risk monitor sends alerts to whatever each user links. Each channel is
optional; one that isn't set up shows as "not available yet" on the page.
Set `PUBLIC_URL=https://rektbull.com` so links in alerts point to the site.

**Telegram** (free):
1. In Telegram, message @BotFather: `/newbot`, name it **RektBull** (it sends
   alerts and is the Group Guard bot, so the name is what group members see)
   and get its token. `/setprivacy` → Enable, and `/setjoingroups` → Enable.
   Group Guard is made an admin in each group, and admins receive every
   message even with privacy on; members' joins come as `chat_member`
   updates, which Telegram sends only when listed in `allowed_updates` below.
   Give it the bull's calm face as its picture (`public/brand/`).
2. Set `TELEGRAM_BOT_TOKEN`, `TELEGRAM_BOT_USERNAME` (without @), and
   `TELEGRAM_WEBHOOK_SECRET` (a long random string: `openssl rand -hex 32`).
3. Point Telegram at the web service, with the same secret:
   ```bash
   curl "https://api.telegram.org/bot$TELEGRAM_BOT_TOKEN/setWebhook" \
     -d url=https://rektbull.com/v1/telegram/webhook \
     -d secret_token=$TELEGRAM_WEBHOOK_SECRET -d 'allowed_updates=["message","edited_message","my_chat_member","chat_member","callback_query"]'
   ```
   Requests without that secret are refused.

**Email** (Resend; another provider is one function in `src/alerts/transports.js`):
1. Create a Resend account, add and verify the sending domain (it gives
   SPF and DKIM records for rektbull.com's DNS). Without them, alerts land
   in spam.
2. Set `RESEND_API_KEY` and `EMAIL_FROM` (e.g. `RektBull <alerts@rektbull.com>`).
   Every alert email has a one-click unsubscribe link and header.
3. For the weekly newsletter, also set `OPERATOR_POSTAL_ADDRESS` (it goes in
   every newsletter's footer; nothing is sent without it). Resend's free
   plan sends 100 emails a day: move to its paid plan before the list
   nears that.

**Browser push** (free; Web Push with VAPID):
1. `npx web-push generate-vapid-keys` once. Keep the private key secret
   (Secret Manager), and never change the pair: changing it ends every
   existing subscription.
2. Set `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` and `VAPID_SUBJECT`
   (`mailto:` an address you read).

The worker sends due alerts every 20 seconds, retrying a failed send after
1, 5 and 30 minutes, then 2 and 6 hours. A channel that can't work any more
(bot blocked, browser unsubscribed, address rejected) is switched off and the
user sees why.

## The contract analyzer (Contract Audit)

Slither runs in its own small service, `analyzer/` (ported from Soyjak): its
own image and Cloud Run service, so the API's image stays Node-only and a
large analysis gets its own memory. It compiles each contract with the solc
version it was verified with (installed on first use and checked against its
published hash) and runs Slither's detectors; nothing in a contract is run.

1. Build and deploy it (once, and again only when Slither is upgraded):
   ```bash
   gcloud builds submit analyzer --config analyzer/cloudbuild.yaml --substitutions=_REGION=<region>
   ```
   It deploys `rektbull-analyzer`: private (`--no-allow-unauthenticated`),
   2 CPU and 4 GiB, one analysis per instance, scaled to zero between audits
   (the first audit after a quiet spell waits a few seconds to start).
2. Let the worker call it, and only the worker (it runs the audits):
   ```bash
   gcloud run services add-iam-policy-binding rektbull-analyzer --region=<region> \
     --member=serviceAccount:rektbull-worker@<project>.iam.gserviceaccount.com --role=roles/run.invoker
   ```
   On Cloud Run each call carries an ID token for that account
   (`src/services/contractAudit.js`).
3. Set `ANALYZER_URL` on `rektbull-worker` to the service's `run.app` address.
   Unset, or if it's down, each audit fails and is given back: nobody is charged.

An audit can take a few minutes, longer than a proxy in front of the site
(Cloudflare) lets one request run, so it runs on the worker
(`src/payments/backgroundRuns.js`): the API charges and queues it and answers
at once with its id, and the page reads it back from `GET /v1/runs/:id`. A
failed audit is given back; an x402 payment is settled only after it succeeds. CI builds the image, checks
it finds the bugs planted in `analyzer/test/vulnerable.json`, and runs
`test/contractAudit.test.js` against it.

## Domain: rektbull.com

- Map `rektbull.com` to `rektbull-api` (Cloud Run domain mapping, or a load
  balancer). The same service serves the website and the API under `/v1`,
  and the extension and the Snap call `https://rektbull.com`. Redirect
  `www.rektbull.com` to it.
- Register `rektbull.app` and redirect it to `rektbull.com`.
- **Email authentication before any alert email goes out:** SPF, DKIM and
  DMARC records for `rektbull.com` (start DMARC at `p=quarantine`). For a
  safety brand, spoofed email from your domain would do real damage. If the
  domain sends no mail yet, publish `v=spf1 -all` and `p=reject` now so no
  one can send as it.
- Set `SIWE_DOMAIN` and `SIWE_URI` to the website's real domain, or wallets
  will show a mismatch warning on sign-in.

## RektBull's own keys in Google Cloud KMS

Only RektBull's own key lives in KMS: the session key that uses users'
trading permissions. It also pays the gas for the trades it sends (MetaMask's
Redeemer rule means it must send them itself), so keep a little ETH on it. **Never user keys**; users sign with
their own wallets. The fee wallet and treasury are receive-only and stay cold
(a Safe or hardware wallet), outside KMS.

```bash
gcloud kms keyrings create rektbull --location=us-central1
gcloud kms keys create session-key --keyring=rektbull --location=us-central1 \
  --purpose=asymmetric-signing --default-algorithm=ec-sign-secp256k1-sha256 --protection-level=hsm

gcloud iam service-accounts create rektbull-trade
gcloud kms keys add-iam-policy-binding session-key --keyring=rektbull --location=us-central1 \
  --member=serviceAccount:rektbull-trade@$PROJECT_ID.iam.gserviceaccount.com \
  --role=roles/cloudkms.signerVerifier
```

- Grant the signer role **on this key only**, and **only** to
  `rektbull-trade`. The API and worker services must have no KMS role.
- Set `KMS_SESSION_KEY_VERSION` on the trade service
  (full `…/cryptoKeyVersions/1` names). Put the session key's public address in
  `SESSION_KEY_ADDRESS` on the API (it only needs the address); the trade
  service derives it from KMS and the two must match.
- Turn on **Data Access audit logs** for Cloud KMS. Every signature is then
  logged. RektBull writes each signature it asks for to `key_signatures` first
  (digest and purpose), so any KMS signature without a matching row is an alarm.
- Emergency stop: remove `rektbull-trade`'s binding on `session-key`. Automatic
  trading stops at once; no user funds are at risk either way.
- The same for each venue key: `polymarket-session` (Polymarket) and **`aster-agent`**
  (Aster, docs/ASTER.md): create it as above, grant `rektbull-trade` the signer role on it alone, set
  `KMS_ASTER_AGENT_KEY_VERSION` on the trade service and its address as `ASTER_AGENT_ADDRESS`. Hyperliquid's agent
  keys are one per grant, on their own key ring: next section.

## Hyperliquid agent keys (one per grant)

Hyperliquid trades an agent's orders on the one account that approved it, so the trade service makes a key for each
grant on its own ring (docs/HYPERLIQUID.md, "The agent keys"). It gets a custom role on **that ring only**: create keys,
read them, and disable them. It can't sign with them: only the signing service can (below). Never destroy, never
import, and no one but the owner can change who may (`setIamPolicy`, which `roles/cloudkms.admin` would include).

```bash
gcloud kms keyrings create hl-agents --location=us-central1
gcloud iam roles create rektbullHlAgentKeys --project=$PROJECT_ID --title="RektBull HL agent keys (make, read, disable)" \
  --permissions=cloudkms.cryptoKeys.create,cloudkms.cryptoKeys.get,cloudkms.cryptoKeyVersions.get,cloudkms.cryptoKeyVersions.viewPublicKey,cloudkms.cryptoKeyVersions.update
gcloud kms keyrings add-iam-policy-binding hl-agents --location=us-central1 \
  --member=serviceAccount:rektbull-trade@$PROJECT_ID.iam.gserviceaccount.com \
  --role=projects/$PROJECT_ID/roles/rektbullHlAgentKeys
# Upgrading a role made before the signing service: take signing away from the trade service.
gcloud iam roles update rektbullHlAgentKeys --project=$PROJECT_ID \
  --permissions=cloudkms.cryptoKeys.create,cloudkms.cryptoKeys.get,cloudkms.cryptoKeyVersions.get,cloudkms.cryptoKeyVersions.viewPublicKey,cloudkms.cryptoKeyVersions.update
# The worker reads KMS's audit logs for the daily check, and has no KMS role.
gcloud projects add-iam-policy-binding $PROJECT_ID \
  --member=serviceAccount:rektbull-worker@$PROJECT_ID.iam.gserviceaccount.com --role=roles/logging.privateLogViewer
# Org policies on the project: HSM keys only, destroy only what's disabled, and at least 30 days before it happens.
gcloud resource-manager org-policies allow cloudkms.allowedProtectionLevels HSM --project=$PROJECT_ID
gcloud resource-manager org-policies enable-enforce cloudkms.disableBeforeDestroy --project=$PROJECT_ID
gcloud resource-manager org-policies allow cloudkms.minimumDestroyScheduledDuration in:30d --project=$PROJECT_ID
```

- **No one gets `cloudkms.importJobs.create`** (nor `roles/cloudkms.admin` or `roles/cloudkms.importer`) on this
  project: that is what keeps keys from being imported, since Google has no org policy that blocks import itself. The
  trade service also refuses a version KMS shows as imported, and the daily check alerts on any import on the ring.
- **Destroying is the owner's alone** (`cloudkms.cryptoKeyVersions.destroy`, on the owner's own account, never a
  service account): `node scripts/hl-agent-keys.js projects/$PROJECT_ID/locations/us-central1/keyRings/hl-agents --yes`
  weekly, with the owner's own credentials, schedules destruction of the disabled keys. Google says only that
  destroyed versions aren't billed, so count each as about $2.50 a month until it's destroyed, 30 days after that.
- Turn on **Data Access audit logs** for Cloud KMS (above). The worker checks each UTC day against `key_signatures`
  and alerts the owners (`kms_audit_runs`).
- Set `KMS_HL_AGENT_KEY_RING=projects/$PROJECT_ID/locations/us-central1/keyRings/hl-agents` on the signing service,
  the trade service, the API and the worker. `cloudkms.cryptoKeyVersions.update` also lets the trade service re-enable a disabled key: it
  never does, and the daily check would see what such a key signed.
- Emergency stop: remove `rektbull-signer`'s binding on the `hl-agents` ring. Every agent key stops signing at once;
  an agent key can only ever trade the account that approved it, never withdraw or transfer.
- **Don't roll the trade service back past per-grant keys** (migration 079). An older build signs with the shared
  agent, and grants approved for per-grant keys aren't its: their orders would be refused or end the grant. If a
  rollback can't wait, set the emergency stop above first (and `HL_AUTO_ENABLED=false`), so nothing is signed while
  the two builds overlap. No funds are at risk either way: an agent key can only trade.

## The signing service (Hyperliquid automatic trading)

The only service that can sign with a Hyperliquid agent key, and only what the user's signed terms and the market rules
allow (docs/HYPERLIQUID.md, "The signing service"). It runs as `rektbull-signer`, its own Cloud Run service with its own
service account and its own database role, deployed with the trade service (`_DEPLOY_TRADE=true`).

```bash
gcloud iam service-accounts create rektbull-signer
# Sign with, and read, the agent keys on the ring: nothing else (no create, no disable, no setIamPolicy).
gcloud iam roles create rektbullHlAgentSigner --project=$PROJECT_ID --title="RektBull HL agent keys (sign)" \
  --permissions=cloudkms.cryptoKeyVersions.useToSign,cloudkms.cryptoKeyVersions.get,cloudkms.cryptoKeyVersions.viewPublicKey
gcloud kms keyrings add-iam-policy-binding hl-agents --location=us-central1 \
  --member=serviceAccount:rektbull-signer@$PROJECT_ID.iam.gserviceaccount.com \
  --role=projects/$PROJECT_ID/roles/rektbullHlAgentSigner
# The trade service calls it to sign; the API, only to hand over terms a user just signed (the service checks which).
for sa in rektbull-trade rektbull-api; do
  gcloud run services add-iam-policy-binding rektbull-signer --region=us-central1 \
    --member=serviceAccount:$sa@$PROJECT_ID.iam.gserviceaccount.com --role=roles/run.invoker
done
```

**Its database role.** Its records (the terms each user signed, the opens it signed for the 24-hour limit, every
signature) live in the schema `signer`, owned by its own role, so the trade service's database role can neither read
nor change them. Make the role as the database's owner account, then store its URL as a secret:

```sql
CREATE ROLE rektbull_signer LOGIN PASSWORD '…';            -- a long random password, kept only in Secret Manager
CREATE SCHEMA signer AUTHORIZATION rektbull_signer;         -- its migrations (migrations-signer/) run as it
GRANT USAGE ON SCHEMA public TO rektbull_signer;
GRANT INSERT ON key_signatures TO rektbull_signer;          -- the signature log the daily KMS check reads
GRANT USAGE ON SEQUENCE key_signatures_id_seq TO rektbull_signer;
GRANT SELECT, INSERT, UPDATE ON provider_usage TO rektbull_signer; -- its count of Hyperliquid, Coinbase and Kraken calls
```

```bash
printf 'postgres://rektbull_signer:…@/rektbull?host=/cloudsql/…' | gcloud secrets create rektbull-signer-database-url --data-file=-
gcloud secrets add-iam-policy-binding rektbull-signer-database-url \
  --member=serviceAccount:rektbull-signer@$PROJECT_ID.iam.gserviceaccount.com --role=roles/secretmanager.secretAccessor
```

- The app's own database user (`DATABASE_URL`, used by the API, the worker and the trade service) must not be able to
  take the signer's role: it must not own the `signer` schema, be a superuser, or hold `CREATEROLE` (before
  PostgreSQL 16, `CREATEROLE` can grant itself any role). Check: `\du` lists `rektbull_signer` as a member of nothing,
  and the app's user without `Create role`.
- The signing service gets `DATABASE_URL` and `SIGNER_DATABASE_URL`, both from `rektbull-signer-database-url`. It never
  runs the main schema's migrations.
- On `rektbull-signer`: `KMS_HL_AGENT_KEY_RING`, `HL_ENABLED`, `HL_NETWORK`, `HL_HIP3_DEXES`, `HL_AUTO_HIP3_DEXES`, and the
  market rules' settings (`HL_AUTO_*`, the same values as the trade service's: the signing service's are the ones that
  count), `SIGNER_CALLERS=rektbull-trade@$PROJECT_ID.iam.gserviceaccount.com` (the only account it signs for) and
  `SIGNER_TERMS_CALLERS=rektbull-api@$PROJECT_ID.iam.gserviceaccount.com` (it may only hand over terms). While
  `SIGNER_CALLERS` is empty it answers no one.
- On `rektbull-trade` and `rektbull-api`: `SIGNER_SERVICE_URL` (the signing service's URL). Until it's set, nothing
  automatic is signed, and new terms wait (the page asks the user to sign them again).
- If automatic trading was already on before the signing service: its 24-hour ledger starts empty, so it doesn't
  count opens made before it. Pause **Perps (Hyperliquid)** in the admin panel's services for 24 hours after the switch,
  so every account's first day under it is a clear one. That pause stops only opens (automatic and on the Perps page),
  leverage changes and new approvals; closes, copies' closes, stop-losses, cancels and revokes go on. Don't use the
  `auto_trading` emergency stop for this: it cancels every queued automatic order, closes included, and signs nothing
  but the missing stop-loss or take-profit of a position already open (reduce-only: it only protects the position).
- Emergency stop: remove `rektbull-signer`'s binding on the `hl-agents` ring (above), or the trade service's
  `run.invoker` binding on `rektbull-signer`. This, not the `auto_trading` stop, is what stops every signature.
- **Upgrading to the build that places missing exits** (migration 084): first pause **Perps (Hyperliquid)** and wait
  until no automatic order is being sent or has an answer still lost (`SELECT count(*) FROM hl_auto_intents WHERE
  status IN ('sending', 'unknown')` is 0; the older build reads each lost one back). An exit an older build sent
  carries a random client id the new build can't look up: if the new build read an older order back itself, it would
  look for that order's exits by its own ids, find none, and place another.
- **Rolling the trade service back past migration 084**: an older build neither places missing exits nor retries a
  copy's cancels. Fence the hand-over:
  1. Stop the current build from signing (the emergency stop above), switch on the admin panel's **Automatic trading**
     stop (it cancels what's queued on every pass; it pauses Aster's and Polymarket's automatic trading too, for the
     hand-over) and pause **Perps (Hyperliquid)**, and stop the copy watcher for both venues (`HL_COPY_ENABLED=false`:
     switching off one venue's automatic trading doesn't stop it while the other's is on). Leave `HL_AUTO_ENABLED` on
     for now: the current build still reads back orders whose answer was lost (a read, nothing signed).
  2. Wait until its last send has ended (`SELECT count(*) FROM hl_auto_intents WHERE status = 'sending'` is 0) and no
     order's answer is still lost (`SELECT count(*) FROM hl_auto_intents WHERE status = 'unknown'` is 0; each is read
     back about two minutes after its answer was lost, and a filled open's exits it can't place are then marked
     missing, for step 4). An older build would read one back itself: a copy's close it could follow with a fresh
     close for what didn't fill, without this build's check that nothing else reduced the position since the copy
     opened. One that still can't be read back after half an hour is set aside, and its user told: `UPDATE
     hl_auto_intents SET status = 'failed', error = 'RektBull rolled back an update before it could read this order
     back from Hyperliquid: check your position on the Perps page, and set or cancel its stop-loss and take-profit (for
     a copy''s close, close what is left of the copy).' WHERE status = 'unknown'`.
  3. Switch it off (`HL_AUTO_ENABLED=false`) and wait for nothing new in its logs, so nothing is recorded after the
     list below is taken.
  4. List what's pending (`SELECT id, account_id, coin, side, status, error FROM hl_auto_intents WHERE
     exits_missing_since IS NOT NULL`): an open whose stop-loss or take-profit isn't placed, or a copy's close whose
     exits aren't cancelled yet (or not yet looked for). Hand each over to its user, durably, so a later upgrade back to
     this build never places an exit the user has set themselves by then (it looks only for its own):
     `UPDATE hl_auto_intents SET exits_missing_since = NULL, error = COALESCE(error || ' ', '') || 'RektBull has
     stopped doing this while it rolled back an update: check your position on the Perps page, and set or cancel its
     stop-loss and take-profit there.' WHERE exits_missing_since IS NOT NULL`, and tell each of them the same.
  5. Cancel the copy closes still queued (`SELECT id, account_id, coin, error FROM hl_auto_intents WHERE status =
     'queued' AND close_of IS NOT NULL`; the **Automatic trading** stop cancels them, but check), as stopping a follow does (`UPDATE
     hl_auto_intents SET status = 'cancelled', error = 'Cancelled while RektBull rolled back an update: close the copy
     on the Perps page if it is still open.', finished_at = now() WHERE status = 'queued' AND close_of IS NOT NULL`),
     and tell their users too: an older build would send them without this build's check that nothing else reduced
     the position since the copy opened.
  6. Reset every trader's snapshot (`UPDATE hl_copy_leaders SET read_at = NULL`). An older build ignores which dexes a
     trader's snapshot covers (migration 083) and each follow's starting positions (085), so it could copy as new what
     a follower's trader held when they followed, or held on a dex this build hadn't read yet. After the reset it takes
     its first read of each trader as the starting point, as at a first follow, and copies only what's opened after
     it: an open between this build's last read and that one isn't copied, and **a close in that gap isn't either**.
  7. Start the older build with `HL_COPY_ENABLED` back on, lift the **Automatic trading** stop and unpause, and as soon
     as it has read every followed trader (`SELECT count(*) FROM hl_copy_leaders
     l WHERE read_at IS NULL AND EXISTS (SELECT 1 FROM hl_copy_follows f WHERE f.leader = l.leader AND f.status =
     'active')` is 0), find the copies whose trader closed in the gap: open copies the trader's new snapshot doesn't
     hold on the same side (a copy whose close was queued is already marked closed). Run it at once: a trader who
     closed in the gap and has reopened on the same side by then isn't found, and their follower's copy stays open as a
     copy of the new position (closed when the trader closes it, or by its own stop-loss).

     ```sql
     SELECT t.id, f.account_id, f.leader, t.coin, t.side FROM hl_copy_trades t
       JOIN hl_copy_follows f ON f.id = t.follow_id
       LEFT JOIN hl_copy_leader_positions p ON p.leader = f.leader AND p.coin = t.coin AND p.side = t.side
      WHERE t.status = 'open' AND p.leader IS NULL;
     ```

     Mark each one closed, so a later read never closes it out of what the user holds by then, and tell its user to
     close it themselves, on the Perps page (or the Aster page, for a copy on Aster): marking it closed closes nothing
     at the venue. `UPDATE hl_copy_trades SET status = 'closed', closed_at = now(), reason = 'Its trader
     closed while RektBull rolled back an update: close it on the Perps page if it is still open, and cancel its
     stop-loss and take-profit.' WHERE id IN (…)`.

## The checks service and its keys

The second key on DEX budget trades (docs/BUDGET_ORDERS.md, "The checks service") runs as `rektbull-checks`, its own
Cloud Run service with its own service account. It is deployed with the trade service (`_DEPLOY_TRADE=true`).

```bash
gcloud iam service-accounts create rektbull-checks
gcloud kms keys create solana-checker --keyring=rektbull --location=us-central1 \
  --purpose=asymmetric-signing --default-algorithm=ec-sign-ed25519 --protection-level=hsm
gcloud kms keys create checker --keyring=rektbull --location=us-central1 \
  --purpose=asymmetric-signing --default-algorithm=ec-sign-secp256k1-sha256 --protection-level=hsm
for k in solana-checker checker; do
  gcloud kms keys add-iam-policy-binding $k --keyring=rektbull --location=us-central1 \
    --member=serviceAccount:rektbull-checks@$PROJECT_ID.iam.gserviceaccount.com --role=roles/cloudkms.signerVerifier
done
# Only the trade service may call it.
gcloud run services add-iam-policy-binding rektbull-checks --region=us-central1 \
  --member=serviceAccount:rektbull-trade@$PROJECT_ID.iam.gserviceaccount.com --role=roles/run.invoker
```

- **`rektbull-trade` gets no role on these keys,** and `rektbull-checks` none on the trade keys. Check:
  `gcloud kms keys get-iam-policy` on each key lists one member.
- On `rektbull-checks`: `KMS_SOLANA_CHECKER_KEY_VERSION`, `KMS_CHECKER_KEY_VERSION` (full `…/cryptoKeyVersions/1`
  names), `SOLANA_BUDGETS_CHECKER` and `DEX_BUDGETS_CHECKER` (the keys' addresses; it refuses to sign if they don't
  match), `CHECKS_CALLER=rektbull-trade@$PROJECT_ID.iam.gserviceaccount.com`, the same RPC settings, order program and
  `DEX_BUDGETS` as the trade service, and `JUPITER_API_KEY` if set.
- On `rektbull-trade` (and the API, which shows them on the budget screen): `SOLANA_BUDGETS_CHECKER`,
  `DEX_BUDGETS_CHECKER`, and on the trade service `CHECKS_SERVICE_URL` (the checks service's URL).
- Copy budgets in DEX pools (EVM): on `rektbull-trade` and the API, `DEX_BUDGETS_ENABLED=true` and `DEX_BUDGETS` (JSON,
  chain to the deployed contract). Their executor is the meme budgets' key (`MEME_BUDGETS_EXECUTOR`), so keep a little
  ETH on it on Ethereum, Arbitrum and Base too.
- Emergency stop: remove `rektbull-checks`' binding on the checker keys. DEX copies stop at once; pump.fun, PumpSwap
  and launchpad budgets, exits on them, and every withdrawal carry on.

## A fixed outbound address for the trade service

Aster accepts RektBull's key only from the trade service's own addresses (the owner's condition, docs/ASTER.md). Cloud
Run sends from a shared pool of addresses by default, so the trade service goes out through Cloud NAT with a reserved
address (Google's way: Direct VPC egress, all traffic). About $5 a month: the address $0.005 an hour, the NAT gateway
$0.0014 an hour for the one instance, and $0.045 per GB through it (cloud.google.com/vpc/network-pricing, read
1 December 2026).

```bash
REGION=us-central1
gcloud compute networks create rektbull-vpc --subnet-mode=custom
gcloud compute networks subnets create rektbull-trade --network=rektbull-vpc --region=$REGION --range=10.8.0.0/26 --enable-private-ip-google-access
gcloud compute addresses create rektbull-trade-egress --region=$REGION
gcloud compute routers create rektbull-router --network=rektbull-vpc --region=$REGION
gcloud compute routers nats create rektbull-nat --router=rektbull-router --region=$REGION \
  --nat-custom-subnet-ip-ranges=rektbull-trade --nat-external-ip-pool=rektbull-trade-egress
gcloud compute addresses describe rektbull-trade-egress --region=$REGION --format='value(address)'   # -> ASTER_AGENT_IP_WHITELIST
```

Then deploy the trade service with `_TRADE_NETWORK=rektbull-vpc` and `_TRADE_SUBNET=rektbull-trade`
(`cloudbuild.yaml` adds `--network`, `--subnet` and `--vpc-egress=all-traffic`). Private Google Access on the subnet
keeps KMS and the other Google APIs reachable. Check: from the trade service, Aster sees the reserved address.
