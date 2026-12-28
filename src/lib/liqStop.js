/**
 * A stop-loss that the position's liquidation would always come before (AS2-4): on isolated margin a position is
 * liquidated once its loss reaches its margin less the maintenance margin (and fees), so a stop set near 100 / leverage
 * percent from the entry can sit past the liquidation price and never fire. The venue's own liquidation price for the
 * position (Aster's positionRisk, Hyperliquid's clearinghouseState) already counts the market's maintenance margin, so a
 * stop that would trigger at or past LIQ_SHARE of the way from the entry to it is brought in to that point instead: past
 * the liquidation it would never fire, and in the last tenth before it, a stop that triggers on the mark and then closes
 * at the market may not close the position before the liquidation does (a buffer, and the user is told which of the two
 * it was: #264 review 7). With no liquidation price to compare with (not read, or none on the stop's side of the entry),
 * the stop is left as asked.
 */
const LIQ_SHARE = 0.9;

/**
 * The trigger price to use instead of `stopPx` for a stop-loss on a position opened at `entry`, long or not, whose venue
 * shows it liquidated at `liq`; null when the stop is already inside that.
 */
function stopInside(stopPx, { entry, liq, long }) {
  const s = Number(stopPx); const e = Number(entry); const l = Number(liq);
  if (!(s > 0) || !(e > 0) || !(l > 0)) return null;
  if (long ? !(l < e) : !(l > e)) return null; // its liquidation isn't on the stop's side of the entry: nothing to compare
  const limit = e - (e - l) * LIQ_SHARE;
  return (long ? s <= limit : s >= limit) ? limit : null;
}

/** Whether a stop-loss trigger `px` is strictly between the position's liquidation and its entry (#264 review). */
function inside(px, { entry, liq, long }) {
  const p = Number(px); const e = Number(entry); const l = Number(liq);
  return long ? p > l && p < e : p < l && p > e;
}

/** Whether a stop-loss trigger `px` is at or past the position's liquidation itself, not only within the buffer before it. */
const past = (px, { liq, long }) => (long ? Number(px) <= Number(liq) : Number(px) >= Number(liq));

/** Why a stop-loss at `asked` is brought in: past the liquidation, or in the buffer before it (#264 review 7). */
const why = (asked, liq, long) => past(asked, { liq, long })
  ? `at ${asked} the position's liquidation (at ${liq}) would come first, so the stop would never trigger`
  : `${asked} is within the last ${Math.round((1 - LIQ_SHARE) * 100)}% of the way from the entry to the position's liquidation (at ${liq}), where a stop that triggers may not close the position before the liquidation does`;

/** The note when no price the market allows lies strictly between the liquidation and the entry (#264 review). */
const noRoom = (asked, liq, long) => `Its stop-loss couldn't be brought in: no price the market allows lies between the position's liquidation (at ${liq}) and the entry, so it was placed as asked, at ${asked}, ${past(asked, { liq, long }) ? 'where the liquidation comes first' : 'where it may not close the position before the liquidation does'}. Close the position or add margin on the venue's page to protect it.`;

/** Whether a stop-loss of a long (or not) at `px` would trigger at once with the mark at `mark`: at or past it. */
const firesAt = (px, mark, long) => (long ? Number(px) >= Number(mark) : Number(px) <= Number(mark));

/**
 * The note when the stop-loss brought in would trigger at once (the mark is already past it) though the one asked for
 * wouldn't: it's placed as asked instead, so the position keeps a stop (#264 review 8).
 */
const markPast = (asked, brought, mark, liq, long) => `Its stop-loss couldn't be brought in: the price (${mark}) is already past where it would be brought to (${brought}), so it was placed as asked, at ${asked}, ${past(asked, { liq, long }) ? 'where the liquidation comes first' : 'where it may not close the position before the liquidation does'}. Close the position or add margin on the venue's page to protect it.`;

/** The note for the user when a stop-loss was brought in (`asked` and `placed` as shown to them). */
const broughtIn = (asked, placed, liq, long) => `Its stop-loss was placed at ${placed}, not ${asked}: ${why(asked, liq, long)}.`;

module.exports = { LIQ_SHARE, stopInside, inside, past, firesAt, broughtIn, noRoom, markPast };
