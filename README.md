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

`npm test` runs reference-model and report-comparison tests. `node tests/native-integration.mjs` exercises the running server with actual compilation, all bundled presets, an edited-source execution, stale-build rejection and a compiler failure. It writes a local, untracked `validation.json` containing the native reports, including any actual runtime differences.

Verified on this workstation: 13 unit tests; 11 bundled native scenarios plus an edited-source scenario. The two original engines match on compared fields except for the documented exact-balance account lifecycle difference. Eager and lazy JIT modes matched on outcome, normalized error, program logs, account state and measured compute units in all 12 runs. Both modes match leansol on outcome, program logs and supplied account state for the bundled scenarios; their raw error values differ on rejected executions. Stale-source rejection, invalid-source diagnostics, binary-download hash, and desktop/phone layout checks were also exercised. Full native reports are in the generated local `validation.json`. Counter compiled to 1,256 bytes and Vault to 1,952 bytes. The theorem audits report native `bv_decide` axiom dependencies in addition to Lean logical axioms; no zero-axiom claim is made.

## Third engine, two modes

[`aeyakovenko/lean-svm-jit`](https://github.com/aeyakovenko/lean-svm-jit) is a separate sBPF-to-x86-64 JIT and LiteSVM-compatible runtime. Lean Lab calls its pinned Rust SVM engine through `native/src/bin/lean-lab-jit.rs` twice per scenario: once with `JitMode::Eager`, once with `JitMode::OnTheFly`. Reports label the mode and execution backend. Its proof claims belong to the upstream repo; this integration does not independently check them or establish engine equivalence. A repeated-program cache and native Linux x86-64 performance comparison remain future experiments.

## Attribution

Counter and Vault originate from [aeyakovenko/lean-svm](https://github.com/aeyakovenko/lean-svm), Apache-2.0; its license is included in `public/examples`. The native Lean runtime is [MidTermDev/lean-Solana-client](https://github.com/MidTermDev/lean-Solana-client), MIT. LiteSVM is an independent Agave-based testing runtime. This project is not affiliated with those authors.

Fonts load from Google Fonts with system fallbacks. Scenarios and reports stay in the visitor's browser. No wallet connection or network transaction occurs.

Visual polish follows the [unslop skill by Damir Sokolovsky](https://x.com/heydamir), CC BY 4.0.


The dark interface and execution motion were designed after studying Noxmint and Salvo as visual references. The execution rail reflects actual build and runtime states; reduced-motion preferences disable entrance and transition animation.


The signature illustration is an original diagram of the local execution path: one Lean source, one binary, three engines with two JIT modes, and a field comparison. Its statuses update from actual runs. Counter and Vault result visuals use measured post-state; they are not decorative sample data.

