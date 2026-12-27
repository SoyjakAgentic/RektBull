# Deploying

*The order to do all this in, who does each step, and the launch smoke test:
[LAUNCH_PLAN.md](LAUNCH_PLAN.md). The launch is the Safety desk alone, so
`rektbull-trade` isn't deployed (`_DEPLOY_TRADE=false`).*

One Docker image, five Cloud Run services (`cloudbuild.yaml`):

| Service | Role | Scaling |
|---|---|---|
| `rektbull-api` | `SERVICE_ROLE=web` | With traffic, public |
| `rektbull-worker` | `SERVICE_ROLE=worker` | Exactly 1 instance, CPU always on, private (the deposit watcher must run continuously) |
| `rektbull-trade` | `SERVICE_ROLE=trade` | Exactly 1 instance, private, **its own service account**: the only identity that may sign with RektBull's KMS keys |
| `rektbull-checks` | `SERVICE_ROLE=checks` | Private, its own service account: the only identity that may sign with the checks keys |
| `rektbull-signer` | `SERVICE_ROLE=signer` | Private, its own service account and database role: the only identity that may use the agent keys |

Migrations run once per deploy, before any service is updated, in the Cloud Run job `rektbull-migrate`
(`SERVICE_ROLE=migrate`), as the migration user; the services only check that they ran (below, "The database users").

## Choosing the region

Everything runs in **one Google Cloud region**: the five services, the image registry, the site's bucket, the KMS key
rings and the reserved outbound address. It's one setting, `REGION`:

- on the build trigger as the substitution `_REGION` (`cloudbuild.yaml` and `analyzer/cloudbuild.yaml` have no default,
  and stop at their first step until it's given);
- in the shell for this guide's commands, set once: `export REGION=…`.

**No region is chosen yet.** Choose one before the first KMS command. A KMS key ring can never be moved or deleted. A
new reserved address means every user's Aster approval, which is locked to the old address, must be signed again.
The services themselves can be redeployed anywhere.

### Why it matters

Some of the services RektBull talks to judge a request by the country of the address it comes from. Cloud Run sends
from addresses in the region it runs in:

- the trade service from its reserved address (below);
- the others from Google's shared pool for that region.

Which country an address counts as is set by each service's own geolocation lookup, not by Google, so check it from the
address itself (below).

| Service | What it sends where the sender's country counts | Whose rules |
|---|---|---|
| `rektbull-trade` | Automatic Polymarket orders (AI entries, copies) | Polymarket rejects orders from its blocked and API close-only countries (table below) |
| | Automatic Hyperliquid and Aster orders, and copies onto them | Each venue's terms; Aster also locks the key to the reserved address |
| | Onchain sends (meme and DEX budgets, Solana orders, payouts) through RPC nodes, Jito and the private-send relays | None known (contracts see no address); latency only |
| `rektbull-signer` | Its own Hyperliquid reads (the approval and the account it trades for) | Hyperliquid's terms |
| `rektbull-api` | The page's manual Hyperliquid and Aster requests, relayed (`/v1/hyperliquid/exchange`, `/v1/aster/relay`) | Each venue's terms |
| | Polymarket's relayer (Deposit Wallet creation, the Session Key's authorization) | Polymarket's page covers orders only; the relayer isn't said either way |
| | NOWPayments invoices | Its terms (below) |
| | The Claude API (reports) | Anthropic's supported regions |
| `rektbull-worker` | The Claude API (forecasts, digest, picks); data reads (prices, Polymarket's Gamma and Data APIs, DexScreener, GeckoTerminal) | Anthropic's supported regions; the data providers name no country list we found |
| `rektbull-checks` | 0x quotes and RPC simulations | 0x's API licence asks for lawful use; it names no country list we found |

Not affected by the region:

- what the user's own wallet signs and sends;
- manual Polymarket orders, which go from the user's browser.

Those are judged by the user's own country, through the region blocks in the admin panel (`src/compliance/regions.js`),
not by the server's. GMX is onchain: its terms are about who trades, not where a server is.

Solana fills reach Jito's block engines fastest from nearby. Set `SOLANA_JITO_URL` with the nearest block engine first
(docs/PRIVATE_SEND.md).

### The venues' lists (read 25 December 2026)

| Venue | Countries a server there can't trade from | Source |
|---|---|---|
| Polymarket | **Blocked:** Iran, Syria, Cuba, North Korea, Crimea, Donetsk, Luhansk. **Close-only on the API too:** the United States, the United Kingdom, France, Germany, Italy, Belgium, Poland, Slovakia, Slovenia, Russia, Belarus, Australia, New Zealand, Singapore, Taiwan, Thailand, Brazil, Argentina, British Columbia, Ontario, Alberta, Quebec, and others on the page. **Close-only on the website only** (the API isn't restricted): Ireland, Japan, the Netherlands, South Korea, Malta (sports). | docs.polymarket.com/developers/CLOB/geoblock |
| Hyperliquid | The United States, Ontario, and places under comprehensive US sanctions | Its Terms of Use, as [HYPERLIQUID.md](HYPERLIQUID.md#region-blocks) records them. Its terms page didn't load for an automated read; read it by hand before choosing. |
| Aster | The United States, Canada, the United Kingdom, China, North Korea, Russia, Ukraine, Cuba, Iran, Venezuela, Syria | Its Terms & Conditions, as [ASTER.md](ASTER.md) records them. docs.asterdex.com refuses automated reads; read it by hand before choosing. |
| NOWPayments | Not rendered to residents or citizens of the European Union, the United Kingdom, the United States, the United Arab Emirates or Russia | Its terms (nowpayments.io/doc/fd-tos.pdf, §15.1). This is about the merchant, a company in Panama, more than the server, but it reserves the right to block. |
| Claude API | Supported: the list includes Switzerland, Finland, the Netherlands, Ireland, Japan, Panama, the United States | platform.claude.com/docs/en/api/supported-regions |

So **no US region will do**: Polymarket, Hyperliquid and Aster all exclude it. London is out for Polymarket and
Aster. An EU region is out for NOWPayments, and an EU company would need a MiCA licence for EU clients. On these lists
alone, the regions left include Zurich (`europe-west6`) and Tokyo (`asia-northeast1`):

- **Zurich:** on none of the lists above. Switzerland's gambling regulator (Gespa) has blocked polymarket.com for
  Swiss users since November 2024. Switzerland is drafting its own crypto-institution licence.
- **Tokyo:** Polymarket limits Japan on its website only, not its API.

Where RektBull itself is incorporated, who owns it, and whether a venue's terms look at that too, is a question for the
lawyer, not for the server's location.

### The check, from the address itself

Before setting `ASTER_AGENT_IP_WHITELIST`, and again whenever the address changes, from the trade service (or any Cloud
Run job sending through the reserved address):

```bash
curl -s https://polymarket.com/api/geoblock      # {"blocked":false,"ip":"<the reserved address>","country":"..",...}
```

Then:

1. `blocked` must be `false`.
2. `ip` must be the reserved address.
3. `country` must not be on any list above.

Also look the address up in one more geolocation service. Hyperliquid and Aster publish no such check. Their lists
are by country, so the same country answer covers them.

## One-time setup

1. **A separate Google Cloud project** for RektBull, so its secrets, database
   and billing are apart from Soyjak's.
2. **Postgres**: Cloud SQL (small instance) or a free Neon/Supabase plan to start.
3. **Artifact Registry** repository named `rektbull` in `$REGION` (above, "Choosing the region").
4. **Secrets** in Secret Manager, named as in `cloudbuild.yaml` (the full
   list, and which service reads each, is in [LAUNCH_PLAN.md](LAUNCH_PLAN.md)
   section 4). Every secret named there must exist, or the deploy fails.
5. Non-secret settings (`X402_PAY_TO`, `CRYPTO_DEPOSIT_XPUB`,
   `PAYMENT_CHAINS`, `RPC_URLS_*`, `PROVIDER_DAILY_LIMITS`, `ADMIN_WALLETS`,
   `PUBLIC_URL`, `SIWE_*`, …) as environment variables on the services, set
   once with `gcloud run services update --update-env-vars`. Deploys keep them:
   `cloudbuild.yaml` only updates `SERVICE_ROLE`. `RPC_URLS_*` hold API keys
   in their URLs, so restrict those keys in the provider's dashboard. The
   WebSocket URLs (`RPC_WS_<CHAIN>` for the Wallet Tracker, on the worker, where `RPC_WS_ARBITRUM` also carries
   the live feed of followed GMX traders;
   `MEME_STREAM_WS_*` for the order triggers and `POLYMARKET_COPY_STREAM_WS`
   (Polygon) for Polymarket copy trading's live feed, on the trade service)
   carry the same keys: put them in the environment's secret settings, as
   `HELIUS_SENDER_URL` (Helius Sender, with the Helius key in it; on the trade
   service, for fills and budget copies, and on the API, for the Trade desk's tips the user chose:
   docs/PRIVATE_SEND.md). The same secret on both; without it on the API, a Trade desk tip on Sender
   is left out and the preview says so.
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
   gcloud builds submit analyzer --config analyzer/cloudbuild.yaml --substitutions=_REGION=$REGION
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

- `rektbull.com` is Cloudflare's Worker in front of the load balancer below ("Hosting"): the pages from the bucket,
  the API under `/v1` from `rektbull-api`; the extension and the Snap call `https://rektbull.com`. Redirect
  `www.rektbull.com` to it.
- Register `rektbull.app` and redirect it to `rektbull.com`.
- **Email authentication before any alert email goes out:** SPF, DKIM and
  DMARC records for `rektbull.com` (start DMARC at `p=quarantine`). For a
  safety brand, spoofed email from your domain would do real damage. If the
  domain sends no mail yet, publish `v=spf1 -all` and `p=reject` now so no
  one can send as it.
- Set `SIWE_DOMAIN` and `SIWE_URI` to the website's real domain, or wallets
  will show a mismatch warning on sign-in.

## Hosting: the bucket and the load balancer

The owner's choice of 14 December 2026 (docs/SIGNING_GUARD.md, "Hosting", option a): one domain, split. The pages and
every script they run come from a Cloud Storage bucket only Cloud Build writes; `/v1` and the few server-rendered pages
come from `rektbull-api`, and everything the API answers is sandboxed, so even a compromised API can't serve a page or
a script that runs. The signing guard (`public/guard.js`) and its pins are in the bucket, built by CI from the
repository and `deploy/public-settings.json`.

**How a deploy goes** (`cloudbuild.yaml`): CI builds the site (`node scripts/build-site.js --build $SHORT_SHA`), uploads
the build's own files under `/b/<commit>/` (kept for good: an open page keeps working through a deploy that changes no pinned setting, and old
builds are never deleted), checks the load balancer adds the headers below and sends the API to `rektbull-api` in the build's `_REGION` (its
backends must be serverless NEGs there for that service, so pages never go live against an API set up in another region;
`--check-lb`), deploys `rektbull-api` with
`BUILD_ID=<commit>`, uploads the pages straight after it, then deploys the other services. Each page names only its own
build's scripts, so a browser never mixes the guard, its pins and the page scripts of two builds; and the API and the
pages it works with go live back to back, with nothing that can fail in between (a failed header check or API deploy
leaves the previous API and pages, which match). One build at a time: two that overlap could each finish and still
leave one commit's API with the other's pages. The trigger runs on pushes to `main`; don't start a build by hand (a
rollback included) while one is running, and if two did overlap, run the latest commit's build again once both end.

**The boot check.** In production every service refuses to start unless the pins its own settings give, its
`PUBLIC_URL` and its `INDEXNOW_KEY` (whose proof file CI publishes) are the ones the committed public settings give
(`src/pages/site.js`, `checkSettings`; the log names what differs). The image carries that file, and in production
each service takes from it every one of these settings it doesn't set itself (`src/config/publicSettings.js`, before
the service reads its config), so don't set them on the services. To change one (a fee wallet, a contract's address,
`SIWE_DOMAIN`, `INDEXNOW_KEY`), change it in `deploy/public-settings.json` and deploy: the new image and its settings
go live together, on one revision. A service that sets one itself must set the committed value. The check also needs
`BUILD_ID`, which Cloud Build sets. Such a change meets the guard of any page already open in a browser, which keeps the old pins until it's
reloaded (pages are never cached, so a reload fixes it); and if the page upload fails after the API went live, the
pages on the bucket are the old build's until the build is run again, so rerun it.

**Setting it up (once).** `rektbull-site` is the bucket, `origin.rektbull.com` the load balancer's own name (Cloudflare
forwards `rektbull.com` there). Replace `$PROJECT_ID` and `$PROJECT_NUMBER`.

1. The bucket, readable by anyone (it's the website) and written only by Cloud Build:
   ```bash
   gcloud storage buckets create gs://rektbull-site --location=$REGION --uniform-bucket-level-access
   gcloud storage buckets update gs://rektbull-site --web-main-page-suffix=index.html --web-error-page=404.html
   gcloud storage buckets add-iam-policy-binding gs://rektbull-site --member=allUsers --role=roles/storage.objectViewer
   gcloud storage buckets add-iam-policy-binding gs://rektbull-site \
     --member=serviceAccount:$PROJECT_NUMBER@cloudbuild.gserviceaccount.com --role=roles/storage.objectAdmin
   # Cloud Build reads the load balancer's headers before it uploads the pages:
   gcloud projects add-iam-policy-binding $PROJECT_ID \
     --member=serviceAccount:$PROJECT_NUMBER@cloudbuild.gserviceaccount.com --role=roles/compute.viewer
   ```
   No other account gets any role on the bucket: never `rektbull-api` or the other services' accounts. Check with
   `gcloud storage buckets get-iam-policy gs://rektbull-site` (the project's owners can still write it; keep that
   list short).
2. Three backend buckets on it (each adds its own headers), and the API as a serverless backend:
   ```bash
   for b in assets pages tg; do gcloud compute backend-buckets create rektbull-site-$b --gcs-bucket-name=rektbull-site; done
   # A serverless NEG can only name a Cloud Run service that exists (Google's docs), and CI checks the load balancer
   # before its first deploy of rektbull-api, so on a new project start rektbull-api from Google's sample image; the
   # first CI deploy replaces it (and it answers nothing but the sample page until then, only through the load balancer):
   gcloud run deploy rektbull-api --image=us-docker.pkg.dev/cloudrun/container/hello --region=$REGION \
     --ingress=internal-and-cloud-load-balancing --no-allow-unauthenticated
   gcloud compute network-endpoint-groups create rektbull-api-neg --region=$REGION \
     --network-endpoint-type=serverless --cloud-run-service=rektbull-api
   gcloud compute backend-services create rektbull-api --global --load-balancing-scheme=EXTERNAL_MANAGED
   gcloud compute backend-services add-backend rektbull-api --global \
     --network-endpoint-group=rektbull-api-neg --network-endpoint-group-region=$REGION
   ```
3. Their headers: run `node scripts/build-site.js --lb-commands` and run what it prints. It sets the pages' policy
   (scripts only from the site itself, never inline, nothing may frame them), the Telegram Mini App's (Telegram's
   script, framed by Telegram's web clients), `Access-Control-Allow-Origin: *` on a build's files (the sandboxed
   server-rendered pages load the stylesheet and fonts with no origin), and `Content-Security-Policy: sandbox` with
   `nosniff` on everything from `rektbull-api`. The load balancer replaces a header of the same name the backend
   sent. Each deploy checks them; run it again whenever `src/pages/site.js` changes them (the deploy says so).
4. The routes: the API's paths to `rektbull-api`, a build's files and the Mini App to their buckets, everything else
   to the pages' bucket:
   ```bash
   gcloud compute url-maps create rektbull --default-backend-bucket=rektbull-site-pages --global
   gcloud compute url-maps add-path-matcher rektbull --global --path-matcher-name=site \
     --new-hosts=origin.rektbull.com --default-backend-bucket=rektbull-site-pages \
     --backend-bucket-path-rules='/b/*=rektbull-site-assets,/tg=rektbull-site-tg' \
     --backend-service-path-rules='/v1=rektbull-api,/v1/*=rektbull-api,/mcp=rektbull-api,/mcp/*=rektbull-api,/research/*=rektbull-api,/dapps=rektbull-api,/dapps/*=rektbull-api,/agents/*=rektbull-api,/sitemap.xml=rektbull-api,/llms.txt=rektbull-api,/health=rektbull-api'
   ```
   (`/research`, `/agents` and the other desks are pages; `/research/<week>`, `/agents/<agent>` and `/dapps` are
   rendered by the API.)
5. Its address and certificate: a DNS-only (grey cloud) record for `origin.rektbull.com` in Cloudflare, so Google can
   issue the certificate:
   ```bash
   gcloud compute addresses create rektbull-lb --global
   gcloud compute addresses describe rektbull-lb --global --format='value(address)'   # the A record for origin.rektbull.com
   gcloud compute ssl-certificates create rektbull-origin --domains=origin.rektbull.com --global
   gcloud compute target-https-proxies create rektbull --url-map=rektbull --ssl-certificates=rektbull-origin --global
   gcloud compute forwarding-rules create rektbull-https --global --load-balancing-scheme=EXTERNAL_MANAGED \
     --address=rektbull-lb --target-https-proxy=rektbull --ports=443
   ```
6. Only the load balancer reaches the API (Cloud Build deploys it this way, too):
   `gcloud run services update rektbull-api --region=$REGION --ingress=internal-and-cloud-load-balancing`.
7. Cloudflare's Worker forwards to the load balancer: `ORIGIN_URL=https://origin.rektbull.com` (docs/ADMIN.md,
   "Cloudflare in front"). The origin lock still matters: the load balancer's address is public, so `ORIGIN_SECRET`
   stays set on `rektbull-api`.
8. Check: `https://rektbull.com/` loads with no console errors; its scripts come from `/b/<commit>/`;
   `curl -sI https://rektbull.com/trade` shows the pages' policy and `curl -sI https://rektbull.com/v1/site` shows
   `content-security-policy: sandbox`; `https://rektbull.com/b/<commit>/guard-pins.js` is the build's pins;
   `https://<rektbull-api>.run.app/v1/site` doesn't answer (ingress); and the deploy log says "the load balancer adds
   the headers the site was built for".

About $18 a month: the forwarding rule and the bucket's storage and traffic (Cloud Armor, allowing only Cloudflare's
addresses, is about $11 more and optional).

## The database users

Five Postgres users, one database. Only the migration user can change a table's shape or anyone's rights, and no
running service holds it: a service whose code or credentials were taken can read and write only its own rows, never
add a column, a trigger or a function, nor give itself more. Each user's rights are in `deploy/db-grants.sql`, which the
migration job applies after every migration run (`test/dbRoles.test.js` checks the same file).

| User | Who holds it (secret) | What it may do |
|---|---|---|
| `rektbull_owner` | the `rektbull-migrate` job only (`rektbull-migrations-database-url`) | owns every schema and table: runs both sets of migrations (`migrations/`, `migrations-signer/`) and applies the grants |
| `rektbull_app` | the API, the worker and the trade service (`rektbull-database-url`) | the main schema's rows; not the checks service's record (`check_decisions`), the signing service's schema or the KMS check's results |
| `rektbull_signer` | the signing service (`rektbull-signer-database-url`) | its own schema's rows (`signer.*`); in the main one, only adding to the signature log and its count of provider calls |
| `rektbull_checks` | the checks service (`rektbull-checks-database-url`) | adding to and reading `check_decisions` (never changing a row), adding to the signature log, its count of provider calls |
| `rektbull_kms_audit` | the worker's daily KMS check only (`rektbull-kms-audit-database-url`, as `KMS_AUDIT_DATABASE_URL`) | reading the signing service's two views of its signatures (`signer.key_uses`, `signer.key_start`), writing its own results (`kms_audit.runs`) |

Make them once, before the first deploy, as the database's admin user (Cloud SQL's `postgres`, or Neon's owner), each
with its own long random password, kept only in Secret Manager:

```sql
CREATE ROLE rektbull_owner LOGIN PASSWORD '…';
CREATE ROLE rektbull_app LOGIN PASSWORD '…';
CREATE ROLE rektbull_signer LOGIN PASSWORD '…';
CREATE ROLE rektbull_checks LOGIN PASSWORD '…';
CREATE ROLE rektbull_kms_audit LOGIN PASSWORD '…';
-- The migration user owns the database and its main schema, so it makes (and owns) every table, and the signer and
-- kms_audit schemas.
ALTER DATABASE rektbull OWNER TO rektbull_owner;
ALTER SCHEMA public OWNER TO rektbull_owner;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
```

```bash
for u in migrations database signer-database checks-database kms-audit-database; do echo "rektbull-$u-url"; done
# Create each secret with its user's URL (postgres://rektbull_<user>:…@/rektbull?host=/cloudsql/…), then let only its
# holder read it:
gcloud iam service-accounts create rektbull-migrate
gcloud secrets add-iam-policy-binding rektbull-migrations-database-url \
  --member=serviceAccount:rektbull-migrate@$PROJECT_ID.iam.gserviceaccount.com --role=roles/secretmanager.secretAccessor
gcloud secrets add-iam-policy-binding rektbull-kms-audit-database-url \
  --member=serviceAccount:rektbull-worker@$PROJECT_ID.iam.gserviceaccount.com --role=roles/secretmanager.secretAccessor
# rektbull-database-url: rektbull-api, rektbull-worker and rektbull-trade; rektbull-signer-database-url: rektbull-signer;
# rektbull-checks-database-url: rektbull-checks.
# Cloud Build runs the job as rektbull-migrate: it needs roles/iam.serviceAccountUser on that account (as on the others).
```

- The migration job runs in every deploy (`cloudbuild.yaml`), after the image is pushed and before any service is
  updated, and the deploy stops if it fails. Each service then checks, at start, that every migration in its image has
  run, and refuses to start if not (`requireApplied`, `src/config/migrate.js`); none can run one itself.
- None of the services' users may be a superuser, own anything, or hold `CREATEROLE` (before PostgreSQL 16,
  `CREATEROLE` can grant itself any role). Check with `\du`: only `rektbull_owner` owns, and no user is a member of
  another.
- Only `rektbull_owner` (and the admin user) can change rights. Granting by hand is never needed: add the grant to
  `deploy/db-grants.sql`, which every deploy applies.
- One-process development and tests (`SERVICE_ROLE=all`) use one user for everything and migrate on start.

## RektBull's own keys in Google Cloud KMS

Only RektBull's own key lives in KMS: the session key that uses users'
trading permissions. It also pays the gas for the trades it sends (MetaMask's
Redeemer rule means it must send them itself), so keep a little ETH on it. **Never user keys**; users sign with
their own wallets. The fee wallet and treasury are receive-only and stay cold
(a Safe or hardware wallet), outside KMS.

```bash
gcloud kms keyrings create rektbull --location=$REGION
gcloud kms keys create session-key --keyring=rektbull --location=$REGION \
  --purpose=asymmetric-signing --default-algorithm=ec-sign-secp256k1-sha256 --protection-level=hsm

gcloud iam service-accounts create rektbull-trade
gcloud kms keys add-iam-policy-binding session-key --keyring=rektbull --location=$REGION \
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
- The same for the Polymarket venue key, `polymarket-session`: create it as above, grant `rektbull-trade` the signer
  role on it alone. Hyperliquid's and Aster's agent keys (and GMX's subaccount keys) are one per grant, made and kept
  sealed by the signing service, never in KMS by hand: next sections.

## Hyperliquid agent keys (one per grant)

Hyperliquid trades an agent's orders on the one account that approved it, so each grant has a key of its own
(docs/HYPERLIQUID.md, "The agent keys"). Where new keys are kept is `HL_AGENT_KEY_STORAGE`: **`envelope`** (the
default) or **`hsm`** (built, idle until the owner moves Hyperliquid onto it). Set up the wrap key now; set up the ring
when moving.

### The wrap key (envelope storage, the default)

The signing service makes each agent key and keeps it only sealed under one HSM symmetric key, the wrap key. Only the
signing service's account may use it (Encrypt and Decrypt), on that key alone; no other account has any role on it,
and no one but the owner can change who may.

```bash
gcloud kms keyrings create signer --location=$REGION
gcloud kms keys create agent-wrap --keyring=signer --location=$REGION \
  --purpose=encryption --protection-level=hsm --destroy-scheduled-duration=30d
gcloud kms keys add-iam-policy-binding agent-wrap --keyring=signer --location=$REGION \
  --member=serviceAccount:rektbull-signer@$PROJECT_ID.iam.gserviceaccount.com --role=roles/cloudkms.cryptoKeyEncrypterDecrypter
# The worker reads KMS's audit logs for the daily check, and has no KMS role.
gcloud projects add-iam-policy-binding $PROJECT_ID \
  --member=serviceAccount:rektbull-worker@$PROJECT_ID.iam.gserviceaccount.com --role=roles/logging.privateLogViewer
# Org policies on the project: HSM keys only, destroy only what's disabled, and at least 30 days before it happens.
gcloud resource-manager org-policies allow cloudkms.allowedProtectionLevels HSM --project=$PROJECT_ID
gcloud resource-manager org-policies enable-enforce cloudkms.disableBeforeDestroy --project=$PROJECT_ID
gcloud resource-manager org-policies allow cloudkms.minimumDestroyScheduledDuration in:30d --project=$PROJECT_ID
```

- Set `KMS_AGENT_WRAP_KEY=projects/$PROJECT_ID/locations/$REGION/keyRings/signer/cryptoKeys/agent-wrap` on the
  signing service (which uses it), and on the trade service, the API and the worker (which only need its name: to know
  keys can be made, and to read its audit log). The signing service refuses to keep a key under a wrap key KMS doesn't
  show as HSM.
- **Rotation**: not needed (each sealed key lives about 31 days at most). If the key is rotated, keep each old version
  enabled for 32 days after it stops being the primary: keys sealed under it are opened with it.
- Turn on **Data Access audit logs** for Cloud KMS (above). The worker matches the wrap key's successful Decrypts each
  UTC day against the signatures the signing service recorded itself (`signer.key_uses`, through its own read-only user,
  `KMS_AUDIT_DATABASE_URL`: no other service can add to those records) and alerts the owners, including on a day with
  signatures but no Decrypt in the log. Its results are its own too (`kms_audit.runs`): no other service can mark a day
  checked.
- **No one gets `cloudkms.importJobs.create`** (nor `roles/cloudkms.admin` or `roles/cloudkms.importer`) on this
  project, so no key version is ever imported; the daily check alerts on any import on the wrap key's ring.
- Emergency stop, every sealed key at once: remove `rektbull-signer`'s binding on `agent-wrap`, or disable the key's
  versions. One account: `node scripts/hl-agent-keys.js shred 0xAGENT --yes`, with the owner's own connections to both
  databases (`DATABASE_URL` and `SIGNER_DATABASE_URL` in the owner's shell): it records the stop in the trade service's
  ledger (the key ended, its grant revoked, its queued orders cancelled), then shreds the key. Either way an agent key
  can only ever trade the account that approved it, never withdraw or transfer.
- **After restoring the signing service's database** (a backup or a point in time), before it serves again:
  `node scripts/hl-agent-keys.js reshred` (lists them), then `--yes`, with the same two connections. While it runs,
  approvals are refused with "try again in a few minutes" (it holds a lock every approval checks, before anything goes
  to Hyperliquid and again when it's recorded), so none claims a key the restore lost, nor is charged for one; nothing
  else pauses. A restore can bring
  back keys shredded since the point it restores to (the owner's own stops included) and lose keys made since; this
  shreds again every sealed key the trade service has ended, and marks each lost one shredded, so its grant ends on its
  next signature and the account approves a new key. It also puts back the Aster terms a restore lost (or rolled back)
  for a live grant whose key it kept: the latest the user's wallet signed, as the trade service recorded them
  delivered, each checked against that signature again (one that doesn't check out is listed and left out; that user
  signs again on the Aster page). Without them the signing service signs nothing with that key, closes and cancels included.
  **A known limit of that restore, for Aster:** the signing service's record of the automatic orders it placed
  (`signer.aster_orders`) goes back to the restore point too, and it cancels only orders in that record. A stop-loss or
  take-profit placed after the restore point can then no longer be cancelled by RektBull (closing the position still
  works; reduce-only, it needs no record). Such an exit rests until it triggers or the user cancels it on the Aster
  page; the owner tells affected users (those with automatic Aster orders placed since
  the restore point, from the trade service's `aster_auto_intents`). Accepted for this disaster case only. Its record of
  the opens it signed (`signer.aster_opens`) goes back too, so its 24-hour count would miss opens since the restore
  point: keep the `aster` service paused in the admin panel (opens stop; closes and cancels still go) for 24 hours after such
  a restore.

### The `hl-agents` ring (hsm storage, for the move)

The trade service makes each key in KMS on its own ring. It gets a custom role on **that ring only**: create keys,
read them, and disable them. It can't sign with them: only the signing service can (below). Never destroy, never
import, and no one but the owner can change who may (`setIamPolicy`, which `roles/cloudkms.admin` would include).

```bash
gcloud kms keyrings create hl-agents --location=$REGION
gcloud iam roles create rektbullHlAgentKeys --project=$PROJECT_ID --title="RektBull HL agent keys (make, read, disable)" \
  --permissions=cloudkms.cryptoKeys.create,cloudkms.cryptoKeys.get,cloudkms.cryptoKeyVersions.get,cloudkms.cryptoKeyVersions.viewPublicKey,cloudkms.cryptoKeyVersions.update
gcloud kms keyrings add-iam-policy-binding hl-agents --location=$REGION \
  --member=serviceAccount:rektbull-trade@$PROJECT_ID.iam.gserviceaccount.com \
  --role=projects/$PROJECT_ID/roles/rektbullHlAgentKeys
```

- The trade service refuses a version KMS shows as imported, and the daily check alerts on any import on the ring.
- **Destroying is the owner's alone** (`cloudkms.cryptoKeyVersions.destroy`, on the owner's own account, never a
  service account): `node scripts/hl-agent-keys.js projects/$PROJECT_ID/locations/$REGION/keyRings/hl-agents --yes`
  weekly, with the owner's own credentials, schedules destruction of the disabled keys. Google says only that
  destroyed versions aren't billed, so count each as about $2.50 a month until it's destroyed, 30 days after that.
- Set `KMS_HL_AGENT_KEY_RING=projects/$PROJECT_ID/locations/$REGION/keyRings/hl-agents` on the signing service,
  the trade service, the API and the worker, then `HL_AGENT_KEY_STORAGE=hsm` on all four (the owner's go-ahead): new
  keys are made on the ring; sealed keys keep working until their grants end. `cloudkms.cryptoKeyVersions.update` also
  lets the trade service re-enable a disabled key. It never does: it tells the signing service a key has ended before it
  disables it, and the signing service then never signs with that version again, enabled or not (`signer.hl_key_ends`,
  also recorded when it finds one disabled in KMS). The daily check alerts the owners on any version enabled on the ring.
- Emergency stop: remove `rektbull-signer`'s binding on the `hl-agents` ring. Every HSM agent key stops signing at
  once. One account: disable its key version in KMS.

## The signing service (automatic trading on Hyperliquid, Aster and GMX)

The only service that can sign with a Hyperliquid or Aster agent key (or a GMX subaccount key), and only what the user's
signed terms and the market rules allow (docs/HYPERLIQUID.md, "The signing service"; docs/ASTER.md; docs/GMX.md). For
Aster it also sends the requests it signs, from RektBull's fixed outbound address (below), since Aster accepts the keys
from nowhere else. It runs as `rektbull-signer`, its own Cloud Run service with its own
service account and its own database role, deployed with the trade service (`_DEPLOY_TRADE=true`).

```bash
gcloud iam service-accounts create rektbull-signer
# Its role on the wrap key (Encrypt and Decrypt, that key only) is granted above, in "The wrap key".
# For HSM keys (once moved onto them): sign with, and read, the agent keys on the ring: nothing else (no create, no
# disable, no setIamPolicy).
gcloud iam roles create rektbullHlAgentSigner --project=$PROJECT_ID --title="RektBull HL agent keys (sign)" \
  --permissions=cloudkms.cryptoKeyVersions.useToSign,cloudkms.cryptoKeyVersions.get,cloudkms.cryptoKeyVersions.viewPublicKey
gcloud kms keyrings add-iam-policy-binding hl-agents --location=$REGION \
  --member=serviceAccount:rektbull-signer@$PROJECT_ID.iam.gserviceaccount.com \
  --role=projects/$PROJECT_ID/roles/rektbullHlAgentSigner
# The trade service calls it to sign; the API, only to hand over terms a user just signed (the service checks which).
for sa in rektbull-trade rektbull-api; do
  gcloud run services add-iam-policy-binding rektbull-signer --region=$REGION \
    --member=serviceAccount:$sa@$PROJECT_ID.iam.gserviceaccount.com --role=roles/run.invoker
done
```

**Its database user.** Its records (the terms each user signed, the opens it signed for the 24-hour limit, the orders
it signed, every signature, and the sealed agent keys) live in the schema `signer`, which only its own user,
`rektbull_signer`, can write (above, "The database users"): the trade service's user can neither read nor change them.
Store that user's URL as `rektbull-signer-database-url`, readable only by `rektbull-signer`:

```bash
gcloud secrets add-iam-policy-binding rektbull-signer-database-url \
  --member=serviceAccount:rektbull-signer@$PROJECT_ID.iam.gserviceaccount.com --role=roles/secretmanager.secretAccessor
```

- The signing service gets `DATABASE_URL` and `SIGNER_DATABASE_URL`, both from `rektbull-signer-database-url`. It runs
  no migrations: the deploy's migration job runs its schema's.
- On `rektbull-signer`: `KMS_AGENT_WRAP_KEY`, `HL_AGENT_KEY_STORAGE` and `HL_AGENT_KEYS_MAX` (the most sealed keys it
  makes in 24 hours), `KMS_HL_AGENT_KEY_RING` (for HSM keys), `HL_ENABLED`, `HL_NETWORK`, `HL_HIP3_DEXES`, `HL_AUTO_HIP3_DEXES`, and the
  market rules' settings (`HL_AUTO_*`, the same values as the trade service's: the signing service's are the ones that
  count), `SIGNER_CALLERS=rektbull-trade@$PROJECT_ID.iam.gserviceaccount.com` (the only account it signs for) and
  `SIGNER_TERMS_CALLERS=rektbull-api@$PROJECT_ID.iam.gserviceaccount.com` (it may only hand over terms). While
  `SIGNER_CALLERS` is empty it answers no one.
- For Aster, on `rektbull-signer` too: `ASTER_ENABLED`, `ASTER_NETWORK`, `ASTER_AUTO_ENABLED`, `ASTER_AGENT_IP_WHITELIST`
  (the reserved address, below), `ASTER_AUTO_PRICE_BAND_BPS`, `ASTER_AUTO_MAX_LEVERAGE`, `ASTER_AUTO_MIN_DAY_VOLUME_USD`
  and the builder settings (`ASTER_BUILDER_ADDRESS`, `ASTER_BUILDER_FEE_RATE`, `ASTER_AUTO_FEE_RATE`,
  `ASTER_AUTO_PROFIT_CLOSE_FEE_RATE`), the same values as the trade service's: the signing service's are the ones
  that count. It's deployed on the trade service's network (`_TRADE_NETWORK`, `_TRADE_SUBNET`), so it leaves from the
  same address.
- On `rektbull-trade` and `rektbull-api`: `SIGNER_SERVICE_URL` (the signing service's URL). Until it's set, nothing
  automatic is signed, and new terms wait (the page asks the user to sign them again).
- Emergency stop: remove `rektbull-signer`'s binding on the wrap key and on the `hl-agents` ring (above), or the trade
  service's `run.invoker` binding on `rektbull-signer`. This, not the `auto_trading` stop, is what stops every signature.

## The checks service and its keys

The second key on DEX budget trades (docs/BUDGET_ORDERS.md, "The checks service") runs as `rektbull-checks`, its own
Cloud Run service with its own service account. It is deployed with the trade service (`_DEPLOY_TRADE=true`).

```bash
gcloud iam service-accounts create rektbull-checks
gcloud kms keys create solana-checker --keyring=rektbull --location=$REGION \
  --purpose=asymmetric-signing --default-algorithm=ec-sign-ed25519 --protection-level=hsm
gcloud kms keys create checker --keyring=rektbull --location=$REGION \
  --purpose=asymmetric-signing --default-algorithm=ec-sign-secp256k1-sha256 --protection-level=hsm
for k in solana-checker checker; do
  gcloud kms keys add-iam-policy-binding $k --keyring=rektbull --location=$REGION \
    --member=serviceAccount:rektbull-checks@$PROJECT_ID.iam.gserviceaccount.com --role=roles/cloudkms.signerVerifier
done
# The 0x API key, which the checks service quotes trades through 0x with (cloudbuild.yaml sets it there too).
gcloud secrets add-iam-policy-binding rektbull-zeroex-api-key \
  --member=serviceAccount:rektbull-checks@$PROJECT_ID.iam.gserviceaccount.com --role=roles/secretmanager.secretAccessor
# Only the trade service may call it.
gcloud run services add-iam-policy-binding rektbull-checks --region=$REGION \
  --member=serviceAccount:rektbull-trade@$PROJECT_ID.iam.gserviceaccount.com --role=roles/run.invoker
```

- **`rektbull-trade` gets no role on these keys,** and `rektbull-checks` none on the trade keys. Check:
  `gcloud kms keys get-iam-policy` on each key lists one member.
- On `rektbull-checks`: `KMS_SOLANA_CHECKER_KEY_VERSION`, `KMS_CHECKER_KEY_VERSION` (full `…/cryptoKeyVersions/1`
  names), `SOLANA_BUDGETS_CHECKER` and `DEX_BUDGETS_CHECKER` (the keys' addresses; it refuses to sign if they don't
  match), `CHECKS_CALLER=rektbull-trade@$PROJECT_ID.iam.gserviceaccount.com`, the same RPC settings, order program and
  `DEX_BUDGETS` as the trade service, and `JUPITER_API_KEY` if set. For DEX budget trades through 0x, also
  `ZEROEX_API_KEY` (cloudbuild.yaml gives it the trade service's secret, `rektbull-zeroex-api-key`, with the binding
  above): the checks service asks 0x for each such trade itself and signs only that calldata, so without a key here
  every 0x trade is refused. `CHECKS_ZEROEX_PRICE_GAP_BPS` (150)
  is how far under its own 0x quote a least out may be; set the same value on the trade service, which asks for half of
  it. `CHECKS_POOL_PRICE_GAP_BPS` (300) is the same for a trade in a pool, against the checks service's own 0x price
  (EVM) or Jupiter's (Solana); set it on both too. With no 0x key here (or 0x not answering), no pool buy on EVM is
  signed either; a pool sale is then held to the best the same sale brings in the coin's own pools on the contract's
  venues, each simulated by the contract (#238), so exits don't wait on 0x.
- **Its provider switches and limits are its own:** the checks service ignores the admin panel's provider switches and
  daily limits (`admin_settings`, which every service can write) and reads only its own `PROVIDER_DAILY_LIMITS`. A
  sale's reads there are never refused by a daily limit. It doesn't run the main schema's migrations.
- **Its database user, `rektbull_checks`** (above, "The database users"; `rektbull-checks-database-url`, readable only
  by `rektbull-checks`). Its record of what it signed or refused (`check_decisions`) is its own: the app's user can't
  read it, add a "signed 0x buy" to it or rewrite it (the checks audit, CK2-2 and CK2-6), and it only adds rows itself.
- On `rektbull-trade` (and the API, which shows them on the budget screen): `SOLANA_BUDGETS_CHECKER`,
  `DEX_BUDGETS_CHECKER`, and on the trade service `CHECKS_SERVICE_URL` (the checks service's URL).
- Copy budgets in DEX pools (EVM): on `rektbull-trade` and the API, `DEX_BUDGETS_ENABLED=true` and `DEX_BUDGETS` (JSON,
  chain to the deployed contract). Their executor is the meme budgets' key (`MEME_BUDGETS_EXECUTOR`), so keep a little
  ETH on it on Ethereum, Arbitrum and Base too.
- Emergency stop: remove `rektbull-checks`' binding on the checker keys. DEX copies stop at once; pump.fun, PumpSwap
  and launchpad budgets, exits on them, and every withdrawal carry on.

## A fixed outbound address for the trade and signing services

Aster accepts RektBull's keys only from RektBull's own outbound address (the owner's condition, docs/ASTER.md), which
the trade service and the signing service share: the signing service sends Aster's requests, the trade service
everything else it sends from there. Cloud Run sends from a shared pool of addresses by default, so both go out through
Cloud NAT with one reserved address (Google's way: Direct VPC egress, all traffic). About $5 a month: the address $0.005 an hour, the NAT gateway
$0.0014 an hour for the one instance, and $0.045 per GB through it (cloud.google.com/vpc/network-pricing, read
1 December 2026).

```bash
gcloud compute networks create rektbull-vpc --subnet-mode=custom
gcloud compute networks subnets create rektbull-trade --network=rektbull-vpc --region=$REGION --range=10.8.0.0/26 --enable-private-ip-google-access
gcloud compute addresses create rektbull-trade-egress --region=$REGION
gcloud compute routers create rektbull-router --network=rektbull-vpc --region=$REGION
gcloud compute routers nats create rektbull-nat --router=rektbull-router --region=$REGION \
  --nat-custom-subnet-ip-ranges=rektbull-trade --nat-external-ip-pool=rektbull-trade-egress
gcloud compute addresses describe rektbull-trade-egress --region=$REGION --format='value(address)'   # -> ASTER_AGENT_IP_WHITELIST
```

Then deploy the trade service with `_TRADE_NETWORK=rektbull-vpc` and `_TRADE_SUBNET=rektbull-trade`
(`cloudbuild.yaml` adds `--network`, `--subnet` and `--vpc-egress=all-traffic` to the trade service and the signing
service alike). Private Google Access on the subnet keeps KMS and the other Google APIs reachable. Check: from the trade
service and from the signing service, Aster sees the reserved address, and the address passes the check in "Choosing
the region" before it goes into `ASTER_AGENT_IP_WHITELIST`.
