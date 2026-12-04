//! Break-it tests for budgets on DEX pools and launchpads beyond pump.fun (dex_buy, dex_sell; docs/BUDGET_ORDERS.md,
//! "Solana DEX pools"). On a blank Solana chain (LiteSVM) running the compiled program (`cargo build-sbf --arch v0`
//! first), with **real pool accounts** copied from mainnet (tests/dex_pools.json, from scripts/dex_pool_fixtures.py) at
//! their own addresses, owned by their own venue, and the stand-in exchange (programs/mock-venue) loaded at each venue's
//! address, so the program's pool check reads every venue's real layout. Honest trades first, then what a hacked
//! executor or anyone else might try: no signature or the wrong one, someone's own pool, a thin pool, a route.

use anchor_lang::prelude::{AccountMeta as AnchorMeta, Pubkey};
use anchor_lang::solana_program::{program_option::COption, program_pack::Pack, system_program};
use anchor_lang::{AccountDeserialize, InstructionData, ToAccountMetas};
use anchor_spl::token::spl_token;
use base64::Engine;
use litesvm::LiteSVM;
use rektbull_orders::{check_message, BudgetParams, BUDGET_SEED, CHECK_LEN, CHECK_SEED, DELEGATE_SEED, DEX_VENUES, FEE_WALLET, HOLD_SEED, MAX_CHECK_TTL, POSITION_SEED, PUMP_AMM, TRANSIT_SEED, WSOL_MINT};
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
const TOKEN: Pubkey = spl_token::ID;
const ED25519: Pubkey = rektbull_orders::ED25519_PROGRAM;
const INSTRUCTIONS: Pubkey = anchor_lang::solana_program::sysvar::instructions::ID;
const VENUES: [&str; 8] = ["raydium_amm", "raydium_cpmm", "raydium_clmm", "raydium_launchlab", "orca_whirlpool", "meteora_dlmm", "meteora_damm_v2", "meteora_dbc"];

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
/// A checker signature's once-only record (CheckUsed), at the SHA-256 of the signed message.
fn digest(msg: &[u8]) -> [u8; 32] { solana_sha256_hasher::hash(msg).to_bytes() }
fn used_at(check: &[u8; 32]) -> Pubkey { Pubkey::find_program_address(&[CHECK_SEED, check], &rektbull_orders::ID).0 }
fn position_of(owner: &Pubkey, mint: &Pubkey) -> Pubkey { Pubkey::find_program_address(&[POSITION_SEED, owner.as_ref(), mint.as_ref()], &rektbull_orders::ID).0 }
fn budget_pda(owner: &Pubkey, nonce: u64) -> Pubkey { Pubkey::find_program_address(&[BUDGET_SEED, owner.as_ref(), &nonce.to_le_bytes()], &rektbull_orders::ID).0 }
fn ix(program: Pubkey, metas: Vec<AnchorMeta>, data: Vec<u8>) -> Instruction {
    Instruction {
        program_id: a(&program),
        accounts: metas.into_iter().map(|m| AccountMeta { pubkey: a(&m.pubkey), is_signer: m.is_signer, is_writable: m.is_writable }).collect(),
        data,
    }
}
fn w(p: Pubkey) -> AnchorMeta { AnchorMeta::new(p, false) }
fn r(p: Pubkey) -> AnchorMeta { AnchorMeta::new_readonly(p, false) }
fn pubkey(v: &Value) -> Pubkey { Pubkey::from_str(v.as_str().unwrap()).unwrap() }
fn fails(res: Result<(), String>, what: &str) {
    match res {
        Ok(()) => panic!("expected a failure ({what}), but it went through"),
        Err(e) => assert!(what.split('|').any(|w| e.contains(w)), "expected {what}, got: {e}"),
    }
}

/// Solana's Ed25519 program checking `sig` by `signer` of `msg`, with everything inside this instruction (u16::MAX),
/// as the trade service builds it (src/trade/solanaOrderProgram.js, checkInstruction).
fn ed25519_ix(signer: &Pubkey, sig: &[u8], msg: &[u8], indexes: u16) -> Instruction {
    let (key_at, sig_at, msg_at) = (16u16, 48u16, 112u16);
    let mut d = vec![1u8, 0];
    for v in [sig_at, indexes, key_at, indexes, msg_at, msg.len() as u16, indexes] {
        d.extend_from_slice(&v.to_le_bytes());
    }
    d.extend_from_slice(signer.as_ref());
    d.extend_from_slice(sig);
    d.extend_from_slice(msg);
    Instruction { program_id: a(&ED25519), accounts: vec![], data: d }
}

/// One real pool from tests/dex_pools.json.
#[derive(Clone)]
struct Pool {
    venue: Pubkey,
    pool: Pubkey,
    coin: Pubkey,
    wsol_vault: Pubkey,
    swap_id: Vec<u8>,
    pool_index: usize,
    curve: bool,
}

fn pools() -> Value { serde_json::from_str(include_str!("dex_pools.json")).unwrap() }
fn pool_of(name: &str) -> Pool {
    let v = &pools()[name];
    let venue = pubkey(&v["venue"]);
    Pool {
        venue, pool: pubkey(&v["pool"]), coin: pubkey(&v["coin"]), wsol_vault: pubkey(&v["wsol_vault"]),
        swap_id: v["swap_id"].as_array().unwrap().iter().map(|x| x.as_u64().unwrap() as u8).collect(),
        pool_index: v["pool_index"].as_u64().unwrap() as usize,
        curve: DEX_VENUES.iter().find(|d| d.program == venue).unwrap().curve,
    }
}

struct World {
    svm: LiteSVM,
    user: Keypair,
    exec: Keypair,
    checker: Keypair,
    p: Pool,
    user_wsol: Pubkey,
    fee_wsol: Pubkey,
    hold_coin: Pubkey,
    vault_coin: Pubkey,
}

/// One trade (a buy or a sale) on the world's pool; `buy()` and `sell()` build it. Each test changes what it's testing.
#[derive(Clone)]
struct Trade {
    budget: Pubkey,
    amount: u64,
    min_out: u64,
    deadline: i64,
    venue: Pubkey,
    venue_data: Vec<u8>,
    venue_accounts: Vec<AnchorMeta>,
    /// The pool and side the checker signs for (normally the trade's own).
    signed_pool: Pubkey,
    signed_sell: Option<bool>,
    signed_amount: Option<u64>,
    signer: Option<std::rc::Rc<Keypair>>,
    /// What the Ed25519 instruction says about where its key, signature and message are (u16::MAX: inside it).
    indexes: u16,
    /// Leave the Ed25519 instruction out, or put another instruction between it and the trade.
    no_check: bool,
    gap: bool,
    bad_signature: bool,
}

impl World {
    fn new(venue: &str) -> World { World::with_coin(venue, None) }
    /// The venue's real pool with its coin replaced by `coin` (in the pool's own account too).
    fn with_coin(venue: &str, coin: Option<Pubkey>) -> World {
        let mut p = pool_of(venue);
        let replaced = p.coin;
        if let Some(c) = coin { p.coin = c; }
        let mut svm = LiteSVM::new();
        svm.add_program_from_file(a(&rektbull_orders::ID), deploy("rektbull_orders")).unwrap();
        for d in DEX_VENUES.iter().map(|d| d.program).chain([PUMP_AMM]) {
            svm.add_program_from_file(a(&d), deploy("mock_venue")).unwrap();
        }
        let mut clock = svm.get_sysvar::<solana_clock::Clock>();
        clock.unix_timestamp = NOW;
        svm.set_sysvar(&clock);
        let mut wd = World {
            svm, user: Keypair::new_from_array([7u8; 32]), exec: Keypair::new(), checker: Keypair::new_from_array([11u8; 32]), p: p.clone(),
            user_wsol: Pubkey::default(), fee_wsol: Pubkey::default(), hold_coin: Pubkey::default(), vault_coin: Pubkey::default(),
        };
        // Every venue's real pool at its own address, owned by its own venue.
        for name in VENUES {
            let v = &pools()[name];
            let data = base64::engine::general_purpose::STANDARD.decode(v["data"].as_str().unwrap()).unwrap();
            let lamports = wd.rent(data.len());
            wd.svm.set_account(a(&pubkey(&v["pool"])), Account { lamports, data, owner: a(&pubkey(&v["owner"])), executable: false, rent_epoch: 0 }).unwrap();
        }
        if replaced != p.coin {
            let mut acc = wd.svm.get_account(&a(&p.pool)).unwrap();
            let at = acc.data.windows(32).position(|w| w == replaced.as_ref()).unwrap();
            acc.data[at..at + 32].copy_from_slice(p.coin.as_ref());
            wd.svm.set_account(a(&p.pool), acc).unwrap();
        }
        wd.mint(p.coin);
        wd.mint(WSOL_MINT);
        for x in [FEE_WALLET, key(&wd.user), key(&wd.exec)] { wd.set_lamports(x, 10 * SOL); }
        let v = vault(&p.venue);
        wd.set_lamports(v, 1000 * SOL);
        // The pool's own wrapped-SOL vault (at its real address, paid out by the stand-in) and a coin vault.
        wd.token_account_at(p.wsol_vault, WSOL_MINT, v, 100 * SOL);
        wd.vault_coin = wd.token_account(p.coin, v, SUPPLY / 2);
        let u = key(&wd.user);
        wd.hold_coin = ata(&hold_of(&u), &p.coin);
        wd.token_account_at(wd.hold_coin, p.coin, hold_of(&u), 0);
        wd.user_wsol = wd.token_account(WSOL_MINT, u, 5 * SOL);
        wd.fee_wsol = wd.token_account(WSOL_MINT, FEE_WALLET, 0);
        wd
    }
    fn now(&self) -> i64 { self.svm.get_sysvar::<solana_clock::Clock>().unix_timestamp }
    fn lamports(&self, x: Pubkey) -> u64 { self.svm.get_balance(&a(&x)).unwrap_or(0) }
    fn set_lamports(&mut self, x: Pubkey, lamports: u64) {
        self.svm.set_account(a(&x), Account { lamports, data: vec![], owner: a(&system_program::ID), executable: false, rent_epoch: 0 }).unwrap();
    }
    fn rent(&self, len: usize) -> u64 { self.svm.minimum_balance_for_rent_exemption(len) }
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
        let rent = self.rent(spl_token::state::Account::LEN);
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
    fn send(&mut self, ixs: &[Instruction], signers: &[&Keypair]) -> Result<(), String> {
        let payer = signers[0].pubkey();
        let tx = Transaction::new(signers, Message::new(ixs, Some(&payer)), self.svm.latest_blockhash());
        let res = self.svm.send_transaction(tx);
        self.svm.expire_blockhash();
        res.map(|_| ()).map_err(|e| format!("{:?} :: {}", e.err, e.meta.logs.join(" | ")))
    }
    fn params(&self) -> BudgetParams {
        BudgetParams {
            executor: key(&self.exec), per_trade_max: SOL / 5, period_max: SOL / 2, period_secs: DAY, max_buys: 4, total_max: SOL,
            max_mcap_lamports: 150 * SOL, valid_until: self.now() + 7 * DAY, max_loss_bps: 5_000, checker: key(&self.checker), min_liquidity: 10 * SOL,
        }
    }
    fn place_with(&mut self, nonce: u64, p: BudgetParams) -> Result<Pubkey, String> {
        let user = self.user.insecure_clone();
        let budget = budget_pda(&key(&user), nonce);
        let metas = rektbull_orders::accounts::PlaceBudget { owner: key(&user), budget, system_program: system_program::ID }.to_account_metas(None);
        self.send(&[ix(rektbull_orders::ID, metas, rektbull_orders::instruction::PlaceBudget { nonce, p }.data())], &[&user])?;
        let i = spl_token::instruction::approve(&TOKEN, &self.user_wsol, &delegate(), &key(&user), &[], SOL).unwrap();
        self.send(&[ix(TOKEN, i.accounts, i.data)], &[&user]).unwrap();
        Ok(budget)
    }
    fn place(&mut self) -> Pubkey {
        let p = self.params();
        self.place_with(1, p).unwrap()
    }
    fn budget(&self, x: Pubkey) -> rektbull_orders::Budget { rektbull_orders::Budget::try_deserialize(&mut self.svm.get_account(&a(&x)).unwrap().data.as_slice()).unwrap() }
    fn position(&self) -> Option<rektbull_orders::Position> {
        let x = position_of(&key(&self.user), &self.p.coin);
        self.svm.get_account(&a(&x)).filter(|acc| acc.lamports > 0).map(|acc| rektbull_orders::Position::try_deserialize(&mut acc.data.as_slice()).unwrap())
    }

    /// The venue's swap as the stand-in takes it: the venue's own id, then [op 0x40][a][b][accounts to skip: those before
    /// and including the pool, wherever this venue takes it].
    fn data(&self, x: u64, y: u64) -> Vec<u8> {
        let mut d = self.p.swap_id.clone();
        d.resize(8, 0); // Raydium AMM v4's id is one byte: the stand-in skips 8
        d.push(0x40);
        d.extend_from_slice(&x.to_le_bytes());
        d.extend_from_slice(&y.to_le_bytes());
        d.push(self.p.pool_index as u8 + 1);
        d
    }
    fn prefix(&self, pool: Pubkey) -> Vec<AnchorMeta> {
        let mut v = vec![r(system_program::ID); self.p.pool_index];
        v.push(w(pool));
        v
    }
    fn trade(&self, budget: Pubkey, amount: u64, venue_data: Vec<u8>, venue_accounts: Vec<AnchorMeta>) -> Trade {
        Trade {
            budget, amount, min_out: 1, deadline: self.now() + 300, venue: self.p.venue, venue_data, venue_accounts, signed_pool: self.p.pool,
            signed_sell: None, signed_amount: None, signer: None, indexes: u16::MAX, no_check: false, gap: false, bad_signature: false,
        }
    }
    /// A buy of `amount` of wrapped SOL (the fee included): the exchange takes `spend` and pays `coins`.
    fn buy_of(&self, budget: Pubkey, amount: u64, spend: u64, coins: u64) -> Trade {
        let t = transit_of(&key(&self.user));
        let mut accs = self.prefix(self.p.pool);
        accs.extend([w(t), w(self.transit_wsol()), r(WSOL_MINT), w(self.p.wsol_vault), w(self.vault_coin), r(self.p.coin), w(self.transit_coin()), r(vault(&self.p.venue)), r(TOKEN), r(TOKEN)]);
        self.trade(budget, amount, self.data(spend, coins), accs)
    }
    /// A sale of `amount` coins: the exchange pays `sol_out` of wrapped SOL, unwrapped to the owner.
    fn sell_of(&self, amount: u64, sol_out: u64) -> Trade {
        let t = transit_of(&key(&self.user));
        let mut accs = self.prefix(self.p.pool);
        accs.extend([w(t), w(self.transit_coin()), r(self.p.coin), w(self.vault_coin), w(self.p.wsol_vault), r(WSOL_MINT), w(self.transit_wsol()), r(vault(&self.p.venue)), r(TOKEN), r(TOKEN)]);
        let position = position_of(&key(&self.user), &self.p.coin);
        self.trade(position, amount, self.data(amount, sol_out), accs)
    }
    fn transit_wsol(&self) -> Pubkey { Pubkey::find_program_address(&[b"tw"], &Pubkey::default()).0 }
    fn transit_coin(&self) -> Pubkey { Pubkey::find_program_address(&[b"tc"], &Pubkey::default()).0 }
    /// The Ed25519 instruction the checker (or `t.signer`) signs for this trade, then whatever the test changed.
    fn checked(&self, t: &Trade, sell: bool, seq: u64) -> Vec<Instruction> {
        let msg = self.signed_message(t, sell, seq);
        let signer: &Keypair = t.signer.as_deref().unwrap_or(&self.checker);
        let mut sig = signer.sign_message(&msg).as_ref().to_vec();
        if t.bad_signature { sig[0] ^= 1; }
        let mut out = vec![];
        if !t.no_check { out.push(ed25519_ix(&key(signer), &sig, &msg, t.indexes)); }
        if t.gap { out.push(Instruction { program_id: a(&Pubkey::from_str("ComputeBudget111111111111111111111111111111").unwrap()), accounts: vec![], data: vec![2, 0x40, 0x0d, 0x03, 0] }); }
        out
    }
    fn signed_message(&self, t: &Trade, sell: bool, seq: u64) -> [u8; CHECK_LEN] {
        check_message(&t.budget, &self.p.coin, &t.venue, &t.signed_pool, t.signed_sell.unwrap_or(sell), t.signed_amount.unwrap_or(t.amount), t.min_out, seq, t.deadline)
    }
    fn buy(&mut self, t: &Trade) -> Result<(), String> {
        let u = key(&self.user);
        let tr = transit_of(&u);
        if !self.exists(self.transit_wsol()) { self.token_account_at(self.transit_wsol(), WSOL_MINT, tr, 0); }
        if !self.exists(self.transit_coin()) { self.token_account_at(self.transit_coin(), self.p.coin, tr, 0); }
        let buy = rektbull_orders::accounts::BudgetBuy {
            executor: key(&self.exec), budget: t.budget, owner: u, delegate: delegate(), transit: tr, hold: hold_of(&u),
            source: self.user_wsol, input_mint: WSOL_MINT, transit_in: self.transit_wsol(), input_token_program: TOKEN,
            output_mint: self.p.coin, transit_out: self.transit_coin(), hold_out: self.hold_coin, output_token_program: TOKEN,
            position: position_of(&u, &self.p.coin), fee_wallet: FEE_WALLET, fee_in: Some(self.fee_wsol), venue: t.venue, system_program: system_program::ID,
        };
        let seq = self.svm.get_account(&a(&t.budget)).map(|_| self.budget(t.budget).total_used).unwrap_or(0);
        let check = digest(&self.signed_message(t, false, seq));
        let mut metas = rektbull_orders::accounts::DexBuy { buy, instructions: INSTRUCTIONS, used: used_at(&check), system_program: system_program::ID }.to_account_metas(None);
        metas.extend(t.venue_accounts.iter().cloned());
        let mut ixs = self.checked(t, false, seq);
        let data = rektbull_orders::instruction::DexBuy { amount_in: t.amount, min_out: t.min_out, deadline: t.deadline, venue_data: t.venue_data.clone(), check }.data();
        ixs.push(ix(rektbull_orders::ID, metas, data));
        let exec = self.exec.insecure_clone();
        self.send(&ixs, &[&exec])
    }
    fn sell(&mut self, t: &Trade) -> Result<(), String> {
        let u = key(&self.user);
        let tr = transit_of(&u);
        if !self.exists(self.transit_wsol()) { self.token_account_at(self.transit_wsol(), WSOL_MINT, tr, 0); }
        if !self.exists(self.transit_coin()) { self.token_account_at(self.transit_coin(), self.p.coin, tr, 0); }
        let sell = rektbull_orders::accounts::BudgetSell {
            executor: key(&self.exec), position: t.budget, owner: u, hold: hold_of(&u), transit: tr, mint: self.p.coin,
            hold_in: self.hold_coin, transit_in: self.transit_coin(), token_program: TOKEN, transit_wsol: Some(self.transit_wsol()), wsol_token_program: Some(TOKEN),
            fee_wallet: FEE_WALLET, payer: key(&self.exec), venue: t.venue, system_program: system_program::ID,
        };
        let seq = self.position().map(|p| p.amount).unwrap_or(0);
        let check = digest(&self.signed_message(t, true, seq));
        let mut metas = rektbull_orders::accounts::DexSell { sell, instructions: INSTRUCTIONS, used: used_at(&check), system_program: system_program::ID }.to_account_metas(None);
        metas.extend(t.venue_accounts.iter().cloned());
        let mut ixs = self.checked(t, true, seq);
        let data = rektbull_orders::instruction::DexSell { amount: t.amount, min_out: t.min_out, deadline: t.deadline, venue_data: t.venue_data.clone(), check }.data();
        ixs.push(ix(rektbull_orders::ID, metas, data));
        let exec = self.exec.insecure_clone();
        self.send(&ixs, &[&exec])
    }
    /// The usual honest buy: 0.1 SOL (0.099 to the exchange, 0.001 fee) for a million tokens, a 100 SOL market cap.
    fn honest(&self, budget: Pubkey) -> Trade { self.buy_of(budget, SOL / 10, 99 * SOL / 1000, 1_000_000_000_000) }
}

// ── Honest trades, on every venue's real pool ──

#[test]
fn the_fixture_has_a_real_wrapped_sol_pool_on_every_dex_venue() {
    let v = pools();
    assert_eq!(VENUES.len(), DEX_VENUES.len());
    for d in DEX_VENUES.iter() {
        let name = VENUES.iter().find(|n| pubkey(&v[**n]["venue"]) == d.program).expect("a pool for every venue");
        let p = pool_of(name);
        assert_eq!(pubkey(&v[*name]["owner"]), d.program, "{name}: the pool's owner is the venue");
        assert!(d.swaps.iter().any(|(id, at)| *id == p.swap_id.as_slice() && *at == p.pool_index), "{name}: its swap and pool index are the program's");
    }
}

#[test]
fn a_budget_buys_and_sells_on_every_venue_with_the_checkers_signature() {
    for name in VENUES {
        let mut wd = World::new(name);
        let budget = wd.place();
        let fee0 = wd.balance(wd.fee_wsol);
        wd.buy(&wd.honest(budget)).unwrap_or_else(|e| panic!("{name}: {e}"));
        assert_eq!(wd.balance(wd.hold_coin), 1_000_000_000_000, "{name}: the coins to the owner's hold");
        assert_eq!(wd.balance(wd.fee_wsol) - fee0, SOL / 1000, "{name}: 1% to the fee wallet");
        let pos = wd.position().unwrap();
        assert_eq!((pos.cost, pos.amount, pos.checker), (SOL / 10, 1_000_000_000_000, key(&wd.checker)), "{name}: the position keeps its checker");
        assert_eq!(wd.budget(budget).total_used, SOL / 10);
        // Half of it back at a profit, for native SOL to the owner.
        let u0 = wd.lamports(key(&wd.user));
        wd.sell(&wd.sell_of(500_000_000_000, SOL / 10)).unwrap_or_else(|e| panic!("{name}: {e}"));
        assert_eq!(wd.lamports(key(&wd.user)) - u0, SOL / 10 - SOL / 1000, "{name}: the SOL to the owner, less 1%");
        assert_eq!(wd.position().unwrap().amount, 500_000_000_000);
    }
}

#[test]
fn a_dex_pool_with_wrapped_sol_on_either_side() {
    // The fixture's pools hold wrapped SOL on whichever side the live pool does; this pool swaps its two sides, so the
    // other side is tested too (DEX pools only: on a launchpad the coin is always the base).
    for name in VENUES.iter().filter(|n| !pool_of(n).curve) {
        let mut wd = World::new(name);
        let d = DEX_VENUES.iter().find(|d| d.program == wd.p.venue).unwrap();
        let mut acc = wd.svm.get_account(&a(&wd.p.pool)).unwrap();
        let mb = d.mint_b.unwrap();
        let (ma_bytes, mb_bytes) = (acc.data[d.mint_a..d.mint_a + 32].to_vec(), acc.data[mb..mb + 32].to_vec());
        let (va_bytes, vb_bytes) = (acc.data[d.vault_a..d.vault_a + 32].to_vec(), acc.data[d.vault_b..d.vault_b + 32].to_vec());
        acc.data[d.mint_a..d.mint_a + 32].copy_from_slice(&mb_bytes);
        acc.data[mb..mb + 32].copy_from_slice(&ma_bytes);
        acc.data[d.vault_a..d.vault_a + 32].copy_from_slice(&vb_bytes);
        acc.data[d.vault_b..d.vault_b + 32].copy_from_slice(&va_bytes);
        wd.svm.set_account(a(&wd.p.pool), acc).unwrap();
        let budget = wd.place();
        wd.buy(&wd.honest(budget)).unwrap_or_else(|e| panic!("{name}: {e}"));
    }
}

#[test]
fn a_sale_still_works_after_the_budget_is_cancelled() {
    let mut wd = World::new("raydium_cpmm");
    let budget = wd.place();
    wd.buy(&wd.honest(budget)).unwrap();
    let user = wd.user.insecure_clone();
    let metas = rektbull_orders::accounts::CancelBudget { owner: key(&user), budget }.to_account_metas(None);
    wd.send(&[ix(rektbull_orders::ID, metas, rektbull_orders::instruction::CancelBudget {}.data())], &[&user]).unwrap();
    wd.sell(&wd.sell_of(1_000_000_000_000, SOL / 10)).unwrap();
    assert!(wd.position().is_none(), "sold out: the position closed");
}

// ── The checker's signature ──

#[test]
fn no_trade_without_the_checkers_signature_of_exactly_this_trade() {
    let mut wd = World::new("raydium_cpmm");
    let budget = wd.place();
    let t = wd.honest(budget);
    let other = Keypair::new();
    let exec = wd.exec.insecure_clone();
    for (what, bad) in [
        ("none", Trade { no_check: true, ..t.clone() }),
        ("the executor's own", Trade { signer: Some(std::rc::Rc::new(exec.insecure_clone())), ..t.clone() }),
        ("someone else's", Trade { signer: Some(std::rc::Rc::new(other.insecure_clone())), ..t.clone() }),
        ("for another amount", Trade { signed_amount: Some(t.amount - 1), ..t.clone() }),
        ("for another pool", Trade { signed_pool: Pubkey::new_unique(), ..t.clone() }),
        ("a sale's", Trade { signed_sell: Some(true), ..t.clone() }),
        ("expired", Trade { deadline: wd.now() - 1, ..t.clone() }),
        ("too far ahead", Trade { deadline: wd.now() + MAX_CHECK_TTL + 1, ..t.clone() }),
        ("pointing at another instruction", Trade { indexes: 1, ..t.clone() }),
        ("not just before", Trade { gap: true, ..t.clone() }),
    ] {
        let res = wd.buy(&bad);
        assert!(res.is_err(), "{what}: went through");
        if what != "pointing at another instruction" {
            fails(res, "NotChecked");
        }
    }
    // A signature that doesn't verify: Solana refuses the transaction before any program runs.
    assert!(wd.buy(&Trade { bad_signature: true, ..t.clone() }).is_err(), "a bad signature");
    assert_eq!(wd.balance(wd.hold_coin), 0, "nothing bought");
    wd.buy(&t).unwrap();
}

#[test]
fn a_signature_works_once() {
    let mut wd = World::new("meteora_damm_v2");
    let budget = wd.place();
    let t = wd.honest(budget);
    let msg = check_message(&budget, &wd.p.coin, &t.venue, &t.signed_pool, false, t.amount, t.min_out, 0, t.deadline);
    let sig = wd.checker.sign_message(&msg).as_ref().to_vec();
    wd.buy(&t).unwrap();
    // The same signed buy again, as an executor would replay it: the budget's total has moved, so it's another message.
    let u = key(&wd.user);
    let tr = transit_of(&u);
    let buy = rektbull_orders::accounts::BudgetBuy {
        executor: key(&wd.exec), budget, owner: u, delegate: delegate(), transit: tr, hold: hold_of(&u), source: wd.user_wsol, input_mint: WSOL_MINT,
        transit_in: wd.transit_wsol(), input_token_program: TOKEN, output_mint: wd.p.coin, transit_out: wd.transit_coin(), hold_out: wd.hold_coin,
        output_token_program: TOKEN, position: position_of(&u, &wd.p.coin), fee_wallet: FEE_WALLET, fee_in: Some(wd.fee_wsol), venue: t.venue, system_program: system_program::ID,
    };
    // The record named for what the program will now check (the budget's total has moved), a fresh one.
    let check = digest(&check_message(&budget, &wd.p.coin, &t.venue, &t.signed_pool, false, t.amount, t.min_out, wd.budget(budget).total_used, t.deadline));
    let mut metas = rektbull_orders::accounts::DexBuy { buy, instructions: INSTRUCTIONS, used: used_at(&check), system_program: system_program::ID }.to_account_metas(None);
    metas.extend(t.venue_accounts.iter().cloned());
    let data = rektbull_orders::instruction::DexBuy { amount_in: t.amount, min_out: t.min_out, deadline: t.deadline, venue_data: t.venue_data.clone(), check }.data();
    let exec = wd.exec.insecure_clone();
    // Transit's accounts closed after the buy: the executor opens them again, as before any buy.
    wd.token_account_at(wd.transit_wsol(), WSOL_MINT, tr, 0);
    wd.token_account_at(wd.transit_coin(), wd.p.coin, tr, 0);
    fails(wd.send(&[ed25519_ix(&key(&wd.checker), &sig, &msg, u16::MAX), ix(rektbull_orders::ID, metas, data)], &[&exec]), "NotChecked");
}

#[test]
fn a_buys_signature_never_sells_and_a_sale_needs_the_positions_checker() {
    let mut wd = World::new("orca_whirlpool");
    let budget = wd.place();
    wd.buy(&wd.honest(budget)).unwrap();
    let s = wd.sell_of(500_000_000_000, SOL / 10);
    fails(wd.sell(&Trade { signed_sell: Some(false), ..s.clone() }), "NotChecked");
    fails(wd.sell(&Trade { no_check: true, ..s.clone() }), "NotChecked");
    fails(wd.sell(&Trade { signer: Some(std::rc::Rc::new(wd.exec.insecure_clone())), ..s.clone() }), "NotChecked");
    wd.sell(&s).unwrap();
}

#[test]
fn a_budget_with_no_checker_never_trades_beyond_pump_fun() {
    let mut wd = World::new("meteora_dlmm");
    let p = BudgetParams { checker: Pubkey::default(), ..wd.params() };
    let budget = wd.place_with(1, p).unwrap();
    let t = wd.honest(budget);
    fails(wd.buy(&Trade { signer: Some(std::rc::Rc::new(Keypair::new_from_array([0u8; 32]))), ..t.clone() }), "NotChecked");
    fails(wd.buy(&t), "NotChecked");
}

#[test]
fn the_checker_is_never_the_executor_or_the_owner() {
    let mut wd = World::new("raydium_cpmm");
    let exec = key(&wd.exec);
    let user = key(&wd.user);
    let p = BudgetParams { checker: exec, ..wd.params() };
    fails(wd.place_with(1, p).map(|_| ()), "BadOrder");
    let p = BudgetParams { checker: user, ..wd.params() };
    fails(wd.place_with(2, p).map(|_| ()), "BadOrder");
}

// ── Only the venue's own pool, between the coin and wrapped SOL ──

#[test]
fn never_someones_own_pool() {
    let mut wd = World::new("raydium_cpmm");
    let budget = wd.place();
    // A copy of the real pool's account at another address, owned by someone else's program (the attacker's): the same
    // bytes, so only the owner tells it apart.
    let fake = Pubkey::new_unique();
    let mut acc = wd.svm.get_account(&a(&wd.p.pool)).unwrap();
    acc.owner = a(&PUMP_AMM);
    wd.svm.set_account(a(&fake), acc).unwrap();
    let mut t = wd.honest(budget);
    let at = wd.p.pool_index;
    t.venue_accounts[at] = w(fake);
    t.signed_pool = fake;
    fails(wd.buy(&t), "PoolNotAllowed");
    // Another venue's real pool, named for this venue's swap.
    let other = pool_of("meteora_damm_v2").pool;
    let mut t2 = wd.honest(budget);
    t2.venue_accounts[at] = w(other);
    t2.signed_pool = other;
    fails(wd.buy(&t2), "PoolNotAllowed");
}

#[test]
fn never_a_pool_of_another_coin_or_without_wrapped_sol() {
    let mut wd = World::new("raydium_clmm");
    let budget = wd.place();
    // The coin isn't the pool's.
    let d = DEX_VENUES.iter().find(|d| d.program == wd.p.venue).unwrap();
    let mut acc = wd.svm.get_account(&a(&wd.p.pool)).unwrap();
    let coin_at = if acc.data[d.mint_a..d.mint_a + 32] == WSOL_MINT.to_bytes() { d.mint_b.unwrap() } else { d.mint_a };
    let original = acc.clone();
    acc.data[coin_at..coin_at + 32].copy_from_slice(Pubkey::new_unique().as_ref());
    wd.svm.set_account(a(&wd.p.pool), acc.clone()).unwrap();
    fails(wd.buy(&wd.honest(budget)), "PoolNotAllowed");
    // Wrapped SOL isn't the pool's other side.
    let wsol_at = if coin_at == d.mint_a { d.mint_b.unwrap() } else { d.mint_a };
    let mut acc = original.clone();
    acc.data[wsol_at..wsol_at + 32].copy_from_slice(Pubkey::new_unique().as_ref());
    wd.svm.set_account(a(&wd.p.pool), acc).unwrap();
    fails(wd.buy(&wd.honest(budget)), "PoolNotAllowed");
    wd.svm.set_account(a(&wd.p.pool), original).unwrap();
    wd.buy(&wd.honest(budget)).unwrap();
}

#[test]
fn never_a_stablecoin_as_the_coin() {
    // A real SOL/USDC (or USDT) pool passes every pool check, but a budget buys coins, never a base asset.
    for stable in ["EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB"] {
        let mut wd = World::with_coin("raydium_cpmm", Some(stable.parse::<Pubkey>().unwrap()));
        let budget = wd.place();
        fails(wd.buy(&wd.honest(budget)), "BadFill");
    }
}

#[test]
fn the_wrapped_sol_vault_must_be_the_pools_and_hold_wrapped_sol() {
    let mut wd = World::new("raydium_amm");
    let budget = wd.place();
    // Its vault left out of the swap's accounts.
    let mut t = wd.honest(budget);
    t.venue_accounts.retain(|m| m.pubkey != wd.p.wsol_vault);
    t.venue_accounts.push(r(system_program::ID));
    fails(wd.buy(&t), "PoolNotAllowed");
    // The vault's address holding a token account of another coin.
    let (vw, v) = (wd.p.wsol_vault, vault(&wd.p.venue));
    let coin = wd.p.coin;
    wd.token_account_at(vw, coin, v, 100 * SOL);
    fails(wd.buy(&wd.honest(budget)), "PoolNotAllowed");
}

#[test]
fn on_a_launchpad_only_the_coins_own_curve() {
    for name in ["raydium_launchlab", "meteora_dbc"] {
        let mut wd = World::new(name);
        let budget = wd.place();
        // The curve's quote vault holding another coin: on DBC, whose pools don't record the quote coin, that vault's own
        // mint is what's checked.
        let (vw, v) = (wd.p.wsol_vault, vault(&wd.p.venue));
        let other = Pubkey::new_unique();
        wd.mint(other);
        wd.token_account_at(vw, other, v, 100 * SOL);
        fails(wd.buy(&wd.honest(budget)), "PoolNotAllowed");
    }
}

#[test]
fn a_dex_pool_needs_the_budgets_depth_a_curve_doesnt() {
    let mut wd = World::new("meteora_dlmm");
    let budget = wd.place();
    let (vw, v) = (wd.p.wsol_vault, vault(&wd.p.venue));
    wd.token_account_at(vw, WSOL_MINT, v, 10 * SOL - 1);
    fails(wd.buy(&wd.honest(budget)), "ThinPool");
    wd.token_account_at(vw, WSOL_MINT, v, 10 * SOL);
    wd.buy(&wd.honest(budget)).unwrap();
    // A launchpad's curve: the curve sets the price, so no minimum depth.
    let mut wd = World::new("raydium_launchlab");
    let budget = wd.place();
    let (vw, v) = (wd.p.wsol_vault, vault(&wd.p.venue));
    wd.token_account_at(vw, WSOL_MINT, v, SOL);
    wd.buy(&wd.honest(budget)).unwrap();
}

// ── Only the venues' single-pool swaps ──

#[test]
fn only_a_venues_single_pool_swaps() {
    let mut wd = World::new("orca_whirlpool");
    let budget = wd.place();
    let mut t = wd.honest(budget);
    // Orca's two_hop_swap (a route through two pools), and an id that's no swap at all.
    for id in [b"two_hop_swap".as_slice(), b"increase_liquidity".as_slice()] {
        use sha2::Digest;
        let d = sha2::Sha256::digest([b"global:".as_slice(), id].concat());
        t.venue_data[..8].copy_from_slice(&d[..8]);
        fails(wd.buy(&t), "VenueNotAllowed");
    }
    // PumpSwap isn't a DEX venue (a budget buys there only in the coin's canonical pool, through budget_buy).
    let t = Trade { venue: PUMP_AMM, ..wd.honest(budget) };
    fails(wd.buy(&t), "VenueNotAllowed");
}

#[test]
fn budget_buy_still_buys_only_on_pump_fun_and_pumpswap() {
    let mut wd = World::new("raydium_cpmm");
    let budget = wd.place();
    let t = wd.honest(budget);
    let u = key(&wd.user);
    let tr = transit_of(&u);
    wd.token_account_at(wd.transit_wsol(), WSOL_MINT, tr, 0);
    wd.token_account_at(wd.transit_coin(), wd.p.coin, tr, 0);
    let mut metas = rektbull_orders::accounts::BudgetBuy {
        executor: key(&wd.exec), budget, owner: u, delegate: delegate(), transit: tr, hold: hold_of(&u), source: wd.user_wsol, input_mint: WSOL_MINT,
        transit_in: wd.transit_wsol(), input_token_program: TOKEN, output_mint: wd.p.coin, transit_out: wd.transit_coin(), hold_out: wd.hold_coin,
        output_token_program: TOKEN, position: position_of(&u, &wd.p.coin), fee_wallet: FEE_WALLET, fee_in: Some(wd.fee_wsol), venue: t.venue, system_program: system_program::ID,
    }
    .to_account_metas(None);
    metas.extend(t.venue_accounts.iter().cloned());
    let data = rektbull_orders::instruction::BudgetBuy { amount_in: t.amount, min_out: 1, unwrap_in: false, venue_data: t.venue_data.clone() }.data();
    let exec = wd.exec.insecure_clone();
    fails(wd.send(&[ix(rektbull_orders::ID, metas, data)], &[&exec]), "VenueNotAllowed");
}

// ── The budget's limits and the exit rule hold on every venue ──

#[test]
fn the_budgets_limits_and_the_exit_rule_still_hold() {
    let mut wd = World::new("raydium_cpmm");
    let budget = wd.place();
    fails(wd.buy(&wd.buy_of(budget, SOL / 5 + 1, SOL / 10, 1_000_000_000_000)), "OverTrade");
    // 0.1 SOL for 100,000 tokens: a 1,000 SOL market cap, over the budget's 150.
    fails(wd.buy(&wd.buy_of(budget, SOL / 10, 99 * SOL / 1000, 100_000_000_000)), "AboveMcap");
    wd.buy(&wd.honest(budget)).unwrap();
    // The exit rule: half of the position cost 0.05; at most 50% loss means at least 0.025 back.
    fails(wd.sell(&wd.sell_of(500_000_000_000, SOL / 50)), "BelowFloor");
    wd.sell(&wd.sell_of(500_000_000_000, SOL / 30)).unwrap();
}

#[test]
fn the_executor_never_signs_as_anyone_else_and_the_owner_never_signs() {
    // The program's own addresses that move funds are never passed to the venue (the hold, the delegate).
    let mut wd = World::new("meteora_damm_v2");
    let budget = wd.place();
    let mut t = wd.honest(budget);
    t.venue_accounts.push(w(hold_of(&key(&wd.user))));
    fails(wd.buy(&t), "BadFill");
}
