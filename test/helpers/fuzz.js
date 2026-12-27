/**
 * Seeded random cases for the signing service's property tests (test/signerFuzz.test.js and the venues' policy tests).
 * A failure names its seed and case: FUZZ_SEED=<seed> runs the same cases again; FUZZ_RUNS sets how many (CI runs the
 * default).
 */
const crypto = require('crypto');

/** A small seeded generator (xorshift32). */
function generator(seed) {
  let x = seed >>> 0 || 1;
  const next = () => { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; return x / 4294967296; };
  const g = {
    next,
    int: (lo, hi) => lo + Math.floor(next() * (hi - lo + 1)),
    bool: (p = 0.5) => next() < p,
    pick: list => list[Math.floor(next() * list.length)],
    /** Usually from `good`, sometimes something odd: what a bug or an attacker on the trade service could send. */
    odd: (good, bad = [undefined, null, '', 'x', -1, 0, 1e30, NaN, '1e999', [], {}, true]) => (next() < 0.93 ? good() : g.pick(bad)),
  };
  return g;
}

function gen({ runs = 600 } = {}) {
  const seed = Number(process.env.FUZZ_SEED) || crypto.randomInt(1, 2 ** 31);
  return { seed, runs: Math.max(1, Number(process.env.FUZZ_RUNS) || runs), g: generator(seed) };
}

module.exports = { gen, generator };
