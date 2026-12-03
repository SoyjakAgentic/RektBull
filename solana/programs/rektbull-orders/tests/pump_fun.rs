//! The order program against pump.fun's real program, on a local chain holding copies of pump.fun's program,
//! its fee program and one live bonding curve from mainnet (scripts/pump_fixtures.py saves them in
//! solana/fixtures/pump/). Ignored by default because it needs those copies:
//!
//!   python3 -I scripts/pump_fixtures.py && cargo build-sbf --arch v0 && cargo test -p rektbull-orders --test pump_fun -- --ignored
//!
//! It checks, with pump.fun's current v3 instructions and transit as pump.fun's trader:
//! - a signed limit buy paid in wrapped SOL, sent to pump.fun as native SOL, filled by the executor key at
//!   pump.fun's own price, with 1% to the fee wallet;
//! - a limit pump.fun can't meet, refused;
//! - a signed stop-loss sale back for native SOL, 1% to the fee wallet;
//! - transit left holding nothing;
//! - a budget's automatic buy on the curve, refused with a market-cap ceiling under the curve's price and made with
//!   one above it, into the user's hold; then its exit, sold back on the curve by the budget's exit rule, the SOL to
//!   the user (docs/BUDGET_ORDERS.md).

use anchor_lang::prelude::{AccountMeta as AnchorMeta, Pubkey};
use anchor_lang::solana_program::{program_option::COption, program_pack::Pack, system_program};
use anchor_lang::{InstructionData, ToAccountMetas};
use anchor_spl::associated_token::{get_associated_token_address_with_program_id as ata, spl_associated_token_account};
use anchor_spl::token::spl_token;
use anchor_spl::token_2022::spl_token_2022;
use base64::Engine;
use litesvm::LiteSVM;
use rektbull_orders::{BudgetParams, OrderParams, BUDGET_SEED, DELEGATE_SEED, FEE_WALLET, HOLD_SEED, ORDER_SEED, POSITION_SEED, PUMP_FUN, TRANSIT_SEED, WSOL_MINT};
use solana_account::Account;
use solana_address::Address;
use solana_instruction::{AccountMeta, Instruction};
use solana_keypair::Keypair;
use solana_message::Message;
use solana_signer::Signer;
use solana_transaction::Transaction;
use std::str::FromStr;

const SOL: u64 = 1_000_000_000;
const FEE_PROGRAM: &str = "pfeeUxB6jkeY1Hxd7CsFCAjcbHA9rWtchMGdZ6VojVZ";

fn a(p: &Pubkey) -> Address { Address::new_from_array(p.to_bytes()) }
fn pk(x: &Address) -> Pubkey { Pubkey::new_from_array(x.to_bytes()) }
fn key(k: &Keypair) -> Pubkey { pk(&k.pubkey()) }
fn root() -> String { format!("{}/../..", env!("CARGO_MANIFEST_DIR")) }
fn fixtures() -> String { format!("{}/fixtures/pump", root()) }
fn delegate() -> Pubkey { Pubkey::find_program_address(&[DELEGATE_SEED], &rektbull_orders::ID).0 }
/// The user's own transit (each owner has one: second AI audit, M-1); the test user has a fixed key.
fn user_keypair() -> Keypair { Keypair::new_from_array([7u8; 32]) }
fn transit() -> Pubkey { Pubkey::find_program_address(&[TRANSIT_SEED, key(&user_keypair()).as_ref()], &rektbull_orders::ID).0 }
fn hold() -> Pubkey { Pubkey::find_program_address(&[HOLD_SEED, key(&user_keypair()).as_ref()], &rektbull_orders::ID).0 }
fn position(mint: Pubkey) -> Pubkey { Pubkey::find_program_address(&[POSITION_SEED, key(&user_keypair()).as_ref(), mint.as_ref()], &rektbull_orders::ID).0 }
fn ix(program: Pubkey, metas: Vec<AnchorMeta>, data: Vec<u8>) -> Instruction {
    Instruction {
        program_id: a(&program),
        accounts: metas.into_iter().map(|m| AccountMeta { pubkey: a(&m.pubkey), is_signer: m.is_signer, is_writable: m.is_writable }).collect(),
        data,
    }
}
fn w(p: Pubkey) -> AnchorMeta { AnchorMeta::new(p, false) }
fn r(p: Pubkey) -> AnchorMeta { AnchorMeta::new_readonly(p, false) }
/// An Anchor instruction id: the first 8 bytes of sha256("global:<name>") (pump.fun is an Anchor program).
fn disc(name: &str) -> Vec<u8> { use sha2::Digest; sha2::Sha256::digest(format!("global:{name}").as_bytes())[..8].to_vec() }

struct Pump {
    svm: LiteSVM,
    c: serde_json::Value,
    mint: Pubkey,
    mint_program: Pubkey,
    user: Keypair,
    exec: Keypair,
}

impl Pump {
    fn new() -> Pump {
        let curves: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(format!("{}/curves.json", fixtures())).expect("run scripts/pump_fixtures.py first")).unwrap();
        let c = curves["v3"].clone();
        assert!(c.is_object(), "the fixtures have no v3 curve; run scripts/pump_fixtures.py again");
        let mut svm = LiteSVM::new();
        svm.add_program_from_file(a(&rektbull_orders::ID), format!("{}/target/deploy/rektbull_orders.so", root())).unwrap();
        svm.add_program_from_file(a(&PUMP_FUN), format!("{}/pump.so", fixtures())).unwrap();
        svm.add_program_from_file(a(&Pubkey::from_str(FEE_PROGRAM).unwrap()), format!("{}/pump_fees.so", fixtures())).unwrap();
        for name in ["global", "base_mint", "bonding_curve", "associated_base_bonding_curve", "fee_config", "buyback_fee_recipient", "event_authority"] {
            let path = format!("{}/v3_{name}.json", fixtures());
            let Ok(text) = std::fs::read_to_string(&path) else { continue };
            let j: serde_json::Value = serde_json::from_str(&text).unwrap();
            let address = Pubkey::from_str(j["address"].as_str().unwrap()).unwrap();
            let data = base64::engine::general_purpose::STANDARD.decode(j["data"].as_str().unwrap()).unwrap();
            let owner = Pubkey::from_str(j["owner"].as_str().unwrap()).unwrap();
            svm.set_account(a(&address), Account { lamports: j["lamports"].as_u64().unwrap(), data, owner: a(&owner), executable: false, rent_epoch: 0 }).unwrap();
        }
        // The chain's clock at the trade the copies came from.
        let mut clock = svm.get_sysvar::<solana_clock::Clock>();
        clock.unix_timestamp = c["block_time"].as_i64().unwrap();
        clock.slot = c["slot"].as_u64().unwrap();
        svm.set_sysvar(&clock);
        let mint = Pubkey::from_str(c["base_mint"].as_str().unwrap()).unwrap();
        let mint_program = Pubkey::from_str(c["base_token_program"].as_str().unwrap()).unwrap();
        let (user, exec) = (user_keypair(), Keypair::new());
        let mut p = Pump { svm, c, mint, mint_program, user, exec };
        p.set_lamports(key(&p.user), 10 * SOL);
        p.set_lamports(key(&p.exec), 10 * SOL);
        p.set_lamports(FEE_WALLET, SOL);
        // Wrapped SOL's mint, as on mainnet.
        let mut data = vec![0u8; spl_token::state::Mint::LEN];
        spl_token::state::Mint { mint_authority: COption::None, supply: 0, decimals: 9, is_initialized: true, freeze_authority: COption::None }.pack_into_slice(&mut data);
        p.svm.set_account(a(&WSOL_MINT), Account { lamports: 1_461_600, data, owner: a(&spl_token::ID), executable: false, rent_epoch: 0 }).unwrap();
        p
    }
    fn acct(&self, name: &str) -> Pubkey { Pubkey::from_str(self.c[name].as_str().unwrap()).unwrap() }
    fn lamports(&self, p: Pubkey) -> u64 { self.svm.get_balance(&a(&p)).unwrap_or(0) }
    fn set_lamports(&mut self, p: Pubkey, lamports: u64) {
        self.svm.set_account(a(&p), Account { lamports, data: vec![], owner: a(&system_program::ID), executable: false, rent_epoch: 0 }).unwrap();
    }
    /// A token account's amount (the same field in Token and Token-2022); 0 for an account that was closed.
    fn token_balance(&self, p: Pubkey) -> u64 {
        match self.svm.get_account(&a(&p)) {
            Some(acc) if acc.data.len() >= 72 => u64::from_le_bytes(acc.data[64..72].try_into().unwrap()),
            _ => 0,
        }
    }
    /// A classic-token wrapped SOL account holding `amount`.
    fn wsol_account(&mut self, owner: Pubkey, amount: u64) -> Pubkey {
        let address = Pubkey::new_unique();
        let rent = self.svm.minimum_balance_for_rent_exemption(spl_token::state::Account::LEN);
        let mut data = vec![0u8; spl_token::state::Account::LEN];
        spl_token::state::Account { mint: WSOL_MINT, owner, amount, delegate: COption::None, state: spl_token::state::AccountState::Initialized,
            is_native: COption::Some(rent), delegated_amount: 0, close_authority: COption::None }.pack_into_slice(&mut data);
        self.svm.set_account(a(&address), Account { lamports: rent + amount, data, owner: a(&spl_token::ID), executable: false, rent_epoch: 0 }).unwrap();
        address
    }
    fn send(&mut self, ixs: &[Instruction], signers: &[&Keypair]) -> Result<(), String> {
        let payer = signers[0].pubkey();
        let message = Message::new(ixs, Some(&payer));
        let size = 1 + 64 * signers.len() + message.serialize().len();
        assert!(size <= 1232, "the transaction is {size} bytes, over Solana's 1,232");
        if ixs.iter().any(|i| i.program_id == a(&rektbull_orders::ID)) { println!("transaction: {size} bytes"); }
        let tx = Transaction::new(signers, message, self.svm.latest_blockhash());
        let res = self.svm.send_transaction(tx);
        self.svm.expire_blockhash();
        res.map(|_| ()).map_err(|e| format!("{:?} :: {}", e.err, e.meta.logs.join(" | ")))
    }
    /// The canonical token account of `owner` for the coin, created by the executor (as the trade service would).
    fn coin_ata(&mut self, owner: Pubkey) -> Pubkey {
        let i = spl_associated_token_account::instruction::create_associated_token_account_idempotent(&key(&self.exec), &owner, &self.mint, &self.mint_program);
        let exec = self.exec.insecure_clone();
        self.send(&[ix(i.program_id, i.accounts, i.data)], &[&exec]).unwrap();
        ata(&owner, &self.mint, &self.mint_program)
    }
    fn place(&mut self, nonce: u64, p: OrderParams) -> Pubkey {
        let user = self.user.insecure_clone();
        let order = Pubkey::find_program_address(&[ORDER_SEED, key(&user).as_ref(), &nonce.to_le_bytes()], &rektbull_orders::ID).0;
        let metas = rektbull_orders::accounts::PlaceOrder { owner: key(&user), order, system_program: system_program::ID }.to_account_metas(None);
        self.send(&[ix(rektbull_orders::ID, metas, rektbull_orders::instruction::PlaceOrder { nonce, p }.data())], &[&user]).unwrap();
        order
    }
    fn params(&self, input: Pubkey, output: Pubkey, native: bool, amount_in: u64, min_out: u64) -> OrderParams {
        let now = self.svm.get_sysvar::<solana_clock::Clock>().unix_timestamp;
        OrderParams { executor: key(&self.exec), input_mint: input, output_mint: output, output_native: native, amount_in, min_amount_out: min_out, valid_after: 0, valid_until: now + 3600 }
    }
    /// pump.fun v3's accounts, with transit as the trader.
    fn pump_accounts(&self, transit_coin: Pubkey) -> Vec<AnchorMeta> {
        let curve = self.acct("bonding_curve");
        vec![
            r(self.acct("global")), r(self.mint), r(WSOL_MINT), r(self.mint_program), r(spl_token::ID),
            w(curve), w(self.acct("associated_base_bonding_curve")), w(ata(&curve, &WSOL_MINT, &spl_token::ID)), // ignored on a SOL quote
            w(transit()), w(transit_coin), w(ata(&transit(), &WSOL_MINT, &spl_token::ID)), // ignored on a SOL quote
            w(Pubkey::find_program_address(&[b"user_volume_accumulator", transit().as_ref()], &PUMP_FUN).0),
            r(self.acct("fee_config")), w(self.acct("buyback_fee_recipient")), r(system_program::ID), r(self.acct("event_authority")), r(PUMP_FUN),
        ]
    }
    #[allow(clippy::too_many_arguments)]
    fn fill(&mut self, order: Pubkey, source: Pubkey, input_mint: Pubkey, input_program: Pubkey, transit_in: Pubkey, out: Option<(Pubkey, Pubkey)>,
            amount_in: u64, unwrap_in: bool, venue_data: Vec<u8>, transit_coin: Pubkey) -> Result<(), String> {
        let mut metas = rektbull_orders::accounts::Fill {
            executor: key(&self.exec), order, owner: key(&self.user), delegate: delegate(), transit: transit(),
            source, input_mint, transit_in, input_token_program: input_program,
            output_mint: out.map(|_| self.mint), transit_out: out.map(|o| o.0), owner_out: out.map(|o| o.1), output_token_program: out.map(|_| self.mint_program),
            fee_wallet: FEE_WALLET, fee_in: None, fee_out: None, venue: PUMP_FUN, system_program: system_program::ID,
        }
        .to_account_metas(None);
        metas.extend(self.pump_accounts(transit_coin));
        let data = rektbull_orders::instruction::Fill { amount_in, unwrap_in, venue_data }.data();
        let exec = self.exec.insecure_clone();
        self.send(&[ix(rektbull_orders::ID, metas, data)], &[&exec])
    }
    /// A budget (docs/BUDGET_ORDERS.md) with the given market-cap ceiling.
    fn place_budget(&mut self, nonce: u64, max_mcap_lamports: u64) -> Pubkey {
        let user = self.user.insecure_clone();
        let budget = Pubkey::find_program_address(&[BUDGET_SEED, key(&user).as_ref(), &nonce.to_le_bytes()], &rektbull_orders::ID).0;
        let now = self.svm.get_sysvar::<solana_clock::Clock>().unix_timestamp;
        let p = BudgetParams { executor: key(&self.exec), per_trade_max: SOL / 5, period_max: SOL / 2, period_secs: 86_400, max_buys: 4, total_max: SOL, max_mcap_lamports, valid_until: now + 86_400, max_loss_bps: 5_000, checker: Default::default(), min_liquidity: 0 };
        let metas = rektbull_orders::accounts::PlaceBudget { owner: key(&user), budget, system_program: system_program::ID }.to_account_metas(None);
        self.send(&[ix(rektbull_orders::ID, metas, rektbull_orders::instruction::PlaceBudget { nonce, p }.data())], &[&user]).unwrap();
        budget
    }
    #[allow(clippy::too_many_arguments)]
    fn budget_buy(&mut self, budget: Pubkey, source: Pubkey, transit_in: Pubkey, transit_coin: Pubkey, hold_coin: Pubkey, amount_in: u64, venue_data: Vec<u8>) -> Result<(), String> {
        let mut metas = rektbull_orders::accounts::BudgetBuy {
            executor: key(&self.exec), budget, owner: key(&self.user), delegate: delegate(), transit: transit(), hold: hold(),
            source, input_mint: WSOL_MINT, transit_in, input_token_program: spl_token::ID,
            output_mint: self.mint, transit_out: transit_coin, hold_out: hold_coin, output_token_program: self.mint_program,
            position: position(self.mint), fee_wallet: FEE_WALLET, fee_in: None, venue: PUMP_FUN, system_program: system_program::ID,
        }
        .to_account_metas(None);
        metas.extend(self.pump_accounts(transit_coin));
        let data = rektbull_orders::instruction::BudgetBuy { amount_in, min_out: 1, unwrap_in: true, venue_data }.data();
        let exec = self.exec.insecure_clone();
        self.send(&[ix(rektbull_orders::ID, metas, data)], &[&exec])
    }
    /// A budget's exit on the curve: the coins from the hold, native SOL to the user.
    fn budget_sell(&mut self, hold_coin: Pubkey, transit_coin: Pubkey, amount: u64, venue_data: Vec<u8>) -> Result<(), String> {
        let mut metas = rektbull_orders::accounts::BudgetSell {
            executor: key(&self.exec), position: position(self.mint), owner: key(&self.user), hold: hold(), transit: transit(), mint: self.mint,
            hold_in: hold_coin, transit_in: transit_coin, token_program: self.mint_program, transit_wsol: None, wsol_token_program: None,
            fee_wallet: FEE_WALLET, payer: key(&self.exec), venue: PUMP_FUN, system_program: system_program::ID,
        }
        .to_account_metas(None);
        metas.extend(self.pump_accounts(transit_coin));
        let data = rektbull_orders::instruction::BudgetSell { amount, min_out: 1, venue_data }.data();
        let exec = self.exec.insecure_clone();
        self.send(&[ix(rektbull_orders::ID, metas, data)], &[&exec])
    }
}

/// buy_exact_quote_in_v3(spendable_quote_in, min_tokens_out, partial_fill = false)
fn pump_buy(spend: u64, min_tokens: u64) -> Vec<u8> {
    let mut d = disc("buy_exact_quote_in_v3");
    d.extend_from_slice(&spend.to_le_bytes());
    d.extend_from_slice(&min_tokens.to_le_bytes());
    d.push(0);
    d
}
/// sell_v3(amount, min_sol_output)
fn pump_sell(amount: u64, min_sol: u64) -> Vec<u8> {
    let mut d = disc("sell_v3");
    d.extend_from_slice(&amount.to_le_bytes());
    d.extend_from_slice(&min_sol.to_le_bytes());
    d
}

#[test]
#[ignore = "needs mainnet copies: python3 -I scripts/pump_fixtures.py"]
fn pump_fun_buy_and_sell_through_the_order_program() {
    let mut p = Pump::new();
    let user = p.user.insecure_clone();
    let transit_coin = p.coin_ata(transit());
    let user_coin = p.coin_ata(key(&user));
    // Once per user, in their first order transaction and paid by them: pump.fun's volume account for their
    // transit. (Without it, pump.fun would create it on the first trade with rent taken from transit.)
    let uva = Pubkey::find_program_address(&[b"user_volume_accumulator", transit().as_ref()], &PUMP_FUN).0;
    let init = ix(PUMP_FUN, vec![AnchorMeta::new(key(&user), true), r(transit()), w(uva), r(system_program::ID), r(p.acct("event_authority")), r(PUMP_FUN)], disc("init_user_volume_accumulator"));
    p.send(&[init], &[&user]).expect("pump.fun's init_user_volume_accumulator for the user's transit");
    let uva_account = p.svm.get_account(&a(&uva)).unwrap();
    println!("pump.fun's volume account for the user's transit: {} bytes, {} lamports of rent (paid by the user)", uva_account.data.len(), uva_account.lamports);

    // 1. A limit buy: 0.1 SOL of wrapped SOL for at least 1 token unit (the price check is the next step).
    let user_wsol = p.wsol_account(key(&user), SOL);
    let approve = spl_token::instruction::approve(&spl_token::ID, &user_wsol, &delegate(), &key(&user), &[], SOL / 10).unwrap();
    p.send(&[ix(spl_token::ID, approve.accounts, approve.data)], &[&user]).unwrap();
    let order = p.place(1, p.params(WSOL_MINT, p.mint, false, SOL / 10, 1));
    // After RektBull's 1%, less 0.001 SOL of headroom: pump.fun also takes a small fixed amount from the trader on
    // top of spendable_quote_in (552,720 lamports here; an ordinary wallet pays the same). The trade service sizes
    // this from a simulation; whatever isn't used comes back to the user.
    let spend = SOL / 10 - SOL / 1000 - SOL / 1000;
    let transit_wsol = p.wsol_account(transit(), 0);
    let (fee0, user_sol0) = (p.lamports(FEE_WALLET), p.lamports(key(&user)));
    p.fill(order, user_wsol, WSOL_MINT, spl_token::ID, transit_wsol, Some((transit_coin, user_coin)), SOL / 10, true, pump_buy(spend, 1), transit_coin)
        .expect("the buy through pump.fun");
    let bought = p.token_balance(user_coin);
    println!("bought {bought} units of {} with a 0.1 SOL order (0.001 fee, 0.098 offered to pump.fun)", p.mint);
    assert!(bought > 0, "the tokens reached the user");
    let fee = p.lamports(FEE_WALLET) - fee0;
    assert!(fee > 0 && fee <= SOL / 1000, "1% of the SOL pump.fun used (and the fee) to the fee wallet: {fee}");
    assert!(p.lamports(key(&user)) >= user_sol0, "any SOL pump.fun didn't use came back (and the order's rent)");
    assert_eq!(p.lamports(transit()), 0, "transit holds nothing");
    // Transit's coin account (pump.fun's coins are Token-2022, with no withheld fees) was emptied and closed, its rent
    // back to the executor who opened it (re-review, N-1). The trade service opens it again for the next fill.
    assert_eq!(p.lamports(transit_coin), 0, "transit's emptied coin account was closed");
    p.coin_ata(transit());

    // 2. The same buy with a limit pump.fun can't meet: refused, by the order program's own check.
    let user_wsol2 = p.wsol_account(key(&user), SOL);
    let approve = spl_token::instruction::approve(&spl_token::ID, &user_wsol2, &delegate(), &key(&user), &[], SOL / 10).unwrap();
    p.send(&[ix(spl_token::ID, approve.accounts, approve.data)], &[&user]).unwrap();
    let greedy = p.place(2, p.params(WSOL_MINT, p.mint, false, SOL / 10, bought * 2));
    let transit_wsol = p.wsol_account(transit(), 0);
    let err = p.fill(greedy, user_wsol2, WSOL_MINT, spl_token::ID, transit_wsol, Some((transit_coin, user_coin)), SOL / 10, true, pump_buy(spend, 1), transit_coin)
        .expect_err("a limit pump.fun can't meet");
    assert!(err.contains("BelowLimit"), "refused for the price: {err}");

    // 3. A stop-loss: sell everything bought, for native SOL.
    let approve = spl_token_2022::instruction::approve(&p.mint_program, &user_coin, &delegate(), &key(&user), &[], bought).unwrap();
    p.send(&[ix(p.mint_program, approve.accounts, approve.data)], &[&user]).unwrap();
    let sell = p.place(3, p.params(p.mint, WSOL_MINT, true, bought, 1));
    p.coin_ata(transit()); // still open after the refused fill; idempotent
    let (fee0, user_sol0) = (p.lamports(FEE_WALLET), p.lamports(key(&user)));
    p.fill(sell, user_coin, p.mint, p.mint_program, transit_coin, None, bought, false, pump_sell(bought, 1), transit_coin)
        .expect("the sale through pump.fun");
    let got = p.lamports(key(&user)) - user_sol0;
    let fee = p.lamports(FEE_WALLET) - fee0;
    println!("sold for {got} lamports to the user (including the order's rent back), {fee} to the fee wallet");
    assert!(fee > 0 && fee * 99 <= got, "1% of the SOL out to the fee wallet");
    assert_eq!(p.token_balance(user_coin), 0);
    assert_eq!(p.lamports(transit()), 0, "transit holds nothing");
    assert_eq!(p.lamports(transit_coin), 0, "and its emptied coin account was closed again");
}

/// The second AI audit's M-1, on pump.fun's real program: anyone can name themselves executor of their own order,
/// but a fill can only call pump.fun's swaps (here, closing a volume account is refused), and only as the order
/// owner's own transit, never another user's.
#[test]
#[ignore = "needs mainnet copies: python3 -I scripts/pump_fixtures.py"]
fn a_stranger_cant_use_a_fill_for_anything_but_a_swap() {
    let mut p = Pump::new();
    let user = p.user.insecure_clone();
    let uva = Pubkey::find_program_address(&[b"user_volume_accumulator", transit().as_ref()], &PUMP_FUN).0;
    let init = ix(PUMP_FUN, vec![AnchorMeta::new(key(&user), true), r(transit()), w(uva), r(system_program::ID), r(p.acct("event_authority")), r(PUMP_FUN)], disc("init_user_volume_accumulator"));
    p.send(&[init], &[&user]).unwrap();
    // The stranger's own order, naming themselves executor, selling their own coin for SOL.
    let attacker = Keypair::new();
    p.set_lamports(key(&attacker), SOL);
    let attacker_coin = p.coin_ata(key(&attacker));
    let attacker_transit = Pubkey::find_program_address(&[TRANSIT_SEED, key(&attacker).as_ref()], &rektbull_orders::ID).0;
    let transit_coin = p.coin_ata(attacker_transit);
    let now = p.svm.get_sysvar::<solana_clock::Clock>().unix_timestamp;
    let params = OrderParams { executor: key(&attacker), input_mint: p.mint, output_mint: WSOL_MINT, output_native: true, amount_in: 1, min_amount_out: 1, valid_after: 0, valid_until: now + 3600 };
    let order = Pubkey::find_program_address(&[ORDER_SEED, key(&attacker).as_ref(), &7u64.to_le_bytes()], &rektbull_orders::ID).0;
    let metas = rektbull_orders::accounts::PlaceOrder { owner: key(&attacker), order, system_program: system_program::ID }.to_account_metas(None);
    p.send(&[ix(rektbull_orders::ID, metas, rektbull_orders::instruction::PlaceOrder { nonce: 7, p: params }.data())], &[&attacker]).unwrap();
    let (mint, mint_program) = (p.mint, p.mint_program);
    let fill = |venue_data: Vec<u8>, accounts: Vec<AnchorMeta>, transit: Pubkey| {
        let mut metas = rektbull_orders::accounts::Fill {
            executor: key(&attacker), order, owner: key(&attacker), delegate: delegate(), transit,
            source: attacker_coin, input_mint: mint, transit_in: transit_coin, input_token_program: mint_program,
            output_mint: None, transit_out: None, owner_out: None, output_token_program: None,
            fee_wallet: FEE_WALLET, fee_in: None, fee_out: None, venue: PUMP_FUN, system_program: system_program::ID,
        }.to_account_metas(None);
        metas.extend(accounts);
        (metas, rektbull_orders::instruction::Fill { amount_in: 1, unwrap_in: false, venue_data }.data())
    };
    // Closing a volume account through a fill: not a swap, refused.
    let (metas, data) = fill(disc("close_user_volume_accumulator"), vec![w(attacker_transit), w(uva), r(p.acct("event_authority")), r(PUMP_FUN)], attacker_transit);
    let err = p.send(&[ix(rektbull_orders::ID, metas, data)], &[&attacker]).expect_err("not a swap");
    assert!(err.contains("VenueNotAllowed"), "{err}");
    // And the user's transit can't be named for the stranger's order.
    let (metas, data) = fill(pump_sell(1, 1), vec![], transit());
    let err = p.send(&[ix(rektbull_orders::ID, metas, data)], &[&attacker]).expect_err("someone else's transit");
    assert!(err.contains("ConstraintSeeds"), "{err}");
    assert!(p.lamports(uva) > 0, "the user's volume account is untouched");
}

/// Re-review N-1, on pump.fun's real program: the owner gets back the rent of their transit's volume account (paid
/// in their first order transaction) with close_volume_account. Only the owner can; nothing else can be sent.
#[test]
#[ignore = "needs mainnet copies: python3 -I scripts/pump_fixtures.py"]
fn the_owner_gets_their_volume_accounts_rent_back() {
    let mut p = Pump::new();
    let user = p.user.insecure_clone();
    let uva = Pubkey::find_program_address(&[b"user_volume_accumulator", transit().as_ref()], &PUMP_FUN).0;
    let init = ix(PUMP_FUN, vec![AnchorMeta::new(key(&user), true), r(transit()), w(uva), r(system_program::ID), r(p.acct("event_authority")), r(PUMP_FUN)], disc("init_user_volume_accumulator"));
    p.send(&[init], &[&user]).unwrap();
    let rent = p.lamports(uva);
    assert!(rent > 0);
    let event_authority = p.acct("event_authority");
    let close = |owner: Pubkey, transit: Pubkey, data: Vec<u8>| {
        let mut metas = rektbull_orders::accounts::CloseVolume { owner, transit, venue: PUMP_FUN, system_program: system_program::ID }.to_account_metas(None);
        metas.extend([w(transit), w(uva), r(event_authority), r(PUMP_FUN)]);
        ix(rektbull_orders::ID, metas, rektbull_orders::instruction::CloseVolumeAccount { venue_data: data }.data())
    };
    // Someone else can't: their own transit isn't the volume account's user.
    let stranger = Keypair::new();
    p.set_lamports(key(&stranger), SOL);
    let theirs = Pubkey::find_program_address(&[TRANSIT_SEED, key(&stranger).as_ref()], &rektbull_orders::ID).0;
    assert!(p.send(&[close(key(&stranger), theirs, disc("close_user_volume_accumulator"))], &[&stranger]).is_err());
    // No other pump.fun instruction can be sent this way.
    let err = p.send(&[close(key(&user), transit(), pump_sell(1, 1))], &[&user]).expect_err("only the close");
    assert!(err.contains("VenueNotAllowed"), "{err}");
    // The owner can, and the rent reaches them; transit holds nothing after.
    let before = p.lamports(key(&user));
    p.send(&[close(key(&user), transit(), disc("close_user_volume_accumulator"))], &[&user]).unwrap();
    assert_eq!(p.lamports(uva), 0, "the volume account is closed");
    assert_eq!(p.lamports(key(&user)), before + rent - 5000, "its rent went to the owner (less the transaction fee)");
    assert_eq!(p.lamports(transit()), 0, "transit holds nothing");
}

/// A budget's automatic buy (docs/BUDGET_ORDERS.md) on pump.fun's real curve: the market-cap ceiling is checked on
/// what was paid and delivered, pump.fun's own fees and the buy's price impact included.
#[test]
#[ignore = "needs mainnet copies: python3 -I scripts/pump_fixtures.py"]
fn a_budget_buys_on_pump_funs_real_curve_never_above_its_ceiling() {
    let mut p = Pump::new();
    let user = p.user.insecure_clone();
    let transit_coin = p.coin_ata(transit());
    let hold_coin = p.coin_ata(hold());
    let uva = Pubkey::find_program_address(&[b"user_volume_accumulator", transit().as_ref()], &PUMP_FUN).0;
    let init = ix(PUMP_FUN, vec![AnchorMeta::new(key(&user), true), r(transit()), w(uva), r(system_program::ID), r(p.acct("event_authority")), r(PUMP_FUN)], disc("init_user_volume_accumulator"));
    p.send(&[init], &[&user]).unwrap();
    // The curve's price now, as a market cap: virtual SOL / virtual tokens * supply.
    let curve = p.svm.get_account(&a(&p.acct("bonding_curve"))).unwrap().data;
    let (vt, vs) = (u64::from_le_bytes(curve[8..16].try_into().unwrap()), u64::from_le_bytes(curve[16..24].try_into().unwrap()));
    let supply = u64::from_le_bytes(p.svm.get_account(&a(&p.mint)).unwrap().data[36..44].try_into().unwrap());
    let spot = (vs as u128 * supply as u128 / vt as u128) as u64;
    println!("the curve's market cap: {} SOL", spot as f64 / SOL as f64);
    let user_wsol = p.wsol_account(key(&user), SOL);
    let approve = spl_token::instruction::approve(&spl_token::ID, &user_wsol, &delegate(), &key(&user), &[], SOL).unwrap();
    p.send(&[ix(spl_token::ID, approve.accounts, approve.data)], &[&user]).unwrap();
    let spend = SOL / 10 - SOL / 1000 - SOL / 1000;

    // A ceiling 10% under the curve's price: refused, on what the buy actually paid.
    let low = p.place_budget(1, spot * 9 / 10);
    let transit_wsol = p.wsol_account(transit(), 0);
    let err = p.budget_buy(low, user_wsol, transit_wsol, transit_coin, hold_coin, SOL / 10, pump_buy(spend, 1)).expect_err("above the ceiling");
    assert!(err.contains("AboveMcap"), "refused for the price: {err}");

    // 10% over it: bought, the coins to the user's hold, 1% to the fee wallet, the budget's use recorded.
    let high = p.place_budget(2, spot * 11 / 10);
    let (fee0, wsol0) = (p.lamports(FEE_WALLET), p.token_balance(user_wsol));
    p.budget_buy(high, user_wsol, transit_wsol, transit_coin, hold_coin, SOL / 10, pump_buy(spend, 1)).expect("the budget's buy on pump.fun");
    let bought = p.token_balance(hold_coin);
    let fee = p.lamports(FEE_WALLET) - fee0;
    println!("a budget bought {bought} units for 0.1 SOL of wrapped SOL; {fee} lamports to the fee wallet");
    assert!(bought > 0);
    assert!(fee > 0 && fee <= SOL / 1000);
    assert_eq!(wsol0 - p.token_balance(user_wsol), SOL / 10);
    assert_eq!(p.lamports(transit()), 0, "transit holds nothing");

    // The exit: all of it sold back on the curve, the SOL to the user. Straight after the buy it comes back at about
    // 95% of the cost (pump.fun's fees both ways and RektBull's), inside the budget's 50% rule.
    p.coin_ata(transit());
    let (user0, fee0) = (p.lamports(key(&user)), p.lamports(FEE_WALLET));
    p.budget_sell(hold_coin, transit_coin, bought, pump_sell(bought, 1)).expect("the budget's exit on pump.fun");
    let (got, fee) = (p.lamports(key(&user)) - user0, p.lamports(FEE_WALLET) - fee0);
    println!("its exit: {got} lamports to the user, {fee} to the fee wallet");
    assert!(got > SOL / 20 && fee > 0 && fee * 99 <= got, "the SOL to the user, 1% to the fee wallet");
    assert!(p.svm.get_account(&a(&position(p.mint))).map(|x| x.lamports == 0).unwrap_or(true), "sold out: the position closed");
    assert_eq!(p.lamports(transit()), 0, "transit holds nothing");
}
