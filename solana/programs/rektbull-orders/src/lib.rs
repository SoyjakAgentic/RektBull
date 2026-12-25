//! RektBull order program: automatic meme trades on Solana from orders the user places, filled only at
//! the user's own price. The Solana twin of contracts/contracts/RektBullMemeRouter.sol; see
//! docs/SOLANA_ORDERS.md for the design and the guarantees.
//!
//! - The user places an order (an account only they can create or close) and approves this program's
//!   `delegate` address on the token account being sold, for the amount being sold.
//! - The executor the user named (RektBull's trade key) fills it, in parts or at once, through pump.fun,
//!   PumpSwap or Jupiter. The input comes only from the order's owner, at most the order's size over all fills; the
//!   output, and any unused input, goes only to the owner; what reaches the owner must be at least the
//!   user's price, pro rata, after RektBull's fee.
//! - The fee is FEE_BPS (1%) at most, on the base-asset side (SOL, USDC, USDT), only to FEE_WALLET.
//! - The program holds nothing between transactions. It has no admin and no settings; after the audit its
//!   upgrade authority is removed, so nobody can change it.
//!
//! Two kinds of program address with separate jobs:
//! - `delegate` is the only address users approve. It signs one thing: moving a fill's input from the
//!   order's owner to that owner's `transit`. It never signs anything a venue sees.
//! - `transit` (one per owner: ["transit", owner]) signs the trade on the venue. It is never approved by
//!   anyone, so a venue call signed by it can only reach what this fill put in it, and only that owner's.

use anchor_lang::prelude::*;
use solana_sha256_hasher::hash;
use anchor_lang::solana_program::{
    instruction::{AccountMeta, Instruction},
    program::invoke_signed,
    system_instruction,
};
use anchor_spl::token_2022::spl_token_2022::{
    extension::{transfer_fee::TransferFeeAmount, BaseStateWithExtensions, ExtensionType, StateWithExtensions},
    state::{Account as SplAccount, Mint as SplMint},
};
use anchor_spl::token_interface::{
    self, CloseAccount, Mint, TokenAccount, TokenInterface, TransferChecked,
};

declare_id!("CYiK4necGUc4CZZmGM9CALRAurATaE1qR3dc6UJoUAsZ");

/// RektBull's fee, in basis points of the base-asset side of each fill: 1%. A constant: it can't be raised.
pub const FEE_BPS: u64 = 100;

/// Where fees go. Receive-only. **Placeholder until the owner creates RektBull's Solana fee wallet** (a
/// hardware wallet): set it here before the audit freeze; docs/SOLANA_ORDERS.md's deployment steps check it. The
/// wallet must hold at least the rent-exempt minimum of SOL before the first fill, or fills that pay it in SOL fail.
pub const FEE_WALLET: Pubkey = pubkey!("FeeWa11et1111111111111111111111111111111111");

/// The only programs a fill may call.
pub const PUMP_FUN: Pubkey = pubkey!("6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P");
pub const PUMP_AMM: Pubkey = pubkey!("pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA");
pub const JUPITER_V6: Pubkey = pubkey!("JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4");
pub const VENUES: [Pubkey; 3] = [PUMP_FUN, PUMP_AMM, JUPITER_V6];

/// The only instructions a fill may call on each venue: their swaps (Anchor ids, the first 8 bytes of
/// sha256("global:<name>")). Transit signs the call, so anything else a venue lets its trader do (close or claim
/// accounts, create coins, provide liquidity) must be out of reach (second AI audit, M-1).
pub const PUMP_FUN_SWAPS: [[u8; 8]; 9] = [
    [102, 6, 61, 18, 1, 218, 235, 234],      // buy
    [51, 230, 133, 164, 1, 127, 131, 173],   // sell
    [56, 252, 116, 8, 158, 223, 205, 95],    // buy_exact_sol_in
    [184, 23, 238, 97, 103, 197, 211, 61],   // buy_v2
    [93, 246, 130, 60, 231, 233, 64, 178],   // sell_v2
    [7, 5, 29, 196, 245, 23, 101, 80],       // buy_v3
    [28, 146, 222, 119, 38, 196, 105, 213],  // sell_v3
    [194, 171, 28, 70, 104, 77, 91, 47],     // buy_exact_quote_in_v2
    [225, 247, 80, 30, 213, 179, 132, 136],  // buy_exact_quote_in_v3
];
pub const PUMP_AMM_SWAPS: [[u8; 8]; 6] = [
    [102, 6, 61, 18, 1, 218, 235, 234],      // buy
    [51, 230, 133, 164, 1, 127, 131, 173],   // sell
    [198, 46, 21, 82, 180, 217, 232, 112],   // buy_exact_quote_in
    [184, 23, 238, 97, 103, 197, 211, 61],   // buy_v2
    [93, 246, 130, 60, 231, 233, 64, 178],   // sell_v2
    [194, 171, 28, 70, 104, 77, 91, 47],     // buy_exact_quote_in_v2
];
pub const JUPITER_SWAPS: [[u8; 8]; 6] = [
    [229, 23, 203, 151, 122, 227, 173, 42],  // route
    [193, 32, 155, 51, 65, 214, 156, 129],   // shared_accounts_route
    [208, 51, 239, 151, 123, 43, 237, 92],   // exact_out_route
    [176, 209, 105, 168, 154, 125, 69, 62],  // shared_accounts_exact_out_route
    [187, 100, 250, 204, 49, 196, 175, 20],  // route_v2
    [209, 152, 83, 147, 124, 254, 216, 233], // shared_accounts_route_v2
];

/// pump.fun's and PumpSwap's close_user_volume_accumulator (the same Anchor id on both): the one other venue
/// instruction this program sends, from close_volume_account only, so an owner gets back the rent their transit's
/// volume accounts hold (re-review, N-1). Never from a fill.
pub const CLOSE_VOLUME_ACCOUNT: [u8; 8] = [249, 69, 164, 218, 150, 103, 84, 138];

/// Whether `data` is one of `venue`'s swap instructions.
pub fn is_swap(venue: &Pubkey, data: &[u8]) -> bool {
    let Some(id) = data.get(..8) else { return false };
    let list: &[[u8; 8]] = if *venue == PUMP_FUN {
        &PUMP_FUN_SWAPS
    } else if *venue == PUMP_AMM {
        &PUMP_AMM_SWAPS
    } else if *venue == JUPITER_V6 {
        &JUPITER_SWAPS
    } else {
        return false;
    };
    list.iter().any(|d| d[..] == id[..])
}

/// Base assets: the fee is taken on whichever side of a fill is one of these.
pub const WSOL_MINT: Pubkey = pubkey!("So11111111111111111111111111111111111111112");
pub const USDC_MINT: Pubkey = pubkey!("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
pub const USDT_MINT: Pubkey = pubkey!("Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB");

pub const ORDER_SEED: &[u8] = b"order";
pub const DELEGATE_SEED: &[u8] = b"delegate";
pub const TRANSIT_SEED: &[u8] = b"transit";

pub fn is_base(mint: &Pubkey) -> bool {
    *mint == WSOL_MINT || *mint == USDC_MINT || *mint == USDT_MINT
}

/// ceil(a * b / c), without overflow.
pub fn mul_div_ceil(a: u64, b: u64, c: u64) -> Option<u64> {
    if c == 0 {
        return None;
    }
    let p = (a as u128).checked_mul(b as u128)?;
    u64::try_from(p.div_ceil(c as u128)).ok()
}

/// RektBull's fee on an amount (rounded down: never more than FEE_BPS).
pub fn fee_of(amount: u64) -> u64 {
    ((amount as u128) * (FEE_BPS as u128) / 10_000) as u64
}

/// The input-side fee when the venue used `used`: FEE_BPS of (used + fee), the same as fee_of on the whole input
/// when the venue used all it was given (rounded down).
pub fn fee_on_used(used: u64) -> u64 {
    ((used as u128) * (FEE_BPS as u128) / (10_000 - FEE_BPS as u128)) as u64
}

/// What a swap must do for whoever asked (an order's fill or a budget's buy).
pub struct Terms {
    /// Whose input and output: the input comes only from them, the output goes only to them.
    pub owner: Pubkey,
    pub input_mint: Pubkey,
    pub output_mint: Pubkey,
    /// The output is delivered as native SOL (output_mint is then wrapped SOL).
    pub output_native: bool,
    /// The least that must reach the owner, after the fee.
    pub minimum: u64,
    /// Whose token account the output goes to: the owner's (an order's fill), or the owner's hold (a budget's buy,
    /// docs/BUDGET_ORDERS.md). Native SOL always goes to the owner.
    pub recipient: Pubkey,
}

/// What a swap did.
pub struct Swapped {
    pub fee: u64,
    /// What reached the owner.
    pub delivered: u64,
    /// What the owner paid, the fee included, when the input is a base asset (wrapped SOL, USDC, USDT): what the venue
    /// used plus the fee. Zero when the input isn't one.
    pub paid: u64,
    /// What transit's input account held before the swap (anyone can send to it), returned to the source with the
    /// unused input.
    pub in_entry: u64,
}

/// The accounts a swap uses, from a fill (Fill), a budget's buy (BudgetBuy) or a budget's sale (BudgetSell).
pub struct Swap<'a, 'info> {
    pub executor: AccountInfo<'info>,
    pub owner: &'a UncheckedAccount<'info>,
    /// Who moves the input from `source` to transit, with `source_seeds`: the delegate (an order's fill, a budget's
    /// buy: the owner approved it) or the owner's hold (a budget's sale: the hold owns the coins it holds).
    pub source_authority: AccountInfo<'info>,
    pub source_seeds: &'a [&'a [u8]],
    /// Addresses never passed to the venue: this program's addresses that move funds (the delegate, the hold).
    pub forbidden: &'a [Pubkey],
    pub transit: &'a UncheckedAccount<'info>,
    pub source: &'a InterfaceAccount<'info, TokenAccount>,
    pub input_mint: &'a InterfaceAccount<'info, Mint>,
    pub transit_in: &'a InterfaceAccount<'info, TokenAccount>,
    pub input_token_program: &'a Interface<'info, TokenInterface>,
    pub output_mint: Option<&'a InterfaceAccount<'info, Mint>>,
    pub transit_out: Option<&'a InterfaceAccount<'info, TokenAccount>>,
    pub owner_out: Option<&'a InterfaceAccount<'info, TokenAccount>>,
    pub output_token_program: Option<&'a Interface<'info, TokenInterface>>,
    pub fee_wallet: &'a UncheckedAccount<'info>,
    pub fee_in: Option<&'a InterfaceAccount<'info, TokenAccount>>,
    pub fee_out: Option<&'a InterfaceAccount<'info, TokenAccount>>,
    pub venue: &'a UncheckedAccount<'info>,
    pub system_program: &'a Program<'info, System>,
    pub transit_bump: u8,
}

/// A Swap from a Fill's accounts, the input moved by the delegate.
macro_rules! swap_of {
    ($a:expr, $bumps:expr, $seeds:expr, $forbidden:expr) => {
        Swap {
            executor: $a.executor.to_account_info(),
            owner: &$a.owner,
            source_authority: $a.delegate.to_account_info(),
            source_seeds: $seeds,
            forbidden: $forbidden,
            transit: &$a.transit,
            source: &$a.source,
            input_mint: &$a.input_mint,
            transit_in: &$a.transit_in,
            input_token_program: &$a.input_token_program,
            output_mint: $a.output_mint.as_deref(),
            transit_out: $a.transit_out.as_deref(),
            owner_out: $a.owner_out.as_deref(),
            output_token_program: $a.output_token_program.as_ref(),
            fee_wallet: &$a.fee_wallet,
            fee_in: $a.fee_in.as_deref(),
            fee_out: $a.fee_out.as_deref(),
            venue: &$a.venue,
            system_program: &$a.system_program,
            transit_bump: $bumps.transit,
        }
    };
}

/// One swap through a venue the caller has already checked: `amount_in` from the owner's `source` (moved by
/// `source_authority`: the delegate, or the owner's hold) to transit, the venue's call signed by transit only, the
/// fee, the output to the owner only (token output to `t.recipient`, the owner's or their hold's), unused input back,
/// and at least `t.minimum` delivered. Transit holds nothing afterwards.
/// `unwrap_in`: the input is wrapped SOL, sent to the venue as native SOL (pump.fun's curve is bought
/// with SOL); unused SOL goes back to the owner as native SOL. For output paid as native SOL through an
/// exchange that pays wrapped SOL (PumpSwap, Jupiter), `transit_out` is transit's wrapped-SOL account: it is
/// unwrapped after the exchange call.
fn swap<'a, 'info>(
    a: &Swap<'a, 'info>,
    remaining: &[AccountInfo<'info>],
    t: &Terms,
    amount_in: u64,
    unwrap_in: bool,
    venue_data: Vec<u8>,
) -> Result<Swapped> {
    require_keys_eq!(a.owner.key(), t.owner, OrderError::BadFill);
    // The owner never signs a fill: their signature must never be anywhere a venue could see it (second AI
    // audit, L-1).
    require!(!a.owner.is_signer, OrderError::BadFill);
    require!(a.venue.executable, OrderError::VenueNotAllowed);
    require!(!unwrap_in || (t.input_mint == WSOL_MINT && !t.output_native), OrderError::BadFill);
    let output_native = t.output_native;
    let fee_on_input = is_base(&t.input_mint);
    let fee_on_output = !fee_on_input && (output_native || is_base(&t.output_mint));

    let owner_key = a.owner.key();
    let transit_bump = [a.transit_bump];
    let transit_seeds: &[&[u8]] = &[TRANSIT_SEED, owner_key.as_ref(), &transit_bump];

    // What transit's input account already holds (anyone can send to it). It goes to the source with the unused input
    // at the end, like everything left there; a budget sale counts it so it can't hide what was sold (third AI audit
    // re-review, N-1).
    let in_entry = if unwrap_in { 0 } else { a.transit_in.amount };
    // On a curve buy, wrapped SOL already in that account isn't the executor's rent when it's unwrapped: it stays in
    // transit and reaches the owner as unused input (second Opus audit, SO2-2).
    let wsol_entry = if unwrap_in { a.transit_in.amount } else { 0 };
    // SOL already in transit, or in its wrapped-SOL output account, isn't a SOL output's proceeds: it reaches the owner
    // but doesn't count towards the minimum or the exit floor, as F-2 does for tokens (second Opus audit, SO2-1).
    let native_entry = if output_native {
        a.transit.lamports().checked_add(a.transit_out.map_or(0, |t| t.amount)).ok_or(OrderError::Math)?
    } else {
        0
    };
    // What has reached the owner so far: measured again at the end.
    let owner_lamports_before = a.owner.lamports();
    let owner_out_before = match a.owner_out {
        Some(acc) => acc.amount,
        None => 0,
    };
    // Output accounts must match the terms.
    if output_native {
        // Native SOL out. An exchange that pays wrapped SOL (PumpSwap, Jupiter) pays it into transit's
        // wrapped-SOL account, passed as transit_out; it is unwrapped after the exchange call.
        require!(a.owner_out.is_none(), OrderError::BadFill);
        if let Some(transit_out) = a.transit_out {
            require_keys_eq!(transit_out.mint, WSOL_MINT, OrderError::BadFill);
            require_keys_eq!(transit_out.owner, a.transit.key(), OrderError::BadFill);
            require!(a.output_token_program.is_some(), OrderError::BadFill);
        }
    } else {
        let (Some(owner_out), Some(transit_out), Some(mint)) = (a.owner_out, a.transit_out, a.output_mint) else {
            return err!(OrderError::BadFill);
        };
        require_keys_eq!(mint.key(), t.output_mint, OrderError::BadFill);
        require_keys_eq!(owner_out.mint, t.output_mint, OrderError::BadFill);
        require_keys_eq!(owner_out.owner, t.recipient, OrderError::BadFill);
        require_keys_eq!(transit_out.mint, t.output_mint, OrderError::BadFill);
        require_keys_eq!(transit_out.owner, a.transit.key(), OrderError::BadFill);
    }
    // What transit's account for the output already holds (anyone can send to it): never forwarded or counted, so only
    // what the exchange pays in reaches the owner and meets the minimum and the ceiling (third AI audit, F-2). It
    // stays in the account, which then isn't closed; nobody can block a fill or an exit by sending to it.
    let out_before = match a.transit_out {
        Some(acc) if !output_native => acc.amount,
        _ => 0,
    };

    // 1. The input, from the owner only (the delegate's one job, or the hold's).
    token_interface::transfer_checked(
        CpiContext::new_with_signer(
            a.input_token_program.to_account_info(),
            TransferChecked {
                from: a.source.to_account_info(),
                mint: a.input_mint.to_account_info(),
                to: a.transit_in.to_account_info(),
                authority: a.source_authority.clone(),
            },
            &[a.source_seeds],
        ),
        amount_in,
        a.input_mint.decimals,
    )?;

    // 2. Unwrapping (the fee on the input side is charged after the venue call, on what the venue used).
    let mut fee: u64 = 0;
    let mut paid: u64 = 0;
    if unwrap_in {
        // Unwrap: close transit's wrapped-SOL account into transit; the account's rent goes back to the
        // executor who opened it, the SOL stays for the venue (and what the account held before, SO2-2).
        let before = a.transit.lamports();
        token_interface::close_account(CpiContext::new_with_signer(
            a.input_token_program.to_account_info(),
            CloseAccount {
                account: a.transit_in.to_account_info(),
                destination: a.transit.to_account_info(),
                authority: a.transit.to_account_info(),
            },
            &[transit_seeds],
        ))?;
        let got = a.transit.lamports().checked_sub(before).ok_or(OrderError::Math)?;
        let rent = got.checked_sub(amount_in).and_then(|r| r.checked_sub(wsol_entry)).ok_or(OrderError::Math)?;
        send_lamports(a.transit, &a.executor, a.system_program, rent, transit_seeds)?;
    }
    // What the venue may use: transit's SOL (unwrapped) or transit's input tokens, measured before the call.
    let sol_before = a.transit.lamports();
    let mut t_in = a.transit_in.clone();
    if !unwrap_in {
        t_in.reload()?;
    }
    let in_before = if unwrap_in { 0 } else { t_in.amount };

    // 3. The venue, with transit as the trader, and only transit's signature: nothing else this program
    //    controls signs, and no signer of this transaction (the executor) is passed on.
    let metas: Vec<AccountMeta> = remaining
        .iter()
        .map(|acc| {
            require!(!a.forbidden.contains(acc.key), OrderError::BadFill);
            Ok(AccountMeta {
                pubkey: *acc.key,
                is_signer: *acc.key == a.transit.key(),
                is_writable: acc.is_writable,
            })
        })
        .collect::<Result<_>>()?;
    let mut infos: Vec<AccountInfo<'info>> = remaining.to_vec();
    infos.push(a.transit.to_account_info());
    infos.push(a.venue.to_account_info());
    invoke_signed(
        &Instruction { program_id: a.venue.key(), accounts: metas, data: venue_data },
        &infos,
        &[transit_seeds],
    )?;

    // The fee on the input side (SOL, USDC, USDT): FEE_BPS of what the venue used plus the fee, taken from what
    // it left (second AI audit, L-2: unused input pays no fee).
    if unwrap_in {
        let left = a.transit.lamports();
        let used = sol_before.saturating_sub(left);
        fee = fee_on_used(used);
        // The fill must leave room for the fee: a venue that used everything can't make it fee-free (re-review, N-2).
        // What the venue uses and the fee come out of `amount_in` alone: SOL or wrapped SOL that was in transit before
        // can't be spent, so it reaches the owner as unused input and a position's cost is never more than the budget
        // counted (second Opus audit, SO2-2; CodeRabbit on the fix).
        require!(used.checked_add(fee).is_some_and(|p| p <= amount_in), OrderError::NoRoomForFee);
        send_lamports(a.transit, &a.fee_wallet.to_account_info(), a.system_program, fee, transit_seeds)?;
        paid = used + fee;
    } else if fee_on_input {
        t_in.reload()?;
        let used = in_before.saturating_sub(t_in.amount);
        fee = fee_on_used(used);
        require!(fee <= t_in.amount, OrderError::NoRoomForFee);
        let fee_in = a.fee_in.ok_or(OrderError::BadFill)?;
        require_keys_eq!(fee_in.mint, t.input_mint, OrderError::BadFill);
        require_keys_eq!(fee_in.owner, FEE_WALLET, OrderError::BadFill);
        if fee > 0 {
            token_interface::transfer_checked(
                CpiContext::new_with_signer(
                    a.input_token_program.to_account_info(),
                    TransferChecked {
                        from: a.transit_in.to_account_info(),
                        mint: a.input_mint.to_account_info(),
                        to: fee_in.to_account_info(),
                        authority: a.transit.to_account_info(),
                    },
                    &[transit_seeds],
                ),
                fee,
                a.input_mint.decimals,
            )?;
        }
        paid = used + fee;
    }

    // 4. The output to the owner (less the fee on the output side), and unused input back.
    let mut forwarded: u64 = u64::MAX;
    // A SOL output's proceeds: what the venue paid in, less RektBull's fee on it (SO2-1).
    let mut proceeds: u64 = 0;
    if output_native {
        if let Some(transit_out) = a.transit_out {
            // Unwrap: close transit's wrapped-SOL account into transit. Its rent goes back to the executor
            // who opened it; the wrapped SOL it held is this fill's proceeds.
            let mut tw = transit_out.clone();
            tw.reload()?;
            let before = a.transit.lamports();
            token_interface::close_account(CpiContext::new_with_signer(
                a.output_token_program.ok_or(OrderError::BadFill)?.to_account_info(),
                CloseAccount {
                    account: transit_out.to_account_info(),
                    destination: a.transit.to_account_info(),
                    authority: a.transit.to_account_info(),
                },
                &[transit_seeds],
            ))?;
            let got = a.transit.lamports().checked_sub(before).ok_or(OrderError::Math)?;
            let rent = got.checked_sub(tw.amount).ok_or(OrderError::Math)?;
            send_lamports(a.transit, &a.executor, a.system_program, rent, transit_seeds)?;
        }
        // Everything transit now holds goes to the owner (less the fee); only what the venue paid in, beyond what was
        // there before, is this fill's proceeds (SO2-1).
        let out = a.transit.lamports();
        let paid_in = out.saturating_sub(native_entry);
        proceeds = if fee_on_output { paid_in - fee_of(paid_in) } else { paid_in };
        if fee_on_output {
            fee = fee_of(out);
            send_lamports(a.transit, &a.fee_wallet.to_account_info(), a.system_program, fee, transit_seeds)?;
        }
        send_lamports(a.transit, &a.owner.to_account_info(), a.system_program, a.transit.lamports(), transit_seeds)?;
    } else {
        let transit_out = a.transit_out.unwrap();
        let owner_out = a.owner_out.unwrap();
        let out_mint = a.output_mint.unwrap();
        let out_program = a.output_token_program.ok_or(OrderError::BadFill)?;
        let mut transit_out_info = transit_out.clone();
        transit_out_info.reload()?;
        let mut out = transit_out_info.amount.checked_sub(out_before).ok_or(OrderError::Math)?;
        if fee_on_output && out > 0 {
            fee = fee_of(out);
            let fee_out = a.fee_out.ok_or(OrderError::BadFill)?;
            require_keys_eq!(fee_out.mint, t.output_mint, OrderError::BadFill);
            require_keys_eq!(fee_out.owner, FEE_WALLET, OrderError::BadFill);
            if fee > 0 {
                token_interface::transfer_checked(
                    CpiContext::new_with_signer(
                        out_program.to_account_info(),
                        TransferChecked { from: transit_out.to_account_info(), mint: out_mint.to_account_info(), to: fee_out.to_account_info(), authority: a.transit.to_account_info() },
                        &[transit_seeds],
                    ),
                    fee,
                    out_mint.decimals,
                )?;
            }
            out -= fee;
        }
        forwarded = out;
        if out > 0 {
            token_interface::transfer_checked(
                CpiContext::new_with_signer(
                    out_program.to_account_info(),
                    TransferChecked { from: transit_out.to_account_info(), mint: out_mint.to_account_info(), to: owner_out.to_account_info(), authority: a.transit.to_account_info() },
                    &[transit_seeds],
                ),
                out,
                out_mint.decimals,
            )?;
        }
        // Transit's account for the output is empty now: its rent goes back to the executor who opened it
        // (re-review, N-1), when the token program lets it close.
        close_if_empty(transit_out, out_program, &a.executor, a.transit, transit_seeds)?;
        // Unused native input (a curve buy that spent less) goes back to the owner as SOL.
        let rest = a.transit.lamports();
        if rest > 0 {
            send_lamports(a.transit, &a.owner.to_account_info(), a.system_program, rest, transit_seeds)?;
        }
    }
    if !unwrap_in {
        // Unused token input goes back to the account it came from.
        let mut t_in = a.transit_in.clone();
        t_in.reload()?;
        let back = t_in.amount;
        if back > 0 {
            token_interface::transfer_checked(
                CpiContext::new_with_signer(
                    a.input_token_program.to_account_info(),
                    TransferChecked { from: a.transit_in.to_account_info(), mint: a.input_mint.to_account_info(), to: a.source.to_account_info(), authority: a.transit.to_account_info() },
                    &[transit_seeds],
                ),
                back,
                a.input_mint.decimals,
            )?;
        }
        // Empty now: its rent goes back to the executor who opened it (re-review, N-1).
        close_if_empty(a.transit_in, a.input_token_program, &a.executor, a.transit, transit_seeds)?;
    }

    // 5. The minimum, on what actually reached the owner (a token that taxes transfers can't leave
    //    them short).
    let delivered = if output_native {
        // Never more than the venue's own proceeds: SOL that was in transit before reaches the owner but doesn't count
        // (second Opus audit, SO2-1), as coins reaching the owner another way don't (N-2, below).
        a.owner.lamports().checked_sub(owner_lamports_before).ok_or(OrderError::Math)?.min(proceeds)
    } else {
        let mut owner_out = a.owner_out.unwrap().clone();
        owner_out.reload()?;
        // Never more than came through transit's output account: coins reaching the owner's account another way
        // (in the venue call) don't count (third AI audit re-review, N-2).
        owner_out.amount.checked_sub(owner_out_before).ok_or(OrderError::Math)?.min(forwarded)
    };
    require!(delivered >= t.minimum, OrderError::BelowLimit);
    // Transit holds nothing between transactions.
    require!(a.transit.lamports() == 0, OrderError::Leftover);
    Ok(Swapped { fee, delivered, paid, in_entry })
}

// ── Budgets: automatic buys within limits the user set (docs/BUDGET_ORDERS.md) ──

/// The venues a budget may buy on: pump.fun's curve and PumpSwap. Not Jupiter: a budget buys new coins, and those
/// trade on these two.
pub const BUDGET_VENUES: [Pubkey; 2] = [PUMP_FUN, PUMP_AMM];
/// The buys among pump.fun's swaps (never a sale).
pub const PUMP_FUN_BUYS: [[u8; 8]; 6] = [
    [102, 6, 61, 18, 1, 218, 235, 234],      // buy
    [56, 252, 116, 8, 158, 223, 205, 95],    // buy_exact_sol_in
    [184, 23, 238, 97, 103, 197, 211, 61],   // buy_v2
    [7, 5, 29, 196, 245, 23, 101, 80],       // buy_v3
    [194, 171, 28, 70, 104, 77, 91, 47],     // buy_exact_quote_in_v2
    [225, 247, 80, 30, 213, 179, 132, 136],  // buy_exact_quote_in_v3
];
/// The buys among PumpSwap's swaps.
pub const PUMP_AMM_BUYS: [[u8; 8]; 4] = [
    [102, 6, 61, 18, 1, 218, 235, 234],      // buy
    [198, 46, 21, 82, 180, 217, 232, 112],   // buy_exact_quote_in
    [184, 23, 238, 97, 103, 197, 211, 61],   // buy_v2
    [194, 171, 28, 70, 104, 77, 91, 47],     // buy_exact_quote_in_v2
];

/// A pump.fun coin's canonical PumpSwap pool: the one pump.fun's migration creates, index 0, its creator pump.fun's
/// pool authority for the coin, paired with wrapped SOL (as pump.fun's SDK derives it).
pub fn canonical_pool(mint: &Pubkey) -> Pubkey {
    let (authority, _) = Pubkey::find_program_address(&[b"pool-authority", mint.as_ref()], &PUMP_FUN);
    Pubkey::find_program_address(&[b"pool", &0u16.to_le_bytes(), authority.as_ref(), mint.as_ref(), WSOL_MINT.as_ref()], &PUMP_AMM).0
}

/// Whether `data` is one of a budget venue's buys.
pub fn is_buy(venue: &Pubkey, data: &[u8]) -> bool {
    let Some(id) = data.get(..8) else { return false };
    let list: &[[u8; 8]] = if *venue == PUMP_FUN {
        &PUMP_FUN_BUYS
    } else if *venue == PUMP_AMM {
        &PUMP_AMM_BUYS
    } else {
        return false;
    };
    list.iter().any(|d| d[..] == id[..])
}

/// The sales among pump.fun's swaps: what a budget's exit may send.
pub const PUMP_FUN_SELLS: [[u8; 8]; 3] = [
    [51, 230, 133, 164, 1, 127, 131, 173],   // sell
    [93, 246, 130, 60, 231, 233, 64, 178],   // sell_v2
    [28, 146, 222, 119, 38, 196, 105, 213],  // sell_v3
];
/// The sales among PumpSwap's swaps.
pub const PUMP_AMM_SELLS: [[u8; 8]; 2] = [
    [51, 230, 133, 164, 1, 127, 131, 173],   // sell
    [93, 246, 130, 60, 231, 233, 64, 178],   // sell_v2
];

/// Whether `data` is one of a budget venue's sales.
pub fn is_sell(venue: &Pubkey, data: &[u8]) -> bool {
    let Some(id) = data.get(..8) else { return false };
    let list: &[[u8; 8]] = if *venue == PUMP_FUN {
        &PUMP_FUN_SELLS
    } else if *venue == PUMP_AMM {
        &PUMP_AMM_SELLS
    } else {
        return false;
    };
    list.iter().any(|d| d[..] == id[..])
}

pub const BUDGET_SEED: &[u8] = b"budget";
/// The owner's hold: the authority of the token accounts a budget's coins are kept in (one per owner, like transit).
/// It signs only two things: a budget's sale of a position (the coins to transit, for the exchange) and the owner's
/// withdrawal (the coins to the owner).
pub const HOLD_SEED: &[u8] = b"hold";
/// A position: what a budget bought of one coin, and what it paid ([POSITION_SEED, owner, mint]).
pub const POSITION_SEED: &[u8] = b"position";
/// The most buys a budget can allow in one period (the buys it remembers).
pub const MAX_BUYS: usize = 32;
/// The longest a budget can last: 30 days.
pub const MAX_TERM: i64 = 30 * 86_400;
/// A budget's period: from an hour to a week.
pub const MIN_PERIOD: i64 = 3_600;
pub const MAX_PERIOD: i64 = 7 * 86_400;

/// A budget's room for a buy of `amount` at `now`: fewer than `max_buys` buys, and at most `period_max` with this
/// one, in the last `period_secs` (counting a buy exactly `period_secs` ago), so no span of `period_secs` ever holds
/// more. Returns the slot to remember this buy in (one no longer in the window).
pub fn window_slot(recent: &[BuyMark; MAX_BUYS], now: i64, period_secs: i64, max_buys: u8, period_max: u64, amount: u64) -> std::result::Result<usize, OrderError> {
    let since = now.saturating_sub(period_secs);
    let (mut used, mut count, mut slot) = (0u64, 0usize, None);
    for (i, m) in recent.iter().enumerate() {
        if m.amount > 0 && m.at >= since {
            used = used.saturating_add(m.amount);
            count += 1;
        } else if slot.is_none() {
            slot = Some(i);
        }
    }
    if count >= max_buys as usize {
        return Err(OrderError::TooManyBuys);
    }
    if used.checked_add(amount).is_none_or(|u| u > period_max) {
        return Err(OrderError::OverPeriod);
    }
    slot.ok_or(OrderError::TooManyBuys)
}

/// A coin a budget may buy: its mint has no mint authority (nobody can print more) and no freeze authority (nobody
/// can freeze the owner's coins), and no Token-2022 extension but metadata (no transfer hook, permanent delegate,
/// transfer fee, default frozen state, …). pump.fun's coins are like this. Returns the coin's supply.
pub fn mint_allowed(info: &AccountInfo) -> Result<u64> {
    let data = info.try_borrow_data()?;
    let m = StateWithExtensions::<SplMint>::unpack(&data).map_err(|_| OrderError::BadFill)?;
    require!(m.base.mint_authority.is_none() && m.base.freeze_authority.is_none(), OrderError::MintNotAllowed);
    let types = m.get_extension_types().map_err(|_| OrderError::MintNotAllowed)?;
    require!(types.iter().all(|t| matches!(t, ExtensionType::MetadataPointer | ExtensionType::TokenMetadata)), OrderError::MintNotAllowed);
    Ok(m.base.supply)
}

// ── DEX pools and launchpads beyond pump.fun (docs/BUDGET_ORDERS.md, "Solana DEX pools") ──

pub const RAYDIUM_AMM: Pubkey = pubkey!("675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8");
pub const RAYDIUM_CPMM: Pubkey = pubkey!("CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C");
pub const RAYDIUM_CLMM: Pubkey = pubkey!("CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK");
pub const RAYDIUM_LAUNCHLAB: Pubkey = pubkey!("LanMV9sAd7wArD4vJFi2qDdfnVhFxYSUg6eADduJ3uj");
pub const ORCA_WHIRLPOOL: Pubkey = pubkey!("whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc");
pub const METEORA_DLMM: Pubkey = pubkey!("LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo");
pub const METEORA_DAMM_V2: Pubkey = pubkey!("cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG");
pub const METEORA_DBC: Pubkey = pubkey!("dbcij3LWUppWqq96dh6gJWwBifmcGfLSB5D4DuSMaqN");

/// A DEX or launchpad a budget may trade on with its checker's signature (dex_buy, dex_sell): its program, its
/// single-pool swap instructions (never a multi-hop route, never anything else: transit signs the call) and where each
/// takes the pool, and where its pool account records the pool's two coins and its two vaults. Every layout was read
/// from live pools on 3 December 2026 (docs/BUDGET_ORDERS.md).
pub struct DexVenue {
    pub program: Pubkey,
    /// (the instruction's id: Anchor's 8 bytes, or Raydium AMM v4's 1-byte tag; where the pool is in its accounts)
    pub swaps: &'static [(&'static [u8], usize)],
    /// The pool account's first bytes (its Anchor discriminator; none for Raydium AMM v4, whose pools are told by size).
    pub pool_disc: &'static [u8],
    /// The pool account's exact size, or 0 when only its discriminator tells it.
    pub pool_len: usize,
    pub mint_a: usize,
    /// None on Meteora DBC: its pools don't record the quote coin; the quote vault's own mint is checked instead.
    pub mint_b: Option<usize>,
    pub vault_a: usize,
    pub vault_b: usize,
    /// A launchpad's curve (LaunchLab, DBC): the coin is the base (a), wrapped SOL the quote (b), and the curve sets
    /// the price, so there's no minimum depth.
    pub curve: bool,
}

const POOL_STATE: &[u8] = &[247, 237, 227, 245, 215, 195, 222, 70]; // Raydium's "account:PoolState" (CPMM, CLMM, LaunchLab)
const SWAP: &[u8] = &[248, 198, 158, 145, 225, 117, 135, 200];
const SWAP_V2: &[u8] = &[43, 4, 237, 11, 26, 201, 30, 98];
const SWAP2: &[u8] = &[65, 75, 63, 76, 235, 91, 91, 136];

pub const DEX_VENUES: [DexVenue; 8] = [
    // Raydium AMM v4: swap_base_in (9), swap_base_out (11) and their v2 forms (16, 17); the pool (AmmInfo) second.
    DexVenue { program: RAYDIUM_AMM, swaps: &[(&[9], 1), (&[11], 1), (&[16], 1), (&[17], 1)], pool_disc: &[], pool_len: 752,
        mint_a: 400, mint_b: Some(432), vault_a: 336, vault_b: 368, curve: false },
    // Raydium CPMM: swap_base_input, swap_base_output; the pool fourth.
    DexVenue { program: RAYDIUM_CPMM, swaps: &[(&[143, 190, 90, 218, 196, 30, 51, 222], 3), (&[55, 217, 98, 86, 163, 74, 180, 173], 3)],
        pool_disc: POOL_STATE, pool_len: 0, mint_a: 168, mint_b: Some(200), vault_a: 72, vault_b: 104, curve: false },
    // Raydium CLMM: swap, swap_v2; the pool third.
    DexVenue { program: RAYDIUM_CLMM, swaps: &[(SWAP, 2), (SWAP_V2, 2)], pool_disc: POOL_STATE, pool_len: 0,
        mint_a: 73, mint_b: Some(105), vault_a: 137, vault_b: 169, curve: false },
    // Raydium LaunchLab (bonk.fun and the other launchpads on it): buy_exact_in, buy_exact_out, sell_exact_in,
    // sell_exact_out; the pool fifth.
    DexVenue { program: RAYDIUM_LAUNCHLAB, swaps: &[
            (&[250, 234, 13, 123, 213, 156, 19, 236], 4), (&[24, 211, 116, 40, 105, 3, 153, 56], 4),
            (&[149, 39, 222, 155, 211, 124, 152, 26], 4), (&[95, 200, 71, 34, 8, 9, 11, 166], 4)],
        pool_disc: POOL_STATE, pool_len: 0, mint_a: 205, mint_b: Some(237), vault_a: 269, vault_b: 301, curve: true },
    // Orca Whirlpools: swap (the pool third), swap_v2 (fifth). Not two_hop_swap.
    DexVenue { program: ORCA_WHIRLPOOL, swaps: &[(SWAP, 2), (SWAP_V2, 4)], pool_disc: &[63, 149, 209, 12, 225, 128, 99, 9], pool_len: 0,
        mint_a: 101, mint_b: Some(181), vault_a: 133, vault_b: 213, curve: false },
    // Meteora DLMM: swap, swap2, swap_exact_out(2), swap_with_price_impact(2); the pair first.
    DexVenue { program: METEORA_DLMM, swaps: &[
            (SWAP, 0), (SWAP2, 0), (&[250, 73, 101, 33, 38, 207, 75, 184], 0), (&[43, 215, 247, 132, 137, 60, 243, 81], 0),
            (&[56, 173, 230, 208, 173, 228, 156, 205], 0), (&[74, 98, 192, 214, 177, 51, 75, 51], 0)],
        pool_disc: &[33, 11, 49, 98, 181, 101, 177, 13], pool_len: 0, mint_a: 88, mint_b: Some(120), vault_a: 152, vault_b: 184, curve: false },
    // Meteora DAMM v2: swap, swap2; the pool second.
    DexVenue { program: METEORA_DAMM_V2, swaps: &[(SWAP, 1), (SWAP2, 1)], pool_disc: &[241, 154, 109, 4, 17, 177, 109, 188], pool_len: 0,
        mint_a: 168, mint_b: Some(200), vault_a: 232, vault_b: 264, curve: false },
    // Meteora Dynamic Bonding Curve: swap, swap2; the pool third. Its pool records the base coin and both vaults.
    DexVenue { program: METEORA_DBC, swaps: &[(SWAP, 2), (SWAP2, 2)], pool_disc: &[213, 224, 5, 209, 98, 69, 119, 92], pool_len: 0,
        mint_a: 136, mint_b: None, vault_a: 168, vault_b: 200, curve: true },
];

/// The DEX venue `program` is and, when `data` is one of its single-pool swaps, where that swap takes the pool.
pub fn dex_venue(program: &Pubkey, data: &[u8]) -> Option<(&'static DexVenue, usize)> {
    let v = DEX_VENUES.iter().find(|v| v.program == *program)?;
    let (_, at) = v.swaps.iter().find(|(id, _)| !id.is_empty() && data.starts_with(id))?;
    Some((v, *at))
}

/// Checks that `pool` is a pool of venue `v` between `coin` and wrapped SOL (on a launchpad: the coin as its base),
/// and returns how much wrapped SOL its vault holds (the pool's depth on the quote side). The vault must be one of the
/// swap's accounts, a token account of wrapped SOL; the venue itself checks that the vaults it's given are the pool's.
pub fn dex_pool(v: &DexVenue, pool: &AccountInfo, coin: &Pubkey, swap_accounts: &[AccountInfo]) -> Result<u64> {
    require_keys_eq!(*pool.owner, v.program, OrderError::PoolNotAllowed);
    let d = pool.try_borrow_data()?;
    let end = v.mint_a.max(v.mint_b.unwrap_or(0)).max(v.vault_a).max(v.vault_b) + 32;
    require!(d.len() >= end && d.starts_with(v.pool_disc) && (v.pool_len == 0 || d.len() == v.pool_len), OrderError::PoolNotAllowed);
    let at = |o: usize| Pubkey::new_from_array(d[o..o + 32].try_into().unwrap());
    let (a, b) = (at(v.mint_a), v.mint_b.map(at));
    require!(*coin != WSOL_MINT, OrderError::PoolNotAllowed);
    let wsol_vault = if a == *coin && b.is_none_or(|b| b == WSOL_MINT) {
        at(v.vault_b)
    } else if !v.curve && a == WSOL_MINT && b == Some(*coin) {
        at(v.vault_a)
    } else {
        return err!(OrderError::PoolNotAllowed);
    };
    let vault = swap_accounts.iter().find(|x| *x.key == wsol_vault).ok_or(OrderError::PoolNotAllowed)?;
    require!(*vault.owner == anchor_spl::token::ID || *vault.owner == anchor_spl::token_2022::ID, OrderError::PoolNotAllowed);
    let vd = vault.try_borrow_data()?;
    let acc = StateWithExtensions::<SplAccount>::unpack(&vd).map_err(|_| OrderError::PoolNotAllowed)?;
    require_keys_eq!(acc.base.mint, WSOL_MINT, OrderError::PoolNotAllowed);
    Ok(acc.base.amount)
}

/// Solana's Ed25519 signature-check program (a precompile).
pub const ED25519_PROGRAM: Pubkey = pubkey!("Ed25519SigVerify111111111111111111111111111");
/// The longest a checker's signature may be good for: 15 minutes.
pub const MAX_CHECK_TTL: i64 = 900;
/// What the checker signs starts with this, so a signature for anything else is never one.
pub const CHECK_DOMAIN: &[u8; 16] = b"RektBull check 1";
pub const CHECK_LEN: usize = 16 + 32 * 5 + 1 + 8 * 4;
/// A checker's signature, once used, leaves an account at [CHECK_SEED, the SHA-256 of what it signed] (CheckUsed), so
/// it can never be used again, whatever happens to the budget or position it named (Opus 5.5 audit, OS-2 and OS-3).
pub const CHECK_SEED: &[u8] = b"check";

/// What the budget's checker signs for one trade (Ed25519): this program, the budget (a buy) or the position (a sale),
/// the coin, the venue, the pool, the side, the amount, the least out, `seq` (the budget's total so far for a buy, the
/// position's coins for a sale: it changes with each trade, so a signature works once) and its deadline.
#[allow(clippy::too_many_arguments)]
pub fn check_message(target: &Pubkey, coin: &Pubkey, venue: &Pubkey, pool: &Pubkey, sell: bool, amount: u64, min_out: u64, seq: u64, deadline: i64) -> [u8; CHECK_LEN] {
    let mut m = [0u8; CHECK_LEN];
    let mut o = 0;
    let mut put = |b: &[u8]| {
        m[o..o + b.len()].copy_from_slice(b);
        o += b.len();
    };
    put(CHECK_DOMAIN);
    put(crate::ID.as_ref());
    put(target.as_ref());
    put(coin.as_ref());
    put(venue.as_ref());
    put(pool.as_ref());
    put(&[sell as u8]);
    put(&amount.to_le_bytes());
    put(&min_out.to_le_bytes());
    put(&seq.to_le_bytes());
    put(&deadline.to_le_bytes());
    m
}

/// The checker's signature on `msg`: the instruction just before this one must be Solana's Ed25519 program checking
/// exactly one signature, by `checker`, of exactly `msg`, everything inside that instruction itself (so its offsets
/// can't point at another instruction's data). Solana runs that check before any program does: a transaction whose
/// signature doesn't verify never runs. The deadline must not have passed and be at most MAX_CHECK_TTL away.
pub fn verify_check(instructions: &AccountInfo, checker: &Pubkey, msg: &[u8], deadline: i64, now: i64) -> Result<()> {
    use anchor_lang::solana_program::sysvar::instructions as ixs;
    require!(*checker != Pubkey::default(), OrderError::NotChecked);
    require!(now <= deadline && deadline <= now + MAX_CHECK_TTL, OrderError::NotChecked);
    require_keys_eq!(*instructions.key, ixs::ID, OrderError::NotChecked);
    let current = ixs::load_current_index_checked(instructions)?;
    require!(current > 0, OrderError::NotChecked);
    let ix = ixs::load_instruction_at_checked(current as usize - 1, instructions)?;
    require_keys_eq!(ix.program_id, ED25519_PROGRAM, OrderError::NotChecked);
    let d = &ix.data;
    require!(d.len() >= 16 && d[0] == 1, OrderError::NotChecked);
    let f = |i: usize| u16::from_le_bytes([d[2 + 2 * i], d[3 + 2 * i]]);
    let (sig_at, sig_ix, key_at, key_ix, msg_at, msg_len, msg_ix) = (f(0) as usize, f(1), f(2) as usize, f(3), f(4) as usize, f(5) as usize, f(6));
    require!(sig_ix == u16::MAX && key_ix == u16::MAX && msg_ix == u16::MAX, OrderError::NotChecked);
    require!(d.get(sig_at..sig_at + 64).is_some(), OrderError::NotChecked);
    require!(d.get(key_at..key_at + 32) == Some(checker.as_ref()), OrderError::NotChecked);
    require!(msg_len == msg.len() && d.get(msg_at..msg_at + msg_len) == Some(msg), OrderError::NotChecked);
    Ok(())
}

#[program]
pub mod rektbull_orders {
    use super::*;

    /// The owner places an order. Only they can, and only they can cancel it.
    pub fn place_order(ctx: Context<PlaceOrder>, nonce: u64, p: OrderParams) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        require!(p.amount_in > 0, OrderError::BadOrder);
        // An order with no minimum could be filled at any price (the EVM router's fuzzing found this).
        require!(p.min_amount_out > 0, OrderError::NoMinimum);
        require!(p.valid_until > now && p.valid_until > p.valid_after, OrderError::BadOrder);
        require!(p.input_mint != p.output_mint, OrderError::BadOrder);
        // Native SOL out is spelled as the wrapped SOL mint plus output_native.
        require!(!p.output_native || p.output_mint == WSOL_MINT, OrderError::BadOrder);
        require!(p.executor != Pubkey::default(), OrderError::BadOrder);

        let o = &mut ctx.accounts.order;
        o.owner = ctx.accounts.owner.key();
        o.executor = p.executor;
        o.input_mint = p.input_mint;
        o.output_mint = p.output_mint;
        o.output_native = p.output_native;
        o.amount_in = p.amount_in;
        o.min_amount_out = p.min_amount_out;
        o.filled_in = 0;
        o.valid_after = p.valid_after;
        o.valid_until = p.valid_until;
        o.nonce = nonce;
        o.bump = ctx.bumps.order;
        emit!(OrderPlaced { order: o.key(), owner: o.owner, input_mint: o.input_mint, output_mint: o.output_mint, amount_in: o.amount_in, min_amount_out: o.min_amount_out, valid_until: o.valid_until });
        Ok(())
    }

    /// The owner cancels an order; its rent comes back to them. (To stop every sell order at once, the
    /// owner can also revoke the delegate on the token account.)
    pub fn cancel_order(ctx: Context<CancelOrder>) -> Result<()> {
        emit!(OrderCancelled { order: ctx.accounts.order.key(), owner: ctx.accounts.owner.key() });
        Ok(())
    }

    /// The executor fills `amount_in` of the order through an allowed venue. `venue_data` is the venue's
    /// own instruction; its accounts are the remaining accounts, with `transit` as the trader.
    /// `unwrap_in`: the input is wrapped SOL, sent to the venue as native SOL (pump.fun's curve is bought
    /// with SOL); unused SOL goes back to the owner as native SOL. For an order paying out native SOL through an
    /// exchange that pays wrapped SOL (PumpSwap, Jupiter), `transit_out` is transit's wrapped-SOL account: it is
    /// unwrapped after the exchange call.
    pub fn fill<'info>(
        ctx: Context<'_, '_, 'info, 'info, Fill<'info>>,
        amount_in: u64,
        unwrap_in: bool,
        venue_data: Vec<u8>,
    ) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let order = &ctx.accounts.order;
        require!(now >= order.valid_after, OrderError::TooEarly);
        require!(now <= order.valid_until, OrderError::Expired);
        let left = order.amount_in - order.filled_in;
        require!(amount_in > 0 && amount_in <= left, OrderError::OverSize);
        require!(VENUES.contains(ctx.accounts.venue.key), OrderError::VenueNotAllowed);
        require!(is_swap(ctx.accounts.venue.key, &venue_data), OrderError::VenueNotAllowed);
        // The user's price for this part: ceil(min_amount_out * amount_in / amount_in_total).
        let minimum = mul_div_ceil(order.min_amount_out, amount_in, order.amount_in).ok_or(OrderError::Math)?;
        let terms = Terms { owner: order.owner, input_mint: order.input_mint, output_mint: order.output_mint, output_native: order.output_native, minimum, recipient: order.owner };
        let delegate_bump = [ctx.bumps.delegate];
        let delegate_seeds: &[&[u8]] = &[DELEGATE_SEED, &delegate_bump];
        let forbidden = [ctx.accounts.delegate.key()];
        let done = swap(&swap_of!(ctx.accounts, ctx.bumps, delegate_seeds, &forbidden), ctx.remaining_accounts, &terms, amount_in, unwrap_in, venue_data)?;

        let order = &mut ctx.accounts.order;
        order.filled_in += amount_in;
        emit!(Filled { order: order.key(), owner: order.owner, amount_in, fee: done.fee, delivered: done.delivered, minimum });
        if order.filled_in == order.amount_in {
            // Done: the order's rent goes back to the owner.
            order.close(ctx.accounts.owner.to_account_info())?;
        }
        Ok(())
    }

    /// The owner places a budget: RektBull's executor may buy coins with the owner's wrapped SOL on its own
    /// decision (automatic sniping and copy buys), within limits this program enforces on every buy: at most
    /// `per_trade_max` a buy, `period_max` and `max_buys` in any `period_secs`, `total_max` over the budget's life,
    /// never at a price implying a market cap above `max_mcap_lamports`, until `valid_until` (at most MAX_TERM away).
    /// Only buys, only on pump.fun's curve and PumpSwap, the coins only to the owner. Only the owner can place or
    /// cancel one; the owner also approves the delegate on their wrapped-SOL account, which caps it again.
    pub fn place_budget(ctx: Context<PlaceBudget>, nonce: u64, p: BudgetParams) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        require!(p.executor != Pubkey::default(), OrderError::BadOrder);
        require!(p.per_trade_max > 0 && p.per_trade_max <= p.period_max && p.period_max <= p.total_max, OrderError::BadOrder);
        require!(p.period_secs >= MIN_PERIOD && p.period_secs <= MAX_PERIOD, OrderError::BadOrder);
        require!(p.max_buys > 0 && (p.max_buys as usize) <= MAX_BUYS, OrderError::BadOrder);
        // A budget with no price ceiling could buy at any price.
        require!(p.max_mcap_lamports > 0, OrderError::NoMinimum);
        require!(p.valid_until > now && p.valid_until <= now + MAX_TERM, OrderError::BadOrder);
        require!(p.max_loss_bps <= 10_000, OrderError::BadOrder);
        // The checker is a second key: never the executor's (a stolen executor key alone must not pass the checks) nor
        // the owner's (the owner never signs a trade: second AI audit, L-1).
        require!(p.checker == Pubkey::default() || (p.checker != p.executor && p.checker != ctx.accounts.owner.key()), OrderError::BadOrder);

        let b = &mut ctx.accounts.budget;
        b.owner = ctx.accounts.owner.key();
        b.executor = p.executor;
        b.per_trade_max = p.per_trade_max;
        b.period_max = p.period_max;
        b.period_secs = p.period_secs;
        b.max_buys = p.max_buys;
        b.total_max = p.total_max;
        b.total_used = 0;
        b.max_mcap_lamports = p.max_mcap_lamports;
        b.valid_until = p.valid_until;
        b.max_loss_bps = p.max_loss_bps;
        b.recent = [BuyMark::default(); MAX_BUYS];
        b.nonce = nonce;
        b.bump = ctx.bumps.budget;
        b.checker = p.checker;
        b.min_liquidity = p.min_liquidity;
        emit!(BudgetPlaced {
            budget: b.key(), owner: b.owner, executor: b.executor, per_trade_max: b.per_trade_max, period_max: b.period_max,
            period_secs: b.period_secs, max_buys: b.max_buys, total_max: b.total_max, max_mcap_lamports: b.max_mcap_lamports, valid_until: b.valid_until,
            max_loss_bps: b.max_loss_bps, checker: b.checker, min_liquidity: b.min_liquidity,
        });
        Ok(())
    }

    /// The owner cancels a budget, at any time; its rent comes back to them. Nothing can stop it. (Revoking the
    /// delegate on the wrapped-SOL account stops every budget at once.) Its open positions stay under their exit
    /// rule, and the owner can withdraw them at any time.
    pub fn cancel_budget(ctx: Context<CancelBudget>) -> Result<()> {
        emit!(BudgetCancelled { budget: ctx.accounts.budget.key(), owner: ctx.accounts.owner.key() });
        Ok(())
    }

    /// The budget's executor buys a coin with `amount_in` of the owner's wrapped SOL (the fee included): only a
    /// buy, on pump.fun's curve (`unwrap_in`: sent as native SOL) or PumpSwap (wrapped SOL), the coin to the owner's
    /// hold (an account for it that only the owner can withdraw from, and a budget sell only by its exit rule), at
    /// least `min_out` of it, within every limit of the budget. The coin's mint must have no mint or freeze authority
    /// and only metadata extensions. The price paid (what left the owner, the fee included) must imply a market cap
    /// (price times the coin's supply) of at most the budget's `max_mcap_lamports`. What was paid and delivered is
    /// added to the coin's position, which the exit rule is measured against.
    pub fn budget_buy<'info>(
        ctx: Context<'_, '_, 'info, 'info, BudgetBuy<'info>>,
        amount_in: u64,
        min_out: u64,
        unwrap_in: bool,
        venue_data: Vec<u8>,
    ) -> Result<()> {
        let a = &ctx.accounts;
        require!(BUDGET_VENUES.contains(a.venue.key), OrderError::VenueNotAllowed);
        require!(is_buy(a.venue.key, &venue_data), OrderError::VenueNotAllowed);
        buy(ctx.accounts, &ctx.bumps, ctx.remaining_accounts, amount_in, min_out, unwrap_in, venue_data)
    }

    /// A budget's buy on a DEX pool or launchpad beyond pump.fun (DEX_VENUES: Raydium AMM v4, CPMM, CLMM and
    /// LaunchLab, Orca Whirlpools, Meteora DLMM, DAMM v2 and DBC), with everything `budget_buy` checks and also: only
    /// one of the venue's single-pool swaps, in a pool of the venue's own between the coin and wrapped SOL (on a
    /// launchpad, the coin's own curve), with at least the budget's `min_liquidity` of wrapped SOL in it (a DEX pool),
    /// and only with the budget's checker's Ed25519 signature of this exact trade (check_message) in the instruction
    /// just before, good until `deadline` (at most MAX_CHECK_TTL away). Anyone can open a pool at any price on a DEX: the
    /// checker's key (RektBull's checks service, never the executor's) vouches for the pool.
    pub fn dex_buy<'info>(
        ctx: Context<'_, '_, 'info, 'info, DexBuy<'info>>,
        amount_in: u64,
        min_out: u64,
        deadline: i64,
        venue_data: Vec<u8>,
        check: [u8; 32],
    ) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let a = &ctx.accounts.buy;
        let b = &a.budget;
        let (v, at) = dex_venue(a.venue.key, &venue_data).ok_or(OrderError::VenueNotAllowed)?;
        let pool = ctx.remaining_accounts.get(at).ok_or(OrderError::PoolNotAllowed)?;
        let coin = a.output_mint.key();
        let depth = dex_pool(v, pool, &coin, ctx.remaining_accounts)?;
        require!(v.curve || depth >= b.min_liquidity, OrderError::ThinPool);
        let msg = check_message(&b.key(), &coin, a.venue.key, pool.key, false, amount_in, min_out, b.total_used, deadline);
        verify_check(&ctx.accounts.instructions, &b.checker, &msg, deadline, now)?;
        // Once only: the account at this message's hash is made here, so a second use finds it made and fails.
        require!(check == hash(&msg).to_bytes(), OrderError::NotChecked);
        let payer = a.executor.key();
        let used = &mut ctx.accounts.used;
        used.payer = payer;
        used.deadline = deadline;
        buy(&mut ctx.accounts.buy, &ctx.bumps.buy, ctx.remaining_accounts, amount_in, min_out, false, venue_data)
    }

    /// The position's executor sells `amount` of a budget's coins from the owner's hold: only a sale, on pump.fun's
    /// curve or PumpSwap, for native SOL to the owner only (at least `min_out`), and never for less than what those
    /// coins cost, less the budget's `max_loss_bps` (the exit rule). When to sell (the take-profit, the stop-loss, a
    /// time limit) is the trade service's decision; the floor is the program's. The budget may be cancelled or
    /// expired: its positions still sell by their rule, until the owner withdraws them.
    pub fn budget_sell<'info>(
        ctx: Context<'_, '_, 'info, 'info, BudgetSell<'info>>,
        amount: u64,
        min_out: u64,
        venue_data: Vec<u8>,
    ) -> Result<()> {
        let a = &ctx.accounts;
        require!(BUDGET_VENUES.contains(a.venue.key), OrderError::VenueNotAllowed);
        require!(is_sell(a.venue.key, &venue_data), OrderError::VenueNotAllowed);
        // On PumpSwap, only the coin's canonical pool, as for buys: never a pool anyone opened, where a stolen executor
        // key alone could sell a position (one bought on a DEX venue too) at its floor and keep the rest (Opus 5.5
        // audit, OS-1). A coin pump.fun didn't make has no canonical pool and no curve, so its sales need dex_sell and
        // the checker. PumpSwap's swaps take the pool first.
        if *a.venue.key == PUMP_AMM {
            let pool = ctx.remaining_accounts.first().ok_or(OrderError::VenueNotAllowed)?;
            require_keys_eq!(*pool.key, canonical_pool(&a.position.mint), OrderError::VenueNotAllowed);
        }
        sell(ctx.accounts, &ctx.bumps, ctx.remaining_accounts, amount, min_out, venue_data)
    }

    /// A position's sale on a DEX pool or launchpad beyond pump.fun, with everything `budget_sell` checks (the floor
    /// included) and also: only one of the venue's single-pool swaps, in a pool of the venue's own between the coin and
    /// wrapped SOL, and only with the checker's signature of this exact sale, the checker the position was bought under
    /// (so its sales still work after the budget is cancelled). The SOL reaches the owner as native SOL.
    pub fn dex_sell<'info>(
        ctx: Context<'_, '_, 'info, 'info, DexSell<'info>>,
        amount: u64,
        min_out: u64,
        deadline: i64,
        venue_data: Vec<u8>,
        check: [u8; 32],
    ) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let a = &ctx.accounts.sell;
        let p = &a.position;
        let (v, at) = dex_venue(a.venue.key, &venue_data).ok_or(OrderError::VenueNotAllowed)?;
        let pool = ctx.remaining_accounts.get(at).ok_or(OrderError::PoolNotAllowed)?;
        dex_pool(v, pool, &p.mint, ctx.remaining_accounts)?;
        let msg = check_message(&p.key(), &p.mint, a.venue.key, pool.key, true, amount, min_out, p.amount, deadline);
        verify_check(&ctx.accounts.instructions, &p.checker, &msg, deadline, now)?;
        // Once only (see dex_buy): a later buy that brings the position back to the same coins, or a position closed
        // and opened again, can't make this sale's signature good a second time (OS-2).
        require!(check == hash(&msg).to_bytes(), OrderError::NotChecked);
        let payer = a.executor.key();
        let used = &mut ctx.accounts.used;
        used.payer = payer;
        used.deadline = deadline;
        sell(&mut ctx.accounts.sell, &ctx.bumps.sell, ctx.remaining_accounts, amount, min_out, venue_data)
    }

    /// Closes a used checker signature's account once its deadline has passed (it could no longer be used anyway), its
    /// rent back to the executor who paid it. Anyone may call it.
    pub fn close_check(ctx: Context<CloseCheck>) -> Result<()> {
        require!(Clock::get()?.unix_timestamp > ctx.accounts.used.deadline, OrderError::CheckLive);
        Ok(())
    }

    /// The owner withdraws a coin from their hold to their own account for it: everything in the hold account given.
    /// Only the owner can, at any time, and nothing can stop it (not a budget, not an executor, not a pause). The
    /// coin's position address is always passed: when a position is open there, it closes too (its rent and the hold
    /// account's back to the executor who paid them, or to the owner when the payer's address is a program: second Opus
    /// audit, SO2-5); when none is (coins someone sent to the hold), the coins come out all the same. It moves the hold
    /// account it's given (the coin's own, as the app passes; a second call moves any other).
    pub fn withdraw_position(ctx: Context<WithdrawPosition>) -> Result<()> {
        let a = &ctx.accounts;
        let owner_key = a.owner.key();
        let hold_bump = [ctx.bumps.hold];
        let hold_seeds: &[&[u8]] = &[HOLD_SEED, owner_key.as_ref(), &hold_bump];
        let amount = a.hold_account.amount;
        if amount > 0 {
            token_interface::transfer_checked(
                CpiContext::new_with_signer(
                    a.token_program.to_account_info(),
                    TransferChecked { from: a.hold_account.to_account_info(), mint: a.mint.to_account_info(), to: a.owner_account.to_account_info(), authority: a.hold.to_account_info() },
                    &[hold_seeds],
                ),
                amount,
                a.mint.decimals,
            )?;
        }
        emit!(PositionWithdrawn { owner: owner_key, mint: a.mint.key(), amount });
        let info = a.position.to_account_info();
        if info.owner == &crate::ID && info.data_len() > 0 {
            // The position, its discriminator checked (Anchor's own deserialization), and closed with Anchor's own close.
            let p = Position::try_deserialize(&mut &info.try_borrow_data()?[..])?;
            require_keys_eq!(p.owner, owner_key, OrderError::NotOwner);
            require_keys_eq!(p.mint, a.mint.key(), OrderError::BadFill);
            let payer = a.payer.as_ref().ok_or(OrderError::BadFill)?;
            require_keys_eq!(payer.key(), p.payer, OrderError::BadFill);
            let mut held = a.hold_account.clone();
            held.reload()?;
            // The hold account's rent goes into the position, then both to the payer in one direct credit: a credit
            // through a token program CPI to an executable account isn't seen by this program afterwards, which would
            // fail the withdrawal (SO2-5). A program at the payer's address gets nothing: the owner does.
            close_if_empty(&held, &a.token_program, &info, &a.hold, hold_seeds)?;
            let to = if payer.executable { a.owner.to_account_info() } else { payer.to_account_info() };
            close_program_account(&info, &to)?;
        }
        Ok(())
    }

    /// The owner closes one of their transit's volume accounts on pump.fun or PumpSwap (created, at the owner's
    /// cost, in their first order transaction) and gets its rent back (re-review, N-1). Only the owner can, and
    /// only that one instruction can be sent: its accounts are the remaining accounts, with transit as the user.
    pub fn close_volume_account<'info>(ctx: Context<'_, '_, 'info, 'info, CloseVolume<'info>>, venue_data: Vec<u8>) -> Result<()> {
        let a = &ctx.accounts;
        require!(*a.venue.key == PUMP_FUN || *a.venue.key == PUMP_AMM, OrderError::VenueNotAllowed);
        require!(a.venue.executable, OrderError::VenueNotAllowed);
        require!(venue_data.len() == 8 && venue_data[..] == CLOSE_VOLUME_ACCOUNT[..], OrderError::VenueNotAllowed);
        let owner_key = a.owner.key();
        let transit_seeds: &[&[u8]] = &[TRANSIT_SEED, owner_key.as_ref(), &[ctx.bumps.transit]];
        let metas: Vec<AccountMeta> = ctx
            .remaining_accounts
            .iter()
            .map(|acc| AccountMeta { pubkey: *acc.key, is_signer: *acc.key == a.transit.key(), is_writable: acc.is_writable })
            .collect();
        let mut infos: Vec<AccountInfo<'info>> = ctx.remaining_accounts.to_vec();
        infos.push(a.transit.to_account_info());
        infos.push(a.venue.to_account_info());
        invoke_signed(&Instruction { program_id: a.venue.key(), accounts: metas, data: venue_data }, &infos, &[transit_seeds])?;
        // The rent came back to transit, which holds nothing between transactions: all of it goes to the owner.
        send_lamports(&a.transit, &a.owner.to_account_info(), &a.system_program, a.transit.lamports(), transit_seeds)?;
        Ok(())
    }
}

/// A budget's buy, once its venue is checked (budget_buy, dex_buy): see budget_buy.
fn buy<'info>(
    a: &mut BudgetBuy<'info>,
    bumps: &BudgetBuyBumps,
    remaining: &'info [AccountInfo<'info>],
    amount_in: u64,
    min_out: u64,
    unwrap_in: bool,
    venue_data: Vec<u8>,
) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let b = &a.budget;
    require!(now <= b.valid_until, OrderError::Expired);
    require!(amount_in > 0 && amount_in <= b.per_trade_max, OrderError::OverTrade);
    require!(min_out > 0, OrderError::NoMinimum);
    let total = b.total_used.checked_add(amount_in).ok_or(OrderError::Math)?;
    require!(total <= b.total_max, OrderError::OverTotal);
    let slot = window_slot(&b.recent, now, b.period_secs, b.max_buys, b.period_max, amount_in).map_err(Error::from)?;
    let output_mint = a.output_mint.key();
    // Never a base asset (wrapped SOL, USDC, USDT): a budget buys coins, and a base asset's sale would be charged on
    // the wrong side.
    require!(!is_base(&output_mint), OrderError::BadFill);
    let supply = mint_allowed(&a.output_mint.to_account_info())?;
    // On PumpSwap, only the coin's canonical pool: the one pump.fun's migration made for a pump.fun coin, never a
    // pool anyone opened for a coin of their own (third AI audit, I-1). PumpSwap's swaps take the pool first.
    // (pump.fun's curve trades only pump.fun's own coins; dex_buy never reaches here with PumpSwap, which isn't one
    // of DEX_VENUES.)
    if *a.venue.key == PUMP_AMM {
        let pool = remaining.first().ok_or(OrderError::VenueNotAllowed)?;
        require_keys_eq!(*pool.key, canonical_pool(&output_mint), OrderError::VenueNotAllowed);
    }
    // One position per coin: a coin held under another of the owner's budgets isn't bought by this one (its exit
    // rule and its cost would mix).
    let fresh = a.position.owner == Pubkey::default();
    require!(fresh || a.position.budget == b.key(), OrderError::PositionElsewhere);

    let terms = Terms { owner: b.owner, input_mint: WSOL_MINT, output_mint, output_native: false, minimum: min_out, recipient: a.hold.key() };
    let delegate_bump = [bumps.delegate];
    let delegate_seeds: &[&[u8]] = &[DELEGATE_SEED, &delegate_bump];
    let forbidden = [a.delegate.key(), a.hold.key()];
    let sw = Swap {
        executor: a.executor.to_account_info(),
        owner: &a.owner,
        source_authority: a.delegate.to_account_info(),
        source_seeds: delegate_seeds,
        forbidden: &forbidden,
        transit: &a.transit,
        source: &a.source,
        input_mint: &a.input_mint,
        transit_in: &a.transit_in,
        input_token_program: &a.input_token_program,
        output_mint: Some(&*a.output_mint),
        transit_out: Some(&*a.transit_out),
        owner_out: Some(&*a.hold_out),
        output_token_program: Some(&a.output_token_program),
        fee_wallet: &a.fee_wallet,
        fee_in: a.fee_in.as_deref(),
        fee_out: None,
        venue: &a.venue,
        system_program: &a.system_program,
        transit_bump: bumps.transit,
    };
    let done = swap(&sw, remaining, &terms, amount_in, unwrap_in, venue_data)?;
    // The price ceiling, on what was actually paid and delivered: paid / delivered * supply <= max_mcap_lamports.
    // The supply was read before the swap: the mint has no mint authority, so it can only have shrunk since,
    // which would only make this stricter.
    let cap = (b.max_mcap_lamports as u128).checked_mul(done.delivered as u128).ok_or(OrderError::Math)?;
    require!((done.paid as u128) * (supply as u128) <= cap, OrderError::AboveMcap);
    let (budget_key, owner, executor, checker, max_loss_bps) = (b.key(), b.owner, b.executor, b.checker, b.max_loss_bps);
    let payer = a.executor.key();

    let b = &mut a.budget;
    b.total_used = total;
    b.recent[slot] = BuyMark { at: now, amount: amount_in };
    let p = &mut a.position;
    if fresh {
        p.owner = owner;
        p.budget = budget_key;
        p.payer = payer;
        p.mint = output_mint;
        p.opened_at = now;
        p.bump = bumps.position;
    }
    p.executor = executor;
    p.checker = checker;
    p.max_loss_bps = max_loss_bps;
    p.cost = p.cost.checked_add(done.paid).ok_or(OrderError::Math)?;
    p.amount = p.amount.checked_add(done.delivered).ok_or(OrderError::Math)?;
    emit!(BudgetBought { budget: budget_key, owner, mint: output_mint, position: p.key(), amount_in, paid: done.paid, fee: done.fee, delivered: done.delivered, supply });
    Ok(())
}

/// A position's sale, once its venue is checked (budget_sell, dex_sell): see budget_sell.
fn sell<'info>(
    a: &mut BudgetSell<'info>,
    bumps: &BudgetSellBumps,
    remaining: &'info [AccountInfo<'info>],
    amount: u64,
    min_out: u64,
    venue_data: Vec<u8>,
) -> Result<()> {
    let p = &a.position;
    require!(amount > 0 && amount <= p.amount, OrderError::OverPosition);
    require!(min_out > 0, OrderError::NoMinimum);
    let owner_key = a.owner.key();
    let hold_bump = [bumps.hold];
    let hold_seeds: &[&[u8]] = &[HOLD_SEED, owner_key.as_ref(), &hold_bump];
    let forbidden = [a.hold.key()];
    let held_before = a.hold_in.amount;
    let terms = Terms { owner: p.owner, input_mint: p.mint, output_mint: WSOL_MINT, output_native: true, minimum: min_out, recipient: p.owner };
    let sw = Swap {
        executor: a.executor.to_account_info(),
        owner: &a.owner,
        source_authority: a.hold.to_account_info(),
        source_seeds: hold_seeds,
        forbidden: &forbidden,
        transit: &a.transit,
        source: &a.hold_in,
        input_mint: &a.mint,
        transit_in: &a.transit_in,
        input_token_program: &a.token_program,
        output_mint: None,
        transit_out: a.transit_wsol.as_deref(),
        owner_out: None,
        output_token_program: a.wsol_token_program.as_ref(),
        fee_wallet: &a.fee_wallet,
        fee_in: None,
        fee_out: None,
        venue: &a.venue,
        system_program: &a.system_program,
        transit_bump: bumps.transit,
    };
    let done = swap(&sw, remaining, &terms, amount, false, venue_data)?;
    // What was sold: what left the hold, plus what transit's account held before the swap, which came "back" to the
    // hold with the unused coins. Coins parked there by anyone can't make a sale look like it sold nothing and block
    // it (third AI audit re-review, N-1); they end up in the owner's hold, outside the position.
    let mut hold_in = a.hold_in.clone();
    hold_in.reload()?;
    // (Added before taken away: more coins parked there than the sale's amount must not fail it, Opus 5.5 audit OS-5.)
    let sold = held_before
        .checked_add(done.in_entry)
        .ok_or(OrderError::Math)?
        .checked_sub(hold_in.amount)
        .ok_or(OrderError::Math)?;
    require!(sold > 0 && sold <= amount, OrderError::BadFill);
    // The exit rule: the SOL that reached the owner (after the fee) is at least what those coins cost, less
    // max_loss_bps. The cost is the position's, pro rata.
    let cost_share = u64::try_from((p.cost as u128) * (sold as u128) / (p.amount as u128)).map_err(|_| OrderError::Math)?;
    let floor = mul_div_ceil(cost_share, 10_000 - p.max_loss_bps as u64, 10_000).ok_or(OrderError::Math)?;
    require!(done.delivered >= floor, OrderError::BelowFloor);
    let left = p.amount - sold;
    emit!(BudgetSold { position: p.key(), owner: p.owner, mint: p.mint, sold, delivered: done.delivered, fee: done.fee, cost: cost_share, floor });
    if left == 0 {
        // Sold out: the hold's account for the coin (when empty) and the position are closed, their rent back to
        // the executor who paid it, through the position in one direct credit (or to the owner, when the payer's
        // address is a program), as withdraw_position does (SO2-5).
        close_if_empty(&hold_in, &a.token_program, &a.position.to_account_info(), &a.hold, hold_seeds)?;
        let to = if a.payer.executable { a.owner.to_account_info() } else { a.payer.to_account_info() };
        a.position.close(to)?;
    } else {
        let p = &mut a.position;
        p.amount = left;
        p.cost -= cost_share;
    }
    Ok(())
}

/// Closes an empty token account (transit's, or the hold's), sending its rent to `to`, when the token program allows
/// it: a Token-2022 account holding withheld transfer fees can't be closed, and neither can one whose close authority
/// is someone else (third AI audit, F-1: a hacked executor could otherwise make the owner's withdrawal fail), so
/// such an account is left open rather than failing the fill, the sale or the withdrawal.
fn close_if_empty<'info>(
    acc: &InterfaceAccount<'info, TokenAccount>,
    token_program: &Interface<'info, TokenInterface>,
    to: &AccountInfo<'info>,
    transit: &UncheckedAccount<'info>,
    seeds: &[&[u8]],
) -> Result<()> {
    let info = acc.to_account_info();
    let closable = {
        let data = info.try_borrow_data()?;
        match StateWithExtensions::<SplAccount>::unpack(&data) {
            Ok(s) => {
                s.base.amount == 0
                    && s.base.close_authority.is_none()
                    && info.key != to.key
                    && s.get_extension::<TransferFeeAmount>().map(|t| u64::from(t.withheld_amount) == 0).unwrap_or(true)
            }
            Err(_) => false,
        }
    };
    if closable {
        token_interface::close_account(CpiContext::new_with_signer(
            token_program.to_account_info(),
            CloseAccount { account: info, destination: to.clone(), authority: transit.to_account_info() },
            &[seeds],
        ))?;
    }
    Ok(())
}

/// Closes an account this program owns, its rent to `to`: the same as Anchor's own close (`close = …`), for an
/// account read by hand (the position in withdraw_position, which may not exist).
fn close_program_account<'info>(info: &AccountInfo<'info>, to: &AccountInfo<'info>) -> Result<()> {
    let total = to.lamports().checked_add(info.lamports()).ok_or(OrderError::Math)?;
    **to.try_borrow_mut_lamports()? = total;
    **info.try_borrow_mut_lamports()? = 0;
    info.assign(&anchor_lang::system_program::ID);
    info.resize(0)?;
    Ok(())
}

fn send_lamports<'info>(
    from: &UncheckedAccount<'info>,
    to: &AccountInfo<'info>,
    system_program: &Program<'info, System>,
    lamports: u64,
    seeds: &[&[u8]],
) -> Result<()> {
    if lamports == 0 {
        return Ok(());
    }
    invoke_signed(
        &system_instruction::transfer(from.key, to.key, lamports),
        &[from.to_account_info(), to.clone(), system_program.to_account_info()],
        &[seeds],
    )?;
    Ok(())
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct OrderParams {
    pub executor: Pubkey,
    pub input_mint: Pubkey,
    pub output_mint: Pubkey,
    pub output_native: bool,
    pub amount_in: u64,
    pub min_amount_out: u64,
    pub valid_after: i64,
    pub valid_until: i64,
}

#[account]
#[derive(InitSpace)]
pub struct Order {
    /// Whose order: the input comes only from them, the output goes only to them.
    pub owner: Pubkey,
    /// The only key that may fill it: RektBull's trade key.
    pub executor: Pubkey,
    pub input_mint: Pubkey,
    pub output_mint: Pubkey,
    /// The output is delivered as native SOL (output_mint is then wrapped SOL).
    pub output_native: bool,
    /// The most that may be sold over all fills.
    pub amount_in: u64,
    /// The least selling all of amount_in must bring the owner, after the fee: a limit price.
    pub min_amount_out: u64,
    pub filled_in: u64,
    pub valid_after: i64,
    pub valid_until: i64,
    pub nonce: u64,
    pub bump: u8,
}

#[derive(Accounts)]
#[instruction(nonce: u64)]
pub struct PlaceOrder<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(init, payer = owner, space = 8 + Order::INIT_SPACE, seeds = [ORDER_SEED, owner.key().as_ref(), &nonce.to_le_bytes()], bump)]
    pub order: Account<'info, Order>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct CancelOrder<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(mut, has_one = owner @ OrderError::NotOwner, close = owner)]
    pub order: Account<'info, Order>,
}

#[derive(Accounts)]
pub struct Fill<'info> {
    #[account(mut)]
    pub executor: Signer<'info>,
    #[account(mut, has_one = owner @ OrderError::BadFill, has_one = executor @ OrderError::NotExecutor)]
    pub order: Account<'info, Order>,
    /// CHECK: the order's owner (has_one above). Receives native output, unused SOL and the order's rent.
    #[account(mut)]
    pub owner: UncheckedAccount<'info>,
    /// CHECK: this program's delegate address; holds nothing, signs only step 1.
    #[account(seeds = [DELEGATE_SEED], bump)]
    pub delegate: UncheckedAccount<'info>,
    /// CHECK: this program's transit address, a system account that holds a fill's funds during the fill only.
    #[account(mut, seeds = [TRANSIT_SEED, owner.key().as_ref()], bump)]
    pub transit: UncheckedAccount<'info>,
    /// The owner's token account the input comes from.
    #[account(mut, token::mint = input_mint, token::authority = owner, token::token_program = input_token_program)]
    pub source: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(address = order.input_mint @ OrderError::BadFill, mint::token_program = input_token_program)]
    pub input_mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(mut, token::mint = input_mint, token::authority = transit, token::token_program = input_token_program)]
    pub transit_in: Box<InterfaceAccount<'info, TokenAccount>>,
    pub input_token_program: Interface<'info, TokenInterface>,
    /// Token output only: its mint, transit's account for it, the owner's account for it, its token program.
    pub output_mint: Option<Box<InterfaceAccount<'info, Mint>>>,
    #[account(mut)]
    pub transit_out: Option<Box<InterfaceAccount<'info, TokenAccount>>>,
    #[account(mut)]
    pub owner_out: Option<Box<InterfaceAccount<'info, TokenAccount>>>,
    pub output_token_program: Option<Interface<'info, TokenInterface>>,
    /// The fee wallet; and its token account when the fee is in a token.
    /// CHECK: the fixed fee wallet.
    #[account(mut, address = FEE_WALLET @ OrderError::BadFill)]
    pub fee_wallet: UncheckedAccount<'info>,
    #[account(mut)]
    pub fee_in: Option<Box<InterfaceAccount<'info, TokenAccount>>>,
    #[account(mut)]
    pub fee_out: Option<Box<InterfaceAccount<'info, TokenAccount>>>,
    /// CHECK: one of VENUES, checked in the handler.
    pub venue: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct CloseVolume<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    /// CHECK: the owner's transit address (a system account, empty between transactions).
    #[account(mut, seeds = [TRANSIT_SEED, owner.key().as_ref()], bump)]
    pub transit: UncheckedAccount<'info>,
    /// CHECK: pump.fun or PumpSwap, checked in the handler.
    pub venue: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct BudgetParams {
    /// The only key that may buy with it: RektBull's trade key.
    pub executor: Pubkey,
    /// The most one buy may take from the owner (wrapped SOL, lamports, the fee included).
    pub per_trade_max: u64,
    /// The most all buys may take in any `period_secs`.
    pub period_max: u64,
    pub period_secs: i64,
    /// The most buys in any `period_secs` (at most MAX_BUYS).
    pub max_buys: u8,
    /// The most all buys may take over the budget's life.
    pub total_max: u64,
    /// The highest market cap, in lamports, a buy's price may imply (price paid per unit times the coin's supply).
    pub max_mcap_lamports: u64,
    pub valid_until: i64,
    /// The exit rule: a sale of a position must bring the owner at least what those coins cost, less this (basis
    /// points, 0 to 10,000: 0 sells only at a profit or even, 10,000 at any price).
    pub max_loss_bps: u16,
    /// The key whose signature every trade beyond pump.fun needs (dex_buy, dex_sell): RektBull's checks key, never the
    /// executor or the owner. The default address turns those venues off for this budget.
    pub checker: Pubkey,
    /// The least wrapped SOL a DEX pool must hold for a buy in it (not a launchpad's curve).
    pub min_liquidity: u64,
}

/// One buy a budget remembers, for its rolling period.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Default, InitSpace)]
pub struct BuyMark {
    pub at: i64,
    pub amount: u64,
}

#[account]
#[derive(InitSpace)]
pub struct Budget {
    /// Whose budget: the wrapped SOL comes only from them, the coins go only to them.
    pub owner: Pubkey,
    /// The only key that may buy with it: RektBull's trade key.
    pub executor: Pubkey,
    pub per_trade_max: u64,
    pub period_max: u64,
    pub period_secs: i64,
    pub max_buys: u8,
    pub total_max: u64,
    pub total_used: u64,
    pub max_mcap_lamports: u64,
    pub valid_until: i64,
    pub max_loss_bps: u16,
    /// The latest buys (time and amount), for the rolling period.
    pub recent: [BuyMark; MAX_BUYS],
    pub nonce: u64,
    pub bump: u8,
    /// See BudgetParams.
    pub checker: Pubkey,
    pub min_liquidity: u64,
}

#[derive(Accounts)]
#[instruction(nonce: u64)]
pub struct PlaceBudget<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(init, payer = owner, space = 8 + Budget::INIT_SPACE, seeds = [BUDGET_SEED, owner.key().as_ref(), &nonce.to_le_bytes()], bump)]
    pub budget: Box<Account<'info, Budget>>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct CancelBudget<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(mut, has_one = owner @ OrderError::NotOwner, close = owner)]
    pub budget: Box<Account<'info, Budget>>,
}

/// A checker's signature that was used (dex_buy, dex_sell): who paid for this record, and the signature's deadline,
/// after which close_check returns the rent.
#[account]
#[derive(InitSpace)]
pub struct CheckUsed {
    pub payer: Pubkey,
    pub deadline: i64,
}

/// What a budget bought of one coin: the coins (in the owner's hold) and what they cost.
#[account]
#[derive(InitSpace)]
pub struct Position {
    pub owner: Pubkey,
    /// The budget that bought it: only it adds to the position.
    pub budget: Pubkey,
    /// The only key that may sell it (by the exit rule): the budget's executor.
    pub executor: Pubkey,
    /// Who paid the position's rent and the hold account's (the executor at the first buy): it goes back to them.
    pub payer: Pubkey,
    pub mint: Pubkey,
    /// The exit rule, from the budget.
    pub max_loss_bps: u16,
    /// What the coins still held cost (lamports, the fee included).
    pub cost: u64,
    /// The coins held.
    pub amount: u64,
    pub opened_at: i64,
    pub bump: u8,
    /// The checker whose signature its sales beyond pump.fun need: the budget's, at its latest buy.
    pub checker: Pubkey,
}

/// A budget's buy: the input from the owner's wrapped SOL through the delegate, the coins to the owner's hold.
#[derive(Accounts)]
pub struct BudgetBuy<'info> {
    #[account(mut)]
    pub executor: Signer<'info>,
    #[account(mut, has_one = owner @ OrderError::BadFill, has_one = executor @ OrderError::NotExecutor)]
    pub budget: Box<Account<'info, Budget>>,
    /// CHECK: the budget's owner (has_one above). Receives unused SOL.
    #[account(mut)]
    pub owner: UncheckedAccount<'info>,
    /// CHECK: this program's delegate address; holds nothing, signs only the input's move to transit.
    #[account(seeds = [DELEGATE_SEED], bump)]
    pub delegate: UncheckedAccount<'info>,
    /// CHECK: this program's transit address, a system account that holds a buy's funds during the buy only.
    #[account(mut, seeds = [TRANSIT_SEED, owner.key().as_ref()], bump)]
    pub transit: UncheckedAccount<'info>,
    /// CHECK: the owner's hold address (signs nothing in a buy; never passed to the exchange).
    #[account(seeds = [HOLD_SEED, owner.key().as_ref()], bump)]
    pub hold: UncheckedAccount<'info>,
    /// The owner's wrapped-SOL account the input comes from.
    #[account(mut, token::mint = input_mint, token::authority = owner, token::token_program = input_token_program)]
    pub source: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(address = WSOL_MINT @ OrderError::BadFill, mint::token_program = input_token_program)]
    pub input_mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(mut, token::mint = input_mint, token::authority = transit, token::token_program = input_token_program)]
    pub transit_in: Box<InterfaceAccount<'info, TokenAccount>>,
    pub input_token_program: Interface<'info, TokenInterface>,
    /// The coin.
    #[account(mint::token_program = output_token_program)]
    pub output_mint: Box<InterfaceAccount<'info, Mint>>,
    /// Transit's account for the coin (the exchange pays into it).
    #[account(mut, token::mint = output_mint, token::authority = transit, token::token_program = output_token_program)]
    pub transit_out: Box<InterfaceAccount<'info, TokenAccount>>,
    /// The hold's associated token account for the coin: where the coins are kept, and the only account they may go to
    /// (third AI audit, F-1: never one the executor made and kept the close authority of).
    #[account(mut, associated_token::mint = output_mint, associated_token::authority = hold, associated_token::token_program = output_token_program)]
    pub hold_out: Box<InterfaceAccount<'info, TokenAccount>>,
    pub output_token_program: Interface<'info, TokenInterface>,
    /// The coin's position: opened by the first buy (its rent paid by the executor, back to them when it closes).
    #[account(init_if_needed, payer = executor, space = 8 + Position::INIT_SPACE, seeds = [POSITION_SEED, owner.key().as_ref(), output_mint.key().as_ref()], bump)]
    pub position: Box<Account<'info, Position>>,
    /// CHECK: the fixed fee wallet.
    #[account(mut, address = FEE_WALLET @ OrderError::BadFill)]
    pub fee_wallet: UncheckedAccount<'info>,
    /// The fee wallet's wrapped-SOL account (a buy paid in wrapped SOL: PumpSwap's, a DEX pool's).
    #[account(mut)]
    pub fee_in: Option<Box<InterfaceAccount<'info, TokenAccount>>>,
    /// CHECK: one of BUDGET_VENUES or DEX_VENUES, checked in the handler.
    pub venue: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

/// A budget's sale: the coins from the owner's hold, the SOL to the owner.
#[derive(Accounts)]
pub struct BudgetSell<'info> {
    #[account(mut)]
    pub executor: Signer<'info>,
    #[account(mut, has_one = owner @ OrderError::BadFill, has_one = executor @ OrderError::NotExecutor, has_one = mint @ OrderError::BadFill, has_one = payer @ OrderError::BadFill)]
    pub position: Box<Account<'info, Position>>,
    /// CHECK: the position's owner (has_one above). Receives the SOL.
    #[account(mut)]
    pub owner: UncheckedAccount<'info>,
    /// CHECK: the owner's hold address: signs the coins' move to transit only.
    #[account(seeds = [HOLD_SEED, owner.key().as_ref()], bump)]
    pub hold: UncheckedAccount<'info>,
    /// CHECK: this program's transit address, a system account that holds a sale's funds during the sale only.
    #[account(mut, seeds = [TRANSIT_SEED, owner.key().as_ref()], bump)]
    pub transit: UncheckedAccount<'info>,
    #[account(mint::token_program = token_program)]
    pub mint: Box<InterfaceAccount<'info, Mint>>,
    /// The hold's account for the coin.
    #[account(mut, token::mint = mint, token::authority = hold, token::token_program = token_program)]
    pub hold_in: Box<InterfaceAccount<'info, TokenAccount>>,
    /// Transit's account for the coin (the exchange takes the coins from it).
    #[account(mut, token::mint = mint, token::authority = transit, token::token_program = token_program)]
    pub transit_in: Box<InterfaceAccount<'info, TokenAccount>>,
    pub token_program: Interface<'info, TokenInterface>,
    /// PumpSwap and the DEX venues pay wrapped SOL: transit's wrapped-SOL account, unwrapped after the exchange call,
    /// and its token program. Not passed for pump.fun's curve, which pays native SOL.
    #[account(mut)]
    pub transit_wsol: Option<Box<InterfaceAccount<'info, TokenAccount>>>,
    pub wsol_token_program: Option<Interface<'info, TokenInterface>>,
    /// CHECK: the fixed fee wallet.
    #[account(mut, address = FEE_WALLET @ OrderError::BadFill)]
    pub fee_wallet: UncheckedAccount<'info>,
    /// CHECK: who paid the position's rent (has_one above): it goes back to them when the position sells out.
    #[account(mut)]
    pub payer: UncheckedAccount<'info>,
    /// CHECK: one of BUDGET_VENUES or DEX_VENUES, checked in the handler.
    pub venue: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

/// A budget's buy beyond pump.fun: a buy's accounts and the instructions sysvar, where the checker's signature is read.
#[derive(Accounts)]
#[instruction(amount_in: u64, min_out: u64, deadline: i64, venue_data: Vec<u8>, check: [u8; 32])]
pub struct DexBuy<'info> {
    pub buy: BudgetBuy<'info>,
    /// CHECK: the instructions sysvar (its address is checked).
    #[account(address = anchor_lang::solana_program::sysvar::instructions::ID @ OrderError::NotChecked)]
    pub instructions: UncheckedAccount<'info>,
    /// The signature's once-only record: made here, so it fails when the signature was used before. `check` must be
    /// the SHA-256 of the signed message (checked in the handler).
    #[account(init, payer = buy.executor, space = 8 + CheckUsed::INIT_SPACE, seeds = [CHECK_SEED, check.as_ref()], bump)]
    pub used: Box<Account<'info, CheckUsed>>,
    pub system_program: Program<'info, System>,
}

/// A position's sale beyond pump.fun: a sale's accounts and the instructions sysvar.
#[derive(Accounts)]
#[instruction(amount: u64, min_out: u64, deadline: i64, venue_data: Vec<u8>, check: [u8; 32])]
pub struct DexSell<'info> {
    pub sell: BudgetSell<'info>,
    /// CHECK: the instructions sysvar (its address is checked).
    #[account(address = anchor_lang::solana_program::sysvar::instructions::ID @ OrderError::NotChecked)]
    pub instructions: UncheckedAccount<'info>,
    /// The signature's once-only record (see DexBuy).
    #[account(init, payer = sell.executor, space = 8 + CheckUsed::INIT_SPACE, seeds = [CHECK_SEED, check.as_ref()], bump)]
    pub used: Box<Account<'info, CheckUsed>>,
    pub system_program: Program<'info, System>,
}

/// Closing a used signature's record after its deadline.
#[derive(Accounts)]
pub struct CloseCheck<'info> {
    #[account(mut, close = payer, has_one = payer @ OrderError::BadFill)]
    pub used: Account<'info, CheckUsed>,
    /// CHECK: the executor who paid the record's rent (has_one above).
    #[account(mut)]
    pub payer: UncheckedAccount<'info>,
}

/// The owner's withdrawal of a coin from their hold.
#[derive(Accounts)]
pub struct WithdrawPosition<'info> {
    /// Gets the rents when the position's payer is a program (SO2-5).
    #[account(mut)]
    pub owner: Signer<'info>,
    /// CHECK: the owner's hold address: signs the coins' move to the owner.
    #[account(seeds = [HOLD_SEED, owner.key().as_ref()], bump)]
    pub hold: UncheckedAccount<'info>,
    #[account(mint::token_program = token_program)]
    pub mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(mut, token::mint = mint, token::authority = hold, token::token_program = token_program)]
    pub hold_account: Box<InterfaceAccount<'info, TokenAccount>>,
    /// The owner's own account for the coin.
    #[account(mut, token::mint = mint, token::authority = owner, token::token_program = token_program)]
    pub owner_account: Box<InterfaceAccount<'info, TokenAccount>>,
    pub token_program: Interface<'info, TokenInterface>,
    /// CHECK: the coin's position address; when a position is open there (checked in the handler), it closes with the
    /// withdrawal, so none is left behind with a cost for coins no longer held.
    #[account(mut, seeds = [POSITION_SEED, owner.key().as_ref(), mint.key().as_ref()], bump)]
    pub position: UncheckedAccount<'info>,
    /// CHECK: the position's payer (checked in the handler); needed only when a position is open.
    #[account(mut)]
    pub payer: Option<UncheckedAccount<'info>>,
}

#[event]
pub struct OrderPlaced { pub order: Pubkey, pub owner: Pubkey, pub input_mint: Pubkey, pub output_mint: Pubkey, pub amount_in: u64, pub min_amount_out: u64, pub valid_until: i64 }
#[event]
pub struct OrderCancelled { pub order: Pubkey, pub owner: Pubkey }
#[event]
pub struct Filled { pub order: Pubkey, pub owner: Pubkey, pub amount_in: u64, pub fee: u64, pub delivered: u64, pub minimum: u64 }

#[event]
pub struct BudgetPlaced { pub budget: Pubkey, pub owner: Pubkey, pub executor: Pubkey, pub per_trade_max: u64, pub period_max: u64, pub period_secs: i64, pub max_buys: u8, pub total_max: u64, pub max_mcap_lamports: u64, pub valid_until: i64, pub max_loss_bps: u16, pub checker: Pubkey, pub min_liquidity: u64 }
#[event]
pub struct BudgetCancelled { pub budget: Pubkey, pub owner: Pubkey }
#[event]
pub struct BudgetBought { pub budget: Pubkey, pub owner: Pubkey, pub mint: Pubkey, pub position: Pubkey, pub amount_in: u64, pub paid: u64, pub fee: u64, pub delivered: u64, pub supply: u64 }
#[event]
pub struct BudgetSold { pub position: Pubkey, pub owner: Pubkey, pub mint: Pubkey, pub sold: u64, pub delivered: u64, pub fee: u64, pub cost: u64, pub floor: u64 }
#[event]
pub struct PositionWithdrawn { pub owner: Pubkey, pub mint: Pubkey, pub amount: u64 }

#[error_code]
pub enum OrderError {
    #[msg("order parameters are invalid")]
    BadOrder,
    #[msg("an order needs a minimum output")]
    NoMinimum,
    #[msg("only the order's owner can do this")]
    NotOwner,
    #[msg("only the order's executor can fill it")]
    NotExecutor,
    #[msg("the order's window hasn't started")]
    TooEarly,
    #[msg("the order has expired")]
    Expired,
    #[msg("more than is left of the order")]
    OverSize,
    #[msg("that program isn't an allowed venue")]
    VenueNotAllowed,
    #[msg("the fill's accounts don't match the order")]
    BadFill,
    #[msg("less than the user's price reached them")]
    BelowLimit,
    #[msg("transit would be left holding funds")]
    Leftover,
    #[msg("arithmetic")]
    Math,
    #[msg("the venue used too much to leave room for the fee")]
    NoRoomForFee,
    #[msg("more than the budget allows in one buy")]
    OverTrade,
    #[msg("more than the budget allows in its period")]
    OverPeriod,
    #[msg("more buys than the budget allows in its period")]
    TooManyBuys,
    #[msg("more than the budget allows in all")]
    OverTotal,
    #[msg("the price paid implies a market cap above the budget's ceiling")]
    AboveMcap,
    #[msg("a budget can't buy this coin: its mint has an authority or an extension it doesn't allow")]
    MintNotAllowed,
    #[msg("the owner holds this coin under another budget")]
    PositionElsewhere,
    #[msg("more than the position holds")]
    OverPosition,
    #[msg("the sale brings less than the budget's exit rule allows")]
    BelowFloor,
    #[msg("no valid signature from the budget's checker for this trade")]
    NotChecked,
    #[msg("that pool isn't one of the venue's own between the coin and wrapped SOL")]
    PoolNotAllowed,
    #[msg("the pool holds less wrapped SOL than the budget's minimum")]
    ThinPool,
    #[msg("the checker's signature is still within its deadline")]
    CheckLive,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn minimum_is_pro_rata_and_rounds_up() {
        assert_eq!(mul_div_ceil(1_000, 1, 3), Some(334));
        assert_eq!(mul_div_ceil(1_000, 3, 3), Some(1_000));
        // A tiny part of an order still needs at least 1 unit out: never zero.
        assert_eq!(mul_div_ceil(1, 1, 1_000_000), Some(1));
        assert_eq!(mul_div_ceil(u64::MAX, u64::MAX, u64::MAX), Some(u64::MAX));
        assert_eq!(mul_div_ceil(1, 1, 0), None);
    }

    #[test]
    fn fee_is_at_most_one_percent_and_rounds_down() {
        assert_eq!(fee_of(10_000), 100);
        assert_eq!(fee_of(99), 0);
        assert_eq!(fee_of(u64::MAX), u64::MAX / 100);
        for x in [1u64, 7, 101, 12_345, 1 << 40] {
            assert!(fee_of(x) * 100 <= x);
        }
    }

    #[test]
    fn fee_on_used_input_is_at_most_one_percent_of_used_plus_fee() {
        // The fee when the venue used `used`: FEE_BPS of (used + fee), rounded down (re-review, N-5).
        assert_eq!(fee_on_used(9_900), 100);
        assert_eq!(fee_on_used(5_000), 50);
        assert_eq!(fee_on_used(98), 0);
        assert_eq!(fee_on_used(0), 0);
        for used in [1u64, 99, 9_999, 123_457, 1 << 40, u64::MAX / 2] {
            let fee = fee_on_used(used);
            assert!((fee as u128) * 100 <= used as u128 + fee as u128, "at most 1% of what the user spent");
            assert!(fee_of(used + fee) <= fee + 1, "the same as fee_of on the whole, within rounding");
        }
    }

    #[test]
    fn close_volume_account_id_is_the_venues_own() {
        use sha2::{Digest, Sha256};
        assert_eq!(Sha256::digest(b"global:close_user_volume_accumulator")[..8], CLOSE_VOLUME_ACCOUNT[..]);
        assert!(!is_swap(&PUMP_FUN, &CLOSE_VOLUME_ACCOUNT) && !is_swap(&PUMP_AMM, &CLOSE_VOLUME_ACCOUNT), "never from a fill");
    }

    #[test]
    fn base_assets() {
        assert!(is_base(&WSOL_MINT) && is_base(&USDC_MINT) && is_base(&USDT_MINT));
        assert!(!is_base(&Pubkey::new_unique()));
    }

    #[test]
    fn budget_buys_are_the_venues_own_buys_and_never_a_sale() {
        use sha2::{Digest, Sha256};
        let id = |n: &str| -> [u8; 8] { Sha256::digest(format!("global:{n}").as_bytes())[..8].try_into().unwrap() };
        let fun = ["buy", "buy_exact_sol_in", "buy_v2", "buy_v3", "buy_exact_quote_in_v2", "buy_exact_quote_in_v3"];
        let amm = ["buy", "buy_exact_quote_in", "buy_v2", "buy_exact_quote_in_v2"];
        assert_eq!(PUMP_FUN_BUYS.to_vec(), fun.iter().map(|n| id(n)).collect::<Vec<_>>());
        assert_eq!(PUMP_AMM_BUYS.to_vec(), amm.iter().map(|n| id(n)).collect::<Vec<_>>());
        for d in PUMP_FUN_BUYS { assert!(is_swap(&PUMP_FUN, &d) && is_buy(&PUMP_FUN, &d)); }
        for d in PUMP_AMM_BUYS { assert!(is_swap(&PUMP_AMM, &d) && is_buy(&PUMP_AMM, &d)); }
        for n in ["sell", "sell_v2", "sell_v3"] {
            assert!(!is_buy(&PUMP_FUN, &id(n)) && !is_buy(&PUMP_AMM, &id(n)), "{n} is never a budget's");
        }
        assert!(!is_buy(&JUPITER_V6, &JUPITER_SWAPS[0]), "Jupiter isn't a budget venue");
        assert!(!is_buy(&PUMP_FUN, &[102, 6, 61]), "too short");
        assert!(BUDGET_VENUES.iter().all(|v| VENUES.contains(v)));
    }

    #[test]
    fn budget_sales_are_the_venues_own_sales_and_never_a_buy() {
        use sha2::{Digest, Sha256};
        let id = |n: &str| -> [u8; 8] { Sha256::digest(format!("global:{n}").as_bytes())[..8].try_into().unwrap() };
        assert_eq!(PUMP_FUN_SELLS.to_vec(), ["sell", "sell_v2", "sell_v3"].iter().map(|n| id(n)).collect::<Vec<_>>());
        assert_eq!(PUMP_AMM_SELLS.to_vec(), ["sell", "sell_v2"].iter().map(|n| id(n)).collect::<Vec<_>>());
        for d in PUMP_FUN_SELLS { assert!(is_swap(&PUMP_FUN, &d) && is_sell(&PUMP_FUN, &d) && !is_buy(&PUMP_FUN, &d)); }
        for d in PUMP_AMM_SELLS { assert!(is_swap(&PUMP_AMM, &d) && is_sell(&PUMP_AMM, &d) && !is_buy(&PUMP_AMM, &d)); }
        for d in PUMP_FUN_BUYS { assert!(!is_sell(&PUMP_FUN, &d)); }
        for d in PUMP_AMM_BUYS { assert!(!is_sell(&PUMP_AMM, &d)); }
        assert!(!is_sell(&JUPITER_V6, &JUPITER_SWAPS[0]));
    }

    #[test]
    fn the_budget_window_counts_a_buy_for_a_whole_period() {
        let mut recent = [BuyMark::default(); MAX_BUYS];
        let day = 86_400;
        // Empty: room for the whole period, in the first slot.
        assert_eq!(window_slot(&recent, 1_000_000, day, 4, 100, 100).unwrap(), 0);
        assert!(matches!(window_slot(&recent, 1_000_000, day, 4, 100, 101), Err(OrderError::OverPeriod)));
        recent[0] = BuyMark { at: 1_000_000, amount: 60 };
        // Still counted exactly a period later; gone a second after.
        assert!(matches!(window_slot(&recent, 1_000_000 + day, day, 4, 100, 41), Err(OrderError::OverPeriod)));
        assert_eq!(window_slot(&recent, 1_000_000 + day, day, 4, 100, 40).unwrap(), 1);
        assert_eq!(window_slot(&recent, 1_000_001 + day, day, 4, 100, 100).unwrap(), 0, "the old buy's slot is reused");
        // The count limit.
        for (i, m) in recent.iter_mut().enumerate().take(4) { *m = BuyMark { at: 1_000_000 + i as i64, amount: 1 }; }
        assert!(matches!(window_slot(&recent, 1_000_010, day, 4, 100, 1), Err(OrderError::TooManyBuys)));
        assert_eq!(window_slot(&recent, 1_000_010, day, 5, 100, 1).unwrap(), 4);
        // Every slot in the window: no room, whatever max_buys says.
        for m in recent.iter_mut() { *m = BuyMark { at: 1_000_000, amount: 1 }; }
        assert!(matches!(window_slot(&recent, 1_000_010, day, 32, 1_000, 1), Err(OrderError::TooManyBuys)));
        // No overflow from huge amounts.
        recent = [BuyMark::default(); MAX_BUYS];
        recent[0] = BuyMark { at: 5, amount: u64::MAX };
        assert!(matches!(window_slot(&recent, 10, day, 4, u64::MAX, 1), Err(OrderError::OverPeriod)));
    }

    #[test]
    fn venue_list_is_fixed() {
        assert_eq!(VENUES.len(), 3);
        assert!(!VENUES.contains(&crate::ID));
    }

    fn anchor_id(kind: &str, name: &str) -> Vec<u8> {
        use sha2::Digest;
        sha2::Sha256::digest(format!("{kind}:{name}").as_bytes())[..8].to_vec()
    }

    #[test]
    fn dex_venues_send_only_their_own_single_pool_swaps() {
        let named: [(Pubkey, &[&str]); 7] = [
            (RAYDIUM_CPMM, &["swap_base_input", "swap_base_output"]),
            (RAYDIUM_CLMM, &["swap", "swap_v2"]),
            (RAYDIUM_LAUNCHLAB, &["buy_exact_in", "buy_exact_out", "sell_exact_in", "sell_exact_out"]),
            (ORCA_WHIRLPOOL, &["swap", "swap_v2"]),
            (METEORA_DLMM, &["swap", "swap2", "swap_exact_out", "swap_exact_out2", "swap_with_price_impact", "swap_with_price_impact2"]),
            (METEORA_DAMM_V2, &["swap", "swap2"]),
            (METEORA_DBC, &["swap", "swap2"]),
        ];
        for (program, names) in named {
            let v = DEX_VENUES.iter().find(|v| v.program == program).unwrap();
            let ids: Vec<Vec<u8>> = v.swaps.iter().map(|(id, _)| id.to_vec()).collect();
            assert_eq!(ids, names.iter().map(|n| anchor_id("global", n)).collect::<Vec<_>>(), "{program}");
        }
        // Raydium AMM v4: its instruction tags (9, 11 and the v2 forms 16, 17), the pool second.
        let amm = DEX_VENUES.iter().find(|v| v.program == RAYDIUM_AMM).unwrap();
        assert_eq!(amm.swaps.iter().map(|(id, at)| (id.to_vec(), *at)).collect::<Vec<_>>(), [9u8, 11, 16, 17].map(|t| (vec![t], 1)).to_vec());
        // Never a route or a two-pool swap, never liquidity, never pump.fun's or PumpSwap's.
        for n in ["swap_router_base_in", "two_hop_swap", "two_hop_swap_v2", "deposit", "withdraw", "increase_liquidity", "add_liquidity", "remove_liquidity", "claim_fee"] {
            assert!(DEX_VENUES.iter().all(|v| dex_venue(&v.program, &anchor_id("global", n)).is_none()), "{n}");
        }
        assert!(dex_venue(&PUMP_AMM, &PUMP_AMM_BUYS[0]).is_none() && dex_venue(&PUMP_FUN, &PUMP_FUN_BUYS[0]).is_none());
        assert!(dex_venue(&RAYDIUM_AMM, &[]).is_none(), "no instruction, no swap");
        assert!(DEX_VENUES.iter().all(|v| !VENUES.contains(&v.program) && v.program != crate::ID));
    }

    #[test]
    fn dex_pool_types_are_their_own_accounts() {
        let disc = |p: Pubkey| DEX_VENUES.iter().find(|v| v.program == p).unwrap().pool_disc.to_vec();
        for p in [RAYDIUM_CPMM, RAYDIUM_CLMM, RAYDIUM_LAUNCHLAB] {
            assert_eq!(disc(p), anchor_id("account", "PoolState"));
        }
        assert_eq!(disc(ORCA_WHIRLPOOL), anchor_id("account", "Whirlpool"));
        assert_eq!(disc(METEORA_DLMM), anchor_id("account", "LbPair"));
        assert_eq!(disc(METEORA_DAMM_V2), anchor_id("account", "Pool"));
        assert_eq!(disc(METEORA_DBC), anchor_id("account", "VirtualPool"));
        let amm = DEX_VENUES.iter().find(|v| v.program == RAYDIUM_AMM).unwrap();
        assert!(amm.pool_disc.is_empty() && amm.pool_len == 752);
        // Only the two launchpads are curves.
        assert_eq!(DEX_VENUES.iter().filter(|v| v.curve).map(|v| v.program).collect::<Vec<_>>(), vec![RAYDIUM_LAUNCHLAB, METEORA_DBC]);
    }

    #[test]
    fn the_check_message_is_fixed() {
        let k = |n: u8| Pubkey::new_from_array([n; 32]);
        let m = check_message(&k(1), &k(2), &k(3), &k(4), true, 5, 6, 7, 8);
        assert_eq!(m.len(), CHECK_LEN);
        assert_eq!(&m[..16], b"RektBull check 1");
        assert_eq!(&m[16..48], crate::ID.as_ref());
        assert_eq!(&m[48..176], [[1u8; 32], [2; 32], [3; 32], [4; 32]].concat().as_slice());
        assert_eq!(m[176], 1);
        assert_eq!(&m[177..], [5u64.to_le_bytes(), 6u64.to_le_bytes(), 7u64.to_le_bytes(), 8i64.to_le_bytes()].concat().as_slice());
        assert_ne!(m, check_message(&k(1), &k(2), &k(3), &k(4), false, 5, 6, 7, 8), "the side is signed");
    }
}

// Kani proofs of the budgets' rolling window, for every input (src/proofs.rs, docs/SECURITY_SCANNING.md).
#[cfg(kani)]
mod proofs;
