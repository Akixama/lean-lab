# Watchtower security lens

Watchtower's headline is a conformance score: how often a runtime matches Agave. This is the complement.
Of the places a runtime does **not** match Agave at mainnet's live features, which ones would matter on a
chain that ran that runtime, and which are harmless?

These are research and alternative Solana runtimes, not the production chain (Agave is). So each finding is
scoped as *"if this runtime decided consensus for a block."* A conformance gap that only changes an error
string or a compute-unit count is not a security problem; one where the runtime **commits a transaction
mainnet would reject**, or where **two runtimes commit different state for the same block**, is. The lens
(`watchtower/lib/compare.mjs` → `classify`, surfaced by `node watchtower/security.mjs` and on the Watchtower
dashboard) sorts every divergence into:

| Class | Severity | What it means on that runtime's chain |
|---|---|---|
| **commits-rejected** | critical | Agave rejects the transaction, the runtime commits it. A crafted transaction does on this chain what mainnet reverts. |
| **state-divergence** | critical | Both accept, but commit different account bytes. Two validators reach different bank hashes on one block → the chain forks or halts. |
| **crash** | DoS | The runtime aborts (out of memory, panic) on a transaction Agave runs. Any user can craft it, so it is a liveness lever against a validator. |
| **rejects-accepted** | liveness | Agave accepts, the runtime rejects. Valid transactions fail — annoying, not an attacker win. |
| **wrong-error** | tooling | Both reject, different error code. Clients and explorers read the wrong reason; no state risk. |
| **cosmetic** | — | Same outcome and state; only logs or compute differ. |

Reproduce any of these: `node watchtower/watch.mjs --target <id> --commit <sha>` writes the per-case report,
and the dashboard's Case Desk gives the exact rerun command and the first reproducer for each group.

## Current critical findings (4 December feature set)

### lean-svm-jit `e74f1df` — 34 critical, 1 DoS

- **commits-rejected ×34 (sbpf):** `InvalidRealloc → ok`. A program writes past the end of a writable
  account's data. Mainnet (with `account_data_direct_mapping`, live since slot 473,904,000) maps account
  data directly and rejects the whole transaction with `InvalidRealloc`; the JIT, which still serializes the
  pre-direct-mapping input layout, accepts the write and commits it. On a JIT-run chain a program could
  commit state growth the real network forbids. Minimal reproducer: `sbpf` case 4.
- **crash ×1 (mainnet, lazy):** a real Phoenix instruction
  (`2J12QdP7ztVVGgiRAiit1PvG3i9BVJP44s2FqLwjKWmRiJdBDuGPu8xUQfAr5x9BkDNw4kfVJY4pVRPfj3G3pRdg`) that Agave and
  eager mode both run in 155,639 units aborts the process with an allocation failure in `JitMode::OnTheFly`.

The System, ATA, Anchor-event, `Program return:` and privilege-escalation findings this lens flagged earlier
have all been fixed upstream (see [FINDINGS.md](FINDINGS.md)); the two above are what remains.

### Lean Client `f09ab42` — 71 critical

- **commits-rejected ×29 (system, ata):** `InsufficientFundsForRent → ok`. Its balance check predates
  SIMD-0392 (live since slot 443,664,000), so it commits `Assign`, `CreateAccountWithSeed` and ATA
  transitions that leave an account below the rent-exempt minimum where Agave rejects the transaction.
- **state-divergence ×42 (ata, mainnet):** both succeed, different committed lamports. Its rent default is
  6,960 lamports a byte where mainnet charges 5,080 (since slot 446,256,000), so an ATA it creates — and a
  Pump.fun `SweepCreatorFee` it runs — ends with a different balance than Agave. Two validators would disagree
  on the bank hash. (`leansol tx`'s Clock is fixed at Unix time 0, so its 100 deadline-dependent escrow cases
  are skipped, not counted here.)

### Asymmetric Research's Lean model `b74f415` — 0 critical

Every divergence is cosmetic or a transaction larger than a network packet that the model refuses as the
network does. This is the model lean-svm's compiler proofs are stated against; the lens finding nothing
critical in it is the result that matters most.

## Disclosure

Every runtime here is public and open source, tested only against a local LiteSVM reference on devnet-style
fixtures — never by sending transactions to a live network. Findings go to the maintainers the same way the
earlier ones did: lean-svm-jit's through pull requests on `aeyakovenko/lean-svm-jit` (all merged clean-room),
Lean Client's noted for `MidTermDev/lean-Solana-client`. Nothing here is a finding against mainnet or Agave.
