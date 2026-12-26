/**
 * How long each step of a trade's checks took, for the owner's click-speed view (admin dashboard, "Click speed").
 * Steps that run side by side are each timed on their own, so the slowest one shows what the click waited for.
 *
 *   const t = steps();
 *   const [a, b] = await Promise.all([t.time('quote', quote()), t.time('token_check', check())]);
 *   t.view() // { total_ms: 412, steps: { quote: 398, token_check: 3 } }
 */
function steps(now = () => performance.now()) {
  const started = now();
  const took = {};
  /** `work`, timed as `name`: a promise, or a function that returns one (or a value). Its result or error passes through. */
  function time(name, work) {
    const at = now();
    let run;
    try { run = Promise.resolve(typeof work === 'function' ? work() : work); } catch (err) { run = Promise.reject(err); }
    return run.finally(() => { took[name] = Math.round(now() - at); });
  }
  return { time, view: () => ({ total_ms: Math.round(now() - started), steps: { ...took } }) };
}

/** A timer that records nothing, for callers that don't time their checks (a preview, a proposal). */
const untimed = { time: (_name, work) => (typeof work === 'function' ? Promise.resolve().then(work) : Promise.resolve(work)), view: () => null };

module.exports = { steps, untimed };
