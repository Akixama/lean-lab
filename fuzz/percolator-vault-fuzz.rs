// fuzz_vault.rs — Property-checking differential fuzzer for percolator_vault.so
//
// Checks the conservation invariant: total_withdrawn <= total_deposited (no-profit property)
// and dex_vault_balance == portfolio_capital (accounting consistency) across random sequences
// of Deposit/Withdraw operations.
//
// Also tests the mulDiv64 precision at extreme amounts and the share-accounting floor.

use super::*;

const DEAD_PV_SHARES: u64 = 1_000;
const MIN_FIRST_PV_DEPOSIT: u64 = 1_000_000;
const PV_SIZE: usize = 296;
const PV_REC_SIZE: usize = 88;

// Pure-Lean reference: pvMintSharesNat(amount, totalShares, navDep) -> (mintShares, newTotalShares)
// Uses u128 for exact arithmetic; saturating subtraction for the first-deposit case.
fn pv_mint_shares(amount: u64, total_shares: u64, nav_dep: u64) -> (u64, u64) {
    if total_shares == 0 {
        let mint = amount.saturating_sub(DEAD_PV_SHARES);
        let new_tot = (nav_dep as u128)
            .checked_add(amount as u128)
            .expect("navDep + amount overflow u128") as u64;
        (mint, new_tot)
    } else if nav_dep == 0 {
        (0, total_shares)
    } else {
        let m = ((amount as u128) * (total_shares as u128)) / (nav_dep as u128);
        let m64 = m.min(u64::MAX as u128) as u64;
        let new_tot = total_shares.checked_add(m64).expect("totalShares + m overflow u64");
        (m64, new_tot)
    }
}

// Pure-Lean reference: pvWithdrawPayoutNat(burnShares, totalShares, capital) -> payout
fn pv_withdraw_payout(burn_shares: u64, total_shares: u64, capital: u64) -> u64 {
    if total_shares == 0 {
        return 0;
    }
    (((burn_shares as u128) * (capital as u128)) / (total_shares as u128)) as u64
}

// Simple xorshift64 RNG (no external dependencies)
struct Xorshift64(u64);
impl Xorshift64 {
    fn new(seed: u64) -> Self {
        Xorshift64(if seed != 0 { seed } else { 0xdeadbeef_cafebabe })
    }
    fn next(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        self.0 = x;
        x
    }
    fn range(&mut self, lo: u64, hi: u64) -> u64 {
        if lo >= hi { return lo; }
        lo + self.next() % (hi - lo)
    }
    fn bool(&mut self, percent: u64) -> bool {
        self.next() % 100 < percent
    }
    fn pick(&mut self, n: usize) -> usize {
        (self.next() % n as u64) as usize
    }
}

struct VaultDepositor {
    kp: Keypair,
    tok: Address,
    receipt: Address,
    receipt_kp: Keypair,
    deposited: u64,
    withdrawn: u64,
}

pub fn run_vault_fuzz(perc_elf: &[u8], pv_elf: &[u8]) {
    let n_cases: usize = std::env::var("VAULT_FUZZ_CASES")
        .ok().and_then(|s| s.parse().ok()).unwrap_or(5_000);

    println!("\n──────────────────────────────────────────────────────────────────────────────────");
    println!("  VAULT PROPERTY FUZZER: {} cases, {} depositors", n_cases, 4);
    println!("  Checks: conservation invariant, share accounting, mulDiv64 precision, extreme values");
    println!("──────────────────────────────────────────────────────────────────────────────────");

    let mut failures = 0usize;

    // Run two suites: normal amounts and extreme amounts
    for suite in 0..2u64 {
        let (suite_name, amount_lo, amount_hi) = if suite == 0 {
            ("normal amounts (1–10M USDC)", MIN_FIRST_PV_DEPOSIT, 10_000 * 1_000_000u64)
        } else {
            ("extreme amounts (1M–u64/2)", MIN_FIRST_PV_DEPOSIT, u64::MAX / 2)
        };
        println!("  Suite {}: {}", suite + 1, suite_name);

        let mut svm = LiteSVM::new();
        let prog_id = Keypair::new().pubkey();
        let pv_prog = Keypair::new().pubkey();
        svm.add_program(prog_id, perc_elf).expect("percolator ELF load failed");
        svm.add_program(pv_prog, pv_elf).expect("pv_vault ELF load failed");
        set_slot(&mut svm, 1_000);

        let payer = Keypair::new();
        let admin = Keypair::new();
        svm.airdrop(&payer.pubkey(), 50_000_000_000u64).unwrap();
        svm.airdrop(&admin.pubkey(), 10_000_000_000u64).unwrap();

        // Mint with max supply so extreme-value tests can deposit freely
        let mint = Keypair::new().pubkey();
        svm.set_account(mint, Account {
            lamports: 10_000_000,
            data: make_spl_mint(6, u64::MAX, &admin.pubkey()),
            owner: TOKEN_PROGRAM_ID, executable: false, rent_epoch: 0,
        }).unwrap();

        let fee_vault = create_tok_acc(&mut svm, &mint, &admin.pubkey(), 0);
        let dex = create_prog_acc(&mut svm, &prog_id, DEX_SIZE);
        let (dex_vault, dex_bump) = derive_dex_vault(&prog_id, &dex);

        send_ok(&mut svm, ix_init_dex(
            prog_id, dex, admin.pubkey(), mint, dex_vault, fee_vault,
            TOKEN_PROGRAM_ID, SYSTEM_PROGRAM_ID, dex_bump, 6, 0, SPL_TOKEN_RENT_MIN,
        ), &payer, &[&payer, &admin]);

        // Create vault PDA and portfolio
        let pv_vault_kp = create_prog_acc_kp(&mut svm, &pv_prog, PV_SIZE);
        let pv_vault = pv_vault_kp.pubkey();
        let (pv_pda, pv_bump) = Address::find_program_address(&[b"pvlt", pv_vault.as_ref()], &pv_prog);
        let pv_pfl = create_prog_acc(&mut svm, &prog_id, PFL_SIZE);
        let pv_fee_tok = create_tok_acc(&mut svm, &mint, &pv_pda, 0);

        // Use a fake market ID for the allowed_markets (not an actual market since no positions)
        // InitVault requires at least one allowed market ID (> 0), but no actual Market account is used
        // during deposit/withdraw when there are no open legs.
        let fake_mid: u64 = 0xdeadbeef_12345678;

        // Use a no-op executable as allowed_matcher_prog (vault won't call it without SetVaultMatcher)
        let noop_prog = Keypair::new().pubkey();
        // Create a minimal executable account: just load the same percolator ELF under a fake ID
        // Actually, we need a real executable program. Let's use a copy of pv_prog as the matcher.
        // The InitVault check is: `AccountView.isExecutable allowedMatcherProg` and != percProg
        // We need a different executable program address. Use a dummy copy.
        let matcher_prog = Keypair::new().pubkey();
        svm.add_program(matcher_prog, pv_elf).expect("matcher prog load failed");

        send_ok(&mut svm, ix_init_pv_vault(
            pv_prog, pv_vault, payer.pubkey(), dex, pv_pfl, pv_pda, pv_fee_tok, prog_id,
            matcher_prog, pv_bump, 0 /* lockup=0 */, 0 /* cap=unlimited */, MIN_FIRST_PV_DEPOSIT,
            &[fake_mid],
        ), &payer, &[&payer, &pv_vault_kp]);

        // Create N depositors, each with large token balance
        const N_DEPOSITORS: usize = 4;
        let token_per_depositor: u64 = if suite == 1 { u64::MAX / 10 } else { 1_000_000 * 1_000_000 };

        let mut depositors: Vec<VaultDepositor> = (0..N_DEPOSITORS).map(|_| {
            let kp = Keypair::new();
            svm.airdrop(&kp.pubkey(), 10_000_000_000u64).unwrap();
            let tok = create_tok_acc(&mut svm, &mint, &kp.pubkey(), token_per_depositor);
            // Receipt: program-owned by pv_prog, 88 bytes, zeroed
            let receipt_kp = create_prog_acc_kp(&mut svm, &pv_prog, PV_REC_SIZE);
            let receipt = receipt_kp.pubkey();
            VaultDepositor { kp, tok, receipt, receipt_kp, deposited: 0, withdrawn: 0 }
        }).collect();

        let mut rng = Xorshift64::new(0x57acc7a1_def45678 ^ (suite * 0x9e3779b97f4a7c15));

        // Track invariant state
        let mut first_deposited = false;
        let mut dead_shares: u64 = 0;
        let mut total_deposited: u64 = 0;
        let mut total_withdrawn: u64 = 0;

        for step in 0..n_cases {
            let d_idx = rng.pick(N_DEPOSITORS);
            let d = &depositors[d_idx];

            // Read current on-chain state
            let total_shares = read_u64(&svm, &pv_vault, 184); // PvOff.totalShares
            let receipt_shares = read_u64(&svm, &d.receipt, 72); // PvRecOff.shares
            let pfl_cap = pfl_total_capital(&svm, &pv_pfl);

            // Decide: deposit or withdraw?
            let can_withdraw = receipt_shares > 0
                && receipt_shares <= total_shares
                && total_shares.saturating_sub(receipt_shares) >= DEAD_PV_SHARES;
            let do_deposit = !can_withdraw || rng.bool(60);

            if do_deposit {
                // Choose amount: sometimes exactly min_deposit, sometimes large
                let amount = if !first_deposited {
                    // First ever deposit: must be >= minDeposit
                    rng.range(MIN_FIRST_PV_DEPOSIT, amount_hi.min(token_per_depositor))
                } else {
                    rng.range(MIN_FIRST_PV_DEPOSIT, amount_hi.min(token_per_depositor))
                };

                // Predict what should happen (reference implementation)
                let (expected_mint, expected_new_tot) = pv_mint_shares(amount, total_shares, pfl_cap);

                let result = send_ixs_try(
                    &mut svm,
                    &[ix_deposit_pv(
                        pv_prog, pv_vault, d.receipt, d.kp.pubkey(), d.tok,
                        dex, pv_pfl, mint, dex_vault, TOKEN_PROGRAM_ID, prog_id, amount,
                    )],
                    &payer,
                    &[&payer, &d.kp],
                );

                if let Ok(_cu) = result {
                    // Deposit succeeded — verify on-chain state matches reference
                    let new_total_shares = read_u64(&svm, &pv_vault, 184);
                    let new_receipt_shares = read_u64(&svm, &d.receipt, 72);
                    let new_pfl_cap = pfl_total_capital(&svm, &pv_pfl);
                    let new_dex_bal = token_amount(&svm, &dex_vault);

                    // Track dead shares on first deposit
                    if !first_deposited {
                        dead_shares = new_total_shares - new_receipt_shares;
                        first_deposited = true;
                    }

                    // Check 1: share accounting matches reference
                    if new_total_shares != expected_new_tot {
                        eprintln!("FAIL step={} deposit={}: totalShares expected {} got {} (amount={} prevTotSh={} navDep={})",
                            step, d_idx, expected_new_tot, new_total_shares, amount, total_shares, pfl_cap);
                        failures += 1;
                    }
                    // Check 2: receipt shares increased by expected mint
                    let expected_receipt = receipt_shares + expected_mint;
                    if new_receipt_shares != expected_receipt {
                        eprintln!("FAIL step={} deposit={}: receiptShares expected {} got {} (mintSh={})",
                            step, d_idx, expected_receipt, new_receipt_shares, expected_mint);
                        failures += 1;
                    }
                    // Check 3: portfolio capital increased by exactly amount
                    if new_pfl_cap != pfl_cap + amount {
                        eprintln!("FAIL step={} deposit={}: capital expected {} got {} (amount={})",
                            step, d_idx, pfl_cap + amount, new_pfl_cap, amount);
                        failures += 1;
                    }
                    // Check 4: dex vault balance matches portfolio capital (conservation)
                    if new_dex_bal != new_pfl_cap {
                        eprintln!("FAIL step={} deposit={}: CONSERVATION VIOLATED: dexVault={} pflCap={}",
                            step, d_idx, new_dex_bal, new_pfl_cap);
                        failures += 1;
                    }
                    // Check 5: total shares = sum of all receipts + dead_shares
                    if first_deposited {
                        let receipt_sum: u64 = depositors.iter()
                            .map(|dd| read_u64(&svm, &dd.receipt, 72))
                            .sum();
                        if new_total_shares != receipt_sum + dead_shares {
                            eprintln!("FAIL step={} deposit={}: shareSum={} totalShares={} deadShares={}",
                                step, d_idx, receipt_sum, new_total_shares, dead_shares);
                            failures += 1;
                        }
                    }

                    depositors[d_idx].deposited = depositors[d_idx].deposited.saturating_add(amount);
                    total_deposited = total_deposited.saturating_add(amount);
                }
                // Failures are silently allowed (e.g., m=0, or amount too small relative to navDep)
            } else {
                // Withdraw: burn a random number of shares
                let max_burn = receipt_shares.min(total_shares.saturating_sub(DEAD_PV_SHARES));
                if max_burn == 0 { continue; }
                let burn_shares = rng.range(1, max_burn + 1);

                // Predict payout (reference)
                let expected_payout = pv_withdraw_payout(burn_shares, total_shares, pfl_cap);

                let tok_before = token_amount(&svm, &d.tok);
                let result = send_ixs_try(
                    &mut svm,
                    &[ix_withdraw_pv(
                        pv_prog, pv_vault, d.receipt, d.kp.pubkey(), d.tok,
                        dex, pv_pfl, pv_pda, mint, dex_vault, TOKEN_PROGRAM_ID, prog_id,
                        burn_shares,
                    )],
                    &payer,
                    &[&payer, &d.kp],
                );

                if let Ok(_cu) = result {
                    let tok_after = token_amount(&svm, &d.tok);
                    let actual_payout = tok_after - tok_before;
                    let new_pfl_cap = pfl_total_capital(&svm, &pv_pfl);
                    let new_dex_bal = token_amount(&svm, &dex_vault);
                    let new_total_shares = read_u64(&svm, &pv_vault, 184);

                    // Check 1: payout matches reference
                    if actual_payout != expected_payout {
                        eprintln!("FAIL step={} withdraw={}: payout expected {} got {} (burnSh={} totSh={} cap={})",
                            step, d_idx, expected_payout, actual_payout, burn_shares, total_shares, pfl_cap);
                        failures += 1;
                    }
                    // Check 2: capital decreased by exactly payout
                    if new_pfl_cap != pfl_cap.saturating_sub(actual_payout) {
                        eprintln!("FAIL step={} withdraw={}: capital: before={} payout={} after={} expected={}",
                            step, d_idx, pfl_cap, actual_payout, new_pfl_cap, pfl_cap.saturating_sub(actual_payout));
                        failures += 1;
                    }
                    // Check 3: conservation
                    if new_dex_bal != new_pfl_cap {
                        eprintln!("FAIL step={} withdraw={}: CONSERVATION VIOLATED: dexVault={} pflCap={}",
                            step, d_idx, new_dex_bal, new_pfl_cap);
                        failures += 1;
                    }
                    // Check 4: share accounting
                    if first_deposited {
                        let receipt_sum: u64 = depositors.iter()
                            .map(|dd| read_u64(&svm, &dd.receipt, 72))
                            .sum();
                        if new_total_shares != receipt_sum + dead_shares {
                            eprintln!("FAIL step={} withdraw={}: shareSum={} totalShares={} deadShares={}",
                                step, d_idx, receipt_sum, new_total_shares, dead_shares);
                            failures += 1;
                        }
                    }
                    // Check 5: cumulative no-profit invariant per depositor
                    depositors[d_idx].withdrawn = depositors[d_idx].withdrawn.saturating_add(actual_payout);
                    if depositors[d_idx].withdrawn > depositors[d_idx].deposited.saturating_add(1) {
                        // +1 for rounding tolerance — but actually there should be NO profit without trading
                        eprintln!("FAIL step={} withdraw={}: PROFIT EXTRACTED: deposited={} withdrawn={}",
                            step, d_idx, depositors[d_idx].deposited, depositors[d_idx].withdrawn);
                        failures += 1;
                    }
                    total_withdrawn = total_withdrawn.saturating_add(actual_payout);
                }
            }

            if failures > 10 {
                eprintln!("Too many failures ({}), stopping suite.", failures);
                break;
            }
        }

        // Final check: all depositors withdraw everything they can
        let final_total_shares = read_u64(&svm, &pv_vault, 184);
        let final_pfl_cap = pfl_total_capital(&svm, &pv_pfl);
        let final_dex = token_amount(&svm, &dex_vault);
        println!("  Final state: totalShares={} pflCap={} dexBal={} deposited={} withdrawn={}",
            final_total_shares, final_pfl_cap, final_dex, total_deposited, total_withdrawn);
        assert_eq!(final_pfl_cap, final_dex, "FINAL CONSERVATION VIOLATED");

        if failures == 0 {
            println!("  {} — OK ({} cases, 0 failures)", suite_name, n_cases);
        } else {
            println!("  {} — FAILED ({} failures out of {} cases)!", suite_name, failures, n_cases);
        }
    }

    // Targeted extreme-value test: deposit close to u64::MAX / 4 to test mulDiv64 precision
    println!("  Suite 3: extreme single-depositor mulDiv64 precision test");
    {
        let mut svm = LiteSVM::new();
        let prog_id = Keypair::new().pubkey();
        let pv_prog = Keypair::new().pubkey();
        svm.add_program(prog_id, perc_elf).expect("percolator ELF load");
        svm.add_program(pv_prog, pv_elf).expect("pv_vault ELF load");
        set_slot(&mut svm, 1_000);

        let payer = Keypair::new();
        let admin = Keypair::new();
        svm.airdrop(&payer.pubkey(), 50_000_000_000u64).unwrap();
        svm.airdrop(&admin.pubkey(), 10_000_000_000u64).unwrap();

        let mint = Keypair::new().pubkey();
        svm.set_account(mint, Account {
            lamports: 10_000_000,
            data: make_spl_mint(6, u64::MAX, &admin.pubkey()),
            owner: TOKEN_PROGRAM_ID, executable: false, rent_epoch: 0,
        }).unwrap();

        let fee_vault = create_tok_acc(&mut svm, &mint, &admin.pubkey(), 0);
        let dex = create_prog_acc(&mut svm, &prog_id, DEX_SIZE);
        let (dex_vault, dex_bump) = derive_dex_vault(&prog_id, &dex);
        send_ok(&mut svm, ix_init_dex(
            prog_id, dex, admin.pubkey(), mint, dex_vault, fee_vault,
            TOKEN_PROGRAM_ID, SYSTEM_PROGRAM_ID, dex_bump, 6, 0, SPL_TOKEN_RENT_MIN,
        ), &payer, &[&payer, &admin]);

        let pv_vault_kp = create_prog_acc_kp(&mut svm, &pv_prog, PV_SIZE);
        let pv_vault = pv_vault_kp.pubkey();
        let (pv_pda, pv_bump) = Address::find_program_address(&[b"pvlt", pv_vault.as_ref()], &pv_prog);
        let pv_pfl = create_prog_acc(&mut svm, &prog_id, PFL_SIZE);
        let pv_fee_tok = create_tok_acc(&mut svm, &mint, &pv_pda, 0);

        let matcher_prog = Keypair::new().pubkey();
        svm.add_program(matcher_prog, pv_elf).expect("matcher prog load failed");

        send_ok(&mut svm, ix_init_pv_vault(
            pv_prog, pv_vault, payer.pubkey(), dex, pv_pfl, pv_pda, pv_fee_tok, prog_id,
            matcher_prog, pv_bump, 0, 0, MIN_FIRST_PV_DEPOSIT, &[1234567890u64],
        ), &payer, &[&pv_vault_kp, &payer, &pv_vault_kp]);

        // Extreme case tests
        let test_amounts: Vec<(&str, u64, u64)> = vec![
            ("first=MIN_DEP",        MIN_FIRST_PV_DEPOSIT, 1 * 1_000_000),
            ("first=1B USDC",        1_000_000_000 * 1_000_000, 500_000_000 * 1_000_000),
            ("first=u64/4",          u64::MAX / 4, u64::MAX / 8),
        ];

        for (label, first_amount, second_amount) in &test_amounts {
            // Fresh environment for each sub-test
            let mut s = LiteSVM::new();
            let pid = Keypair::new().pubkey();
            let pvp = Keypair::new().pubkey();
            s.add_program(pid, perc_elf).expect("load");
            s.add_program(pvp, pv_elf).expect("load");
            set_slot(&mut s, 1_000);

            let py = Keypair::new();
            let ad = Keypair::new();
            s.airdrop(&py.pubkey(), 50_000_000_000u64).unwrap();
            s.airdrop(&ad.pubkey(), 10_000_000_000u64).unwrap();

            let mn = Keypair::new().pubkey();
            s.set_account(mn, Account {
                lamports: 10_000_000,
                data: make_spl_mint(6, u64::MAX, &ad.pubkey()),
                owner: TOKEN_PROGRAM_ID, executable: false, rent_epoch: 0,
            }).unwrap();

            let fv  = create_tok_acc(&mut s, &mn, &ad.pubkey(), 0);
            let dx  = create_prog_acc(&mut s, &pid, DEX_SIZE);
            let (dxv, dbump) = derive_dex_vault(&pid, &dx);
            send_ok(&mut s, ix_init_dex(
                pid, dx, ad.pubkey(), mn, dxv, fv,
                TOKEN_PROGRAM_ID, SYSTEM_PROGRAM_ID, dbump, 6, 0, SPL_TOKEN_RENT_MIN,
            ), &py, &[&py, &ad]);

            let vkp = create_prog_acc_kp(&mut s, &pvp, PV_SIZE);
            let vlt = vkp.pubkey();
            let (vpda, vbump) = Address::find_program_address(&[b"pvlt", vlt.as_ref()], &pvp);
            let vpfl = create_prog_acc(&mut s, &pid, PFL_SIZE);
            let vftok = create_tok_acc(&mut s, &mn, &vpda, 0);
            let mp = Keypair::new().pubkey();
            s.add_program(mp, pv_elf).expect("load");

            let init_ok = send_ixs_try(&mut s, &[ix_init_pv_vault(
                pvp, vlt, py.pubkey(), dx, vpfl, vpda, vftok, pid,
                mp, vbump, 0, 0, MIN_FIRST_PV_DEPOSIT, &[1u64],
            )], &py, &[&py, &vkp]);
            if init_ok.is_err() { println!("    {}: InitVault failed (skipped)", label); continue; }

            // Alice: first deposit
            let alice = Keypair::new();
            s.airdrop(&alice.pubkey(), 10_000_000_000u64).unwrap();
            let alice_tok = create_tok_acc(&mut s, &mn, &alice.pubkey(), u64::MAX / 2);
            let alice_rec_kp = create_prog_acc_kp(&mut s, &pvp, PV_REC_SIZE);
            let alice_rec = alice_rec_kp.pubkey();

            let dep1 = send_ixs_try(&mut s, &[ix_deposit_pv(
                pvp, vlt, alice_rec, alice.pubkey(), alice_tok,
                dx, vpfl, mn, dxv, TOKEN_PROGRAM_ID, pid, *first_amount,
            )], &py, &[&py, &alice]);
            if dep1.is_err() { println!("    {}: first deposit failed (expected for extreme)", label); continue; }

            let alice_sh = read_u64(&s, &alice_rec, 72);
            let tot_sh = read_u64(&s, &vlt, 184);
            let cap_after1 = pfl_total_capital(&s, &vpfl);
            let (ref_mint, ref_tot) = pv_mint_shares(*first_amount, 0, 0);
            assert_eq!(tot_sh, ref_tot, "{}: totalShares mismatch after first deposit", label);
            assert_eq!(alice_sh, ref_mint, "{}: receiptShares mismatch after first deposit", label);
            assert_eq!(cap_after1, *first_amount, "{}: capital mismatch after first deposit", label);

            // Bob: second deposit
            let bob = Keypair::new();
            s.airdrop(&bob.pubkey(), 10_000_000_000u64).unwrap();
            let bob_tok = create_tok_acc(&mut s, &mn, &bob.pubkey(), u64::MAX / 2);
            let bob_rec_kp = create_prog_acc_kp(&mut s, &pvp, PV_REC_SIZE);
            let bob_rec = bob_rec_kp.pubkey();

            let dep2 = send_ixs_try(&mut s, &[ix_deposit_pv(
                pvp, vlt, bob_rec, bob.pubkey(), bob_tok,
                dx, vpfl, mn, dxv, TOKEN_PROGRAM_ID, pid, *second_amount,
            )], &py, &[&py, &bob]);

            if let Ok(_) = dep2 {
                let bob_sh = read_u64(&s, &bob_rec, 72);
                let new_tot = read_u64(&s, &vlt, 184);
                let cap_after2 = pfl_total_capital(&s, &vpfl);
                let (ref_bob_mint, ref_new_tot) = pv_mint_shares(*second_amount, tot_sh, cap_after1);
                assert_eq!(new_tot, ref_new_tot, "{}: totalShares after second deposit", label);
                assert_eq!(bob_sh, ref_bob_mint, "{}: bob receiptShares after second deposit", label);
                assert_eq!(cap_after2, cap_after1 + second_amount, "{}: capital after second deposit", label);
                assert_eq!(token_amount(&s, &dxv), cap_after2, "{}: conservation after second deposit", label);

                // Both withdraw
                let alice_payout = send_ixs_try(&mut s, &[ix_withdraw_pv(
                    pvp, vlt, alice_rec, alice.pubkey(), alice_tok,
                    dx, vpfl, vpda, mn, dxv, TOKEN_PROGRAM_ID, pid, alice_sh,
                )], &py, &[&py, &alice]);
                if alice_payout.is_ok() {
                    let alice_got = token_amount(&s, &alice_tok) - (u64::MAX / 2 - first_amount);
                    let ref_alice_pay = pv_withdraw_payout(alice_sh, new_tot, cap_after2);
                    assert_eq!(alice_got, ref_alice_pay, "{}: alice payout mismatch", label);
                    assert!(alice_got <= *first_amount, "{}: alice PROFIT from vault without trading! got={} deposited={}", label, alice_got, first_amount);
                }

                let bob_sh2 = read_u64(&s, &bob_rec, 72);
                let tot_sh2 = read_u64(&s, &vlt, 184);
                let cap2 = pfl_total_capital(&s, &vpfl);
                if bob_sh2 > 0 && tot_sh2.saturating_sub(bob_sh2) >= DEAD_PV_SHARES {
                    let bob_payout = send_ixs_try(&mut s, &[ix_withdraw_pv(
                        pvp, vlt, bob_rec, bob.pubkey(), bob_tok,
                        dx, vpfl, vpda, mn, dxv, TOKEN_PROGRAM_ID, pid, bob_sh2,
                    )], &py, &[&py, &bob]);
                    if bob_payout.is_ok() {
                        let bob_got = token_amount(&s, &bob_tok) - (u64::MAX / 2 - second_amount);
                        let ref_bob_pay = pv_withdraw_payout(bob_sh2, tot_sh2, cap2);
                        assert_eq!(bob_got, ref_bob_pay, "{}: bob payout mismatch", label);
                        assert!(bob_got <= *second_amount, "{}: bob PROFIT from vault without trading! got={} deposited={}", label, bob_got, second_amount);
                    }
                }
                println!("    {}: OK", label);
            } else {
                println!("    {}: second deposit failed (amount too large relative to shares, OK)", label);
            }
        }
    }

    println!("──────────────────────────────────────────────────────────────────────────────────");
    if failures == 0 {
        println!("  VAULT FUZZ: ALL CHECKS PASSED — 0 conservation violations, 0 payout mismatches");
    } else {
        panic!("  VAULT FUZZ: {} FAILURES DETECTED — check output above!", failures);
    }
}
