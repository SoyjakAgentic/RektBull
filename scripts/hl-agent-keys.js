#!/usr/bin/env node
/**
 * The owner's clean-up of Hyperliquid agent keys (docs/HYPERLIQUID.md, "The agent keys"). Run it with YOUR OWN
 * credentials (gcloud auth application-default login), never the trade service's: only the owner may destroy keys.
 *
 *   node scripts/hl-agent-keys.js projects/P/locations/L/keyRings/hl-agents          # lists what it would destroy
 *   node scripts/hl-agent-keys.js projects/P/locations/L/keyRings/hl-agents --yes    # schedules their destruction
 *
 * It schedules destruction of the agent keys (hl-agent-<32 hex>) whose version is disabled (their grant ended, or they
 * were never approved), and of any still enabled more than 32 days after it was made (a grant lasts at most 30 days,
 * after at most a day unapproved). KMS destroys each one 30 days later; until then the owner can restore it
 * (gcloud kms keys versions restore). Google says only that destroyed versions aren't billed: run this weekly.
 */
const RING = /^projects\/[a-z][a-z0-9-]{4,28}[a-z0-9]\/locations\/[a-z0-9-]+\/keyRings\/[A-Za-z0-9_-]{1,63}$/;
const KEY = /\/cryptoKeys\/hl-agent-[0-9a-f]{32}$/;
const MAX_AGE_MS = 32 * 86400000;

async function main([ring, flag]) {
  if (!RING.test(ring || '')) throw new Error('Name the key ring: projects/…/locations/…/keyRings/hl-agents');
  const yes = flag === '--yes';
  const { KeyManagementServiceClient } = require('@google-cloud/kms');
  const kms = new KeyManagementServiceClient();
  const [cryptoKeys] = await kms.listCryptoKeys({ parent: ring, filter: 'labels.purpose=hl-agent' });
  const due = [];
  for (const k of cryptoKeys.filter(c => KEY.test(c.name))) {
    const [versions] = await kms.listCryptoKeyVersions({ parent: k.name });
    for (const v of versions) {
      const made = Number(v.createTime?.seconds || 0) * 1000;
      if (v.state === 'DISABLED' || (v.state === 'ENABLED' && made && Date.now() - made > MAX_AGE_MS)) due.push({ name: v.name, state: v.state, made: new Date(made).toISOString(), account: k.labels?.account });
    }
  }
  for (const d of due) console.log(`${yes ? 'destroying' : 'would destroy'}  ${d.state.padEnd(8)}  made ${d.made}  account ${d.account || '?'}  ${d.name}`);
  if (!yes) { console.log(`\n${due.length} key version(s). Run again with --yes to schedule their destruction (30 days, restorable until then).`); return; }
  for (const d of due) await kms.destroyCryptoKeyVersion({ name: d.name });
  console.log(`\nScheduled ${due.length} for destruction in 30 days.`);
}

if (require.main === module) main(process.argv.slice(2)).catch(err => { console.error(err.message); process.exit(1); });
module.exports = { main };
