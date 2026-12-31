/**
 * A circuit breaker for a data source, in this process: after `failures` failed calls in a row (each within `windowMs`
 * of the last), the source is skipped for `openMs`, so a source that's down doesn't make every check wait for its
 * timeout. Then one call is let through: a success closes it, a failure opens it again. A refusal by a daily limit
 * (providers/usage.js) isn't the source failing, and isn't counted.
 */
const states = new Map(); // name -> { fails, lastFail, openUntil, trial }

const DEFAULTS = { failures: 5, windowMs: 60_000, openMs: 60_000 };

function state(name) {
  if (!states.has(name)) states.set(name, { fails: 0, lastFail: 0, openUntil: 0, trial: false });
  return states.get(name);
}

/** Whether calls to `name` are skipped now. Once open time is over, one call goes through (the trial). */
function isOpen(name, now = Date.now()) {
  const s = state(name);
  if (!s.openUntil) return false;
  if (now < s.openUntil) return true;
  if (s.trial) return true; // the trial call is out: the rest wait for it
  s.trial = true;
  return false;
}

function success(name) {
  const s = state(name);
  Object.assign(s, { fails: 0, lastFail: 0, openUntil: 0, trial: false });
}

function failure(name, { failures, windowMs, openMs } = DEFAULTS, now = Date.now()) {
  const s = state(name);
  if (s.trial || s.openUntil) { Object.assign(s, { openUntil: now + openMs, trial: false, lastFail: now }); return; }
  s.fails = s.lastFail && now - s.lastFail <= windowMs ? s.fails + 1 : 1;
  s.lastFail = now;
  if (s.fails >= failures) s.openUntil = now + openMs;
}

/** Runs fn as one call to `name`, counting its outcome; skipped (rejects with { breakerOpen }) while open. */
async function call(name, fn, opts = DEFAULTS) {
  if (isOpen(name)) throw Object.assign(new Error(`${name} is skipped for now after repeated failures (tried again shortly)`), { breakerOpen: true });
  try {
    const out = await fn();
    success(name);
    return out;
  } catch (err) {
    if (!err.isProviderLimit) failure(name, { ...DEFAULTS, ...opts });
    else if (state(name).trial) state(name).trial = false; // a limit refused the trial: let the next one try
    throw err;
  }
}

const _reset = () => states.clear();

module.exports = { call, isOpen, success, failure, DEFAULTS, _reset, _states: states };
