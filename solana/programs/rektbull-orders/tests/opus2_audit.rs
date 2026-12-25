//! Second Opus audit of the order program (25 December 2026): its proofs, now regression tests, and what was checked
//! and held. SO2-5, SO2-1 and SO2-2 are fixed; SO2-3 and SO2-4 were wording, corrected in the docs.
//!
//! Findings (the report has the details, the attack steps and the fixes):
//! - SO2-5 (High) A stolen executor key can freeze every position it opened, for good: it empties its own address and
//!   deploys a program there. withdraw_position then always fails (UnbalancedInstruction): it credits the position's
//!   payer twice, once through the Token program (the hold account's rent) and once directly (the position's rent), and
//!   the runtime doesn't copy a CPI's changes to an executable account back into the caller's view. No other
//!   instruction moves the hold's coins. Breaks "only the user withdraws from it, at any time, and nothing can stop
//!   that" (CLAUDE.md).
//! - SO2-1 (Low) A native-SOL output (an order's sale, budget_sell, dex_sell) counts SOL that was already in transit
//!   before the exchange call. A stolen executor key tops transit up to exactly the user's minimum (or floor, or the
//!   checker's least out) in an earlier instruction and has the exchange pay the real proceeds to its own account. The
//!   owner still gets their minimum (the documented worst case), but "an exchange paying someone else fails the price
//!   check" (SOLANA_ORDERS.md) doesn't hold, and the worst case needs no price push and no capital. Token outputs (buys)
//!   don't have this (F-2).
//! - SO2-2 (Info) A curve buy's unwrap (`unwrap_in`) sends the executor everything in transit's wrapped-SOL account
//!   above `amount_in` (`rent = got - amount_in`), not only the account's rent: wrapped SOL already there (a gift, or a
//!   sale's proceeds parked there, SO2-1 with N-4) reaches a RektBull address. Other paths return leftovers to the owner.
//! - SO2-3 (Info) dex_sell has no `min_liquidity` check (only dex_buy has one); CLAUDE.md and BUDGET_ORDERS.md state
//!   the depth rule for the DEX venues without saying it's for buys only.
//! - SO2-4 (Info) withdraw_position moves only the hold account it is given, and closes the coin's position even when
//!   the position's coins are in another hold account; the docs say "everything the hold has of the coin". The coins
//!   stay withdrawable with a second call.
//!
//! Test styles:
//! - `so2_5_*`, `so2_1_*`, `so2_1_2_*` and `so2_2_*` assert the guarantee each finding broke. They failed before the
//!   fixes (each panicked with what it found) and pass now.
//! - `info_so2_3_*` and `info_so2_4_*` pin the behaviour the corrected docs now describe.
//! - `holds_*` are attacks or edge cases that were tried and held; they are regression tests.
//!
//! Run (from solana/, after `cargo build-sbf --arch v0`): `cargo test -p rektbull-orders --test opus2_audit`.
//!
//! Set-up as in tests/dex.rs and tests/budgets.rs (helpers copied: they aren't shared): LiteSVM running the compiled
//! program, the stand-in exchange (programs/mock-venue) at pump.fun's, PumpSwap's, Jupiter's and every DEX venue's
//! address, and the DEX venues' real pool accounts from tests/dex_pools.json.

use anchor_lang::prelude::{AccountMeta as AnchorMeta, Pubkey};
use anchor_lang::solana_program::{program_option::COption, program_pack::Pack, system_instruction, system_program};
use anchor_lang::{AccountDeserialize, InstructionData, ToAccountMetas};
use anchor_spl::token::spl_token;
use base64::Engine;
use litesvm::LiteSVM;
use rektbull_orders::{
    check_message, BudgetParams, OrderParams, BUDGET_SEED, CHECK_LEN, CHECK_SEED, DELEGATE_SEED, DEX_VENUES, FEE_WALLET, HOLD_SEED, JUPITER_V6,
    ORDER_SEED, POSITION_SEED, PUMP_AMM, PUMP_FUN, TRANSIT_SEED, WSOL_MINT,
};
use serde_json::Value;
use solana_account::Account;
use solana_address::Address;
use solana_instruction::{AccountMeta, Instruction};
use solana_keypair::Keypair;
use solana_message::Message;
use solana_signer::Signer;
use solana_transaction::Transaction;
use std::str::FromStr;

const SOL: u64 = 1_000_000_000;
const NOW: i64 = 1_800_000_000;
const DAY: i64 = 86_400;
const SUPPLY: u64 = 1_000_000_000_000_000;
const COINS: u64 = 1_000_000_000_000;
const TOKEN: Pubkey = spl_token::ID;
const ED25519: Pubkey = rektbull_orders::ED25519_PROGRAM;
const INSTRUCTIONS: Pubkey = anchor_lang::solana_program::sysvar::instructions::ID;
const VENUES: [&str; 8] = ["raydium_amm", "raydium_cpmm", "raydium_clmm", "raydium_launchlab", "orca_whirlpool", "meteora_dlmm", "meteora_damm_v2", "meteora_dbc"];
/// PumpSwap's buy_exact_quote_in and sell, pump.fun's buy, Jupiter's route (the stand-in skips the id).
const AMM_BUY: [u8; 8] = [198, 46, 21, 82, 180, 217, 232, 112];
const AMM_SELL: [u8; 8] = [51, 230, 133, 164, 1, 127, 131, 173];
const CURVE_BUY: [u8; 8] = [102, 6, 61, 18, 1, 218, 235, 234];
const ROUTE: [u8; 8] = [229, 23, 203, 151, 122, 227, 173, 42];

fn a(p: &Pubkey) -> Address { Address::new_from_array(p.to_bytes()) }
fn pk(x: &Address) -> Pubkey { Pubkey::new_from_array(x.to_bytes()) }
fn key(k: &Keypair) -> Pubkey { pk(&k.pubkey()) }
fn deploy(name: &str) -> String { format!("{}/../../target/deploy/{name}.so", env!("CARGO_MANIFEST_DIR")) }
fn delegate() -> Pubkey { Pubkey::find_program_address(&[DELEGATE_SEED], &rektbull_orders::ID).0 }
fn transit_of(owner: &Pubkey) -> Pubkey { Pubkey::find_program_address(&[TRANSIT_SEED, owner.as_ref()], &rektbull_orders::ID).0 }
fn vault(venue: &Pubkey) -> Pubkey { Pubkey::find_program_address(&[b"vault"], venue).0 }
fn hold_of(owner: &Pubkey) -> Pubkey { Pubkey::find_program_address(&[HOLD_SEED, owner.as_ref()], &rektbull_orders::ID).0 }
fn ata(owner: &Pubkey, mint: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[owner.as_ref(), TOKEN.as_ref(), mint.as_ref()], &anchor_spl::associated_token::ID).0
}
fn digest(msg: &[u8]) -> [u8; 32] { solana_sha256_hasher::hash(msg).to_bytes() }
fn used_at(check: &[u8; 32]) -> Pubkey { Pubkey::find_program_address(&[CHECK_SEED, check], &rektbull_orders::ID).0 }
fn position_of(owner: &Pubkey, mint: &Pubkey) -> Pubkey { Pubkey::find_program_address(&[POSITION_SEED, owner.as_ref(), mint.as_ref()], &rektbull_orders::ID).0 }
fn budget_pda(owner: &Pubkey, nonce: u64) -> Pubkey { Pubkey::find_program_address(&[BUDGET_SEED, owner.as_ref(), &nonce.to_le_bytes()], &rektbull_orders::ID).0 }
fn order_pda(owner: &Pubkey, nonce: u64) -> Pubkey { Pubkey::find_program_address(&[ORDER_SEED, owner.as_ref(), &nonce.to_le_bytes()], &rektbull_orders::ID).0 }
/// Fixed addresses for transit's token accounts (opened by the executor before a trade, as the trade service does).
fn fixed(tag: &[u8]) -> Pubkey { Pubkey::find_program_address(&[tag], &Pubkey::default()).0 }
fn ix(program: Pubkey, metas: Vec<AnchorMeta>, data: Vec<u8>) -> Instruction {
    Instruction {
        program_id: a(&program),
        accounts: metas.into_iter().map(|m| AccountMeta { pubkey: a(&m.pubkey), is_signer: m.is_signer, is_writable: m.is_writable }).collect(),
        data,
    }
}
fn conv(i: anchor_lang::solana_program::instruction::Instruction) -> Instruction { ix(i.program_id, i.accounts, i.data) }
fn w(p: Pubkey) -> AnchorMeta { AnchorMeta::new(p, false) }
fn r(p: Pubkey) -> AnchorMeta { AnchorMeta::new_readonly(p, false) }
fn pubkey(v: &Value) -> Pubkey { Pubkey::from_str(v.as_str().unwrap()).unwrap() }
fn fails(res: Result<(), String>, what: &str) {
    match res {
        Ok(()) => panic!("expected a failure ({what}), but it went through"),
        Err(e) => assert!(what.split('|').any(|w| e.contains(w)), "expected {what}, got: {e}"),
    }
}
/// The stand-in exchange's data: the venue's id (padded to 8), [op][a][b], and with op 0x40 the accounts to skip.
fn vd(id: &[u8], op: u8, x: u64, y: u64, skip: Option<u8>) -> Vec<u8> {
    let mut d = id.to_vec();
    d.resize(8, 0);
    d.push(op);
    d.extend_from_slice(&x.to_le_bytes());
    d.extend_from_slice(&y.to_le_bytes());
    if let Some(s) = skip { d.push(s); }
    d
}
/// Solana's Ed25519 program checking `sig` by `signer` of `msg`, everything inside this instruction (as dex.rs).
fn ed25519_ix(signer: &Pubkey, sig: &[u8], msg: &[u8]) -> Instruction {
    let (key_at, sig_at, msg_at) = (16u16, 48u16, 112u16);
    let mut d = vec![1u8, 0];
    for v in [sig_at, u16::MAX, key_at, u16::MAX, msg_at, msg.len() as u16, u16::MAX] {
        d.extend_from_slice(&v.to_le_bytes());
    }
    d.extend_from_slice(signer.as_ref());
    d.extend_from_slice(sig);
    d.extend_from_slice(msg);
    Instruction { program_id: a(&ED25519), accounts: vec![], data: d }
}

#[derive(Clone)]
struct Pool {
    venue: Pubkey,
    pool: Pubkey,
    coin: Pubkey,
    wsol_vault: Pubkey,
    swap_id: Vec<u8>,
    pool_index: usize,
}
fn pools() -> Value { serde_json::from_str(include_str!("dex_pools.json")).unwrap() }
fn pool_of(name: &str) -> Pool {
    let v = &pools()[name];
    Pool {
        venue: pubkey(&v["venue"]), pool: pubkey(&v["pool"]), coin: pubkey(&v["coin"]), wsol_vault: pubkey(&v["wsol_vault"]),
        swap_id: v["swap_id"].as_array().unwrap().iter().map(|x| x.as_u64().unwrap() as u8).collect(),
        pool_index: v["pool_index"].as_u64().unwrap() as usize,
    }
}

struct World {
    svm: LiteSVM,
    user: Keypair,
    exec: Keypair,
    checker: Keypair,
    /// Someone the stolen executor pays: the attacker's own wallet.
    thief: Pubkey,
    thief_wsol: Pubkey,
    p: Pool,
    coin: Pubkey,
    user_coin: Pubkey,
    user_wsol: Pubkey,
    fee_wsol: Pubkey,
    hold_coin: Pubkey,
    /// Each stand-in exchange's token accounts: (venue, mint, account).
    vaults: Vec<(Pubkey, Pubkey, Pubkey)>,
}

/// A budget buy through budget_buy (pump.fun's curve or PumpSwap).
#[derive(Clone)]
struct Buy {
    budget: Pubkey,
    transit_in: Pubkey,
    venue: Pubkey,
    amount_in: u64,
    min_out: u64,
    unwrap_in: bool,
    fee_in: Option<Pubkey>,
    venue_data: Vec<u8>,
    venue_accounts: Vec<AnchorMeta>,
}
/// A budget sale through budget_sell.
#[derive(Clone)]
struct Sell {
    hold_in: Pubkey,
    transit_wsol: Option<Pubkey>,
    venue: Pubkey,
    amount: u64,
    min_out: u64,
    venue_data: Vec<u8>,
    venue_accounts: Vec<AnchorMeta>,
}
/// A DEX trade (dex_buy or dex_sell) and what the checker signs for it.
#[derive(Clone)]
struct Trade {
    target: Pubkey,
    amount: u64,
    min_out: u64,
    deadline: i64,
    venue_data: Vec<u8>,
    venue_accounts: Vec<AnchorMeta>,
}

impl World {
    fn new(dex: &str) -> World {
        let p = pool_of(dex);
        let mut svm = LiteSVM::new();
        svm.add_program_from_file(a(&rektbull_orders::ID), deploy("rektbull_orders")).unwrap();
        for v in [PUMP_FUN, PUMP_AMM, JUPITER_V6].into_iter().chain(DEX_VENUES.iter().map(|d| d.program)) {
            svm.add_program_from_file(a(&v), deploy("mock_venue")).unwrap();
        }
        let mut clock = svm.get_sysvar::<solana_clock::Clock>();
        clock.unix_timestamp = NOW;
        svm.set_sysvar(&clock);
        let mut wd = World {
            svm, user: Keypair::new_from_array([7u8; 32]), exec: Keypair::new(), checker: Keypair::new_from_array([11u8; 32]),
            thief: Pubkey::new_unique(), thief_wsol: Pubkey::default(), p: p.clone(), coin: p.coin, user_coin: Pubkey::default(),
            user_wsol: Pubkey::default(), fee_wsol: Pubkey::default(), hold_coin: Pubkey::default(), vaults: vec![],
        };
        for name in VENUES {
            let v = &pools()[name];
            let data = base64::engine::general_purpose::STANDARD.decode(v["data"].as_str().unwrap()).unwrap();
            let lamports = wd.rent(data.len());
            wd.svm.set_account(a(&pubkey(&v["pool"])), Account { lamports, data, owner: a(&pubkey(&v["owner"])), executable: false, rent_epoch: 0 }).unwrap();
        }
        let coin = wd.coin;
        wd.mint(coin);
        wd.mint(WSOL_MINT);
        for x in [FEE_WALLET, key(&wd.user), key(&wd.exec), wd.thief] { wd.set_lamports(x, 10 * SOL); }
        for venue in [PUMP_FUN, PUMP_AMM, JUPITER_V6, p.venue] {
            let v = vault(&venue);
            wd.set_lamports(v, 1000 * SOL);
            let vc = wd.token_account(coin, v, SUPPLY / 8);
            let vw = if venue == p.venue {
                wd.token_account_at(p.wsol_vault, WSOL_MINT, v, 100 * SOL);
                p.wsol_vault
            } else {
                wd.token_account(WSOL_MINT, v, 100 * SOL)
            };
            wd.vaults.extend([(venue, coin, vc), (venue, WSOL_MINT, vw)]);
        }
        let u = key(&wd.user);
        wd.user_coin = wd.token_account(coin, u, 0);
        wd.hold_coin = ata(&hold_of(&u), &coin);
        wd.token_account_at(wd.hold_coin, coin, hold_of(&u), 0);
        wd.user_wsol = wd.token_account(WSOL_MINT, u, 5 * SOL);
        wd.fee_wsol = wd.token_account(WSOL_MINT, FEE_WALLET, 0);
        wd.thief_wsol = wd.token_account(WSOL_MINT, wd.thief, 0);
        wd
    }
    fn now(&self) -> i64 { self.svm.get_sysvar::<solana_clock::Clock>().unix_timestamp }
    fn lamports(&self, x: Pubkey) -> u64 { self.svm.get_balance(&a(&x)).unwrap_or(0) }
    fn set_lamports(&mut self, x: Pubkey, lamports: u64) {
        self.svm.set_account(a(&x), Account { lamports, data: vec![], owner: a(&system_program::ID), executable: false, rent_epoch: 0 }).unwrap();
    }
    fn rent(&self, len: usize) -> u64 { self.svm.minimum_balance_for_rent_exemption(len) }
    fn token_rent(&self) -> u64 { self.rent(spl_token::state::Account::LEN) }
    fn mint(&mut self, address: Pubkey) {
        let mut data = vec![0u8; spl_token::state::Mint::LEN];
        spl_token::state::Mint { mint_authority: COption::None, supply: SUPPLY, decimals: if address == WSOL_MINT { 9 } else { 6 }, is_initialized: true, freeze_authority: COption::None }
            .pack_into_slice(&mut data);
        let lamports = self.rent(data.len());
        self.svm.set_account(a(&address), Account { lamports, data, owner: a(&TOKEN), executable: false, rent_epoch: 0 }).unwrap();
    }
    fn token_account(&mut self, mint: Pubkey, owner: Pubkey, amount: u64) -> Pubkey {
        let address = Pubkey::new_unique();
        self.token_account_at(address, mint, owner, amount);
        address
    }
    fn token_account_at(&mut self, address: Pubkey, mint: Pubkey, owner: Pubkey, amount: u64) {
        let rent = self.token_rent();
        let native = mint == WSOL_MINT;
        let mut data = vec![0u8; spl_token::state::Account::LEN];
        spl_token::state::Account {
            mint, owner, amount, delegate: COption::None, state: spl_token::state::AccountState::Initialized,
            is_native: if native { COption::Some(rent) } else { COption::None }, delegated_amount: 0, close_authority: COption::None,
        }
        .pack_into_slice(&mut data);
        self.svm.set_account(a(&address), Account { lamports: rent + if native { amount } else { 0 }, data, owner: a(&TOKEN), executable: false, rent_epoch: 0 }).unwrap();
    }
    fn balance(&self, x: Pubkey) -> u64 {
        self.svm.get_account(&a(&x)).filter(|acc| !acc.data.is_empty()).map(|acc| spl_token::state::Account::unpack(&acc.data).unwrap().amount).unwrap_or(0)
    }
    fn exists(&self, x: Pubkey) -> bool { self.svm.get_account(&a(&x)).map(|acc| acc.lamports > 0).unwrap_or(false) }
    fn vault_account(&self, venue: Pubkey, mint: Pubkey) -> Pubkey {
        self.vaults.iter().find(|(v, m, _)| *v == venue && *m == mint).map(|x| x.2).expect("the venue's account")
    }
    fn send(&mut self, ixs: &[Instruction], signers: &[&Keypair]) -> Result<(), String> {
        let payer = signers[0].pubkey();
        let tx = Transaction::new(signers, Message::new(ixs, Some(&payer)), self.svm.latest_blockhash());
        let res = self.svm.send_transaction(tx);
        self.svm.expire_blockhash();
        res.map(|_| ()).map_err(|e| format!("{:?} :: {}", e.err, e.meta.logs.join(" | ")))
    }
    fn exec_key(&self) -> Pubkey { key(&self.exec) }
    fn user_key(&self) -> Pubkey { key(&self.user) }
    fn transit(&self) -> Pubkey { transit_of(&self.user_key()) }
    /// The stolen executor's own SOL into the user's transit, in an instruction before the trade.
    fn top_up(&self, lamports: u64) -> Instruction { conv(system_instruction::transfer(&self.exec_key(), &self.transit(), lamports)) }

    // ── Budgets ──
    fn params(&self) -> BudgetParams {
        BudgetParams {
            executor: self.exec_key(), per_trade_max: SOL / 5, period_max: SOL / 2, period_secs: DAY, max_buys: 4, total_max: SOL,
            max_mcap_lamports: 150 * SOL, valid_until: self.now() + 7 * DAY, max_loss_bps: 5_000, checker: key(&self.checker), min_liquidity: 10 * SOL,
        }
    }
    fn place_with(&mut self, nonce: u64, p: BudgetParams) -> Pubkey {
        let user = self.user.insecure_clone();
        let budget = budget_pda(&key(&user), nonce);
        let metas = rektbull_orders::accounts::PlaceBudget { owner: key(&user), budget, system_program: system_program::ID }.to_account_metas(None);
        self.send(&[ix(rektbull_orders::ID, metas, rektbull_orders::instruction::PlaceBudget { nonce, p }.data())], &[&user]).unwrap();
        let i = spl_token::instruction::approve(&TOKEN, &self.user_wsol, &delegate(), &key(&user), &[], SOL).unwrap();
        self.send(&[conv(i)], &[&user]).unwrap();
        budget
    }
    fn place(&mut self) -> Pubkey {
        let p = self.params();
        self.place_with(1, p)
    }
    fn budget(&self, x: Pubkey) -> rektbull_orders::Budget { rektbull_orders::Budget::try_deserialize(&mut self.svm.get_account(&a(&x)).unwrap().data.as_slice()).unwrap() }
    fn position(&self) -> Option<rektbull_orders::Position> {
        let x = position_of(&self.user_key(), &self.coin);
        self.svm.get_account(&a(&x)).filter(|acc| acc.lamports > 0 && !acc.data.is_empty()).map(|acc| rektbull_orders::Position::try_deserialize(&mut acc.data.as_slice()).unwrap())
    }
    /// A PumpSwap buy in the coin's canonical pool, paid in wrapped SOL: the exchange takes `spend`, pays `coins`.
    fn amm_buy(&self, budget: Pubkey, amount_in: u64, spend: u64, coins: u64) -> Buy {
        let (t, v) = (self.transit(), vault(&PUMP_AMM));
        let (tw, tc) = (fixed(b"tw"), fixed(b"tc"));
        Buy {
            budget, transit_in: tw, venue: PUMP_AMM, amount_in, min_out: 1, unwrap_in: false, fee_in: Some(self.fee_wsol),
            venue_data: vd(&AMM_BUY, 0x80, spend, coins, None),
            venue_accounts: vec![w(rektbull_orders::canonical_pool(&self.coin)), w(t), w(tw), r(WSOL_MINT), w(self.vault_account(PUMP_AMM, WSOL_MINT)), w(self.vault_account(PUMP_AMM, self.coin)), r(self.coin), w(tc), r(v), r(TOKEN), r(TOKEN)],
        }
    }
    /// A pump.fun curve buy paid in native SOL (transit's wrapped SOL `transit_in`, unwrapped).
    fn curve_buy(&self, budget: Pubkey, transit_in: Pubkey, amount_in: u64, spend: u64, coins: u64) -> Buy {
        let (t, v) = (self.transit(), vault(&PUMP_FUN));
        Buy {
            budget, transit_in, venue: PUMP_FUN, amount_in, min_out: 1, unwrap_in: true, fee_in: None,
            venue_data: vd(&CURVE_BUY, 1, spend, coins, None),
            venue_accounts: vec![w(t), w(v), w(self.vault_account(PUMP_FUN, self.coin)), r(self.coin), w(fixed(b"tc")), r(TOKEN), r(system_program::ID)],
        }
    }
    fn buy_accounts(&self, b: &Buy) -> rektbull_orders::accounts::BudgetBuy {
        let (u, t) = (self.user_key(), self.transit());
        rektbull_orders::accounts::BudgetBuy {
            executor: self.exec_key(), budget: b.budget, owner: u, delegate: delegate(), transit: t, hold: hold_of(&u),
            source: self.user_wsol, input_mint: WSOL_MINT, transit_in: b.transit_in, input_token_program: TOKEN,
            output_mint: self.coin, transit_out: fixed(b"tc"), hold_out: self.hold_coin, output_token_program: TOKEN,
            position: position_of(&u, &self.coin), fee_wallet: FEE_WALLET, fee_in: b.fee_in, venue: b.venue, system_program: system_program::ID,
        }
    }
    fn open_transit_accounts(&mut self, transit_in: Pubkey, in_mint: Pubkey) {
        let t = self.transit();
        if !self.exists(transit_in) { self.token_account_at(transit_in, in_mint, t, 0); }
        let (tw, tc) = (fixed(b"tw"), fixed(b"tc"));
        if !self.exists(tw) { self.token_account_at(tw, WSOL_MINT, t, 0); }
        if !self.exists(tc) { self.token_account_at(tc, self.coin, t, 0); }
    }
    fn buy_with(&mut self, b: &Buy, before: Vec<Instruction>) -> Result<(), String> {
        self.open_transit_accounts(b.transit_in, WSOL_MINT);
        self.open_hold();
        let mut metas = self.buy_accounts(b).to_account_metas(None);
        metas.extend(b.venue_accounts.iter().cloned());
        let data = rektbull_orders::instruction::BudgetBuy { amount_in: b.amount_in, min_out: b.min_out, unwrap_in: b.unwrap_in, venue_data: b.venue_data.clone() }.data();
        let mut ixs = before;
        ixs.push(ix(rektbull_orders::ID, metas, data));
        let exec = self.exec.insecure_clone();
        self.send(&ixs, &[&exec])
    }
    fn buy(&mut self, b: &Buy) -> Result<(), String> { self.buy_with(b, vec![]) }
    /// The hold's associated account for the coin (a sell-out closes it; the trade service opens it again).
    fn open_hold(&mut self) {
        let (h, owner, coin) = (self.hold_coin, hold_of(&self.user_key()), self.coin);
        if !self.exists(h) { self.token_account_at(h, coin, owner, 0); }
    }
    /// The usual honest buy: 0.1 SOL (0.099 to the exchange, 0.001 fee) for a million tokens, a 100 SOL market cap.
    fn honest_amm(&mut self, budget: Pubkey) {
        let b = self.amm_buy(budget, SOL / 10, 99 * SOL / 1000, COINS);
        self.buy(&b).unwrap();
    }
    /// A PumpSwap sale of `amount` from the hold, the exchange paying `out` of wrapped SOL to `to`.
    fn amm_sell(&self, amount: u64, out: u64, to: Pubkey) -> Sell {
        let (t, v) = (self.transit(), vault(&PUMP_AMM));
        let tc = fixed(b"tc");
        Sell {
            hold_in: self.hold_coin, transit_wsol: Some(fixed(b"tw")), venue: PUMP_AMM, amount, min_out: 1,
            venue_data: vd(&AMM_SELL, 0x80, amount, out, None),
            // [pool][trader, from, in_mint, vault_in, vault_out, out_mint, to, vault, programs]
            venue_accounts: vec![w(rektbull_orders::canonical_pool(&self.coin)), w(t), w(tc), r(self.coin), w(self.vault_account(PUMP_AMM, self.coin)), w(self.vault_account(PUMP_AMM, WSOL_MINT)), r(WSOL_MINT), w(to), r(v), r(TOKEN), r(TOKEN)],
        }
    }
    fn sell_with(&mut self, x: &Sell, before: Vec<Instruction>) -> Result<(), String> {
        let (u, t) = (self.user_key(), self.transit());
        self.open_transit_accounts(fixed(b"tc"), self.coin);
        let mut metas = rektbull_orders::accounts::BudgetSell {
            executor: self.exec_key(), position: position_of(&u, &self.coin), owner: u, hold: hold_of(&u), transit: t, mint: self.coin,
            hold_in: x.hold_in, transit_in: fixed(b"tc"), token_program: TOKEN, transit_wsol: x.transit_wsol, wsol_token_program: x.transit_wsol.map(|_| TOKEN),
            fee_wallet: FEE_WALLET, payer: self.exec_key(), venue: x.venue, system_program: system_program::ID,
        }
        .to_account_metas(None);
        metas.extend(x.venue_accounts.iter().cloned());
        let data = rektbull_orders::instruction::BudgetSell { amount: x.amount, min_out: x.min_out, venue_data: x.venue_data.clone() }.data();
        let mut ixs = before;
        ixs.push(ix(rektbull_orders::ID, metas, data));
        let exec = self.exec.insecure_clone();
        self.send(&ixs, &[&exec])
    }
    fn withdraw(&mut self, hold_account: Pubkey, to: Pubkey, payer: Option<Pubkey>) -> Result<(), String> {
        let user = self.user.insecure_clone();
        let owner = key(&user);
        let metas = rektbull_orders::accounts::WithdrawPosition {
            owner, hold: hold_of(&owner), mint: self.coin, hold_account, owner_account: to, token_program: TOKEN,
            position: position_of(&owner, &self.coin), payer,
        }
        .to_account_metas(None);
        self.send(&[ix(rektbull_orders::ID, metas, rektbull_orders::instruction::WithdrawPosition {}.data())], &[&user])
    }

    // ── DEX venues (dex_buy, dex_sell) on the world's real pool ──
    fn dex_prefix(&self) -> Vec<AnchorMeta> {
        let mut v = vec![r(system_program::ID); self.p.pool_index];
        v.push(w(self.p.pool));
        v
    }
    fn dex_data(&self, x: u64, y: u64) -> Vec<u8> { vd(&self.p.swap_id, 0x40, x, y, Some(self.p.pool_index as u8 + 1)) }
    fn dex_buy_of(&self, budget: Pubkey, amount: u64, spend: u64, coins: u64) -> Trade {
        let mut accs = self.dex_prefix();
        accs.extend([w(self.transit()), w(fixed(b"tw")), r(WSOL_MINT), w(self.p.wsol_vault), w(self.vault_account(self.p.venue, self.coin)), r(self.coin), w(fixed(b"tc")), r(vault(&self.p.venue)), r(TOKEN), r(TOKEN)]);
        Trade { target: budget, amount, min_out: 1, deadline: self.now() + 300, venue_data: self.dex_data(spend, coins), venue_accounts: accs }
    }
    /// A sale of `amount` coins; the exchange pays `out` of wrapped SOL to `to` (transit's wrapped-SOL account, honestly).
    fn dex_sell_of(&self, amount: u64, out: u64, to: Pubkey) -> Trade {
        let mut accs = self.dex_prefix();
        accs.extend([w(self.transit()), w(fixed(b"tc")), r(self.coin), w(self.vault_account(self.p.venue, self.coin)), w(self.p.wsol_vault), r(WSOL_MINT), w(to), r(vault(&self.p.venue)), r(TOKEN), r(TOKEN)]);
        Trade { target: position_of(&self.user_key(), &self.coin), amount, min_out: 1, deadline: self.now() + 300, venue_data: self.dex_data(amount, out), venue_accounts: accs }
    }
    fn signed(&self, t: &Trade, sell: bool, seq: u64) -> (Instruction, [u8; 32]) {
        let msg: [u8; CHECK_LEN] = check_message(&t.target, &self.coin, &self.p.venue, &self.p.pool, sell, t.amount, t.min_out, seq, t.deadline);
        let sig = self.checker.sign_message(&msg);
        (ed25519_ix(&key(&self.checker), sig.as_ref(), &msg), digest(&msg))
    }
    /// The dex_buy instruction for `t`, its record at `check`.
    fn dex_buy_ix(&self, t: &Trade, check: [u8; 32]) -> Instruction { self.dex_buy_ix_via(t, check, fixed(b"tw"), fixed(b"tc")) }
    /// The same through transit's accounts `tw` (wrapped SOL in) and `tc` (coins out), for several trades in one
    /// transaction (each closes its emptied accounts).
    fn dex_buy_ix_via(&self, t: &Trade, check: [u8; 32], tw: Pubkey, tc: Pubkey) -> Instruction {
        let b = Buy { budget: t.target, transit_in: tw, venue: self.p.venue, amount_in: t.amount, min_out: t.min_out, unwrap_in: false, fee_in: Some(self.fee_wsol), venue_data: vec![], venue_accounts: vec![] };
        let mut accounts = self.buy_accounts(&b);
        accounts.transit_out = tc;
        let mut metas = rektbull_orders::accounts::DexBuy { buy: accounts, instructions: INSTRUCTIONS, used: used_at(&check), system_program: system_program::ID }.to_account_metas(None);
        metas.extend(t.venue_accounts.iter().map(|m| {
            let k = if m.pubkey == fixed(b"tw") { tw } else if m.pubkey == fixed(b"tc") { tc } else { m.pubkey };
            AnchorMeta { pubkey: k, ..m.clone() }
        }));
        let data = rektbull_orders::instruction::DexBuy { amount_in: t.amount, min_out: t.min_out, deadline: t.deadline, venue_data: t.venue_data.clone(), check }.data();
        ix(rektbull_orders::ID, metas, data)
    }
    fn dex_buy_with(&mut self, t: &Trade, before: Vec<Instruction>) -> Result<(), String> {
        self.open_transit_accounts(fixed(b"tw"), WSOL_MINT);
        self.open_hold();
        let seq = self.budget(t.target).total_used;
        let (check_ix, check) = self.signed(t, false, seq);
        let mut ixs = before;
        ixs.push(check_ix);
        ixs.push(self.dex_buy_ix(t, check));
        let exec = self.exec.insecure_clone();
        self.send(&ixs, &[&exec])
    }
    fn dex_sell_with(&mut self, t: &Trade, before: Vec<Instruction>) -> Result<(), String> {
        self.open_transit_accounts(fixed(b"tc"), self.coin);
        let (u, tr) = (self.user_key(), self.transit());
        let seq = self.position().map(|p| p.amount).unwrap_or(0);
        let (check_ix, check) = self.signed(t, true, seq);
        let sell = rektbull_orders::accounts::BudgetSell {
            executor: self.exec_key(), position: t.target, owner: u, hold: hold_of(&u), transit: tr, mint: self.coin,
            hold_in: self.hold_coin, transit_in: fixed(b"tc"), token_program: TOKEN, transit_wsol: Some(fixed(b"tw")), wsol_token_program: Some(TOKEN),
            fee_wallet: FEE_WALLET, payer: self.exec_key(), venue: self.p.venue, system_program: system_program::ID,
        };
        let mut metas = rektbull_orders::accounts::DexSell { sell, instructions: INSTRUCTIONS, used: used_at(&check), system_program: system_program::ID }.to_account_metas(None);
        metas.extend(t.venue_accounts.iter().cloned());
        let data = rektbull_orders::instruction::DexSell { amount: t.amount, min_out: t.min_out, deadline: t.deadline, venue_data: t.venue_data.clone(), check }.data();
        let mut ixs = before;
        ixs.push(check_ix);
        ixs.push(ix(rektbull_orders::ID, metas, data));
        let exec = self.exec.insecure_clone();
        self.send(&ixs, &[&exec])
    }

    // ── Orders ──
    /// The user's sell order: `amount` coins for at least `min_out` SOL (native), filled by the executor.
    fn sell_order(&mut self, amount: u64, min_out: u64) -> Pubkey {
        let user = self.user.insecure_clone();
        let u = key(&user);
        // The user holds the coins (set directly) and approves the delegate for them.
        self.token_account_at(self.user_coin, self.coin, u, amount);
        let p = OrderParams { executor: self.exec_key(), input_mint: self.coin, output_mint: WSOL_MINT, output_native: true, amount_in: amount, min_amount_out: min_out, valid_after: 0, valid_until: self.now() + DAY };
        let order = order_pda(&u, 1);
        let metas = rektbull_orders::accounts::PlaceOrder { owner: u, order, system_program: system_program::ID }.to_account_metas(None);
        self.send(&[ix(rektbull_orders::ID, metas, rektbull_orders::instruction::PlaceOrder { nonce: 1, p }.data())], &[&user]).unwrap();
        let i = spl_token::instruction::approve(&TOKEN, &self.user_coin, &delegate(), &u, &[], amount).unwrap();
        self.send(&[conv(i)], &[&user]).unwrap();
        order
    }
    /// A fill of the sell order through the stand-in at Jupiter's address: it takes `amount` and pays `sol_out` of
    /// native SOL to `to` (transit, honestly).
    fn fill_sale_with(&mut self, order: Pubkey, amount: u64, sol_out: u64, to: Pubkey, before: Vec<Instruction>) -> Result<(), String> {
        let (u, t, tc) = (self.user_key(), self.transit(), fixed(b"tc"));
        if !self.exists(tc) { self.token_account_at(tc, self.coin, t, 0); }
        let mut metas = rektbull_orders::accounts::Fill {
            executor: self.exec_key(), order, owner: u, delegate: delegate(), transit: t, source: self.user_coin, input_mint: self.coin,
            transit_in: tc, input_token_program: TOKEN, output_mint: None, transit_out: None, owner_out: None, output_token_program: None,
            fee_wallet: FEE_WALLET, fee_in: None, fee_out: None, venue: JUPITER_V6, system_program: system_program::ID,
        }
        .to_account_metas(None);
        metas.extend([w(t), w(tc), r(self.coin), w(self.vault_account(JUPITER_V6, self.coin)), w(vault(&JUPITER_V6)), w(to), r(TOKEN), r(system_program::ID)]);
        let data = rektbull_orders::instruction::Fill { amount_in: amount, unwrap_in: false, venue_data: vd(&ROUTE, 2, amount, sol_out, None) }.data();
        let mut ixs = before;
        ixs.push(ix(rektbull_orders::ID, metas, data));
        let exec = self.exec.insecure_clone();
        self.send(&ixs, &[&exec])
    }
}

// ═══ SO2-1 (Low): a SOL output counts SOL that was in transit before the exchange call ═══
//
// swap() pays the owner "everything transit now holds" and measures `delivered` as the owner's SOL rise. SOL put into
// transit by an earlier instruction of the same transaction counts. A stolen executor key: [transfer the user's minimum
// (or the floor) from itself to transit] + [fill/sell, the exchange paying the real proceeds to the attacker]. Token
// outputs were fixed for the same thing in the third AI audit (F-2: only what the exchange paid in counts); SOL outputs
// weren't. Each test asserts that the sale is refused, and fails today.

#[test]
fn so2_1_an_orders_sale_paying_someone_else_is_refused_even_with_transit_topped_up() {
    let mut wd = World::new("orca_whirlpool");
    // The user's stop-loss: a million coins for at least 0.99 SOL (worth 2 SOL now).
    let order = wd.sell_order(COINS, 99 * SOL / 100);
    // Without a top-up, an exchange paying someone else fails (orders.rs an_exchange_paying_someone_else_is_refused).
    fails(wd.fill_sale_with(order, COINS, 2 * SOL, wd.thief, vec![]), "BelowLimit");
    let (user0, thief0) = (wd.lamports(wd.user_key()), wd.lamports(wd.thief));
    // The stolen key tops transit up with exactly the user's minimum (before the 1% fee) and sends the proceeds away.
    let top = wd.top_up(SOL);
    let res = wd.fill_sale_with(order, COINS, 2 * SOL, wd.thief, vec![top]);
    assert!(
        res.is_err(),
        "SO2-1: the fill went through. The exchange paid the attacker {} lamports for the user's coins; the user got {} \
         lamports (the attacker's own top-up less the fee, plus the order's rent), which met their minimum",
        wd.lamports(wd.thief) - thief0,
        wd.lamports(wd.user_key()) - user0
    );
}

#[test]
fn so2_1_a_budget_sale_paying_someone_else_is_refused_even_with_transit_topped_up() {
    let mut wd = World::new("orca_whirlpool");
    let budget = wd.place();
    wd.honest_amm(budget); // 0.1 SOL for a million coins: the floor of a sale of all of them is 0.05 SOL (max_loss 50%)
    // Paying the thief, with no top-up: refused.
    let x = wd.amm_sell(COINS, SOL / 5, wd.thief_wsol);
    fails(wd.sell_with(&x, vec![]), "BelowLimit|BelowFloor");
    let user0 = wd.lamports(wd.user_key());
    // The executor key alone (budget_sell needs no checker): the floor from itself, the 0.2 SOL to its own account.
    let top = wd.top_up(SOL / 20 * 100 / 99 + 1);
    let res = wd.sell_with(&x, vec![top]);
    assert!(
        res.is_err(),
        "SO2-1: the budget sale went through. The exchange paid the attacker {} lamports of wrapped SOL for the \
         position; the owner got {} lamports (the floor, from the attacker's top-up); position left: {:?}",
        wd.balance(wd.thief_wsol),
        wd.lamports(wd.user_key()) - user0,
        wd.position().map(|p| p.amount)
    );
}

#[test]
fn so2_1_a_checked_dex_sale_paying_someone_else_is_refused_even_with_transit_topped_up() {
    let mut wd = World::new("orca_whirlpool");
    let budget = wd.place();
    let t = wd.dex_buy_of(budget, SOL / 10, 99 * SOL / 1000, COINS);
    wd.dex_buy_with(&t, vec![]).unwrap();
    // The checker (honest) signs a sale of everything at no less than 0.097 SOL: its price is 0.1, less 3%.
    let mut s = wd.dex_sell_of(COINS, SOL / 10, wd.thief_wsol);
    s.min_out = 97 * SOL / 1000;
    let user0 = wd.lamports(wd.user_key());
    // The executor tops transit up to the signed least out and has the pool pay the real 0.1 SOL to itself.
    let top = wd.top_up(98 * SOL / 1000 + 1);
    let res = wd.dex_sell_with(&s, vec![top]);
    assert!(
        res.is_err(),
        "SO2-1: the checked sale went through. The pool paid the attacker {} lamports; the owner got {} lamports, \
         the attacker's top-up less the fee, which met the checker's least out",
        wd.balance(wd.thief_wsol),
        wd.lamports(wd.user_key()) - user0
    );
}

// ═══ SO2-1 with SO2-2: the proceeds parked in transit, then paid to the executor's own address ═══
//
// Where an exchange only pays the trader's own accounts, the proceeds can still be parked in a wrapped-SOL account of
// transit's that isn't the sale's `transit_wsol` (N-4), with the owner topped up to the floor (SO2-1). A later curve buy
// naming that account as its `transit_in` sends its whole balance above `amount_in` to the executor as "rent" (SO2-2).
// Asserts that the executor's address gets back only the rent of the accounts it opened; fails today.

#[test]
fn so2_1_2_parked_sale_proceeds_never_reach_the_executor() {
    let mut wd = World::new("orca_whirlpool");
    let budget = wd.place();
    wd.honest_amm(budget);
    let parked = fixed(b"parked");
    let t = wd.transit();
    wd.token_account_at(parked, WSOL_MINT, t, 0); // transit's other wrapped-SOL account (opened by the executor)
    let user0 = wd.lamports(wd.user_key());
    // 1. The sale: the exchange pays 0.2 SOL into the parked account; the owner gets the floor from the executor.
    let x = wd.amm_sell(COINS, SOL / 5, parked);
    let top = wd.top_up(SOL / 20 * 100 / 99 + 1);
    if wd.sell_with(&x, vec![top]).is_err() {
        return; // SO2-1 fixed: a sale paying elsewhere is refused, topped up or not
    }
    let user_got = wd.lamports(wd.user_key()) - user0;
    assert_eq!(wd.balance(parked), SOL / 5, "the proceeds sit in transit's other account");
    // 2. A curve buy for the owner, unwrapping the parked account: everything above its amount_in goes to the executor.
    let exec0 = wd.lamports(wd.exec_key());
    let b = wd.curve_buy(budget, parked, SOL / 10, 98 * SOL / 1000, COINS);
    wd.buy(&b).unwrap();
    let gain = wd.lamports(wd.exec_key()) as i128 - exec0 as i128;
    let rents = 2 * wd.token_rent() as i128; // the parked account's and transit's coin account's
    assert!(
        gain <= rents,
        "SO2-1/SO2-2: the owner's coins sold for 0.2 SOL; the owner got {user_got} lamports (the floor, from the \
         attacker); then a curve buy's unwrap paid the executor's address {gain} lamports net (rent owed: {rents} at most)"
    );
}

// ═══ SO2-2 (Info): a curve buy's unwrap pays the executor more than the account's rent ═══

#[test]
fn so2_2_wrapped_sol_already_in_transits_account_goes_to_the_owner_not_the_executor() {
    let mut wd = World::new("orca_whirlpool");
    let budget = wd.place();
    // Half a SOL sits in transit's wrapped-SOL account (a gift, a mistaken transfer, or parked proceeds).
    let tw = fixed(b"tw");
    let t = wd.transit();
    wd.token_account_at(tw, WSOL_MINT, t, SOL / 2);
    let rents = 2 * wd.token_rent() as i128;
    let (exec0, user0) = (wd.lamports(wd.exec_key()), wd.lamports(wd.user_key()));
    let b = wd.curve_buy(budget, tw, SOL / 10, 98 * SOL / 1000, COINS);
    wd.buy(&b).unwrap();
    let exec_gain = wd.lamports(wd.exec_key()) as i128 - exec0 as i128;
    let user_gain = wd.lamports(wd.user_key()) as i128 - user0 as i128;
    assert!(
        exec_gain <= rents,
        "SO2-2: the executor got {exec_gain} lamports net from the buy (the rent of the two accounts it opened is {rents}); \
         the half SOL that was in transit's account went to it, not to the owner (whose SOL rose by {user_gain})"
    );
}

#[test]
fn so2_2_a_curve_buy_cant_spend_the_wrapped_sol_already_in_transit() {
    // CodeRabbit on the SO2-2 fix: once that SOL stays in transit, the venue mustn't spend it (on the coin or on the
    // fee), or a position's cost would include SOL the budget never counted.
    let mut wd = World::new("orca_whirlpool");
    let budget = wd.place();
    let tw = fixed(b"tw");
    let t = wd.transit();
    wd.token_account_at(tw, WSOL_MINT, t, SOL / 2);
    // The venue uses all of amount_in, so the fee could only come from the half SOL that was there.
    let all = wd.curve_buy(budget, tw, SOL / 10, SOL / 10, COINS);
    fails(wd.buy(&all), "NoRoomForFee");
    // Or more than amount_in.
    let more = wd.curve_buy(budget, tw, SOL / 10, SOL / 5, COINS);
    fails(wd.buy(&more), "NoRoomForFee");
    // Within amount_in, fee included, it goes through, and the half SOL reaches the owner.
    let user0 = wd.lamports(wd.user_key());
    let ok = wd.curve_buy(budget, tw, SOL / 10, 98 * SOL / 1000, COINS);
    wd.buy(&ok).unwrap();
    assert!(wd.lamports(wd.user_key()) >= user0 + SOL / 2, "the SOL that was in transit didn't reach the owner");
}

// ═══ SO2-3 (Info): dex_sell has no min_liquidity check ═══

#[test]
fn info_so2_3_a_dex_sale_needs_no_min_liquidity_a_buy_does() {
    let mut wd = World::new("raydium_cpmm");
    let budget = wd.place(); // min_liquidity: 10 SOL
    let t = wd.dex_buy_of(budget, SOL / 10, 99 * SOL / 1000, COINS);
    wd.dex_buy_with(&t, vec![]).unwrap();
    // The pool's wrapped-SOL vault falls to 1 SOL: a buy is refused there, a sale isn't.
    let v = vault(&wd.p.venue);
    let wsol_vault = wd.p.wsol_vault;
    wd.token_account_at(wsol_vault, WSOL_MINT, v, SOL);
    let t = wd.dex_buy_of(budget, SOL / 10, 99 * SOL / 1000, COINS);
    fails(wd.dex_buy_with(&t, vec![]), "ThinPool");
    let s = wd.dex_sell_of(COINS, SOL / 10, fixed(b"tw"));
    wd.dex_sell_with(&s, vec![]).expect("today a sale in a pool under the budget's min_liquidity goes through");
    assert!(wd.position().is_none());
}

// ═══ SO2-4 (Info): a withdrawal moves only the hold account it names, and closes the position anyway ═══

#[test]
fn info_so2_4_a_withdrawal_naming_another_hold_account_closes_the_position_the_coins_stay_withdrawable() {
    let mut wd = World::new("orca_whirlpool");
    let budget = wd.place();
    wd.honest_amm(budget);
    // Any token account for the coin with the hold as its owner (here, an empty one).
    let u = wd.user_key();
    let other = wd.token_account(wd.coin, hold_of(&u), 0);
    let exec = wd.exec_key();
    wd.withdraw(other, wd.user_coin, Some(exec)).unwrap();
    assert!(wd.position().is_none(), "the position closed");
    assert_eq!(wd.balance(wd.hold_coin), COINS, "the position's coins are still in the hold's associated account");
    assert_eq!(wd.balance(wd.user_coin), 0, "nothing came out");
    // They come out with a second withdrawal (no position now, so no payer needed).
    wd.withdraw(wd.hold_coin, wd.user_coin, None).unwrap();
    assert_eq!(wd.balance(wd.user_coin), COINS);
}

// ═══ SO2-5 (High): a stolen executor key can freeze every position's coins in the owners' holds ═══
//
// withdraw_position sends two rents to the position's payer (the executor's address): the emptied hold account's,
// through the Token program (close_if_empty, a CPI), and then the position's, written directly (close_program_account).
// The runtime doesn't copy a CPI's changes to an executable account back into the caller's view of it (Agave 4.3.2,
// program-runtime cpi.rs: "if callee_account.is_executable() { // Use the known account"), so the direct write starts
// from the old balance, the hold account's rent goes missing and the instruction fails (UnbalancedInstruction). Older
// runtimes refused any lamport change to an executable account outright. A stolen executor key empties its own address
// and deploys a program at it (it signs the program account's creation): from then on, every position it opened can't
// be withdrawn, and no other instruction moves the hold's coins. Asserts the withdrawal works; fails today.

#[test]
fn so2_5_the_owners_withdrawal_isnt_blocked_by_a_program_at_the_payers_address() {
    let mut wd = World::new("orca_whirlpool");
    let budget = wd.place();
    wd.honest_amm(budget);
    let exec = wd.exec_key();
    // The executor's address becomes a program (as `solana program deploy --program-id` with the executor's key does).
    wd.svm.add_program_from_file(a(&exec), deploy("mock_venue")).unwrap();
    assert!(wd.svm.get_account(&a(&exec)).unwrap().executable, "the payer's address is now a program");
    let res = wd.withdraw(wd.hold_coin, wd.user_coin, Some(exec));
    // Nothing the owner can pass instead gets the coins out: the payer must be the position's, and naming another
    // (empty) hold account closes that one the same way.
    let other = wd.token_account(wd.coin, hold_of(&wd.user_key()), 0);
    let res_other = wd.withdraw(other, wd.user_coin, Some(exec));
    let res_no_payer = wd.withdraw(wd.hold_coin, wd.user_coin, None);
    assert!(
        res.is_ok(),
        "SO2-5: the owner's withdrawal failed: {res:?}\n  naming another hold account: {res_other:?}\n  with no payer: \
         {res_no_payer:?}\n  the position's {} coins stay in the hold, which nothing else can move",
        wd.balance(wd.hold_coin)
    );
    assert_eq!(wd.balance(wd.user_coin), COINS);
}

// ═══ Checked and held ═══

/// A stolen executor key can't block withdraw_position by emptying the position's payer (its own address): the rents
/// credited there are above the rent-exempt minimum of an empty account.
#[test]
fn holds_the_owners_withdrawal_isnt_blocked_by_an_empty_payer() {
    let mut wd = World::new("orca_whirlpool");
    let budget = wd.place();
    wd.honest_amm(budget);
    let exec = wd.exec_key();
    wd.svm.set_account(a(&exec), Account { lamports: 0, data: vec![], owner: a(&system_program::ID), executable: false, rent_epoch: 0 }).unwrap();
    wd.withdraw(wd.hold_coin, wd.user_coin, Some(exec)).unwrap();
    assert_eq!(wd.balance(wd.user_coin), COINS, "the coins reached the owner");
    assert!(wd.position().is_none() && !wd.exists(wd.hold_coin), "the position and the emptied hold account closed");
    assert!(wd.lamports(exec) > 0, "their rent went to the payer's address");
}

/// F-2 holds for token outputs: a buy whose exchange pays someone else is refused even when transit's coin account and
/// transit itself were topped up first (only what the exchange paid into transit during the call counts).
#[test]
fn holds_a_buy_paying_someone_else_is_refused_even_with_transit_topped_up() {
    let mut wd = World::new("orca_whirlpool");
    let budget = wd.place();
    let thief_coin = wd.token_account(wd.coin, wd.thief, 0);
    let mut b = wd.amm_buy(budget, SOL / 10, 99 * SOL / 1000, COINS);
    b.venue_accounts[7] = w(thief_coin); // the exchange pays the coins to the thief
    b.min_out = COINS;
    wd.open_transit_accounts(fixed(b"tw"), WSOL_MINT);
    let t = wd.transit();
    wd.token_account_at(fixed(b"tc"), wd.coin, t, COINS); // transit's coin account already holds as many
    let top = wd.top_up(SOL);
    fails(wd.buy_with(&b, vec![top]), "BelowLimit");
    assert_eq!(wd.balance(wd.hold_coin), 0);
}

/// Stray SOL in transit before a curve buy goes to the owner (not the executor), and wrapped SOL already in a PumpSwap
/// buy's input account goes back to the owner's source; the position's cost is what the exchange used plus the fee.
#[test]
fn holds_stray_sol_goes_to_the_owner_and_the_cost_is_what_was_used() {
    let mut wd = World::new("orca_whirlpool");
    let budget = wd.place();
    let t = wd.transit();
    let rents = 2 * wd.token_rent();
    // Stray SOL in transit (anyone can send it).
    wd.set_lamports(t, SOL / 4);
    let (exec0, user0) = (wd.lamports(wd.exec_key()), wd.lamports(wd.user_key()));
    let b = wd.curve_buy(budget, fixed(b"tw"), SOL / 10, 98 * SOL / 1000, COINS);
    wd.buy(&b).unwrap();
    let fee = rektbull_orders::fee_on_used(98 * SOL / 1000);
    assert_eq!(wd.lamports(wd.user_key()) - user0, SOL / 4 + SOL / 10 - 98 * SOL / 1000 - fee, "the stray SOL and the unused SOL to the owner");
    assert!(wd.lamports(wd.exec_key()) <= exec0 + rents, "the executor got back at most its accounts' rent");
    assert_eq!(wd.position().unwrap().cost, 98 * SOL / 1000 + fee);
    // Wrapped SOL already in a PumpSwap buy's input account: back to the owner's source; the cost counts what was used.
    let tw = fixed(b"tw");
    wd.token_account_at(tw, WSOL_MINT, t, SOL / 4);
    let src0 = wd.balance(wd.user_wsol);
    let b = wd.amm_buy(budget, SOL / 10, 99 * SOL / 1000, COINS);
    wd.buy(&b).unwrap();
    assert_eq!(wd.balance(wd.user_wsol), src0 + SOL / 4 - SOL / 10, "0.1 left the owner; the stray quarter came back to them");
    assert_eq!(wd.position().unwrap().cost, 98 * SOL / 1000 + fee + SOL / 10, "the cost counts what the exchange used, plus the fee");
}

/// One checker signature authorises one trade, even inside one transaction: a second dex_buy right after the first has
/// no Ed25519 instruction just before it; two signatures in a row before two trades fail; each signature just before
/// its own trade buys twice.
#[test]
fn holds_one_checker_signature_is_one_trade_even_in_one_transaction() {
    let mut wd = World::new("raydium_cpmm");
    let budget = wd.place();
    let t = wd.transit();
    let (tw1, tc1, tw2, tc2) = (fixed(b"tw1"), fixed(b"tc1"), fixed(b"tw2"), fixed(b"tc2"));
    let coin = wd.coin;
    for (x, m) in [(tw1, WSOL_MINT), (tc1, coin), (tw2, WSOL_MINT), (tc2, coin)] { wd.token_account_at(x, m, t, 0); }
    let t1 = wd.dex_buy_of(budget, SOL / 10, 99 * SOL / 1000, COINS);
    let (c1, h1) = wd.signed(&t1, false, 0);
    let exec = wd.exec.insecure_clone();
    // The same trade twice after one signature (the second through other accounts): the second has no check before it.
    let res = wd.send(&[c1.clone(), wd.dex_buy_ix_via(&t1, h1, tw1, tc1), wd.dex_buy_ix_via(&t1, h1, tw2, tc2)], &[&exec]);
    fails(res, "NotChecked|already in use");
    // The next trade signed for the next sequence number, both signatures first: the first trade's check isn't just before it.
    let (c2, h2) = wd.signed(&t1, false, SOL / 10);
    let res = wd.send(&[c1.clone(), c2.clone(), wd.dex_buy_ix_via(&t1, h1, tw1, tc1), wd.dex_buy_ix_via(&t1, h2, tw2, tc2)], &[&exec]);
    fails(res, "NotChecked");
    assert_eq!(wd.budget(budget).total_used, 0);
    // Each signature just before its own trade: both go through, in one transaction.
    wd.open_hold();
    wd.send(&[c1, wd.dex_buy_ix_via(&t1, h1, tw1, tc1), c2, wd.dex_buy_ix_via(&t1, h2, tw2, tc2)], &[&exec]).unwrap();
    assert_eq!(wd.budget(budget).total_used, SOL / 5);
    assert_eq!(wd.balance(wd.hold_coin), 2 * COINS);
}

/// SOL sent ahead to the address of a signature's once-only record, or of a position, doesn't block the trade or the
/// withdrawal (Anchor's init tops up an account that already holds lamports).
#[test]
fn holds_lamports_sent_ahead_to_a_record_or_a_position_block_nothing() {
    let mut wd = World::new("raydium_cpmm");
    let budget = wd.place();
    let t = wd.dex_buy_of(budget, SOL / 10, 99 * SOL / 1000, COINS);
    let (_, h) = wd.signed(&t, false, 0);
    let (record, position) = (used_at(&h), position_of(&wd.user_key(), &wd.coin));
    wd.set_lamports(record, 1_000_000);
    wd.set_lamports(position, 1_000_000);
    wd.dex_buy_with(&t, vec![]).unwrap();
    assert!(wd.position().is_some());
    let exec = wd.exec_key();
    wd.withdraw(wd.hold_coin, wd.user_coin, Some(exec)).unwrap();
    assert_eq!(wd.balance(wd.user_coin), COINS);
}

/// A stranger can't make a sale fail or skim it: coins parked in transit's coin account, wrapped SOL in its wrapped-SOL
/// account and SOL in transit only add to what reaches the owner (and the parked coins end in the owner's hold).
#[test]
fn holds_a_strangers_gifts_to_transit_neither_block_nor_skim_a_sale() {
    let mut wd = World::new("orca_whirlpool");
    let budget = wd.place();
    wd.honest_amm(budget);
    let t = wd.transit();
    wd.token_account_at(fixed(b"tc"), wd.coin, t, 5 * COINS);
    wd.token_account_at(fixed(b"tw"), WSOL_MINT, t, SOL / 100);
    wd.set_lamports(t, SOL / 100);
    let user0 = wd.lamports(wd.user_key());
    let x = wd.amm_sell(COINS, SOL / 5, fixed(b"tw"));
    wd.sell_with(&x, vec![]).unwrap();
    let got = wd.lamports(wd.user_key()) - user0;
    assert_eq!(got, (SOL / 5 + SOL / 50) - (SOL / 5 + SOL / 50) / 100, "the sale and the gifts, less 1%");
    assert!(wd.position().is_none(), "sold out");
    assert_eq!(wd.balance(wd.hold_coin), 5 * COINS, "the parked coins ended in the owner's hold");
}

/// The checker's message names the venue and the coin: a signature for another venue or another coin never trades
/// (spot checks beyond dex.rs, which covers the pool, side, amount, signer, offsets and deadline).
#[test]
fn holds_a_signature_for_another_venue_or_coin_never_trades() {
    let mut wd = World::new("raydium_cpmm");
    let budget = wd.place();
    wd.open_transit_accounts(fixed(b"tw"), WSOL_MINT);
    let t = wd.dex_buy_of(budget, SOL / 10, 99 * SOL / 1000, COINS);
    let exec = wd.exec.insecure_clone();
    for (venue, coin) in [(rektbull_orders::ORCA_WHIRLPOOL, wd.coin), (wd.p.venue, Pubkey::new_unique())] {
        let msg = check_message(&budget, &coin, &venue, &wd.p.pool, false, t.amount, t.min_out, 0, t.deadline);
        let sig = wd.checker.sign_message(&msg);
        let h = digest(&msg);
        fails(wd.send(&[ed25519_ix(&key(&wd.checker), sig.as_ref(), &msg), wd.dex_buy_ix(&t, h)], &[&exec]), "NotChecked");
    }
    wd.dex_buy_with(&t, vec![]).unwrap();
}

/// A budget sale's minimum and floor are measured on what reached the owner: pump.fun's curve paying the SOL to transit
/// (natively) and PumpSwap paying wrapped SOL into transit's account both reach the owner in full, less 1%.
#[test]
fn holds_honest_sales_pay_the_owner_in_full() {
    let mut wd = World::new("orca_whirlpool");
    let budget = wd.place();
    wd.honest_amm(budget);
    let user0 = wd.lamports(wd.user_key());
    let x = wd.amm_sell(COINS / 2, SOL / 10, fixed(b"tw"));
    wd.sell_with(&x, vec![]).unwrap();
    assert_eq!(wd.lamports(wd.user_key()) - user0, SOL / 10 - SOL / 1000);
    assert_eq!(wd.lamports(wd.transit()), 0, "transit holds nothing");
    // Below the floor (0.025 SOL for the other half): refused.
    let x = wd.amm_sell(COINS / 2, SOL / 40, fixed(b"tw"));
    fails(wd.sell_with(&x, vec![]), "BelowFloor");
}
