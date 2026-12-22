/**
 * Time limits for the tests that run on copies of live chains (the fork networks in hardhat.config.js).
 *
 * A copy reads the chain's state from its RPC as the test goes, and waits as long as the RPC does: one that took the
 * connection and never answered held CI's contracts job for 1 h 40 min (22 December 2026). Hardhat's fork config has no
 * request timeout, so the fork test files take describe, it and before from here instead of node:test: each test and
 * before hook gets LIMIT_MS, and one that runs past it fails, saying so. The copies' top-level network.create calls go
 * through forkNetwork, under the same limit.
 *
 * The request a test was waiting on can't be cancelled (it waits in Hardhat's engine, EDR), and node:test, which Hardhat
 * runs with every file in this one process, ends the run only once nothing is left pending. So once something has run
 * past the limit, the process exits with a failure after no test has started or ended for a further limit and a half
 * minute: the other tests have had their turn, and only that request is left.
 */
import * as nodeTest from 'node:test';
import { network } from 'hardhat';

export { describe } from 'node:test';

// The slowest test or hook on a copy takes about 15 seconds in CI; a cold copy on a slow day well under a minute.
export const LIMIT_MS = 120_000;
const QUIET_MS = LIMIT_MS + 30_000;

const HINT = 'a copy of a live chain is probably waiting on an RPC that doesn\'t answer (hardhat.config.js; '
  + 'BASE_SEPOLIA_RPC_URL, BASE_MAINNET_RPC_URL, ETHEREUM_RPC_URL, ARBITRUM_RPC_URL, ROBINHOOD_RPC_URL or BSC_RPC_URL '
  + 'points one at another)';

let ranPast = 0;
let lastActivity = Date.now();
let watchdog = null;
const busy = () => { lastActivity = Date.now(); };
// Root-level hooks: they run around every test of the run, in every file, so the tests that don't use this file count too.
nodeTest.beforeEach(busy);
nodeTest.afterEach(busy);

function watch() {
  if (watchdog) return;
  watchdog = setInterval(() => {
    if (Date.now() - lastActivity < QUIET_MS) return;
    console.error(`\n  ${ranPast} test(s) or hook(s) ran past the ${LIMIT_MS / 1000} s limit, and nothing has run for `
      + `${QUIET_MS / 1000} s since: the run is over but for a request that never answered. Exiting with a failure.\n`);
    process.exit(1);
  }, 5_000);
  watchdog.unref(); // a run whose requests all settle ends as it would without this
}

function withinLimit(promise, what) {
  let timer;
  const limit = new Promise((_, reject) => {
    timer = setTimeout(() => {
      ranPast++;
      const err = new Error(`${what} ran past its ${LIMIT_MS / 1000} s limit: ${HINT}`);
      console.error(`\n  ✖ ${err.message}\n`); // also here: if the watchdog ends the run, the report never prints
      watch();
      reject(err);
    }, LIMIT_MS);
  });
  return Promise.race([promise, limit]).finally(() => { clearTimeout(timer); busy(); });
}

const limited = (fn, what) => function (...args) {
  busy();
  return withinLimit((async () => fn.apply(this, args))(), typeof what === 'function' ? what(args) : what);
};

/** node:test's it, under the limit. */
export function it(name, options, fn) {
  if (typeof options === 'function') return nodeTest.it(name, limited(options, `"${name}"`));
  return nodeTest.it(name, options, limited(fn, `"${name}"`));
}

/** node:test's before, under the limit. */
export function before(fn, options) {
  return nodeTest.before(limited(fn, ([t]) => `a before hook of "${t?.name}"`), options);
}

/** network.create(name), under the limit: a copy made at the top of a test file, before any test runs. */
export function forkNetwork(name) {
  return withinLimit(network.create(name), `making the copy ${name ?? '(the default network: Base Sepolia)'}`);
}
