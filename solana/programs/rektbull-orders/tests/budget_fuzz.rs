//! Stateful fuzzing of budgets (docs/SECURITY_SCANNING.md, "Solana program"): random runs of buys, sales, time, the
//! owner's cancels and withdrawals, and what a stranger or a hacked executor might try, on a blank Solana chain
//! (LiteSVM) running the compiled program (`cargo build-sbf --arch v0` first) with the stand-in exchange. A model
//! written from docs/BUDGET_ORDERS.md, not from the program, says what each step must do: whether it goes through, and
//! what it moves. Every step is checked against it, and after every step the limits (per trade, per period in amount
//! and count, total, the end date, the market-cap ceiling on what was paid, the exit floor) and the owner's rights (the
//! coins only to their hold or their wallet, cancel and withdraw never blocked) are checked on what the chain holds.
//! `RB_FUZZ_RUNS` (default 24) runs of `RB_FUZZ_STEPS` (default 120) steps; `RB_FUZZ_SEED` replays one run.

use anchor_lang::prelude::{AccountMeta as AnchorMeta, Pubkey};
use anchor_lang::solana_program::{program_option::COption, program_pack::Pack, system_program};
use anchor_lang::{AccountDeserialize, InstructionData, ToAccountMetas};
use anchor_spl::token::spl_token;
use litesvm::LiteSVM;
use rektbull_orders::{BudgetParams, BUDGET_SEED, DELEGATE_SEED, FEE_WALLET, HOLD_SEED, JUPITER_V6, POSITION_SEED, PUMP_AMM, PUMP_FUN, TRANSIT_SEED, WSOL_MINT};
use solana_account::Account;
use solana_address::Address;
use solana_instruction::{AccountMeta, Instruction};
use solana_keypair::Keypair;
use solana_message::Message;
use solana_signer::Signer;
use solana_transaction::Transaction;
use rektbull_orders::{fee_of, fee_on_used, mul_div_ceil};

const SOL: u64 = 1_000_000_000;
const NOW: i64 = 1_800_000_000;
const DAY: i64 = 86_400;
/// The coin's supply: a billion tokens of 6 decimals, as pump.fun's.
const SUPPLY: u64 = 1_000_000_000_000_000;
const TOKEN: Pubkey = spl_token::ID;
/// PumpSwap's buy_exact_quote_in, pump.fun's buy, PumpSwap's sell, Jupiter's route: the stand-in skips the id.
const AMM_BUY: [u8; 8] = [198, 46, 21, 82, 180, 217, 232, 112];
const CURVE_BUY: [u8; 8] = [102, 6, 61, 18, 1, 218, 235, 234];
const AMM_SELL: [u8; 8] = [51, 230, 133, 164, 1, 127, 131, 173];
const CURVE_SELL: [u8; 8] = [51, 230, 133, 164, 1, 127, 131, 173];

fn a(p: &Pubkey) -> Address { Address::new_from_array(p.to_bytes()) }
fn pk(x: &Address) -> Pubkey { Pubkey::new_from_array(x.to_bytes()) }
fn key(k: &Keypair) -> Pubkey { pk(&k.pubkey()) }
fn deploy(name: &str) -> String { format!("{}/../../target/deploy/{name}.so", env!("CARGO_MANIFEST_DIR")) }
fn delegate() -> Pubkey { Pubkey::find_program_address(&[DELEGATE_SEED], &rektbull_orders::ID).0 }
fn transit_of(owner: &Pubkey) -> Pubkey { Pubkey::find_program_address(&[TRANSIT_SEED, owner.as_ref()], &rektbull_orders::ID).0 }
fn vault(venue: &Pubkey) -> Pubkey { Pubkey::find_program_address(&[b"vault"], venue).0 }
fn hold_of(owner: &Pubkey) -> Pubkey { Pubkey::find_program_address(&[HOLD_SEED, owner.as_ref()], &rektbull_orders::ID).0 }
/// An associated token account (the hold's account for a coin must be this one).
fn ata(owner: &Pubkey, mint: &Pubkey, program: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[owner.as_ref(), program.as_ref(), mint.as_ref()], &anchor_spl::associated_token::ID).0
}
fn position_of(owner: &Pubkey, mint: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[POSITION_SEED, owner.as_ref(), mint.as_ref()], &rektbull_orders::ID).0
}
fn budget_pda(owner: &Pubkey, nonce: u64) -> Pubkey {
    Pubkey::find_program_address(&[BUDGET_SEED, owner.as_ref(), &nonce.to_le_bytes()], &rektbull_orders::ID).0
}
fn ix(program: Pubkey, metas: Vec<AnchorMeta>, data: Vec<u8>) -> Instruction {
    Instruction {
        program_id: a(&program),
        accounts: metas.into_iter().map(|m| AccountMeta { pubkey: a(&m.pubkey), is_signer: m.is_signer, is_writable: m.is_writable }).collect(),
        data,
    }
}
fn w(p: Pubkey) -> AnchorMeta { AnchorMeta::new(p, false) }
fn r(p: Pubkey) -> AnchorMeta { AnchorMeta::new_readonly(p, false) }
fn venue_data(id: [u8; 8], op: u8, x: u64, y: u64) -> Vec<u8> {
    let mut d = id.to_vec();
    d.push(op);
    d.extend_from_slice(&x.to_le_bytes());
    d.extend_from_slice(&y.to_le_bytes());
    d
}

struct World {
    svm: LiteSVM,
    user: Keypair,
    exec: Keypair,
    coin: Pubkey,
    user_coin: Pubkey,
    /// The user's hold's account for the coin: where a budget's coins are kept.
    hold_coin: Pubkey,
    user_wsol: Pubkey,
    fee_wsol: Pubkey,
    /// Each stand-in exchange's token accounts: (venue, mint, account).
    vaults: Vec<(Pubkey, Pubkey, Pubkey)>,
}

/// One budget buy; `buy()` builds the instruction from it. Each test changes what it's testing.
#[derive(Clone)]
struct Buy {
    budget: Pubkey,
    owner: Pubkey,
    source: Pubkey,
    input_mint: Pubkey,
    transit_in: Pubkey,
    coin: Pubkey,
    coin_program: Pubkey,
    transit_out: Pubkey,
    hold_out: Pubkey,
    fee_in: Option<Pubkey>,
    venue: Pubkey,
    amount_in: u64,
    min_out: u64,
    unwrap_in: bool,
    venue_data: Vec<u8>,
    venue_accounts: Vec<AnchorMeta>,
}

impl World {
    fn new() -> World {
        let mut svm = LiteSVM::new();
        svm.add_program_from_file(a(&rektbull_orders::ID), deploy("rektbull_orders")).unwrap();
        for venue in [PUMP_FUN, PUMP_AMM, JUPITER_V6] {
            svm.add_program_from_file(a(&venue), deploy("mock_venue")).unwrap();
        }
        let mut clock = svm.get_sysvar::<solana_clock::Clock>();
        clock.unix_timestamp = NOW;
        svm.set_sysvar(&clock);
        let (user, exec) = (Keypair::new_from_array([7u8; 32]), Keypair::new());
        let mut wd = World { svm, user, exec, coin: Pubkey::new_unique(), user_coin: Pubkey::default(), hold_coin: Pubkey::default(), user_wsol: Pubkey::default(), fee_wsol: Pubkey::default(), vaults: vec![] };
        let coin = wd.coin;
        wd.mint(coin, SUPPLY, None, None);
        wd.mint(WSOL_MINT, 0, None, None);
        for p in [FEE_WALLET, key(&wd.user), key(&wd.exec)] { wd.set_lamports(p, 10 * SOL); }
        for venue in [PUMP_FUN, PUMP_AMM, JUPITER_V6] {
            let v = vault(&venue);
            wd.set_lamports(v, 1000 * SOL);
            let vc = wd.token_account(coin, v, SUPPLY / 2);
            let vw = wd.token_account(WSOL_MINT, v, 100 * SOL);
            wd.vaults.extend([(venue, coin, vc), (venue, WSOL_MINT, vw)]);
        }
        let u = key(&wd.user);
        wd.user_coin = wd.token_account(coin, u, 0);
        wd.hold_coin = ata(&hold_of(&u), &coin, &TOKEN);
        wd.token_account_at(wd.hold_coin, coin, hold_of(&u), 0);
        wd.user_wsol = wd.token_account(WSOL_MINT, u, 5 * SOL);
        wd.fee_wsol = wd.token_account(WSOL_MINT, FEE_WALLET, 0);
        wd
    }
    fn now(&self) -> i64 { self.svm.get_sysvar::<solana_clock::Clock>().unix_timestamp }
    fn warp(&mut self, secs: i64) {
        let mut c = self.svm.get_sysvar::<solana_clock::Clock>();
        c.unix_timestamp += secs;
        self.svm.set_sysvar(&c);
    }
    fn lamports(&self, p: Pubkey) -> u64 { self.svm.get_balance(&a(&p)).unwrap_or(0) }
    fn set_lamports(&mut self, p: Pubkey, lamports: u64) {
        self.svm.set_account(a(&p), Account { lamports, data: vec![], owner: a(&system_program::ID), executable: false, rent_epoch: 0 }).unwrap();
    }
    fn rent(&self, len: usize) -> u64 { self.svm.minimum_balance_for_rent_exemption(len) }
    fn mint(&mut self, address: Pubkey, supply: u64, mint_authority: Option<Pubkey>, freeze_authority: Option<Pubkey>) {
        let mut data = vec![0u8; spl_token::state::Mint::LEN];
        spl_token::state::Mint {
            mint_authority: mint_authority.map_or(COption::None, COption::Some), supply, decimals: if address == WSOL_MINT { 9 } else { 6 },
            is_initialized: true, freeze_authority: freeze_authority.map_or(COption::None, COption::Some),
        }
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
        let program = self.svm.get_account(&a(&mint)).map(|m| pk(&m.owner)).unwrap_or(TOKEN);
        self.token_account_in(address, mint, owner, amount, program);
    }
    /// A token account of `program` (Token or Token-2022: the same base layout).
    fn token_account_in(&mut self, address: Pubkey, mint: Pubkey, owner: Pubkey, amount: u64, program: Pubkey) {
        let rent = self.rent(spl_token::state::Account::LEN);
        let native = mint == WSOL_MINT;
        let mut data = vec![0u8; spl_token::state::Account::LEN];
        spl_token::state::Account {
            mint, owner, amount, delegate: COption::None, state: spl_token::state::AccountState::Initialized,
            is_native: if native { COption::Some(rent) } else { COption::None }, delegated_amount: 0, close_authority: COption::None,
        }
        .pack_into_slice(&mut data);
        self.svm.set_account(a(&address), Account { lamports: rent + if native { amount } else { 0 }, data, owner: a(&program), executable: false, rent_epoch: 0 }).unwrap();
    }
    fn balance(&self, p: Pubkey) -> u64 {
        self.svm.get_account(&a(&p)).filter(|acc| !acc.data.is_empty()).map(|acc| spl_token::state::Account::unpack(&acc.data).unwrap().amount).unwrap_or(0)
    }
    fn exists(&self, p: Pubkey) -> bool { self.svm.get_account(&a(&p)).map(|acc| acc.lamports > 0).unwrap_or(false) }
    /// The venue's token account for `mint` (the one World::new opened for it).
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
    fn approve(&mut self, account: Pubkey, amount: u64) {
        let user = self.user.insecure_clone();
        let i = spl_token::instruction::approve(&TOKEN, &account, &delegate(), &key(&user), &[], amount).unwrap();
        self.send(&[ix(TOKEN, i.accounts, i.data)], &[&user]).unwrap();
    }
    fn place_by(&mut self, owner: &Keypair, nonce: u64, p: BudgetParams) -> Result<Pubkey, String> {
        let budget = budget_pda(&key(owner), nonce);
        let metas = rektbull_orders::accounts::PlaceBudget { owner: key(owner), budget, system_program: system_program::ID }.to_account_metas(None);
        self.send(&[ix(rektbull_orders::ID, metas, rektbull_orders::instruction::PlaceBudget { nonce, p }.data())], &[owner])?;
        Ok(budget)
    }
    fn cancel(&mut self, signer: &Keypair, budget: Pubkey) -> Result<(), String> {
        let metas = rektbull_orders::accounts::CancelBudget { owner: key(signer), budget }.to_account_metas(None);
        self.send(&[ix(rektbull_orders::ID, metas, rektbull_orders::instruction::CancelBudget {}.data())], &[signer])
    }
    fn budget(&self, p: Pubkey) -> Option<rektbull_orders::Budget> {
        self.svm.get_account(&a(&p)).filter(|acc| acc.lamports > 0).map(|acc| rektbull_orders::Budget::try_deserialize(&mut acc.data.as_slice()).unwrap())
    }

    /// A PumpSwap buy (paid in wrapped SOL): the exchange takes `spend` of it and pays `coins` to transit.
    fn amm_buy(&mut self, budget: Pubkey, amount_in: u64, spend: u64, coins: u64) -> Buy {
        let (t, v) = (transit_of(&key(&self.user)), vault(&PUMP_AMM));
        let (transit_wsol, transit_coin) = (Pubkey::new_unique(), Pubkey::new_unique());
        let (vault_wsol, vault_coin) = (self.vault_account(PUMP_AMM, WSOL_MINT), self.vault_account(PUMP_AMM, self.coin));
        Buy {
            budget, owner: key(&self.user), source: self.user_wsol, input_mint: WSOL_MINT, transit_in: transit_wsol,
            coin: self.coin, coin_program: TOKEN, transit_out: transit_coin, hold_out: self.hold_coin, fee_in: Some(self.fee_wsol),
            venue: PUMP_AMM, amount_in, min_out: 1, unwrap_in: false, venue_data: venue_data(AMM_BUY, 0x80, spend, coins),
            venue_accounts: vec![w(rektbull_orders::canonical_pool(&self.coin)), w(t), w(transit_wsol), r(WSOL_MINT), w(vault_wsol), w(vault_coin), r(self.coin), w(transit_coin), r(v), r(TOKEN), r(TOKEN)],
        }
    }
    /// A pump.fun curve buy (paid in native SOL, unwrapped from the user's wrapped SOL).
    fn curve_buy(&mut self, budget: Pubkey, amount_in: u64, spend: u64, coins: u64) -> Buy {
        let (t, v) = (transit_of(&key(&self.user)), vault(&PUMP_FUN));
        let (transit_wsol, transit_coin) = (Pubkey::new_unique(), Pubkey::new_unique());
        let vault_coin = self.vault_account(PUMP_FUN, self.coin);
        Buy {
            budget, owner: key(&self.user), source: self.user_wsol, input_mint: WSOL_MINT, transit_in: transit_wsol,
            coin: self.coin, coin_program: TOKEN, transit_out: transit_coin, hold_out: self.hold_coin, fee_in: None,
            venue: PUMP_FUN, amount_in, min_out: 1, unwrap_in: true, venue_data: venue_data(CURVE_BUY, 1, spend, coins),
            venue_accounts: vec![w(t), w(v), w(vault_coin), r(self.coin), w(transit_coin), r(TOKEN), r(system_program::ID)],
        }
    }
    fn buy_by(&mut self, executor: &Keypair, b: &Buy) -> Result<(), String> {
        // The executor opens transit's two accounts before each buy, as the trade service does.
        let t = transit_of(&b.owner);
        if !self.exists(b.transit_in) { self.token_account_at(b.transit_in, b.input_mint, t, 0); }
        if !self.exists(b.transit_out) { self.token_account_at(b.transit_out, b.coin, t, 0); }
        if !self.exists(b.hold_out) { self.token_account_at(b.hold_out, b.coin, hold_of(&b.owner), 0); }
        let mut metas = rektbull_orders::accounts::BudgetBuy {
            executor: key(executor), budget: b.budget, owner: b.owner, delegate: delegate(), transit: t, hold: hold_of(&b.owner),
            source: b.source, input_mint: b.input_mint, transit_in: b.transit_in, input_token_program: TOKEN,
            output_mint: b.coin, transit_out: b.transit_out, hold_out: b.hold_out, output_token_program: b.coin_program,
            position: position_of(&b.owner, &b.coin), fee_wallet: FEE_WALLET, fee_in: b.fee_in, venue: b.venue, system_program: system_program::ID,
        }
        .to_account_metas(None);
        metas.extend(b.venue_accounts.iter().cloned());
        let data = rektbull_orders::instruction::BudgetBuy { amount_in: b.amount_in, min_out: b.min_out, unwrap_in: b.unwrap_in, venue_data: b.venue_data.clone() }.data();
        self.send(&[ix(rektbull_orders::ID, metas, data)], &[executor])
    }
    fn buy(&mut self, b: &Buy) -> Result<(), String> {
        let exec = self.exec.insecure_clone();
        self.buy_by(&exec, b)
    }
    fn position(&self, p: Pubkey) -> Option<rektbull_orders::Position> {
        self.svm.get_account(&a(&p)).filter(|acc| acc.lamports > 0).map(|acc| rektbull_orders::Position::try_deserialize(&mut acc.data.as_slice()).unwrap())
    }
    /// A sale of `amount` coins from the hold through PumpSwap (paid in wrapped SOL, unwrapped to the owner): the
    /// exchange pays `sol_out`.
    fn amm_sell(&self, amount: u64, sol_out: u64) -> Sell {
        let (t, v, owner) = (transit_of(&key(&self.user)), vault(&PUMP_AMM), key(&self.user));
        let (transit_coin, transit_wsol) = (Pubkey::new_unique(), Pubkey::new_unique());
        Sell {
            position: position_of(&owner, &self.coin), owner, hold_in: self.hold_coin, transit_in: transit_coin, transit_wsol: Some(transit_wsol),
            payer: key(&self.exec), venue: PUMP_AMM, amount, min_out: 1, venue_data: venue_data(AMM_SELL, 0x80, amount, sol_out),
            // PumpSwap's layout: the coin's canonical pool first, which budget_sell requires (Opus 5.5 audit, OS-1).
            venue_accounts: vec![w(rektbull_orders::canonical_pool(&self.coin)), w(t), w(transit_coin), r(self.coin), w(self.vault_account(PUMP_AMM, self.coin)), w(self.vault_account(PUMP_AMM, WSOL_MINT)), r(WSOL_MINT), w(transit_wsol), r(v), r(TOKEN), r(TOKEN)],
        }
    }
    /// The same on pump.fun's curve, which pays native SOL to transit.
    fn curve_sell(&self, amount: u64, sol_out: u64) -> Sell {
        let (t, v, owner) = (transit_of(&key(&self.user)), vault(&PUMP_FUN), key(&self.user));
        let transit_coin = Pubkey::new_unique();
        Sell {
            position: position_of(&owner, &self.coin), owner, hold_in: self.hold_coin, transit_in: transit_coin, transit_wsol: None,
            payer: key(&self.exec), venue: PUMP_FUN, amount, min_out: 1, venue_data: venue_data(CURVE_SELL, 2, amount, sol_out),
            venue_accounts: vec![w(t), w(transit_coin), r(self.coin), w(self.vault_account(PUMP_FUN, self.coin)), w(v), w(t), r(TOKEN), r(system_program::ID)],
        }
    }
    fn sell_by(&mut self, executor: &Keypair, x: &Sell) -> Result<(), String> {
        let t = transit_of(&x.owner);
        if !self.exists(x.transit_in) { self.token_account_at(x.transit_in, self.coin, t, 0); }
        if let Some(tw) = x.transit_wsol { if !self.exists(tw) { self.token_account_at(tw, WSOL_MINT, t, 0); } }
        let mut metas = rektbull_orders::accounts::BudgetSell {
            executor: key(executor), position: x.position, owner: x.owner, hold: hold_of(&x.owner), transit: t, mint: self.coin,
            hold_in: x.hold_in, transit_in: x.transit_in, token_program: TOKEN, transit_wsol: x.transit_wsol, wsol_token_program: x.transit_wsol.map(|_| TOKEN),
            fee_wallet: FEE_WALLET, payer: x.payer, venue: x.venue, system_program: system_program::ID,
        }
        .to_account_metas(None);
        metas.extend(x.venue_accounts.iter().cloned());
        let data = rektbull_orders::instruction::BudgetSell { amount: x.amount, min_out: x.min_out, venue_data: x.venue_data.clone() }.data();
        self.send(&[ix(rektbull_orders::ID, metas, data)], &[executor])
    }
    fn sell(&mut self, x: &Sell) -> Result<(), String> {
        let exec = self.exec.insecure_clone();
        self.sell_by(&exec, x)
    }
    /// The owner's withdrawal of the coin from their hold to `to` (with the position's payer, when `position`).
    fn withdraw_by(&mut self, signer: &Keypair, to: Pubkey, position: bool) -> Result<(), String> {
        let owner = key(signer);
        let metas = rektbull_orders::accounts::WithdrawPosition {
            owner, hold: hold_of(&owner), mint: self.coin, hold_account: self.hold_coin, owner_account: to, token_program: TOKEN,
            position: position_of(&owner, &self.coin), payer: position.then(|| key(&self.exec)),
        }
        .to_account_metas(None);
        self.send(&[ix(rektbull_orders::ID, metas, rektbull_orders::instruction::WithdrawPosition {}.data())], &[signer])
    }

}

/// One budget sale; `sell()` builds the instruction from it.
#[derive(Clone)]
struct Sell {
    position: Pubkey,
    owner: Pubkey,
    hold_in: Pubkey,
    transit_in: Pubkey,
    transit_wsol: Option<Pubkey>,
    payer: Pubkey,
    venue: Pubkey,
    amount: u64,
    min_out: u64,
    venue_data: Vec<u8>,
    venue_accounts: Vec<AnchorMeta>,
}


// ── Honest buys ──


// ── The fuzzer ──

/// xorshift64*: the same run from the same seed, with no extra dependency.
struct Rng(u64);
impl Rng {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 >> 12;
        self.0 ^= self.0 << 25;
        self.0 ^= self.0 >> 27;
        self.0.wrapping_mul(0x2545_F491_4F6C_DD1D)
    }
    /// Uniform in [lo, hi].
    fn range(&mut self, lo: u64, hi: u64) -> u64 { lo + self.next() % (hi - lo + 1) }
    fn chance(&mut self, pct: u64) -> bool { self.next() % 100 < pct }
}

/// What the budget allows, and what has happened, by the model.
struct Model {
    p: BudgetParams,
    budget: Option<Pubkey>,
    nonce: u64,
    /// Every buy that went through: (when, amount_in).
    buys: Vec<(i64, u64)>,
    total: u64,
    /// The position: (coins, cost), when open, and the budget it's under with that budget's exit rule.
    position: Option<(u64, u64)>,
    position_budget: Option<(Pubkey, u16)>,
}

fn env(name: &str, default: u64) -> u64 { std::env::var(name).ok().and_then(|v| v.parse().ok()).unwrap_or(default) }

fn delegated(w: &World, account: Pubkey) -> u64 {
    let acc = w.svm.get_account(&a(&account)).unwrap();
    let t = spl_token::state::Account::unpack(&acc.data).unwrap();
    if t.delegate == COption::Some(delegate()) { t.delegated_amount } else { 0 }
}

fn random_params(w: &World, rng: &mut Rng) -> BudgetParams {
    let per_trade_max = rng.range(SOL / 100, SOL / 4);
    let period_max = rng.range(per_trade_max, SOL);
    let total_max = rng.range(period_max, 2 * SOL);
    BudgetParams {
        executor: key(&w.exec), per_trade_max, period_max, period_secs: rng.range(3_600, 7 * DAY as u64) as i64,
        max_buys: rng.range(1, 32) as u8, total_max, max_mcap_lamports: rng.range(10, 500) * SOL,
        valid_until: w.now() + rng.range(DAY as u64, 30 * DAY as u64) as i64, max_loss_bps: rng.range(0, 10_000) as u16,
        checker: Default::default(), min_liquidity: 0,
    }
}

/// What a run did, so a run that tested nothing fails.
#[derive(Default, Debug)]
struct Seen { buys: u64, refused_buys: u64, sales: u64, refused_sales: u64, sold_out: u64, withdrawals: u64, cancels: u64, over_period: u64, over_count: u64, over_mcap: u64, expired: u64 }

fn run(seed: u64, steps: u64, seen: &mut Seen) {
    let mut rng = Rng(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1);
    let mut w = World::new();
    let user = w.user.insecure_clone();
    let exec = w.exec.insecure_clone();
    let stranger = Keypair::new();
    w.set_lamports(key(&stranger), 10 * SOL);
    let stranger_coin = w.token_account(w.coin, key(&stranger), 0);
    let exec_coin = w.token_account(w.coin, key(&exec), 0);
    let p = random_params(&w, &mut rng);
    let mut m = Model { p, budget: None, nonce: 1, buys: vec![], total: 0, position: None, position_budget: None };
    m.budget = Some(w.place_by(&user, m.nonce, m.p.clone()).unwrap());
    w.approve(w.user_wsol, 3 * SOL);
    let ctx = |step: u64, what: &str| format!("seed {seed}, step {step}: {what}");

    for step in 0..steps {
        let now = w.now();
        let hold_before = w.balance(w.hold_coin);
        let user_coin_before = w.balance(w.user_coin);
        let (wsol_before, user_sol_before) = (w.balance(w.user_wsol), w.lamports(key(&user)));
        match rng.range(0, 99) {
            // A buy by the executor, on PumpSwap or the curve, of a random size at a random price.
            0..=34 => {
                let Some(budget) = m.budget else { continue };
                let amount_in = if rng.chance(85) { rng.range(1, m.p.per_trade_max) } else { rng.range(m.p.per_trade_max + 1, 2 * m.p.per_trade_max) };
                let room = amount_in - fee_of(amount_in);
                let spend = if rng.chance(80) { room } else { rng.range(room / 2, amount_in) };
                let fee = fee_on_used(spend);
                let paid = spend as u128 + fee as u128;
                // The fewest coins the ceiling allows for what's paid, then a price either side of it.
                let least = (paid * SUPPLY as u128).div_ceil(m.p.max_mcap_lamports as u128) as u64;
                let coins = if rng.chance(75) { rng.range(least, least * 3) } else { rng.range(1, least.max(2) - 1) };
                let curve = rng.chance(40);
                let b = if curve { w.curve_buy(budget, amount_in, spend, coins) } else { w.amm_buy(budget, amount_in, spend, coins) };
                let since = now - m.p.period_secs;
                let (n, used) = m.buys.iter().filter(|(t, _)| *t >= since).fold((0u64, 0u64), |(n, u), (_, x)| (n + 1, u + x));
                let ok = now <= m.p.valid_until
                    && amount_in <= m.p.per_trade_max
                    && m.total + amount_in <= m.p.total_max
                    && n < m.p.max_buys as u64
                    && used + amount_in <= m.p.period_max
                    && delegated(&w, w.user_wsol) >= amount_in
                    && w.balance(w.user_wsol) >= amount_in
                    && m.position_budget.is_none_or(|(pb, _)| pb == budget)
                    && fee <= amount_in - spend
                    && (paid * SUPPLY as u128) <= m.p.max_mcap_lamports as u128 * coins as u128;
                let res = w.buy(&b);
                if !ok {
                    seen.refused_buys += 1;
                    if n >= m.p.max_buys as u64 { seen.over_count += 1; }
                    if used + amount_in > m.p.period_max { seen.over_period += 1; }
                    if (paid * SUPPLY as u128) > m.p.max_mcap_lamports as u128 * coins as u128 { seen.over_mcap += 1; }
                    if now > m.p.valid_until { seen.expired += 1; }
                } else {
                    seen.buys += 1;
                }
                assert_eq!(res.is_ok(), ok, "{} (amount {amount_in}, spend {spend}, coins {coins}, least {least}): {res:?}", ctx(step, "a buy"));
                if ok {
                    // What left the owner is what was paid: unused input came back (on the curve, as SOL to their
                    // wallet), and every coin is in the hold.
                    let back = w.lamports(key(&user)) - user_sol_before;
                    assert_eq!(wsol_before - w.balance(w.user_wsol) - back, paid as u64, "{}", ctx(step, "what the buy took"));
                    assert!(curve || back == 0, "{}", ctx(step, "SOL back from a PumpSwap buy"));
                    assert_eq!(w.balance(w.hold_coin) - hold_before, coins, "{}", ctx(step, "the coins to the hold"));
                    m.buys.push((now, amount_in));
                    m.total += amount_in;
                    let (c, cost) = m.position.unwrap_or((0, 0));
                    m.position = Some((c + coins, cost + paid as u64));
                    m.position_budget = Some((budget, m.p.max_loss_bps));
                } else {
                    assert_eq!(w.balance(w.user_wsol), wsol_before, "{}", ctx(step, "a refused buy took nothing"));
                    assert_eq!(w.balance(w.hold_coin), hold_before, "{}", ctx(step, "a refused buy moved no coins"));
                }
            }
            // A sale by the executor of part or all of the position, at a random price either side of the floor.
            35..=54 => {
                let Some((coins, cost)) = m.position else { continue };
                let amount = match rng.range(0, 19) { 0..=11 => rng.range(1, coins), 12..=16 => coins, _ => coins + rng.range(1, coins) };
                let sold = amount.min(coins);
                let cost_share = (cost as u128 * sold as u128 / coins as u128) as u64;
                let max_loss_bps = m.position_budget.expect("the position's budget").1;
                let floor = mul_div_ceil(cost_share, 10_000 - max_loss_bps as u64, 10_000).unwrap();
                // The fewest lamports out that leave `floor` after RektBull's fee, then a price either side.
                let mut least = floor;
                while least - fee_of(least) < floor { least += 1; }
                let sol_out = if rng.chance(70) { rng.range(least, least * 2 + 1) } else { rng.range(0, least.saturating_sub(1)) };
                let curve = rng.chance(40);
                let x = if curve { w.curve_sell(amount, sol_out) } else { w.amm_sell(amount, sol_out) };
                let ok = amount <= coins && sol_out - fee_of(sol_out) >= floor && sol_out > 0;
                let res = w.sell(&x);
                if ok { seen.sales += 1; if amount == coins { seen.sold_out += 1; } } else { seen.refused_sales += 1; }
                assert_eq!(res.is_ok(), ok, "{} (amount {amount} of {coins}, out {sol_out}, floor {floor}): {res:?}", ctx(step, "a sale"));
                if ok {
                    assert_eq!(hold_before - w.balance(w.hold_coin), amount, "{}", ctx(step, "what the sale sold"));
                    let got = w.lamports(key(&user)) - user_sol_before;
                    assert!(got >= floor, "{}: the owner got {got}, under the floor {floor}", ctx(step, "the exit rule"));
                    assert_eq!(got, sol_out - fee_of(sol_out), "{}", ctx(step, "the sale's proceeds, all to the owner"));
                    m.position = (amount < coins).then(|| (coins - amount, cost - cost_share));
                    if m.position.is_none() { m.position_budget = None; }
                } else {
                    assert_eq!(w.balance(w.hold_coin), hold_before, "{}", ctx(step, "a refused sale moved no coins"));
                    assert_eq!(w.lamports(key(&user)), user_sol_before, "{}", ctx(step, "a refused sale paid nothing"));
                }
            }
            // Time passes: within a period, across one, or past the end.
            55..=69 => {
                let secs = match rng.range(0, 11) {
                    0 => m.p.period_secs + rng.range(0, 3_600) as i64,
                    1 => rng.range(0, 10 * DAY as u64) as i64,
                    // To the budget's last second, or just past it.
                    2 => (m.p.valid_until - now + rng.range(0, 1) as i64).max(0),
                    _ => rng.range(1, m.p.period_secs as u64 / 3) as i64,
                };
                w.warp(secs);
            }
            // The owner withdraws everything in their hold: never refused.
            70..=74 => {
                if !w.exists(w.hold_coin) { continue; }
                let res = w.withdraw_by(&user, w.user_coin, m.position.is_some());
                assert!(res.is_ok(), "{}: {res:?}", ctx(step, "the owner's withdrawal"));
                seen.withdrawals += 1;
                assert_eq!(w.balance(w.user_coin) - user_coin_before, hold_before, "{}", ctx(step, "the withdrawal, all to the owner"));
                (m.position, m.position_budget) = (None, None);
            }
            // The owner cancels (never refused), and sometimes places a new budget.
            75..=78 => {
                if let Some(budget) = m.budget {
                    let res = w.cancel(&user, budget);
                    assert!(res.is_ok(), "{}: {res:?}", ctx(step, "the owner's cancel"));
                    seen.cancels += 1;
                    assert!(w.budget(budget).is_none());
                    m.budget = None;
                } else if rng.chance(70) {
                    m.nonce += 1;
                    m.p = random_params(&w, &mut rng);
                    m.budget = Some(w.place_by(&user, m.nonce, m.p.clone()).unwrap());
                    (m.buys, m.total) = (vec![], 0);
                }
            }
            // The owner revokes or changes the approval.
            79..=82 => {
                let amount = if rng.chance(30) { 0 } else { rng.range(0, 3 * SOL) };
                w.approve(w.user_wsol, amount);
            }
            // A stranger: withdraws the owner's hold, cancels their budget, buys or sells as if the executor.
            83..=90 => {
                let res = match rng.range(0, 3) {
                    0 if w.exists(w.hold_coin) => {
                        let owner = key(&user);
                        let metas = rektbull_orders::accounts::WithdrawPosition {
                            owner: key(&stranger), hold: hold_of(&owner), mint: w.coin, hold_account: w.hold_coin, owner_account: stranger_coin, token_program: TOKEN,
                            position: position_of(&owner, &w.coin), payer: m.position.map(|_| key(&exec)),
                        }
                        .to_account_metas(None);
                        w.send(&[ix(rektbull_orders::ID, metas, rektbull_orders::instruction::WithdrawPosition {}.data())], &[&stranger])
                    }
                    1 => match m.budget { Some(b) => w.cancel(&stranger, b), None => continue },
                    2 => match m.budget { Some(b) => { let x = w.amm_buy(b, 1_000, 990, 1_000_000_000); w.buy_by(&stranger, &x) } None => continue },
                    _ => match m.position { Some((c, _)) => { let x = w.amm_sell(c, 100 * SOL); w.sell_by(&stranger, &x) } None => continue },
                };
                assert!(res.is_err(), "{}", ctx(step, "a stranger got through"));
            }
            // A hacked executor: a buy whose coins go to an account it holds, or a sale whose coins go to one.
            _ => {
                let res = if rng.chance(50) {
                    let Some(b) = m.budget else { continue };
                    let mut x = w.amm_buy(b, 1_000, 990, 10_000_000_000_000);
                    x.hold_out = exec_coin;
                    w.buy(&x)
                } else {
                    let Some((c, _)) = m.position else { continue };
                    let mut x = w.amm_sell(c, 100 * SOL);
                    x.hold_in = exec_coin;
                    w.sell(&x)
                };
                assert!(res.is_err(), "{}", ctx(step, "the executor's redirect got through"));
            }
        }
        // After every step: what the chain holds agrees with the model and the limits.
        assert_eq!(w.balance(exec_coin), 0, "{}", ctx(step, "the executor holds coins"));
        assert_eq!(w.balance(stranger_coin), 0, "{}", ctx(step, "a stranger holds coins"));
        if let Some(budget) = m.budget {
            let b = w.budget(budget).expect("the budget");
            assert_eq!(b.total_used, m.total, "{}", ctx(step, "the total used"));
            assert!(b.total_used <= b.total_max, "{}", ctx(step, "over the total"));
        }
        for &(t, _) in &m.buys {
            let in_span: Vec<u64> = m.buys.iter().filter(|(u, _)| *u <= t && *u >= t - m.p.period_secs).map(|x| x.1).collect();
            assert!(in_span.len() <= m.p.max_buys as usize && in_span.iter().sum::<u64>() <= m.p.period_max, "{}", ctx(step, "a period over its limits"));
        }
        let pos = w.position(position_of(&key(&user), &w.coin));
        match m.position {
            Some((coins, cost)) => {
                let p = pos.unwrap_or_else(|| panic!("{}", ctx(step, "the position is gone")));
                assert_eq!((p.amount, p.cost), (coins, cost), "{}", ctx(step, "the position's coins and cost"));
                assert_eq!(w.balance(w.hold_coin), coins, "{}", ctx(step, "the hold holds the position"));
            }
            None => assert!(pos.is_none(), "{}", ctx(step, "a position the model closed")),
        }
    }
}

#[test]
fn budgets_hold_their_limits_under_random_runs() {
    let (steps, mut seen) = (env("RB_FUZZ_STEPS", 120), Seen::default());
    if let Ok(seed) = std::env::var("RB_FUZZ_SEED") {
        return run(seed.parse().expect("RB_FUZZ_SEED is a number"), steps, &mut seen);
    }
    let runs = env("RB_FUZZ_RUNS", 24);
    for seed in 1..=runs {
        run(seed, steps, &mut seen);
    }
    eprintln!("{runs} runs of {steps} steps: {seen:?}");
    // The default runs reach every part of the model, each many times.
    if runs >= 24 && steps >= 120 {
        let s = &seen;
        for (what, n) in [("buys", s.buys), ("refused buys", s.refused_buys), ("sales", s.sales), ("refused sales", s.refused_sales), ("sales of everything", s.sold_out),
            ("withdrawals", s.withdrawals), ("cancels", s.cancels), ("buys over the period's amount", s.over_period), ("buys over the period's count", s.over_count),
            ("buys over the ceiling", s.over_mcap), ("buys after the end", s.expired)] {
            assert!(n >= 5, "only {n} {what} in {runs} runs: {seen:?}");
        }
    }
}
