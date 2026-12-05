//! Lean Lab Watchtower: runtime conformance runner for lean-svm-jit.
//!
//! Watchtower copies this file into a lean-svm-jit checkout as an integration test, builds it
//! against that exact commit, and runs a fixed, seeded corpus on the reference runtime (litesvm,
//! i.e. Agave) and on the target in eager and lazy mode. Every case compares outcome, decoded
//! error, every byte of every account, program logs and exact compute units, and the results are
//! written as JSON to `WATCHTOWER_OUT`.
//!
//! Environment:
//!   WATCHTOWER_OUT       output JSON path (required)
//!   WATCHTOWER_SCALE     multiplier for the number of cases per suite (default 1)
//!   WATCHTOWER_SUITES    comma-separated subset of suites
//!   WATCHTOWER_PROGRAMS  ';'-separated .so paths for the `programs` suite
//!   WATCHTOWER_MAINNET   a snapshot directory from watchtower/mainnet-programs.mjs for the `mainnet` suite
//!   WATCHTOWER_ESCROW    path to Lean Escrow's compiled .so for the `escrow` suite
//!   WATCHTOWER_REPLAY    a single-case fixture directory (cases.txt + programs/)
//!   WATCHTOWER_FEATURES  comma-separated feature ids to turn on in the reference (mainnet's, newer than LiteSVM)

use std::collections::BTreeMap;
use std::fmt::Write as _;

use lean_svm_jit::builtins::{ATA_PROGRAM_ID, SPL_TOKEN_2022_PROGRAM_ID, SPL_TOKEN_PROGRAM_ID};
use lean_svm_jit::crypto::{find_program_address, murmur3_32, Sha256};
use lean_svm_jit::{JitMode, LiteSVM as TargetSvm};
use litesvm::LiteSVM as ReferenceSvm;
use solana_account::Account;
use solana_address::Address;
use solana_clock::Clock;
use solana_instruction::{account_meta::AccountMeta, Instruction};
use solana_keypair::Keypair;
use solana_message::{Message, VersionedMessage};
use solana_signer::Signer;
use solana_transaction::versioned::VersionedTransaction;

// ---------------------------------------------------------------------------------------------
// Deterministic randomness

struct Rng(u64);
impl Rng {
    fn new(seed: u64) -> Self { Rng(seed | 1) }
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }
    fn below(&mut self, n: u64) -> u64 { if n == 0 { 0 } else { self.next() % n } }
    fn chance(&mut self, percent: u64) -> bool { self.below(100) < percent }
    fn pick<T: Copy>(&mut self, xs: &[T]) -> T { xs[self.below(xs.len() as u64) as usize] }
    fn bytes(&mut self, n: usize) -> Vec<u8> { (0..n).map(|_| self.next() as u8).collect() }
    fn keypair(&mut self) -> Keypair {
        let mut secret = [0u8; 32];
        for b in secret.iter_mut() { *b = self.next() as u8; }
        Keypair::new_from_array(secret)
    }
}

fn hex(b: &[u8]) -> String { b.iter().map(|x| format!("{x:02x}")).collect() }

fn json_str(s: &str) -> String {
    let mut o = String::with_capacity(s.len() + 2);
    o.push('"');
    for c in s.chars() {
        match c {
            '"' => o.push_str("\\\""),
            '\\' => o.push_str("\\\\"),
            '\n' => o.push_str("\\n"),
            '\r' => o.push_str("\\r"),
            '\t' => o.push_str("\\t"),
            c if (c as u32) < 0x20 => { let _ = write!(o, "\\u{:04x}", c as u32); }
            c => o.push(c),
        }
    }
    o.push('"');
    o
}

// ---------------------------------------------------------------------------------------------
// A case, and what a runtime did with it

struct Case {
    /// Programs to deploy before the transaction (address, ELF).
    programs: Vec<(Address, Vec<u8>)>,
    /// Accounts to install; `None` means the address must not exist.
    accounts: Vec<(String, Address, Option<Account>)>,
    instruction: Instruction,
    /// Keypairs that sign (in addition to the fee payer).
    signers: Vec<Keypair>,
    /// Human-readable description for reproducers.
    describe: String,
}

#[derive(Clone, PartialEq, Debug)]
struct Snapshot {
    outcome: String,
    raw_error: String,
    compute_units: u64,
    logs: Vec<String>,
    accounts: Vec<(String, Option<(u64, String, String)>)>,
}

const CLOCK: Clock = Clock { slot: 123_456, epoch_start_timestamp: 1_700_000_000, epoch: 55, leader_schedule_epoch: 56, unix_timestamp: 1_700_050_000 };
fn case_clock() -> Clock {
    let mut c = CLOCK;
    if let Ok(slot) = std::env::var("WATCHTOWER_SLOT") { c.slot = slot.parse().expect("WATCHTOWER_SLOT must be an integer"); }
    c
}

/// Agave reports transaction errors as `InstructionError(index, error)`; compare the error itself.
fn normalize_reference(e: &str) -> String {
    if let Some(rest) = e.strip_prefix("InstructionError(") {
        if let Some(comma) = rest.find(", ") {
            if let Some(inner) = rest[comma + 2..].strip_suffix(')') { return inner.to_string(); }
        }
    }
    e.to_string()
}

const BUILTIN_ERRORS: [&str; 27] = ["", "Custom(0)", "InvalidArgument", "InvalidInstructionData", "InvalidAccountData",
    "AccountDataTooSmall", "InsufficientFunds", "IncorrectProgramId", "MissingRequiredSignature", "AccountAlreadyInitialized",
    "UninitializedAccount", "NotEnoughAccountKeys", "AccountBorrowFailed", "MaxSeedLengthExceeded", "InvalidSeeds", "BorshIoError",
    "AccountNotRentExempt", "UnsupportedSysvar", "IllegalOwner", "MaxAccountsDataAllocationsExceeded", "InvalidRealloc",
    "MaxInstructionTraceLengthExceeded", "BuiltinProgramsMustConsumeComputeUnits", "InvalidAccountOwner", "ArithmeticOverflow",
    "Immutable", "IncorrectAuthority"];

/// The target has its own error enum. Map it onto Agave's vocabulary: decoded builtin codes keep
/// their name; VM faults (access violations, division by zero, compute exhaustion, aborts) are what
/// Agave reports as `ProgramFailedToComplete`. The raw string is kept in every report.
fn normalize_target(e: &str) -> String {
    let e = e.strip_prefix("Builtin(").and_then(|x| x.strip_suffix(')')).unwrap_or(e);
    // Runtime checks the target names as `RuntimeViolation("ReadonlyDataModified")` etc.
    let e = e.strip_prefix("RuntimeViolation(\"").and_then(|x| x.strip_suffix("\")")).unwrap_or(e);
    if let Some(n) = e.strip_prefix("Custom(").and_then(|x| x.strip_suffix(')')).and_then(|x| x.parse::<u64>().ok()) {
        let hi = (n >> 32) as usize;
        if hi != 0 && n & 0xffff_ffff == 0 && hi < BUILTIN_ERRORS.len() { return BUILTIN_ERRORS[hi].to_string(); }
    }
    let fault = ["AccessViolation", "DivByZeroOrOverflow", "OutOfCompute", "CallDepthExceeded", "InvalidCallTarget",
        "ExecutionOverrun", "SyscallAbort", "HardwareTrap"];
    if fault.iter().any(|f| e.starts_with(f)) { return "ProgramFailedToComplete".to_string(); }
    e.to_string()
}

/// Program-produced log lines only (invoke/consumed/success lines differ in wording between runtimes
/// and carry no program behavior).
fn program_logs(logs: &[String]) -> Vec<String> {
    logs.iter().filter(|l| l.starts_with("Program log:") || l.starts_with("Program data:") || l.starts_with("Program consumption:") || l.starts_with("Program return:")).cloned().collect()
}

macro_rules! execute {
    ($svm:expr, $case:expr, $normalize:expr) => {{
        let svm = &mut $svm;
        let payer = Keypair::new_from_array([7u8; 32]);
        svm.airdrop(&payer.pubkey(), 100_000_000_000).unwrap();
        svm.set_sysvar::<Clock>(&case_clock());
        let mut load_error = None;
        for (id, elf) in &$case.programs {
            if let Err(e) = svm.add_program(*id, elf) { load_error = Some(format!("{e:?}")); }
        }
        for (_, key, acc) in &$case.accounts {
            if let Some(a) = acc { svm.set_account(*key, a.clone()).unwrap(); }
        }
        let mut wire = vec![];
        let snapshot = if let Some(e) = load_error {
            Snapshot { outcome: "ProgramLoadRejected".into(), raw_error: e, compute_units: 0, logs: vec![], accounts: vec![] }
        } else {
            let msg = Message::new_with_blockhash(&[$case.instruction.clone()], Some(&payer.pubkey()), &svm.latest_blockhash());
            let mut signers: Vec<&Keypair> = vec![&payer];
            signers.extend($case.signers.iter());
            let tx = VersionedTransaction::try_new(VersionedMessage::Legacy(msg), &signers).unwrap();
            wire = wire_transaction(&tx);
            let (outcome, raw_error, compute_units, logs) = match svm.send_transaction(tx) {
                Ok(m) => ("ok".to_string(), String::new(), m.compute_units_consumed, program_logs(&m.logs)),
                Err(f) => { let raw = format!("{:?}", f.err); ($normalize(&raw), raw, f.meta.compute_units_consumed, program_logs(&f.meta.logs)) }
            };
            let accounts = $case.accounts.iter().map(|(name, key, _)| {
                (name.clone(), svm.get_account(key).filter(|a| a.lamports > 0).map(|a| (a.lamports, a.owner.to_string(), hex(&a.data))))
            }).collect();
            Snapshot { outcome, raw_error, compute_units, logs, accounts }
        };
        (snapshot, wire)
    }};
}

/// The reference result and the exact signed transaction it ran (Solana wire format).
fn run_reference(case: &Case) -> (Snapshot, Vec<u8>) {
    execute!(reference_svm(), case, normalize_reference)
}

/// LiteSVM with its mainnet feature set, plus any feature ids in WATCHTOWER_FEATURES (comma-separated):
/// for features mainnet turned on after the LiteSVM release.
fn reference_svm() -> ReferenceSvm {
    let extra = std::env::var("WATCHTOWER_FEATURES").unwrap_or_default();
    if extra.trim().is_empty() { return ReferenceSvm::new(); }
    let mut features = ReferenceSvm::mainnet_feature_set();
    for id in extra.split(',').map(str::trim).filter(|s| !s.is_empty()) {
        features.activate(&id.parse::<Address>().expect("WATCHTOWER_FEATURES: a base58 feature id"), 0);
    }
    // LiteSVM::new()'s steps, with the features set first: the program runtime is built from them.
    ReferenceSvm::default().with_feature_set(features).with_builtins().with_lamports(1_000_000_000_000_000_000)
        .with_sysvars().with_feature_accounts().with_default_programs().with_sigverify(true).with_blockhash_check(true)
}

fn run_target(case: &Case, mode: JitMode) -> Snapshot {
    if let Some((dir, lines)) = ISOLATE.lock().unwrap().clone() { return run_target_isolated(&dir, &lines, mode); }
    execute!(TargetSvm::new().with_jit_mode(mode), case, normalize_target).0
}

/// Mainnet cases run each target engine in a child process, so a crash (such as running out of memory)
/// is recorded as that engine's result instead of ending the run. Holds (snapshot dir, the case's lines).
static ISOLATE: std::sync::Mutex<Option<(String, String)>> = std::sync::Mutex::new(None);

fn snapshot_lines(s: &Snapshot) -> String {
    let mut o = String::new();
    let _ = writeln!(o, "{}\n{}\n{}\n{}", hex(s.outcome.as_bytes()), hex(s.raw_error.as_bytes()), s.compute_units, s.logs.len());
    for l in &s.logs { let _ = writeln!(o, "{}", hex(l.as_bytes())); }
    let _ = writeln!(o, "{}", s.accounts.len());
    for (name, a) in &s.accounts {
        match a { Some((l, owner, data)) => { let _ = writeln!(o, "{} {l} {owner} {}", hex(name.as_bytes()), if data.is_empty() { "-" } else { data }); }
                  None => { let _ = writeln!(o, "{} -", hex(name.as_bytes())); } }
    }
    o
}

fn parse_snapshot(text: &str) -> Option<Snapshot> {
    let mut it = text.lines();
    let s = |h: &str| String::from_utf8(unhex(if h.is_empty() { "-" } else { h })).ok();
    let outcome = s(it.next()?)?;
    let raw_error = s(it.next()?)?;
    let compute_units = it.next()?.parse().ok()?;
    let logs = (0..it.next()?.parse::<usize>().ok()?).map(|_| it.next().and_then(s)).collect::<Option<Vec<_>>>()?;
    let accounts = (0..it.next()?.parse::<usize>().ok()?).map(|_| {
        let f: Vec<&str> = it.next()?.split(' ').collect();
        Some((s(f[0])?, if f[1] == "-" { None } else { Some((f[1].parse().ok()?, f[2].to_string(), if f[3] == "-" { String::new() } else { f[3].to_string() })) }))
    }).collect::<Option<Vec<_>>>()?;
    Some(Snapshot { outcome, raw_error, compute_units, logs, accounts })
}

fn run_target_isolated(dir: &str, lines: &str, mode: JitMode) -> Snapshot {
    let tmp = std::env::temp_dir().join(format!("watchtower-{}-{}", std::process::id(), matches!(mode, JitMode::Eager)));
    let (case_file, out_file) = (tmp.with_extension("case"), tmp.with_extension("out"));
    std::fs::write(&case_file, lines).expect("write the case for the child");
    let _ = std::fs::remove_file(&out_file);
    let child = std::process::Command::new(std::env::current_exe().expect("current exe"))
        .args(["--exact", "watchtower", "--nocapture", "--test-threads", "1"])
        .env("WATCHTOWER_CHILD", format!("{dir}|{}|{}|{}", case_file.display(), if matches!(mode, JitMode::Eager) { "eager" } else { "lazy" }, out_file.display()))
        .stdout(std::process::Stdio::null()).stderr(std::process::Stdio::piped()).output();
    let snapshot = std::fs::read_to_string(&out_file).ok().and_then(|t| parse_snapshot(&t));
    let _ = (std::fs::remove_file(&case_file), std::fs::remove_file(&out_file));
    snapshot.unwrap_or_else(|| {
        let why = child.map(|o| { let e = String::from_utf8_lossy(&o.stderr).to_string(); format!("{}: {}", o.status, e.lines().filter(|l| !l.trim().is_empty()).last().unwrap_or("")) })
            .unwrap_or_else(|e| e.to_string());
        Snapshot { outcome: "RuntimeCrashed".into(), raw_error: why, compute_units: 0, logs: vec![], accounts: vec![] }
    })
}

/// In the child: run one engine on one case and write its snapshot.
fn child_main(spec: &str) {
    let f: Vec<&str> = spec.split('|').collect();
    let text = std::fs::read_to_string(f[1]).expect("read the case");
    let mode = if f[2] == "eager" { JitMode::Eager } else { JitMode::OnTheFly };
    mainnet_cases_in(&text, f[0], |case, _| {
        let s = execute!(TargetSvm::new().with_jit_mode(mode), case, normalize_target).0;
        std::fs::write(f[3], snapshot_lines(&s)).expect("write the snapshot");
    });
}

fn shortvec(out: &mut Vec<u8>, mut n: usize) {
    loop {
        let byte = (n & 0x7f) as u8;
        n >>= 7;
        if n == 0 { out.push(byte); return; }
        out.push(byte | 0x80);
    }
}

/// A legacy transaction in the wire format wallets and RPC nodes pass around.
fn wire_transaction(tx: &VersionedTransaction) -> Vec<u8> {
    let VersionedMessage::Legacy(m) = &tx.message else { unreachable!("cases are legacy transactions") };
    let mut out = vec![];
    shortvec(&mut out, tx.signatures.len());
    for s in &tx.signatures { out.extend_from_slice(s.as_ref()); }
    out.extend([m.header.num_required_signatures, m.header.num_readonly_signed_accounts, m.header.num_readonly_unsigned_accounts]);
    shortvec(&mut out, m.account_keys.len());
    for k in &m.account_keys { out.extend_from_slice(k.as_ref()); }
    out.extend_from_slice(m.recent_blockhash.as_ref());
    shortvec(&mut out, m.instructions.len());
    for ix in &m.instructions {
        out.push(ix.program_id_index);
        shortvec(&mut out, ix.accounts.len());
        out.extend_from_slice(&ix.accounts);
        shortvec(&mut out, ix.data.len());
        out.extend_from_slice(&ix.data);
    }
    out
}

fn base64(data: &[u8]) -> String {
    const A: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for c in data.chunks(3) {
        let n = ((c[0] as u32) << 16) | ((*c.get(1).unwrap_or(&0) as u32) << 8) | *c.get(2).unwrap_or(&0) as u32;
        for i in 0..4 { out.push(if i <= c.len() { A[((n >> (18 - 6 * i)) & 63) as usize] as char } else { '=' }); }
    }
    out
}

// ---------------------------------------------------------------------------------------------
// Export: each case as a signed transaction, its accounts before, its programs and the reference
// result, so runtimes without a Rust API (e.g. Lean Client's `leansol tx`) can be checked.

struct Exporter { dir: std::path::PathBuf, cases: std::fs::File, programs: std::collections::HashSet<String> }
static EXPORT: std::sync::Mutex<Option<Exporter>> = std::sync::Mutex::new(None);

fn snapshot_json(s: &Snapshot) -> String {
    let accounts: Vec<String> = s.accounts.iter().map(|(name, a)| match a {
        Some((l, o, d)) => format!("{{\"name\":{},\"state\":{{\"lamports\":\"{l}\",\"owner\":{},\"data\":{}}}}}", json_str(name), json_str(o), json_str(d)),
        None => format!("{{\"name\":{},\"state\":null}}", json_str(name)),
    }).collect();
    format!("{{\"outcome\":{},\"raw\":{},\"computeUnits\":{},\"logs\":[{}],\"accounts\":[{}]}}",
        json_str(&s.outcome), json_str(&s.raw_error), s.compute_units, s.logs.iter().map(|l| json_str(l)).collect::<Vec<_>>().join(","), accounts.join(","))
}

fn export_case(suite: &str, n: u64, case: &Case, reference: &Snapshot, wire: &[u8]) {
    let mut guard = EXPORT.lock().unwrap();
    let Some(ex) = guard.as_mut() else { return };
    let mut programs = vec![];
    for (id, elf) in &case.programs {
        let name = format!("{}.so", hex(&Sha256::hash_slices(&[elf])));
        if ex.programs.insert(name.clone()) { std::fs::write(ex.dir.join("programs").join(&name), elf).unwrap(); }
        programs.push(format!("{{\"id\":{},\"file\":{}}}", json_str(&id.to_string()), json_str(&format!("programs/{name}"))));
    }
    let accounts: Vec<String> = case.accounts.iter().map(|(name, key, acc)| match acc {
        Some(a) => format!("{{\"name\":{},\"key\":{},\"owner\":{},\"lamports\":\"{}\",\"data\":{}}}", json_str(name), json_str(&key.to_string()), json_str(&a.owner.to_string()), a.lamports, json_str(&hex(&a.data))),
        None => format!("{{\"name\":{},\"key\":{},\"absent\":true}}", json_str(name), json_str(&key.to_string())),
    }).collect();
    let payer = Keypair::new_from_array([7u8; 32]).pubkey();
    let line = format!("{{\"suite\":{},\"n\":{n},\"describe\":{},\"tx\":{},\"payer\":{},\"payerLamports\":\"100000000000\",\"slot\":{},\"accounts\":[{}],\"programs\":[{}],\"reference\":{}}}\n",
        json_str(suite), json_str(&case.describe), json_str(&base64(wire)), json_str(&payer.to_string()), case_clock().slot, accounts.join(","), programs.join(","), snapshot_json(reference));
    use std::io::Write;
    ex.cases.write_all(line.as_bytes()).unwrap();
}

/// Which aspects differ: outcome (success vs failure), error, account state, logs, compute units.
fn differences(r: &Snapshot, t: &Snapshot) -> Vec<&'static str> {
    let mut d = vec![];
    if (r.outcome == "ok") != (t.outcome == "ok") { d.push("outcome"); } else if r.outcome != t.outcome { d.push("error"); }
    if r.accounts != t.accounts { d.push("state"); }
    if r.logs != t.logs { d.push("logs"); }
    if r.compute_units != t.compute_units { d.push("compute"); }
    d
}

fn first_state_difference(r: &Snapshot, t: &Snapshot) -> String {
    for ((name, a), (_, b)) in r.accounts.iter().zip(&t.accounts) {
        if a == b { continue; }
        return match (a, b) {
            (Some((la, oa, da)), Some((lb, ob, db))) => {
                let byte = da.as_bytes().chunks(2).zip(db.as_bytes().chunks(2)).position(|(x, y)| x != y);
                format!("{name}: lamports {la} vs {lb}; owner {}; data length {} vs {}; first differing data byte {:?}",
                    if oa == ob { "same".into() } else { format!("{oa} vs {ob}") }, da.len() / 2, db.len() / 2, byte)
            }
            (Some(_), None) => format!("{name}: exists in reference, absent in target"),
            (None, Some(_)) => format!("{name}: absent in reference, exists in target"),
            (None, None) => unreachable!(),
        };
    }
    String::new()
}

// ---------------------------------------------------------------------------------------------
// Report

struct Group { count: u64, example: String }

struct SuiteReport {
    name: &'static str,
    about: &'static str,
    cases: u64,
    identical: [u64; 2],
    groups: BTreeMap<(String, String, String, String), Group>,
}

impl SuiteReport {
    fn new(name: &'static str, about: &'static str) -> Self {
        SuiteReport { name, about, cases: 0, identical: [0, 0], groups: BTreeMap::new() }
    }

    fn record(&mut self, case: &Case) {
        let verbose = std::env::var("WATCHTOWER_VERBOSE").is_ok();
        let (reference, wire) = run_reference(case);
        if verbose { eprintln!("  reference: {} {} CU", reference.outcome, reference.compute_units); }
        export_case(self.name, self.cases, case, &reference, &wire);
        self.cases += 1;
        if std::env::var("WATCHTOWER_EXPORT_ONLY").is_ok() { return; }
        for (i, (mode, label)) in [(JitMode::Eager, "eager"), (JitMode::OnTheFly, "lazy")].into_iter().enumerate() {
            if verbose { eprintln!("  {label}: running"); }
            let target = run_target(case, mode);
            if verbose { eprintln!("  {label}: {} {} CU", target.outcome, target.compute_units); }
            let diff = differences(&reference, &target);
            if diff.is_empty() { self.identical[i] += 1; continue; }
            let key = (label.to_string(), diff.join("+"), reference.outcome.clone(), target.outcome.clone());
            let g = self.groups.entry(key).or_insert_with(|| Group { count: 0, example: String::new() });
            if g.count == 0 {
                let mut ex = String::new();
                let _ = writeln!(ex, "{}", case.describe);
                let _ = writeln!(ex, "instruction data: {}", hex(&case.instruction.data));
                let _ = writeln!(ex, "metas (signer, writable): {:?}", case.instruction.accounts.iter().map(|m| (m.is_signer, m.is_writable)).collect::<Vec<_>>());
                let _ = writeln!(ex, "reference: {} {} | compute {} | logs {:?}", reference.outcome, reference.raw_error, reference.compute_units, reference.logs);
                let _ = writeln!(ex, "target:    {} {} | compute {} | logs {:?}", target.outcome, target.raw_error, target.compute_units, target.logs);
                if diff.contains(&"state") { let _ = writeln!(ex, "state: {}", first_state_difference(&reference, &target)); }
                g.example = ex;
            }
            g.count += 1;
        }
    }

    fn json(&self) -> String {
        let mut o = String::new();
        let _ = write!(o, "{{\"name\":{},\"about\":{},\"cases\":{},\"identical\":{{\"eager\":{},\"lazy\":{}}},\"divergences\":[",
            json_str(self.name), json_str(self.about), self.cases, self.identical[0], self.identical[1]);
        let mut first = true;
        for ((engine, kinds, r, t), g) in &self.groups {
            if !first { o.push(','); }
            first = false;
            let _ = write!(o, "{{\"engine\":{},\"kinds\":{},\"reference\":{},\"target\":{},\"count\":{},\"example\":{}}}",
                json_str(engine), json_str(kinds), json_str(r), json_str(t), g.count, json_str(&g.example));
        }
        o.push_str("]}");
        o
    }
}

// ---------------------------------------------------------------------------------------------
// Suite: generated sBPF v3 programs (long, loops, memory, syscalls) — exercises the JIT itself

fn insn(opc: u8, dst: u8, src: u8, off: i16, imm: i32) -> [u8; 8] {
    let mut b = [0u8; 8];
    b[0] = opc;
    b[1] = (dst & 0x0f) | ((src & 0x0f) << 4);
    b[2..4].copy_from_slice(&off.to_le_bytes());
    b[4..8].copy_from_slice(&imm.to_le_bytes());
    b
}

/// Minimal strict sBPF v3 (SIMD-0189) ELF: one PT_LOAD text segment at 0x1_0000_0000.
fn sbpf_v3_elf(text: &[u8]) -> Vec<u8> {
    let text_off = 64 + 56;
    let mut elf = vec![0u8; text_off + text.len()];
    elf[0..4].copy_from_slice(b"\x7fELF");
    elf[4] = 2; elf[5] = 1; elf[6] = 1;
    elf[16..18].copy_from_slice(&3u16.to_le_bytes());
    elf[18..20].copy_from_slice(&247u16.to_le_bytes());
    elf[20..24].copy_from_slice(&1u32.to_le_bytes());
    elf[24..32].copy_from_slice(&0x1_0000_0000u64.to_le_bytes());
    elf[32..40].copy_from_slice(&64u64.to_le_bytes());
    elf[48..52].copy_from_slice(&3u32.to_le_bytes());
    elf[52..54].copy_from_slice(&64u16.to_le_bytes());
    elf[54..56].copy_from_slice(&56u16.to_le_bytes());
    elf[56..58].copy_from_slice(&1u16.to_le_bytes());
    let p = 64;
    elf[p..p + 4].copy_from_slice(&1u32.to_le_bytes());
    elf[p + 4..p + 8].copy_from_slice(&1u32.to_le_bytes());
    elf[p + 8..p + 16].copy_from_slice(&(text_off as u64).to_le_bytes());
    elf[p + 16..p + 24].copy_from_slice(&0x1_0000_0000u64.to_le_bytes());
    elf[p + 24..p + 32].copy_from_slice(&0x1_0000_0000u64.to_le_bytes());
    elf[p + 32..p + 40].copy_from_slice(&(text.len() as u64).to_le_bytes());
    elf[p + 40..p + 48].copy_from_slice(&(text.len() as u64).to_le_bytes());
    elf[p + 48..p + 56].copy_from_slice(&8u64.to_le_bytes());
    elf[text_off..].copy_from_slice(text);
    elf
}

const DATA_LEN: usize = 256;
const DATA_OFF: i16 = 8 + 88; // one account: count, then the account header
const IX_OFF: i16 = 8 + 88 + DATA_LEN as i16 + 10240 + 8 + 8; // ... realloc padding, rent epoch, ix length

const ALU64_IMM: [u8; 13] = [0x07, 0x17, 0x27, 0x47, 0x57, 0xa7, 0xb7, 0x87, 0x67, 0x77, 0xc7, 0x37, 0x97];
const ALU64_REG: [u8; 12] = [0x0f, 0x1f, 0x2f, 0x4f, 0x5f, 0xaf, 0xbf, 0x6f, 0x7f, 0xcf, 0x3f, 0x9f];
const ALU32_IMM: [u8; 13] = [0x04, 0x14, 0x24, 0x44, 0x54, 0xa4, 0xb4, 0x84, 0x64, 0x74, 0xc4, 0x34, 0x94];
const ALU32_REG: [u8; 12] = [0x0c, 0x1c, 0x2c, 0x4c, 0x5c, 0xac, 0xbc, 0x6c, 0x7c, 0xcc, 0x3c, 0x9c];
const JCC64_REG: [u8; 11] = [0x1d, 0x2d, 0x3d, 0x4d, 0x5d, 0x6d, 0x7d, 0xad, 0xbd, 0xcd, 0xdd];
const JCC32_REG: [u8; 11] = [0x1e, 0x2e, 0x3e, 0x4e, 0x5e, 0x6e, 0x7e, 0xae, 0xbe, 0xce, 0xde];

/// One straight-line operation on r2..r7 (never r8 loop counters or r9 input pointer).
fn random_op(r: &mut Rng, out: &mut Vec<[u8; 8]>) {
    let dst = 2 + r.below(6) as u8;
    let src = 2 + r.below(6) as u8;
    match r.below(12) {
        0 | 1 => {
            let opc = r.pick(&ALU64_IMM);
            let imm = match opc { 0x67 | 0x77 | 0xc7 => r.below(64) as i32, 0x37 | 0x97 => (r.next() as i32) | 1, 0x87 => 0, _ => r.next() as i32 };
            out.push(insn(opc, dst, 0, 0, imm));
        }
        2 | 3 => out.push(insn(r.pick(&ALU64_REG), dst, src, 0, 0)),
        4 => {
            let opc = r.pick(&ALU32_IMM);
            let imm = match opc { 0x64 | 0x74 | 0xc4 => r.below(32) as i32, 0x34 | 0x94 => (r.next() as i32) | 1, 0x84 => 0, _ => r.next() as i32 };
            out.push(insn(opc, dst, 0, 0, imm));
        }
        5 => out.push(insn(r.pick(&ALU32_REG), dst, src, 0, 0)),
        6 => {
            // stack store + load, all widths
            let off = -8 * (1 + r.below(32) as i16);
            let (st, ld) = r.pick(&[(0x73u8, 0x71u8), (0x6b, 0x69), (0x63, 0x61), (0x7b, 0x79)]);
            out.push(insn(st, 10, src, off, 0));
            out.push(insn(ld, dst, 10, off, 0));
        }
        7 => {
            // account data load/store, any width, aligned or not; rarely past the end of the data
            let width = r.pick(&[1usize, 2, 4, 8]);
            let max = DATA_LEN - width;
            let at = if r.chance(4) { DATA_LEN + r.below(16) as usize } else { r.below(max as u64 + 1) as usize };
            let off = DATA_OFF + at as i16;
            let (st, ld) = match width { 1 => (0x73u8, 0x71u8), 2 => (0x6b, 0x69), 4 => (0x63, 0x61), _ => (0x7b, 0x79) };
            if r.chance(50) { out.push(insn(st, 9, src, off, 0)); } else { out.push(insn(ld, dst, 9, off, 0)); }
        }
        8 => out.push(insn(if r.chance(50) { 0xd4 } else { 0xdc }, dst, 0, 0, r.pick(&[16, 32, 64]))),
        9 => {
            out.push(insn(r.pick(&JCC64_REG), dst, src, 1, 0));
            out.push(insn(0xa7, dst, 0, 0, r.next() as i32));
        }
        10 => {
            out.push(insn(r.pick(&JCC32_REG), dst, src, 1, 0));
            out.push(insn(0x07, dst, 0, 0, r.next() as i32));
        }
        _ => {
            // conditional immediate jump over two ops
            out.push(insn(r.pick(&[0x15u8, 0x55, 0x25, 0x35, 0xa5, 0xb5, 0x45]), dst, 0, 2, r.next() as i32));
            out.push(insn(0x07, dst, 0, 0, 1));
            out.push(insn(0x17, src, 0, 0, 3));
        }
    }
}

/// A syscall with arguments in r1..r5; afterwards r1..r5 are reset, since programs must treat
/// them as clobbered.
fn random_syscall(r: &mut Rng, out: &mut Vec<[u8; 8]>) {
    let data = |out: &mut Vec<[u8; 8]>, reg: u8, at: usize| { out.push(insn(0xbf, reg, 9, 0, 0)); out.push(insn(0x07, reg, 0, 0, (DATA_OFF as usize + at) as i32)); };
    let len = |r: &mut Rng, room: usize| if r.chance(5) { room as u64 + 1 + r.below(8) } else { r.below(room as u64 + 1) };
    match r.below(6) {
        0 => { // sol_memset_(dst, byte, n)
            let at = r.below(DATA_LEN as u64) as usize;
            data(out, 1, at);
            out.push(insn(0xb7, 2, 0, 0, r.next() as u8 as i32));
            out.push(insn(0xb7, 3, 0, 0, len(r, DATA_LEN - at) as i32));
            out.push(insn(0x85, 0, 0, 0, murmur3_32(b"sol_memset_") as i32));
        }
        1 => { // sol_memcpy_(data, stack, n): non-overlapping
            let at = r.below(DATA_LEN as u64) as usize;
            data(out, 1, at);
            out.push(insn(0xbf, 2, 10, 0, 0));
            out.push(insn(0x07, 2, 0, 0, -256));
            out.push(insn(0xb7, 3, 0, 0, len(r, (DATA_LEN - at).min(256)) as i32));
            out.push(insn(0x85, 0, 0, 0, murmur3_32(b"sol_memcpy_") as i32));
        }
        2 => { // sol_memmove_(data, data, n): may overlap
            let a = r.below(DATA_LEN as u64) as usize;
            let b = r.below(DATA_LEN as u64) as usize;
            data(out, 1, a);
            data(out, 2, b);
            out.push(insn(0xb7, 3, 0, 0, len(r, DATA_LEN - a.max(b)) as i32));
            out.push(insn(0x85, 0, 0, 0, murmur3_32(b"sol_memmove_") as i32));
        }
        3 => { // sol_memcmp_(a, b, n, &result) then load the result into r2
            let a = r.below(DATA_LEN as u64) as usize;
            let b = r.below(DATA_LEN as u64) as usize;
            data(out, 1, a);
            data(out, 2, b);
            out.push(insn(0xb7, 3, 0, 0, len(r, DATA_LEN - a.max(b)) as i32));
            out.push(insn(0xbf, 4, 10, 0, 0));
            out.push(insn(0x07, 4, 0, 0, -8));
            out.push(insn(0x85, 0, 0, 0, murmur3_32(b"sol_memcmp_") as i32));
            out.push(insn(0x61, 2, 10, -8, 0));
        }
        4 => { // sol_log_64_(r2..r6)
            for (i, s) in [2u8, 3, 4, 5, 6].iter().enumerate() { out.push(insn(0xbf, 1 + i as u8, *s, 0, 0)); }
            out.push(insn(0x85, 0, 0, 0, murmur3_32(b"sol_log_64_") as i32));
        }
        _ => out.push(insn(0x85, 0, 0, 0, murmur3_32(b"sol_log_compute_units_") as i32)),
    }
    for reg in 1u8..=5 { out.push(insn(0xb7, reg, 0, 0, r.next() as i32)); }
}

fn sbpf_case(r: &mut Rng, n: u64) -> Case {
    let mut p: Vec<[u8; 8]> = vec![insn(0xbf, 9, 1, 0, 0)];
    for (i, reg) in (2u8..=7).enumerate() { p.push(insn(0x79, reg, 9, IX_OFF + 8 * i as i16, 0)); }
    let blocks = 4 + r.below(40);
    for _ in 0..blocks {
        match r.below(10) {
            0 | 1 => { // bounded loop on r8
                let bound = if r.chance(5) { 4000 } else { 24 };
                p.push(insn(0xb7, 8, 0, 0, 1 + r.below(bound) as i32));
                let mut body = vec![];
                for _ in 0..1 + r.below(8) { random_op(r, &mut body); }
                let len = body.len() as i16;
                p.extend(body);
                p.push(insn(0x17, 8, 0, 0, 1));
                p.push(insn(0x55, 8, 0, -(len + 2), 0));
            }
            2 => random_syscall(r, &mut p),
            _ => for _ in 0..1 + r.below(6) { random_op(r, &mut p); },
        }
    }
    for (i, reg) in (2u8..=7).enumerate() { p.push(insn(0x7b, 9, reg, DATA_OFF + 8 * i as i16, 0)); }
    if r.chance(8) {
        let code: u64 = if r.chance(50) { 1 + r.below(30) } else { (1 + r.below(26)) << 32 };
        p.push(insn(0xb7, 0, 0, 0, (code >> 32) as i32));
        p.push(insn(0x67, 0, 0, 0, 32));
        p.push(insn(0x47, 0, 0, 0, code as u32 as i32));
    } else {
        p.push(insn(0xb7, 0, 0, 0, 0));
    }
    p.push(insn(0x95, 0, 0, 0, 0));
    let text: Vec<u8> = p.iter().flatten().copied().collect();
    let program = Address::new_from_array([0xA5; 32]);
    let state = Address::new_from_array([0xB6; 32]);
    let writable = !r.chance(6);
    let account = Account { lamports: 10_000_000, data: r.bytes(DATA_LEN), owner: program, executable: false, rent_epoch: 0 };
    Case {
        programs: vec![(program, sbpf_v3_elf(&text))],
        accounts: vec![("state".into(), state, Some(account))],
        instruction: Instruction { program_id: program, accounts: vec![if writable { AccountMeta::new(state, false) } else { AccountMeta::new_readonly(state, false) }], data: r.bytes(48) },
        signers: vec![],
        describe: format!("sbpf case {n}: {} instructions, state account writable={writable}\nprogram text: {}", p.len(), hex(&text)),
    }
}

// ---------------------------------------------------------------------------------------------
// Suite: System program

fn with_seed(base: &Address, seed: &str, owner: &Address) -> Address {
    Address::new_from_array(Sha256::hash_slices(&[base.as_ref(), seed.as_bytes(), owner.as_ref()]))
}

fn system_account(lamports: u64, data: usize, owner: Address) -> Account {
    Account { lamports, data: vec![0; data], owner, executable: false, rent_epoch: 0 }
}

fn system_case(r: &mut Rng, n: u64) -> Case {
    let system = Address::default();
    let other_program = Address::new_from_array([0x9C; 32]);
    let people: Vec<Keypair> = (0..4).map(|_| r.keypair()).collect();
    let keys: Vec<Address> = people.iter().map(|k| k.pubkey()).collect();
    let rent_edges = [0u64, 1, 890_879, 890_880, 650_239, 650_240, 1_000_000, 10_000_000_000];
    let mut accounts: Vec<(String, Address, Option<Account>)> = vec![];
    for (i, k) in keys.iter().enumerate() {
        let state = match r.below(10) {
            0 | 1 => None,
            2 => Some(system_account(r.pick(&rent_edges).max(1), r.pick(&[1usize, 8, 165]), system)),
            3 => Some(system_account(10_000_000, r.pick(&[0usize, 8]), other_program)),
            _ => Some(system_account(r.pick(&rent_edges).max(1), 0, system)),
        };
        accounts.push((format!("person{i}"), *k, state));
    }
    let seed = ["", "a", "vault", "0123456789abcdef0123456789abcdef", "0123456789abcdef0123456789abcdef!"][r.below(5) as usize].to_string();
    let seed_owner = if r.chance(70) { system } else { other_program };
    let seeded = with_seed(&keys[0], &seed, &seed_owner);
    accounts.push(("seeded".into(), seeded, if r.chance(50) { None } else { Some(system_account(r.pick(&rent_edges).max(1), 0, seed_owner)) }));
    let lamports = r.pick(&[0u64, 1, 650_240, 890_880, 1_000_000, 5_000_000_000, u64::MAX]);
    let space = r.pick(&[0u64, 1, 8, 165, 10_240, 10_241, 65_536, 10 * 1024 * 1024 + 1]);
    let owner = r.pick(&[system, other_program, Address::new_from_array(SPL_TOKEN_PROGRAM_ID)]);
    let s = |i: usize, w: bool, sign: bool| if w { AccountMeta::new(keys[i], sign) } else { AccountMeta::new_readonly(keys[i], sign) };
    let flip = |r: &mut Rng, b: bool| if r.chance(10) { !b } else { b };
    let seed_bytes = |seed: &str| { let mut v = (seed.len() as u64).to_le_bytes().to_vec(); v.extend_from_slice(seed.as_bytes()); v };
    let (name, metas, data): (&str, Vec<AccountMeta>, Vec<u8>) = match r.below(8) {
        0 => { let mut d = 0u32.to_le_bytes().to_vec(); d.extend(lamports.to_le_bytes()); d.extend(space.to_le_bytes()); d.extend(owner.as_ref());
               ("CreateAccount", vec![s(0, true, flip(r, true)), s(1, true, flip(r, true))], d) }
        1 => { let mut d = 1u32.to_le_bytes().to_vec(); d.extend(owner.as_ref()); ("Assign", vec![s(1, true, flip(r, true))], d) }
        2 => { let mut d = 2u32.to_le_bytes().to_vec(); d.extend(lamports.to_le_bytes());
               ("Transfer", vec![s(0, flip(r, true), flip(r, true)), s(1, flip(r, true), false)], d) }
        3 => { let mut d = 3u32.to_le_bytes().to_vec(); d.extend(keys[0].as_ref()); d.extend(seed_bytes(&seed)); d.extend(lamports.to_le_bytes()); d.extend(space.to_le_bytes()); d.extend(seed_owner.as_ref());
               ("CreateAccountWithSeed", vec![s(2, true, flip(r, true)), AccountMeta::new(seeded, false), s(0, false, flip(r, true))], d) }
        4 => { let mut d = 8u32.to_le_bytes().to_vec(); d.extend(space.to_le_bytes()); ("Allocate", vec![s(1, true, flip(r, true))], d) }
        5 => { let mut d = 9u32.to_le_bytes().to_vec(); d.extend(keys[0].as_ref()); d.extend(seed_bytes(&seed)); d.extend(space.to_le_bytes()); d.extend(seed_owner.as_ref());
               ("AllocateWithSeed", vec![AccountMeta::new(seeded, false), s(0, false, flip(r, true))], d) }
        6 => { let mut d = 10u32.to_le_bytes().to_vec(); d.extend(keys[0].as_ref()); d.extend(seed_bytes(&seed)); d.extend(seed_owner.as_ref());
               ("AssignWithSeed", vec![AccountMeta::new(seeded, false), s(0, false, flip(r, true))], d) }
        _ => { let mut d = 11u32.to_le_bytes().to_vec(); d.extend(lamports.to_le_bytes()); d.extend(seed_bytes(&seed)); d.extend(seed_owner.as_ref());
               ("TransferWithSeed", vec![AccountMeta::new(seeded, false), s(0, false, flip(r, true)), s(1, true, false)], d) }
    };
    let signer_keys: Vec<Address> = metas.iter().filter(|m| m.is_signer).map(|m| m.pubkey).collect();
    let signers = people.into_iter().filter(|k| signer_keys.contains(&k.pubkey())).collect();
    let describe = format!("system case {n}: {name} lamports={lamports} space={space} owner={owner} seed={seed:?}\naccounts: {:?}",
        accounts.iter().map(|(nm, _, a)| (nm.clone(), a.as_ref().map(|a| (a.lamports, a.data.len(), a.owner.to_string())))).collect::<Vec<_>>());
    Case { programs: vec![], accounts, instruction: Instruction { program_id: system, accounts: metas, data }, signers, describe }
}

// ---------------------------------------------------------------------------------------------
// Suites: SPL Token and Token-2022 (both real ELFs in current lean-svm-jit; this checks the JIT
// running them), and the Associated Token Account program

const TOKEN_RENT: u64 = 2_039_280;
const MINT_RENT: u64 = 1_461_600;

fn coption(out: &mut Vec<u8>, key: Option<[u8; 32]>) {
    match key { Some(k) => { out.extend(1u32.to_le_bytes()); out.extend(k); } None => out.extend([0u8; 36]) }
}

fn mint_data(authority: Option<[u8; 32]>, supply: u64, decimals: u8, initialized: bool, freeze: Option<[u8; 32]>) -> Vec<u8> {
    let mut d = vec![];
    coption(&mut d, authority);
    d.extend(supply.to_le_bytes());
    d.push(decimals);
    d.push(initialized as u8);
    coption(&mut d, freeze);
    d
}

#[allow(clippy::too_many_arguments)]
fn token_account_data(mint: &Address, owner: [u8; 32], amount: u64, delegate: Option<[u8; 32]>, state: u8, native: bool, delegated: u64, close: Option<[u8; 32]>) -> Vec<u8> {
    let mut d = vec![];
    d.extend(mint.as_ref());
    d.extend(owner);
    d.extend(amount.to_le_bytes());
    coption(&mut d, delegate);
    d.push(state);
    if native { d.extend(1u32.to_le_bytes()); d.extend(TOKEN_RENT.to_le_bytes()); } else { d.extend([0u8; 12]); }
    d.extend(delegated.to_le_bytes());
    coption(&mut d, close);
    d
}

fn token_case(r: &mut Rng, n: u64, program: [u8; 32], label: &str) -> Case {
    let tok = Address::new_from_array(program);
    let people: Vec<Keypair> = (0..3).map(|_| r.keypair()).collect();
    let person = |i: usize| people[i].pubkey().to_bytes();
    let mints = [Address::new_from_array(r.bytes(32).try_into().unwrap()), Address::new_from_array(r.bytes(32).try_into().unwrap())];
    let tokens = [0, 1, 2].map(|_| Address::new_from_array(r.bytes(32).try_into().unwrap()));
    let decimals = [r.pick(&[0u8, 6, 9]), r.pick(&[0u8, 6, 9])];
    let mut accounts = vec![];
    for (i, m) in mints.iter().enumerate() {
        let data = mint_data(if r.chance(85) { Some(person(r.below(2) as usize)) } else { None },
            r.pick(&[1_000_000u64, 0, u64::MAX - 5]), decimals[i], r.chance(95), if r.chance(40) { Some(person(r.below(2) as usize)) } else { None });
        accounts.push((format!("mint{i}"), *m, Some(Account { lamports: MINT_RENT, data, owner: tok, executable: false, rent_epoch: 0 })));
    }
    let mut amounts = vec![];
    for (i, t) in tokens.iter().enumerate() {
        let native = r.chance(12);
        let amount = r.pick(&[1_000u64, 0, 1, 500_000, u64::MAX - 1]);
        let delegate = if r.chance(35) { Some(person(r.below(3) as usize)) } else { None };
        let delegated = if delegate.is_some() { r.pick(&[0u64, 1, 400, 1_000, 5_000]) } else { 0 };
        amounts.push(amount);
        let data = token_account_data(&mints[if r.chance(80) { 0 } else { 1 }], person(r.below(2) as usize), amount, delegate,
            if r.chance(85) { 1 } else if r.chance(50) { 2 } else { 0 }, native, delegated, if r.chance(20) { Some(person(r.below(3) as usize)) } else { None });
        let lamports = if native { TOKEN_RENT.saturating_add(amount) } else { TOKEN_RENT };
        accounts.push((format!("token{i}"), *t, Some(Account { lamports, data, owner: tok, executable: false, rent_epoch: 0 })));
    }
    let signer = r.below(3) as usize;
    let auth = AccountMeta::new_readonly(people[signer].pubkey(), true);
    let src = r.below(3) as usize;
    let dst = if r.chance(8) { src } else { r.below(3) as usize };
    let m = r.below(2) as usize;
    let amt = match r.below(5) { 0 => 0, 1 => 1, 2 => amounts[src], 3 => amounts[src].saturating_add(1), _ => r.below(1_000_000) };
    let dec = if r.chance(85) { decimals[m] } else { 7 };
    let with = |tag: u8, extra: &[u8]| { let mut d = vec![tag]; d.extend_from_slice(extra); d };
    let ab = amt.to_le_bytes();
    let abd: Vec<u8> = ab.iter().copied().chain([dec]).collect();
    let acc = |i: usize| AccountMeta::new(tokens[i], false);
    let (name, metas, data): (&str, Vec<AccountMeta>, Vec<u8>) = match r.below(13) {
        0 => ("Transfer", vec![acc(src), acc(dst), auth], with(3, &ab)),
        1 | 2 => ("TransferChecked", vec![acc(src), AccountMeta::new_readonly(mints[m], false), acc(dst), auth], with(12, &abd)),
        3 => ("MintTo", vec![AccountMeta::new(mints[m], false), acc(dst), auth], with(7, &ab)),
        4 => ("MintToChecked", vec![AccountMeta::new(mints[m], false), acc(dst), auth], with(14, &abd)),
        5 => ("Burn", vec![acc(src), AccountMeta::new(mints[m], false), auth], with(8, &ab)),
        6 => ("BurnChecked", vec![acc(src), AccountMeta::new(mints[m], false), auth], with(15, &abd)),
        7 => ("CloseAccount", vec![acc(src), AccountMeta::new(people[2].pubkey(), false), auth], vec![9]),
        8 => ("Approve", vec![acc(src), AccountMeta::new_readonly(people[(signer + 1) % 3].pubkey(), false), auth], with(4, &ab)),
        9 => ("Revoke", vec![acc(src), auth], vec![5]),
        10 => ("FreezeAccount", vec![acc(src), AccountMeta::new_readonly(mints[m], false), auth], vec![10]),
        11 => ("ThawAccount", vec![acc(src), AccountMeta::new_readonly(mints[m], false), auth], vec![11]),
        _ => ("ApproveChecked", vec![acc(src), AccountMeta::new_readonly(mints[m], false), AccountMeta::new_readonly(people[(signer + 1) % 3].pubkey(), false), auth], with(13, &abd)),
    };
    for (i, p) in people.iter().enumerate() { accounts.push((format!("person{i}"), p.pubkey(), None)); }
    let describe = format!("{label} case {n}: {name}");
    let signers = vec![people.into_iter().nth(signer).unwrap()];
    Case { programs: vec![], accounts, instruction: Instruction { program_id: tok, accounts: metas, data }, signers, describe }
}

fn ata_case(r: &mut Rng, n: u64) -> Case {
    let system = Address::default();
    let token_program = if r.chance(70) { SPL_TOKEN_PROGRAM_ID } else { SPL_TOKEN_2022_PROGRAM_ID };
    let tok = Address::new_from_array(token_program);
    let funder = r.keypair();
    let wallet_kp = r.keypair();
    let wallet = if r.chance(85) { wallet_kp.pubkey() } else { Address::new_from_array(find_program_address(&[b"pda"], &[0x9C; 32]).unwrap().0) };
    let mint = Address::new_from_array(r.bytes(32).try_into().unwrap());
    let derived = Address::new_from_array(find_program_address(&[wallet.as_ref(), tok.as_ref(), mint.as_ref()], &ATA_PROGRAM_ID).unwrap().0);
    let ata = if r.chance(88) { derived } else { Address::new_from_array(r.bytes(32).try_into().unwrap()) };
    let mint_owner = if r.chance(90) { tok } else { Address::new_from_array([0x9C; 32]) };
    let mut accounts = vec![
        ("funder".to_string(), funder.pubkey(), Some(system_account(r.pick(&[10_000_000_000u64, 2_039_280, 1_488_440, 1_000]), 0, system))),
        ("mint".to_string(), mint, Some(Account { lamports: MINT_RENT, data: mint_data(Some([1; 32]), 0, 6, r.chance(92), None), owner: mint_owner, executable: false, rent_epoch: 0 })),
        ("wallet".to_string(), wallet, None),
    ];
    let existing = match r.below(10) {
        0 | 1 => Some(Account { lamports: TOKEN_RENT, data: token_account_data(&mint, wallet.to_bytes(), 0, None, 1, false, 0, None), owner: tok, executable: false, rent_epoch: 0 }),
        2 => Some(system_account(1_000_000, 0, system)),
        3 => Some(Account { lamports: TOKEN_RENT, data: token_account_data(&mint, [3; 32], 0, None, 1, false, 0, None), owner: tok, executable: false, rent_epoch: 0 }),
        _ => None,
    };
    accounts.push(("ata".to_string(), ata, existing));
    let data = match r.below(4) { 0 => vec![], 1 => vec![0], 2 => vec![1], _ => vec![1] };
    let metas = vec![
        AccountMeta::new(funder.pubkey(), !r.chance(5)),
        AccountMeta::new(ata, false),
        AccountMeta::new_readonly(wallet, false),
        AccountMeta::new_readonly(mint, false),
        AccountMeta::new_readonly(system, false),
        AccountMeta::new_readonly(tok, false),
    ];
    let signers = if metas[0].is_signer { vec![funder] } else { vec![] };
    let describe = format!("ata case {n}: data {:?} token program {} ata {} existing {}", data, tok, if ata == derived { "derived" } else { "wrong address" },
        accounts[3].2.as_ref().map(|a| format!("owner {} len {}", a.owner, a.data.len())).unwrap_or("none".into()));
    Case { programs: vec![], accounts, instruction: Instruction { program_id: Address::new_from_array(ATA_PROGRAM_ID), accounts: metas, data }, signers, describe }
}

// ---------------------------------------------------------------------------------------------
// Suite: bring your own program — generic inputs for any .so

fn program_case(r: &mut Rng, n: u64, path: &str, elf: &[u8]) -> Case {
    let program = Address::new_from_array([0xD7; 32]);
    let count = r.below(4) as usize;
    let mut accounts = vec![];
    let mut metas = vec![];
    for i in 0..count {
        let key = Address::new_from_array([0x40 + i as u8; 32]);
        let len = r.pick(&[0usize, 8, 32, 40, 64, 96, 120, 165, 224, 256]);
        let data = if r.chance(60) { r.bytes(len) } else { vec![0; len] };
        let owner = if r.chance(80) { program } else { Address::default() };
        accounts.push((format!("account{i}"), key, Some(Account { lamports: r.pick(&[10_000_000u64, 0, 1]).max(1), data, owner, executable: false, rent_epoch: 0 })));
        metas.push(if r.chance(85) { AccountMeta::new(key, false) } else { AccountMeta::new_readonly(key, false) });
    }
    let len = r.below(64) as usize;
    let mut data = r.bytes(len);
    if !data.is_empty() && r.chance(70) { data[0] = r.below(8) as u8; }
    Case { programs: vec![(program, elf.to_vec())], accounts, instruction: Instruction { program_id: program, accounts: metas, data },
        signers: vec![], describe: format!("program {path} case {n}: {count} accounts") }
}

// ---------------------------------------------------------------------------------------------
// Suite: Lean Escrow (escrow/Escrow.lean, compiled by lean-svm) — directed scenarios for every
// instruction: right and wrong signers, parties, deadlines, funding, state and writability

const ESCROW_PROGRAM: [u8; 32] = [0xE5; 32];
const ESCROW_RENT: u64 = (128 + 88) * 5080;

fn escrow_case(r: &mut Rng, n: u64, elf: &[u8]) -> Case {
    let program = Address::new_from_array(ESCROW_PROGRAM);
    let (payer, payee, stranger) = (r.keypair(), r.keypair(), r.keypair());
    let escrow = Address::new_from_array({ let mut k = [0u8; 32]; k.copy_from_slice(&r.bytes(32)); k });
    let amount = r.pick(&[1u64, 1_000_000, 500_000_000, 2_000_000_000]);
    let now = CLOCK.unix_timestamp as u64;
    let deadline = r.pick(&[now - 3600, now - 1, now, now + 1, now + 3600]);
    // which instruction: Open, Release, Refund, Reclaim in about equal shares, rarely an unknown one
    let op = match r.below(20) { 0..=4 => 0, 5..=9 => 1, 10..=13 => 2, 14..=18 => 3, _ => 4 };
    // Open needs an empty escrow and the others an open one; usually that is what they get
    let open = if op == 0 { r.chance(20) } else { !r.chance(20) };
    let stored_payer = if r.chance(88) { payer.pubkey() } else { stranger.pubkey() };
    let stored_payee = if r.chance(88) { payee.pubkey() } else { stranger.pubkey() };
    let mut data = vec![0u8; if r.chance(4) { 80 } else { 88 }];
    if open && data.len() == 88 {
        data[0..32].copy_from_slice(stored_payer.as_ref());
        data[32..64].copy_from_slice(stored_payee.as_ref());
        data[64..72].copy_from_slice(&amount.to_le_bytes());
        data[72..80].copy_from_slice(&deadline.to_le_bytes());
        data[80] = 1;
    }
    let funded = if r.chance(88) { amount } else { amount / 2 };
    let owner = if r.chance(92) { program } else { Address::default() };
    let accounts = vec![
        ("payer".to_string(), payer.pubkey(), Some(system_account(5_000_000_000, 0, Address::default()))),
        ("payee".to_string(), payee.pubkey(), if r.chance(80) { Some(system_account(1_000_000_000, 0, Address::default())) } else { None }),
        ("stranger".to_string(), stranger.pubkey(), Some(system_account(1_000_000_000, 0, Address::default()))),
        ("escrow".to_string(), escrow, Some(Account { lamports: ESCROW_RENT + funded, data, owner, executable: false, rent_epoch: 0 })),
    ];
    // who appears in each position: usually the right party, sometimes the stranger
    let party = |r: &mut Rng, k: &Keypair| if r.chance(90) { k.pubkey() } else { stranger.pubkey() };
    let flip = |r: &mut Rng, b: bool| if r.chance(12) { !b } else { b };
    let (name, metas, ix): (&str, Vec<AccountMeta>, Vec<u8>) = match op {
        0 => {
            let mut d = vec![0u8];
            d.extend(r.pick(&[amount, 0, amount * 4]).to_le_bytes());
            d.extend(deadline.to_le_bytes());
            let (a, b) = (party(r, &payer), party(r, &payee));
            ("Open", vec![AccountMeta::new(a, flip(r, true)), AccountMeta::new(escrow, false), AccountMeta::new_readonly(b, false)], d)
        }
        1 => {
            let (a, b) = (party(r, &payer), party(r, &payee));
            ("Release", vec![AccountMeta::new(a, flip(r, true)), if flip(r, true) { AccountMeta::new(escrow, false) } else { AccountMeta::new_readonly(escrow, false) },
                             if flip(r, true) { AccountMeta::new(b, false) } else { AccountMeta::new_readonly(b, false) }], vec![1])
        }
        2 => {
            let (a, b) = (party(r, &payee), party(r, &payer));
            ("Refund", vec![AccountMeta::new(a, flip(r, true)), AccountMeta::new(escrow, false),
                            if flip(r, true) { AccountMeta::new(b, false) } else { AccountMeta::new_readonly(b, false) }], vec![2])
        }
        3 => {
            let a = party(r, &payer);
            ("Reclaim", vec![AccountMeta::new(a, flip(r, true)), AccountMeta::new(escrow, false)], vec![3])
        }
        _ => ("Unknown", vec![AccountMeta::new(payer.pubkey(), true), AccountMeta::new(escrow, false), AccountMeta::new(payee.pubkey(), false)], vec![9]),
    };
    let signer_keys: Vec<Address> = metas.iter().filter(|m| m.is_signer).map(|m| m.pubkey).collect();
    let signers = [payer, payee, stranger].into_iter().filter(|k| signer_keys.contains(&k.pubkey())).collect();
    let describe = format!("escrow case {n}: {name}, escrow open={open} funded={funded}/{amount} deadline {}{} now, owner {}",
        if deadline >= now { "+" } else { "-" }, deadline.abs_diff(now), if owner == program { "program" } else { "system" });
    Case { programs: vec![(program, elf.to_vec())], accounts, instruction: Instruction { program_id: program, accounts: metas, data: ix }, signers, describe }
}

// ---------------------------------------------------------------------------------------------
// Suite: what mainnet runs — real instructions to the most-called deployed programs, with the current
// state of every account they name (written by watchtower/mainnet-programs.mjs)

fn unhex(s: &str) -> Vec<u8> {
    if s == "-" { return vec![]; }
    (0..s.len() / 2).map(|i| u8::from_str_radix(&s[2 * i..2 * i + 2], 16).expect("hex")).collect()
}

/// Calls `each` with every case in the snapshot and the lines that describe it, one at a time (the
/// snapshot can be large).
fn mainnet_cases(dir: &str, each: impl FnMut(&Case, &str)) {
    let text = std::fs::read_to_string(std::path::Path::new(dir).join("cases.txt")).unwrap_or_else(|e| panic!("read {dir}/cases.txt: {e}"));
    mainnet_cases_in(&text, dir, each);
}

fn mainnet_cases_in(text: &str, dir: &str, mut each: impl FnMut(&Case, &str)) {
    let key = |s: &str| s.parse::<Address>().unwrap_or_else(|_| panic!("address {s}"));
    let mut elfs: BTreeMap<String, Vec<u8>> = BTreeMap::new();
    let (mut describe, mut program, mut data) = (String::new(), Address::default(), vec![]);
    let (mut metas, mut signers, mut accounts, mut programs) = (vec![], vec![], vec![], vec![]);
    let mut start = 0;
    let mut offset = 0;
    for line in text.lines() {
        offset += line.len() + 1;
        let (tag, rest) = line.split_once(' ').unwrap_or((line, ""));
        let f: Vec<&str> = rest.split(' ').collect();
        match tag {
            "D" => describe = rest.to_string(),
            "I" => { program = key(f[0]); data = unhex(f[1]); }
            "M" => metas.push(if f[2] == "1" { AccountMeta::new(key(f[0]), f[1] == "1") } else { AccountMeta::new_readonly(key(f[0]), f[1] == "1") }),
            "S" => { let mut seed = [0u8; 32]; seed.copy_from_slice(&unhex(f[0])); signers.push(Keypair::new_from_array(seed)); }
            "A" => accounts.push((f[0].to_string(), key(f[0]), Some(Account { lamports: f[2].parse().expect("lamports"), data: unhex(f[3]), owner: key(f[1]), executable: false, rent_epoch: 0 }))),
            "X" => accounts.push((f[0].to_string(), key(f[0]), None)),
            "P" => {
                let elf = elfs.entry(f[1].to_string()).or_insert_with(|| std::fs::read(std::path::Path::new(dir).join(f[1])).unwrap_or_else(|e| panic!("read {}: {e}", f[1]))).clone();
                programs.push((key(f[0]), elf));
            }
            "E" => {
                let case = Case {
                    programs: std::mem::take(&mut programs), accounts: std::mem::take(&mut accounts),
                    instruction: Instruction { program_id: program, accounts: std::mem::take(&mut metas), data: std::mem::take(&mut data) },
                    signers: std::mem::take(&mut signers), describe: std::mem::take(&mut describe),
                };
                each(&case, &text[start..offset.min(text.len())]);
                start = offset;
            }
            _ => {}
        }
    }
}

// ---------------------------------------------------------------------------------------------

#[test]
fn watchtower() {
    if let Ok(spec) = std::env::var("WATCHTOWER_CHILD") { return child_main(&spec); }
    let out = std::env::var("WATCHTOWER_OUT").expect("set WATCHTOWER_OUT to the output JSON path");
    let scale: u64 = std::env::var("WATCHTOWER_SCALE").ok().and_then(|v| v.parse().ok()).unwrap_or(1);
    let only: Option<Vec<String>> = std::env::var("WATCHTOWER_SUITES").ok().map(|v| v.split(',').map(|s| s.trim().to_string()).collect());
    let enabled = |name: &str| only.as_ref().map_or(true, |o| o.iter().any(|s| s == name));
    let started = std::time::Instant::now();
    let mut reports = vec![];
    if let Ok(dir) = std::env::var("WATCHTOWER_EXPORT") {
        let dir = std::path::PathBuf::from(dir);
        std::fs::create_dir_all(dir.join("programs")).expect("create export directory");
        let cases = std::fs::File::create(dir.join("cases.jsonl")).expect("create cases.jsonl");
        // The sysvars every case runs with, for runtimes that are handed their state rather than building it.
        let mut svm = reference_svm();
        svm.set_sysvar::<Clock>(&case_clock());
        let mut sysvars = String::new();
        for id in ["SysvarC1ock11111111111111111111111111111111", "SysvarRent111111111111111111111111111111111", "SysvarEpochSchedu1e111111111111111111111111",
                   "SysvarEpochRewards1111111111111111111111111", "SysvarS1otHashes111111111111111111111111111", "SysvarStakeHistory1111111111111111111111111",
                   "SysvarLastRestartS1ot1111111111111111111111", "SysvarRecentB1ockHashes11111111111111111111", "SysvarFees111111111111111111111111111111111"] {
            if let Some(a) = svm.get_account(&id.parse::<Address>().unwrap()) {
                let _ = writeln!(sysvars, "{id} {} {} {}", a.owner, a.lamports, if a.data.is_empty() { "-".to_string() } else { hex(&a.data) });
            }
        }
        std::fs::write(dir.join("sysvars.txt"), sysvars).expect("write sysvars.txt");
        *EXPORT.lock().unwrap() = Some(Exporter { dir, cases, programs: Default::default() });
    }

    if enabled("sbpf") {
        let mut s = SuiteReport::new("sbpf", "Generated sBPF v3 programs: long ALU/memory sequences, bounded loops, branches, memset/memcpy/memmove/memcmp and logging syscalls, custom and builtin return codes");
        let mut r = Rng::new(0x5B_7F00_0001);
        for n in 0..300 * scale { s.record(&sbpf_case(&mut r, n)); }
        reports.push(s);
    }
    if enabled("system") {
        let mut s = SuiteReport::new("system", "System program: CreateAccount, Assign, Transfer, Allocate and the WithSeed variants, with rent-edge balances, existing accounts and missing signatures");
        let mut r = Rng::new(0x5B_7F00_0002);
        for n in 0..400 * scale { s.record(&system_case(&mut r, n)); }
        reports.push(s);
    }
    if enabled("spl-token") {
        let mut s = SuiteReport::new("spl-token", "SPL Token (p-token): 13 instruction variants over random mints and token accounts");
        let mut r = Rng::new(0x5B_7F00_0003);
        for n in 0..400 * scale { s.record(&token_case(&mut r, n, SPL_TOKEN_PROGRAM_ID, "spl-token")); }
        reports.push(s);
    }
    if enabled("token-2022") {
        let mut s = SuiteReport::new("token-2022", "Token-2022: the same instruction variants on base-size accounts");
        let mut r = Rng::new(0x5B_7F00_0004);
        for n in 0..400 * scale { s.record(&token_case(&mut r, n, SPL_TOKEN_2022_PROGRAM_ID, "token-2022")); }
        reports.push(s);
    }
    if enabled("ata") {
        let mut s = SuiteReport::new("ata", "Associated Token Account: Create and CreateIdempotent with derived and wrong addresses, existing accounts, both token programs");
        let mut r = Rng::new(0x5B_7F00_0005);
        for n in 0..300 * scale { s.record(&ata_case(&mut r, n)); }
        reports.push(s);
    }
    if enabled("programs") {
        if let Ok(list) = std::env::var("WATCHTOWER_PROGRAMS") {
            let mut s = SuiteReport::new("programs", "Supplied program binaries with generic inputs: random instruction data and account sets");
            let mut r = Rng::new(0x5B_7F00_0006);
            for path in list.split(';').filter(|p| !p.is_empty()) {
                let elf = std::fs::read(path).unwrap_or_else(|e| panic!("read {path}: {e}"));
                for n in 0..150 * scale { s.record(&program_case(&mut r, n, path, &elf)); }
            }
            reports.push(s);
        }
    }

    if enabled("escrow") {
        if let Ok(path) = std::env::var("WATCHTOWER_ESCROW") {
            let elf = std::fs::read(&path).unwrap_or_else(|e| panic!("read {path}: {e}"));
            let mut s = SuiteReport::new("escrow", "Lean Escrow, written and proved in Lean and compiled by lean-svm: Open, Release, Refund and Reclaim with right and wrong signers, parties, deadlines, funding and state");
            let mut r = Rng::new(0x5B_7F00_0007);
            for n in 0..400 * scale { s.record(&escrow_case(&mut r, n, &elf)); }
            reports.push(s);
        }
    }
    if enabled("mainnet") {
        if let Ok(dir) = std::env::var("WATCHTOWER_MAINNET") {
            let mut s = SuiteReport::new("mainnet", "Real instructions from recent mainnet blocks to the most-called deployed programs (PumpSwap, Pump.fun, Meteora, Metaplex and more), on the current state of every account they name");
            let mut n: u64 = 0;
            mainnet_cases(&dir, |case, lines| {
                if std::env::var("WATCHTOWER_VERBOSE").is_ok() { eprintln!("mainnet {n}: {}", case.describe); }
                n += 1;
                // WATCHTOWER_CASES=a-b: only cases a..b (for isolating one)
                if let Ok(range) = std::env::var("WATCHTOWER_CASES") {
                    let (a, b) = range.split_once('-').unwrap_or((&range, &range));
                    if n - 1 < a.parse().unwrap_or(0) || n - 1 > b.parse().unwrap_or(u64::MAX) { return; }
                }
                *ISOLATE.lock().unwrap() = Some((dir.clone(), lines.to_string()));
                s.record(case);
                *ISOLATE.lock().unwrap() = None;
            });
            reports.push(s);
        }
    }

    if enabled("replay") {
        if let Ok(dir) = std::env::var("WATCHTOWER_REPLAY") {
            let mut s = SuiteReport::new("replay", "One imported instruction and account snapshot, signed with deterministic stand-in keys");
            mainnet_cases(&dir, |case, lines| {
                *ISOLATE.lock().unwrap() = Some((dir.clone(), lines.to_string()));
                s.record(case);
                *ISOLATE.lock().unwrap() = None;
            });
            reports.push(s);
        }
    }

    let mut json = format!("{{\"reference\":\"litesvm 0.18.2 (Agave)\",\"engines\":[\"eager\",\"lazy\"],\"durationMs\":{},\"suites\":[", started.elapsed().as_millis());
    json.push_str(&reports.iter().map(|s| s.json()).collect::<Vec<_>>().join(","));
    json.push_str("]}");
    std::fs::write(&out, json).expect("write WATCHTOWER_OUT");
    if let Some(ex) = EXPORT.lock().unwrap().as_ref() {
        let suites: Vec<String> = reports.iter().map(|s| format!("{{\"name\":{},\"about\":{},\"cases\":{}}}", json_str(s.name), json_str(s.about), s.cases)).collect();
        std::fs::write(ex.dir.join("suites.json"), format!("[{}]", suites.join(","))).expect("write suites.json");
    }
    for s in &reports {
        let groups: u64 = s.groups.values().map(|g| g.count).sum();
        println!("{:<11} {:>5} cases  identical eager {:>5} lazy {:>5}  divergent results {groups}", s.name, s.cases, s.identical[0], s.identical[1]);
    }
}
