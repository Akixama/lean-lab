# Lean Lab

**An independent conformance lab for Solana runtimes.** Solana now has more than one implementation of its
execution rules: Agave, Firedancer, and new ones written in Lean. They must all agree, byte for byte, or the
network forks. Lean Lab checks that they do. It replays the same signed transactions through each runtime,
compares every result with Agave as it runs on mainnet today, and publishes a score for each commit along
with a reproducer for every divergence.

Lean Lab has no stake in any runtime it checks. It does not use their test suites. It brings its own corpus
and its own reference, and it reads the reference's rules from the chain itself.

| | |
|---|---|
| [**Lean Escrow**](#lean-escrow) | A SOL escrow written and proved in Lean, compiled to sBPF by lean-svm, checked on every runtime by Watchtower, and usable from the site on devnet |
| [**Watchtower**](#watchtower) | Per-commit conformance record for every tracked runtime, against Agave with mainnet's live feature set |
| [**Differential fuzzer**](#differential-fuzzer) | Five-way fuzzing of Lean programs: the Lean specification, leansol, LiteSVM and both JIT modes |
| [**Live Execution Lane**](live-lane/README.md) | Opt-in devnet settlement for a live game after Lean Client and LiteSVM agree |
| [**Live Lane V2**](live-lane/v2/README.md) | Reusable opt-in app SDK, a dual-engine counter, and a private sealed-bid auction with on-chain Groth16 settlement |
| [**Workbench**](#workbench) | Edit, compile, prove and run a Lean Solana program in three engines from one page |
| [**Mainnet feature tracker**](#the-reference) | Reads which runtime features are live on mainnet-beta and keeps the reference in step |
| [**Mainnet programs**](#what-mainnet-runs) | Real instructions to the deployed programs most mainnet transactions call (PumpSwap, Pump.fun, Phoenix, Meteora, Metaplex and more), run on every runtime |

### Scoreboard

Three runtimes, the same 3,227 signed transactions, compared with Agave 4.3 at mainnet's features (read from
the chain at slot 477,154,135, 4 December 2026). 277 of them are real instructions from mainnet blocks at slot
477,144,123 to the 14 deployed programs most transactions call; 400 drive Lean Escrow. Identical means the
same outcome, error, every byte of every account, program logs and compute units.

| Runtime | Commit | Identical | sBPF | System | SPL Token | Token-2022 | ATA | Lean programs | Lean Escrow | Mainnet programs |
|---|---|---|---|---|---|---|---|---|---|---|
| [Asymmetric Research's Lean model](https://github.com/asymmetric-research/lean-svm) (the spec) | `b74f415` | **3,204 of 3,210 (99.8%)** | 300/300 | 400/400 | 400/400 | 400/400 | 300/300 | 750/750 | 400/400 | 254/260 |
| [Lean Client](https://github.com/MidTermDev/lean-Solana-client) (`leansol tx`) | `25ba439` | **2,856 of 3,115 (91.7%)** | 224/300 | 389/400 | 375/400 | 370/400 | 204/300 | 750/750 | 300/300 | 244/265 |
| [lean-svm-jit](https://github.com/aeyakovenko/lean-svm-jit) (eager / lazy) | `e74f1df` | **3,167 / 3,166 of 3,227 (98.1%)** | 253/300 | 400/400 | 400/400 | 400/400 | 300/300 | 750/750 | 400/400 | 264 / 263 of 277 |

Some cases cannot be given to a runtime's interface and are left out of its total rather than counted against
it. `leansol tx` takes account data as command-line arguments (128 KiB each on Linux) and always reports Unix time
0, so Lean Client skips 12 mainnet instructions with large accounts (Phoenix order books) and the 100 escrow
Reclaim cases, which check a deadline. Asymmetric Research's model refuses a transaction larger than a network
packet, as the network does; the harness's stand-in signers make 17 replayed mainnet transactions that large.

### What it has found

| Runtime | Finding | Status |
|---|---|---|
| lean-svm-jit | Builtin program errors returned undecoded (`InsufficientFunds` as `Custom(25769803776)`) | Fixed upstream ([#3](https://github.com/aeyakovenko/lean-svm-jit/pull/3)) |
| lean-svm-jit | Rent-state transitions not enforced | Fixed upstream ([#4](https://github.com/aeyakovenko/lean-svm-jit/pull/4)) |
| lean-svm-jit | Built-in SPL Token accepted what the real program rejects; writes lost when an instruction names an account twice | Fixed upstream ([#5](https://github.com/aeyakovenko/lean-svm-jit/pull/5)) |
| lean-svm-jit | Token-2022 diverged from the real program | Fixed upstream ([#6](https://github.com/aeyakovenko/lean-svm-jit/issues/6)) |
| lean-svm-jit | System program and Associated Token Account diverged from Agave; Anchor programs that take the ATA program as an account failed with `InvalidProgramExecutable` | Fixed upstream clean-room in `e23d041` (from [#7](https://github.com/aeyakovenko/lean-svm-jit/pull/7)): 400/400 System, 300/300 ATA |
| lean-svm-jit | `sol_log_data` charges compute but never writes the `Program data:` log, so every Anchor event (`emit!`) is lost to anyone reading logs; it also never checks the field pointers. `sol_log_pubkey` logs hex instead of base58. 15 PumpSwap mainnet instructions | Fixed upstream clean-room in `9b0dacd` (from [#9](https://github.com/aeyakovenko/lean-svm-jit/pull/9)) |
| lean-svm-jit | No `Program return:` log when a program sets return data. 22 CBwB3t6H mainnet instructions | Fixed upstream clean-room in `9b0dacd` |
| lean-svm-jit | Lazy mode runs out of memory on a real Phoenix instruction that Agave and eager mode both complete in 155,639 units (3 instructions at `94c5a23`, 1 at `e74f1df`) | Open |
| lean-svm-jit | A CPI privilege escalation is reported as `Custom(8)` / `Custom(5)` instead of `PrivilegeEscalation` (5 FLASHX mainnet instructions) | Fixed upstream clean-room in `9b0dacd` (from [#9](https://github.com/aeyakovenko/lean-svm-jit/pull/9)) |
| lean-svm-jit | Runs the program-input ABI from before slot 473,904,000. Mainnet now maps account data directly and rejects a write past an account's data (`InvalidRealloc`); the JIT commits it | New |
| Lean Client | Post-transaction balance check predates SIMD-0392 (live since slot 443,664,000): an account below the rent minimum may lose lamports but not gain them, and may change owner. Agave enforces the reverse | New |
| Lean Client | Divide-by-zero and other non-memory VM faults charge only the units used; Agave charges the whole budget (`deplete_cu_meter_on_vm_failure`, live since slot 327,888,000) | New |
| Lean Client | `leansol tx` assumes rent of 6,960 lamports a byte; mainnet charges 5,080 since slot 446,256,000. Its feature table also lacks the two SIMD-0437 rent steps | New |
| Lean Client | The stale rent shows up in a real program: on Pump.fun's `SweepCreatorFee`, `leansol tx` moves 627,920 lamports out of a creator vault where Agave logs "Nothing to sweep". With rent at 5,080 it matches Agave exactly | New |
| Lean Client | Compute differs by 420 units in a bonding-curve program (`6Vo3245e…`) on a path that ends in a seeds-constraint error (13 instructions); cause not yet isolated | Investigating |
| Lean Client | `leansol` rejects lamport amounts of 20 digits (10^19 and above), which are valid u64 balances | New |
| Asymmetric Research's model | Compute differs on 6 FLASHX instructions that fail with the same Anchor error on both: Agave reports 17,196 units, the model 62,002 (about 30 more program-address derivations' worth); cause not yet isolated | Investigating |
| leansol (Lean runtime) | Signer and writable flags not merged when an account appears twice | Reported |
| lean-svm | CPI model ignored PDA signer seeds | Already fixed upstream ([lean-svm#9](https://github.com/aeyakovenko/lean-svm/issues/9)) |
| lean-svm | Its own `CompilerRegression` example no longer builds at `11988d8`: a pure loop elsewhere makes the stack check reject an in-bounds `memset` ([compiler hunt](#compiler-hunt)) | Fixed upstream in [`d22fbf9`](https://github.com/aeyakovenko/lean-svm/commit/d22fbf9) ([lean-svm#61](https://github.com/aeyakovenko/lean-svm/issues/61)) |
| lean-svm | The CPI model has no SPL Token `SetAuthority`: revoking mint authority works on chain and fails in the Lean definition | Added upstream in [`9ce5fc0`](https://github.com/aeyakovenko/lean-svm/commit/9ce5fc0) ([lean-svm#62](https://github.com/aeyakovenko/lean-svm/issues/62)). Rechecked: the fix zeroes the old key when an authority is revoked, where SPL Token keeps it (20 of 20 cases differ in bytes). Reported: [lean-svm#67](https://github.com/aeyakovenko/lean-svm/issues/67) |
| lean-svm | The CPI model lets a program continue after a failed CPI, which aborts the instruction on Agave | Fixed upstream in [`2478381`](https://github.com/aeyakovenko/lean-svm/commit/2478381) ([lean-svm#63](https://github.com/aeyakovenko/lean-svm/issues/63)). Rechecked: 20 of 20 cases now agree |

Details and reproducers: [watchtower/FINDINGS.md](watchtower/FINDINGS.md). The score says how often a runtime
matches Agave; the **security lens** ([watchtower/SECURITY.md](watchtower/SECURITY.md), `node
watchtower/security.mjs`, and the per-commit banner on the Watchtower dashboard) says how much each *mismatch*
matters — separating the divergences where a runtime commits a transaction mainnet rejects, or two runtimes
commit different state (critical), from error-string and compute-unit differences (benign). Today: lean-svm-jit
`e74f1df` 34 critical + 1 DoS, Lean Client `f09ab42` 71 critical, Asymmetric Research's model 0.

Lean Client is also ahead of the reference LiteSVM release: it already runs mainnet's new program-input ABI
(`virtual_address_space_adjustments`, `account_data_direct_mapping`, `direct_account_pointers_in_program_input`).
Watchtower found this when Lean Client's sBPF results were right and LiteSVM 0.18.2's were stale. That is why
the reference now reads its features from the chain.

## Watchtower

Watchtower is a public, per-commit conformance record for Solana runtimes. The same transaction should produce
byte-identical results on every runtime. Watchtower checks each new commit of each tracked runtime against the
reference and publishes a score per commit, with a reproducer for every divergence.

### The reference

Agave 4.3's program runtime (through LiteSVM 0.18.2), running the real SPL Token (p-token), Token-2022 and
Associated Token Account programs, **with mainnet's features as they are live on chain**.
`node watchtower/mainnet-features.mjs` reads every Agave 4.3 feature account from mainnet-beta and writes
`watchtower/reference/mainnet-features.json`. Any feature that is live on mainnet but off in the LiteSVM release
is turned on for the reference. At slot 477,131,709 that was four runtime features, all activated in the last
three weeks: `virtual_address_space_adjustments`, `account_data_direct_mapping`,
`direct_account_pointers_in_program_input` and `enable_sha512_syscall`. One feature works the other way:
LiteSVM installs p-token as SPL Token (`replace_spl_token_with_p_token`), which mainnet has not turned on yet.
Every runtime gets the same program ELF, so the token suites check the runtime, not which token program it runs.

### Tracked runtimes

`watchtower/targets.json` lists them; each names an adapter in `watchtower/adapters/<adapter>/`.

| Runtime | Adapter | How it is driven |
|---|---|---|
| [lean-svm-jit](https://github.com/aeyakovenko/lean-svm-jit) | `lean-svm-jit` | A Rust conformance runner is copied into the checked-out commit as an integration test, so it builds against that exact commit. Checked in eager and lazy compilation modes |
| [Lean Client](https://github.com/MidTermDev/lean-Solana-client) | `lean-client` | `leansol` is built at the checked-out commit (Linux; through WSL on Windows). Every case is replayed as its signed wire transaction with `leansol tx`, with the accounts before and the programs it calls |
| [Asymmetric Research's Lean model](https://github.com/asymmetric-research/lean-svm) | `ar-lean-svm` | A small Lean driver ([`WatchtowerDriver.lean`](watchtower/adapters/ar-lean-svm/WatchtowerDriver.lean)) is built into the checked-out commit. Each signed wire transaction is authenticated and parsed by the model (`Svm.Wire.verify`) and run by its specification, `Svm.executeTxn`, against the same accounts, programs, sysvars and mainnet features. Built with Lean 4.36 here; the repository pins a nightly, which only its executable refinements (`Svm.Exec`) need |

The corpus is exported once from the reference with the exact signed transactions, accounts and programs. Any
runtime that can apply a signed transaction can therefore be checked: a new target needs only an adapter that
replays `cases.jsonl` and writes the same JSON.

### Compared per case

Outcome, decoded error, every byte of every account, program logs and exact compute units. Runtime-specific
error spellings are mapped onto Agave's (a VM access violation is Agave's `ProgramFailedToComplete`), and the raw
error is kept in every reproducer. `leansol tx` does not print return data, so `Program return:` lines are left
out of Lean Client's comparison. Asymmetric Research's model does not record program logs, so they are not
compared for it, and it reports `InsufficientFundsForRent` without the account index.

### Corpus, seeded and deterministic

| Suite | What it covers |
|---|---|
| `sbpf` | Generated sBPF v3 programs: long ALU and memory sequences, bounded loops, branches, stores just past the end of account data, `memset`/`memcpy`/`memmove`/`memcmp` and logging syscalls, custom and builtin return codes |
| `system` | System program: CreateAccount, Assign, Transfer, Allocate and the WithSeed variants, with rent-edge balances, existing accounts and missing signatures |
| `spl-token`, `token-2022` | 13 token instruction variants over random mints and token accounts: wrong mints, frozen and uninitialized accounts, delegates, wrapped SOL, close authorities |
| `ata` | Associated Token Account Create and CreateIdempotent with derived and wrong addresses, existing accounts, both token programs |
| `programs` | Every `.so` in `watchtower/corpus/` with generic inputs; ships with five Lean-compiled lean-svm examples |
| `mainnet` | Real instructions from recent mainnet blocks to the most-called deployed programs, on the current state of every account they name ([below](#what-mainnet-runs)) |

### What mainnet runs

Built-in programs (System, Token, Token-2022, ATA, Memo) are the whole of only about 6% of mainnet
transactions; the rest call deployed programs. `node watchtower/mainnet-programs.mjs` reads recent finalized
blocks, ranks the deployed programs by how many transactions call them, and keeps up to 20 real top-level
instructions to each of the top 15, chosen across their instruction kinds. It records:

- the exact instruction data and account list;
- the current state of every account named, from the chain;
- the ELF of every program the instruction can reach (loader v2, v3 and v4 programs are read from the chain).

Nobody can sign as the original wallets, so each signer is replaced by a keypair Watchtower holds, and its
public key is swapped inside every account's data too, so authority checks still line up. Accounts hold today's
state rather than the state at that slot, so an instruction may now fail (a slippage check, a stale price) where
it succeeded on chain. Every runtime still gets the same inputs, so they must still agree. The snapshot in
`watchtower/reference/mainnet-programs.json` lists the programs, their share of transactions and the SHA-256 of
each ELF. A JIT engine runs each mainnet case in a child process, so a crash is recorded as that engine's result.

### Run it

```
node watchtower/mainnet-features.mjs      # refresh the reference's feature set from mainnet-beta
node watchtower/mainnet-programs.mjs      # snapshot real instructions to the most-called mainnet programs
node watchtower/watch.mjs                 # check the latest commit of every target (new commits only after that)
node watchtower/watch.mjs --target lean-client --commit origin/main
node watchtower/watch.mjs --last 8        # also check recent commits not yet checked
node watchtower/watch.mjs --interval 15   # keep watching; poll every 15 minutes
node watchtower/check-program.mjs my_program.so   # bring your own program
```

Results go to `watchtower/results/` (an index plus one JSON per commit) and appear in the **Watchtower** view.
`npm run build:web` includes them in the static site, so committing results publishes them. Watchtower only checks
while it runs; started from a workstation, it watches while that machine is on.

In the Watchtower view, open a divergence to use **Case Desk**. It copies the command that reruns the pinned
commit's suite, downloads a report with the first recorded case and both outcomes, and copies a link that opens
the same finding. A report is diagnostic evidence; it is not a standalone single-instruction fixture. Mainnet
cases retain Watchtower's stand-in signers and recorded account inputs rather than the historical chain state.

The **Bring your own program** panel accepts a compiled Solana sBPF `.so` in the local edition. Quick mode runs
150 generated instruction/account cases; full mode runs 750. It compares Agave with lean-svm-jit eager and
lazy, shows the identical counts and first finding groups, and downloads the complete JSON result. The local
server saves the uploaded binary and result under ignored `watchtower/.work/program-check/`. The hosted page
explains how to run the CLI because Vercel does not contain the native runtimes.

### Replay one transaction fixture

The local Watchtower now accepts a `lean-lab/replay-1` JSON fixture: one instruction, its ordered account
metas, the initial state of those accounts, and optional sBPF ELF binaries encoded as base64. Use **Load
example** for a System transfer at a rent boundary, or import your own JSON. The same case runs against the
Agave based LiteSVM reference, lean-svm-jit (eager and lazy), Lean Client, and Asymmetric Research's Lean
model. The result shows outcomes and differences by runtime and records each checked commit. It can be
downloaded as JSON.

```sh
node watchtower/replay.mjs watchtower/fixtures/system-transfer.json --output replay-result.json
```

**Download regression test** saves the fixture together with the current divergence signatures. Run it
again after a runtime update with `node watchtower/replay.mjs lean-lab-regression.json --check`. This exits
nonzero when a new behavior group appears; an existing difference may disappear when fixed. For CI, check
out the desired runtime revisions first, then run that command. Runtime revisions are recorded in the result.

Signer keys are replaced with deterministic stand-ins, including occurrences inside account data, so
Lean Lab can sign the transaction. The recorded slot is applied to the reference Clock, but this is a
newly signed transaction against the imported account snapshot, **not** the original mainnet signature or
historical chain state. A complete fixture must supply any external program binaries it calls. The
hosted Vercel preview shows instructions; native replay runs locally.

## Lean Escrow

A program people can use, built the way Lean Lab says programs should be: written in Lean, proved in
Lean, compiled by lean-svm, and checked on every runtime before anyone relies on it.

A payer locks SOL for a payee until a deadline. Only the payer can release it to the payee; only the payee
can refund it; after the deadline the payer can take it back. It can only ever go to the two parties written
into the escrow when it was opened. Source: [`escrow/Escrow.lean`](escrow/Escrow.lean).

| Instruction | Signer | Effect |
|---|---|---|
| Open | payer | records payer, payee, amount and deadline in an escrow account the payer created and funded in the same transaction |
| Release | payer | the payee gets the amount, the payer gets the rest (the rent) back, the escrow is closed |
| Refund | payee | the payer gets everything back, the escrow is closed |
| Reclaim | payer, after the deadline | the payer gets everything back, the escrow is closed |

**Proved** (kernel-checked, no `sorry`; built against lean-svm `main` at `1294084` every theorem depends only
on `propext`, `Classical.choice` and `Quot.sound`):

| Theorem | Statement |
|---|---|
| `release_requires_payer_signature` | Without the payer's signature, Release fails with `MissingRequiredSignature` and changes nothing |
| `refund_requires_payee_signature` | Without the payee's signature, Refund fails and changes nothing |
| `reclaim_requires_payer_signature` | Without the payer's signature, Reclaim fails and changes nothing |
| `pay_moves_exactly_amount` | Paying the payee moves exactly the amount: the escrow loses it and the payee gains it |
| `drain_empties_and_conserves` | Closing leaves the escrow at 0 and the recipient with both balances: no lamport is created or lost |
| `drain_rejects_overflow` | A close that would overflow the recipient fails with `ArithmeticOverflow` and changes nothing |

They are statements about the program's own functions over lean-svm's model of its memory
(`SolanaM.runEntry`); lean-svm's certified compiler relates that model to the emitted sBPF. That only the
recorded parties can receive funds, and the deadline, are enforced in code and exercised by Watchtower, not proved.

**Compiled:** 4,040 bytes of sBPF v3, no heap, SHA-256 `902c83e4fff984eaed6c964358735fa7f27daf746edcd46d78e3652ff8f42789`
(the same bytes from lean-svm `0b534f9` and `main`).

**Checked on every runtime:** Watchtower's `escrow` suite runs 400 directed scenarios (every instruction with right
and wrong signers, parties, deadlines, funding, ownership and state; 107 of them succeed) on each tracked runtime.

**Live on devnet:** program [`92yqF1QUpzayeS19x321owfvxamvhySxJbmzDvdzfEEr`](https://explorer.solana.com/address/92yqF1QUpzayeS19x321owfvxamvhySxJbmzDvdzfEEr?cluster=devnet).
`node escrow/devnet-test.mjs` passes 11 of 11 checks there with real transactions: open; release refused for a stranger,
paying the payee exactly the amount and closing; refund refused for the payer, returning everything; release to a
different payee refused; reclaim refused before the deadline and closing after it.

**Use it:** the **Escrow** view of the site connects a Solana wallet on devnet (Wallet Standard: Phantom, Solflare,
Backpack), locks SOL for any address, and lists your open escrows with Release, Refund and Reclaim.
`node escrow/deploy.mjs` deploys it with the upgradeable loader and `node escrow/devnet-test.mjs` runs every path
on devnet with real transactions. Neither needs the Solana CLI.

## Workbench

A localhost workbench for editing, compiling and comparing Lean Solana programs. It builds on aeyakovenko/lean-svm and MidTermDev's Lean runtime.

### Web preview

`npm run build:web` creates `web/` for static hosting on Vercel. It lets visitors inspect the bundled Counter and Vault source, change scenario inputs, run the browser reference model, review theorem descriptions and browse upstream commits. The hosted page labels these results as a reference model. Native Lean compilation, theorem auditing and runtime comparison require the local workbench below and are not claimed by the web preview.

### Start

On Windows, `./Start-LeanLab.ps1` starts the app in the background. Alternatively, run `npm start` in this directory, then open http://127.0.0.1:4317. Node.js 20 or newer is required. The web server has no npm dependencies and binds to localhost only.

This workstation uses `toolchain.local.json` for its installed tools. Lean and leansol run inside the isolated **LeanLab** WSL distribution. The LiteSVM and lean-svm-jit adapters run on Windows. Existing WSL distributions are unchanged.

### Use

1. Choose Counter or Vault and a scenario.
2. Keep **Native · 3 engines** selected and click **Build & run**. The app compiles the current source if needed, then executes the same binary and instruction independently in leansol, LiteSVM and both eager and lazy modes of lean-svm-jit when the runners are connected.
3. Inspect state changes and runtime comparison. Rejected executions are recorded too. Equal results in one scenario are not a proof that the engines are equivalent.
4. Open **Build output** for compiler diagnostics, IR, assembly, binary SHA-256, theorem axiom audit, and a downloadable `.so` file.
5. Export a report or revisit saved scenarios in Run history. Drafts and the last 50 reports are stored in this browser.

**Upstream** shows a dated snapshot of recent `aeyakovenko/lean-svm` commits, a commit replay, and a path map of the pinned checkout. **Refresh from GitHub** requests current public commits from the browser; if unavailable, the dated snapshot remains visible. Title-based area tags are navigation aids, not verification results. The evidence panel reports only checks performed in this local session against the pinned checkout. It does not re-check every upstream commit.

The source must retain `Examples.Counter.entrypoint` or `Examples.Vault.entrypoint` and use the corresponding account/instruction layout. The workbench does not infer an arbitrary program's ABI.

The alternative **Reference model** uses exact JavaScript BigInt arithmetic to explain the bundled examples. It does not execute Lean, measure compute units, or check proofs. Source edits disable that mode until the bundled source is restored.

### What is compared

The adapters compare outcome, normalized program error, program logs, and each supplied account's existence, lamports, full data bytes and owner. All connected engines receive the same sBPF binary, account aliases, signer/writable flags and instruction bytes. SHA-256 hashes identify the source and binary.

An exact-balance vault withdrawal is a useful boundary case. With 10,000,000 lamports in the vault and 2,000,000 at the destination, withdrawing exactly 10,000,000 succeeds in all three engines (four execution paths) and leaves the destination at 12,000,000. The single-instruction leansol runner and both lean-svm-jit modes report a zero-lamport vault with its original data and owner; LiteSVM reports that account as absent after the transaction. Lean Lab shows this as a state difference. Withdrawing 10,000,001 instead is rejected by all four paths, and all preserve the initial balances. Both JIT modes return the same raw error code, which differs from Lean/LiteSVM's error and is shown rather than silently equated. `node tests/vault-boundary.mjs` reproduces these results against a running local server.

Measured compute units are displayed independently rather than included in agreement. LiteSVM includes Agave's transaction/runtime checks; leansol's runner processes a single instruction. The JIT adapter uses the pinned lean-svm-jit SVM transaction engine in `Eager` and `OnTheFly` (lazy) modes. On Windows, both modes execute emitted x86-64 bytes through the repo's software executor; the hardware JIT path requires x86-64 Unix. These Windows checks establish mode behavior through that executor, not native hardware JIT performance. Fees, separate fee payers, signature cryptography, consensus, networking and RPC are outside the comparison. Signature verification is disabled in the test adapters to exercise supplied signer flags without wallets. No transactions are sent to a network.

A build checks the submitted Lean module. The axiom audit runs Lean's `#print axioms` on top-level theorems found in the example namespace. Read the exact theorem statement and assumptions: compilation is not evidence that all desired properties are proved, and dependencies may include axioms. The audit is scoped to those reported theorems, not every declaration in the environment.

### Toolchain and reproduction

`toolchain.local.json` contains executable paths and the WSL distribution name. Environment variables override it:

- `LEAN_LAB_WSL`: optional distribution used for Lean and leansol.
- `LEAN_LAKE`: absolute path to `lake` (Linux path when using WSL).
- `LEAN_SVM_ROOT`: compiler repository on the server filesystem.
- `LEANSOL_BIN`: the patched leansol executable (Linux path when using WSL).
- `LEAN_LAB_AGAVE_RUNNER`: the independent adapter executable on the server host.
- `LEAN_LAB_JIT_RUNNER`: optional lean-svm-jit adapter executable; defaults to `native/target/release/lean-lab-jit[.exe]`.
- `PORT`: localhost port, default 4317.

Lean version: **4.36.0**. Compiler checkout: `0b534f9df7dbb53c39579a1c89f827b26ae20e42`. Runtime checkout: `323f9db1818cc2d129eab41e9fc7151eed3f4170`. LiteSVM: **0.18.2**. lean-svm-jit is pinned to `b79f99d70fb4cae7ef5e65d4f244b7387f384a52`; Cargo.lock pins its transitive dependencies. Build both adapters using `cargo +1.97.1 build --release --locked --manifest-path native/Cargo.toml`.

The runtime checkout has the small `native/leansol-report.patch` applied: it emits full account ownership/state for comparison and correctly accepts UInt64 inputs through 18446744073709551615. Apply that patch to the pinned runtime checkout, then run its standard `make` build on Linux x86-64. The patch does not change VM execution semantics.

The server creates uniquely named Lean modules and compiled artifacts in the compiler checkout. Build IDs and the source cache last for the server session; restarting requires building again. An unchanged source can reuse its build within a session. Build output is limited to 2 MB and processes have timeouts.

Lean elaboration can execute code. Use this local app with source you trust: compilation is not an untrusted-code sandbox. The server rejects foreign origins and non-local Host headers. Do not expose it publicly.

### Validation

`npm test` runs reference-model, report-comparison and fuzzer tests. `node tests/native-integration.mjs` exercises the running server with actual compilation, all bundled presets, an edited-source execution, stale-build rejection and a compiler failure. It writes a local, untracked `validation.json` containing the native reports, including any actual runtime differences.

Verified on this workstation: 24 unit tests, including the fuzzer's serializer, error decoding, comparison and classification; 11 bundled native scenarios plus an edited-source scenario. The two original engines match on compared fields except for the documented exact-balance account lifecycle difference. Eager and lazy JIT modes matched on outcome, normalized error, program logs, account state and measured compute units in all 12 runs. Both modes match leansol on outcome, program logs and supplied account state for the bundled scenarios; their raw error values differ on rejected executions. Stale-source rejection, invalid-source diagnostics, binary-download hash, and desktop/phone layout checks were also exercised. Full native reports are in the generated local `validation.json`. Counter compiled to 1,256 bytes and Vault to 1,952 bytes. The theorem audits report native `bv_decide` axiom dependencies in addition to Lean logical axioms; no zero-axiom claim is made.

### Third engine, two modes

[`aeyakovenko/lean-svm-jit`](https://github.com/aeyakovenko/lean-svm-jit) is a separate sBPF-to-x86-64 JIT and LiteSVM-compatible runtime. Lean Lab calls its pinned Rust SVM engine through `native/src/bin/lean-lab-jit.rs` twice per scenario: once with `JitMode::Eager`, once with `JitMode::OnTheFly`. Reports label the mode and execution backend. Its proof claims belong to the upstream repo; this integration does not independently check them or establish engine equivalence. A repeated-program cache and native Linux x86-64 performance comparison remain future experiments.

## Differential fuzzer

The **Fuzzer** view, or `node fuzz.mjs <Program> [cases] [seed]` against a running server, generates account sets and instruction bytes biased toward boundaries: 0, 1, 2^32, 2^63, UInt64 max, exact balances, truncated or extended data, wrong owners, flipped signer/writable flags, missing and duplicated accounts. Programs: Counter, Vault, CompilerRegression, HashCheck and Amm from lean-svm. Each case runs five ways:

| Engine | What it executes |
|---|---|
| Lean spec | The program's own `entrypoint` definition, evaluated in Lean with `SolanaM.runEntry` over the exact serialized input buffer. This is the object the theorems are stated about; no compiler is involved. |
| leansol | The compiled sBPF binary in the Lean runtime |
| LiteSVM | The same binary in Agave 4.3.2 |
| JIT eager / JIT lazy | The same binary in lean-svm-jit, both modes |

`fuzz/abi.mjs` builds the input buffer byte for byte as Agave's aligned serializer does (duplicate markers, merged signer/writable flags, 10 KiB realloc padding), so the Lean spec sees the same bytes the VM sees. Account names that are base58 addresses (such as the SPL Token program IDs) are used as-is by every engine. The Lean oracle evaluates hundreds of cases per `lake env lean --run` call.

Outcome, decoded error, program logs and per-account state (exists, lamports, data, owner) are compared across all engines, plus eager-versus-lazy compute units. The Lean model does not roll back writes on failure, so its account state is compared only on success. Bytes a program copies from the Clock sysvar are not compared, because each runtime starts with a different default clock. Every disagreement is described by which engines split on which fields; cases with the same description form one finding, and each new finding is greedily shrunk to a minimal reproducer. Already-understood differences are tagged with an explanation rather than hidden. Campaigns are deterministic for a given seed and are saved in `fuzz-results/`.

**Fuzzing another lean-svm revision.** Run a second server against another checkout, for example the latest lean-svm `main` in a git worktree:

```
PORT=4318 LEAN_SVM_ROOT=/path/to/lean-svm-main LEAN_LAB_RESULTS_DIR=fuzz-results/main node server.mjs
LEAN_LAB_BASE=http://127.0.0.1:4318 LEAN_LAB_EXAMPLES=/path/to/lean-svm-main/Examples node fuzz.mjs CompilerRegression 800
```

`LEAN_LAB_CERTIFY=1` builds with `--certify`. The oracle detects model features (such as `callerProgramId` for PDA signer checks) from the checkout, and results record the lean-svm revision.

### Compiler hunt

`node fuzz/hunt.mjs <Program> [cases] [seed]` needs no server. It builds the program twice from one lean-svm checkout (`LEAN_SVM_ROOT`), once with `lean-svm build --certify` and once with the default build, which adds the unverified peephole pass. Each case then runs three ways: the Lean definition (`SolanaM.runEntry`), the certified binary in LiteSVM, and the default binary in LiteSVM. The Lean definition against the certified binary checks the certified pipeline and the model together; the two binaries against each other check the peephole pass. Results go to `fuzz-results/hunt/` with the lean-svm commit and both binaries' hashes.

Programs: the lean-svm examples above, and BoundLaunch, [LeanPad](https://github.com/Akixama/leanpad)'s launchpad program (`fuzz/boundlaunch.mjs`), whose cases are real curve states (fresh, mid-curve, graduated, migrated) with their mint and token accounts and SPL Token CPIs signed by a program address. `fuzz/cpi-repros.mjs` holds the cases for the two small CPI programs below, and `fuzz/repros/` their Lean sources; copy one into lean-svm's `Examples/` to run it.

At lean-svm `11988d8` (December 10, 2026):

| Program | Cases | Certified vs default binary | Lean definition vs binaries |
|---|---|---|---|
| Counter | 300 | Identical | Identical |
| HashCheck | 300 | Identical | Identical |
| Vault | 300 | Identical | Only zero-lamport and rent differences (known runner and model limits) |
| Amm | 300 | Identical | Only zero-lamport differences |
| BoundLaunch | 300 | Identical | 15 differ: SPL Token `SetAuthority` and failed CPIs (findings below) |
| CompilerRegression | | Does not build | lean-svm's own regression example is rejected by the compiler (finding below) |

**Math library.** `node fuzz/math-lib.mjs [cases] [seed]` evaluates `LeanSVM.Math.isqrt64`, `mulDiv64` and `mulDiv64Ceil` in Lean, as programs call them, against exact BigInt arithmetic. Inputs sit at perfect-square boundaries, the 32-bit fast-path cutoff and the 128-bit overflow boundary.

**SPL Token.** The same differential approach, applied to lean-svm-jit's built-in SPL Token program against the real one, found the largest set of runtime bugs. That fuzzer runs in-process in Rust and ships with the fix in [aeyakovenko/lean-svm-jit#5](https://github.com/aeyakovenko/lean-svm-jit/pull/5) (`tests/spl_token_differential.rs`).

### Findings

| Finding | Evidence | Status |
|---|---|---|
| lean-svm-jit returns builtin program errors undecoded, e.g. `InsufficientFunds` as `Custom(25769803776)` | Most rejected cases in every campaign | Fix: [lean-svm-jit#3](https://github.com/aeyakovenko/lean-svm-jit/pull/3) |
| lean-svm-jit does not enforce Agave's rent-state transitions. A transfer leaving an account with 1 to 650,239 lamports is rejected by Agave (`InsufficientFundsForRent`) and accepted by the JIT. Minimal case: a vault with 7 lamports transfers 6 | 44 of 1,000 Vault cases; 32 of 600 against lean-svm `main` | Fix: [lean-svm-jit#4](https://github.com/aeyakovenko/lean-svm-jit/pull/4) |
| lean-svm-jit's built-in SPL Token program accepts what p-token rejects: `MintTo` into another mint's account, `TransferChecked` with the wrong mint, `CloseAccount` bypassing the close authority, burns from frozen accounts. Also stale delegates, wrapped SOL without lamports, and missing Approve/Revoke/Freeze/Thaw | 787 of 3,000 random token cases matched before; 20,000 of 20,000 after | Fix: [lean-svm-jit#5](https://github.com/aeyakovenko/lean-svm-jit/pull/5) |
| lean-svm-jit loses writes when an instruction names an account twice. `CloseAccount` to the owner who also signs destroyed the rent | SPL Token fuzzer | Fix: [lean-svm-jit#5](https://github.com/aeyakovenko/lean-svm-jit/pull/5) |
| lean-svm's CPI model ignored PDA signer seeds; all runtimes reject invalid seeds | 18 of 1,500 Amm cases on the pinned checkout | Already fixed upstream as [lean-svm#9](https://github.com/aeyakovenko/lean-svm/issues/9) |
| leansol does not merge signer/writable flags when the same account appears twice. A counter passed once writable and once as signer may reset; leansol rejects with `MissingRequiredSignature` | 4 of 500 Counter cases | leansol (MidTermDev runtime) |
| lean-svm's CPI model has no SPL Token `SetAuthority`. A program that revokes a mint's authority succeeds on chain and fails in its own Lean definition with `Custom(1)`, so no theorem about that definition describes it. Every launchpad that renounces minting does this | 8 of 300 BoundLaunch cases; 20 of 20 for a one-CPI program ([`HuntSetAuth`](fuzz/repros/HuntSetAuth.lean)) | Added upstream in [`9ce5fc0`](https://github.com/aeyakovenko/lean-svm/commit/9ce5fc0) ([lean-svm#62](https://github.com/aeyakovenko/lean-svm/issues/62)). Rerun at `9ce5fc0`: every case now succeeds, but revoking writes 36 zero bytes where SPL Token's `pack_coption_key` writes only the 4-byte tag and keeps the old key, so the mint bytes differ in 20 of 20 cases and 8 of 300 BoundLaunch cases ([results](fuzz-results/hunt-9ce5fc0)). Reported: [lean-svm#67](https://github.com/aeyakovenko/lean-svm/issues/67) |
| lean-svm's CPI model lets a program recover from a failed CPI. On Agave a failed SPL Token transfer aborts the instruction; in the model the caller gets `rc = 1`, continues and succeeds. A program that ignores the code is proved to succeed where the chain refuses it | 7 of 300 BoundLaunch cases; 11 of 11 overdrafts for a one-CPI program ([`HuntCpiFail`](fuzz/repros/HuntCpiFail.lean)) | Fixed upstream in [`2478381`](https://github.com/aeyakovenko/lean-svm/commit/2478381) ([lean-svm#63](https://github.com/aeyakovenko/lean-svm/issues/63)). Rerun at `9ce5fc0`: 20 of 20 cases agree ([results](fuzz-results/hunt-9ce5fc0)) |
| lean-svm's own `CompilerRegression` example no longer builds, with or without `--certify`. A pure loop over `Option UInt64` elsewhere in the entrypoint makes the stack check reject a 32-byte `memset` into a 32-byte `stackAlloc` buffer as "not provably inside its stackAlloc buffer". Reduced from 505 lines to 51 ([`HuntStackRepro.lean`](fuzz/repros/HuntStackRepro.lean)). Likely the same family as [lean-svm#53](https://github.com/aeyakovenko/lean-svm/issues/53) | lean-svm's example at `11988d8` | Fixed upstream in [`d22fbf9`](https://github.com/aeyakovenko/lean-svm/commit/d22fbf9) ([lean-svm#61](https://github.com/aeyakovenko/lean-svm/issues/61)) |
What held up:

- **Compiler.** In no campaign did a Lean definition and its compiled binary disagree about the program's own checks and state changes. That covers 500 CompilerRegression cases on the pinned checkout and 800 on lean-svm `main` (UInt32 wraparound, division by zero, VRange folding, inline `memset`, multi-register `Option`/`Except`/struct values through outlined helpers and loops), plus 500 HashCheck, 2,500 Counter and Vault, and 2,300 Amm cases.
- **Compute units.** At the compute-budget boundary leansol, LiteSVM and both JIT modes stop at the same instruction: 19,950 loop iterations complete in 199,994 CUs and 19,951 fail in all four.
- **Math library.** 300,000 `isqrt64`, `mulDiv64` and `mulDiv64Ceil` cases match exact arithmetic.

Known differences, labeled in the results:

- LiteSVM removes accounts left with zero lamports, while single-instruction runners keep them.
- A generated zero-lamport input account that still has data or a program owner (a state that cannot exist on chain) is loaded by Agave as an empty system account.
- The Lean model has no compute meter.
- Cross-program calls into SPL Token fail differently in each runner once a program's own checks pass, because the harness does not install the callee programs or token accounts.
- The lean-svm `main` model reports a rejected CPI to the program as a return code, where runtimes abort; all engines still reject.

Scope: the bundled lean-svm examples. Agreement across engines on generated cases is evidence, not a proof of equivalence. The Lean spec models the program, not runtime policies such as rent, fees or account cleanup, so a disagreement between it and Agave on those policies is expected and labeled.

## Attribution

Counter, Vault and the other bundled examples originate from [aeyakovenko/lean-svm](https://github.com/aeyakovenko/lean-svm), Apache-2.0; its license is included in `public/examples`. The native Lean runtime is [MidTermDev/lean-Solana-client](https://github.com/MidTermDev/lean-Solana-client), MIT. LiteSVM is an independent Agave-based testing runtime. This project is not affiliated with those authors.

Fonts load from Google Fonts with system fallbacks. Scenarios and reports stay in the visitor's browser. No wallet connection or network transaction occurs.

Visual polish follows the [unslop skill by Damir Sokolovsky](https://x.com/heydamir), CC BY 4.0.


The dark interface and execution motion were designed after studying Noxmint and Salvo as visual references. The execution rail reflects actual build and runtime states; reduced-motion preferences disable entrance and transition animation.


The signature illustration is an original diagram of the local execution path: one Lean source, one binary, three engines with two JIT modes, and a field comparison. Its statuses update from actual runs. Counter and Vault result visuals use measured post-state; they are not decorative sample data.

