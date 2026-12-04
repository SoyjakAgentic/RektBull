//! The budgets audit's findings (Fable 5.2, 1 December 2026), as regression tests. Each began as the auditor's proof
//! (it passed while the finding was open); with the fixes, each now asserts the safe behaviour (docs/AUDIT_BRIEF.md,
//! section 8). The helpers are copied from tests/budgets.rs.
#![allow(dead_code)]

use anchor_lang::prelude::{AccountMeta as AnchorMeta, Pubkey};
use anchor_lang::solana_program::{program_option::COption, program_pack::Pack, system_program};
use anchor_lang::{AccountDeserialize, InstructionData, ToAccountMetas};
use anchor_spl::token::spl_token;
use anchor_spl::token_2022::spl_token_2022;
use litesvm::LiteSVM;
use rektbull_orders::{BudgetParams, BUDGET_SEED, DELEGATE_SEED, FEE_WALLET, HOLD_SEED, JUPITER_V6, POSITION_SEED, PUMP_AMM, PUMP_FUN, TRANSIT_SEED, WSOL_MINT};
use solana_account::Account;
use solana_address::Address;
use solana_instruction::{AccountMeta, Instruction};
use solana_keypair::Keypair;
use solana_message::Message;
use solana_signer::Signer;
use solana_transaction::Transaction;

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
const ROUTE: [u8; 8] = [229, 23, 203, 151, 122, 227, 173, 42];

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
    /// A Token-2022 mint with one extension (`kind`, as Token-2022 numbers them) holding `value`, and no authorities.
    fn mint_2022(&mut self, address: Pubkey, kind: u16, value: &[u8]) {
        let mut data = vec![0u8; spl_token::state::Mint::LEN];
        spl_token::state::Mint { mint_authority: COption::None, supply: SUPPLY, decimals: 6, is_initialized: true, freeze_authority: COption::None }.pack_into_slice(&mut data);
        data.resize(165, 0);
        data.push(1); // the account type: a mint
        data.extend_from_slice(&kind.to_le_bytes());
        data.extend_from_slice(&(value.len() as u16).to_le_bytes());
        data.extend_from_slice(value);
        let lamports = self.rent(data.len());
        self.svm.set_account(a(&address), Account { lamports, data, owner: a(&spl_token_2022::ID), executable: false, rent_epoch: 0 }).unwrap();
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
    fn params(&self) -> BudgetParams {
        BudgetParams {
            executor: key(&self.exec), per_trade_max: SOL / 5, period_max: SOL / 2, period_secs: DAY, max_buys: 4, total_max: SOL,
            max_mcap_lamports: 150 * SOL, valid_until: self.now() + 7 * DAY, max_loss_bps: 5_000,
            checker: Default::default(), min_liquidity: 0,
        }
    }
    fn place_by(&mut self, owner: &Keypair, nonce: u64, p: BudgetParams) -> Result<Pubkey, String> {
        let budget = budget_pda(&key(owner), nonce);
        let metas = rektbull_orders::accounts::PlaceBudget { owner: key(owner), budget, system_program: system_program::ID }.to_account_metas(None);
        self.send(&[ix(rektbull_orders::ID, metas, rektbull_orders::instruction::PlaceBudget { nonce, p }.data())], &[owner])?;
        Ok(budget)
    }
    /// The usual budget, with the user's wrapped SOL approved for all of it.
    fn place(&mut self, nonce: u64) -> Pubkey {
        let (user, p) = (self.user.insecure_clone(), self.params());
        let b = self.place_by(&user, nonce, p).unwrap();
        self.approve(self.user_wsol, SOL);
        b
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
            // The coin's canonical pool first: budget_sell requires it on PumpSwap (Opus 5.5 audit, OS-1).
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

    /// The usual honest buy: 0.1 SOL (0.099 to the exchange, 0.001 fee) for a million tokens, a 100 SOL market cap.
    fn honest(&mut self, budget: Pubkey) -> Result<(), String> {
        let b = self.amm_buy(budget, SOL / 10, 99 * SOL / 1000, 1_000_000_000_000);
        self.buy(&b)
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

fn fails(res: Result<(), String>, what: &str) {
    match res {
        Ok(()) => panic!("expected a failure ({what}), but it went through"),
        Err(e) => assert!(what.split('|').any(|w| e.contains(w)), "expected {what}, got: {e}"),
    }
}

// ── Audit helpers ──

use anchor_lang::solana_program::system_instruction;
use spl_token::instruction::AuthorityType;

fn conv(i: anchor_lang::solana_program::instruction::Instruction) -> Instruction { ix(i.program_id, i.accounts, i.data) }

impl World {
    /// The owner's withdrawal of `mint` from `hold_account` (any account of their hold's), as withdraw_position takes it.
    fn withdraw_from(&mut self, mint: Pubkey, hold_account: Pubkey, to: Pubkey, payer: Option<Pubkey>) -> Result<(), String> {
        let user = self.user.insecure_clone();
        let owner = key(&user);
        let metas = rektbull_orders::accounts::WithdrawPosition {
            owner, hold: hold_of(&owner), mint, hold_account, owner_account: to, token_program: TOKEN,
            position: position_of(&owner, &mint), payer,
        }
        .to_account_metas(None);
        self.send(&[ix(rektbull_orders::ID, metas, rektbull_orders::instruction::WithdrawPosition {}.data())], &[&user])
    }
    /// What a hacked executor does with real instructions only: opens a token account for `mint` under its own key,
    /// names itself the account's close authority, then hands the account to `new_owner` (the user's hold). The token
    /// program keeps the close authority when the owner changes (it only clears the delegate).
    fn account_with_the_executors_close_authority(&mut self, mint: Pubkey, new_owner: Pubkey) -> Pubkey {
        let exec = self.exec.insecure_clone();
        let acc = Keypair::new();
        let (e, t) = (key(&exec), key(&acc));
        let rent = self.rent(spl_token::state::Account::LEN);
        let ixs = [
            conv(system_instruction::create_account(&e, &t, rent, spl_token::state::Account::LEN as u64, &TOKEN)),
            conv(spl_token::instruction::initialize_account3(&TOKEN, &t, &mint, &e).unwrap()),
            conv(spl_token::instruction::set_authority(&TOKEN, &t, Some(&e), AuthorityType::CloseAccount, &e, &[]).unwrap()),
            conv(spl_token::instruction::set_authority(&TOKEN, &t, Some(&new_owner), AuthorityType::AccountOwner, &e, &[]).unwrap()),
        ];
        self.send(&ixs, &[&exec, &acc]).unwrap();
        let state = spl_token::state::Account::unpack(&self.svm.get_account(&a(&t)).unwrap().data).unwrap();
        assert_eq!(state.owner, new_owner, "the account is the hold's");
        assert_eq!(state.close_authority, COption::Some(e), "and only the executor can close it");
        t
    }
}

// ── F-1 (Medium), fixed: a budget's coins go only to the hold's associated token account, and a withdrawal never
//    depends on closing an account (close_if_empty leaves alone one whose close authority is someone else) ──

/// Was: a hacked executor bought into a hold account it had made and kept the close authority of, and the owner's
/// withdraw_position then failed every time (the close it ends with was refused). Now that buy is refused, and an
/// account like that (made by anyone, with coins in it) is withdrawn from all the same, the account left open.
#[test]
fn f1_a_hacked_executor_cant_block_the_owners_withdrawal_with_a_close_authority() {
    let mut wd = World::new();
    let budget = wd.place(1);
    let (user, coin) = (key(&wd.user), wd.coin);
    let hold = hold_of(&user);
    let trap = wd.account_with_the_executors_close_authority(coin, hold);

    // A buy into that account: refused, the coins go only to the hold's associated token account.
    let mut b = wd.amm_buy(budget, SOL / 10, 99 * SOL / 1000, 1_000_000_000_000);
    b.hold_out = trap;
    fails(wd.buy(&b), "ConstraintAssociated|2009");
    // The honest buy, into the hold's own account.
    let b = wd.amm_buy(budget, SOL / 10, 99 * SOL / 1000, 1_000_000_000_000);
    wd.buy(&b).unwrap();
    assert_eq!(wd.balance(wd.hold_coin), 1_000_000_000_000);

    // Coins in the trap account too (sent there by anyone): the owner withdraws them, with the position open, and
    // the account the token program won't let the hold close is left open rather than failing the withdrawal.
    let exec = wd.exec.insecure_clone();
    let exec_coin = wd.token_account(coin, key(&exec), 5);
    let send = conv(spl_token::instruction::transfer(&TOKEN, &exec_coin, &trap, &key(&exec), &[], 5).unwrap());
    wd.send(&[send], &[&exec]).unwrap();
    let to = wd.user_coin;
    wd.withdraw_from(coin, trap, to, Some(key(&exec))).unwrap();
    assert_eq!(wd.balance(to), 5, "the coins reached the owner");
    assert!(wd.exists(trap), "the account the executor can close is left open");
    // And the hold's own account, with no position left: everything else, at any time.
    wd.withdraw_from(coin, wd.hold_coin, to, None).unwrap();
    assert_eq!(wd.balance(to), 1_000_000_000_005);
}

// ── F-2 (Low), fixed: only what the exchange pays into transit during the buy reaches the hold and counts for the
//    minimum and the ceiling (what transit's account held before stays there) ──

/// Was: one unit of a worthless mint sent to transit beforehand met the minimum and the ceiling while the exchange
/// paid the real coins to the executor. Now only what the exchange pays in counts: the buy is refused, and nothing
/// leaves the user.
#[test]
fn f2_a_prefunded_unit_of_junk_cant_meet_the_minimum_and_the_ceiling() {
    let mut wd = World::new();
    let budget = wd.place(1);
    let (user, exec) = (key(&wd.user), wd.exec.insecure_clone());
    let (hold, transit) = (hold_of(&user), transit_of(&user));
    let junk = Pubkey::new_unique();
    wd.mint(junk, 1_000, None, None);
    let exec_junk = wd.token_account(junk, key(&exec), 1_000);
    let transit_junk = wd.token_account(junk, transit, 0);
    let hold_junk = ata(&hold, &junk, &TOKEN);
    wd.token_account_at(hold_junk, junk, hold, 0);
    let thief_coin = wd.token_account(wd.coin, key(&exec), 0);

    let mut b = wd.amm_buy(budget, SOL / 10, 99 * SOL / 1000, 100_000_000_000);
    b.coin = junk;
    b.transit_out = transit_junk;
    b.hold_out = hold_junk;
    b.venue_accounts[0] = w(rektbull_orders::canonical_pool(&junk));
    b.venue_accounts[7] = w(thief_coin);
    wd.token_account_at(b.transit_in, WSOL_MINT, transit, 0);
    let mut metas = rektbull_orders::accounts::BudgetBuy {
        executor: key(&exec), budget, owner: user, delegate: delegate(), transit, hold, source: b.source, input_mint: WSOL_MINT,
        transit_in: b.transit_in, input_token_program: TOKEN, output_mint: junk, transit_out: transit_junk, hold_out: hold_junk,
        output_token_program: TOKEN, position: position_of(&user, &junk), fee_wallet: FEE_WALLET, fee_in: b.fee_in, venue: PUMP_AMM,
        system_program: system_program::ID,
    }
    .to_account_metas(None);
    metas.extend(b.venue_accounts.iter().cloned());
    let data = rektbull_orders::instruction::BudgetBuy { amount_in: b.amount_in, min_out: 1, unwrap_in: false, venue_data: b.venue_data.clone() }.data();
    let prefund = conv(spl_token::instruction::transfer(&TOKEN, &exec_junk, &transit_junk, &key(&exec), &[], 1).unwrap());
    let wsol0 = wd.balance(wd.user_wsol);
    // The unit sent first is never counted: the exchange paid transit nothing, so the minimum isn't met.
    fails(wd.send(&[prefund, ix(rektbull_orders::ID, metas, data)], &[&exec]), "BelowLimit");
    assert_eq!(wd.balance(thief_coin), 0, "nothing reached the executor");
    assert_eq!(wd.balance(wd.user_wsol), wsol0, "nothing left the user");
}

/// Was: coins the executor sent to transit in the same transaction counted as delivered, lifting a buy above the
/// ceiling past the check. Now the buy is refused (the honest one, at a 200 SOL market cap, still fails the ceiling).
#[test]
fn f2_delivered_counts_only_what_the_exchange_sold() {
    let mut wd = World::new();
    let budget = wd.place(1);
    let exec = wd.exec.insecure_clone();
    let transit = transit_of(&key(&wd.user));
    let exec_coin = wd.token_account(wd.coin, key(&exec), 200_000_000_000);
    let b = wd.amm_buy(budget, SOL / 10, 99 * SOL / 1000, 500_000_000_000);
    fails(wd.buy(&b), "AboveMcap");
    let b = wd.amm_buy(budget, SOL / 10, 99 * SOL / 1000, 500_000_000_000);
    wd.token_account_at(b.transit_in, WSOL_MINT, transit, 0);
    wd.token_account_at(b.transit_out, wd.coin, transit, 0);
    let mut metas = rektbull_orders::accounts::BudgetBuy {
        executor: key(&exec), budget, owner: b.owner, delegate: delegate(), transit, hold: hold_of(&b.owner), source: b.source, input_mint: WSOL_MINT,
        transit_in: b.transit_in, input_token_program: TOKEN, output_mint: wd.coin, transit_out: b.transit_out, hold_out: b.hold_out,
        output_token_program: TOKEN, position: position_of(&b.owner, &wd.coin), fee_wallet: FEE_WALLET, fee_in: b.fee_in, venue: PUMP_AMM,
        system_program: system_program::ID,
    }
    .to_account_metas(None);
    metas.extend(b.venue_accounts.iter().cloned());
    let data = rektbull_orders::instruction::BudgetBuy { amount_in: b.amount_in, min_out: 1, unwrap_in: false, venue_data: b.venue_data.clone() }.data();
    let top_up = conv(spl_token::instruction::transfer(&TOKEN, &exec_coin, &b.transit_out, &key(&exec), &[], 200_000_000_000).unwrap());
    fails(wd.send(&[top_up, ix(rektbull_orders::ID, metas, data)], &[&exec]), "AboveMcap");
    assert!(wd.position(position_of(&b.owner, &wd.coin)).is_none());
}

/// Transit's accounts are anyone's to send to: coins sent there first block nothing. The buy goes through, the gift
/// is neither forwarded nor counted (it stays in transit's account, which isn't closed), and the position is only
/// what the exchange sold.
#[test]
fn f2_a_gift_to_transit_blocks_nothing_and_counts_for_nothing() {
    let mut wd = World::new();
    let budget = wd.place(1);
    let stranger = Keypair::new();
    wd.set_lamports(key(&stranger), SOL);
    let transit = transit_of(&key(&wd.user));
    let gift = wd.token_account(wd.coin, key(&stranger), 7);
    let b = wd.amm_buy(budget, SOL / 10, 99 * SOL / 1000, 1_000_000_000_000);
    wd.token_account_at(b.transit_out, wd.coin, transit, 0);
    let send = conv(spl_token::instruction::transfer(&TOKEN, &gift, &b.transit_out, &key(&stranger), &[], 7).unwrap());
    wd.send(&[send], &[&stranger]).unwrap();
    wd.buy(&b).unwrap();
    assert_eq!(wd.balance(wd.hold_coin), 1_000_000_000_000, "only what the exchange sold reached the hold");
    assert_eq!(wd.balance(b.transit_out), 7, "the gift stays in transit's account");
    assert_eq!(wd.position(position_of(&b.owner, &wd.coin)).unwrap().amount, 1_000_000_000_000);
}

// ── I-1, fixed: on PumpSwap, a budget buys only in the coin's canonical pool ──

/// A pool anyone opened (for a coin of their own, or for a real coin at their own price) is refused; only the pool
/// pump.fun's migration made for the coin is accepted (its address checked against mainnet below).
#[test]
fn i1_pumpswap_buys_only_in_the_coins_canonical_pool() {
    let mut wd = World::new();
    let budget = wd.place(1);
    let mut b = wd.amm_buy(budget, SOL / 10, 99 * SOL / 1000, 1_000_000_000_000);
    b.venue_accounts[0] = w(Pubkey::new_unique());
    fails(wd.buy(&b), "VenueNotAllowed");
    let b = wd.amm_buy(budget, SOL / 10, 99 * SOL / 1000, 1_000_000_000_000);
    wd.buy(&b).unwrap();
}

/// The derivation matches a real pool: the one PumpSwap's migration made for a pump.fun coin, copied from mainnet
/// (the same pair test/solanaBudgets.test.js checks for the trade service's own derivation).
#[test]
fn i1_the_canonical_pool_is_mainnets() {
    use std::str::FromStr;
    let mint = Pubkey::from_str("DFev755KT1b6nkfAFNj1fyRQMwoVzNywsSBEBamepump").unwrap();
    let pool = Pubkey::from_str("8kgpaa3Nab4iNKGPMBtrAfwCNBNvmgmD2Hex7ZFdhPov").unwrap();
    assert_eq!(rektbull_orders::canonical_pool(&mint), pool);
}

// ── Checked and found sound ──

/// The rolling window (window_slot, lib.rs 561-579), against a brute-force record of every buy: over random streams
/// of attempts (random gaps, sizes, limits), no span of `period_secs` ever holds more than `period_max` or more than
/// `max_buys` accepted buys, and a buy the brute-force record has room for is never refused for the wrong reason.
#[test]
fn sound_the_rolling_window_never_forgets_a_buy_inside_the_period() {
    use rektbull_orders::{window_slot, BuyMark, MAX_BUYS};
    let mut seed = 0x9E37_79B9_7F4A_7C15u64;
    let mut rnd = move |n: u64| { seed ^= seed << 13; seed ^= seed >> 7; seed ^= seed << 17; seed % n };
    for _ in 0..400 {
        let period = [3_600i64, 86_400, 7 * 86_400][rnd(3) as usize];
        let max_buys = 1 + rnd(32) as u8;
        let period_max = 1 + rnd(1_000);
        let mut recent = [BuyMark::default(); MAX_BUYS];
        let mut all: Vec<(i64, u64)> = vec![];
        let mut now = 1_800_000_000i64;
        for _ in 0..300 {
            // Gaps cluster around nothing, a second, and the period's edge.
            now += match rnd(6) { 0 => 0, 1 => 1, 2 => period / 40, 3 => period - 1, 4 => period, _ => rnd(period as u64 / 8) as i64 };
            let amount = 1 + rnd(period_max.min(200));
            let inside: Vec<&(i64, u64)> = all.iter().filter(|(at, _)| *at >= now - period).collect();
            let (used, count) = (inside.iter().map(|x| x.1).sum::<u64>(), inside.len());
            let room = count < max_buys as usize && used + amount <= period_max;
            match window_slot(&recent, now, period, max_buys, period_max, amount) {
                Ok(slot) => {
                    assert!(room, "a buy was allowed that the true record has no room for");
                    assert!(recent[slot].amount == 0 || recent[slot].at < now - period, "the slot reused held a buy still in the period");
                    recent[slot] = BuyMark { at: now, amount };
                    all.push((now, amount));
                }
                Err(_) => assert!(!room, "a buy the period had room for was refused"),
            }
        }
        // Every span of a period, anchored at each accepted buy: within both limits.
        for (i, (start, _)) in all.iter().enumerate() {
            let span: Vec<&(i64, u64)> = all[i..].iter().filter(|(at, _)| *at <= start + period).collect();
            assert!(span.iter().map(|x| x.1).sum::<u64>() <= period_max && span.len() <= max_buys as usize);
        }
    }
}

/// The exit rule's floor can't be met with the owner's own money, and gifts don't loosen it: coins the executor adds
/// to a position at no cost (a "buy" it pays for itself) lower the average cost only by what it gave away.
/// Splitting a sale into dust doesn't get under the floor either: each part needs at least a lamport, and the cost not
/// charged to a part stays on the rest.
#[test]
fn sound_dust_sales_dont_get_under_the_floor() {
    let mut wd = World::new();
    let budget = wd.place(1); // max_loss 50%
    wd.honest(budget).unwrap(); // 1,000,000 tokens for 0.1 SOL: 0.0001 lamports a unit
    let pos = position_of(&key(&wd.user), &wd.coin);
    // 9,999 units cost 0.9999 lamports: the pro-rata cost rounds to 0, so the floor is 0. But a sale must still bring
    // a lamport (min_out > 0), more than those units cost.
    let x = wd.amm_sell(9_999, 0);
    fails(wd.sell(&x), "BelowLimit|NoMinimum|insufficient");
    let x = wd.amm_sell(9_999, 100); // 99 after the fee
    wd.sell(&x).unwrap();
    let p = wd.position(pos).unwrap();
    assert_eq!((p.amount, p.cost), (1_000_000_000_000 - 9_999, SOL / 10), "the cost stays on what's left");
    // The rest still needs its whole floor: 0.05 SOL.
    let x = wd.amm_sell(p.amount, 50_400_000);
    fails(wd.sell(&x), "BelowFloor");
}
