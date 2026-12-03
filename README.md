# Lean Lab

A localhost workbench for editing, compiling and comparing Lean Solana programs. It builds on aeyakovenko/lean-svm and MidTermDev's Lean runtime; it is a developer tool, not a validator or a new AMM.

## Web preview

`npm run build:web` creates `web/` for static hosting on Vercel. It lets visitors inspect the bundled Counter and Vault source, change scenario inputs, run the browser reference model, review theorem descriptions and browse upstream commits. The hosted page labels these results as a reference model. Native Lean compilation, theorem auditing and runtime comparison require the local workbench below and are not claimed by the web preview.

## Start

On Windows, `./Start-LeanLab.ps1` starts the app in the background. Alternatively, run `npm start` in this directory, then open http://127.0.0.1:4317. Node.js 20 or newer is required. The web server has no npm dependencies and binds to localhost only.

This workstation uses `toolchain.local.json` for its installed tools. Lean and leansol run inside the isolated **LeanLab** WSL distribution. The LiteSVM and lean-svm-jit adapters run on Windows. Existing WSL distributions are unchanged.

## Use

1. Choose Counter or Vault and a scenario.
2. Keep **Native · 3 engines** selected and click **Build & run**. The app compiles the current source if needed, then executes the same binary and instruction independently in leansol, LiteSVM and both eager and lazy modes of lean-svm-jit when the runners are connected.
3. Inspect state changes and runtime comparison. Rejected executions are recorded too. Equal results in one scenario are not a proof that the engines are equivalent.
4. Open **Build output** for compiler diagnostics, IR, assembly, binary SHA-256, theorem axiom audit, and a downloadable `.so` file.
5. Export a report or revisit saved scenarios in Run history. Drafts and the last 50 reports are stored in this browser.

**Upstream** shows a dated snapshot of recent `aeyakovenko/lean-svm` commits, a commit replay, and a path map of the pinned checkout. **Refresh from GitHub** requests current public commits from the browser; if unavailable, the dated snapshot remains visible. Title-based area tags are navigation aids, not verification results. The evidence panel reports only checks performed in this local session against the pinned checkout. It does not re-check every upstream commit.

The source must retain `Examples.Counter.entrypoint` or `Examples.Vault.entrypoint` and use the corresponding account/instruction layout. The workbench does not infer an arbitrary program's ABI.

The alternative **Reference model** uses exact JavaScript BigInt arithmetic to explain the bundled examples. It does not execute Lean, measure compute units, or check proofs. Source edits disable that mode until the bundled source is restored.

## What is compared

The adapters compare outcome, normalized program error, program logs, and each supplied account's existence, lamports, full data bytes and owner. All connected engines receive the same sBPF binary, account aliases, signer/writable flags and instruction bytes. SHA-256 hashes identify the source and binary.

An exact-balance vault withdrawal is a useful boundary case. With 10,000,000 lamports in the vault and 2,000,000 at the destination, withdrawing exactly 10,000,000 succeeds in all three engines (four execution paths) and leaves the destination at 12,000,000. The single-instruction leansol runner and both lean-svm-jit modes report a zero-lamport vault with its original data and owner; LiteSVM reports that account as absent after the transaction. Lean Lab shows this as a state difference. Withdrawing 10,000,001 instead is rejected by all four paths, and all preserve the initial balances. Both JIT modes return the same raw error code, which differs from Lean/LiteSVM's error and is shown rather than silently equated. `node tests/vault-boundary.mjs` reproduces these results against a running local server.

Measured compute units are displayed independently rather than included in agreement. LiteSVM includes Agave's transaction/runtime checks; leansol's runner processes a single instruction. The JIT adapter uses the pinned lean-svm-jit SVM transaction engine in `Eager` and `OnTheFly` (lazy) modes. On Windows, both modes execute emitted x86-64 bytes through the repo's software executor; the hardware JIT path requires x86-64 Unix. These Windows checks establish mode behavior through that executor, not native hardware JIT performance. Fees, separate fee payers, signature cryptography, consensus, networking and RPC are outside the comparison. Signature verification is disabled in the test adapters to exercise supplied signer flags without wallets. No transactions are sent to a network.

A build checks the submitted Lean module. The axiom audit runs Lean's `#print axioms` on top-level theorems found in the example namespace. Read the exact theorem statement and assumptions: compilation is not evidence that all desired properties are proved, and dependencies may include axioms. The audit is scoped to those reported theorems, not every declaration in the environment.

## Toolchain and reproduction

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

## Validation

`npm test` runs reference-model, report-comparison and fuzzer tests. `node tests/native-integration.mjs` exercises the running server with actual compilation, all bundled presets, an edited-source execution, stale-build rejection and a compiler failure. It writes a local, untracked `validation.json` containing the native reports, including any actual runtime differences.

Verified on this workstation: 24 unit tests, including the fuzzer's serializer, error decoding, comparison and classification; 11 bundled native scenarios plus an edited-source scenario. The two original engines match on compared fields except for the documented exact-balance account lifecycle difference. Eager and lazy JIT modes matched on outcome, normalized error, program logs, account state and measured compute units in all 12 runs. Both modes match leansol on outcome, program logs and supplied account state for the bundled scenarios; their raw error values differ on rejected executions. Stale-source rejection, invalid-source diagnostics, binary-download hash, and desktop/phone layout checks were also exercised. Full native reports are in the generated local `validation.json`. Counter compiled to 1,256 bytes and Vault to 1,952 bytes. The theorem audits report native `bv_decide` axiom dependencies in addition to Lean logical axioms; no zero-axiom claim is made.

## Third engine, two modes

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

## Watchtower

Watchtower is a public, per-commit conformance record for Solana runtimes. The same transaction should produce byte-identical results on every runtime. Watchtower checks each new commit of each tracked runtime against a reference and publishes a score per commit, with a reproducer for every divergence.

- **Reference:** LiteSVM 0.18.2 (Agave 4.3 with mainnet features), which runs the real SPL Token (p-token), Token-2022 and Associated Token Account programs.
- **Tracked runtimes** are listed in `watchtower/targets.json`. Each one names an adapter in `watchtower/adapters/<adapter>/`. The first target is [lean-svm-jit](https://github.com/aeyakovenko/lean-svm-jit), checked in eager and lazy compilation modes. Its adapter copies a Rust conformance runner into the checked-out commit as an integration test, so the runner always builds against that exact commit and its pinned dependencies.
- **Compared per case:** outcome, decoded error, every byte of every account, program logs and exact compute units. Runtime-specific error spellings are mapped onto Agave's (for example a VM access violation is Agave's `ProgramFailedToComplete`); the raw error is kept in every reproducer.

Corpus, seeded and deterministic:

| Suite | What it covers |
|---|---|
| `sbpf` | Generated sBPF v3 programs: long ALU and memory sequences, bounded loops, branches, `memset`/`memcpy`/`memmove`/`memcmp` and logging syscalls, custom and builtin return codes |
| `system` | System program: CreateAccount, Assign, Transfer, Allocate and the WithSeed variants, with rent-edge balances, existing accounts and missing signatures |
| `spl-token`, `token-2022` | 13 token instruction variants over random mints and token accounts: wrong mints, frozen and uninitialized accounts, delegates, wrapped SOL, close authorities |
| `ata` | Associated Token Account Create and CreateIdempotent with derived and wrong addresses, existing accounts, both token programs |
| `programs` | Every `.so` in `watchtower/corpus/` with generic inputs; ships with five Lean-compiled lean-svm examples |

Run it:

```
node watchtower/watch.mjs                 # check the latest commit of every target (new commits only after that)
node watchtower/watch.mjs --last 8        # also check recent commits not yet checked
node watchtower/watch.mjs --interval 15   # keep watching; poll every 15 minutes
node watchtower/check-program.mjs my_program.so   # bring your own program
```

Results go to `watchtower/results/` (an index plus one JSON per commit) and appear in the **Watchtower** view. `npm run build:web` includes them in the static site, so committing results publishes them. Adding a runtime means adding a target entry and an adapter that runs the runner (or an equivalent) against that runtime and writes the same JSON.

Watchtower only checks while it runs; started from a workstation, it watches while that machine is on.

## Attribution

Counter, Vault and the other bundled examples originate from [aeyakovenko/lean-svm](https://github.com/aeyakovenko/lean-svm), Apache-2.0; its license is included in `public/examples`. The native Lean runtime is [MidTermDev/lean-Solana-client](https://github.com/MidTermDev/lean-Solana-client), MIT. LiteSVM is an independent Agave-based testing runtime. This project is not affiliated with those authors.

Fonts load from Google Fonts with system fallbacks. Scenarios and reports stay in the visitor's browser. No wallet connection or network transaction occurs.

Visual polish follows the [unslop skill by Damir Sokolovsky](https://x.com/heydamir), CC BY 4.0.


The dark interface and execution motion were designed after studying Noxmint and Salvo as visual references. The execution rail reflects actual build and runtime states; reduced-motion preferences disable entrance and transition animation.


The signature illustration is an original diagram of the local execution path: one Lean source, one binary, three engines with two JIT modes, and a field comparison. Its statuses update from actual runs. Counter and Vault result visuals use measured post-state; they are not decorative sample data.

