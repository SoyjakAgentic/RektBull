//! Opus 5.5 audit of dex_buy / dex_sell (3 December 2026): its proof tests, kept as regression tests. Each `os*` test
//! asserts the safe behaviour; each failed before its fix (OS-1: budget_sell on PumpSwap only in the canonical pool;
//! OS-2, OS-3: a checker's signature leaves a CheckUsed record, so it works once; OS-5: sold counted as added before
//! taken away). `held_*` tests are probes of attacks that didn't work, or of Info-level behaviour.
//!
//! Same set-up as tests/dex.rs (helpers copied: they aren't shared): LiteSVM running the compiled program, the real
//! pool accounts from tests/dex_pools.json at their own addresses, and the stand-in exchange (programs/mock-venue) at
//! every DEX venue's address and at PumpSwap's.

use anchor_lang::prelude::{AccountMeta as AnchorMeta, Pubkey};
use anchor_lang::solana_program::{program_option::COption, program_pack::Pack, system_program};
use anchor_lang::{AccountDeserialize, InstructionData, ToAccountMetas};
use anchor_spl::token::spl_token;
use base64::Engine;
use litesvm::LiteSVM;
use rektbull_orders::{check_message, BudgetParams, BUDGET_SEED, CHECK_SEED, DELEGATE_SEED, DEX_VENUES, FEE_WALLET, HOLD_SEED, POSITION_SEED, PUMP_AMM, TRANSIT_SEED, WSOL_MINT};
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
/// PumpSwap's `sell` (one of PUMP_AMM_SELLS): what budget_sell accepts on PumpSwap.
const AMM_SELL: [u8; 8] = [51, 230, 133, 164, 1, 127, 131, 173];
/// Raydium LaunchLab's sell_exact_in (one of DEX_VENUES' LaunchLab swaps).
const LAUNCHLAB_SELL_EXACT_IN: [u8; 8] = [149, 39, 222, 155, 211, 124, 152, 26];
const COINS: u64 = 1_000_000_000_000;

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

/// Solana's Ed25519 program checking `sig` by `signer` of `msg`, everything inside this instruction (as dex.rs builds it).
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
    p: Pool,
    user_wsol: Pubkey,
    fee_wsol: Pubkey,
    hold_coin: Pubkey,
    vault_coin: Pubkey,
    /// PumpSwap's (the stand-in's) vault accounts, for budget_sell through PumpSwap.
    amm_wsol: Pubkey,
    amm_coin: Pubkey,
}

impl World {
    fn new(venue: &str) -> World {
        let p = pool_of(venue);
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
            amm_wsol: Pubkey::default(), amm_coin: Pubkey::default(),
        };
        for name in VENUES {
            let v = &pools()[name];
            let data = base64::engine::general_purpose::STANDARD.decode(v["data"].as_str().unwrap()).unwrap();
            let lamports = wd.rent(data.len());
            wd.svm.set_account(a(&pubkey(&v["pool"])), Account { lamports, data, owner: a(&pubkey(&v["owner"])), executable: false, rent_epoch: 0 }).unwrap();
        }
        wd.mint(p.coin);
        wd.mint(WSOL_MINT);
        for x in [FEE_WALLET, key(&wd.user), key(&wd.exec)] { wd.set_lamports(x, 10 * SOL); }
        let v = vault(&p.venue);
        wd.set_lamports(v, 1000 * SOL);
        wd.token_account_at(p.wsol_vault, WSOL_MINT, v, 100 * SOL);
        wd.vault_coin = wd.token_account(p.coin, v, SUPPLY / 2);
        let u = key(&wd.user);
        wd.hold_coin = ata(&hold_of(&u), &p.coin);
        wd.token_account_at(wd.hold_coin, p.coin, hold_of(&u), 0);
        wd.user_wsol = wd.token_account(WSOL_MINT, u, 5 * SOL);
        wd.fee_wsol = wd.token_account(WSOL_MINT, FEE_WALLET, 0);
        // PumpSwap (the stand-in): a wrapped-SOL vault and a coin vault, as anyone's own PumpSwap pool would have.
        let av = vault(&PUMP_AMM);
        wd.amm_wsol = wd.token_account(WSOL_MINT, av, 100 * SOL);
        wd.amm_coin = wd.token_account(p.coin, av, 0);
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
    fn place_with(&mut self, nonce: u64, p: BudgetParams) -> Pubkey {
        let user = self.user.insecure_clone();
        let budget = budget_pda(&key(&user), nonce);
        let metas = rektbull_orders::accounts::PlaceBudget { owner: key(&user), budget, system_program: system_program::ID }.to_account_metas(None);
        self.send(&[ix(rektbull_orders::ID, metas, rektbull_orders::instruction::PlaceBudget { nonce, p }.data())], &[&user]).unwrap();
        let i = spl_token::instruction::approve(&TOKEN, &self.user_wsol, &delegate(), &key(&user), &[], SOL).unwrap();
        self.send(&[ix(TOKEN, i.accounts, i.data)], &[&user]).unwrap();
        budget
    }
    fn place(&mut self) -> Pubkey {
        let p = self.params();
        self.place_with(1, p)
    }
    fn cancel(&mut self, budget: Pubkey) {
        let user = self.user.insecure_clone();
        let metas = rektbull_orders::accounts::CancelBudget { owner: key(&user), budget }.to_account_metas(None);
        self.send(&[ix(rektbull_orders::ID, metas, rektbull_orders::instruction::CancelBudget {}.data())], &[&user]).unwrap();
    }
    fn budget(&self, x: Pubkey) -> rektbull_orders::Budget { rektbull_orders::Budget::try_deserialize(&mut self.svm.get_account(&a(&x)).unwrap().data.as_slice()).unwrap() }
    fn position(&self) -> Option<rektbull_orders::Position> {
        let x = position_of(&key(&self.user), &self.p.coin);
        self.svm.get_account(&a(&x)).filter(|acc| acc.lamports > 0).map(|acc| rektbull_orders::Position::try_deserialize(&mut acc.data.as_slice()).unwrap())
    }
    fn transit_wsol(&self) -> Pubkey { Pubkey::find_program_address(&[b"tw"], &Pubkey::default()).0 }
    fn transit_coin(&self) -> Pubkey { Pubkey::find_program_address(&[b"tc"], &Pubkey::default()).0 }
    /// Transit's two token accounts, opened by the executor before each trade (they're closed after it).
    fn open_transit(&mut self) {
        let tr = transit_of(&key(&self.user));
        if !self.exists(self.transit_wsol()) { self.token_account_at(self.transit_wsol(), WSOL_MINT, tr, 0); }
        if !self.exists(self.transit_coin()) { self.token_account_at(self.transit_coin(), self.p.coin, tr, 0); }
    }

    /// The stand-in's DEX swap: the venue's own id, then [op 0x40|op][x][y][accounts up to and including the pool].
    fn data(&self, op: u8, x: u64, y: u64) -> Vec<u8> {
        let mut d = self.p.swap_id.clone();
        d.resize(8, 0);
        d.push(0x40 | op);
        d.extend_from_slice(&x.to_le_bytes());
        d.extend_from_slice(&y.to_le_bytes());
        d.push(self.p.pool_index as u8 + 1);
        d
    }
    fn prefix(&self) -> Vec<AnchorMeta> {
        let mut v = vec![r(system_program::ID); self.p.pool_index];
        v.push(w(self.p.pool));
        v
    }
    /// A DEX buy's venue accounts: the exchange takes wrapped SOL from transit and pays coins to transit.
    fn buy_accounts(&self) -> Vec<AnchorMeta> {
        let t = transit_of(&key(&self.user));
        let mut accs = self.prefix();
        accs.extend([w(t), w(self.transit_wsol()), r(WSOL_MINT), w(self.p.wsol_vault), w(self.vault_coin), r(self.p.coin), w(self.transit_coin()), r(vault(&self.p.venue)), r(TOKEN), r(TOKEN)]);
        accs
    }
    /// A DEX sale's venue accounts: the exchange takes coins from transit and pays wrapped SOL to transit.
    fn sell_accounts(&self) -> Vec<AnchorMeta> {
        let t = transit_of(&key(&self.user));
        let mut accs = self.prefix();
        accs.extend([w(t), w(self.transit_coin()), r(self.p.coin), w(self.vault_coin), w(self.p.wsol_vault), r(WSOL_MINT), w(self.transit_wsol()), r(vault(&self.p.venue)), r(TOKEN), r(TOKEN)]);
        accs
    }

    /// [Ed25519 (the checker's signature of this buy), dex_buy]: the exchange takes `spend` and pays `coins`.
    fn dex_buy_ixs(&self, budget: Pubkey, amount: u64, min_out: u64, venue_data: Vec<u8>, venue_accounts: Vec<AnchorMeta>) -> Vec<Instruction> {
        let u = key(&self.user);
        let deadline = self.now() + 300;
        let seq = self.budget(budget).total_used;
        let msg = check_message(&budget, &self.p.coin, &self.p.venue, &self.p.pool, false, amount, min_out, seq, deadline);
        let sig = self.checker.sign_message(&msg).as_ref().to_vec();
        let buy = rektbull_orders::accounts::BudgetBuy {
            executor: key(&self.exec), budget, owner: u, delegate: delegate(), transit: transit_of(&u), hold: hold_of(&u),
            source: self.user_wsol, input_mint: WSOL_MINT, transit_in: self.transit_wsol(), input_token_program: TOKEN,
            output_mint: self.p.coin, transit_out: self.transit_coin(), hold_out: self.hold_coin, output_token_program: TOKEN,
            position: position_of(&u, &self.p.coin), fee_wallet: FEE_WALLET, fee_in: Some(self.fee_wsol), venue: self.p.venue, system_program: system_program::ID,
        };
        let check = digest(&msg);
        let mut metas = rektbull_orders::accounts::DexBuy { buy, instructions: INSTRUCTIONS, used: used_at(&check), system_program: system_program::ID }.to_account_metas(None);
        metas.extend(venue_accounts);
        let data = rektbull_orders::instruction::DexBuy { amount_in: amount, min_out, deadline, venue_data, check }.data();
        vec![ed25519_ix(&key(&self.checker), &sig, &msg), ix(rektbull_orders::ID, metas, data)]
    }
    /// An honest checked buy of `amount` (the fee included): the exchange takes 99% of it and pays `coins`.
    fn dex_buy(&mut self, budget: Pubkey, amount: u64, coins: u64) -> Result<(), String> {
        self.open_transit();
        let ixs = self.dex_buy_ixs(budget, amount, coins, self.data(0, amount * 99 / 100, coins), self.buy_accounts());
        let exec = self.exec.insecure_clone();
        self.send(&ixs, &[&exec])
    }
    /// [Ed25519 (the checker's signature of this sale, signed against the position as it is now), dex_sell].
    fn dex_sell_ixs(&self, amount: u64, sol_out: u64, min_out: u64) -> Vec<Instruction> {
        let u = key(&self.user);
        let position = position_of(&u, &self.p.coin);
        let deadline = self.now() + 300;
        let seq = self.position().unwrap().amount;
        let msg = check_message(&position, &self.p.coin, &self.p.venue, &self.p.pool, true, amount, min_out, seq, deadline);
        let sig = self.checker.sign_message(&msg).as_ref().to_vec();
        let sell = rektbull_orders::accounts::BudgetSell {
            executor: key(&self.exec), position, owner: u, hold: hold_of(&u), transit: transit_of(&u), mint: self.p.coin,
            hold_in: self.hold_coin, transit_in: self.transit_coin(), token_program: TOKEN, transit_wsol: Some(self.transit_wsol()), wsol_token_program: Some(TOKEN),
            fee_wallet: FEE_WALLET, payer: key(&self.exec), venue: self.p.venue, system_program: system_program::ID,
        };
        let check = digest(&msg);
        let mut metas = rektbull_orders::accounts::DexSell { sell, instructions: INSTRUCTIONS, used: used_at(&check), system_program: system_program::ID }.to_account_metas(None);
        metas.extend(self.sell_accounts());
        let data = rektbull_orders::instruction::DexSell { amount, min_out, deadline, venue_data: self.data(0, amount, sol_out), check }.data();
        vec![ed25519_ix(&key(&self.checker), &sig, &msg), ix(rektbull_orders::ID, metas, data)]
    }
    fn send_exec(&mut self, ixs: &[Instruction]) -> Result<(), String> {
        self.open_transit();
        let exec = self.exec.insecure_clone();
        self.send(ixs, &[&exec])
    }
    /// The executor's budget_sell through PumpSwap, in `pool` (any PumpSwap pool: the attacker's own), with no Ed25519
    /// instruction at all: the exchange takes `amount` coins and pays `sol_out` of wrapped SOL.
    fn pumpswap_sell(&mut self, pool: Pubkey, amount: u64, sol_out: u64, min_out: u64) -> Result<(), String> {
        self.open_transit();
        let u = key(&self.user);
        let t = transit_of(&u);
        let metas = rektbull_orders::accounts::BudgetSell {
            executor: key(&self.exec), position: position_of(&u, &self.p.coin), owner: u, hold: hold_of(&u), transit: t, mint: self.p.coin,
            hold_in: self.hold_coin, transit_in: self.transit_coin(), token_program: TOKEN, transit_wsol: Some(self.transit_wsol()), wsol_token_program: Some(TOKEN),
            fee_wallet: FEE_WALLET, payer: key(&self.exec), venue: PUMP_AMM, system_program: system_program::ID,
        };
        let mut metas = metas.to_account_metas(None);
        // PumpSwap's sale takes the pool first (the stand-in skips it: op 0x80).
        metas.extend([w(pool), w(t), w(self.transit_coin()), r(self.p.coin), w(self.amm_coin), w(self.amm_wsol), r(WSOL_MINT), w(self.transit_wsol()), r(vault(&PUMP_AMM)), r(TOKEN), r(TOKEN)]);
        let mut venue_data = AMM_SELL.to_vec();
        venue_data.push(0x80);
        venue_data.extend_from_slice(&amount.to_le_bytes());
        venue_data.extend_from_slice(&sol_out.to_le_bytes());
        let data = rektbull_orders::instruction::BudgetSell { amount, min_out, venue_data }.data();
        let exec = self.exec.insecure_clone();
        self.send(&[ix(rektbull_orders::ID, metas, data)], &[&exec])
    }
}

// ── OS-1 (Medium): the executor key alone sells a DEX position, no checker signature, into its own PumpSwap pool ──

/// docs/BUDGET_ORDERS.md ("Solana DEX pools"): every DEX trade needs the checker's signature, and "budget_sell [is]
/// unchanged: still only pump.fun's curve and the coin's canonical PumpSwap pool". But budget_sell (lib.rs 962-972 ->
/// sell 1153-1222) checks neither the position's checker nor the pool: PumpSwap's create_pool is permissionless, so a
/// stolen executor key alone opens a coin/WSOL PumpSwap pool of its own and sells a position bought with dex_buy there
/// at exactly its floor, then takes the coins out of its pool. SAFE expectation: refused. FAILS today.
#[test]
fn os1_executor_alone_sells_a_dex_position_at_its_floor_without_the_checker() {
    let mut wd = World::new("raydium_cpmm");
    let budget = wd.place();
    // An honest, checked buy on Raydium CPMM: 0.1 SOL for a million coins.
    wd.dex_buy(budget, SOL / 10, COINS).unwrap();
    let pos = wd.position().unwrap();
    assert_eq!((pos.cost, pos.amount, pos.checker), (SOL / 10, COINS, key(&wd.checker)));
    // The attacker's own PumpSwap pool: not the coin's canonical pool (this coin isn't even a pump.fun coin).
    let own_pool = Pubkey::new_unique();
    wd.svm.set_account(a(&own_pool), Account { lamports: wd.rent(300), data: vec![0u8; 300], owner: a(&PUMP_AMM), executable: false, rent_epoch: 0 }).unwrap();
    assert_ne!(own_pool, rektbull_orders::canonical_pool(&wd.p.coin));
    // The floor: cost 0.1 SOL, max_loss_bps 5,000 -> 0.05 SOL to the owner after the 1% fee. The pool pays just that.
    let pays = 50_506_000; // fee_of(50_506_000) = 505_060; 50_000_940 to the owner >= the 0.05 SOL floor
    let u0 = wd.lamports(key(&wd.user));
    let res = wd.pumpswap_sell(own_pool, COINS, pays, 1);
    let sold = res.is_ok();
    if sold {
        println!(
            "OS-1: sold the whole DEX position (cost {} lamports, worth ~0.1 SOL) for {} lamports to the owner, no Ed25519 \
             instruction, in a non-canonical PumpSwap pool; hold now {}; {} coins in the attacker's pool vault",
            pos.cost, wd.lamports(key(&wd.user)) - u0, wd.balance(wd.hold_coin), wd.balance(wd.amm_coin)
        );
    }
    assert!(!sold, "OS-1: a DEX-bought position must not sell without the checker's signature (or outside the canonical pool); got {res:?}");
    assert!(res.as_ref().is_err_and(|e| e.contains("VenueNotAllowed")), "{res:?}");
}

/// The same root cause on a pump.fun position: budget_sell isn't limited to the coin's canonical PumpSwap pool, as
/// the DEX section of BUDGET_ORDERS.md says it is. SAFE expectation (per that doc): refused. FAILS today.
#[test]
fn os1_budget_sell_is_not_limited_to_the_canonical_pumpswap_pool() {
    let mut wd = World::new("meteora_damm_v2");
    let budget = wd.place();
    // A budget_buy in the coin's canonical PumpSwap pool (the only PumpSwap pool budget_buy accepts).
    wd.open_transit();
    let u = key(&wd.user);
    let t = transit_of(&u);
    let mut metas = rektbull_orders::accounts::BudgetBuy {
        executor: key(&wd.exec), budget, owner: u, delegate: delegate(), transit: t, hold: hold_of(&u), source: wd.user_wsol, input_mint: WSOL_MINT,
        transit_in: wd.transit_wsol(), input_token_program: TOKEN, output_mint: wd.p.coin, transit_out: wd.transit_coin(), hold_out: wd.hold_coin,
        output_token_program: TOKEN, position: position_of(&u, &wd.p.coin), fee_wallet: FEE_WALLET, fee_in: Some(wd.fee_wsol), venue: PUMP_AMM, system_program: system_program::ID,
    }
    .to_account_metas(None);
    wd.token_account_at(wd.amm_coin, wd.p.coin, vault(&PUMP_AMM), COINS);
    metas.extend([w(rektbull_orders::canonical_pool(&wd.p.coin)), w(t), w(wd.transit_wsol()), r(WSOL_MINT), w(wd.amm_wsol), w(wd.amm_coin), r(wd.p.coin), w(wd.transit_coin()), r(vault(&PUMP_AMM)), r(TOKEN), r(TOKEN)]);
    let mut vd = [102u8, 6, 61, 18, 1, 218, 235, 234].to_vec(); // PumpSwap's buy
    vd.push(0x80);
    vd.extend_from_slice(&(99 * SOL / 1000).to_le_bytes());
    vd.extend_from_slice(&COINS.to_le_bytes());
    let data = rektbull_orders::instruction::BudgetBuy { amount_in: SOL / 10, min_out: 1, unwrap_in: false, venue_data: vd }.data();
    let exec = wd.exec.insecure_clone();
    wd.send(&[ix(rektbull_orders::ID, metas, data)], &[&exec]).unwrap();
    assert_eq!(wd.position().unwrap().amount, COINS);
    // Sold in another PumpSwap pool (the attacker's own), at the floor.
    let res = wd.pumpswap_sell(Pubkey::new_unique(), COINS, 50_506_000, 1);
    assert!(res.as_ref().is_err_and(|e| e.contains("VenueNotAllowed")), "OS-1 (doc): {res:?}: budget_sell went through a PumpSwap pool that isn't the coin's canonical pool");
}

// ── OS-2 (Low): a checked sale's signature works again once a buy brings the position back to the same size ──

/// check_message's `seq` for a sale is the position's coins (lib.rs 991), which a buy raises again: after the signed
/// sale and a buy of exactly the coins sold, the same Ed25519 instruction and dex_sell pass verify_check a second time
/// (within the signature's 15 minutes). docs: "a sequence number ... so a signature works once". SAFE expectation:
/// the replay is refused. FAILS today.
#[test]
fn os2_a_checked_sale_replays_after_a_buy_restores_the_position() {
    let mut wd = World::new("orca_whirlpool");
    let budget = wd.place();
    wd.dex_buy(budget, SOL / 10, COINS).unwrap();
    // The checker signs one sale: half the position, at least 0.098 SOL.
    let sale = wd.dex_sell_ixs(COINS / 2, SOL / 10, 98 * SOL / 1000);
    wd.send_exec(&sale).unwrap();
    assert_eq!(wd.position().unwrap().amount, COINS / 2);
    // Any buy that delivers exactly the coins sold (an exact-out swap; or budget_buy on pump.fun for a pump.fun coin,
    // which needs no checker at all) puts the position back where the signature was made.
    wd.dex_buy(budget, SOL / 20, COINS / 2).unwrap();
    assert_eq!(wd.position().unwrap().amount, COINS);
    // The very same two instructions again.
    let res = wd.send_exec(&sale);
    assert!(res.as_ref().is_err_and(|e| e.contains("already in use")), "OS-2: {res:?}: the checker signed one sale; it went through twice (position now {:?})", wd.position().map(|p| p.amount));
}

/// The same after the position sold out (closed) and a buy reopened it at the same size.
#[test]
fn os2_a_checked_sale_replays_after_the_position_closes_and_reopens() {
    let mut wd = World::new("meteora_dlmm");
    let budget = wd.place();
    wd.dex_buy(budget, SOL / 10, COINS).unwrap();
    let sale = wd.dex_sell_ixs(COINS, SOL / 10, 98 * SOL / 1000);
    wd.send_exec(&sale).unwrap();
    assert!(wd.position().is_none(), "sold out: closed");
    // The hold's account for the coin closed with the position: the executor opens it again (an ATA anyone can open).
    let (hc, coin, hold) = (wd.hold_coin, wd.p.coin, hold_of(&key(&wd.user)));
    if !wd.exists(hc) { wd.token_account_at(hc, coin, hold, 0); }
    wd.dex_buy(budget, SOL / 10, COINS).unwrap();
    assert_eq!(wd.position().unwrap().amount, COINS, "reopened at the size the sale was signed against");
    let res = wd.send_exec(&sale);
    assert!(res.as_ref().is_err_and(|e| e.contains("already in use")), "OS-2: {res:?}: a sold-out position's signed sale replayed on the reopened position");
}

// ── OS-3 (Info): a buy's signature works again on a budget re-placed at the same address ──

/// `seq` for a buy is the budget's total_used, which starts at 0 again when the owner cancels a budget and places one
/// with the same nonce (same address). Needs the owner's own action, within the signature's 15 minutes. SAFE
/// expectation: refused. FAILS today (Info: no proof required; given for completeness).
#[test]
fn os3_info_a_buy_signature_replays_on_a_re_placed_budget() {
    let mut wd = World::new("raydium_clmm");
    let budget = wd.place();
    wd.open_transit();
    let buy = wd.dex_buy_ixs(budget, SOL / 10, COINS, wd.data(0, 99 * SOL / 1000, COINS), wd.buy_accounts());
    wd.send_exec(&buy).unwrap();
    wd.cancel(budget);
    let again = wd.place();
    assert_eq!(again, budget);
    let res = wd.send_exec(&buy);
    assert!(res.as_ref().is_err_and(|e| e.contains("already in use")), "OS-3: {res:?}: a buy signature for the cancelled budget bought again on the re-placed one");
}

// ── Probes that held (pass today) ──

/// An Ed25519 instruction with two signatures, the first the checker's of exactly this trade: refused (count must be 1).
#[test]
fn held_two_signatures_in_one_ed25519_instruction_are_refused() {
    let mut wd = World::new("raydium_cpmm");
    let budget = wd.place();
    wd.open_transit();
    let mut ixs = wd.dex_buy_ixs(budget, SOL / 10, COINS, wd.data(0, 99 * SOL / 1000, COINS), wd.buy_accounts());
    // Rebuild the Ed25519 instruction with count 2: entry 1 = the checker's signature of the trade, entry 2 = a stranger's.
    let one = ixs[0].data.clone();
    let (key_b, sig_b, msg_b) = (&one[16..48], &one[48..112], &one[112..]);
    let other = Keypair::new();
    let msg2 = b"anything".to_vec();
    let sig2 = other.sign_message(&msg2).as_ref().to_vec();
    let base = 2 + 14 * 2;
    let (k1, s1, m1) = (base, base + 32, base + 96);
    let (k2, s2, m2) = (m1 + msg_b.len(), m1 + msg_b.len() + 32, m1 + msg_b.len() + 96);
    let mut d = vec![2u8, 0];
    for v in [s1, 0xffff, k1, 0xffff, m1, msg_b.len(), 0xffff, s2, 0xffff, k2, 0xffff, m2, msg2.len(), 0xffff] {
        d.extend_from_slice(&(v as u16).to_le_bytes());
    }
    d.extend_from_slice(key_b);
    d.extend_from_slice(sig_b);
    d.extend_from_slice(msg_b);
    d.extend_from_slice(key(&other).as_ref());
    d.extend_from_slice(&sig2);
    d.extend_from_slice(&msg2);
    ixs[0].data = d;
    let res = wd.send_exec(&ixs);
    assert!(res.as_ref().is_err_and(|e| e.contains("NotChecked")), "{res:?}");
}

/// A launchpad's *sale* instruction sent through dex_buy (DEX_VENUES doesn't tell buys from sales): transit sells coins
/// someone parked in its coin account for wrapped SOL; refused by the buy's accounting (nothing delivered).
#[test]
fn held_a_launchpad_sale_sent_as_a_buy_is_refused() {
    let mut wd = World::new("raydium_launchlab");
    let budget = wd.place();
    wd.open_transit();
    // Coins parked in transit's coin account (anyone can send to it).
    let tc = wd.transit_coin();
    wd.token_account_at(tc, wd.p.coin, transit_of(&key(&wd.user)), COINS);
    let mut d = LAUNCHLAB_SELL_EXACT_IN.to_vec();
    d.push(0x40);
    d.extend_from_slice(&COINS.to_le_bytes());
    d.extend_from_slice(&(SOL / 10).to_le_bytes());
    d.push(wd.p.pool_index as u8 + 1);
    let ixs = wd.dex_buy_ixs(budget, SOL / 10, 1, d, wd.sell_accounts());
    let res = wd.send_exec(&ixs);
    assert!(res.is_err(), "{res:?}");
    assert_eq!(wd.balance(wd.hold_coin), 0);
}

/// min_liquidity reads the pool's wrapped-SOL vault balance, which anyone can raise by sending wrapped SOL to it (Info,
/// OS-4): a 1 SOL pool fails the budget's 10 SOL minimum, and passes after a 9 SOL donation to its vault. For a
/// concentrated-liquidity pool (CLMM, Whirlpool, DLMM, DAMM v2) the donation isn't liquidity at all.
#[test]
fn held_info_min_liquidity_counts_a_donation_to_the_vault() {
    let mut wd = World::new("meteora_dlmm");
    let budget = wd.place();
    let (vw, v) = (wd.p.wsol_vault, vault(&wd.p.venue));
    wd.token_account_at(vw, WSOL_MINT, v, SOL);
    assert!(wd.dex_buy(budget, SOL / 10, COINS).unwrap_err().contains("ThinPool"));
    wd.token_account_at(vw, WSOL_MINT, v, 10 * SOL); // a 9 SOL transfer to the vault, as anyone can make
    wd.dex_buy(budget, SOL / 10, COINS).unwrap();
}

/// Coins parked in transit's coin account before a dex_sell (N-1 on the new path): fewer or more than the sale's
/// amount, the sale goes through, selling only its amount, and the parked coins end up in the owner's hold, outside
/// the position. (Before the fix, more than the sale's amount failed it with Math: OS-5.)
#[test]
fn os5_coins_parked_in_transit_never_fail_a_dex_sale() {
    let mut wd = World::new("raydium_amm");
    let budget = wd.place();
    wd.dex_buy(budget, SOL / 10, COINS).unwrap();
    let t = transit_of(&key(&wd.user));
    // Fewer than the sale.
    wd.token_account_at(wd.transit_coin(), wd.p.coin, t, 1_000);
    let ixs = wd.dex_sell_ixs(COINS / 4, SOL / 20, 1);
    wd.send_exec(&ixs).unwrap();
    assert_eq!(wd.position().unwrap().amount, COINS - COINS / 4);
    // More than the sale.
    let held = wd.balance(wd.hold_coin);
    wd.token_account_at(wd.transit_coin(), wd.p.coin, t, COINS);
    let ixs = wd.dex_sell_ixs(COINS / 4, SOL / 20, 1);
    wd.send_exec(&ixs).unwrap();
    assert_eq!(wd.position().unwrap().amount, COINS - COINS / 2, "only the sale's amount sold");
    assert_eq!(wd.balance(wd.hold_coin), held - COINS / 4 + COINS, "the parked coins went to the hold");
}

/// A used signature's record (OS-2's fix) closes only after its deadline, by anyone, its rent back to the executor who
/// paid it, never to anyone else. By then the signature is dead (verify_check: now <= deadline), so closing the record
/// never makes it usable again.
#[test]
fn os2_a_used_signatures_record_closes_after_its_deadline() {
    let mut wd = World::new("raydium_amm");
    let budget = wd.place();
    wd.open_transit();
    let ixs = wd.dex_buy_ixs(budget, SOL / 10, COINS, wd.data(0, 99 * SOL / 1000, COINS), wd.buy_accounts());
    let data = &ixs[1].data;
    let check: [u8; 32] = data[data.len() - 32..].try_into().unwrap();
    let used = used_at(&check);
    let exec = wd.exec.insecure_clone();
    wd.send(&ixs, &[&exec]).unwrap();
    let rent = wd.lamports(used);
    assert!(rent > 0, "the record exists");
    let record = rektbull_orders::CheckUsed::try_deserialize(&mut wd.svm.get_account(&a(&used)).unwrap().data.as_slice()).unwrap();
    assert_eq!((record.payer, record.deadline), (key(&exec), wd.now() + 300));
    let stranger = Keypair::new();
    wd.svm.airdrop(&stranger.pubkey(), SOL).unwrap();
    let close = |payer: Pubkey| ix(rektbull_orders::ID, rektbull_orders::accounts::CloseCheck { used, payer }.to_account_metas(None), rektbull_orders::instruction::CloseCheck {}.data());
    // Before its deadline: refused.
    let res = wd.send(&[close(key(&exec))], &[&stranger]);
    assert!(res.as_ref().is_err_and(|e| e.contains("CheckLive")), "{res:?}");
    // After it: the rent goes only to the executor who paid it.
    let mut clock = wd.svm.get_sysvar::<solana_clock::Clock>();
    clock.unix_timestamp = record.deadline + 1;
    wd.svm.set_sysvar(&clock);
    let res = wd.send(&[close(key(&stranger))], &[&stranger]);
    assert!(res.as_ref().is_err_and(|e| e.contains("BadFill")), "{res:?}");
    let before = wd.lamports(key(&exec));
    wd.send(&[close(key(&exec))], &[&stranger]).unwrap();
    assert_eq!(wd.lamports(key(&exec)), before + rent);
    assert_eq!(wd.lamports(used), 0, "closed");
}
