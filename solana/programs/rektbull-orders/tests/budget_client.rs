//! The budget service's own transactions (src/trade/solanaBudgetTx.js), built and signed in Node by
//! scripts/budget_client_fixture.js and saved in tests/budget_client.json, run here against the compiled program
//! (target/deploy/rektbull_orders.so) on LiteSVM, with signatures checked. So the service's instruction layouts,
//! account order, PDAs (the budget, the hold, the position), approval and sizing are the program's, not a copy that
//! could drift: if either side changes, this fails (and test/solanaBudgets.test.js fails if the JSON wasn't rebuilt).
//!
//! The stand-in exchange (programs/mock-venue) sits at PumpSwap's address and is called with PumpSwap's own
//! buy_exact_quote_in_v2 and sell_v2 ids; every key is a test key made from a fixed seed.

use anchor_lang::prelude::Pubkey;
use anchor_lang::solana_program::{program_option::COption, program_pack::Pack, system_program};
use anchor_lang::AccountDeserialize;
use anchor_spl::token::spl_token;
use litesvm::LiteSVM;
use rektbull_orders::{PUMP_AMM, WSOL_MINT};
use serde_json::Value;
use solana_account::Account;
use solana_address::Address;
use solana_transaction::versioned::VersionedTransaction;
use std::str::FromStr;

fn a(p: &Pubkey) -> Address { Address::new_from_array(p.to_bytes()) }
fn key(v: &Value) -> Pubkey { Pubkey::from_str(v.as_str().expect("an address")).expect("base58") }
fn num(v: &Value) -> i128 { v.as_str().expect("a number as text").parse().expect("a number") }
fn deploy(name: &str) -> String { format!("{}/../../target/deploy/{name}.so", env!("CARGO_MANIFEST_DIR")) }

struct Chain { svm: LiteSVM }

impl Chain {
    fn new(j: &Value) -> Chain {
        // Signatures are checked (the fixture signs in Node); the blockhash isn't (the fixture's is fixed).
        let mut svm = LiteSVM::new().with_blockhash_check(false);
        svm.add_program_from_file(a(&rektbull_orders::ID), deploy("rektbull_orders")).unwrap();
        svm.add_program_from_file(a(&PUMP_AMM), deploy("mock_venue")).unwrap();
        assert_eq!(key(&j["program"]), rektbull_orders::ID, "the fixture names this program");
        assert_eq!(key(&j["fee_wallet"]), rektbull_orders::FEE_WALLET, "the fixture names the program's fee wallet");
        let mut clock = svm.get_sysvar::<solana_clock::Clock>();
        clock.unix_timestamp = j["now"].as_i64().unwrap();
        svm.set_sysvar(&clock);
        let mut c = Chain { svm };
        let s = &j["setup"];
        for m in s["mints"].as_array().unwrap() { c.mint(key(&m["address"]), m["decimals"].as_u64().unwrap() as u8, num(&m["supply"]) as u64); }
        for t in s["token_accounts"].as_array().unwrap() { c.token_account(key(&t["address"]), key(&t["mint"]), key(&t["owner"]), num(&t["amount"]) as u64); }
        for l in s["lamports"].as_array().unwrap() {
            c.svm.set_account(a(&key(&l["address"])), Account { lamports: num(&l["lamports"]) as u64, data: vec![], owner: a(&system_program::ID), executable: false, rent_epoch: 0 }).unwrap();
        }
        c
    }
    fn rent(&self, len: usize) -> u64 { self.svm.minimum_balance_for_rent_exemption(len) }
    fn mint(&mut self, address: Pubkey, decimals: u8, supply: u64) {
        let mut data = vec![0u8; spl_token::state::Mint::LEN];
        spl_token::state::Mint { mint_authority: COption::None, supply, decimals, is_initialized: true, freeze_authority: COption::None }.pack_into_slice(&mut data);
        let lamports = self.rent(data.len());
        self.svm.set_account(a(&address), Account { lamports, data, owner: a(&spl_token::ID), executable: false, rent_epoch: 0 }).unwrap();
    }
    fn token_account(&mut self, address: Pubkey, mint: Pubkey, owner: Pubkey, amount: u64) {
        let rent = self.rent(spl_token::state::Account::LEN);
        let native = mint == WSOL_MINT;
        let mut data = vec![0u8; spl_token::state::Account::LEN];
        spl_token::state::Account {
            mint, owner, amount, delegate: COption::None, state: spl_token::state::AccountState::Initialized,
            is_native: if native { COption::Some(rent) } else { COption::None }, delegated_amount: 0, close_authority: COption::None,
        }
        .pack_into_slice(&mut data);
        self.svm.set_account(a(&address), Account { lamports: rent + if native { amount } else { 0 }, data, owner: a(&spl_token::ID), executable: false, rent_epoch: 0 }).unwrap();
    }
    fn lamports(&self, p: Pubkey) -> i128 { self.svm.get_balance(&a(&p)).unwrap_or(0) as i128 }
    fn token(&self, p: Pubkey) -> Option<spl_token::state::Account> {
        self.svm.get_account(&a(&p)).filter(|x| x.lamports > 0 && !x.data.is_empty()).map(|x| spl_token::state::Account::unpack(&x.data).unwrap())
    }
    fn exists(&self, p: Pubkey) -> bool { self.svm.get_account(&a(&p)).map(|x| x.lamports > 0).unwrap_or(false) }
    fn read<T: AccountDeserialize>(&self, p: Pubkey) -> Option<T> {
        self.svm.get_account(&a(&p)).filter(|x| x.lamports > 0).map(|x| T::try_deserialize(&mut x.data.as_slice()).unwrap())
    }
}

#[test]
fn the_budget_services_own_transactions_run_against_the_program() {
    let path = format!("{}/tests/budget_client.json", env!("CARGO_MANIFEST_DIR"));
    let j: Value = serde_json::from_str(&std::fs::read_to_string(path).expect("tests/budget_client.json")).unwrap();
    let mut c = Chain::new(&j);
    // The service's own PDAs are the program's.
    let user = key(&j["user"]);
    let coin = key(&j["coin"]);
    assert_eq!(key(&j["hold"]), Pubkey::find_program_address(&[rektbull_orders::HOLD_SEED, user.as_ref()], &rektbull_orders::ID).0);
    assert_eq!(key(&j["position"]), Pubkey::find_program_address(&[rektbull_orders::POSITION_SEED, user.as_ref(), coin.as_ref()], &rektbull_orders::ID).0);
    assert_eq!(key(&j["budget"]), Pubkey::find_program_address(&[rektbull_orders::BUDGET_SEED, user.as_ref(), &1u64.to_le_bytes()], &rektbull_orders::ID).0);
    for step in j["steps"].as_array().unwrap() {
        let name = step["name"].as_str().unwrap();
        let bytes = base64::Engine::decode(&base64::engine::general_purpose::STANDARD, step["tx"].as_str().unwrap()).unwrap();
        assert!(bytes.len() <= 1232, "{name}: {} bytes, over Solana's packet limit", bytes.len());
        let tx: VersionedTransaction = bincode::deserialize(&bytes).expect("a version-0 transaction");
        let checks = step["checks"].as_array().unwrap();
        let before: Vec<(i128, i128)> = checks.iter().map(|ch| match ch.get("address") {
            Some(addr) => (c.lamports(key(addr)), c.token(key(addr)).map(|t| t.amount as i128).unwrap_or(0)),
            None => (0, 0),
        }).collect();
        let res = c.svm.send_transaction(tx);
        let expect = step["expect"].as_str().unwrap();
        match (&res, expect) {
            (Ok(_), "ok") => {}
            (Err(e), want) if want != "ok" => {
                let logs = e.meta.logs.join(" | ");
                assert!(logs.contains(want) || format!("{:?}", e.err).contains(want), "{name}: expected {want}, got {:?} :: {logs}", e.err);
            }
            (Ok(_), want) => panic!("{name}: expected {want}, but it went through"),
            (Err(e), _) => panic!("{name}: {:?} :: {}", e.err, e.meta.logs.join(" | ")),
        }
        for (ch, (lamports0, token0)) in checks.iter().zip(before) {
            if let Some(b) = ch.get("budget") {
                let budget: Option<rektbull_orders::Budget> = c.read(key(b));
                if let Some(e) = ch.get("exists") { assert_eq!(budget.is_some(), e.as_bool().unwrap(), "{name}: budget exists?"); }
                continue;
            }
            if let Some(p) = ch.get("position") {
                let pos: Option<rektbull_orders::Position> = c.read(key(p));
                if let Some(e) = ch.get("exists") { assert_eq!(pos.is_some(), e.as_bool().unwrap(), "{name}: position exists?"); }
                if let Some(v) = ch.get("amount") { assert_eq!(pos.as_ref().expect("the position").amount as i128, num(v), "{name}: position amount"); }
                if let Some(v) = ch.get("cost") { assert_eq!(pos.as_ref().expect("the position").cost as i128, num(v), "{name}: position cost"); }
                continue;
            }
            let addr = key(&ch["address"]);
            if let Some(d) = ch.get("lamports_delta") { assert_eq!(c.lamports(addr) - lamports0, num(d), "{name}: SOL change of {addr}"); }
            if let Some(l) = ch.get("lamports") { assert_eq!(c.lamports(addr), num(l), "{name}: SOL of {addr}"); }
            if let Some(d) = ch.get("token_delta") { assert_eq!(c.token(addr).map(|t| t.amount as i128).unwrap_or(0) - token0, num(d), "{name}: token change of {addr}"); }
            if let Some(d) = ch.get("delegated") {
                let t = c.token(addr).expect("the token account");
                let delegate = Pubkey::find_program_address(&[rektbull_orders::DELEGATE_SEED], &rektbull_orders::ID).0;
                assert_eq!(t.delegate, COption::Some(delegate), "{name}: approved to the program's delegate");
                assert_eq!(t.delegated_amount as i128, num(d), "{name}: the approved amount");
            }
            if let Some(e) = ch.get("exists") { assert_eq!(c.exists(addr), e.as_bool().unwrap(), "{name}: {addr} exists?"); }
        }
        println!("ok: {name} ({} bytes)", bytes.len());
    }
    // The service's sizes match the program's.
    assert_eq!(8 + <rektbull_orders::Budget as anchor_lang::Space>::INIT_SPACE, 692, "solanaOrderProgram.js BUDGET_SPACE");
    assert_eq!(8 + <rektbull_orders::Position as anchor_lang::Space>::INIT_SPACE, 227, "solanaOrderProgram.js POSITION_SPACE");
}

/// The service's dex_buy, dex_sell and close_check (the fixture's `dex`, built by src/trade/solanaBudgetTx.js) are the
/// program's own: every account in Anchor's order with Anchor's flags, and the arguments as Anchor encodes them,
/// including the signature's once-only record at the SHA-256 of the signed message (Opus 5.5 audit, OS-2 and OS-3).
#[test]
fn the_services_dex_trades_and_record_closing_are_the_programs_layout() {
    use anchor_lang::{InstructionData, ToAccountMetas};
    use base64::Engine;
    use rektbull_orders::{CHECK_SEED, DELEGATE_SEED, FEE_WALLET, HOLD_SEED, POSITION_SEED, TRANSIT_SEED};
    use sha2::Digest;
    let j: Value = serde_json::from_str(include_str!("budget_client.json")).unwrap();
    let d = &j["dex"];
    let b64 = |v: &Value| base64::engine::general_purpose::STANDARD.decode(v.as_str().unwrap()).unwrap();
    let pda = |seeds: &[&[u8]]| Pubkey::find_program_address(seeds, &rektbull_orders::ID).0;
    let ata = |owner: &Pubkey, mint: &Pubkey| Pubkey::find_program_address(&[owner.as_ref(), spl_token::ID.as_ref(), mint.as_ref()], &anchor_spl::associated_token::ID).0;
    let (user, exec, coin, venue) = (key(&j["user"]), key(&j["executor"]), key(&j["coin"]), key(&d["venue"]));
    let (transit, hold) = (pda(&[TRANSIT_SEED, user.as_ref()]), pda(&[HOLD_SEED, user.as_ref()]));
    let check: [u8; 32] = sha2::Sha256::digest(b64(&d["message"])).into();
    let used = pda(&[CHECK_SEED, check.as_ref()]);
    let deadline = d["deadline"].as_i64().unwrap();
    let venue_data = b64(&d["venue_data"]);
    // The service's instruction: the program's accounts first (the venue's follow), then its data.
    let theirs = |ix: &Value, n: usize| -> (Vec<(Pubkey, bool, bool)>, Vec<u8>) {
        assert_eq!(key(&ix["program"]), rektbull_orders::ID);
        let accts = ix["accounts"].as_array().unwrap().iter().take(n).map(|m| (key(&m["address"]), m["writable"].as_bool().unwrap(), m["signer"].as_bool().unwrap())).collect();
        (accts, b64(&ix["data"]))
    };
    let ours = |metas: Vec<anchor_lang::prelude::AccountMeta>| metas.into_iter().map(|m| (m.pubkey, m.is_writable, m.is_signer)).collect::<Vec<_>>();

    let buy = rektbull_orders::accounts::BudgetBuy {
        executor: exec, budget: key(&j["budget"]), owner: user, delegate: pda(&[DELEGATE_SEED]), transit, hold,
        source: ata(&user, &WSOL_MINT), input_mint: WSOL_MINT, transit_in: ata(&transit, &WSOL_MINT), input_token_program: spl_token::ID,
        output_mint: coin, transit_out: ata(&transit, &coin), hold_out: ata(&hold, &coin), output_token_program: spl_token::ID,
        position: pda(&[POSITION_SEED, user.as_ref(), coin.as_ref()]), fee_wallet: FEE_WALLET, fee_in: Some(ata(&FEE_WALLET, &WSOL_MINT)), venue,
        system_program: system_program::ID,
    };
    let metas = ours(rektbull_orders::accounts::DexBuy { buy, instructions: anchor_lang::solana_program::sysvar::instructions::ID, used, system_program: system_program::ID }.to_account_metas(None));
    let (accts, data) = theirs(&d["buy"], metas.len());
    assert_eq!(accts, metas, "dex_buy's accounts");
    let amount_in = num(&d["buy"]["amount_in"]) as u64;
    assert_eq!(data, rektbull_orders::instruction::DexBuy { amount_in, min_out: num(&d["buy"]["min_out"]) as u64, deadline, venue_data: venue_data.clone(), check }.data(), "dex_buy's arguments");

    let sell = rektbull_orders::accounts::BudgetSell {
        executor: exec, position: pda(&[POSITION_SEED, user.as_ref(), coin.as_ref()]), owner: user, hold, transit, mint: coin,
        hold_in: ata(&hold, &coin), transit_in: ata(&transit, &coin), token_program: spl_token::ID, transit_wsol: Some(ata(&transit, &WSOL_MINT)), wsol_token_program: Some(spl_token::ID),
        fee_wallet: FEE_WALLET, payer: exec, venue, system_program: system_program::ID,
    };
    let metas = ours(rektbull_orders::accounts::DexSell { sell, instructions: anchor_lang::solana_program::sysvar::instructions::ID, used, system_program: system_program::ID }.to_account_metas(None));
    let (accts, data) = theirs(&d["sell"], metas.len());
    assert_eq!(accts, metas, "dex_sell's accounts");
    assert_eq!(data, rektbull_orders::instruction::DexSell { amount: num(&d["sell"]["amount"]) as u64, min_out: num(&d["sell"]["min_out"]) as u64, deadline, venue_data, check }.data(), "dex_sell's arguments");

    let metas = ours(rektbull_orders::accounts::CloseCheck { used, payer: exec }.to_account_metas(None));
    let (accts, data) = theirs(&d["close"], usize::MAX);
    assert_eq!(accts, metas, "close_check's accounts");
    assert_eq!(data, rektbull_orders::instruction::CloseCheck {}.data(), "close_check's arguments");
}
