//! Re-review of the fixes for the budgets audit (Fable 5.2, 2 December 2026): the hold's associated token account and
//! close_if_empty (F-1), `out_before` in swap (F-2), the canonical PumpSwap pool (I-1). Its findings N-1 and N-2 are
//! fixed: their tests (`n1_`, `n2_`) now assert the safe behaviour; the `held_` tests assert what held; `info_` tests
//! record behaviour worth knowing. The helpers are copied from tests/fable2_budgets.rs (unchanged).
#![allow(dead_code, unused_imports)]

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

impl World {
    fn stranger_sends(&mut self, mint: Pubkey, to: Pubkey, amount: u64) {
        let stranger = Keypair::new();
        self.set_lamports(key(&stranger), SOL);
        let from = self.token_account(mint, key(&stranger), amount);
        let send = conv(spl_token::instruction::transfer(&TOKEN, &from, &to, &key(&stranger), &[], amount).unwrap());
        self.send(&[send], &[&stranger]).unwrap();
    }
    /// Sends one instruction and returns the compute units it used.
    fn units(&mut self, i: Instruction, signer: &Keypair) -> u64 {
        let tx = Transaction::new(&[signer], Message::new(&[i], Some(&signer.pubkey())), self.svm.latest_blockhash());
        let res = self.svm.send_transaction(tx).map_err(|e| format!("{:?} :: {}", e.err, e.meta.logs.join(" | "))).unwrap();
        self.svm.expire_blockhash();
        res.compute_units_consumed
    }
    fn buy_ix(&mut self, b: &Buy) -> Instruction {
        let t = transit_of(&b.owner);
        if !self.exists(b.transit_in) { self.token_account_at(b.transit_in, b.input_mint, t, 0); }
        if !self.exists(b.transit_out) { self.token_account_at(b.transit_out, b.coin, t, 0); }
        if !self.exists(b.hold_out) { self.token_account_at(b.hold_out, b.coin, hold_of(&b.owner), 0); }
        let mut metas = rektbull_orders::accounts::BudgetBuy {
            executor: key(&self.exec), budget: b.budget, owner: b.owner, delegate: delegate(), transit: t, hold: hold_of(&b.owner),
            source: b.source, input_mint: b.input_mint, transit_in: b.transit_in, input_token_program: TOKEN,
            output_mint: b.coin, transit_out: b.transit_out, hold_out: b.hold_out, output_token_program: b.coin_program,
            position: position_of(&b.owner, &b.coin), fee_wallet: FEE_WALLET, fee_in: b.fee_in, venue: b.venue, system_program: system_program::ID,
        }
        .to_account_metas(None);
        metas.extend(b.venue_accounts.iter().cloned());
        ix(rektbull_orders::ID, metas, rektbull_orders::instruction::BudgetBuy { amount_in: b.amount_in, min_out: b.min_out, unwrap_in: b.unwrap_in, venue_data: b.venue_data.clone() }.data())
    }
}

// ── N-1 (Low): coins parked in transit's account for a sale block the exit as the service builds it ──

/// Was: coins parked in transit's account for a sale (anyone can send to it) were "returned" to the hold with the
/// unused input, so the hold's balance didn't drop and the sale was refused, every time. Now a budget sale counts what
/// transit held at entry as sold-and-returned: the sale goes through, and the parked coins end up in the owner's hold,
/// outside the position.
#[test]
fn n1_coins_parked_in_transits_sale_account_dont_block_an_exit() {
    let mut wd = World::new();
    let budget = wd.place(1);
    wd.honest(budget).unwrap(); // 1,000,000 tokens for 0.1 SOL
    let x = wd.amm_sell(1_000_000_000_000, SOL / 5);
    wd.token_account_at(x.transit_in, wd.coin, transit_of(&key(&wd.user)), 0);
    wd.stranger_sends(wd.coin, x.transit_in, 1_000_000_000_000);
    let user0 = wd.lamports(key(&wd.user));
    wd.sell(&x).unwrap();
    assert!(wd.position(x.position).is_none(), "the take-profit happened: sold out");
    assert_eq!(wd.lamports(key(&wd.user)) - user0, SOL / 5 - SOL / 500, "the proceeds, less 1%, to the owner");
    assert_eq!(wd.balance(wd.hold_coin), 1_000_000_000_000, "the parked coins are the owner's, in the hold");
    assert_eq!(wd.balance(x.transit_in), 0, "transit holds nothing");
    // An exchange told to sell the parked coins too (more than this sale took from the hold) is refused: it would
    // count as selling more than the sale's amount.
    wd.honest(budget).unwrap();
    let mut y = wd.amm_sell(1_000_000_000_000, SOL / 5);
    y.transit_in = x.transit_in;
    y.venue_accounts[2] = w(x.transit_in); // transit's account for the coin (after the pool)
    y.venue_data = venue_data(AMM_SELL, 0x80, 2_000_000_000_000, SOL / 5);
    wd.token_account_at(x.transit_in, wd.coin, transit_of(&key(&wd.user)), 0); // closed, empty, after the sale
    wd.stranger_sends(wd.coin, x.transit_in, 1_000_000_000_000);
    fails(wd.sell(&y), "BadFill");
}

// ── What held ──

/// F-1: a sale that sells a position out through a hold account the executor can close (holding coins anyone sent)
/// leaves that account open and closes the position; the owner then withdraws the hold's own account.
#[test]
fn held_f1_a_sold_out_sale_through_a_trap_account_isnt_blocked_either() {
    let mut wd = World::new();
    let budget = wd.place(1);
    let (user, coin) = (key(&wd.user), wd.coin);
    wd.honest(budget).unwrap();
    let trap = wd.account_with_the_executors_close_authority(coin, hold_of(&user));
    wd.stranger_sends(coin, trap, 1_000_000_000_000);
    let mut x = wd.amm_sell(1_000_000_000_000, SOL / 5);
    x.hold_in = trap;
    wd.sell(&x).unwrap();
    assert!(wd.position(x.position).is_none() && wd.exists(trap));
    let to = wd.user_coin;
    wd.withdraw_from(coin, wd.hold_coin, to, None).unwrap();
    assert_eq!(wd.balance(to), 1_000_000_000_000);
}

/// F-1: the hold's account must be the associated token account of the coin's own token program; any other account of
/// the hold's is refused, with or without a close authority.
#[test]
fn held_f1_only_the_holds_associated_token_account() {
    let mut wd = World::new();
    let budget = wd.place(1);
    let other = wd.token_account(wd.coin, hold_of(&key(&wd.user)), 0);
    let mut b = wd.amm_buy(budget, SOL / 10, 99 * SOL / 1000, 1_000_000_000_000);
    b.hold_out = other;
    fails(wd.buy(&b), "ConstraintAssociated|2009");
    // The Token-2022 address for a Token coin isn't it either.
    let mut b = wd.amm_buy(budget, SOL / 10, 99 * SOL / 1000, 1_000_000_000_000);
    b.hold_out = ata(&hold_of(&key(&wd.user)), &wd.coin, &spl_token_2022::ID);
    wd.token_account_in(b.hold_out, wd.coin, hold_of(&key(&wd.user)), 0, TOKEN);
    fails(wd.buy(&b), "ConstraintAssociated|2009");
}

/// F-2: what transit's output account held before the buy can't be spent by the exchange call to look like output
/// elsewhere: a call that takes from it leaves less than `out_before`, and the buy is undone.
#[test]
fn held_f2_the_exchange_cant_spend_what_transit_already_held() {
    let mut wd = World::new();
    let budget = wd.place(1);
    let transit = transit_of(&key(&wd.user));
    let mut b = wd.amm_buy(budget, SOL / 10, 99 * SOL / 1000, 1_000_000_000_000);
    wd.token_account_at(b.transit_out, wd.coin, transit, 0);
    wd.stranger_sends(wd.coin, b.transit_out, 1_000_000_000_000);
    // The stand-in's "move tokens with whatever signer was passed" (op 3), signed by transit: transit's earlier
    // balance straight to the hold, to pass as the buy's output.
    b.venue_data = venue_data(AMM_BUY, 0x83, 1_000_000_000_000, 0);
    b.venue_accounts = vec![w(rektbull_orders::canonical_pool(&wd.coin)), w(transit), w(b.transit_out), r(wd.coin), w(wd.hold_coin), r(TOKEN)];
    fails(wd.buy(&b), "Math");
    assert_eq!(wd.balance(wd.hold_coin), 0);
}

/// F-2 and N-1: a gift to transit's accounts doesn't block a sale through PumpSwap either, on either side: wrapped SOL
/// sent to transit's wrapped-SOL account reaches the owner with the proceeds, and coins sent to transit's coin account
/// end up in the owner's hold, outside the position.
#[test]
fn held_f2_gifts_to_transit_dont_block_a_sale() {
    let mut wd = World::new();
    let budget = wd.place(1);
    wd.honest(budget).unwrap();
    let transit = transit_of(&key(&wd.user));
    let x = wd.amm_sell(1_000_000_000_000, SOL / 5);
    wd.token_account_at(x.transit_in, wd.coin, transit, 0);
    wd.token_account_at(x.transit_wsol.unwrap(), WSOL_MINT, transit, 0);
    wd.stranger_sends(wd.coin, x.transit_in, 7);
    // Wrapped SOL: a system transfer and sync_native by the stranger.
    let stranger = Keypair::new();
    wd.set_lamports(key(&stranger), SOL);
    let give = [
        conv(system_instruction::transfer(&key(&stranger), &x.transit_wsol.unwrap(), 1_000)),
        conv(spl_token::instruction::sync_native(&TOKEN, &x.transit_wsol.unwrap()).unwrap()),
    ];
    wd.send(&give, &[&stranger]).unwrap();
    let user0 = wd.lamports(key(&wd.user));
    wd.sell(&x).unwrap();
    assert_eq!(wd.lamports(key(&wd.user)) - user0, (SOL / 5 + 1_000) - (SOL / 5 + 1_000) / 100, "the proceeds and the gift, less 1%");
    assert!(wd.position(x.position).is_none(), "sold out");
    assert_eq!((wd.balance(x.transit_in), wd.balance(wd.hold_coin)), (0, 7), "the seven units are the owner's, in the hold");
}

// ── Worth knowing ──

/// Was: `delivered` was the hold's balance rise, so coins moved straight to the hold from another of transit's accounts
/// (the stand-in's "move transit's tokens" call) counted as a buy that paid nothing. Now delivered is never more than
/// what came through transit's output account (N-2): that buy delivers nothing, and is refused.
#[test]
fn n2_delivered_counts_only_what_came_through_transits_output_account() {
    let mut wd = World::new();
    let budget = wd.place(1);
    let transit = transit_of(&key(&wd.user));
    let stray = wd.token_account(wd.coin, transit, 0);
    wd.stranger_sends(wd.coin, stray, 1_000_000_000_000);
    let mut b = wd.amm_buy(budget, SOL / 10, 99 * SOL / 1000, 1_000_000_000_000);
    b.venue_data = venue_data(AMM_BUY, 0x83, 1_000_000_000_000, 0);
    b.venue_accounts = vec![w(rektbull_orders::canonical_pool(&wd.coin)), w(transit), w(stray), r(wd.coin), w(wd.hold_coin), r(TOKEN)];
    let wsol0 = wd.balance(wd.user_wsol);
    fails(wd.buy(&b), "BelowLimit");
    assert_eq!(wd.balance(wd.user_wsol), wsol0, "nothing left the user");
    assert!(wd.position(position_of(&b.owner, &wd.coin)).is_none());
}

/// The order program's own compute units for a budget buy on PumpSwap and on the curve, with the stand-in exchange
/// (the real exchanges' cost comes on top): printed with `-- --nocapture`.
#[test]
fn info_compute_units_of_a_budget_buy() {
    let mut wd = World::new();
    let budget = wd.place(1);
    let exec = wd.exec.insecure_clone();
    let b = wd.amm_buy(budget, SOL / 10, 99 * SOL / 1000, 1_000_000_000_000);
    let i = wd.buy_ix(&b);
    let amm = wd.units(i, &exec);
    let b = wd.curve_buy(budget, SOL / 10, 98 * SOL / 1000, 1_000_000_000_000);
    let i = wd.buy_ix(&b);
    let curve = wd.units(i, &exec);
    println!("budget_buy compute units, stand-in exchange included: PumpSwap {amm} (first buy, opens the position), curve {curve}");
    assert!(amm < 200_000 && curve < 200_000);
}
