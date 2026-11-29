/**
 * Runs the browser scripts in test/browser/ (Playwright's Chromium), one at a time: each rebuilds the test
 * database's schema, so they can't share it at once. Most need a database:
 *
 *   TEST_DATABASE_URL=postgres://… npm run test:browser [name …]
 *
 * With names (followWallets, safetyPage…), only those. Each script gets SCRIPT_MINUTES to finish. Exits
 * non-zero if any script fails, with a summary of each.
 */
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const SCRIPT_MINUTES = 6;
const dir = path.join(__dirname, 'browser');

if (!process.env.TEST_DATABASE_URL) { console.error('set TEST_DATABASE_URL'); process.exit(1); }

const all = fs.readdirSync(dir).filter(f => f.endsWith('.js')).sort().map(f => f.slice(0, -3));
const asked = process.argv.slice(2).map(n => n.replace(/\.js$/, ''));
const unknown = asked.filter(n => !all.includes(n));
if (unknown.length) { console.error(`no such browser script: ${unknown.join(', ')} (there are: ${all.join(', ')})`); process.exit(1); }
const names = asked.length ? asked : all;

const results = [];
for (const name of names) {
  console.log(`\n── ${name} ──`);
  const started = Date.now();
  const run = spawnSync(process.execPath, [path.join(dir, `${name}.js`)], { stdio: 'inherit', timeout: SCRIPT_MINUTES * 60000, killSignal: 'SIGKILL' });
  const seconds = Math.round((Date.now() - started) / 1000);
  const why = run.error?.code === 'ETIMEDOUT' ? `didn't finish in ${SCRIPT_MINUTES} minutes`
    : run.error ? run.error.message
      : run.status !== 0 ? (run.signal ? `stopped by ${run.signal}` : `exit code ${run.status}`) : null;
  results.push({ name, seconds, why });
}

console.log('\n── browser scripts ──');
for (const r of results) console.log(`${r.why ? '✘' : '✔'} ${r.name} (${r.seconds} s)${r.why ? `: ${r.why}` : ''}`);
const failed = results.filter(r => r.why);
console.log(failed.length ? `${failed.length} of ${results.length} failed` : `all ${results.length} passed`);
process.exit(failed.length ? 1 : 0);
