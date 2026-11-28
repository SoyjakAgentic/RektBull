//! The budget service's direct PumpSwap trades (src/trade/pumpSwap.js, PumpSwap's v2 instructions) in budget
//! transactions (src/trade/solanaBudgetTx.js), built and signed in Node by scripts/pumpswap_js_fixture.js, run here
//! against PumpSwap's real program and one live pool copied from mainnet (scripts/venue_fixtures.py). Ignored by
//! default because it needs those copies:
//!
//!   python3 -I scripts/venue_fixtures.py && node scripts/pumpswap_js_fixture.js
//!   cargo build-sbf --arch v0 && cargo test -p rektbull-orders --test pumpswap_js -- --ignored --nocapture
//!
//! It checks that the accounts and data the service builds for `buy_exact_quote_in_v2` and `sell_v2`, with transit as
//! the trader, are the ones PumpSwap accepts: a budget's buy refused above its market-cap ceiling and made under it,
//! the coins to the user's hold; a sale by the exit rule, the SOL to the user; the rest withdrawn by the user.

use anchor_lang::prelude::Pubkey;
use anchor_lang::solana_program::system_program;
use anchor_lang::AccountDeserialize;
use base64::Engine;
use litesvm::LiteSVM;
use serde_json::Value;
use solana_account::Account;
use solana_address::Address;
use solana_transaction::versioned::VersionedTransaction;
use std::str::FromStr;

const SOL: u64 = 1_000_000_000;

fn a(p: &Pubkey) -> Address { Address::new_from_array(p.to_bytes()) }
fn key(v: &Value) -> Pubkey { Pubkey::from_str(v.as_str().unwrap()).unwrap() }
fn root() -> String { format!("{}/../..", env!("CARGO_MANIFEST_DIR")) }
fn fixtures() -> String { format!("{}/fixtures/venues", root()) }

fn token_balance(svm: &LiteSVM, p: Pubkey) -> u64 {
    match svm.get_account(&a(&p)) {
        Some(acc) if acc.lamports > 0 && acc.data.len() >= 72 => u64::from_le_bytes(acc.data[64..72].try_into().unwrap()),
        _ => 0,
    }
}

#[test]
#[ignore = "needs mainnet copies: python3 -I scripts/venue_fixtures.py && node scripts/pumpswap_js_fixture.js"]
fn the_budget_services_pumpswap_trades_against_pumpswaps_real_program() {
    let v: Value = serde_json::from_str(&std::fs::read_to_string(format!("{}/venues.json", fixtures())).expect("run scripts/venue_fixtures.py first")).unwrap();
    let j: Value = serde_json::from_str(&std::fs::read_to_string(format!("{}/pumpswap_js.json", fixtures())).expect("run scripts/pumpswap_js_fixture.js first")).unwrap();
    let mut svm = LiteSVM::new().with_blockhash_check(false);
    svm.add_program_from_file(a(&rektbull_orders::ID), format!("{}/target/deploy/rektbull_orders.so", root())).unwrap();
    for entry in std::fs::read_dir(format!("{}/accounts", fixtures())).unwrap() {
        let path = entry.unwrap().path();
        let stem = Pubkey::from_str(path.file_stem().unwrap().to_str().unwrap()).unwrap();
        if path.extension().unwrap() == "so" {
            svm.add_program_from_file(a(&stem), &path).unwrap();
        } else {
            let x: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
            let data = base64::engine::general_purpose::STANDARD.decode(x["data"].as_str().unwrap()).unwrap();
            svm.set_account(a(&stem), Account { lamports: x["lamports"].as_u64().unwrap(), data, owner: a(&key(&x["owner"])), executable: false, rent_epoch: 0 }).unwrap();
        }
    }
    let mut clock = svm.get_sysvar::<solana_clock::Clock>();
    clock.slot = v["slot"].as_u64().unwrap();
    clock.unix_timestamp = v["block_time"].as_i64().unwrap();
    svm.set_sysvar(&clock);
    svm.warp_to_slot(v["slot"].as_u64().unwrap() + 1);
    let (user, exec, fee_wallet) = (key(&j["user"]), key(&j["executor"]), key(&j["fee_wallet"]));
    for k in [user, exec, fee_wallet] {
        svm.set_account(a(&k), Account { lamports: 10 * SOL, data: vec![], owner: a(&system_program::ID), executable: false, rent_epoch: 0 }).unwrap();
    }
    let (hold_coin, user_coin, position) = (key(&j["hold_coin"]), key(&j["user_coin"]), key(&j["position"]));
    let sell_amount: u64 = j["sell_amount"].as_str().unwrap().parse().unwrap();
    println!("pool {} at a {} SOL market cap", j["pool"], j["spot_mcap"].as_str().unwrap().parse::<f64>().unwrap() / SOL as f64);
    let mut bought = 0u64;
    for step in j["steps"].as_array().unwrap() {
        let name = step["name"].as_str().unwrap();
        let bytes = base64::engine::general_purpose::STANDARD.decode(step["tx"].as_str().unwrap()).unwrap();
        assert!(bytes.len() <= 1232, "{name}: {} bytes, over Solana's packet limit", bytes.len());
        let tx: VersionedTransaction = bincode::deserialize(&bytes).unwrap();
        let user0 = svm.get_balance(&a(&user)).unwrap_or(0);
        let res = svm.send_transaction(tx);
        match (res, step["expect"].as_str().unwrap()) {
            (Ok(_), "ok") => {}
            (Err(e), want) if want != "ok" => {
                let logs = e.meta.logs.join(" | ");
                assert!(logs.contains(want), "{name}: expected {want}, got {:?} :: {logs}", e.err);
            }
            (Ok(_), want) => panic!("{name}: expected {want}, but it went through"),
            (Err(e), _) => panic!("{name}: {:?} :: {}", e.err, e.meta.logs.join(" | ")),
        }
        match step.get("after").and_then(|x| x.as_str()) {
            Some("bought") => {
                bought = token_balance(&svm, hold_coin);
                assert!(bought > sell_amount, "{name}: {bought} coins in the hold, at least the sale's {sell_amount}");
                let p = rektbull_orders::Position::try_deserialize(&mut svm.get_account(&a(&position)).unwrap().data.as_slice()).unwrap();
                assert_eq!(p.amount, bought, "{name}: the position holds what reached the hold");
                println!("  bought {bought} units into the hold; the position cost {} lamports", p.cost);
            }
            Some("sold") => {
                let got = svm.get_balance(&a(&user)).unwrap() - user0;
                assert!(got > SOL / 20, "{name}: {got} lamports to the user");
                assert_eq!(token_balance(&svm, hold_coin), bought - sell_amount, "{name}: the hold sold exactly the sale's amount");
                println!("  sold {sell_amount} units for {got} lamports to the user as native SOL");
            }
            Some("withdrawn") => {
                assert_eq!(token_balance(&svm, user_coin), bought - sell_amount, "{name}: the rest in the user's own account");
                assert!(svm.get_account(&a(&position)).map(|x| x.lamports == 0).unwrap_or(true), "{name}: the position closed");
            }
            _ => {}
        }
        println!("ok: {name} ({} bytes)", bytes.len());
    }
}
