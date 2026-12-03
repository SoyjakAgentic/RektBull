//! Break-it tests for budgets (docs/BUDGET_ORDERS.md): automatic buys RektBull's executor makes on its own decision,
//! within limits the order program enforces. On a blank Solana chain (LiteSVM) running the compiled program
//! (`cargo build-sbf --arch v0` first), with the stand-in exchange (programs/mock-venue) loaded at pump.fun's,
//! PumpSwap's and Jupiter's addresses. Honest buys first, then what a hacked RektBull (the executor) or anyone else
//! might try: buys, then exits (budget_sell, by the budget's exit rule) and the owner's withdrawals.
//! tests/pump_fun.rs and tests/venues.rs buy and sell with a budget on pump.fun's and PumpSwap's real programs.

use anchor_lang::prelude::{AccountMeta as AnchorMeta, Pubkey};
use anchor_lang::solana_program::{program_option::COption, program_pack::Pack, system_program};
use anchor_lang::{AccountDeserialize, InstructionData, Space, ToAccountMetas};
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

// ── Honest buys ──

#[test]
fn a_pumpswap_buy_within_the_budget() {
    let mut wd = World::new();
    let budget = wd.place(1);
    let wsol0 = wd.balance(wd.user_wsol);
    wd.honest(budget).unwrap();
    assert_eq!(wd.balance(wd.hold_coin), 1_000_000_000_000, "the coins reached the user's hold");
    assert_eq!(wd.balance(wd.fee_wsol), SOL / 1000, "1% of what was used (and the fee), in wrapped SOL");
    assert_eq!(wsol0 - wd.balance(wd.user_wsol), SOL / 10, "0.1 SOL left the user, nothing more");
    let b = wd.budget(budget).unwrap();
    assert_eq!(b.total_used, SOL / 10);
    assert_eq!(b.recent.iter().filter(|m| m.amount > 0).count(), 1, "the buy is remembered for the period");
    let p = wd.position(position_of(&key(&wd.user), &wd.coin)).expect("the coin's position");
    assert_eq!((p.cost, p.amount, p.max_loss_bps, p.budget, p.payer), (SOL / 10, 1_000_000_000_000, 5_000, budget, key(&wd.exec)));
    assert_eq!(wd.lamports(transit_of(&key(&wd.user))), 0, "transit holds nothing");
}

#[test]
fn a_curve_buy_within_the_budget_paid_in_sol() {
    let mut wd = World::new();
    let budget = wd.place(1);
    let (user0, fee0) = (wd.lamports(key(&wd.user)), wd.lamports(FEE_WALLET));
    // 0.1 SOL unwrapped; the curve uses 0.098 of it; the fee is 1% of that (and the fee); the rest back as SOL.
    let b = wd.curve_buy(budget, SOL / 10, 98 * SOL / 1000, 1_000_000_000_000);
    wd.buy(&b).unwrap();
    let fee = rektbull_orders::fee_on_used(98 * SOL / 1000);
    assert_eq!(wd.lamports(FEE_WALLET) - fee0, fee);
    assert_eq!(wd.lamports(key(&wd.user)) - user0, SOL / 10 - 98 * SOL / 1000 - fee, "the unused SOL came back");
    assert_eq!(wd.balance(wd.hold_coin), 1_000_000_000_000);
    assert_eq!(wd.budget(budget).unwrap().total_used, SOL / 10, "the whole 0.1 counts against the budget");
}

// ── The limits ──

#[test]
fn no_buy_over_the_per_trade_limit() {
    let mut wd = World::new();
    let budget = wd.place(1);
    let b = wd.amm_buy(budget, SOL / 5 + 1, SOL / 10, 1_000_000_000_000);
    fails(wd.buy(&b), "OverTrade");
    let b = wd.amm_buy(budget, SOL / 5, 198 * SOL / 1000, 2_000_000_000_000);
    wd.buy(&b).unwrap();
}

#[test]
fn the_period_limit_rolls_it_never_resets_early() {
    let mut wd = World::new();
    let budget = wd.place(1);
    // 0.2 + 0.2 + 0.1 = the 0.5 SOL a day; then nothing more for a day after the first buy.
    let b = wd.amm_buy(budget, SOL / 5, 198 * SOL / 1000, 2_000_000_000_000);
    wd.buy(&b).unwrap();
    wd.warp(3600);
    let b = wd.amm_buy(budget, SOL / 5, 198 * SOL / 1000, 2_000_000_000_000);
    wd.buy(&b).unwrap();
    wd.warp(3600);
    wd.honest(budget).unwrap();
    fails(wd.honest(budget), "OverPeriod");
    // Exactly a day after the first buy, it still counts (no span of a day ever holds more than 0.5).
    wd.warp(DAY - 2 * 3600);
    fails(wd.honest(budget), "OverPeriod");
    // A second later the first buy (0.2) has left the window: room for 0.2 again, not more.
    wd.warp(1);
    let b = wd.amm_buy(budget, SOL / 5, 198 * SOL / 1000, 2_000_000_000_000);
    wd.buy(&b).unwrap();
    fails(wd.honest(budget), "OverPeriod");
}

#[test]
fn no_more_buys_than_the_budget_allows_in_a_period() {
    let mut wd = World::new();
    let user = wd.user.insecure_clone();
    let p = BudgetParams { max_buys: 2, ..wd.params() };
    let budget = wd.place_by(&user, 1, p).unwrap();
    wd.approve(wd.user_wsol, SOL);
    let small = wd.amm_buy(budget, SOL / 100, 99 * SOL / 10_000, 100_000_000_000);
    wd.buy(&small).unwrap();
    let small = wd.amm_buy(budget, SOL / 100, 99 * SOL / 10_000, 100_000_000_000);
    wd.buy(&small).unwrap();
    let small = wd.amm_buy(budget, SOL / 100, 99 * SOL / 10_000, 100_000_000_000);
    fails(wd.buy(&small), "TooManyBuys");
    wd.warp(DAY + 1);
    wd.buy(&small).unwrap();
}

#[test]
fn the_total_limit_holds_over_the_budgets_life() {
    let mut wd = World::new();
    let budget = wd.place(1);
    // 1 SOL in all: 0.5 on day one, 0.5 on day two, then nothing on day three.
    for day in 0..2 {
        for _ in 0..2 {
            let b = wd.amm_buy(budget, SOL / 5, 198 * SOL / 1000, 2_000_000_000_000);
            wd.buy(&b).unwrap();
        }
        wd.honest(budget).unwrap();
        assert_eq!(wd.budget(budget).unwrap().total_used, (day + 1) * SOL / 2);
        wd.warp(DAY + 1);
    }
    fails(wd.honest(budget), "OverTotal");
}

#[test]
fn not_after_the_budget_ends() {
    let mut wd = World::new();
    let budget = wd.place(1);
    wd.warp(7 * DAY + 1);
    fails(wd.honest(budget), "Expired");
}

#[test]
fn the_approval_caps_it_again_and_revoking_stops_it() {
    let mut wd = World::new();
    let budget = wd.place(1);
    wd.approve(wd.user_wsol, SOL / 20);
    fails(wd.honest(budget), "insufficient funds|InsufficientFunds|0x1");
    let user = wd.user.insecure_clone();
    let i = spl_token::instruction::revoke(&TOKEN, &wd.user_wsol, &key(&user), &[]).unwrap();
    wd.send(&[ix(TOKEN, i.accounts, i.data)], &[&user]).unwrap();
    fails(wd.honest(budget), "owner does not match|OwnerMismatch|0x4");
}

// ── The price ceiling ──

#[test]
fn no_buy_above_the_market_cap_ceiling() {
    let mut wd = World::new();
    let budget = wd.place(1);
    // 0.1 SOL for 0.05% of the supply: a 200 SOL market cap, over the budget's 150.
    let b = wd.amm_buy(budget, SOL / 10, 99 * SOL / 1000, 500_000_000_000);
    fails(wd.buy(&b), "AboveMcap");
    // The same at 150 SOL exactly is allowed.
    let coins = (SUPPLY as u128 * (SOL / 10) as u128 / (150 * SOL) as u128) as u64;
    let b = wd.amm_buy(budget, SOL / 10, 99 * SOL / 1000, coins + 1);
    wd.buy(&b).unwrap();
}

#[test]
fn the_ceiling_is_on_what_was_paid_not_on_a_quote() {
    // A sandwich (or a hacked executor) moves the price before the buy: the coins delivered are fewer, and the buy is
    // refused on what actually happened. Here the exchange delivers 40% fewer coins than an honest one.
    let mut wd = World::new();
    let budget = wd.place(1);
    let b = wd.amm_buy(budget, SOL / 10, 99 * SOL / 1000, 600_000_000_000);
    fails(wd.buy(&b), "AboveMcap");
    assert_eq!(wd.budget(budget).unwrap().total_used, 0, "nothing was spent");
}

#[test]
fn a_buy_needs_a_minimum_and_meets_it() {
    let mut wd = World::new();
    let budget = wd.place(1);
    let mut b = wd.amm_buy(budget, SOL / 10, 99 * SOL / 1000, 1_000_000_000_000);
    b.min_out = 0;
    fails(wd.buy(&b), "NoMinimum");
    b.min_out = 1_000_000_000_001;
    fails(wd.buy(&b), "BelowLimit");
}

// ── Which coins ──

#[test]
fn no_coin_someone_can_print_or_freeze() {
    let mut wd = World::new();
    let budget = wd.place(1);
    let printer = Pubkey::new_unique();
    for (mint_auth, freeze_auth) in [(Some(printer), None), (None, Some(printer))] {
        wd.mint(wd.coin, SUPPLY, mint_auth, freeze_auth);
        fails(wd.honest(budget), "MintNotAllowed");
    }
    wd.mint(wd.coin, SUPPLY, None, None);
    wd.honest(budget).unwrap();
}

#[test]
fn no_coin_with_a_dangerous_token_2022_extension() {
    let mut wd = World::new();
    let budget = wd.place(1);
    // Permanent delegate (12), transfer hook (14), transfer fee (1), default frozen (6), non-transferable (9).
    for (kind, len) in [(12u16, 32usize), (14, 64), (1, 108), (6, 1), (9, 0)] {
        let coin = Pubkey::new_unique();
        wd.mint_2022(coin, kind, &vec![1u8; len]);
        let mut b = wd.amm_buy(budget, SOL / 10, 99 * SOL / 1000, 1_000_000_000_000);
        b.coin = coin;
        b.coin_program = spl_token_2022::ID;
        b.hold_out = ata(&hold_of(&b.owner), &coin, &spl_token_2022::ID);
        fails(wd.buy(&b), "MintNotAllowed");
    }
}

#[test]
fn never_wrapped_sol_as_the_coin() {
    let mut wd = World::new();
    let budget = wd.place(1);
    let mut b = wd.amm_buy(budget, SOL / 10, 99 * SOL / 1000, 1_000_000_000_000);
    b.coin = WSOL_MINT;
    b.hold_out = ata(&hold_of(&b.owner), &WSOL_MINT, &TOKEN);
    fails(wd.buy(&b), "BadFill");
}

// ── Only buys, only on pump.fun and PumpSwap ──

#[test]
fn only_pump_fun_and_pumpswap_and_only_their_buys() {
    let mut wd = World::new();
    let budget = wd.place(1);
    let mut b = wd.amm_buy(budget, SOL / 10, 99 * SOL / 1000, 1_000_000_000_000);
    b.venue_data = venue_data(AMM_SELL, 0, 99 * SOL / 1000, 1_000_000_000_000);
    fails(wd.buy(&b), "VenueNotAllowed");
    // Jupiter is an order venue, not a budget venue.
    let mut b = wd.amm_buy(budget, SOL / 10, 99 * SOL / 1000, 1_000_000_000_000);
    b.venue = JUPITER_V6;
    b.venue_data = venue_data(ROUTE, 0, 99 * SOL / 1000, 1_000_000_000_000);
    fails(wd.buy(&b), "VenueNotAllowed");
    // Nor any other program.
    let mut b = wd.amm_buy(budget, SOL / 10, 99 * SOL / 1000, 1_000_000_000_000);
    b.venue = TOKEN;
    fails(wd.buy(&b), "VenueNotAllowed");
}

// ── Who ──

#[test]
fn only_the_named_executor_can_buy() {
    let mut wd = World::new();
    let budget = wd.place(1);
    let stranger = Keypair::new();
    wd.set_lamports(key(&stranger), SOL);
    let b = wd.amm_buy(budget, SOL / 10, 99 * SOL / 1000, 1_000_000_000_000);
    fails(wd.buy_by(&stranger, &b), "NotExecutor");
}

#[test]
fn the_coins_only_go_to_the_owner() {
    let mut wd = World::new();
    let budget = wd.place(1);
    let thief = Pubkey::new_unique();
    let thief_coin = wd.token_account(wd.coin, thief, 0);
    let mut b = wd.amm_buy(budget, SOL / 10, 99 * SOL / 1000, 1_000_000_000_000);
    b.hold_out = thief_coin;
    fails(wd.buy(&b), "ConstraintTokenOwner|2015|ConstraintAssociated|2009");
    // Nor can the exchange pay them anywhere but transit: then nothing reaches the owner.
    let mut b = wd.amm_buy(budget, SOL / 10, 99 * SOL / 1000, 1_000_000_000_000);
    b.venue_accounts[7] = w(thief_coin); // transit's account for the coin (PumpSwap's pool comes first)
    fails(wd.buy(&b), "BelowLimit");
    assert_eq!(wd.balance(thief_coin), 0);
}

#[test]
fn the_input_is_only_the_owners_wrapped_sol() {
    let mut wd = World::new();
    let budget = wd.place(1);
    // Someone else's wrapped SOL, approved to the same delegate for their own orders: refused.
    let other = Keypair::new();
    let other_wsol = wd.token_account(WSOL_MINT, key(&other), SOL);
    let i = spl_token::instruction::approve(&TOKEN, &other_wsol, &delegate(), &key(&other), &[], SOL).unwrap();
    wd.set_lamports(key(&other), SOL);
    wd.send(&[ix(TOKEN, i.accounts, i.data)], &[&other]).unwrap();
    let mut b = wd.amm_buy(budget, SOL / 10, 99 * SOL / 1000, 1_000_000_000_000);
    b.source = other_wsol;
    fails(wd.buy(&b), "ConstraintTokenOwner|2015");
    // The owner's coins (approved for a stop-loss) are not wrapped SOL: refused.
    let mut b = wd.amm_buy(budget, SOL / 10, 99 * SOL / 1000, 1_000_000_000_000);
    b.input_mint = wd.coin;
    b.source = wd.user_coin;
    fails(wd.buy(&b), "BadFill|ConstraintTokenMint|2014");
}

#[test]
fn the_owner_cancels_any_time_nobody_else_can() {
    let mut wd = World::new();
    let budget = wd.place(1);
    let stranger = Keypair::new();
    wd.set_lamports(key(&stranger), SOL);
    fails(wd.cancel(&stranger, budget), "NotOwner");
    let exec = wd.exec.insecure_clone();
    fails(wd.cancel(&exec, budget), "NotOwner");
    let user = wd.user.insecure_clone();
    let user0 = wd.lamports(key(&user));
    wd.cancel(&user, budget).unwrap();
    assert!(wd.budget(budget).is_none());
    assert_eq!(wd.lamports(key(&user)) - user0 + 5000, wd.rent(8 + rektbull_orders::Budget::INIT_SPACE), "its rent came back");
    fails(wd.honest(budget), "AccountNotInitialized|3012");
}

#[test]
fn nobody_can_place_a_budget_for_someone_else() {
    let mut wd = World::new();
    // The executor names itself executor of a budget at the user's address: the address is derived from the signer.
    let exec = wd.exec.insecure_clone();
    let p = wd.params();
    let theirs = wd.place_by(&exec, 1, p).unwrap();
    assert_ne!(theirs, budget_pda(&key(&wd.user), 1));
    // And a budget whose owner is the executor can't take the user's wrapped SOL.
    let mut b = wd.amm_buy(theirs, SOL / 10, 99 * SOL / 1000, 1_000_000_000_000);
    b.owner = key(&exec);
    b.hold_out = Pubkey::new_unique();
    fails(wd.buy(&b), "ConstraintTokenOwner|2015|BadFill");
}

#[test]
fn bad_budgets_are_refused() {
    let mut wd = World::new();
    let user = wd.user.insecure_clone();
    let now = wd.now();
    let base = wd.params();
    let bad = [
        BudgetParams { per_trade_max: 0, ..base.clone() },
        BudgetParams { per_trade_max: base.period_max + 1, ..base.clone() },
        BudgetParams { period_max: base.total_max + 1, ..base.clone() },
        BudgetParams { period_secs: 3599, ..base.clone() },
        BudgetParams { period_secs: 7 * DAY + 1, ..base.clone() },
        BudgetParams { max_buys: 0, ..base.clone() },
        BudgetParams { max_buys: 33, ..base.clone() },
        BudgetParams { valid_until: now, ..base.clone() },
        BudgetParams { valid_until: now + 30 * DAY + 1, ..base.clone() },
        BudgetParams { executor: Pubkey::default(), ..base.clone() },
        BudgetParams { max_loss_bps: 10_001, ..base.clone() },
    ];
    for (i, p) in bad.into_iter().enumerate() {
        fails(wd.place_by(&user, i as u64, p).map(|_| ()), "BadOrder");
    }
    fails(wd.place_by(&user, 99, BudgetParams { max_mcap_lamports: 0, ..base.clone() }).map(|_| ()), "NoMinimum");
    wd.place_by(&user, 100, BudgetParams { valid_until: now + 30 * DAY, max_buys: 32, ..base }).unwrap();
}

#[test]
fn the_exchange_cant_use_the_budget_to_take_more() {
    // A venue that tries to pull more wrapped SOL than the buy moved to transit: transit only holds this buy's input.
    let mut wd = World::new();
    let budget = wd.place(1);
    let b = wd.amm_buy(budget, SOL / 10, SOL / 10 + 1, 1_000_000_000_000);
    fails(wd.buy(&b), "insufficient funds|0x1");
    // And one that uses it all leaves no room for the fee: refused, rather than fee-free.
    let b = wd.amm_buy(budget, SOL / 10, SOL / 10, 1_000_000_000_000);
    fails(wd.buy(&b), "NoRoomForFee");
    assert_eq!(wd.budget(budget).unwrap().total_used, 0);
}

// ── Exits: the budget's exit rule ──

#[test]
fn a_sale_by_the_exit_rule_sol_to_the_owner() {
    let mut wd = World::new();
    let budget = wd.place(1);
    wd.honest(budget).unwrap();
    let (user0, fee0, exec0) = (wd.lamports(key(&wd.user)), wd.lamports(FEE_WALLET), wd.lamports(key(&wd.exec)));
    // All of it, through PumpSwap, for 0.2 SOL (a take-profit at 2x): 99% to the user as native SOL, 1% fee.
    let x = wd.amm_sell(1_000_000_000_000, SOL / 5);
    wd.sell(&x).unwrap();
    assert_eq!(wd.lamports(key(&wd.user)) - user0, SOL / 5 - SOL / 500, "the SOL reached the user, nobody else");
    assert_eq!(wd.lamports(FEE_WALLET) - fee0, SOL / 500, "1% of the SOL out");
    assert!(wd.position(x.position).is_none(), "sold out: the position is closed");
    assert!(!wd.exists(wd.hold_coin), "and the hold's emptied account");
    let rents = wd.rent(8 + rektbull_orders::Position::INIT_SPACE) + wd.rent(spl_token::state::Account::LEN);
    assert!(wd.lamports(key(&wd.exec)) + 5000 >= exec0 + rents, "their rent back to the executor who paid it");
    assert_eq!(wd.lamports(transit_of(&key(&wd.user))), 0, "transit holds nothing");
}

#[test]
fn a_sale_on_the_curve_paid_in_sol() {
    let mut wd = World::new();
    let budget = wd.place(1);
    wd.honest(budget).unwrap();
    let user0 = wd.lamports(key(&wd.user));
    let x = wd.curve_sell(1_000_000_000_000, SOL / 10);
    wd.sell(&x).unwrap();
    assert_eq!(wd.lamports(key(&wd.user)) - user0, SOL / 10 - SOL / 1000);
}

#[test]
fn never_below_the_exit_rules_floor() {
    let mut wd = World::new();
    let budget = wd.place(1); // max_loss 50%: the coins cost 0.1 SOL, a sale must bring at least 0.05
    wd.honest(budget).unwrap();
    // 0.0505 SOL out, 0.049995 after the fee: under the floor.
    let x = wd.amm_sell(1_000_000_000_000, 50_500_000);
    fails(wd.sell(&x), "BelowFloor");
    // 0.0506 out, 0.050094 after the fee: allowed (a stop-loss at about -50%).
    let x = wd.amm_sell(1_000_000_000_000, 50_600_000);
    wd.sell(&x).unwrap();
}

#[test]
fn a_partial_sale_is_measured_pro_rata_and_the_rest_keeps_its_cost() {
    let mut wd = World::new();
    let budget = wd.place(1);
    wd.honest(budget).unwrap();
    // Half the coins cost 0.05: the floor is 0.025.
    let x = wd.amm_sell(500_000_000_000, 25_300_000); // 0.025047 after the fee
    wd.sell(&x).unwrap();
    let p = wd.position(x.position).unwrap();
    assert_eq!((p.amount, p.cost), (500_000_000_000, SOL / 20), "the rest of the coins and what they cost");
    let x = wd.amm_sell(500_000_000_000, 25_000_000);
    fails(wd.sell(&x), "BelowFloor");
    // Not more than the position.
    let x = wd.amm_sell(500_000_000_001, SOL);
    fails(wd.sell(&x), "OverPosition");
}

#[test]
fn the_exit_rule_from_never_at_a_loss_to_any_price() {
    for (max_loss, at_cost_ok, at_one_lamport_ok) in [(0u16, true, false), (10_000, true, true)] {
        let mut wd = World::new();
        let user = wd.user.insecure_clone();
        let p = BudgetParams { max_loss_bps: max_loss, ..wd.params() };
        let budget = wd.place_by(&user, 1, p).unwrap();
        wd.approve(wd.user_wsol, SOL);
        wd.honest(budget).unwrap();
        // A tenth of the coins, worth 0.01 at cost.
        let x = wd.amm_sell(100_000_000_000, 9_999_999);
        let res = wd.sell(&x);
        if max_loss == 0 { fails(res, "BelowFloor") } else { res.unwrap() }
        let x = wd.amm_sell(100_000_000_000, 10_102_000);
        assert_eq!(wd.sell(&x).is_ok(), at_cost_ok, "at cost, after the fee");
        let x = wd.amm_sell(100_000_000_000, 100);
        assert_eq!(wd.sell(&x).is_ok(), at_one_lamport_ok, "at almost nothing");
    }
}

#[test]
fn a_sale_is_only_a_sale_on_pump_fun_or_pumpswap() {
    let mut wd = World::new();
    let budget = wd.place(1);
    wd.honest(budget).unwrap();
    let mut x = wd.amm_sell(1_000_000_000_000, SOL / 5);
    x.venue_data = venue_data(AMM_BUY, 0, 1_000_000_000_000, SOL / 5);
    fails(wd.sell(&x), "VenueNotAllowed");
    let mut x = wd.amm_sell(1_000_000_000_000, SOL / 5);
    x.venue = JUPITER_V6;
    x.venue_data = venue_data(ROUTE, 0, 1_000_000_000_000, SOL / 5);
    fails(wd.sell(&x), "VenueNotAllowed");
}

#[test]
fn only_the_positions_executor_sells_and_the_sol_only_reaches_the_owner() {
    let mut wd = World::new();
    let budget = wd.place(1);
    wd.honest(budget).unwrap();
    let stranger = Keypair::new();
    wd.set_lamports(key(&stranger), SOL);
    let x = wd.amm_sell(1_000_000_000_000, SOL / 5);
    fails(wd.sell_by(&stranger, &x), "NotExecutor");
    // An exchange paying the SOL anywhere but transit: nothing reaches the owner, refused.
    let thief_wsol = wd.token_account(WSOL_MINT, Pubkey::new_unique(), 0);
    let mut x = wd.amm_sell(1_000_000_000_000, SOL / 5);
    x.venue_accounts[7] = w(thief_wsol); // transit's wrapped-SOL account (after the pool)
    fails(wd.sell(&x), "BelowLimit");
    assert_eq!(wd.balance(thief_wsol), 0);
    // Coins from another account than the hold's: refused.
    let mut x = wd.amm_sell(1_000_000_000_000, SOL / 5);
    x.hold_in = wd.user_coin;
    fails(wd.sell(&x), "ConstraintTokenOwner|2015");
    // The payer must be the position's.
    let mut x = wd.amm_sell(1_000_000_000_000, SOL / 5);
    x.payer = key(&stranger);
    fails(wd.sell(&x), "BadFill");
}

#[test]
fn stray_coins_in_the_hold_cant_be_sold_but_can_be_withdrawn() {
    let mut wd = World::new();
    let budget = wd.place(1);
    wd.honest(budget).unwrap();
    // Someone sends the hold more of the coin: the position is still a million tokens.
    let hold = hold_of(&key(&wd.user));
    let hold_coin = wd.hold_coin;
    wd.token_account_at(hold_coin, wd.coin, hold, 3_000_000_000_000);
    let x = wd.amm_sell(1_000_000_000_001, SOL);
    fails(wd.sell(&x), "OverPosition");
    let x = wd.amm_sell(1_000_000_000_000, SOL / 5);
    wd.sell(&x).unwrap();
    assert!(wd.position(x.position).is_none(), "the position sold out");
    assert_eq!(wd.balance(wd.hold_coin), 2_000_000_000_000, "the strays stay, and the account isn't closed");
    let user = wd.user.insecure_clone();
    let to = wd.user_coin;
    wd.withdraw_by(&user, to, false).unwrap();
    assert_eq!(wd.balance(wd.user_coin), 2_000_000_000_000, "withdrawn without a position");
}

#[test]
fn positions_still_sell_after_the_budget_is_cancelled() {
    let mut wd = World::new();
    let budget = wd.place(1);
    wd.honest(budget).unwrap();
    let user = wd.user.insecure_clone();
    wd.cancel(&user, budget).unwrap();
    fails(wd.honest(budget), "AccountNotInitialized|3012");
    let x = wd.amm_sell(1_000_000_000_000, SOL / 5);
    wd.sell(&x).unwrap();
}

#[test]
fn the_owner_withdraws_any_time_nobody_else_can() {
    let mut wd = World::new();
    let budget = wd.place(1);
    wd.honest(budget).unwrap();
    // The executor (or anyone) can't withdraw to themselves: the hold is the signer's own.
    let exec = wd.exec.insecure_clone();
    let theirs = wd.token_account(wd.coin, key(&exec), 0);
    fails(wd.withdraw_by(&exec, theirs, true), "ConstraintTokenOwner|ConstraintSeeds|2015|2006");
    // An open position can't be left behind: without its payer the withdrawal is refused.
    let user = wd.user.insecure_clone();
    let to = wd.user_coin;
    fails(wd.withdraw_by(&user, to, false), "BadFill");
    // Nor to anyone but the owner, even signed by the owner.
    fails(wd.withdraw_by(&user, theirs, true), "ConstraintTokenOwner|2015");
    let exec0 = wd.lamports(key(&exec));
    wd.withdraw_by(&user, to, true).unwrap();
    assert_eq!(wd.balance(wd.user_coin), 1_000_000_000_000, "the coins in the user's own account");
    assert!(wd.position(position_of(&key(&user), &wd.coin)).is_none(), "the position closed");
    assert!(!wd.exists(wd.hold_coin));
    assert_eq!(wd.lamports(key(&exec)) - exec0, wd.rent(8 + rektbull_orders::Position::INIT_SPACE) + wd.rent(spl_token::state::Account::LEN), "the rent back to who paid it");
    // Nothing left to sell.
    let x = wd.amm_sell(1, 1);
    fails(wd.sell(&x), "AccountNotInitialized|3012");
}

#[test]
fn buys_add_up_in_one_position_from_one_budget_only() {
    let mut wd = World::new();
    let budget = wd.place(1);
    wd.honest(budget).unwrap();
    wd.honest(budget).unwrap();
    let p = wd.position(position_of(&key(&wd.user), &wd.coin)).unwrap();
    assert_eq!((p.cost, p.amount), (SOL / 5, 2_000_000_000_000));
    // The owner's second budget can't buy the coin while the first holds it.
    let user = wd.user.insecure_clone();
    let p = wd.params();
    let other = wd.place_by(&user, 2, p).unwrap();
    fails(wd.honest(other), "PositionElsewhere");
}
