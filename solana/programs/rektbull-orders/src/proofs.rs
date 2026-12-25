//! Kani proofs of the budgets' rolling window (`window_slot`), for every input, not just the ones a test or the fuzzer
//! (tests/budget_fuzz.rs) happens to try (docs/SECURITY_SCANNING.md, "Solana program"). Built only by Kani: from
//! solana/, `cargo kani -p rektbull-orders`. The fee and rounding functions (fee_of, fee_on_used, mul_div_ceil) were tried
//! too and didn't finish in 30 minutes (128-bit division is hard for SAT solvers); their unit tests and the fuzzer cover
//! them, not a proof.

use super::*;

fn any_marks() -> [BuyMark; MAX_BUYS] {
    core::array::from_fn(|_| BuyMark { at: kani::any(), amount: kani::any() })
}

/// What place_budget and budget_buy allow into window_slot.
fn any_terms() -> (i64, i64, u8, u64, u64) {
    let (now, period_secs, max_buys, period_max, amount): (i64, i64, u8, u64, u64) = (kani::any(), kani::any(), kani::any(), kani::any(), kani::any());
    kani::assume((MIN_PERIOD..=MAX_PERIOD).contains(&period_secs));
    kani::assume(max_buys > 0 && (max_buys as usize) <= MAX_BUYS);
    kani::assume(amount > 0);
    (now, period_secs, max_buys, period_max, amount)
}

/// The buys in the window ending at `now` (a buy exactly `period_secs` ago included): how many, and how much.
fn in_window(recent: &[BuyMark; MAX_BUYS], now: i64, period_secs: i64) -> (usize, u128) {
    let since = now.saturating_sub(period_secs);
    let (mut count, mut used) = (0usize, 0u128);
    for m in recent.iter() {
        if m.amount > 0 && m.at >= since {
            count += 1;
            used += m.amount as u128;
        }
    }
    (count, used)
}

/// A buy is let through only with room for it in the last `period_secs` (fewer than `max_buys` buys, at most
/// `period_max` with this one), and the slot it's remembered in holds no buy from that window, so no buy still in a
/// window is ever forgotten. With time that never goes back, no span of `period_secs` ever holds more.
#[kani::proof]
#[kani::unwind(34)]
#[kani::solver(kissat)]
fn window_slot_keeps_every_limit() {
    let recent = any_marks();
    let (now, period_secs, max_buys, period_max, amount) = any_terms();
    if let Ok(slot) = window_slot(&recent, now, period_secs, max_buys, period_max, amount) {
        let since = now.saturating_sub(period_secs);
        assert!(slot < MAX_BUYS);
        assert!(!(recent[slot].amount > 0 && recent[slot].at >= since), "a buy still in the window would be forgotten");
        let (count, used) = in_window(&recent, now, period_secs);
        assert!(count < max_buys as usize, "over the number of buys");
        assert!(used + amount as u128 <= period_max as u128, "over the period's amount");
    }
}

/// And it refuses only for a reason: with room for the buy, it's let through.
#[kani::proof]
#[kani::unwind(34)]
#[kani::solver(kissat)]
fn window_slot_refuses_only_without_room() {
    let recent = any_marks();
    let (now, period_secs, max_buys, period_max, amount) = any_terms();
    let (count, used) = in_window(&recent, now, period_secs);
    if count < max_buys as usize && used + amount as u128 <= period_max as u128 {
        assert!(window_slot(&recent, now, period_secs, max_buys, period_max, amount).is_ok());
    }
}
